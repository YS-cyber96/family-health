// Local test server. No dependencies.
//   node dev/server.js   →  http://localhost:5190/?mock
// `?mock` makes the app talk to the fake Google API below instead of the real Apps Script.
// Fake API: same requests/answers as gas/Code.js. Test PIN 123456 (env MOCK_PIN), data in dev/mock-db.json.
// Test switch: GET /dev-offline?on=1 makes the fake API fail like a dropped connection (?on=0 to undo).
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 5190;
const MOCK_PIN = process.env.MOCK_PIN || '123456';
const MOCK_DELAY = Number(process.env.MOCK_DELAY ?? 2000); // ms, imitates Apps Script's slowness
const DB_FILE = path.join(__dirname, 'mock-db.json');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

/* ---------------- fake Apps Script API ---------------- */
const COLS = {
  people: ['id', 'zh', 'en'],
  conditions: ['id', 'zh', 'en', 'color'],
  meds: ['id', 'personId', 'conditionId', 'name', 'strength', 'amount', 'times', 'meal',
    'startDate', 'endDate', 'stopReason', 'notes', 'prevId', 'updatedAt'],
  appts: ['id', 'personId', 'conditionId', 'date', 'time', 'place', 'doctor', 'notes', 'eventId', 'calSync', 'updatedAt'],
  tests: ['id', 'zh', 'en', 'unit', 'kind', 'low', 'high'],
  results: ['id', 'personId', 'testId', 'date', 'value', 'notes', 'updatedAt'],
  logs: ['id', 'personId', 'kind', 'date', 'time', 'tag', 'value', 'notes', 'updatedAt'],
};
const DEFAULTS = {
  people: [{ id: 'p1', zh: '爸爸', en: 'Papa' }],
  conditions: [
    { id: 'c-dm', zh: '糖尿病', en: 'Diabetes', color: '#d9822b' },
    { id: 'c-fl', zh: '脂肪肝', en: 'Fatty Liver', color: '#2f7d5b' },
  ],
  meds: [],
  appts: [],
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
  results: [],
  logs: [],
};
let offline = false;
let fails = 0;
const calendar = {}; // eventId -> title (stands in for Google Calendar)

const loadDb = () => {
  let db;
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { db = {}; }
  for (const t of Object.keys(COLS)) if (!db[t]) db[t] = JSON.parse(JSON.stringify(DEFAULTS[t])); // new tabs, like setup_()
  return db;
};
const saveDb = (db) => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

function clean(t, row) {
  if (!row || typeof row !== 'object') throw new Error('Bad row');
  const o = {};
  for (const c of COLS[t]) {
    let v = row[c];
    if (c === 'times' && Array.isArray(v)) v = v.join(',');
    o[c] = v == null ? '' : String(v).slice(0, 1000).trim();
  }
  if (!/^[\w-]{1,40}$/.test(o.id)) throw new Error('Bad id');
  if ((t === 'appts' || t === 'results' || t === 'logs') && !/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error('Bad date');
  return o;
}
function toClient(db) {
  return {
    version: 4,
    people: db.people,
    conditions: db.conditions,
    meds: db.meds.map((m) => ({ ...m, times: m.times ? m.times.split(',') : [], endDate: m.endDate || null })),
    appts: db.appts,
    tests: db.tests,
    results: db.results,
    logs: db.logs,
    updatedAt: new Date().toISOString(),
  };
}
function calSync(row, db) {
  if (row.eventId) delete calendar[row.eventId];
  const p = db.people.find((x) => x.id === row.personId) || { zh: '' };
  const c = db.conditions.find((x) => x.id === row.conditionId);
  row.eventId = `mock-evt-${Math.random().toString(36).slice(2, 9)}`;
  calendar[row.eventId] = `${row.date} ${row.time} ${p.zh} · ${c ? c.zh : "看医生"}${row.doctor ? ` · ${row.doctor}` : ''}`;
}
function apply(db, ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 50) throw new Error('Bad ops');
  const now = new Date().toISOString();
  for (const op of ops) {
    const t = op && op.table;
    if (!COLS[t]) throw new Error('Bad table');
    const rows = db[t];
    if (op.del) {
      const i = rows.findIndex((r) => r.id === String(op.id));
      if (i < 0) continue;
      if (t === 'conditions' || t === 'people' || t === 'tests') {
        const key = { conditions: 'conditionId', people: 'personId', tests: 'testId' }[t];
        if ([...db.meds, ...db.appts, ...db.results, ...db.logs].some((r) => r[key] === op.id)) throw new Error('还在使用中，不能删除。Still in use.');
        if (t === 'people' && rows.length <= 1) throw new Error('最少要有一个家人。At least one person.');
      }
      if (t === 'appts') delete calendar[rows[i].eventId]; // (real server queues this for syncCalendar)
      rows.splice(i, 1);
      continue;
    }
    const row = clean(t, op.row);
    if (COLS[t].includes('updatedAt')) row.updatedAt = now;
    const i = rows.findIndex((r) => r.id === row.id);
    if (t === 'appts') { row.eventId = i >= 0 ? rows[i].eventId : ''; row.calSync = 'pending'; }
    if (i >= 0) rows[i] = row; else rows.push(row);
  }
  return db;
}

