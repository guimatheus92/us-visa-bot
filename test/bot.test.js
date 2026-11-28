import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { Response } from 'node-fetch';
import { Bot, nextMaxDate } from '../src/lib/bot.js';
import { VisaHttpClient } from '../src/lib/client.js';
import { parseWeekdays, parseBoolean, parsePositiveInt, parseRefreshDelay, getConfig } from '../src/lib/config.js';
import { botCommand, shutdown } from '../src/commands/bot.js';
import { ts, parseCities, toEvent, phaseOf, runStartIndex, startArgs } from '../src/ui/parse.js';
import { BOOKED_RE, currentAppointment } from '../src/lib/appointment.js';
import { writeFileSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const config = { scheduleId: '1', facilityId: '56', ascFacilityId: '60', countryCode: 'br' };
const APPLIED = 'Consular Appointment: 10 November, 2026, 08:30 São Paulo - SP local time';
const UNCHANGED = 'Consular Appointment: 4 March, 2027, 07:30 São Paulo - SP local time';

// Never touches the real .request-budget.json, so tests don't count against the real daily cap
const fakeBudget = () => ({ cap: 1500, used: () => 0, take: async () => {}, record: () => {} });

function makeBot({ dates = [], ascDates = ['2026-10-27'], appointment = APPLIED, attempts = [3, 2], overrides = {} } = {}) {
  Bot.lastHadDates = null;
  const bot = new Bot({ ...config, ...overrides }, { budget: fakeBudget() });
  const booked = [];
  const left = [...attempts];
  bot.client = {
    checkAvailableDate: async (h, s, facilityId) => (facilityId === config.ascFacilityId ? ascDates : dates),
    checkAvailableTime: async () => '08:30',
    remainingAttempts: async () => left.shift(),
    currentAppointment: async () => {
      if (appointment instanceof Error) throw appointment;
      return appointment;
    },
    book: async (...args) => { booked.push(args); return true; }
  };
  return { bot, booked };
}

const stubExit = (t) => t.mock.method(process, 'exit', (code) => { throw new Error(`exit ${code}`); });

test('ceiling steps down to the end of the previous month', () => {
  assert.equal(nextMaxDate('2026-11-10'), '2026-10-31');
  assert.equal(nextMaxDate('2026-10-28'), '2026-09-30');
  assert.equal(nextMaxDate('2027-01-15'), '2026-12-31');
});

test('lists dates before current and within the ceiling, earliest first', async () => {
  const { bot } = makeBot({ dates: ['2027-01-05', '2026-11-10', '2026-10-29', '2027-03-10'] });
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', undefined, '2026-11-30'), ['2026-10-29', '2026-11-10']);
});

test('ignores dates after the ceiling (January when only Oct/Nov count)', async () => {
  const { bot } = makeBot({ dates: ['2026-12-01', '2027-01-05'] });
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', undefined, '2026-11-30'), []);
});

test('without a max date any earlier date counts', async () => {
  const { bot } = makeBot({ dates: ['2027-03-01'] });
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', undefined, undefined), ['2027-03-01']);
});

test('without ASC_FACILITY_ID books the consulate only', async () => {
  const { bot, booked } = makeBot({ overrides: { ascFacilityId: undefined } });
  assert.equal(await bot.bookAppointment({}, '2026-11-10'), true);
  assert.equal(booked[0][5], null);
});

test('after booking November, another November date is ignored', async () => {
  const { bot } = makeBot({ dates: ['2026-11-05'] });
  assert.deepEqual(await bot.checkAvailableDates({}, '2026-11-20', undefined, nextMaxDate('2026-11-20')), []);
});

test('refuses to book after the ceiling', async () => {
  const { bot, booked } = makeBot();
  assert.equal(await bot.bookAppointment({}, '2026-12-15', '2026-11-30'), null);
  assert.equal(booked.length, 0);
});

test('never books without an ASC (CASV) slot', async () => {
  const { bot, booked } = makeBot({ ascDates: [] });
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), null);
  assert.equal(booked.length, 0);
});

