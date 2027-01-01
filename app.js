import {
  uid, today, ymd, getPin, setPin, cached, forget, fetchAll, apply, replaceAll, syncCalendar, applyLocal,
} from './store.js';

/* ---------- state ---------- */
let S = null;                            // all data (people, conditions, meds, appts) from the Google Sheet
const ui = {
  lang: localStorage.getItem('fh.lang') === 'en' ? 'en' : 'zh', // each phone picks its own language
  offline: false,                        // last contact with the Sheet failed → read-only
  syncedAt: null,
  busy: false,
  person: localStorage.getItem('fh.person') || 'p1', // single person (Meds page)
  all: localStorage.getItem('fh.all') === '1',       // "Everyone" on Calendar/Search
  month: today().slice(0, 7),
  day: today(),
  query: '',
};

const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const sheet = $('#sheet');
const form = $('#sheetForm');

/* ---------- language: one at a time ---------- */
const t = (zh, en) => (ui.lang === 'en' ? en : zh);
/** Name of a person / condition in the chosen language (falls back to the other one if empty). */
/** The name as typed (no "Unnamed" fallback), for the Settings boxes. */
const rawName = (o) => (ui.lang === 'en' ? (o.en || o.zh) : (o.zh || o.en)) || '';
const nm = (o, lang = ui.lang) => (lang === 'en' ? (o.en || o.zh) : (o.zh || o.en)) || (lang === 'en' ? 'Unnamed' : '未命名');

const WD = '日一二三四五六';
const WD_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function setLang(lang) {
  ui.lang = lang;
  localStorage.setItem('fh.lang', lang);
  applyStatic();
  if (S) render();
}

/** Text that lives in index.html: elements carry data-zh / data-en (and data-zh-label for aria-label). */
function applyStatic() {
  document.documentElement.lang = ui.lang === 'en' ? 'en' : 'zh-Hans';
  document.title = t('家庭健康', 'Family Health');
  document.querySelectorAll('[data-zh]').forEach((el) => { el.textContent = el.dataset[ui.lang]; });
  document.querySelectorAll('[data-zh-label]').forEach((el) => {
    el.setAttribute('aria-label', ui.lang === 'en' ? el.dataset.enLabel : el.dataset.zhLabel);
  });
  document.querySelectorAll('[data-lang]').forEach((el) => el.setAttribute('aria-pressed', String(el.dataset.lang === ui.lang)));
}

const langToggle = () => `
  <div class="lang-toggle">
    <button type="button" data-lang="zh" aria-pressed="${ui.lang === 'zh'}">中文</button>
    <button type="button" data-lang="en" aria-pressed="${ui.lang === 'en'}">EN</button>
  </div>`;

/* ---------- helpers ---------- */
function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const person = (id) => S.people.find((p) => p.id === id) || { zh: '?', en: '?' };
const cond = (id) => S.conditions.find((c) => c.id === id) || { zh: '其他', en: 'Other', color: '#777' };

function fmtDate(s, lang = ui.lang) {
  const [y, m, d] = s.split('-').map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  return lang === 'en' ? `${WD_EN[dow]}, ${d} ${MON_EN[m - 1]} ${y}` : `${y}年${m}月${d}日 (${WD[dow]})`;
}
function daysFromToday(s) {
  const [y, m, d] = s.split('-').map(Number);
  const now = new Date(); now.setHours(0, 0, 0, 0);
  return Math.round((new Date(y, m - 1, d) - now) / 86400000);
}
function relLabel(s) {
  const n = daysFromToday(s);
  if (n === 0) return t('今天', 'Today');
  if (n === 1) return t('明天', 'Tomorrow');
  if (n === -1) return t('昨天', 'Yesterday');
  if (n > 0) return t(`还有 ${n} 天`, `in ${n} days`);
  return t(`${-n} 天前`, `${-n} days ago`);
}
/** Stop reasons are saved as codes ('changed' / 'stopped') or the family's own words. */
function reasonText(r) {
  if (!r) return '';
  if (r === 'changed' || r.startsWith('换药')) return t('换药 / 改剂量', 'Dose changed');
  if (r === 'stopped' || r.startsWith('停药')) return t('停药', 'Stopped');
  return r;
}
const isActive = (m) => !m.endDate;
const sortAppts = (a, b) => (a.date + a.time).localeCompare(b.date + b.time);

/** In-app yes/no box (big text). Replaces confirm(), which some browsers/webviews block. */
function ask(msg, { ok = t('确定', 'OK'), cancel = t('取消', 'Cancel'), danger = false } = {}) {
  return new Promise((resolve) => {
    const d = $('#ask');
    d.finish?.(false); // a message that was still open counts as "cancel"
    $('#askBody').innerHTML = msg.split('\n').map(esc).join('<br>');
    const yes = $('#askYes');
    const no = $('#askNo');
    yes.textContent = ok;
    yes.className = `btn ${danger ? 'danger-fill' : 'primary'}`;
    no.textContent = cancel;
    no.hidden = cancel === null;
    const done = (v) => { d.finish = null; if (d.open) d.close(); resolve(v); };
    d.finish = done;
    d.onclose = () => { if (!d.open) d.finish?.(false); }; // the phone's Back can close it without 'cancel'; saves wait for the answer
    yes.onclick = () => done(true);
    no.onclick = () => done(false);
    d.oncancel = (e) => { e.preventDefault(); done(false); };
    d.showModal();
  });
}
const tell = (msg) => ask(msg, { ok: t('知道了', 'OK'), cancel: null });

/* ---------- talking to the Google Sheet ---------- */
const offlineMsg = () => t('没有网络，现在只能看，不能新增或修改。', 'No internet. You can view, but not add or change anything.');

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${fmtDate(ymd(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function setBusy(on, text = t('保存中…', 'Saving…')) {
  ui.busy = on;
  const el = $('#toast');
  el.textContent = text;
  el.hidden = !on;
}

function showToast(text, ms = 3500) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  setTimeout(() => { if (!ui.busy) el.hidden = true; }, ms);
}

function setOffline(off) {
  ui.offline = off;
  const b = $('#statusBanner');
  b.hidden = !off;
  if (off) {
    const time = esc(fmtTime(ui.syncedAt));
    b.querySelector('span').innerHTML = t(`📴 <b>离线</b>：显示 ${time} 的资料，只能看。`, `📴 <b>Offline</b>: showing data from ${time}. View only.`);
  }
}

/** Server / connection problems in the chosen language (the server's own text is only a fallback). */
function errorText(e) {
  return {
    auth: t('PIN 不对', 'Wrong PIN'),
    locked: t('错太多次，请 15 分钟后再试。', 'Too many wrong PINs. Try again in 15 minutes.'),
    nopin: t('PIN 还没设定。请在 Google Sheet 菜单「家庭健康 → ② 设定 PIN」。', 'No PIN set yet. Set it in the Google Sheet menu: 家庭健康 → ② 设定 PIN.'),
    offline: t('没有网络', 'No internet'),
  }[e.code] || e.message;
}

/** Handles an API error. Returns false so a form stays open. */
async function handleError(e) {
  if (e.code === 'offline') {
    setOffline(true);
    await tell(offlineMsg());
  } else if (e.code === 'auth' || e.code === 'nopin' || e.code === 'locked') {
    forget();
    S = null;
    showPin(errorText(e));
  } else {
    await tell(`${t('出错了', 'Something went wrong')}\n${e.message}`);
  }
  return false;
}

/*
 * Saving. Google Apps Script takes a few seconds per call, so the screen does not wait:
 * the change shows at once (applyLocal), and the saves go to the Sheet one after another
 * in the background. When the last one is done, the screen takes the Sheet's data (which
 * also brings in other family members' changes). If a save fails, the screen goes back
 * to the last data the Sheet confirmed and a message explains it.
 * When the phone is already known to be offline, nothing is shown as saved: the form stays open.
 */
let pending = 0;
let queue = Promise.resolve();
const failures = [];

const canRedraw = () => !finger && !sheet.open && !(document.activeElement?.matches('input, textarea, select') && view.contains(document.activeElement));

// A redraw replaces everything on the page. Under a pressing finger that swallowed the tap, and during a swipe the
// page stayed stuck half off the screen. So background updates wait until the finger is up and the form is closed.
let finger = false;
let redrawOwed = false;
function redraw() {
  redrawOwed = !canRedraw();
  if (!redrawOwed) render();
}
const payRedraw = () => { if (redrawOwed && S) redraw(); };
const fingerUp = () => setTimeout(() => { finger = false; payRedraw(); }, 60); // after the tap's own click
document.addEventListener('pointerdown', () => { finger = true; }, true);
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, fingerUp, true);
window.addEventListener('blur', fingerUp);
sheet.addEventListener('close', () => setTimeout(payRedraw));

async function run(ops, { rerender = true } = {}) {
  if (ui.offline) return runAndWait(ops, rerender);
  S = applyLocal(S, ops);
  if (rerender) render();
  pending++;
  setBusy(true, t('☁️ 保存中…', '☁️ Saving…'));
  queue = queue
    .then(() => apply(ops))
    .catch((e) => { failures.push(e); })
    .then(afterSave);
  return true;
}

async function afterSave() {
  pending--;
  if (pending) return;
  setBusy(false);
  const c = cached(); // = the Sheet's latest data (store.js keeps every successful reply)
  if (c) { S = c.state; ui.syncedAt = c.syncedAt; }
  const errs = failures.splice(0);
  if (!errs.length) {
    setOffline(false);
    showToast(t('✅ 已保存', '✅ Saved'), 1500);
    redraw();
    syncCalendarSoon();
    return;
  }
  render();
  const auth = errs.find((e) => ['auth', 'nopin', 'locked'].includes(e.code));
  if (auth) return handleError(auth);
  const off = errs.some((e) => e.code === 'offline');
  if (off) setOffline(true);
  await tell(off
    ? t('没有网络，刚才的修改没有保存。\n请连上网络后再做一次。', 'No internet — your last change was NOT saved.\nPlease do it again when you are online.')
    : `${t('刚才的修改没有保存', 'Your last change was not saved')}\n${errs[0].message}`);
}

/** The old way (wait for Google): used when offline, so the form stays open if it fails again. */
async function runAndWait(ops, rerender) {
  if (ui.busy) { showToast(t('还在同步，请等一下再按', 'Still syncing. Please try again in a moment')); return false; }
  setBusy(true);
  try {
    S = await apply(ops);
    ui.syncedAt = new Date().toISOString();
    setOffline(false);
    if (rerender) render();
    syncCalendarSoon();
    return true;
  } catch (e) {
    return handleError(e);
  } finally {
    setBusy(false);
  }
}

/** Update Google Calendar in the background (slow, so nobody waits for it). */
let calRunning = false;
let calAgain = false;
function syncCalendarSoon() {
  if (calRunning) { calAgain = true; return; }
  calRunning = true;
  syncCalendar()
    .then((r) => {
      if (r.errors?.length) calendarFailed(r.errors[0]);
      else if (r.synced) refresh(); // shows ✅ on the appointment cards
    })
    .catch((e) => { if (e.code !== 'offline') calendarFailed(e.message); }) // offline: the next save retries
    .finally(() => {
      calRunning = false;
      if (calAgain) { calAgain = false; syncCalendarSoon(); }
    });
}

function calendarFailed(why) {
  showToast(t('⚠️ Google 日历没更新，下次保存会再试。', '⚠️ Google Calendar was not updated. It will retry on the next save.'), 6000);
  console.warn('Calendar sync failed:', why);
}

/** Load the newest data from the Sheet. Quiet: if it fails, keep showing the saved copy. */
async function refresh() {
  if (pending) return; // saves still on the way; their reply brings fresh data anyway
  try {
    const fresh = await fetchAll();
    if (pending) return; // a save started meanwhile — don't overwrite it on screen
    S = fresh;
    ui.syncedAt = new Date().toISOString();
    setOffline(false);
  } catch (e) {
    if (e.code !== 'offline') return handleError(e);
    setOffline(true);
  }
  if (S) {
    redraw(); // don't redraw over a half-typed form or settings field
  } else {
    view.innerHTML = `<div class="empty">${t('没有网络，这部机也还没有资料。<br>请连上网络再打开。', 'No internet, and no data on this phone yet.<br>Please connect and open the app again.')}</div>`;
  }
}

/* ---------- PIN screen ---------- */
function showPin(msg = '') {
  if (sheet.open) sheet.close(); // an open form would block the PIN page
  closeDrawer();
  $('#pinView').hidden = false;
  $('#pinMsg').textContent = msg;
  $('#pinInput').value = '';
  setTimeout(() => $('#pinInput').focus(), 50);
}

$('#pinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pin = $('#pinInput').value.trim();
  if (!/^\d{6}$/.test(pin)) { $('#pinMsg').textContent = t('要 6 位数字', 'Please enter 6 digits'); return; }
  $('#pinMsg').textContent = t('检查中…', 'Checking…');
  try {
    S = await fetchAll(pin);
    setPin(pin);
    ui.syncedAt = new Date().toISOString();
    setOffline(false);
    $('#pinView').hidden = true;
    start();
  } catch (err) {
    $('#pinMsg').textContent = errorText(err);
    $('#pinInput').value = '';
  }
});