function api(req) {
  if (req.pin !== MOCK_PIN) {
    if (fails >= 10) return { apiError: 'locked', message: '错太多次，请 15 分钟后再试。' };
    fails++;
    return { apiError: 'auth', message: 'PIN 不对 Wrong PIN' };
  }
  try {
    let db = loadDb();
    if (req.fn === 'getAll') return { result: toClient(db) };
    if (req.fn === 'apply') { db = apply(db, req.ops); saveDb(db); return { result: toClient(db) }; }
    if (req.fn === 'syncCalendar') {
      const todo = db.appts.filter((a) => a.calSync === 'pending');
      todo.forEach((a) => { calSync(a, db); a.calSync = ''; });
      saveDb(db);
      return { result: { synced: todo.length, errors: [] } };
    }
    if (req.fn === 'replaceAll') {
      const d = req.data;
      if (!d || !Array.isArray(d.meds) || !Array.isArray(d.appts)) throw new Error('Bad backup');
      db.appts.forEach((a) => delete calendar[a.eventId]);
      const fresh = {};
      for (const t of Object.keys(COLS)) fresh[t] = (d[t] || []).map((r) => clean(t, r));
      if (!fresh.people.length) fresh.people = DEFAULTS.people.slice();
      if (!fresh.tests.length) fresh.tests = DEFAULTS.tests.slice();
      fresh.appts.forEach((a) => { a.eventId = ''; a.calSync = 'pending'; });
      saveDb(fresh);
      return { result: { ...toClient(fresh), calendarErrors: [] } };
    }
    return { apiError: 'fn', message: 'Unknown action' };
  } catch (e) {
    return { apiError: 'server', message: e.message };
  }
}

/* ---------------- HTTP ---------------- */
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/api' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (offline) { res.writeHead(503); return res.end('offline (test switch)'); }
      let out;
      try { out = api(JSON.parse(body || '{}')); } catch (e) { out = { apiError: 'server', message: e.message }; }
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out));
      }, MOCK_DELAY);
    });
    return;
  }
  if (url.pathname === '/dev-offline') {
    offline = url.searchParams.get('on') === '1';
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end(`fake API offline = ${offline}`);
  }
  if (url.pathname === '/dev-calendar') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(calendar, null, 2));
  }

  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(ROOT, p));
  const rel = path.relative(ROOT, file);
  if (rel.startsWith('..') || /^(dev|gas)([\\/]|$)/.test(rel)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}).listen(PORT, () => console.log(`Family Health running at http://localhost:${PORT}/?mock  (test PIN ${MOCK_PIN})`));