test('books consulate and ASC together and confirms on the group page', async () => {
  const { bot, booked } = makeBot();
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  assert.deepEqual(booked[0].slice(1, 6), ['1', '56', '2026-11-10', '08:30', { facilityId: '60', date: '2026-10-27', time: '08:30' }]);
});

test('does not mistake 14 March for 4 March', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: 'Consular Appointment: 14 March, 2027, 07:30', attempts: [3, 3] });
  assert.equal(await bot.bookAppointment({}, '2027-03-04'), false);
});

test('keeps looking when the booking was not applied and no attempt was spent', async () => {
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 3] });
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), false);
});

test('stops when the booking was not applied but the attempt counter changed', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 2] });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
});

test('stops when the attempt counter cannot be read', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [null, null] });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
});

test('stops when the result cannot be verified', async (t) => {
  stubExit(t);
  const { bot } = makeBot({ appointment: new Error('socket hang up') });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
});

test('counts consecutive empty date lists and resets when dates come back', async () => {
  const lists = [[], [], ['2027-03-10']];
  const { bot } = makeBot();
  bot.client.checkAvailableDate = async () => lists.shift();

  await bot.checkAvailableDates({}, '2027-03-04');
  await bot.checkAvailableDates({}, '2027-03-04');
  assert.equal(bot.emptyStreak, 2);

  await bot.checkAvailableDates({}, '2027-03-04');
  assert.equal(bot.emptyStreak, 0);
});

test('parses weekday lists, "all" and unset mean any day', (t) => {
  assert.deepEqual(parseWeekdays('mon,wed', 'X'), [1, 3]);
  assert.deepEqual(parseWeekdays(' Mon , WED ', 'X'), [1, 3]);
  assert.equal(parseWeekdays('all', 'X'), null);
  assert.equal(parseWeekdays(' ALL ', 'X'), null);
  assert.equal(parseWeekdays(undefined, 'X'), null);
  stubExit(t);
  assert.throws(() => parseWeekdays('seg', 'X'), /exit 1/);
});

test('only interview dates on allowed weekdays count', async () => {
  // 2026-10-27 is a Tuesday, 2026-10-28 a Wednesday, 2026-11-02 a Monday
  const { bot } = makeBot({ dates: ['2026-10-27', '2026-10-28', '2026-11-02'], overrides: { consulateWeekdays: [1, 3] } });
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', undefined, '2026-11-30'), ['2026-10-28', '2026-11-02']);
});

test('without interview weekdays any day counts', async () => {
  const { bot } = makeBot({ dates: ['2026-10-27'], overrides: { consulateWeekdays: null } });
  assert.deepEqual(await bot.checkAvailableDates({}, '2027-03-04', undefined, '2026-11-30'), ['2026-10-27']);
});

test('refuses to book an interview on a weekday that is not allowed', async () => {
  const { bot, booked } = makeBot({ overrides: { consulateWeekdays: [1, 3] } });
  assert.equal(await bot.bookAppointment({}, '2026-10-27', '2026-11-30'), null);
  assert.equal(booked.length, 0);
});

test('picks the first ASC date on an allowed weekday', async () => {
  // 2026-10-24 is a Saturday, 2026-10-26 a Monday
  const { bot, booked } = makeBot({ ascDates: ['2026-10-24', '2026-10-26'], appointment: 'Consular Appointment: 28 October, 2026, 08:30', overrides: { ascWeekdays: [1, 2, 3, 4, 5] } });
  assert.equal(await bot.bookAppointment({}, '2026-10-28', '2026-11-30'), true);
  assert.equal(booked[0][5].date, '2026-10-26');
});

test('never books when no ASC date falls on an allowed weekday', async () => {
  const { bot, booked } = makeBot({ ascDates: ['2026-10-24'], overrides: { ascWeekdays: [1, 2, 3, 4, 5] } });
  assert.equal(await bot.bookAppointment({}, '2026-10-28', '2026-11-30'), null);
  assert.equal(booked.length, 0);
});

// ASC dates depend on the interview slot: none for 2026-10-28, some for later interviews
const ascByInterview = (none) => async (h, s, facilityId, query = '') =>
  (facilityId === config.ascFacilityId ? (none.some(d => query.includes(d)) ? [] : ['2026-10-30']) : []);