/* ---------- top bar + ☰ menu ---------- */
// Header shows whose data is on screen; the ☰ menu (top-left) switches person and language.
function renderPersonBar(tab) {
  const allowAll = tab === 'calendar';
  const sel = allowAll && ui.all ? 'all' : ui.person;
  $('#whoName').textContent = tab === 'settings' ? t('设定', 'Settings')
    : sel === 'all' ? t('全家', 'Everyone')
    : nm(person(ui.person));
  const btns = S.people.map((x) =>
    `<button type="button" data-person="${x.id}" aria-pressed="${sel === x.id}"><span class="avatar" aria-hidden="true">${esc(initials(nm(x)))}</span><span class="p-name">${esc(nm(x))}</span></button>`);
  btns.push(allowAll
    ? `<button type="button" data-person="all" aria-pressed="${sel === 'all'}"><span class="avatar" aria-hidden="true">${t('全', 'All')}</span><span class="p-name">${t('全家', 'Everyone')}</span></button>`
    : `<p class="drawer-hint">${t('「全家」可以在 📅 预约页选。', '"Everyone" is on the 📅 Calendar page.')}</p>`);
  btns.push(`<button type="button" class="drawer-add" data-act="person-add">${t('＋ 新增家人', '＋ Add family member')}</button>`);
  $('#personList').innerHTML = btns.join('');
  $('#drawerLang').innerHTML = langToggle();
  // Header: looks the same for 1 or 10 people. The name opens the same menu as ☰; ▾ appears when there is someone to switch to.
  const canSwitch = tab !== 'settings' && S.people.length > 1;
  $('#whoBtn').disabled = !canSwitch;
  $('#whoBtn').classList.toggle('can', canSwitch);
}

/** 爸爸 → 爸, Ah Kong → AK; two letters when two people would look the same. */
function initials(name) {
  const short = (n, k = 1) => {
    const w = n.trim().split(/\s+/);
    return w.length > 1 ? w.slice(0, 2).map((x) => Array.from(x)[0]).join('') : Array.from(n.trim()).slice(0, k).join('');
  };
  const same = S.people.filter((p) => short(nm(p)) === short(name)).length > 1;
  return short(name, same ? 2 : 1);
}

function openDrawer() {
  $('#drawer').hidden = false;
  $('#menuBtn').setAttribute('aria-expanded', 'true');
  $('#personList button[aria-pressed="true"]')?.focus();
}
function closeDrawer() {
  $('#drawer').hidden = true;
  $('#menuBtn').setAttribute('aria-expanded', 'false');
}
$('#menuBtn').addEventListener('click', () => ($('#drawer').hidden ? openDrawer() : closeDrawer()));
$('#whoBtn').addEventListener('click', openDrawer);
$('#drawer').addEventListener('click', (e) => { if (e.target.id === 'drawer') closeDrawer(); }); // tap outside
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#drawer').hidden) closeDrawer(); });
const searching = () => route() === 'calendar' && !!ui.query.trim();
const showsAll = () => route() === 'calendar' && (ui.all || (searching() && S.people.length > 1));
const forPerson = (x) => showsAll() || x.personId === ui.person;

/* ---------- pages ---------- */
// Pages: #home (today) #meds #history #calendar (with search) #results #test/<testId> #log #settings #settings/people|conditions|tests
function route() {
  const r = location.hash.slice(1).split('/')[0] || 'home';
  if (r === 'search') return 'calendar'; // search moved into the calendar page
  return ['home', 'meds', 'history', 'calendar', 'results', 'test', 'log', 'settings'].includes(r) ? r : 'home';
}
const routeArg = () => decodeURIComponent(location.hash.split('/')[1] || '');

