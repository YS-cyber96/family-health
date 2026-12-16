/**
 * 家庭健康 Family Health — Google Sheet backend (Apps Script, bound to the Sheet).
 *
 * The web app is deployed as "Execute as: me, Access: anyone". Every request must carry the
 * family PIN; only a salted hash of it is stored (Script Properties). 10 wrong PINs lock the
 * API for 15 minutes.
 *
 * Request  (POST, text/plain JSON): { pin, fn: 'getAll' | 'apply' | 'replaceAll' | 'syncCalendar', ops?, data? }
 *
 * Saving only touches the Sheet (fast). The app then calls syncCalendar in the background, which
 * brings Google Calendar up to date — calendar calls are slow, so nobody waits for them.
 * Response (JSON): { result: state } or { apiError: 'nopin'|'auth'|'locked'|'fn'|'server', message }
 *
 * Appointments are copied into a Google Calendar named "家庭健康 Family Health" (created on
 * first use). Share that calendar with the family in Google Calendar so everyone gets reminders.
 */

var APP_NAME = '家庭健康 Family Health';
var TZ = 'Asia/Kuala_Lumpur';
var MAX_FAILS = 10;
var LOCK_SECONDS = 900;

var TABLES = {
  people: { sheet: 'People', cols: ['id', 'zh', 'en'] },
  conditions: { sheet: 'Conditions', cols: ['id', 'zh', 'en', 'color'] },
  meds: {
    sheet: 'Medicines',
    cols: ['id', 'personId', 'conditionId', 'name', 'strength', 'amount', 'times', 'meal',
      'startDate', 'endDate', 'stopReason', 'notes', 'prevId', 'updatedAt'],
  },
  appts: {
    sheet: 'Appointments',
    // calSync = 'pending' until the calendar event matches this row (done by syncCalendar, after the save).
    cols: ['id', 'personId', 'conditionId', 'date', 'time', 'place', 'doctor', 'notes', 'eventId', 'calSync', 'updatedAt'],
  },
  // Test items (HbA1c, ALT…). kind 'bp' = two numbers "130/80". low/high = normal range copied from the lab report (optional).
  tests: { sheet: 'Tests', cols: ['id', 'zh', 'en', 'unit', 'kind', 'low', 'high'] },
  results: { sheet: 'Results', cols: ['id', 'personId', 'testId', 'date', 'value', 'notes', 'updatedAt'] },
  // Home readings: kind 'glucose' (tag fasting | after | bedtime | other) or 'weight'.
  logs: { sheet: 'Logs', cols: ['id', 'personId', 'kind', 'date', 'time', 'tag', 'value', 'notes', 'updatedAt'] },
};

var DEFAULTS = {
  people: [{ id: 'p1', zh: '爸爸', en: 'Papa' }],
  conditions: [
    { id: 'c-dm', zh: '糖尿病', en: 'Diabetes', color: '#d9822b' },
    { id: 'c-fl', zh: '脂肪肝', en: 'Fatty Liver', color: '#2f7d5b' },
  ],
  tests: [
    { id: 't-hba1c', zh: '糖化血红蛋白', en: 'HbA1c', unit: '%', kind: 'num', low: '', high: '' },
    { id: 't-fbs', zh: '空腹血糖', en: 'Fasting glucose', unit: 'mmol/L', kind: 'num', low: '', high: '' },
    { id: 't-alt', zh: 'ALT 肝指数', en: 'ALT', unit: 'U/L', kind: 'num', low: '', high: '' },
    { id: 't-ast', zh: 'AST 肝指数', en: 'AST', unit: 'U/L', kind: 'num', low: '', high: '' },
    { id: 't-chol', zh: '总胆固醇', en: 'Total cholesterol', unit: 'mmol/L', kind: 'num', low: '', high: '' },
    { id: 't-ldl', zh: '坏胆固醇 LDL', en: 'LDL cholesterol', unit: 'mmol/L', kind: 'num', low: '', high: '' },
    { id: 't-tg', zh: '甘油三酯', en: 'Triglycerides', unit: 'mmol/L', kind: 'num', low: '', high: '' },
    { id: 't-bp', zh: '血压', en: 'Blood pressure', unit: 'mmHg', kind: 'bp', low: '', high: '' },
    { id: 't-wt', zh: '体重', en: 'Weight', unit: 'kg', kind: 'num', low: '', high: '' },
  ],
};