test('tries the next interview date when the earliest has no ASC slot', async () => {
  const { bot, booked } = makeBot({ appointment: 'Consular Appointment: 2 November, 2026, 08:30' });
  bot.client.checkAvailableDate = ascByInterview(['2026-10-28']);
  assert.equal(await bot.bookEarliest({}, ['2026-10-28', '2026-11-02'], '2026-11-30'), '2026-11-02');
  assert.equal(booked.length, 1);
  assert.equal(booked[0][3], '2026-11-02');
});

test('never submits twice in one check: stops after a booking that was not applied', async () => {
  const { bot, booked } = makeBot({ appointment: UNCHANGED, attempts: [3, 3] });
  assert.equal(await bot.bookEarliest({}, ['2026-10-28', '2026-11-02'], '2026-11-30'), null);
  assert.equal(booked.length, 1);
});

test('tries at most 3 interview dates per check', async () => {
  const { bot, booked } = makeBot();
  let timeLookups = 0;
  bot.client.checkAvailableDate = ascByInterview(['2026-10-28', '2026-11-02', '2026-11-04', '2026-11-09']);
  bot.client.checkAvailableTime = async () => { timeLookups++; return '08:30'; };
  assert.equal(await bot.bookEarliest({}, ['2026-10-28', '2026-11-02', '2026-11-04', '2026-11-09'], '2026-11-30'), null);
  assert.equal(timeLookups, 3);
  assert.equal(booked.length, 0);
});

const page = (html, session) => new Response(
  `<html><head><meta name="csrf-token" content="tok-${session}"></head><body>${html}</body></html>`,
  { headers: { 'set-cookie': `_yatri_session=${session}; path=/` } }
);
const PICKER = '<input type="checkbox" name="applicants[]" value="111"><input type="checkbox" name="applicants[]" value="222">';
const FORM = `<form id="appointment-form"><input type="hidden" name="authenticity_token" value="form-tok">
  <select id="appointments_consulate_appointment_facility_id"></select>
  <input type="submit" name="commit" id="appointments_submit" value="Reschedule"></form>`;

function makeClient(pages) {
  const client = new VisaHttpClient('br', 'e', 'p');
  const calls = { gets: [], post: null };
  client._anonymousRequest = async (url, headers) => {
    calls.gets.push({ url, cookie: headers.Cookie });
    return page(pages[calls.gets.length - 1], `s${calls.gets.length}`);
  };
  client._submitFormWithRedirect = async (url, headers, data) => {
    calls.post = { headers, data };
    return new Response('<p>instructions</p>');
  };
  return { client, calls };
}

test('group booking walks limit warning -> applicant picker -> form, then posts exactly the form fields', async (t) => {
  const cwd = process.cwd();
  process.chdir(tmpdir()); // book() saves the response page to the working directory
  t.after(() => process.chdir(cwd));
  const { client, calls } = makeClient([PICKER, FORM]);

  const ok = await client.book({ Cookie: '_yatri_session=s0' }, '9', '56', '2026-11-10', '08:30', { facilityId: '60', date: '2026-10-27', time: '07:15' });

  assert.equal(ok, true);
  assert.match(calls.gets[0].url, /\/schedule\/9\/appointment\?confirmed_limit_message=1&commit=Continue$/);
  assert.equal(calls.gets[1].cookie, '_yatri_session=s1');
  assert.match(decodeURIComponent(calls.gets[1].url), /\/schedule\/9\/appointment\?applicants\[\]=111&applicants\[\]=222&confirmed_limit_message=1&commit=Continue$/);
  assert.equal(calls.post.headers.Cookie, '_yatri_session=s2');
  assert.deepEqual(calls.post.data, {
    'authenticity_token': 'form-tok',
    'confirmed_limit_message': '1',
    'use_consulate_appointment_capacity': 'true',
    'appointments[consulate_appointment][facility_id]': '56',
    'appointments[consulate_appointment][date]': '2026-11-10',
    'appointments[consulate_appointment][time]': '08:30',
    'appointments[asc_appointment][facility_id]': '60',
    'appointments[asc_appointment][date]': '2026-10-27',
    'appointments[asc_appointment][time]': '07:15',
    'commit': 'Reschedule'
  });
});