function render() {
  if (!S) return;
  S.tests ||= []; // copies saved before test results existed
  S.results ||= [];
  S.logs ||= [];
  if (!S.people.some((p) => p.id === ui.person)) ui.person = S.people[0]?.id;
  const r = route();
  const tab = tabOf(r);
  document.querySelectorAll('.tabs a').forEach((a) => {
    a.classList.toggle('on', a.dataset.tab === tab);
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  placePill(tab);
  renderPersonBar(r);
  $('#gearBtn').classList.toggle('on', r === 'settings');
  ({
    home: pageHome, meds: pageMeds, history: pageHistory, calendar: pageCalendar, results: pageResults, test: pageTest,
    log: pageLog, settings: pageSettings,
  })[r]();
}

/** Today + 6 days; days with an appointment are filled in. */
function weekStrip(appts) {
  const busy = new Set(appts.map((a) => a.date));
  const now = new Date();
  return `<span class="week" aria-hidden="true">${[0, 1, 2, 3, 4, 5, 6].map((i) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    return `<span class="${busy.has(ymd(d)) ? 'busy' : ''}">${i ? (ui.lang === 'en' ? WD_EN[d.getDay()] : WD[d.getDay()]) : t('今天', 'Today')}<b>${d.getDate()}</b></span>`;
  }).join('')}</span>`;
}
const pillIcon = (color) => `<span class="pill-ic" style="--c:${esc(color)}" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z"/><path d="m8.5 8.5 7 7"/></svg></span>`;

/** First page: the few things looked up every day — next appointment, current medicines, last readings. */
/* ---------- after a doctor visit: "anything changed?" ---------- */
// Shown on the Today page from 1 hour after the appointment (next day if it has no time), for 14 days,
// until someone taps the last button. That tap is remembered on this phone only.
const VISIT_DAYS = 14;
const visitKey = (a) => `${a.id}@${a.date}`; // a moved appointment asks again
const doneVisits = () => { try { return JSON.parse(localStorage.getItem('fh.visits')) || []; } catch { return []; } };
const visitStart = (a) => new Date(`${a.date}T${a.time || '23:00'}:00`);

const visitOver = (a) => Date.now() > visitStart(a).getTime() + 3600000;

function visitToReview(pid) {
  const done = doneVisits();
  return S.appts.filter((a) => a.personId === pid && daysFromToday(a.date) >= -VISIT_DAYS
    && visitOver(a) && !done.includes(visitKey(a))).sort(sortAppts).pop();
}
/** What the family already updated since that visit (from any phone). */
function visitUpdates(v) {
  const since = visitStart(v);
  const meds = S.meds.some((m) => m.personId === v.personId
    && (m.startDate >= v.date || (m.endDate && m.endDate >= v.date) || (m.updatedAt && new Date(m.updatedAt) > since)));
  const next = S.appts.filter((a) => a.personId === v.personId && a.conditionId === v.conditionId && a.id !== v.id
    && daysFromToday(a.date) >= 0 && a.date > v.date).sort(sortAppts)[0];
  return { meds, next };
}

function visitCard(pid) {
  const v = visitToReview(pid);
  const others = S.people.filter((p) => p.id !== pid && visitToReview(p.id));
  const more = others.map((p) => `<button type="button" class="btn link visit-other" data-person="${p.id}">${
    t(`${esc(nm(p))}也看了医生，去更新 ›`, `${esc(nm(p))} saw a doctor too. Update ›`)}</button>`).join('');
  if (!v) return more;
  const { meds, next } = visitUpdates(v);
  const who = esc(v.doctor || '') || t(`${esc(nm(cond(v.conditionId)))}医生`, `the ${esc(nm(cond(v.conditionId)))} doctor`);
  const row = (act, icon, label, done, id = v.id) => `<button type="button" class="visit-row ${done ? 'done' : ''}" data-act="${act}" data-id="${id}">
    <span aria-hidden="true">${done ? '✓' : icon}</span><b>${label}</b>${CHEV}</button>`;
  return `<section class="visit">
    <span class="home-label">${t('看完医生了', 'After the visit')} · ${esc(nm(cond(v.conditionId)))}</span>
    <h2>${t(`${relLabel(v.date)}看了 ${who}，<span class="nobr">有改变吗？</span>`, `${relLabel(v.date)}: saw ${who}. Anything new?`)}</h2>
    ${row('visit-meds', '💊', meds ? t('药已更新', 'Medicines updated') : t('药有换', 'Medicine changed'), meds)}
    ${row(next ? 'home-appt' : 'visit-next', '📅', next ? t(`下次：${fmtDate(next.date)}`, `Next: ${fmtDate(next.date)}`) : t('加下次预约', 'Add next appointment'), next, next?.id)}
    <button type="button" class="btn primary visit-done" data-act="visit-done" data-id="${v.id}">${meds || next ? t('完成', 'Done') : t('没有改变', 'Nothing changed')}</button>
    <button type="button" class="btn link" data-act="appt-edit" data-id="${v.id}">${t('没去成？改日期', 'Did not go? Change the date')}</button>
  </section>${more}`;
}

/** "Medicine changed": pick which one, then the usual change / stop menu. That visit's condition comes first. */
function visitMeds(v) {
  const list = S.meds.filter((m) => m.personId === v.personId && isActive(m))
    .sort((a, b) => (b.conditionId === v.conditionId) - (a.conditionId === v.conditionId));
  openSheet(`
    <h1>${t('哪个药有换？', 'Which medicine changed?')}</h1>
    ${list.map((m) => `<button type="button" class="set-line" data-act="med-menu" data-id="${m.id}">${pillIcon(cond(m.conditionId).color)}<b>${esc(m.name)}</b><span class="set-val">${esc(m.strength)}</span>${CHEV}</button>`).join('')}
    <button type="button" class="btn menu-item" data-act="visit-med-add" data-id="${v.id}">${t('＋ 医生加了新药', '＋ The doctor added a medicine')}</button>
    <button type="button" class="btn menu-item" data-act="close-sheet">${t('取消', 'Cancel')}</button>`, () => false);
}

function pageHome() {
  const pid = ui.person;
  const next = S.appts.filter((a) => a.personId === pid && daysFromToday(a.date) >= 0 && !visitOver(a)).sort(sortAppts);
  const a = next[0];
  const groups = activeMedsByCondition(pid);
  const reading = (kind, unit, label, add) => {
    const rows = logsFor(pid, kind).slice(-10);
    const x = rows[rows.length - 1];
    return `<div class="home-read">
      <a href="#log"><span class="home-label">${label}</span>
        ${x ? `<b>${esc(x.value)}</b> <small>${unit}</small><span class="muted">${relLabel(x.date)}</span>`
          : `<b>—</b><span class="muted">${t('还没有记录', 'No readings yet')}</span>`}
        ${rows.length > 1 ? chartSvg(kind === 'glucose' ? GLUCOSE : WEIGHT, rows, { mini: true }) : ''}</a>
      <button type="button" class="btn" data-act="log-add" data-kind="${kind}">${add}</button>
    </div>`;
  };
  view.innerHTML = `
    <h1>${t('今天', 'Today')} <small>${fmtDate(today())}</small></h1>
    ${visitCard(pid)}
    ${a ? `<button type="button" class="home-next" data-act="home-appt" data-id="${a.id}">
        <span class="home-label">${t('下一个预约', 'Next appointment')} · ${esc(nm(cond(a.conditionId)))}</span>
        ${daysFromToday(a.date) < 7
          ? `${weekStrip(next)}<span class="sr">${fmtDate(a.date)}</span><span class="home-rel">${relLabel(a.date)} ${esc(a.time || '')}</span>`
          : `<span class="home-rel">${relLabel(a.date)}</span><span>${fmtDate(a.date)} ${esc(a.time || '')}</span>`}
        ${a.place ? `<span>🏥 ${esc(a.place)}</span>` : ''}
        ${a.doctor ? `<span>👨‍⚕️ ${esc(a.doctor)}</span>` : ''}
        ${a.notes ? `<span>📝 ${esc(a.notes)}</span>` : ''}
        ${next.length > 1 ? `<span class="home-label">${t(`之后还有 ${next.length - 1} 个预约 ›`, `${next.length - 1} more after this ›`)}</span>` : ''}
      </button>`
    : `<div class="empty">${t('没有接下来的预约', 'No upcoming appointments')}<br>
        <button type="button" class="btn small" data-act="appt-add" style="margin-top:10px">${t('＋ 加预约', '＋ Add appointment')}</button></div>`}

    <div class="home-head"><h2>${t('现在吃的药', 'Current medicines')}</h2>
      ${groups.length ? `<button type="button" class="btn small" data-act="doctor">${t('👨‍⚕️ 给医生看', '👨‍⚕️ Show doctor')}</button>` : ''}</div>
    ${groups.length ? `<a class="card home-meds" href="#meds">${groups.map(({ c, meds }) => `
        <span class="home-cond">${pillIcon(c.color)}${esc(nm(c))}</span>
        ${meds.map((m) => `<span class="home-med"><b>${esc(m.name)}</b> <span>${esc(m.strength)}</span></span>${m.notes ? `<span class="home-note">📝 ${esc(m.notes)}</span>` : ''}`).join('')}`).join('')}</a>`
    : `<div class="empty">${t('还没有记录药物', 'No medicines yet')}<br>
        <button type="button" class="btn small" data-act="med-add" style="margin-top:10px">${t('＋ 加药物', '＋ Add medicine')}</button></div>`}

    <div class="home-head"><h2>${t('最近量的', 'Latest readings')}</h2></div>
    <div class="home-reads">
      ${reading('glucose', 'mmol/L', t('🩸 血糖', '🩸 Blood sugar'), t('＋ 血糖', '＋ Add sugar'))}
      ${reading('weight', 'kg', t('⚖️ 体重', '⚖️ Weight'), t('＋ 体重', '＋ Add weight'))}
    </div>`;
}

function medCard(m, { actions = true, showCond = false } = {}) {
  const c = cond(m.conditionId);
  return `
  <div class="card ${isActive(m) ? '' : 'past'} ${actions ? 'med-tap' : ''}" style="--c:${esc(c.color)}" ${actions ? `data-act="med-menu" data-id="${m.id}"` : ''}>
    ${actions ? `<button type="button" class="more-btn" data-act="med-menu" data-id="${m.id}" aria-label="${t('更多：', 'More: ')}${esc(m.name)}">⋮</button>` : ''}
    <div class="med-row">${pillIcon(c.color)}<div>
      <div class="med-name">${esc(m.name)}<span class="strength">${esc(m.strength)}</span></div>
      ${m.notes ? `<div class="med-line muted">📝 ${esc(m.notes)}</div>` : ''}
    </div></div>
    ${actions ? '' : `<div class="chips">
      ${showCond ? `<span class="chip cond" style="--c:${esc(c.color)}">${esc(nm(c))}</span>` : ''}
      <span class="chip">${isActive(m)
        ? t(`从 ${fmtDate(m.startDate)} 开始`, `Since ${fmtDate(m.startDate)}`)
        : `${fmtDate(m.startDate)} → ${fmtDate(m.endDate)}`}</span>
      ${!isActive(m) && m.stopReason ? `<span class="chip">${esc(reasonText(m.stopReason))}</span>` : ''}
    </div>`}
  </div>`;
}

function activeMedsByCondition(pid) {
  const meds = S.meds.filter((m) => m.personId === pid && isActive(m));
  return S.conditions
    .map((c) => ({ c, meds: meds.filter((m) => m.conditionId === c.id) }))
    .filter((g) => g.meds.length);
}

function pageMeds() {
  const name = esc(nm(person(ui.person)));
  const groups = activeMedsByCondition(ui.person);
  view.innerHTML = `
    <div class="page-head">
      <h1>${t(`${name}现在吃的药`, `${name}'s current medicines`)}</h1>
      ${groups.length ? `<button type="button" class="btn small" data-act="doctor">${t('👨‍⚕️ 给医生看', '👨‍⚕️ Show doctor')}</button>` : ''}
    </div>
    ${groups.length ? groups.map(({ c, meds }) => `
      <section class="group">
        <div class="group-title"><span class="dot" style="--c:${esc(c.color)}"></span><h2>${esc(nm(c))}</h2></div>
        ${meds.map((m) => medCard(m)).join('')}
      </section>`).join('')
    : `<div class="empty">${t(`还没有记录${name}的药物。<br>按下面的 ＋ 就可以加。`, `No medicines for ${name} yet.<br>Tap ＋ below to add one.`)}</div>`}
    <p><a class="btn link" href="#history">${t('📜 用药历史', '📜 Medicine history')}</a></p>`;
}

function pageHistory() {
  const name = esc(nm(person(ui.person)));
  const meds = S.meds.filter((m) => m.personId === ui.person)
    .sort((a, b) => (b.startDate || '').localeCompare(a.startDate || ''));
  view.innerHTML = `
    <p><a class="btn link" href="#meds">${t('‹ 返回', '‹ Back')}</a></p>
    <h1>${t(`${name}用药历史`, `${name}'s medicine history`)}</h1>
    <p class="muted">${t('包括已经停的药。', 'Includes medicines that were stopped.')}</p>
    ${meds.length ? meds.map((m) => `
      ${medCard(m, { actions: false, showCond: true })}
      <div class="hist-edit"><button type="button" class="btn link" data-act="med-edit" data-id="${m.id}">${t('修改 / 删除', 'Edit / delete')}</button></div>`).join('')
    : `<div class="empty">${t('没有记录', 'No records')}</div>`}`;
}

/** One appointment. The tile on the left shows the date, or the time when the date is already in the heading above. */
function apptCard(a, { showDate = true } = {}) {
  const c = cond(a.conditionId);
  const n = daysFromToday(a.date);
  const [y, m, d] = a.date.split('-').map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  const tile = showDate
    ? `<small>${t(`${m}月`, MON_EN[m - 1])}</small><b>${d}</b><small>${t(`周${WD[dow]}`, WD_EN[dow])}</small>`
    : a.time ? `<b class="time">${esc(a.time)}</b>` : '<b>📅</b>';
  const otherYear = y !== new Date().getFullYear();
  return `
  <button type="button" class="appt ${n < 0 ? 'past' : ''}" style="--c:${esc(c.color)}" data-act="appt-edit" data-id="${a.id}">
    <span class="appt-tile">${tile}</span>
    <span class="appt-main">
      <span class="appt-top"><b>${esc(nm(c))}</b>${showDate ? `<span class="rel ${n >= 0 && n <= 1 ? 'soon' : ''}">${relLabel(a.date)}</span>` : ''}</span>
      ${showsAll() ? `<span class="appt-line">👤 ${esc(nm(person(a.personId)))}</span>` : ''}
      ${showDate && (a.time || otherYear) ? `<span class="appt-line when">🕐 ${[otherYear ? y : '', esc(a.time || '')].filter(Boolean).join(' · ')}</span>` : ''}
      ${a.place ? `<span class="appt-line">🏥 ${esc(a.place)}</span>` : ''}
      ${a.doctor ? `<span class="appt-line">👨‍⚕️ ${esc(a.doctor)}</span>` : ''}
      ${a.notes ? `<span class="appt-line muted">📝 ${esc(a.notes)}</span>` : ''}
      ${n < 0 ? '' : `<span class="appt-cal">${a.eventId && !a.calSync
        ? t('✅ 已在 Google 日历', '✅ In Google Calendar')
        : t('⏳ 正在加进 Google 日历…', '⏳ Adding to Google Calendar…')}</span>`}
    </span>
  </button>`;
}

function pageCalendar() {
  view.innerHTML = `
    <div class="field cal-search">
      <label for="q">${t('🔍 搜索', '🔍 Search')}</label>
      <input class="search-box" id="q" type="search" placeholder="${t('病种、医生、药名', 'Condition, doctor, medicine')}" value="${esc(ui.query)}" autocomplete="off">
      <button type="button" class="clear" data-act="clear-search" aria-label="${t('清除', 'Clear')}" ${ui.query ? '' : 'hidden'}>✕</button>
    </div>
    <div id="calBody"></div>`;
  const q = $('#q');
  q.addEventListener('input', () => {
    const had = !!ui.query.trim();
    ui.query = q.value;
    $('[data-act="clear-search"]').hidden = !q.value;
    if (had !== !!ui.query.trim()) calBody(); else if (had) renderResults();
  });
  calBody();
}
function calBody() {
  if (ui.query.trim()) return renderResults();
  const [y, m] = ui.month.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const days = new Date(y, m, 0).getDate();
  const appts = S.appts.filter(forPerson);
  const byDay = {};
  appts.forEach((a) => (byDay[a.date] ||= []).push(a));

  const dows = ui.lang === 'en' ? WD_EN : WD.split('');
  let cells = dows.map((d) => `<div class="cal-dow">${d}</div>`).join('');
  for (let i = 0; i < first.getDay(); i++) cells += '<div class="cal-day blank"></div>';
  for (let d = 1; d <= days; d++) {
    const key = ymd(new Date(y, m - 1, d));
    const list = byDay[key] || [];
    const colors = [...new Set(list.map((a) => cond(a.conditionId).color))].slice(0, 3);
    const cls = [key === today() && 'today', key < today() && 'gone', key === ui.day && 'sel', list.length && 'has'].filter(Boolean).join(' ');
    cells += `<button type="button" class="cal-day ${cls}" data-act="day" data-day="${key}" aria-pressed="${key === ui.day}"
      aria-label="${fmtDate(key)}${list.length ? t(`，${list.length} 个预约`, `, ${list.length} appointment${list.length > 1 ? 's' : ''}`) : ''}"${colors[0] ? ` style="--c:${esc(colors[0])}"` : ''}>
      <span class="num">${d}</span><span class="cal-dots">${colors.map((x) => `<i style="--c:${esc(x)}"></i>`).join('')}</span></button>`;
  }

  const dayList = (byDay[ui.day] || []).sort(sortAppts);
  // the chosen day's appointments are already listed above, so they are left out here (no doubles)
  const upcoming = appts.filter((a) => daysFromToday(a.date) >= 0 && a.date !== ui.day).sort(sortAppts).slice(0, 5);
  const words = [...S.conditions.map((c) => ({ w: nm(c), icon: `<i class="dot" style="--c:${esc(c.color)}"></i>` })),
    ...[...new Set(S.appts.map((a) => a.doctor).filter(Boolean))].map((w) => ({ w, icon: '👨‍⚕️' }))];
  const atToday = ui.day === today() && ui.month === today().slice(0, 7);

  $('#calBody').innerHTML = `
    ${words.length ? `<div class="quick-row">${words.map(({ w, icon }) => `<button type="button" class="chip-btn" data-act="quick" data-q="${esc(w)}">${icon}${esc(w)}</button>`).join('')}</div>` : ''}
    <div class="cal-card">
    <div class="cal-head">
      <div class="title">${t(`${m}月`, MONTH_EN[m - 1])} <small>${y}</small></div>
      ${atToday ? '' : `<button type="button" class="cal-today" data-act="today">${t('今天', 'Today')}</button>`}
      <button type="button" class="cal-nav" data-act="month" data-step="-1" aria-label="${t('上个月', 'Previous month')}">‹</button>
      <button type="button" class="cal-nav" data-act="month" data-step="1" aria-label="${t('下个月', 'Next month')}">›</button>
    </div>
    <div class="cal-grid">${cells}</div>
    </div>

    <div class="cal-sec"><h2>${ui.day === today() ? t('今天', 'Today') : relLabel(ui.day)}</h2><span class="muted">${fmtDate(ui.day)}</span></div>
    ${dayList.length ? dayList.map((a) => apptCard(a, { showDate: false })).join('')
      : `<p class="cal-free">🌿 ${t('这天没有预约', 'No appointments this day')}</p>`}

    <div class="cal-sec"><h2>${dayList.length ? t('其他接下来的预约', 'Other upcoming') : t('接下来的预约', 'Upcoming')}</h2></div>
    ${upcoming.length ? upcoming.map((a) => apptCard(a)).join('') : `<p class="cal-free">${dayList.length ? t('没有其他预约', 'No others') : t('没有接下来的预约', 'Nothing upcoming')}</p>`}
`;
}

function matches(q, ...fields) {
  const hay = fields.join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function renderResults() {
  const box = $('#calBody');
  const q = ui.query.trim();
  // Search matches both languages, whatever language is on screen.
  const appts = S.appts.filter((a) => { // whole family, whoever is picked
    const c = cond(a.conditionId); const p = person(a.personId);
    return matches(q, c.zh, c.en, a.place, a.doctor, a.notes, a.date, fmtDate(a.date, 'zh'), fmtDate(a.date, 'en'), p.zh, p.en);
  });
  const upcoming = appts.filter((a) => daysFromToday(a.date) >= 0).sort(sortAppts);
  const past = appts.filter((a) => daysFromToday(a.date) < 0).sort(sortAppts).reverse();
  const meds = S.meds.filter((m) => {
    const c = cond(m.conditionId); const p = person(m.personId);
    return matches(q, m.name, m.strength, m.notes, c.zh, c.en, p.zh, p.en);
  }).sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || (b.startDate || '').localeCompare(a.startDate || ''));

  const medsHtml = meds.map((m) => `${showsAll() ? `<div class="chips" style="margin-bottom:4px"><span class="chip person">${esc(nm(person(m.personId)))}</span></div>` : ''}${medCard(m, { actions: false, showCond: true })}`).join('');
  box.innerHTML = `
    ${!appts.length && !meds.length ? `<div class="empty" style="margin-top:14px">${t('找不到', 'No results')}</div>` : ''}
    ${upcoming.length ? `<div class="section-label">${t('⏰ 接下来', '⏰ Upcoming')} (${upcoming.length})</div>${upcoming.map((a) => apptCard(a)).join('')}` : ''}
    ${past.length ? `<div class="section-label">${t('🗂 以前的预约', '🗂 Past')} (${past.length})</div>${past.map((a) => apptCard(a)).join('')}` : ''}
    ${meds.length ? `<div class="section-label">${t('💊 药物', '💊 Medicines')} (${meds.length})</div>${medsHtml}` : ''}`;
}

/* Settings: a short menu; each list opens on its own page (#settings/people …) and each item in a form. */
const SET_ICON = {
  lang: 'M5 8l6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6',
  people: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  conditions: 'M20.8 5.6a5.5 5.5 0 0 0-7.8 0l-1 1-1-1a5.5 5.5 0 0 0-7.8 7.8L12 22l8.8-8.6a5.5 5.5 0 0 0 0-7.8z',
  tests: 'M9 2h6v4H9zM15 4h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3M9 12h6M9 16h4',
  sync: 'M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5',
  backup: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
};
const setIcon = (k) => `<svg class="set-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="${SET_ICON[k]}"/></svg>`;
const CHEV = '<svg class="set-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

function pageSettings() {
  const page = { people: setPeople, conditions: setConditions, tests: setTests }[routeArg()];
  if (page) return page();
  const dots = S.conditions.slice(0, 6).map((c) => `<i class="dot" style="--c:${esc(c.color)}"></i>`).join('');
  const row = (k, label, value) => `<a class="set-line" href="#settings/${k}">${setIcon(k)}<b>${label}</b><span class="set-val">${value}</span>${CHEV}</a>`;
  const act = (a, k, label, value = '', cls = '') => `<button type="button" class="set-line ${cls}" data-act="${a}">${setIcon(k)}<b>${label}</b><span class="set-val">${value}</span></button>`;
  view.innerHTML = `
    <div class="set-line set-lang">${setIcon('lang')}<b>${t('语言', 'Language')}</b>${langToggle()}</div>

    <div class="section-label">${t('家里的资料', 'Family records')}</div>
    ${row('people', t('家人', 'Family'), esc(S.people.map(nm).join(t('、', ', '))))}
    ${row('conditions', t('病种', 'Conditions'), dots)}
    ${row('tests', t('检查项目', 'Test items'), t(`${S.tests.length} 项`, String(S.tests.length)))}

    <div class="section-label">App</div>
    ${act('sync', 'sync', t('现在同步', 'Sync now'), esc(fmtTime(ui.syncedAt)))}
    ${act('backup-menu', 'backup', t('备份和还原', 'Backup and restore'))}
    ${act('logout', 'logout', t('登出这部机', 'Log out this phone'), '', 'danger')}

    <p class="version">${t('资料存在家里的 Google Sheet，全家同步。', 'Data is kept in the family Google Sheet and shared with everyone.')}<br>${t('版本', 'Version')} ${APP_VERSION}</p>
    <input type="file" id="importFile" accept="application/json,.json" hidden>`;
}

function setList(title, hint, rows, addAct, addLabel) {
  view.innerHTML = `
    <p><button type="button" class="btn link" data-act="set-back">${t('‹ 返回', '‹ Back')}</button></p>
    <h1>${title}</h1>
    ${hint ? `<p class="hint">${hint}</p>` : ''}
    ${rows.join('')}
    <p><button type="button" class="btn" data-act="${addAct}">${addLabel}</button></p>`;
}
const setItem = (act, x, lead, value = '') => `
  <button type="button" class="set-line" data-act="${act}" data-id="${x.id}">${lead}<b>${esc(nm(x))}</b><span class="set-val">${value}</span>${CHEV}</button>`;
const setPeople = () => setList(t('家人', 'Family'), '',
  S.people.map((p) => setItem('person-edit', p, `<span class="avatar" aria-hidden="true">${esc(initials(nm(p)))}</span>`)),
  'person-add', t('＋ 新增家人', '＋ Add family member'));
const setConditions = () => setList(t('病种', 'Conditions'), '',
  S.conditions.map((c) => setItem('cond-edit', c, `<i class="dot" style="--c:${esc(c.color)}"></i>`)),
  'cond-add', t('＋ 新增病种', '＋ Add condition'));
const setTests = () => setList(t('检查项目', 'Test items'), t('正常范围在「报告」里每一项的图表页面改。', 'Set the normal range on each item\'s chart page, under Report.'),
  S.tests.map((x) => setItem('test-edit', x, '', esc(x.unit))),
  'test-add', t('＋ 新增检查项目', '＋ Add test item'));

const delLink = (act, id, label) => `<button type="button" class="btn danger set-del" data-act="${act}" data-id="${id}">${label}</button>`;
// One name is shown in both languages; an untouched name keeps its own Chinese and English.
const named = (o, v) => (o && v === rawName(o) ? {} : { zh: v, en: v });

function personForm(p) {
  openSheet(`
    <h1>${p ? t('修改家人', 'Edit family member') : t('新增家人', 'Add family member')}</h1>
    <div class="field"><label>${t('名字', 'Name')} *</label><input type="text" name="name" required value="${p ? esc(rawName(p)) : ''}" placeholder="${t('例如 妈妈', 'e.g. Mama')}" autocomplete="off"></div>
    ${p ? delLink('person-del', p.id, t('删除这个家人', 'Delete this person')) : ''}
    ${actions()}`, async (fd) => {
    const v = fd.get('name').trim();
    if (!v) { await tell(t('请填名字。', 'Please fill in the name.')); return false; }
    return run([{ table: 'people', row: { ...(p || { id: uid() }), ...named(p, v) } }]);
  });
}

const COND_COLORS = ['#d9822b', '#2f7d5b', '#5b6bbf', '#8a4f9e', '#c2528b', '#2a8fa3', '#8b6b3d', '#6b7785'];
function condForm(c) {
  const free = COND_COLORS.find((x) => !S.conditions.some((o) => o.color === x)) || COND_COLORS[2]; // a colour nobody uses yet
  const now = c?.color || free;
  openSheet(`
    <h1>${c ? t('修改病种', 'Edit condition') : t('新增病种', 'Add condition')}</h1>
    <div class="field"><label>${t('病名', 'Condition')} *</label><input type="text" name="name" required value="${c ? esc(rawName(c)) : ''}" placeholder="${t('例如 高血压', 'e.g. High blood pressure')}" autocomplete="off"></div>
    <div class="swatch-title">${t('颜色', 'Colour')}</div>
    <div class="swatches">
      ${COND_COLORS.map((x, i) => `<button type="button" class="swatch" style="--c:${x}" data-act="pick-color" data-color="${x}" aria-pressed="${x === now}" aria-label="${t('颜色', 'Colour')} ${i + 1}"></button>`).join('')}
      <label class="swatch-own">${t('自选', 'Other')}<input type="color" name="color" value="${esc(now)}"></label>
    </div>
    ${c ? delLink('cond-del', c.id, t('删除这个病种', 'Delete this condition')) : ''}
    ${actions()}`, async (fd) => {
    const v = fd.get('name').trim();
    if (!v) { await tell(t('请填病名。', 'Please fill in the condition.')); return false; }
    return run([{ table: 'conditions', row: { ...(c || { id: uid() }), ...named(c, v), color: fd.get('color') } }]);
  });
  const own = form.querySelector('[name="color"]');
  own.addEventListener('input', () => markSwatch(own.value));
}
function markSwatch(color) {
  form.querySelectorAll('.swatch').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.color === color)));
}

