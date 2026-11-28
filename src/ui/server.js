import http from 'http';
import fs from 'fs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import dotenv from 'dotenv';
import { facilityName, FACILITY_NAMES, ASC_FACILITY_NAMES } from '../lib/facilities.js';
import { readAllLines, rotateIfNeeded, splitLines } from '../lib/logfiles.js';
import { currentAppointment, APPT_FILE as APPT } from '../lib/appointment.js';
import { autostartEnabled, setAutostart as writeAutostart } from '../lib/autostart.js';
import { DASHBOARD_PORT as PORT, DASHBOARD_URL as URL_, openUrl } from '../lib/platform.js';
import { STOP_FILE, STOP_WAIT_MS } from '../lib/utils.js';
import { WEEKDAYS } from '../lib/weekdays.js'; // not config.js: importing it loads .env into process.env
import { findRequest } from '../lib/requestlog.js';
import { DATE_RE, ts, parseCities, toEvent, activity, runStartIndex, phaseOf, startArgs } from './parse.js';

// Captured before .env is loaded: each Start gives the bot this plus a fresh read of .env,
// so a key removed from .env by hand doesn't linger in the bot's environment
const BASE_ENV = { ...process.env };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({ path: path.join(ROOT, '.env') });
const LOG = path.join(ROOT, 'bot.log');
const PID = path.join(ROOT, 'bot.pid');
const BUDGET = path.join(ROOT, '.request-budget.json');
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.html');
const ENV = path.join(ROOT, '.env');
const DEFAULT_DAILY_CAP = 1500;
// Start-at-login (Windows, macOS, Linux), see src/lib/autostart.js
function setAutostart(on) {
  try {
    writeAutostart(on, { keepRunning: true });
    return { ok: true, autostart: autostartEnabled() };
  } catch (err) {
    return { error: err.message.slice(0, 200) };
  }
}