test('never posts when the reschedule form is not reached', async () => {
  const { client, calls } = makeClient([PICKER, '<p>Sign in</p>']);
  const ok = await client.book({}, '9', '56', '2026-11-10', '08:30', { facilityId: '60', date: '2026-10-27', time: '07:15' });
  assert.equal(ok, false);
  assert.equal(calls.post, null);
});

test('a response without a session cookie fails with a clear error', () => {
  const client = new VisaHttpClient('br', 'e', 'p');
  assert.throws(() => client._extractRelevantCookies(new Response('<html>busy</html>')), /no session cookie/);
  assert.throws(() => client._extractRelevantCookies(new Response('x', { headers: { 'set-cookie': 'other=1' } })), /no session cookie/);
});

// Runs the real loop with login/date lookups stubbed and every sleep recorded instead of waited
// Dates far in the future keep the loop's "max date has passed" check out of the way
function runLoop(t, { initialize, checkAvailableDates, bookEarliest, onExit, env = {} }) {
  for (const [k, v] of Object.entries({ EMAIL: 'e', PASSWORD: 'p', SCHEDULE_ID: '1', FACILITY_ID: '56', COUNTRY_CODE: 'br' })) {
    process.env[k] ??= v;
  }
  // Deterministic regardless of the local .env
  Object.assign(process.env, { REFRESH_DELAY: '60', STOP_AFTER_BOOKING: '', MAX_BOOKINGS: '' }, env);
  const sleeps = [];
  const exits = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { sleeps.push(ms / 1000); setImmediate(fn); });
  t.mock.method(process, 'exit', (code) => { exits.push(code); onExit?.(code); });

  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  // Hang forever once the scenario is over, so the loop stops without exiting the test process
  const stop = () => { finish(); return new Promise(() => {}); };
  t.mock.method(Bot.prototype, 'initialize', () => initialize(stop));
  if (checkAvailableDates) t.mock.method(Bot.prototype, 'checkAvailableDates', () => checkAvailableDates(stop));
  if (bookEarliest) t.mock.method(Bot.prototype, 'bookEarliest', bookEarliest);

  botCommand({ current: '2099-12-31', max: '2099-12-31' });
  return done.then(() => ({ sleeps, exits }));
}

test('errors never retry in a tight loop: wait the refresh delay, pause 1 h from the 3rd failure in a row', async (t) => {
  let logins = 0;
  const { sleeps } = await runLoop(t, {
    initialize: async (stop) => {
      if (++logins > 4) return stop();
      throw new TypeError("Cannot read properties of null (reading 'split')");
    }
  });
  assert.deepEqual(sleeps, [60, 60, 3600, 3600]);
});

test('a successful check resets the failure count', async (t) => {
  let logins = 0, checks = 0;
  const { sleeps } = await runLoop(t, {
    initialize: async (stop) => {
      logins++;
      if (logins <= 2) throw new Error('no session cookie');
      return logins === 3 ? {} : stop();
    },
    checkAvailableDates: async () => {
      if (++checks === 1) return [];
      throw new SyntaxError('Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON');
    }
  });
  // 2 failures, a good check (normal 60 s delay), then the next failure counts from 1 again
  assert.deepEqual(sleeps, [60, 60, 60, 60]);
});

test('parses STOP_AFTER_BOOKING and MAX_BOOKINGS, rejecting typos', (t) => {
  assert.equal(parseBoolean('true', 'X'), true);
  assert.equal(parseBoolean(' YES ', 'X'), true);
  assert.equal(parseBoolean('1', 'X'), true);
  assert.equal(parseBoolean('false', 'X'), false);
  assert.equal(parseBoolean('', 'X'), false);
  assert.equal(parseBoolean(undefined, 'X'), false);
  assert.equal(parsePositiveInt('2', 'X'), 2);
  assert.equal(parsePositiveInt('', 'X'), null);
  assert.equal(parsePositiveInt(undefined, 'X'), null);
  stubExit(t);
  assert.throws(() => parseBoolean('ture', 'X'), /exit 1/);
  assert.throws(() => parsePositiveInt('0', 'X'), /exit 1/);
  assert.throws(() => parsePositiveInt('two', 'X'), /exit 1/);
});