function testForm(x) {
  openSheet(`
    <h1>${x ? t('修改检查项目', 'Edit test item') : t('新增检查项目', 'Add test item')}</h1>
    <div class="field"><label>${t('中文名', 'Chinese name')}</label><input type="text" name="zh" value="${esc(x?.zh)}" placeholder="例如 血糖" autocomplete="off"></div>
    <div class="field"><label>${t('英文名', 'English name')}</label><input type="text" name="en" value="${esc(x?.en)}" placeholder="e.g. Glucose" autocomplete="off"></div>
    <div class="field"><label>${t('单位', 'Unit')}</label><input type="text" name="unit" value="${esc(x?.unit)}" placeholder="${t('例如 mmol/L', 'e.g. mmol/L')}" autocomplete="off"></div>
    ${x ? delLink('test-del', x.id, t('删除这一项', 'Delete this item')) : ''}
    ${actions()}`, async (fd) => {
    const row = { zh: fd.get('zh').trim(), en: fd.get('en').trim(), unit: fd.get('unit').trim() };
    if (!row.zh && !row.en) { await tell(t('中文名或英文名，最少填一个。', 'Fill in at least one name.')); return false; }
    return run([{ table: 'tests', row: { ...(x || { id: uid(), kind: 'num', low: '', high: '' }), ...row } }]);
  });
}

function backupMenu() {
  openSheet(`
    <h1>${t('备份和还原', 'Backup and restore')}</h1>
    <button type="button" class="btn menu-item" data-act="export">${t('下载备份', 'Download a backup')}<small>${t('把全家的资料存成一个文件', 'Saves the whole family\'s data as one file')}</small></button>
    <button type="button" class="btn menu-item danger" data-act="import">${t('用备份还原', 'Restore from a backup')}<small>${t('会取代现在全家的资料', 'Replaces the whole family\'s current data')}</small></button>
    <button type="button" class="btn menu-item" data-act="close-sheet">${t('取消', 'Cancel')}</button>`, () => false);
}

/* ---------- forms ---------- */
/** Floating labels (see .field in app.css): tie each label to its box, and give every text box a
 *  placeholder, because the CSS knows a box is empty by :placeholder-shown. */
function wireFields(root) {
  root.querySelectorAll('.field').forEach((f, i) => {
    const label = f.querySelector('label');
    const box = f.querySelector('input, select, textarea');
    if (!label || !box) return;
    box.id ||= `f-${box.name || i}`;
    label.htmlFor = box.id;
    if (box.matches('input, textarea') && !box.placeholder) box.placeholder = ' ';
  });
}

function openSheet(html, onSubmit) {
  form.innerHTML = (ui.offline ? `<div class="banner" style="margin:-16px -16px 12px">📴 ${offlineMsg()}</div>` : '') + html;
  wireFields(form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const ok = await onSubmit(new FormData(form), e.submitter);
    if (ok !== false) sheet.close();
  };
  if (sheet.open) { // coming from the ⋮ menu: same sheet, new content
    sheet.scrollTop = 0;
    form.querySelector('select, input')?.focus();
  } else sheet.showModal();
}

function options(list, selected) {
  return list.map((o) => `<option value="${o.id}" ${o.id === selected ? 'selected' : ''}>${esc(nm(o))}</option>`).join('');
}
function datalist(id, values) {
  return `<datalist id="${id}">${[...new Set(values.filter(Boolean))].map((v) => `<option value="${esc(v)}">`).join('')}</datalist>`;
}
const actions = (extra = '') => `
  <div class="sheet-actions">
    <button type="button" class="btn" data-act="close-sheet">${t('取消', 'Cancel')}</button>
    ${extra}
    <button type="submit" class="btn primary" value="save">${t('保存', 'Save')}</button>
  </div>`;

/** ⋮ on a medicine card. Kept off the card itself so nobody taps "Stop" by accident. */
/** The ＋ in the middle of the bottom bar: the same short list on every page. */
function addMenu() {
  const item = (act, icon, label, kind = '') => `
    <button type="button" class="btn menu-item add-item" data-act="${act}" ${kind ? `data-kind="${kind}"` : ''}><span>${icon}</span>${label}</button>`;
  openSheet(`
    <h1>${t('要加什么？', 'What to add?')}</h1>
    ${item('log-add', '🩸', t('血糖', 'Blood sugar'), 'glucose')}
    ${item('log-add', '⚖️', t('体重', 'Weight'), 'weight')}
    ${item('appt-add', '📅', t('预约', 'Appointment'))}
    ${item('med-add', '💊', t('药物', 'Medicine'))}
    ${item('result-add', '📈', t('报告', 'Test report'))}
    <button type="button" class="btn menu-item" data-act="close-sheet">${t('取消', 'Cancel')}</button>
  `, () => false);
}

function medMenu(m) {
  const item = (act, label, hint, cls = '') => `
    <button type="button" class="btn menu-item ${cls}" data-act="${act}" data-id="${m.id}">${label}<small>${hint}</small></button>`;
  openSheet(`
    <h1>${esc(m.name)} ${esc(m.strength)}</h1>
    <p class="hint">📅 ${t(`从 ${fmtDate(m.startDate)} 开始`, `Since ${fmtDate(m.startDate)}`)}</p>
    ${item('med-change', t('换药 / 改剂量', 'Change dose'), t('医生改了剂量，旧的会留在历史', 'The doctor changed it; the old one stays in history'))}
    ${item('med-edit', t('修改资料', 'Edit details'), t('打错字时用', 'To fix a typing mistake'))}
    ${item('med-stop', t('停药', 'Stop'), t('医生叫停，不再吃', 'The doctor stopped this medicine'), 'danger')}
    <button type="button" class="btn menu-item" data-act="close-sheet">${t('取消', 'Cancel')}</button>
  `, () => false);
}

/** mode: 'add' | 'edit' | 'change' */
function medForm(mode, m = {}) {
  const titles = {
    add: t('新增药物', 'Add medicine'),
    edit: t('修改', 'Edit medicine'),
    change: t('换药 / 改剂量', 'Change dose'),
  };
  const startDefault = mode === 'change' ? today() : (m.startDate || today());
  const old = `${esc(m.name)} ${esc(m.strength)}`.trim();
  openSheet(`
    <h1>${titles[mode]}</h1>
    ${mode === 'change' ? `<p class="hint">${t(`旧的「${old}」会移到用药历史。`, `The old "${old}" moves to medicine history.`)}</p>` : ''}
    <div class="field"><label>${t('谁', 'Who')}</label><select name="personId">${options(S.people, m.personId || ui.person)}</select></div>
    <div class="field"><label>${t('什么病', 'Condition')}</label><select name="conditionId">${options(S.conditions, m.conditionId)}</select></div>
    <div class="field"><label>${t('药名', 'Medicine name')} *</label>
      <input type="text" name="name" required value="${esc(m.name)}" placeholder="${t('照药盒上的名字，例如 Metformin', 'Name on the box, e.g. Metformin')}" list="dl-meds" autocapitalize="words">
      ${datalist('dl-meds', S.meds.map((x) => x.name))}</div>
    <div class="field"><label>${t('剂量', 'Strength')}</label><input type="text" name="strength" value="${esc(m.strength)}" placeholder="${t('例如 500mg', 'e.g. 500mg')}"></div>
    <div class="field"><label>${mode === 'change' ? t('新剂量开始日期', 'New dose starts on') : t('开始吃的日期', 'Started on')}</label><input type="date" name="startDate" value="${startDefault}" required></div>
    ${mode === 'edit' && !isActive(m) ? `<div class="field"><label>${t('停药日期', 'Stopped on')}</label><input type="date" name="endDate" value="${esc(m.endDate)}"></div>` : ''}
    <div class="field"><label>${t('备注', 'Notes')}</label><textarea name="notes" placeholder="${t('例如：血糖低过4就不要吃', 'e.g. Skip if blood sugar is below 4')}">${esc(m.notes)}</textarea></div>
    ${actions(mode === 'edit' ? `<button type="button" class="btn danger" data-act="med-delete" data-id="${m.id}">${t('删除', 'Delete')}</button>` : '')}
  `, async (fd) => {
    const data = {
      personId: fd.get('personId'),
      conditionId: fd.get('conditionId'),
      name: fd.get('name').trim(),
      strength: fd.get('strength').trim(),
      startDate: fd.get('startDate'),
      notes: fd.get('notes').trim(),
    };
    ui.person = data.personId;
    if (mode === 'edit') {
      const endDate = fd.has('endDate') ? (fd.get('endDate') || m.endDate) : m.endDate;
      return run([{ table: 'meds', row: { ...m, ...data, endDate } }]);
    }
    const ops = [];
    if (mode === 'change') ops.push({ table: 'meds', row: { ...m, endDate: data.startDate, stopReason: 'changed' } });
    ops.push({ table: 'meds', row: { id: uid(), ...data, endDate: '', stopReason: '', prevId: mode === 'change' ? m.id : '' } });
    return run(ops);
  });
}