/* ------------------------------------------------------------------ Sheet menu */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('家庭健康')
    .addItem('① 检查设定 Check setup', 'checkSetup')
    .addItem('② 设定 / 更改 PIN', 'setPin')
    .addToUi();
}

/** Creates the tabs and the calendar, and asks Google for permission the first time. */
function checkSetup() {
  PropertiesService.getScriptProperties().deleteProperty('SCHEMA');
  setup_();
  var cal = cal_();
  var hasPin = !!PropertiesService.getScriptProperties().getProperty('PIN_HASH');
  SpreadsheetApp.getUi().alert(
    '设定 Setup',
    '✅ 资料表 Sheets OK\n' +
    '✅ 日历 Calendar: ' + cal.getName() + '\n' +
    (hasPin ? '✅ PIN 已设定 PIN is set' : '⚠️ 还没设定 PIN → 菜单「家庭健康 → ② 设定 PIN」'),
    SpreadsheetApp.getUi().ButtonSet.OK);
}

function setPin() {
  var ui = SpreadsheetApp.getUi();
  var r = ui.prompt('设定家庭 PIN', '输入 6 位数字，全家用同一个。\nEnter a 6-digit family PIN.\n\n' +
    '改了 PIN 之后，每部手机要重新输入新的 PIN。', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  var pin = r.getResponseText().trim();
  if (!/^\d{6}$/.test(pin)) { ui.alert('要刚好 6 位数字。Must be exactly 6 digits.'); return; }
  var salt = Utilities.getUuid();
  PropertiesService.getScriptProperties().setProperties({ PIN_SALT: salt, PIN_HASH: hash_(salt, pin) });
  CacheService.getScriptCache().remove('fails');
  ui.alert('✅ PIN 已设定。PIN saved.');
}

/* ------------------------------------------------------------------ Web API */

function doGet() {
  return ContentService.createTextOutput('Family Health API');
}

function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var denied = checkPin_(req.pin);
    if (denied) out = { apiError: denied.code, message: denied.message };
    else if (req.fn === 'getAll') out = { result: withLock_(function () { setup_(); return toClient_(readAll_()); }) };
    else if (req.fn === 'apply') out = { result: withLock_(function () { return apply_(req.ops); }) };
    else if (req.fn === 'replaceAll') out = { result: withLock_(function () { return replaceAll_(req.data); }) };
    else if (req.fn === 'syncCalendar') out = { result: syncCalendar_() };
    else if (req.fn === 'calCheck') out = { result: calCheck_() };
    else out = { apiError: 'fn', message: 'Unknown action' };
  } catch (err) {
    out = { apiError: 'server', message: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function hash_(salt, pin) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + pin, Utilities.Charset.UTF_8);
  return Utilities.base64Encode(bytes);
}

function checkPin_(pin) {
  var props = PropertiesService.getScriptProperties();
  var h = props.getProperty('PIN_HASH');
  if (!h) return { code: 'nopin', message: 'PIN 还没设定。请在 Google Sheet 菜单「家庭健康 → ② 设定 PIN」。' };
  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) return { code: 'locked', message: '错太多次，请 15 分钟后再试。\nToo many wrong PINs. Try again in 15 minutes.' };
  if (typeof pin !== 'string' || hash_(props.getProperty('PIN_SALT'), pin) !== h) {
    cache.put('fails', String(fails + 1), LOCK_SECONDS);
    return { code: 'auth', message: 'PIN 不对 Wrong PIN' };
  }
  return null;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ------------------------------------------------------------------ Sheet storage */

function sheet_(t) {
  var ss = SpreadsheetApp.getActive();
  return ss.getSheetByName(TABLES[t].sheet) || ss.insertSheet(TABLES[t].sheet);
}

var SCHEMA = '4';