// Each check offers one date; every booking succeeds; the 4th check ends the scenario
function bookingScenario({ failAfterFirstBooking = false } = {}) {
  let checks = 0, logins = 0;
  const booked = [];
  return {
    booked,
    initialize: async () => { logins++; return {}; },
    checkAvailableDates: async (stop) => {
      checks++;
      if (failAfterFirstBooking && checks === 2) throw new Error('Your session expired');
      return checks >= 4 ? stop() : [`2099-0${7 - checks}-15`];
    },
    bookEarliest: async (h, dates) => { booked.push(dates[0]); return dates[0]; }
  };
}

test('STOP_AFTER_BOOKING stops right after the first confirmed booking', async (t) => {
  const s = bookingScenario();
  const { exits } = await runLoop(t, { ...s, onExit: () => { s.atExit ??= s.booked.length; }, env: { STOP_AFTER_BOOKING: 'true' } });
  assert.equal(exits[0], 0);
  assert.equal(s.atExit, 1);
});

test('MAX_BOOKINGS counts bookings across restarts and stops at the limit', async (t) => {
  const s = bookingScenario({ failAfterFirstBooking: true });
  const { exits } = await runLoop(t, { ...s, onExit: () => { s.atExit ??= s.booked.length; }, env: { MAX_BOOKINGS: '2' } });
  // booking 1, a session error restarts the loop, booking 2 -> stop
  assert.equal(exits[0], 0);
  assert.equal(s.atExit, 2);
});

test('without STOP_AFTER_BOOKING or MAX_BOOKINGS the bot keeps going after a booking', async (t) => {
  const s = bookingScenario();
  const { exits } = await runLoop(t, s);
  assert.equal(s.booked.length, 3);
  assert.deepEqual(exits, []);
});

// ---------- the dashboard reads the bot's log: prove the real lines are understood

// Every console.log line, as it lands in bot.log ("[ISO] message")
function captureLog(t) {
  const lines = [];
  t.mock.method(console, 'log', (...parts) => { lines.push(parts.join(' ')); });
  return lines;
}
const msgs = lines => lines.map(ts).filter(Boolean);
const events = lines => msgs(lines).map(p => toEvent(p.at, p.msg)).filter(Boolean);

test('contract: a check shows up as a "Sao Paulo" row with its earliest date and count', async (t) => {
  const lines = captureLog(t);
  const { bot } = makeBot({ dates: ['2027-04-08', '2027-04-06'] });
  await bot.checkAvailableDates({}, '2027-03-04', undefined, '2026-12-31');
  const all = msgs(lines);
  const summary = all.find(p => p.msg.startsWith('earliest per city:'));
  assert.deepEqual(parseCities(summary.msg), [{ name: 'Sao Paulo', id: '56', date: '2027-04-06', count: 2 }]);
  // the line right after the summary starts with "no good dates", so the next one can be "sleeping"
  assert.match(all[all.indexOf(summary) + 1].msg, /^no good dates/);
  // dates later than the current one are only counted, never one line each
  assert.equal(lines.filter(l => l.includes('2027-04-08')).length, 0);
});

test('contract: an earlier date turned down by a rule becomes an "early" event', async (t) => {
  const lines = captureLog(t);
  const { bot } = makeBot({ dates: ['2026-12-17'] });
  await bot.checkAvailableDates({}, '2027-03-04', undefined, '2026-11-30');
  const early = events(lines).filter(e => e.kind === 'early');
  assert.equal(early.length, 1);
  assert.match(early[0].text, /^Sao Paulo had 2026-12-17 — 77 days earlier/);
});