function stopForm(m) {
  const name = `<b>${esc(m.name)} ${esc(m.strength)}</b>`;
  openSheet(`
    <h1>${t('停药', 'Stop medicine')}</h1>
    <p>${t(`${name} 会移到用药历史。`, `${name} will move to medicine history.`)}</p>
    <div class="field"><label>${t('停药日期', 'Stopped on')}</label><input type="date" name="endDate" value="${today()}" required></div>
    <div class="field"><label>${t('原因', 'Reason')}</label><input type="text" name="reason" placeholder="${t('例如：医生叫停', 'e.g. Doctor stopped it')}"></div>
    ${actions()}
  `, (fd) => run([{
    table: 'meds',
    row: { ...m, endDate: fd.get('endDate'), stopReason: fd.get('reason').trim() || 'stopped' },
  }]));
}

/** preset: starting values for a new appointment (the next one after a visit). */
function apptForm(a, preset) {
  const isNew = !a;
  a = a || { personId: ui.person, conditionId: S.conditions[0]?.id, date: ui.day, time: '09:00', ...preset };
  openSheet(`
    <h1>${isNew ? t('新增预约', 'Add appointment') : t('预约', 'Appointment')}</h1>
    <div class="field"><label>${t('谁', 'Who')}</label><select name="personId">${options(S.people, a.personId)}</select></div>
    <div class="field"><label>${t('看什么病', 'Condition')}</label><select name="conditionId">${options(S.conditions, a.conditionId)}</select></div>
    <div class="field"><label>${t('日期', 'Date')} *</label><input type="date" name="date" value="${esc(a.date)}" required></div>
    <div class="field"><label>${t('时间', 'Time')}</label><input type="time" name="time" value="${esc(a.time)}"></div>
    <div class="field"><label>${t('医院 / 诊所', 'Hospital / clinic')}</label>
      <input type="text" name="place" value="${esc(a.place)}" list="dl-places" placeholder="${t('例如 HTAA', 'e.g. HTAA')}">${datalist('dl-places', S.appts.map((x) => x.place))}</div>
    <div class="field"><label>${t('医生', 'Doctor')}</label>
      <input type="text" name="doctor" value="${esc(a.doctor)}" list="dl-docs" placeholder="${t('例如 Dr. Lim', 'e.g. Dr. Lim')}">${datalist('dl-docs', S.appts.map((x) => x.doctor))}</div>
    <div class="field"><label>${t('备注', 'Notes')}</label><textarea name="notes" placeholder="${t('例如：要空腹、带药、带报告', 'e.g. Fasting; bring medicines and reports')}">${esc(a.notes)}</textarea></div>
    ${actions(isNew ? '' : `<button type="button" class="btn danger" data-act="appt-delete" data-id="${a.id}">${t('删除', 'Delete')}</button>`)}
  `, async (fd) => {
    const data = {
      personId: fd.get('personId'), conditionId: fd.get('conditionId'), date: fd.get('date'), time: fd.get('time'),
      place: fd.get('place').trim(), doctor: fd.get('doctor').trim(), notes: fd.get('notes').trim(),
    };
    ui.day = data.date;
    ui.month = data.date.slice(0, 7);
    return run([{ table: 'appts', row: isNew ? { id: uid(), ...data } : { ...a, ...data } }]);
  });
}

/* ---------- test results (HbA1c, ALT, blood pressure…) ---------- */
// A result's value is text: "7.2", or "130/80" for blood pressure (kind 'bp').
const testOf = (id) => S.tests.find((x) => x.id === id) || { id, zh: '?', en: '?', unit: '', kind: 'num' };
/** Test name, both languages: the screen's language first, the other one small beside it. */
function testName(tst, lang = ui.lang) {
  const main = nm(tst, lang);
  // drop what the main name already says ("ALT 肝指数" next to "ALT" → just 肝指数)
  const other = String((lang === 'en' ? tst.zh : tst.en) || '').replace(main, '').trim();
  return `${esc(main)}${other && !main.includes(other) ? ` <small class="alt-name">${esc(other)}</small>` : ''}`;
}
const nums = (r) => String(r.value).split('/').map((x) => parseFloat(x));
const valueOk = (tst, v) => (tst.kind === 'bp' ? /^\d{2,3}\s*\/\s*\d{2,3}$/.test(v) : /^-?\d+(\.\d+)?$/.test(v));
const tidy = (tst, v) => (tst.kind === 'bp' ? v.replace(/\s/g, '') : v);
function resultsFor(pid, testId) {
  return S.results.filter((r) => r.personId === pid && (!testId || r.testId === testId))
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}
/** Outside the normal range the family copied from the lab report? (none set → never flagged) */
function outOfRange(tst, r) {
  const lo = parseFloat(tst.low); const hi = parseFloat(tst.high);
  const v = nums(r)[0];
  return (!Number.isNaN(lo) && v < lo) || (!Number.isNaN(hi) && v > hi);
}
function rangeText(tst) {
  if (tst.low && tst.high) return `${tst.low} – ${tst.high}`;
  if (tst.high) return `≤ ${tst.high}`;
  if (tst.low) return `≥ ${tst.low}`;
  return '';
}
/** Where the value sits against the range copied from the lab report. No range filled in → no bar (the app never supplies its own). */
function rangeBar(tst, r) {
  const lo = parseFloat(tst.low); const hi = parseFloat(tst.high);
  const v = nums(r)[0];
  const hasLo = !Number.isNaN(lo); const hasHi = !Number.isNaN(hi);
  if ((!hasLo && !hasHi) || Number.isNaN(v) || (hasLo && hasHi && hi <= lo) || (!hasLo && hi <= 0) || (!hasHi && lo <= 0)) return '';
  const [min, max] = hasLo && hasHi ? [lo - (hi - lo) / 2, hi + (hi - lo) / 2] : hasHi ? [0, hi * 1.5] : [lo * 0.5, lo * 1.5];
  const pos = (n) => Math.round(Math.min(97, Math.max(3, ((n - min) / (max - min)) * 100)) * 10) / 10;
  const left = hasLo ? pos(lo) : 0; const right = hasHi ? pos(hi) : 100;
  const out = outOfRange(tst, r);
  return `<span class="rbar" role="img" aria-label="${t('正常范围', 'Normal range')} ${esc(rangeText(tst))}, ${out ? t('超出', 'outside') : t('在范围内', 'inside')}">
    <span class="rbar-track"><i class="ok" style="left:${left}%;width:${right - left}%"></i><i class="at ${out ? 'out' : ''}" style="left:${pos(v)}%"></i></span>
    ${hasLo ? `<small style="left:${left}%">${esc(tst.low)}</small>` : ''}${hasHi ? `<small style="left:${right}%">${esc(tst.high)}</small>` : ''}</span>`;
}
function fmtMonth(s, lang = ui.lang) {
  const [y, m] = s.split('-').map(Number);
  return lang === 'en' ? `${MON_EN[m - 1]} ${y}` : `${y}年${m}月`;
}

// Chart colours (checked for colour-blind safety on the card colour). Blood pressure also uses
// circle vs square points and end labels, so it never relies on colour alone.
const SERIES = ['#2463a6', '#c2661a'];

/**
 * Trend chart as SVG. big=false → small line for the list; big=true → axes, labels and tap readout.
 * Dates are spaced by real time, so a long gap between check-ups looks long.
 */
function chartSvg(tst, rows, { big = false, mini = false } = {}) {
  const W = mini ? 130 : 340; const H = big ? 210 : mini ? 44 : 64;
  const pad = big ? { l: 40, r: 50, t: 14, b: 28 } : { l: 6, r: 10, t: 8, b: 8 };
  const series = tst.kind === 'bp' ? [0, 1] : [0];
  const pts = rows.map((r) => ({ r, x: new Date(r.time ? `${r.date}T${r.time}` : r.date).getTime(), v: nums(r) }))
    .filter((p) => series.every((i) => !Number.isNaN(p.v[i])));
  if (!pts.length) return '';
  const lo = parseFloat(tst.low); const hi = parseFloat(tst.high);
  const all = pts.flatMap((p) => series.map((i) => p.v[i]));
  if (!Number.isNaN(lo)) all.push(lo);
  if (!Number.isNaN(hi)) all.push(hi);
  let y0 = Math.min(...all); let y1 = Math.max(...all);
  const gap = (tst.minSpan || 0) - (y1 - y0); // tiny day-to-day changes must not look like big jumps
  if (gap > 0) { y0 -= gap / 2; y1 += gap / 2; }
  const span = y1 - y0 || Math.abs(y1) * 0.2 || 1;
  y0 -= span * 0.15; y1 += span * 0.15;
  const x0 = pts[0].x; const x1 = pts[pts.length - 1].x;
  const X = (x) => (x1 === x0 ? (pad.l + W - pad.r) / 2 : pad.l + ((x - x0) / (x1 - x0)) * (W - pad.l - pad.r));
  const Y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * (H - pad.t - pad.b);
  const f = (n) => Math.round(n * 10) / 10;
  let svg = '';

  // normal range from the lab report: a soft band
  if (!Number.isNaN(lo) || !Number.isNaN(hi)) {
    const top = Y(Number.isNaN(hi) ? y1 : hi); const bot = Y(Number.isNaN(lo) ? y0 : lo);
    svg += `<rect x="${pad.l}" y="${f(top)}" width="${W - pad.l - pad.r}" height="${f(Math.max(bot - top, 1))}" class="ch-band"/>`;
  }
  if (big) {
    // 3 recessive grid lines with values, first/last date under the axis
    [y0 + (y1 - y0) * 0.1, (y0 + y1) / 2, y1 - (y1 - y0) * 0.1].forEach((v) => {
      const yy = f(Y(v));
      svg += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}" class="ch-grid"/>
        <text x="${pad.l - 6}" y="${yy + 4}" class="ch-axis" text-anchor="end">${+v.toFixed(v < 20 ? 1 : 0)}</text>`;
    });
    const short = x1 - x0 < 62 * 864e5;
    const lab = (d) => {
      if (!short) return fmtMonth(d);
      const [, mm, dd] = d.split('-').map(Number);
      return ui.lang === 'en' ? `${dd} ${MON_EN[mm - 1]}` : `${mm}月${dd}日`;
    };
    svg += `<text x="${pad.l}" y="${H - 6}" class="ch-axis">${lab(pts[0].r.date)}</text>`;
    if (pts.length > 1) svg += `<text x="${W - pad.r}" y="${H - 6}" class="ch-axis" text-anchor="end">${lab(pts[pts.length - 1].r.date)}</text>`;
  }
  series.forEach((i) => {
    const c = SERIES[i];
    const d = pts.map((p, k) => `${k ? 'L' : 'M'}${f(X(p.x))},${f(Y(p.v[i]))}`).join(' ');
    if (pts.length > 1) svg += `<path d="${d}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const shown = big ? pts : pts.slice(-1); // small chart: only the latest point
    shown.forEach((p) => {
      const cx = f(X(p.x)); const cy = f(Y(p.v[i]));
      svg += i === 0
        ? `<circle cx="${cx}" cy="${cy}" r="4.5" fill="${c}" class="ch-pt"/>`
        : `<rect x="${cx - 4.5}" y="${cy - 4.5}" width="9" height="9" rx="1.5" fill="${c}" class="ch-pt"/>`;
    });
    if (big) { // direct label at the end of each line: latest value (+ which one, for blood pressure)
      const last = pts[pts.length - 1];
      const name = tst.kind === 'bp' ? (i === 0 ? t('上', 'Sys') : t('下', 'Dia')) + ' ' : '';
      svg += `<text x="${f(X(last.x)) + 9}" y="${f(Y(last.v[i])) + 4}" class="ch-label">${name}${last.v[i]}</text>`;
    }
  });
  if (big) svg += `<line class="ch-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`;
  const data = big ? ` data-xs="${pts.map((p) => f(X(p.x))).join(',')}" data-ids="${pts.map((p) => p.r.id).join(',')}"` : '';
  return `<svg class="chart ${big ? 'big' : 'spark'}" viewBox="0 0 ${W} ${H}" role="img"${data}
    aria-label="${esc(nm(tst))} ${t('趋势图', 'trend chart')}">${svg}</svg>`;
}