function runningPid() {
  try {
    const pid = Number(fs.readFileSync(PID, 'utf8').trim());
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function tailLines(n) {
  try {
    return splitLines(fs.readFileSync(LOG, 'utf8').trimEnd()).slice(-n);
  } catch {
    return [];
  }
}

// Everything the bot did for one check: from the previous check's summary line to this one's
function checkActivity(at) {
  const lines = readAllLines({ days: 14 }).map(ts).filter(Boolean);
  const end = lines.findIndex(p => p.at === at && p.msg.startsWith('earliest per city:'));
  if (end < 0) return { missing: true };
  let start = end - 1;
  while (start >= 0 && !lines[start].msg.startsWith('earliest per city:') && !/^Initializing with current date/.test(lines[start].msg)) start--;
  // Only what the check itself did: signing in/out has its own rows in the table
  const items = lines.slice(start + 1, end).map(activity)
    .filter(a => a && a.kind !== 'next-order' && a.kind !== 'rest' && !(a.kind === 'req' && /^(sign-in|sign-out|account check)/.test(a.what)));
  return { items };
}

function status() {
  dotenv.config({ path: ENV, override: true }); // pick up hand edits to .env too
  const lines = tailLines(4000);
  const pid = runningPid();

  // Everything since the most recent start
  const startIdx = runStartIndex(lines);
  const run = startIdx >= 0 ? lines.slice(startIdx) : [];
  const parsed = run.map(ts).filter(Boolean);

  const startedAt = parsed[0]?.at || null;
  const current = parsed[0]?.msg.match(/current date (\d{4}-\d{2}-\d{2})/)?.[1] || null;
  const min = parsed.find(p => p.msg.startsWith('Minimum date:'))?.msg.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || null;
  const dryRun = parsed.some(p => p.msg.includes('[DRY RUN MODE]'));

  const checks = parsed.filter(p => p.msg.startsWith('earliest per city:'))
    .map(p => ({ at: p.at, cities: parseCities(p.msg) }));

  // What the bot is doing right now, judged from its latest line
  let phase = pid ? 'checking' : 'stopped', until = null, since = null;
  const lastLine = parsed[parsed.length - 1];
  if (pid && lastLine) {
    since = lastLine.at;
    ({ phase, until } = phaseOf(lastLine));
  }

  let budgetUsed = 0;
  try {
    const cutoff = Date.now() - 24 * 3600 * 1000;
    budgetUsed = JSON.parse(fs.readFileSync(BUDGET, 'utf8')).filter(t => t >= cutoff).length;
  } catch {}

  const all = lines.map(ts).filter(Boolean);
  const allEvents = all.map(p => toEvent(p.at, p.msg)).filter(Boolean);
  const checkLog = [];
  for (let i = 0; i < all.length; i++) {
    const p = all[i];
    if (!p.msg.startsWith('earliest per city:')) continue;
    const sleepLine = all[i + 1]?.msg.startsWith('no good dates') ? all[i + 2] : all[i + 1];
    const m = sleepLine?.msg.match(/^sleeping ([\d.]+)s/);
    checkLog.push({ at: p.at, cities: parseCities(p.msg), next: m ? new Date(Date.parse(sleepLine.at) + m[1] * 1000).toISOString() : null });
  }

  // Every request the bot sent, plus the random pauses between cities
  const requests = all.map(activity).filter(Boolean);
  // Drop rests from before request logging existed, so the list starts clean
  const firstReq = requests.findIndex(r => r.kind === 'req');

  return {
    requests: firstReq < 0 ? [] : requests.slice(firstReq).slice(-400),
    pid, phase, until, since, dryRun, current, min, startedAt,
    window: { from: process.env.BOOK_FROM || null, to: process.env.BOOK_TO || null, mode: process.env.BOOK_MODE || 'book' },
    checksThisRun: checks.length,
    latest: checks[checks.length - 1] || null,
    previous: checks[checks.length - 2] || null,
    history: checks.slice(-40),
    events: allEvents.slice(-150),
    checkLog: checkLog.slice(-300),
    budgetUsed,
    budgetCap: Number(process.env.DAILY_REQUEST_CAP) || DEFAULT_DAILY_CAP,
    allCities: Object.entries(FACILITY_NAMES[process.env.COUNTRY_CODE] || {}).map(([id, name]) => ({ id, name })),
    watching: String(process.env.FACILITY_ID || '').split(',').map(s => s.trim()).filter(Boolean)
      .map(id => ({ id, name: facilityName(process.env.COUNTRY_CODE, id) })),
    bookings: allEvents.filter(e => e.text.startsWith('Booked ')).slice(-3).reverse(),
    log: lines.slice(-300),
    appointment: currentAppointment(),
  };
}

function setAppointment({ date, time, city }) {
  if (date === null) { fs.rmSync(APPT, { force: true }); return { ok: true }; }
  if (!DATE_RE.test(date || '')) return { error: 'date must be YYYY-MM-DD' };
  const clean = v => (typeof v === 'string' ? v.slice(0, 40) : null);
  fs.writeFileSync(APPT, JSON.stringify({ date, time: clean(time), city: clean(city) }));
  return { ok: true };
}

// ---------- history across bot.log + archives
function allChecks(days) {
  const out = [];
  for (const line of readAllLines({ days })) {
    const p = ts(line);
    if (p && p.msg.startsWith('earliest per city:')) out.push({ at: p.at, cities: parseCities(p.msg) });
  }
  return out;
}

// An "opening" = a city's earliest date moved earlier than at the previous check,
// i.e. someone cancelled. We also measure how long it stayed before being taken.
function insights() {
  const checks = allChecks(30);
  const appt = currentAppointment();
  const last = {}, openings = [];
  const checksByHour = Array(24).fill(0), checksByDay = Array(7).fill(0);
  checks.forEach((ch, idx) => {
    const t = new Date(ch.at);
    checksByHour[t.getHours()]++; checksByDay[t.getDay()]++;
    for (const c of ch.cities) {
      const prev = last[c.name];
      if (c.date && prev?.date && c.date < prev.date && Date.parse(ch.at) - Date.parse(prev.at) < 30 * 60000) {
        // Find when this city's earliest date was no longer this early
        let gone = null;
        for (let k = idx + 1; k < checks.length; k++) {
          const later = checks[k].cities.find(x => x.name === c.name);
          if (!later) continue;
          if (!later.date || later.date > c.date) { gone = checks[k].at; break; }
        }
        openings.push({
          at: ch.at, city: c.name, date: c.date, prevDate: prev.date,
          daysEarlier: Math.round((Date.parse(prev.date) - Date.parse(c.date)) / 86400000),
          lastedMin: gone ? Math.round((Date.parse(gone) - Date.parse(ch.at)) / 60000) : null,
          beatsAppt: !!(appt && c.date < appt.date),
        });
      }
      if (c.date) last[c.name] = { date: c.date, at: ch.at };
      else delete last[c.name];
    }
  });
  const byHour = Array(24).fill(0), byDay = Array(7).fill(0), byCity = {};
  for (const o of openings) {
    const t = new Date(o.at);
    byHour[t.getHours()]++; byDay[t.getDay()]++;
    byCity[o.city] = (byCity[o.city] || 0) + 1;
  }
  const lasted = openings.map(o => o.lastedMin).filter(v => v !== null).sort((a, b) => a - b);
  const best = {};
  for (const ch of checks) for (const c of ch.cities) if (c.date && (!best[c.name] || c.date < best[c.name].date)) best[c.name] = { date: c.date, at: ch.at };
  return {
    since: checks[0]?.at || null, checks: checks.length,
    openings: openings.slice(-40).reverse(), total: openings.length,
    byHour, byDay, checksByHour, checksByDay, byCity, best,
    medianLastedMin: lasted.length ? lasted[Math.floor(lasted.length / 2)] : null,
    beatsAppt: openings.filter(o => o.beatsAppt).length,
    refreshDelay: String(process.env.REFRESH_DELAY || ''),
    appointment: appt,
  };
}

// ---------- .env settings (credentials and SCHEDULE_ID are never read out or written here)
const weekdaysOf = value => {
  const v = String(value || '').trim().toLowerCase();
  return !v || v === 'all' ? [...WEEKDAYS] : v.split(',').map(d => d.trim()).filter(d => WEEKDAYS.includes(d));
};

function getSettings() {
  const cc = process.env.COUNTRY_CODE;
  const on = String(process.env.FACILITY_ID || '').trim();
  const ids = [...new Set([...Object.keys(FACILITY_NAMES[cc] || {}), ...(on ? [on] : [])])];
  const asc = String(process.env.ASC_FACILITY_ID || '').trim();
  const ascIds = [...new Set([...Object.keys(ASC_FACILITY_NAMES[cc] || {}), ...(asc ? [asc] : [])])];
  const [rmin, rmax = rmin] = String(process.env.REFRESH_DELAY || '60').split('-').map(Number);
  return {
    cities: ids.map(id => ({ id, name: facilityName(cc, id), on: id === on })),
    ascCities: ascIds.map(id => ({ id, name: ASC_FACILITY_NAMES[cc]?.[id] || `#${id}`, on: id === asc })),
    consulateWeekdays: weekdaysOf(process.env.CONSULATE_WEEKDAYS),
    ascWeekdays: weekdaysOf(process.env.ASC_WEEKDAYS),
    stopAfterBooking: /^(true|1|yes)$/i.test(String(process.env.STOP_AFTER_BOOKING || '').trim()),
    maxBookings: String(process.env.MAX_BOOKINGS || '').trim(),
    refreshMin: rmin, refreshMax: rmax,
    dailyCap: Number(process.env.DAILY_REQUEST_CAP) || DEFAULT_DAILY_CAP,
    countryCode: cc || '',
    autostart: autostartEnabled(),
    restartNeeded: !!runningPid(),
  };
}

function writeEnv(updates) {
  let text = fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8') : '';
  for (const [k, v] of Object.entries(updates)) {
    const line = `${k}=${v}`;
    const re = new RegExp(`^${k}=.*$`, 'm');
    // a function replacement, so a "$" in a value is never expanded
    text = re.test(text) ? text.replace(re, () => line) : text.replace(/\n?$/, '\n') + line + '\n';
    process.env[k] = String(v);
  }
  fs.writeFileSync(ENV, text);
}

// "all" when every day is ticked; refuses an empty list (the bot would never book)
function weekdaysValue(list, what) {
  const days = Array.isArray(list) ? [...new Set(list.map(String))] : [];
  if (!days.length) return { error: `${what}: tick at least one day` };
  if (days.some(d => !WEEKDAYS.includes(d))) return { error: `${what}: unknown day` };
  return { value: days.length === 7 ? 'all' : WEEKDAYS.filter(d => days.includes(d)).join(',') };
}

function setSettings(b) {
  const st = getSettings();
  const city = String(b.city || '');
  if (!st.cities.some(c => c.id === city)) return { error: 'pick one consulate' };
  const asc = String(b.ascCity || '');
  if (asc && !st.ascCities.some(c => c.id === asc)) return { error: 'unknown ASC (CASV) location' };
  const cw = weekdaysValue(b.consulateWeekdays, 'Interview days');
  if (cw.error) return cw;
  const aw = weekdaysValue(b.ascWeekdays, 'ASC days');
  if (aw.error) return aw;
  const maxBookings = String(b.maxBookings ?? '').trim();
  if (maxBookings && !/^(10|[1-9])$/.test(maxBookings)) return { error: 'max bookings: empty (no limit) or 1–10' };
  const rmin = Math.round(Number(b.refreshMin)), rmax = Math.round(Number(b.refreshMax));
  if (!(rmin >= 60 && rmax >= rmin && rmax <= 3600)) return { error: 'time between checks: 60s minimum, max ≥ min, up to 3600s' };
  const cap = Math.round(Number(b.dailyCap));
  if (!(cap >= 20 && cap <= 3000)) return { error: 'daily cap must be 20–3000' };
  writeEnv({
    FACILITY_ID: city, ASC_FACILITY_ID: asc,
    CONSULATE_WEEKDAYS: cw.value, ASC_WEEKDAYS: aw.value,
    STOP_AFTER_BOOKING: b.stopAfterBooking ? 'true' : 'false', MAX_BOOKINGS: maxBookings,
    REFRESH_DELAY: rmin === rmax ? String(rmin) : `${rmin}-${rmax}`, DAILY_REQUEST_CAP: cap,
  });
  return { ok: true, restartNeeded: !!runningPid() };
}

function start({ from, to, dryRun }) {
  if (runningPid()) return { error: 'already running' };
  // Blocks a window that reaches your current appointment: the bot could move you later
  const r = startArgs({ from, to, dryRun }, currentAppointment());
  if (r.error) return r;
  // Remember the window for next time (the dashboard form uses it)
  writeEnv({ BOOK_FROM: from || '', BOOK_TO: to, BOOK_MODE: dryRun ? 'watch' : 'book' });
  const env = { ...BASE_ENV, ...dotenv.parse(fs.existsSync(ENV) ? fs.readFileSync(ENV) : '') };
  const out = fs.openSync(LOG, 'a');
  const child = spawn(process.execPath, r.args, { cwd: ROOT, env, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  // The bot can stop on its own (booking limit, max date passed...): don't keep a stale pid
  child.on('exit', () => {
    try { if (Number(fs.readFileSync(PID, 'utf8')) === child.pid) fs.rmSync(PID, { force: true }); } catch {}
  });
  child.unref();
  fs.writeFileSync(PID, String(child.pid));
  return { ok: true, pid: child.pid };
}

// Ask the bot to stop via the stop-request file (Windows can't send a catchable
// signal); it finishes a booking in progress and signs out first, so wait before forcing it
async function stop() {
  const pid = runningPid();
  if (!pid) return { error: 'not running' };
  fs.writeFileSync(STOP_FILE, '');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < STOP_WAIT_MS / 500 && alive(); i++) await new Promise(r => setTimeout(r, 500));
  if (alive()) process.kill(pid);
  fs.rmSync(PID, { force: true });
  return { ok: true };
}

function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e4) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

// Other websites open in the browser must not be able to drive this server
function sameOrigin(req) {
  const origin = req.headers.origin;
  const okOrigin = !origin || origin === `http://localhost:${PORT}` || origin === `http://127.0.0.1:${PORT}`;
  const okHost = [`localhost:${PORT}`, `127.0.0.1:${PORT}`].includes(req.headers.host);
  return okOrigin && okHost;
}

const server = http.createServer(async (req, res) => {
  const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (!sameOrigin(req)) return json(403, { error: 'forbidden' });
  // JSON content type forces a CORS preflight for cross-site POSTs, which this server never approves
  if (req.method === 'POST' && !String(req.headers['content-type']).startsWith('application/json')) return json(415, { error: 'expected JSON' });
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(PAGE));
  }
  if (req.method === 'GET' && req.url === '/api/status') return json(200, status());
  if (req.method === 'POST' && req.url === '/api/start') { const r = start(await readBody(req)); return json(r.error ? 400 : 200, r); }
  if (req.method === 'POST' && req.url === '/api/appointment') { const r = setAppointment(await readBody(req)); return json(r.error ? 400 : 200, r); }
  if (req.method === 'GET' && req.url === '/api/insights') return json(200, insights());
  if (req.method === 'GET' && req.url.startsWith('/api/check?')) {
    return json(200, checkActivity(new URL(req.url, 'http://localhost').searchParams.get('at') || ''));
  }
  if (req.method === 'GET' && req.url.startsWith('/api/request?')) {
    const q = new URL(req.url, 'http://localhost').searchParams;
    return json(200, findRequest(q.get('label') || '', q.get('at') || '') || { missing: true });
  }
  if (req.method === 'GET' && req.url === '/api/settings') return json(200, getSettings());
  if (req.method === 'POST' && req.url === '/api/settings') { const r = setSettings(await readBody(req)); return json(r.error ? 400 : 200, r); }
  if (req.method === 'POST' && req.url === '/api/autostart') {
    const r = await setAutostart(!!(await readBody(req)).on);
    return json(r.error ? 500 : 200, r);
  }
  if (req.method === 'POST' && req.url === '/api/quit') {
    const { stopBot } = await readBody(req);
    const botStopped = stopBot && runningPid() ? !(await stop()).error : false;
    json(200, { ok: true, botStopped });
    // exit 0 = deliberate quit, so a start-at-login item doesn't relaunch it
    setTimeout(() => process.exit(0), 200);
    return;
  }
  if (req.method === 'POST' && req.url === '/api/stop') { const r = await stop(); return json(r.error ? 400 : 200, r); }
  json(404, { error: 'not found' });
});

// Closing the Terminal window that started us sends SIGHUP; keep running
process.on('SIGHUP', () => {});

const rotate = () => { try { const f = rotateIfNeeded(); if (f) console.log(`archived log to ${f}`); } catch (e) { console.error('log rotation failed:', e.message); } };
rotate();
setInterval(rotate, 10 * 60 * 1000);

const openBrowser = () => { if (process.argv.includes('--open')) openUrl(URL_); };

server.on('error', err => {
  // Already running (e.g. started at login): just bring it up in the browser
  if (err.code === 'EADDRINUSE') {
    console.log(`Dashboard already running at ${URL_}`);
    openBrowser();
    process.exit(0);
  }
  throw err;
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Visa bot dashboard: ${URL_}`);
  openBrowser();
});
