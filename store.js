// Data layer. Stage 2: the family's data lives in a Google Sheet (Apps Script API, see gas/Code.js).
// This phone keeps a copy of the last data it saw, so the medicine list still opens without internet.

import { API_URL } from './config.js';

// Test mode (?mock) keeps its own login and copy, so testing never touches the real ones.
const MOCK = new URLSearchParams(location.search).has('mock');
const CACHE = MOCK ? 'mock.familyHealth.cache.v2' : 'familyHealth.cache.v2';
const PIN = MOCK ? 'mock.familyHealth.pin' : 'familyHealth.pin';

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
export function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function today() {
  return ymd(new Date());
}

/** `?mock` uses the local test server (dev/server.js) instead of Google. */
export function apiUrl() {
  return MOCK ? '/api' : API_URL;
}

export const getPin = () => localStorage.getItem(PIN);
export const setPin = (pin) => localStorage.setItem(PIN, pin);

/** Last data this device received: { state, syncedAt } or null. */
export function cached() {
  try { return JSON.parse(localStorage.getItem(CACHE)); } catch { return null; }
}

/** Log this device out: forget the PIN and the saved copy. */
export function forget() {
  localStorage.removeItem(CACHE);
  localStorage.removeItem(PIN);
}

export class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function call(fn, payload = {}, pin = getPin(), { keep = true } = {}) {
  if (!apiUrl()) throw new ApiError('config', '还没连接 Google Sheet（config.js 里的 API_URL 是空的）。');
  let res;
  try {
    res = await fetch(apiUrl(), {
      method: 'POST',
      // text/plain avoids the CORS pre-flight that Apps Script cannot answer.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ pin, fn, ...payload }),
    });
  } catch {
    throw new ApiError('offline', '没有网络 No connection');
  }
  if (!res.ok) throw new ApiError('offline', `服务器没回应 Server error (${res.status})`);
  let out;
  try { out = await res.json(); } catch { throw new ApiError('offline', '服务器回应不对 Bad server reply'); }
  if (out.apiError) throw new ApiError(out.apiError, out.message);
  if (keep) localStorage.setItem(CACHE, JSON.stringify({ state: out.result, syncedAt: new Date().toISOString() }));
  return out.result;
}

export const fetchAll = (pin) => call('getAll', {}, pin);
/** ops: [{ table, row }] or [{ table, id, del: true }] — returns the whole fresh state. */
export const apply = (ops) => call('apply', { ops });
export const replaceAll = (data) => call('replaceAll', { data });
/** Background job after a save: updates Google Calendar. Returns { synced, errors, busy? }. */
export const syncCalendar = () => call('syncCalendar', {}, getPin(), { keep: false });

/** Apply ops to a copy of the state on this phone, the same way the server will (for an instant screen update). */
export function applyLocal(state, ops) {
  const s = JSON.parse(JSON.stringify(state));
  for (const op of ops) {
    const rows = (s[op.table] ||= []);
    const id = op.del ? op.id : op.row.id;
    const i = rows.findIndex((r) => r.id === id);
    if (op.del) { if (i >= 0) rows.splice(i, 1); } else if (i >= 0) rows[i] = { ...rows[i], ...op.row }; else rows.push({ ...op.row });
  }
  return s;
}