/** Creates missing tabs / updates headers. Runs its checks only once per schema version (keeps reads fast). */
function setup_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('SCHEMA') === SCHEMA) return;
  Object.keys(TABLES).forEach(function (t) {
    var sh = sheet_(t);
    var cols = TABLES[t].cols;
    if (sh.getLastRow() === 0) {
      writeTable_(t, DEFAULTS[t] || []);
    } else if (sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].join(',') !== cols.join(',')) {
      writeTable_(t, readTable_(t)); // a new column was added in an update: rewrite the header
    } else {
      return;
    }
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, cols.length).setFontWeight('bold');
  });
  props.setProperty('SCHEMA', SCHEMA);
}

/** Reads every value as text (getDisplayValues), so dates never turn into Date objects. */
function readTable_(t) {
  var sh = sheet_(t);
  if (sh.getLastRow() < 2) return [];
  var values = sh.getDataRange().getDisplayValues();
  var head = values[0];
  return values.slice(1).filter(function (r) { return r[0]; }).map(function (r) {
    var o = {};
    head.forEach(function (h, i) { if (h) o[h] = r[i]; });
    return o;
  });
}

function readAll_() {
  var db = {};
  Object.keys(TABLES).forEach(function (t) { db[t] = readTable_(t); });
  return db;
}

/** Rewrites the whole tab (data is small). Plain-text format keeps "2026-12-20" and "09:30" as typed. */
function writeTable_(t, rows) {
  var cols = TABLES[t].cols;
  var sh = sheet_(t);
  var all = [cols].concat(rows.map(function (r) {
    return cols.map(function (c) { return r[c] == null ? '' : String(r[c]); });
  }));
  sh.clearContents();
  if (sh.getMaxRows() < all.length) sh.insertRowsAfter(sh.getMaxRows(), all.length - sh.getMaxRows());
  if (sh.getMaxColumns() < cols.length) sh.insertColumnsAfter(sh.getMaxColumns(), cols.length - sh.getMaxColumns());
  var rng = sh.getRange(1, 1, all.length, cols.length);
  rng.setNumberFormat('@');
  rng.setValues(all);
}

/* ------------------------------------------------------------------ Client <-> row */