test('contract: dates running out and coming back are events, an empty list is a "—×0" row', async (t) => {
  const lines = captureLog(t);
  const { bot } = makeBot();
  let next = ['2027-04-06'];
  bot.client.checkAvailableDate = async () => next;
  await bot.checkAvailableDates({}, '2027-03-04');
  next = [];
  await bot.checkAvailableDates({}, '2027-03-04');
  next = ['2027-04-06'];
  await bot.checkAvailableDates({}, '2027-03-04');
  const texts = events(lines).map(e => `${e.kind}: ${e.text}`);
  assert.ok(texts.some(x => x.startsWith('info: Sao Paulo: no dates offered right now')), texts.join('\n'));
  assert.ok(texts.includes('info: Sao Paulo returning dates again'), texts.join('\n')); // no chime
  const empty = msgs(lines).find(p => p.msg.includes('=—×0'));
  assert.deepEqual(parseCities(empty.msg), [{ name: 'Sao Paulo', id: '56', date: null, count: 0 }]);
});

test('contract: a confirmed booking is "Found" then "Booked", and becomes the current appointment', async (t) => {
  const lines = captureLog(t);
  const { bot } = makeBot();
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  const ev = events(lines);
  assert.ok(ev.some(e => e.icon === 'found' && e.text === 'Found 2026-11-10 in Sao Paulo'), JSON.stringify(ev));
  const booked = ev.find(e => e.icon === 'booked');
  assert.equal(booked.text, 'Booked 2026-11-10 at 08:30 — Sao Paulo + ASC 2026-10-27 08:30 Sao Paulo ASC Unidade Vila Mariana');
  const line = lines.find(l => l.includes('booked time at'));
  assert.deepEqual(line.match(BOOKED_RE).slice(2).map(s => s.trim()), ['2026-11-10', '08:30', 'Sao Paulo']);
});

test('contract: a booking not applied is a red "failed" event, and the bot keeps looking', async (t) => {
  const lines = captureLog(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 3] });
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), false);
  assert.ok(events(lines).some(e => e.kind === 'bad' && /^Booking 2026-11-10 08:30 in Sao Paulo failed/.test(e.text)));
});

test('contract: a booking NOT confirmed is a red event and the bot stops', async (t) => {
  const lines = captureLog(t);
  stubExit(t);
  const { bot } = makeBot({ appointment: UNCHANGED, attempts: [3, 2] });
  await assert.rejects(bot.bookAppointment({}, '2026-11-10', '2026-11-30'), /exit 1/);
  const ev = events(lines);
  assert.ok(ev.some(e => e.kind === 'bad' && /NOT confirmed — your account page shows/.test(e.text)), JSON.stringify(ev));
  assert.ok(ev.some(e => e.text === 'Bot stopped'));
});

test('contract: a dry run is a "would have booked" event', async (t) => {
  const lines = captureLog(t);
  const { bot } = makeBot();
  bot.dryRun = true;
  assert.equal(await bot.bookAppointment({}, '2026-11-10', '2026-11-30'), true);
  assert.ok(events(lines).some(e => e.kind === 'warn' && e.text === 'Dry run: would have booked 2026-11-10 08:30'));
});

test('contract: waits, re-logins and pauses drive the dashboard phase; a pause is never "stopped after failures"', async (t) => {
  const lines = captureLog(t);
  let logins = 0, checks = 0;
  await runLoop(t, {
    initialize: async (stop) => {
      logins++;
      if (logins <= 3) throw new Error('Your session expired, please sign in again to continue.');
      if (logins === 5) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return logins === 6 ? stop() : {};
    },
    checkAvailableDates: async () => {
      if (++checks === 1) return [];
      throw new Error('Unexpected token');
    },
  });
  const phases = msgs(lines).map(p => phaseOf(p).phase);
  assert.ok(phases.includes('waiting'));   // "sleeping 60.0s"
  assert.ok(phases.includes('relogin'));   // "Re-login in 1m"
  assert.ok(phases.includes('paused'));    // "Backing off 60m"
  const texts = events(lines).map(e => e.text);
  assert.ok(texts.includes('Session expired — signing in again in 1 min'), texts.join('\n'));
  assert.ok(texts.includes('Site dropped the connection — pausing 1h'), texts.join('\n'));
  assert.ok(!texts.some(x => /Stopped after repeated failures/.test(x)), texts.join('\n'));
  // every restart after a pause or a re-login still counts as the same run
  const raw = lines.filter(l => ts(l));
  assert.equal(runStartIndex(raw), raw.findIndex(l => l.includes('Initializing with current date')));
});