/** Tap / drag on the big chart: line + readout of the nearest check-up. */
function wireChart(svg = $('svg.chart.big'), readout = $('#chartReadout'), find = (id) => {
  const r = S.results.find((z) => z.id === id);
  return `📍 ${fmtDate(r.date)}：<b>${esc(r.value)}</b> ${esc(testOf(r.testId).unit)}`;
}) {
  if (!svg) return;
  const xs = svg.dataset.xs.split(',').map(Number);
  const ids = svg.dataset.ids.split(',');
  const cross = svg.querySelector('.ch-cross');
  const show = (e) => {
    const box = svg.getBoundingClientRect();
    const x = ((e.clientX - box.left) / box.width) * 340;
    let k = 0;
    xs.forEach((v, i) => { if (Math.abs(v - x) < Math.abs(xs[k] - x)) k = i; });
    cross.setAttribute('x1', xs[k]); cross.setAttribute('x2', xs[k]); cross.setAttribute('visibility', 'visible');
    readout.innerHTML = find(ids[k]);
  };
  svg.addEventListener('pointerdown', show);
  svg.addEventListener('pointermove', (e) => { if (e.buttons || e.pointerType === 'mouse') show(e); });
}

function change(rows) {
  if (rows.length < 2) return '';
  const a = nums(rows[rows.length - 2])[0]; const b = nums(rows[rows.length - 1])[0];
  const d = Math.round((b - a) * 100) / 100;
  if (!d) return `<span class="delta">${t('和上次一样', 'Same as last time')}</span>`;
  return `<span class="delta">${t(`比上次 ${d > 0 ? '▲' : '▼'} ${Math.abs(d)}`, `${d > 0 ? '▲' : '▼'} ${Math.abs(d)} vs last time`)}</span>`;
}
const flag = () => `<span class="flag">⚠️ ${t('超出范围', 'Outside range')}</span>`;