function clean_(t, row) {
  if (!row || typeof row !== 'object') throw new Error('Bad row');
  var o = {};
  TABLES[t].cols.forEach(function (c) {
    var v = row[c];
    if (c === 'times' && Array.isArray(v)) v = v.join(',');
    o[c] = v == null ? '' : String(v).slice(0, 1000).trim();
  });
  if (!/^[\w-]{1,40}$/.test(o.id)) throw new Error('Bad id');
  if (t === 'appts' && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error('Bad date');
  if (t === 'appts' && o.time && !/^\d{2}:\d{2}$/.test(o.time)) throw new Error('Bad time');
  if ((t === 'results' || t === 'logs') && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error('Bad date');
  if (t === 'logs' && o.time && !/^\d{2}:\d{2}$/.test(o.time)) throw new Error('Bad time');
  if (t === 'logs' && o.kind !== 'glucose' && o.kind !== 'weight') throw new Error('Bad kind');
  return o;
}

function toClient_(db) {
  return {
    version: 4,
    people: db.people,
    conditions: db.conditions,
    meds: db.meds.map(function (m) {
      var o = {};
      Object.keys(m).forEach(function (k) { o[k] = m[k]; });
      o.times = m.times ? m.times.split(',') : [];
      o.endDate = m.endDate || null;
      return o;
    }),
    appts: db.appts,
    tests: db.tests,
    results: db.results,
    logs: db.logs,
    updatedAt: new Date().toISOString(),
  };
}

function findIndex_(rows, id) {
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return i;
  return -1;
}

/** ops: [{ table, row }] to add/update, [{ table, id, del: true }] to delete. Returns the fresh state. */
function apply_(ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 50) throw new Error('Bad ops');
  var db = readAll_();
  var touched = {};
  var now = new Date().toISOString();
  var toDelete = [];

  ops.forEach(function (op) {
    var t = op && op.table;
    if (!TABLES[t]) throw new Error('Bad table');
    var rows = db[t];
    touched[t] = true;

    if (op.del) {
      var di = findIndex_(rows, String(op.id));
      if (di < 0) return;
      if (t === 'conditions' || t === 'people' || t === 'tests') {
        var key = { conditions: 'conditionId', people: 'personId', tests: 'testId' }[t];
        var used = db.meds.concat(db.appts, db.results, db.logs).some(function (r) { return r[key] === op.id; });
        if (used) throw new Error('还在使用中，不能删除。Still in use.');
        if (t === 'people' && rows.length <= 1) throw new Error('最少要有一个家人。At least one person.');
      }
      if (t === 'appts' && rows[di].eventId) toDelete.push(rows[di].eventId);
      rows.splice(di, 1);
      return;
    }

    var row = clean_(t, op.row);
    if (TABLES[t].cols.indexOf('updatedAt') >= 0) row.updatedAt = now;
    var i = findIndex_(rows, row.id);
    if (t === 'appts') {
      row.eventId = i >= 0 ? rows[i].eventId : '';
      row.calSync = 'pending';
    }
    if ((t === 'people' || t === 'conditions') && i >= 0 && (rows[i].zh !== row.zh || rows[i].en !== row.en)) {
      // renamed: the calendar titles of this person's / condition's appointments need updating
      var key = t === 'people' ? 'personId' : 'conditionId';
      db.appts.forEach(function (a) { if (a[key] === row.id) { a.calSync = 'pending'; touched.appts = true; } });
    }
    if (i >= 0) rows[i] = row; else rows.push(row);
  });

  if (toDelete.length) queueDeletes_(toDelete);
  Object.keys(touched).forEach(function (t) { writeTable_(t, db[t]); });
  return toClient_(db);
}

/* Calendar events to delete are kept in a list until syncCalendar handles them. Call inside the lock. */
function queueDeletes_(ids) {
  var props = PropertiesService.getScriptProperties();
  var list = JSON.parse(props.getProperty('CAL_DELETE') || '[]').concat(ids);
  props.setProperty('CAL_DELETE', JSON.stringify(list));
}

/**
 * Brings Google Calendar up to date with the Appointments tab. Called by the app in the background
 * after a save. The slow calendar work runs OUTSIDE the lock, so saves are never kept waiting.
 */
function syncCalendar_() {
  var props = PropertiesService.getScriptProperties();
  var cache = CacheService.getScriptCache();
  if (cache.get('calBusy')) return { busy: true, synced: 0, errors: [] }; // another phone is syncing
  cache.put('calBusy', '1', 120);
  try { return syncCalendarWork_(props); } finally { cache.remove('calBusy'); }
}

function syncCalendarWork_(props) {
  var work = withLock_(function () {
    var dels = JSON.parse(props.getProperty('CAL_DELETE') || '[]');
    props.deleteProperty('CAL_DELETE');
    var db = readAll_();
    return { dels: dels, db: db, pending: db.appts.filter(function (a) { return a.calSync === 'pending'; }) };
  });
  if (!work.dels.length && !work.pending.length) return { synced: 0, errors: [] };

  var errors = [];
  work.dels.forEach(function (id) { calDelete_(id, errors); });
  var made = {}; // appointment id -> { eventId, updatedAt it was made from }
  work.pending.forEach(function (a) {
    var copy = {};
    Object.keys(a).forEach(function (k) { copy[k] = a[k]; });
    calSync_(copy, work.db, errors);
    made[a.id] = { eventId: copy.eventId, updatedAt: a.updatedAt };
  });

  withLock_(function () {
    var appts = readTable_('appts');
    var orphans = [];
    Object.keys(made).forEach(function (id) {
      var m = made[id];
      var i = findIndex_(appts, id);
      if (i < 0) { if (m.eventId) orphans.push(m.eventId); return; } // deleted meanwhile
      appts[i].eventId = m.eventId;
      // edited again while we worked → leave it pending; the next sync replaces this event
      if (appts[i].updatedAt === m.updatedAt && m.eventId) appts[i].calSync = '';
    });
    writeTable_('appts', appts);
    if (orphans.length) queueDeletes_(orphans);
  });
  return { synced: work.pending.length, errors: errors };
}

/** Restore from a backup file: replaces everything. */
function replaceAll_(data) {
  if (!data || !Array.isArray(data.meds) || !Array.isArray(data.appts)) throw new Error('Bad backup');
  var old = readAll_();
  queueDeletes_(old.appts.map(function (a) { return a.eventId; }).filter(String));

  var db = {};
  Object.keys(TABLES).forEach(function (t) {
    db[t] = (data[t] || []).map(function (r) { return clean_(t, r); });
  });
  if (!db.people.length) db.people = DEFAULTS.people.slice();
  if (!db.tests.length) db.tests = DEFAULTS.tests.slice(); // backups from before test results existed
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  db.appts.forEach(function (a) {
    a.eventId = '';
    a.calSync = a.date >= today ? 'pending' : ''; // only upcoming ones go into the calendar
  });
  Object.keys(TABLES).forEach(function (t) { writeTable_(t, db[t]); });
  return toClient_(db);
}

/* ------------------------------------------------------------------ Google Calendar */

function cal_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('CAL_ID');
  var cal = id ? CalendarApp.getCalendarById(id) : null;
  if (!cal) {
    cal = CalendarApp.createCalendar(APP_NAME, { timeZone: TZ, color: CalendarApp.Color.GREEN });
    props.setProperty('CAL_ID', cal.getId());
  }
  return cal;
}