test('REFRESH_DELAY: a number or a range; anything else stops before login', (t) => {
  assert.deepEqual(parseRefreshDelay('60'), { min: 60, max: 60 });
  assert.deepEqual(parseRefreshDelay('60-120'), { min: 60, max: 120 });
  assert.deepEqual(parseRefreshDelay(''), { min: 60, max: 60 });
  stubExit(t);
  for (const bad of ['20', '120-60', 'abc', '60-']) assert.throws(() => parseRefreshDelay(bad), /exit 1/, bad);
});

test('FACILITY_ID must be a single consulate', (t) => {
  const saved = process.env.FACILITY_ID;
  t.after(() => { process.env.FACILITY_ID = saved; });
  for (const [k, v] of Object.entries({ EMAIL: 'e', PASSWORD: 'p', SCHEDULE_ID: '1', COUNTRY_CODE: 'br' })) process.env[k] ??= v;
  process.env.FACILITY_ID = '56,54';
  stubExit(t);
  assert.throws(() => getConfig(), /exit 1/);
});

test('Start: refused without an appointment or when the window reaches it; otherwise -c, --max and -m', () => {
  assert.match(startArgs({ from: '2026-12-01', to: '2027-01-31' }, null).error, /current appointment first/);
  assert.match(startArgs({ from: '2026-12-01', to: '2027-03-04' }, { date: '2027-03-04' }).error, /must be before your current appointment/);
  assert.match(startArgs({ from: '2027-02-01', to: '2027-01-31' }, { date: '2027-03-04' }).error, /"From" must be on or before "To"/);
  assert.deepEqual(startArgs({ from: '2026-12-01', to: '2027-01-31' }, { date: '2027-03-04' }).args,
    ['src/index.js', '-c', '2027-02-01', '--max', '2027-01-31', '-m', '2026-12-01']);
  assert.deepEqual(startArgs({ to: '2027-01-31', dryRun: true }, { date: '2027-03-04' }).args,
    ['src/index.js', '-c', '2027-02-01', '--max', '2027-01-31', '--dry-run']);
});

test('Stop: waits for a booking in progress, then signs out and stops', async (t) => {
  const lines = captureLog(t);
  const exits = [];
  t.mock.method(process, 'exit', (code) => { exits.push(code); });
  const order = [];
  const bot = {
    booking: true,
    client: { logout: async () => { order.push(bot.booking ? 'logout during booking' : 'logout'); return { confirmed: true, detail: 'account page now redirects to sign-in' }; } },
  };
  setImmediate(() => { order.push('booking done'); bot.booking = false; });
  await shutdown(bot, { Cookie: 'x' });
  assert.deepEqual(order, ['booking done', 'logout']);
  assert.deepEqual(exits, [0]);
  assert.deepEqual(events(lines).map(e => e.text), [
    'Stop requested — signing out of the visa site',
    'Signed out of the visa site · verified',
    'Bot stopped',
  ]);
});

test('Current appointment: the newer of the manual entry and the bot\'s latest booking', (t) => {
  const file = join(tmpdir(), `appt-${process.pid}.json`);
  t.after(() => rmSync(file, { force: true }));
  writeFileSync(file, JSON.stringify({ date: '2027-03-04', time: '07:30', city: 'Sao Paulo' }));
  const typed = new Date('2026-11-01T12:00:00Z');
  utimesSync(file, typed, typed);
  const booked = at => [`[${at}] booked time at 2026-12-10 09:30 Sao Paulo(56) + ASC 2026-12-05 08:00 Sao Paulo ASC Unidade Vila Mariana(60)`];
  assert.deepEqual(currentAppointment({ file, lines: booked('2026-11-02T10:00:00.000Z') }), { date: '2026-12-10', time: '09:30', city: 'Sao Paulo', source: 'bot' });
  assert.deepEqual(currentAppointment({ file, lines: booked('2026-10-30T10:00:00.000Z') }), { date: '2027-03-04', time: '07:30', city: 'Sao Paulo', source: 'manual' });
  assert.equal(currentAppointment({ file: join(tmpdir(), 'missing.json'), lines: [] }), null);
});