function pageResults() {
  const name = esc(nm(person(ui.person)));
  const groups = S.tests.map((tst) => ({ tst, rows: resultsFor(ui.person, tst.id) })).filter((g) => g.rows.length);
  view.innerHTML = `
    <h1>${t(`${name}的检查报告`, `${name}'s reports`)}</h1>
    ${groups.length && !groups.some((g) => rangeText(g.tst)) ? `<p class="muted">${t('💡 点一项，填报告上的「正常范围」，就会显示范围条。', '💡 Tap an item and fill in the normal range from the report to see a range bar.')}</p>` : ''}
    ${groups.length ? groups.map(({ tst, rows }) => {
      const last = rows[rows.length - 1];
      return `
      <button type="button" class="card result-card" data-act="test-open" data-id="${tst.id}">
        <div class="result-top">
          <span class="result-name">${testName(tst)}</span>
          <span class="result-value">${esc(last.value)} <small>${esc(tst.unit)}</small></span>
        </div>
        <div class="result-sub">${[outOfRange(tst, last) ? flag() : '', fmtDate(last.date), change(rows)].filter(Boolean).join(' · ')}</div>
        ${rangeBar(tst, last)}
        ${rows.length > 1 ? chartSvg(tst, rows) : ''}
      </button>`;
    }).join('')
    : `<div class="empty">${t('还没有检查结果。<br>按下面的 ＋，照报告填。', 'No reports yet.<br>Tap ＋ below and copy them from the lab report.')}</div>`}`;
}

function pageTest() {
  const tst = testOf(routeArg());
  const rows = resultsFor(ui.person, tst.id);
  const range = rangeText(tst);
  view.innerHTML = `
    <p><a class="btn link" href="#results">${t('‹ 返回', '‹ Back')}</a></p>
    <h1>${testName(tst)} <small>${esc(tst.unit)}</small></h1>
    <p class="muted">${esc(nm(person(ui.person)))}</p>
    ${rows.length ? `
      ${tst.kind === 'bp' ? `<div class="legend"><span><i class="lg-dot"></i>${t('上压（收缩压）', 'Systolic')}</span><span><i class="lg-sq"></i>${t('下压（舒张压）', 'Diastolic')}</span></div>` : ''}
      ${chartSvg(tst, rows, { big: true })}
      <div id="chartReadout" class="readout">${t('👆 点图看每次的数字', '👆 Tap the chart to see each result')}</div>` : ''}
    <div class="range-row">
      <span>${t('正常范围（照报告）', 'Normal range (from report)')}：<b>${range ? `${esc(range)} ${esc(tst.unit)}` : t('没填', 'not set')}</b></span>
      <button type="button" class="btn small" data-act="test-range" data-id="${tst.id}">${t('修改', 'Edit')}</button>
    </div>
    ${rows.length ? rangeBar(tst, rows[rows.length - 1]) : ''}
    <div class="section-label">${t('全部记录', 'All records')} (${rows.length})</div>
    ${rows.length ? `<table class="result-table">
      ${rows.slice().reverse().map((r) => `
        <tr data-act="result-edit" data-id="${r.id}">
          <td>${fmtDate(r.date)}${r.notes ? `<br><small>📝 ${esc(r.notes)}</small>` : ''}</td>
          <td class="num">${esc(r.value)}${outOfRange(tst, r) ? ' ⚠️' : ''}</td>
          <td class="edit">✏️</td>
        </tr>`).join('')}
    </table>` : `<div class="empty">${t('没有记录', 'No records')}</div>`}`;
  wireChart();
}

/** New results: one form for a whole lab report (fill only what the report has). r = one result to edit. */
function resultForm(r) {
  const isNew = !r;
  const only = route() === 'test' ? routeArg() : '';
  const list = isNew ? S.tests.filter((x) => !only || x.id === only) : [testOf(r.testId)];
  openSheet(`
    <h1>${isNew ? t('新增检查结果', 'Add report') : t('修改检查结果', 'Edit test result')}</h1>
    ${isNew && !only ? `<p class="hint">${t('照报告填，没有的项目留空就好。', 'Fill in what the report has; leave the rest empty.')}</p>` : ''}
    <div class="field"><label>${t('谁', 'Who')}</label><select name="personId">${options(S.people, r?.personId || ui.person)}</select></div>
    <div class="field"><label>${t('检查日期', 'Test date')} *</label><input type="date" name="date" value="${esc(r?.date || today())}" required></div>
    ${list.map((tst) => `
      <div class="field result-field"><label for="v-${tst.id}">${testName(tst)} <small>${esc(tst.unit)}</small></label>
        <input id="v-${tst.id}" type="text" name="v-${tst.id}" value="${esc(r?.value)}"
          inputmode="${tst.kind === 'bp' ? 'text' : 'decimal'}" placeholder="${tst.kind === 'bp' ? t('例如 130/80', 'e.g. 130/80') : ''}" autocomplete="off"></div>`).join('')}
    <div class="field"><label>${t('备注', 'Notes')}</label><input type="text" name="notes" value="${esc(r?.notes)}" placeholder="${t('例如：空腹、HTAA 化验', 'e.g. fasting, HTAA lab')}"></div>
    ${actions(isNew ? '' : `<button type="button" class="btn danger" data-act="result-delete" data-id="${r.id}">${t('删除', 'Delete')}</button>`)}
  `, async (fd) => {
    const base = { personId: fd.get('personId'), date: fd.get('date'), notes: fd.get('notes').trim() };
    const ops = [];
    for (const tst of list) {
      const v = String(fd.get(`v-${tst.id}`) || '').trim();
      if (!v) continue;
      if (!valueOk(tst, v)) {
        await tell(t(`「${nm(tst)}」的数字不对：${v}${tst.kind === 'bp' ? '\n血压请这样填：130/80' : ''}`,
          `"${nm(tst)}" is not a valid number: ${v}${tst.kind === 'bp' ? '\nWrite blood pressure like 130/80' : ''}`));
        return false;
      }
      ops.push({ table: 'results', row: { ...(r || { id: uid(), testId: tst.id }), ...base, value: tidy(tst, v) } });
    }
    if (!ops.length) { await tell(t('最少要填一个数字。', 'Fill in at least one result.')); return false; }
    ui.person = base.personId;
    return run(ops);
  });
}

function rangeForm(tst) {
  openSheet(`
    <h1>${t('正常范围', 'Normal range')} <small>${testName(tst)}</small></h1>
    <p class="hint">${t('照化验报告上印的「参考范围 / Reference range」填。不知道就留空。', 'Copy the "reference range" printed on the lab report. Leave empty if unsure.')}
      ${tst.kind === 'bp' ? `<br>${t('血压只看上压（收缩压）。', 'For blood pressure this is the systolic (top) number.')}` : ''}</p>
    <div class="field"><label>${t('最低', 'Lowest')} <small>${esc(tst.unit)}</small></label><input type="text" name="low" inputmode="decimal" value="${esc(tst.low)}"></div>
    <div class="field"><label>${t('最高', 'Highest')} <small>${esc(tst.unit)}</small></label><input type="text" name="high" inputmode="decimal" value="${esc(tst.high)}"></div>
    ${actions()}
  `, async (fd) => {
    const low = fd.get('low').trim(); const high = fd.get('high').trim();
    if ([low, high].some((v) => v && Number.isNaN(Number(v)))) { await tell(t('请填数字。', 'Please enter numbers.')); return false; }
    return run([{ table: 'tests', row: { ...tst, low, high } }]);
  });
}

/* ---------- daily log: blood sugar and weight measured at home ---------- */
const GLUCOSE = { zh: '血糖', en: 'Blood sugar', kind: 'num', unit: 'mmol/L', minSpan: 2 };
const WEIGHT = { zh: '体重', en: 'Weight', kind: 'num', unit: 'kg', minSpan: 4 };
const TAGS = ['fasting', 'after', 'bedtime', 'other'];
const tagName = (g, lang = ui.lang) => ({
  fasting: lang === 'en' ? 'Fasting' : '空腹',
  after: lang === 'en' ? '2h after meal' : '饭后2小时',
  bedtime: lang === 'en' ? 'Bedtime' : '睡前',
  other: lang === 'en' ? 'Other' : '其他',
})[g] || '';
const tagShort = (g) => ({ fasting: t('空腹', 'Fasting'), after: t('饭后', 'After meal'), bedtime: t('睡前', 'Bedtime'), other: t('其他', 'Other') })[g];
const byTime = (a, b) => `${a.date} ${a.time || ''}`.localeCompare(`${b.date} ${b.time || ''}`);
const logsFor = (pid, kind) => S.logs.filter((x) => x.personId === pid && x.kind === kind).sort(byTime);
const nowHM = () => { const d = new Date(); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const when = (x) => `${fmtDate(x.date)}${x.time ? ` ${x.time}` : ''}`;

function pageLog() {
  const pid = ui.person;
  const name = esc(nm(person(pid)));
  const glu = logsFor(pid, 'glucose');
  const wt = logsFor(pid, 'weight');
  const gluShown = glu;
  const latest = (rows, unit) => {
    const x = rows[rows.length - 1];
    return x ? `<div class="log-latest"><b>${esc(x.value)}</b> <span>${unit}</span>
      <span class="muted">${when(x)}${x.tag ? `<span class="tag">${tagName(x.tag)}</span>` : ''}</span></div>` : '';
  };
  const list = (rows) => `<table class="result-table">${rows.slice(-15).reverse().map((x) => `
      <tr data-act="log-edit" data-id="${x.id}">
        <td>${when(x)}${x.tag ? `<span class="tag">${tagName(x.tag)}</span>` : ''}${x.notes ? `<br><small>📝 ${esc(x.notes)}</small>` : ''}</td>
        <td class="num">${esc(x.value)}</td><td class="edit">✏️</td>
      </tr>`).join('')}</table>`;
  view.innerHTML = `
    <p><a class="btn link" href="#home">${t('‹ 返回', '‹ Back')}</a></p>
    <h1>${t(`${name}的记录`, `${name}'s log`)}</h1>
    <p class="muted">${t('在家量的血糖和体重。', 'Blood sugar and weight measured at home.')}</p>
    <div class="log-add">
      <button type="button" class="btn primary" data-act="log-add" data-kind="glucose">＋ 🩸 ${t('血糖', 'Blood sugar')}</button>
      <button type="button" class="btn primary" data-act="log-add" data-kind="weight">＋ ⚖️ ${t('体重', 'Weight')}</button>
    </div>

    <div class="log-section">
      <div class="section-label">🩸 ${t('血糖', 'Blood sugar')} <small>mmol/L</small></div>
      ${glu.length ? `
        ${latest(glu, 'mmol/L')}
        ${gluShown.length > 1 ? `${chartSvg(GLUCOSE, gluShown, { big: true }).replace('class="chart big"', 'class="chart big" id="chartGlu"')}
          <div id="readGlu" class="readout">${t('👆 点图看每次的数字', '👆 Tap the chart to see each reading')}</div>` : ''}
        ${list(glu)}`
      : `<div class="empty">${t('还没有血糖记录。按上面「＋ 血糖」。', 'No blood sugar readings yet. Tap "＋ Blood sugar" above.')}</div>`}
    </div>

    <div class="log-section">
      <div class="section-label">⚖️ ${t('体重', 'Weight')} <small>kg</small></div>
      ${wt.length ? `
        ${latest(wt, 'kg')}
        ${wt.length > 1 ? `${chartSvg(WEIGHT, wt, { big: true }).replace('class="chart big"', 'class="chart big" id="chartWt"')}
          <div id="readWt" class="readout">${t('👆 点图看每次的数字', '👆 Tap the chart to see each reading')}</div>` : ''}
        ${list(wt)}`
      : `<div class="empty">${t('还没有体重记录。按上面「＋ 体重」。', 'No weight readings yet. Tap "＋ Weight" above.')}</div>`}
    </div>`;
  const read = (unit) => (id) => {
    const x = S.logs.find((z) => z.id === id);
    return `📍 ${when(x)}：<b>${esc(x.value)}</b> ${unit}${x.tag ? `<span class="tag">${tagName(x.tag)}</span>` : ''}`;
  };
  wireChart($('#chartGlu'), $('#readGlu'), read('mmol/L'));
  wireChart($('#chartWt'), $('#readWt'), read('kg'));
}

/** Add (kind given) or edit (x given) one reading. */
/** Add (kind given) or edit (x given) one reading. The number is picked with a slider + − / ＋, no typing. */
const SLIDER = {
  glucose: { min: 2, max: 25, step: 0.1, start: 6.0, unit: 'mmol/L' },
  weight: { min: 30, max: 150, step: 0.1, start: 65.0, unit: 'kg' },
};
function logForm(kind, x) {
  kind = x?.kind || kind;
  const glu = kind === 'glucose';
  const cfg = SLIDER[kind];
  const pid = x?.personId || ui.person;
  const last = logsFor(pid, kind).pop(); // new reading starts at the last one: usually only a small nudge is needed
  const clamp = (n) => Math.min(cfg.max, Math.max(cfg.min, Math.round(n * 10) / 10));
  const v0 = clamp(Number(x?.value ?? last?.value ?? cfg.start) || cfg.start);
  openSheet(`
    <h1>${x ? t('修改记录', 'Edit reading') : glu ? t('🩸 记录血糖', '🩸 Add blood sugar') : t('⚖️ 记录体重', '⚖️ Add weight')}</h1>
    <div class="field"><label>${t('谁', 'Who')}</label><select name="personId">${options(S.people, pid)}</select></div>
    <div class="field"><label for="logValue">${glu ? t('血糖', 'Blood sugar') : t('体重', 'Weight')}</label>
      <div class="slider-read">
        <button type="button" class="step" data-d="-1" aria-label="${t('减少', 'Less')}">−</button>
        <output id="logOut">${v0.toFixed(1)}</output><span class="unit">${cfg.unit}</span>
        <button type="button" class="step" data-d="1" aria-label="${t('增加', 'More')}">＋</button>
      </div>
      <input id="logValue" class="slider" type="range" name="value" min="${cfg.min}" max="${cfg.max}" step="${cfg.step}" value="${v0}">
      <div class="slider-ends"><span>${cfg.min}</span><span>${t('拉动选数字，− ＋ 微调', 'Drag, then fine-tune with − ＋')}</span><span>${cfg.max}</span></div>
    </div>
    <div class="field"><label>${t('日期', 'Date')} *</label><input type="date" name="date" value="${esc(x?.date || today())}" required></div>
    <div class="field"><label>${t('时间', 'Time')}</label><input type="time" name="time" value="${esc(x ? x.time : nowHM())}"></div>
    <div class="field"><label>${t('备注', 'Notes')}</label><input type="text" name="notes" value="${esc(x?.notes)}" placeholder="${glu ? t('例如：饭后、吃了榴莲', 'e.g. after lunch') : ''}"></div>
    ${actions(x ? `<button type="button" class="btn danger" data-act="log-delete" data-id="${x.id}">${t('删除', 'Delete')}</button>` : '')}
  `, async (fd) => {
    const row = {
      ...(x || { id: uid(), kind }),
      personId: fd.get('personId'), date: fd.get('date'), time: fd.get('time') || '',
      value: clamp(Number(fd.get('value'))).toFixed(1), notes: fd.get('notes').trim(),
    };
    ui.person = row.personId;
    return run([{ table: 'logs', row }]);
  });
  const range = $('#logValue'); const out = $('#logOut');
  const show = () => { out.textContent = Number(range.value).toFixed(1); };
  range.addEventListener('input', show);
  form.querySelectorAll('.step').forEach((b) => b.addEventListener('click', () => {
    range.value = clamp(Number(range.value) + Number(b.dataset.d) * cfg.step);
    show();
  }));
}

/** Home readings for the doctor: blood sugar of the last 30 days, weight now vs before. */
function doctorLogs() {
  const since = ymd(new Date(Date.now() - 30 * 864e5));
  const glu = logsFor(ui.person, 'glucose').filter((x) => x.date >= since).reverse();
  const wt = logsFor(ui.person, 'weight');
  let html = '';
  if (glu.length) {
    const v = glu.map((x) => Number(x.value));
    html += `
    <div class="meta" style="margin-top:22px">Home blood sugar, last 30 days (mmol/L)</div>
    <table>
      <tr><th>Average</th><th>Lowest</th><th>Highest</th><th>Readings</th></tr>
      <tr><td><b>${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1)}</b></td><td>${Math.min(...v)}</td><td>${Math.max(...v)}</td><td>${v.length}</td></tr>
    </table>
    <table>
      ${glu.slice(0, 14).map((x) => `<tr><td>${fmtDate(x.date, 'en')} ${esc(x.time)}</td><td><b>${esc(x.value)}</b></td><td><small>${esc(x.notes)}</small></td></tr>`).join('')}
    </table>`;
  }
  if (wt.length) {
    const a = wt[wt.length - 1];
    const old = wt.filter((x) => x.date <= ymd(new Date(Date.now() - 80 * 864e5))).pop() || (wt.length > 1 ? wt[0] : null);
    html += `
    <div class="meta" style="margin-top:22px">Weight (kg)</div>
    <table><tr><th>Latest</th><th>Earlier</th></tr>
      <tr><td><b>${esc(a.value)}</b><br><small>${fmtDate(a.date, 'en')}</small></td>
        <td>${old ? `${esc(old.value)}<br><small>${fmtDate(old.date, 'en')}</small>` : '—'}</td></tr></table>`;
  }
  return html;
}

/* ---------- show doctor (always in English: it is for the doctor) ---------- */
function showDoctor() {
  const p = person(ui.person);
  const groups = activeMedsByCondition(ui.person);
  const dv = $('#doctorView');
  dv.innerHTML = `
    <button type="button" class="btn close" data-act="doctor-close">${t('✕ 关闭', '✕ Close')}</button>
    <h1>${esc(nm(p, 'en'))}</h1>
    <div class="meta">Current medication<br>As of ${fmtDate(today(), 'en')}</div>
    <table>
      ${groups.map(({ c, meds }) => `
        <tr><th colspan="2">${esc(nm(c, 'en'))}</th></tr>
        ${meds.map((m) => `
          <tr>
            <td class="drug">${esc(m.name)}<br>${esc(m.strength)}</td>
            <td><small>Since ${fmtDate(m.startDate, 'en')}</small>${m.notes ? `<br><small>${esc(m.notes)}</small>` : ''}</td>
          </tr>`).join('')}`).join('')}
    </table>
    ${doctorResults()}
    ${doctorLogs()}`;
  dv.hidden = false;
  history.pushState({ fh: 'sub' }, '', location.hash); // Back closes it
}
/** Latest result of each test, with the one before it, for the doctor. */
function doctorResults() {
  const rows = S.tests.map((tst) => ({ tst, rs: resultsFor(ui.person, tst.id) })).filter((g) => g.rs.length);
  if (!rows.length) return '';
  return `
    <div class="meta" style="margin-top:22px">Recent test results</div>
    <table>
      <tr><th>Test</th><th>Latest</th><th>Previous</th></tr>
      ${rows.map(({ tst, rs }) => {
        const a = rs[rs.length - 1]; const b = rs[rs.length - 2];
        return `<tr>
          <td class="drug">${testName(tst, 'en')}<br><small>${esc(tst.unit)}</small></td>
          <td><b>${esc(a.value)}</b><br><small>${fmtDate(a.date, 'en')}</small></td>
          <td>${b ? `${esc(b.value)}<br><small>${fmtDate(b.date, 'en')}</small>` : '—'}</td>
        </tr>`;
      }).join('')}
    </table>`;
}
function closeDoctor() { $('#doctorView').hidden = true; }

/* ---------- events ---------- */
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act], [data-person], [data-lang]');
  if (!el) return;

  if (el.dataset.lang) return setLang(el.dataset.lang);

  if (el.dataset.person) {
    if (el.dataset.person === 'all') ui.all = true;
    else { ui.person = el.dataset.person; ui.all = false; }
    localStorage.setItem('fh.person', ui.person);
    localStorage.setItem('fh.all', ui.all ? '1' : '0');
    closeDrawer();
    return render();
  }

  const id = el.dataset.id;
  const med = () => S.meds.find((m) => m.id === id);
  const appt = () => S.appts.find((a) => a.id === id);

  switch (el.dataset.act) {
    case 'close-sheet': sheet.close(); break;
    case 'doctor': showDoctor(); break;
    case 'doctor-close': history.back(); closeDoctor(); break;
    case 'med-menu': medMenu(med()); break;
    case 'med-add': medForm('add'); break;
    case 'appt-add': if (route() !== 'calendar') ui.day = today(); apptForm(null); break; // on the calendar: the day that is selected
    case 'result-add': resultForm(null); break;
    case 'visit-meds': visitMeds(appt()); break;
    case 'visit-med-add': medForm('add', { personId: appt().personId, conditionId: appt().conditionId }); break;
    case 'visit-next': { // same clinic and doctor; date and time stay empty so nobody saves a wrong one
      const { personId, conditionId, place, doctor } = appt();
      apptForm(null, { personId, conditionId, place, doctor, date: '', time: '' });
      break;
    }
    case 'visit-done':
      localStorage.setItem('fh.visits', JSON.stringify([...doneVisits(), visitKey(appt())].slice(-50)));
      render();
      showToast(t('✅ 好的，资料是最新的', '✅ Good, everything is up to date'), 2500);
      break;
    case 'home-appt': {
      const a = appt();
      ui.day = a.date; ui.month = a.date.slice(0, 7); ui.query = '';
      go('#calendar');
      break;
    }
    case 'med-edit': medForm('edit', med()); break;
    case 'med-change': medForm('change', med()); break;
    case 'med-stop': stopForm(med()); break;
    case 'med-delete':
      if (await ask(t('确定删除这个记录？\n只在打错时用。停药请按「停药」。', 'Delete this record?\nOnly for mistakes. To stop a medicine, use "Stop".'), { ok: t('删除', 'Delete'), danger: true })) {
        if (await run([{ table: 'meds', id, del: true }])) sheet.close();
      }
      break;
    case 'appt-edit': apptForm(appt()); break;
    case 'appt-delete':
      if (await ask(t('确定删除这个预约？', 'Delete this appointment?'), { ok: t('删除', 'Delete'), danger: true })) {
        if (await run([{ table: 'appts', id, del: true }])) sheet.close();
      }
      break;
    case 'day': ui.day = el.dataset.day; render(); break;
    case 'month': {
      const [y, m] = ui.month.split('-').map(Number);
      ui.month = ymd(new Date(y, m - 1 + Number(el.dataset.step), 1)).slice(0, 7);
      render(); break;
    }
    case 'today': ui.day = today(); ui.month = ui.day.slice(0, 7); render(); break;
    case 'quick': ui.query = el.dataset.q; pageCalendar(); break;
    case 'clear-search': ui.query = ''; pageCalendar(); break;
    case 'add-menu': addMenu(); break;
    case 'log-add': logForm(el.dataset.kind); break;
    case 'log-edit': logForm(null, S.logs.find((x) => x.id === id)); break;
    case 'log-delete':
      if (await ask(t('确定删除这个记录？', 'Delete this reading?'), { ok: t('删除', 'Delete'), danger: true })) {
        if (await run([{ table: 'logs', id, del: true }])) sheet.close();
      }
      break;

    case 'set-back':
      if (history.state?.fh === 'sub') history.back(); else go('#settings');
      break;
    case 'backup-menu': backupMenu(); break;
    case 'pick-color': form.querySelector('[name="color"]').value = el.dataset.color; markSwatch(el.dataset.color); break;
    case 'person-add': closeDrawer(); personForm(null); break;
    case 'person-edit': personForm(person(id)); break;
    case 'person-del': {
      const name = nm(person(id)) || t('这个人', 'this person');
      const used = S.meds.some((m) => m.personId === id) || S.appts.some((a) => a.personId === id)
        || S.results.some((r) => r.personId === id) || S.logs.some((r) => r.personId === id);
      if (S.people.length <= 1) await tell(t('最少要有一个家人。', 'There must be at least one family member.'));
      else if (used) await tell(t(`「${name}」还有药物、预约或记录，不能删除。\n要先删掉这些记录。`, `"${name}" still has medicines, appointments or readings, so they can't be deleted.\nDelete those records first.`));
      else if (await ask(t(`删除「${name}」？`, `Delete "${name}"?`), { ok: t('删除', 'Delete'), danger: true }) && await run([{ table: 'people', id, del: true }])) sheet.close();
      break;
    }
    case 'test-open': go(`#test/${encodeURIComponent(id)}`); break;
    case 'test-range': rangeForm(testOf(id)); break;
    case 'result-edit': resultForm(S.results.find((r) => r.id === id)); break;
    case 'result-delete':
      if (await ask(t('确定删除这个检查结果？', 'Delete this test result?'), { ok: t('删除', 'Delete'), danger: true })) {
        if (await run([{ table: 'results', id, del: true }])) sheet.close();
      }
      break;
    case 'test-add': testForm(null); break;
    case 'test-edit': testForm(testOf(id)); break;
    case 'test-del': {
      const name = nm(testOf(id));
      if (S.results.some((r) => r.testId === id)) await tell(t(`「${name}」还有检查结果，不能删除。`, `"${name}" still has results, so it can't be deleted.`));
      else if (await ask(t(`删除「${name}」？`, `Delete "${name}"?`), { ok: t('删除', 'Delete'), danger: true }) && await run([{ table: 'tests', id, del: true }])) sheet.close();
      break;
    }
    case 'cond-add': condForm(null); break;
    case 'cond-edit': condForm(cond(id)); break;
    case 'cond-del': {
      const used = S.meds.some((m) => m.conditionId === id) || S.appts.some((a) => a.conditionId === id);
      const name = nm(cond(id));
      if (used) await tell(t('这个病种还有药物或预约，不能删除。', 'This condition still has medicines or appointments, so it can\'t be deleted.'));
      else if (await ask(t(`删除「${name}」？`, `Delete "${name}"?`), { ok: t('删除', 'Delete'), danger: true }) && await run([{ table: 'conditions', id, del: true }])) sheet.close();
      break;
    }
    case 'sync':
      setBusy(true, t('同步中…', 'Syncing…'));
      await refresh();
      setBusy(false);
      if (!ui.offline) showToast(t('✅ 已同步', '✅ Synced'));
      break;
    case 'export': sheet.close(); exportData(); break;
    case 'import':
      sheet.close();
      if (ui.offline) await tell(offlineMsg());
      else $('#importFile').click();
      break;
    case 'logout':
      if (await ask(t('登出这部机？\n要重新输入 PIN 才能再用。\n\n手机不见了？请到 Google Sheet 改 PIN。', 'Log out this phone?\nYou will need the PIN to use it again.\n\nLost a phone? Change the PIN in the Google Sheet.'), { ok: t('登出', 'Log out'), danger: true })) {
        forget(); S = null; view.innerHTML = ''; showPin();
      }
      break;
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el.id === 'importFile' && el.files[0]) {
    try {
      const data = JSON.parse(await el.files[0].text());
      if (!Array.isArray(data.meds) || !Array.isArray(data.appts)) throw new Error('bad file');
      el.value = '';
      if (await ask(t('用这个备份取代 Google Sheet 里全家的资料？', 'Replace the whole family\'s data in the Google Sheet with this backup?'), { ok: t('取代', 'Replace'), danger: true })) {
        setBusy(true);
        try { S = await replaceAll(data); ui.syncedAt = new Date().toISOString(); render(); setBusy(false); showToast(t('✅ 已还原', '✅ Restored')); }
        catch (err) { setBusy(false); await handleError(err); }
      }
    } catch { el.value = ''; await tell(t('文件不对', 'This is not a valid backup file')); }
  }
});