function calDelete_(eventId, errs) {
  if (!eventId) return;
  try {
    var ev = cal_().getEventById(eventId);
    if (ev) ev.deleteEvent();
  } catch (e) { errs.push(String((e && e.message) || e)); }
}

/** For troubleshooting: what Google Calendar really has for the upcoming appointments (times, reminders). */
function calCheck_() {
  var cal = cal_();
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  return {
    calendar: cal.getName(), calendarTimeZone: cal.getTimeZone(), scriptTimeZone: Session.getScriptTimeZone(),
    hidden: cal.isHidden(), selected: cal.isSelected(),
    events: readTable_('appts').filter(function (a) { return a.date >= today; }).map(function (a) {
      var ev = a.eventId ? cal.getEventById(a.eventId) : null;
      return {
        appt: a.date + ' ' + a.time, found: !!ev,
        start: ev ? Utilities.formatDate(ev.getStartTime(), TZ, 'yyyy-MM-dd HH:mm') : '',
        reminderMinutes: ev ? ev.getPopupReminders() : [],
        usesDefaultReminders: ev ? ev.getPopupReminders().length === 0 : null,
      };
    }),
  };
}

/** Re-creates the calendar event for an appointment (simplest way to handle every change). */
function calSync_(row, db, errs) {
  try {
    calDelete_(row.eventId, errs);
    row.eventId = ''; // stays empty (→ retried next sync) if creating the new event fails
    var cal = cal_();
    var p = db.people[findIndex_(db.people, row.personId)] || { zh: '' };
    var c = db.conditions[findIndex_(db.conditions, row.conditionId)];
    var title = (p.zh || p.en) + ' · ' + (c ? (c.zh || c.en) : '看医生') + (row.doctor ? ' · ' + row.doctor : '');
    var opts = {
      location: row.place || '',
      description: (row.notes ? row.notes + '\n\n' : '') + '（由家庭健康 app 自动加入，请在 app 里修改。）',
    };
    var d = row.date.split('-').map(Number);
    var ev;
    if (row.time) {
      var hm = row.time.split(':').map(Number);
      var start = new Date(d[0], d[1] - 1, d[2], hm[0], hm[1]);
      ev = cal.createEvent(title, start, new Date(start.getTime() + 3600000), opts);
      ev.removeAllReminders();
      ev.addPopupReminder(24 * 60); // 1 day before
      ev.addPopupReminder(120);     // 2 hours before
      ev.addPopupReminder(30);      // 30 minutes before (still works for appointments added at short notice)
    } else {
      ev = cal.createAllDayEvent(title, new Date(d[0], d[1] - 1, d[2]), opts);
      ev.removeAllReminders();
      ev.addPopupReminder(12 * 60); // noon the day before
    }
    row.eventId = ev.getId();
  } catch (e) {
    errs.push(String((e && e.message) || e));
  }
}