function exportData() {
  const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `family-health-backup-${today()}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------- moving between pages: tabs, swipes, the phone's Back button ---------- */
// History has 2 entries at the bottom: 'root' and 'guard' (pushed at the first tap — Chrome only
// honours entries made after a tap). Back on a tab page pops 'guard' → we land on 'root' → "press
// Back again to exit". A web app cannot close itself, only the phone's own Back can: so we stay on
// 'root' (the app's first entry), where the next Back leaves the app. Any touch arms 'guard' again.
// Tabs replace the current entry (Back never walks through tabs); detail pages (#history, #test/…,
// the doctor view) are pushed, so Back returns from them.
const APP_VERSION = '3.13.0'; // keep equal to sw.js VERSION (fh-<this>)
const TABS = ['home', 'meds', 'calendar', 'results'];
const tabOf = (r) => ({ history: 'meds', test: 'results', log: 'home' }[r] || r);
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let lastHash = location.hash || '#home'; // page on screen (the 'root' entry may still hold an older one)
let pendingGo = null;

if (!history.state?.fh) history.replaceState({ fh: 'root' }, '', lastHash);
function armBack() {
  $('#exitBar').hidden = true;
  if (history.state?.fh === 'root') history.pushState({ fh: 'guard' }, '', lastHash);
}
document.addEventListener('pointerdown', armBack, true);
document.addEventListener('keydown', armBack, true);

/** The soft mark behind the current tab: slides like a drop of water (front edge leads, back edge trails). */
let pillTab = null;
function placePill(tab) {
  const pill = $('#pill');
  const a = document.querySelector(`.tabs a[data-tab="${tab}"]`);
  if (!a || !a.offsetWidth) { pill.style.opacity = 0; pillTab = null; return; } // settings: no tab is current
  const x = a.offsetLeft; const w = a.offsetWidth;
  const from = pill.getBoundingClientRect().left - a.parentNode.getBoundingClientRect().left - a.parentNode.clientLeft;
  const moved = pillTab && pillTab !== tab;
  if (pillTab === tab && pill.offsetWidth === w && pill.dataset.x === String(x)) return; // redraw of the same page
  pill.getAnimations?.().forEach((r) => r.cancel());
  Object.assign(pill.style, { width: `${w}px`, transform: `translateX(${x}px)`, opacity: 1 });
  pill.dataset.x = x;
  pillTab = tab;
  if (!moved || reduceMotion) return;
  const frames = [];
  for (let i = 0; i <= 20; i++) {
    const p = i / 20; const lead = 1 - (1 - p) ** 2.2; const trail = p * p * (3 - 2 * p);
    const left = from + (x - from) * (x > from ? trail : lead);
    const right = from + w + (x - from) * (x > from ? lead : trail);
    frames.push({ transform: `translateX(${left}px) scale(${(right - left) / w}, ${1 - 0.1 * Math.sin(Math.PI * p)})` });
  }
  pill.animate(frames, { duration: 380 });
}
window.addEventListener('resize', () => { if (S) placePill(tabOf(route())); });

function slideIn(el, dir) {
  if (!dir || reduceMotion || !el) return;
  el.animate([{ transform: `translateX(${dir * 56}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }],
    { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
}
/** Draw the page for the current URL; a new page starts at the top and slides in from `dir` (1 = from the right). */
function show(dir = 0) {
  const changed = location.hash !== lastHash;
  render();
  lastHash = location.hash || '#home';
  if (changed) { window.scrollTo(0, 0); slideIn(view, dir); }
}
function go(hash, dir) {
  const target = hash.slice(1).split('/')[0];
  const sub = !TABS.includes(target);
  if (sub && hash === location.hash) return; // already there (e.g. ⚙️ tapped twice)
  if (dir === undefined) dir = sub ? 1 : Math.sign(TABS.indexOf(target) - TABS.indexOf(tabOf(route())));
  if (!sub && history.state?.fh === 'sub') { // leaving a detail page: step back first, then switch
    const want = pendingGo = { hash, dir: route() === target ? -1 : dir };
    history.back();
    setTimeout(() => { // Android can reopen the app on a detail page with nothing behind it: Back does nothing, so switch directly
      if (pendingGo !== want) return;
      pendingGo = null;
      history.replaceState({ fh: 'root' }, '', hash);
      show(want.dir);
    }, 600);
    return;
  }
  if (sub) history.pushState({ fh: 'sub' }, '', hash);
  else history.replaceState(history.state, '', hash);
  show(dir);
}

// Every in-app link goes through go() (no extra history entries, slide animation).
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]');
  if (!a) return;
  e.preventDefault();
  go(a.getAttribute('href'));
});

window.addEventListener('popstate', () => {
  const st = history.state?.fh;
  const overlay = !$('#drawer').hidden || sheet.open || !$('#doctorView').hidden;
  closeDrawer();
  if (sheet.open) sheet.close();
  closeDoctor();
  if (pendingGo) {
    if (st === 'sub') { history.back(); return; } // two pages deep (a list inside settings): keep stepping back
    const { hash, dir } = pendingGo;
    pendingGo = null;
    history.replaceState(history.state, '', hash);
    return show(dir);
  }
  if (st === 'root') {
    if (overlay) { history.pushState({ fh: 'guard' }, '', lastHash); return; } // Back just closed something
    history.replaceState({ fh: 'root' }, '', lastHash); // keep the page that is on screen
    $('#exitBar').textContent = t('再按一次返回键，就会退出 App', 'Press Back again to exit the app');
    $('#exitBar').hidden = false; // stays until the next touch, as long as Back would really exit
  }
});
window.addEventListener('hashchange', () => {
  if (history.state?.fh === 'root' || pendingGo) return; // handled by popstate
  show(-1); // Back from a detail page
});

/* Swipe left / right: next / previous tab. On the calendar grid: next / previous month. */
const swipe = { on: false };
function swipeReset() {
  swipe.on = false;
  if (swipe.el) Object.assign(swipe.el.style, { transition: '', transform: '', opacity: '' });
}
document.addEventListener('touchstart', (e) => {
  swipeReset(); // also when a second finger lands in the middle of a swipe
  const p = e.touches[0];
  if (e.touches.length !== 1 || !TABS.includes(route()) || !S) return;
  if (sheet.open || $('#ask').open || !$('#drawer').hidden || !$('#doctorView').hidden || !$('#pinView').hidden) return;
  if (e.target.closest('.top, .tabs, #fab, dialog, .quick-row')) return; // header, tab bar, ＋ button, sideways chip row
  if (p.clientX < 24 || p.clientX > innerWidth - 24) return; // screen edges = Android's own Back gesture
  if (e.target.closest('input, textarea, select, svg.chart.big')) return;
  const grid = e.target.closest('.cal-grid');
  Object.assign(swipe, { on: true, x: p.clientX, y: p.clientY, t: Date.now(), dx: 0, lock: null, el: grid || view, month: !!grid });
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  if (!swipe.on) return;
  const p = e.touches[0];
  const dx = p.clientX - swipe.x; const dy = p.clientY - swipe.y;
  if (!swipe.lock && Math.hypot(dx, dy) > 10) swipe.lock = Math.abs(dx) > Math.abs(dy) * 1.3 ? 'x' : 'y';
  if (swipe.lock !== 'x') return;
  const dir = dx < 0 ? 1 : -1;
  const edge = !swipe.month && !TABS[TABS.indexOf(route()) + dir]; // no page that way: resist
  swipe.dx = edge ? dx * 0.25 : dx;
  swipe.el.style.transition = 'none';
  swipe.el.style.transform = `translateX(${swipe.dx}px)`;
  swipe.el.style.opacity = String(1 - Math.min(Math.abs(swipe.dx) / innerWidth, 0.5) * 0.6);
}, { passive: true });

document.addEventListener('touchend', () => {
  if (!swipe.on || swipe.lock !== 'x') { swipe.on = false; return; }
  swipe.on = false;
  const { el, dx } = swipe;
  const dir = dx < 0 ? 1 : -1;
  const fast = Math.abs(dx) / (Date.now() - swipe.t) > 0.5;
  const target = TABS[TABS.indexOf(route()) + dir];
  const reset = () => { el.style.transition = ''; el.style.transform = ''; el.style.opacity = ''; };
  if ((Math.abs(dx) < innerWidth * 0.22 && !fast) || (!swipe.month && !target)) { // not far enough: spring back
    reset();
    el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
    return;
  }
  const out = el.animate([{ transform: `translateX(${dx}px)`, opacity: el.style.opacity || 1 },
    { transform: `translateX(${-dir * innerWidth * 0.6}px)`, opacity: 0 }], { duration: 140, easing: 'ease-in' });
  let done = false;
  const finish = () => { // on a timer too: a busy or hidden screen can delay the animation's own "finished" signal
    if (done) return;
    done = true;
    out.cancel();
    reset();
    if (swipe.month) {
      const [y, m] = ui.month.split('-').map(Number);
      ui.month = ymd(new Date(y, m - 1 + dir, 1)).slice(0, 7);
      render();
      slideIn($('.cal-grid'), dir);
    } else {
      go(`#${target}`, dir);
    }
  };
  out.onfinish = finish;
  setTimeout(finish, 160);
});
document.addEventListener('touchcancel', swipeReset);

// Get family members' changes when the app comes back to the screen.
// A new app version downloaded in the background is switched to while the app is hidden.
let updateReady = false;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { $('#exitBar').hidden = true; swipeReset(); finger = false; }
  if (document.visibilityState === 'hidden' && updateReady && !sheet.open && !pending) location.reload();
  if (document.visibilityState === 'visible' && S && getPin()) refresh();
});
window.addEventListener('online', () => { if (S && getPin()) refresh(); });

/* ---------- start ---------- */
let started = false;
function start() {
  if (canRedraw()) render();
  if (started) return;
  started = true;
  if ('serviceWorker' in navigator) {
    const hadOne = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadOne) updateReady = true; });
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

applyStatic();
localStorage.removeItem('familyHealth.v1'); // Stage 1 demo data
if (!getPin()) {
  showPin();
} else {
  const c = cached();
  if (c) { S = c.state; ui.syncedAt = c.syncedAt; start(); }
  refresh().then(() => { if (S) start(); });
}
