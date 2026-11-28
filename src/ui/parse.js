// How the dashboard reads bot.log. Shared by the server and the tests, so the
// tests prove that the bot's real log lines are understood here.
import { facilityName } from '../lib/facilities.js';

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TS_RE = /^\[([^\]]+)\] (.*)$/;
export const ts = line => { const m = line.match(TS_RE); return m ? { at: m[1], msg: m[2] } : null; };

export function parseCities(msg) {
  const cities = [];
  for (const [, name, id, v] of msg.matchAll(/([A-Za-z ]+)\((\d+)\)=(\S+)/g)) {
    if (!/^(—|\d{4}-\d{2}-\d{2})/.test(v)) continue; // e.g. old "COOL~15m" entries: city wasn't checked
    const [date, count] = v.startsWith('—') ? [null, 0] : v.split('×');
    cities.push({ name: name.trim(), id, date, count: Number(count) || 0 });
  }
  return cities;
}

// Turns raw log lines into human-readable events
export function toEvent(at, msg) {
  let m;
  // Session events (icon: signin / signout / stop) get their own look in the table
  if (msg.startsWith('Logging in')) return { at, kind: 'session', icon: 'signin', text: 'Signed in to the visa site' };
  if (msg === 'stop requested — signing out') return { at, kind: 'session', icon: 'stop', text: 'Stop requested — signing out of the visa site' };
  if (msg.startsWith('sign-out confirmed')) return { at, kind: 'session', icon: 'signout', text: 'Signed out of the visa site · verified' };
  if ((m = msg.match(/^sign-out (?:NOT confirmed|failed): (.*)$/))) return { at, kind: 'bad', icon: 'signout', text: `Sign-out NOT confirmed — ${m[1]}. Sign out manually on the site to be sure.` };
  if (msg === 'bot stopped') return { at, kind: 'session', icon: 'stop', text: 'Bot stopped' };
  if ((m = msg.match(/^booking FAILED for (\S+) (\S+) (.+?)\(\d+\): (.*)$/))) return { at, kind: 'bad', text: `Booking ${m[1]} ${m[2]} in ${m[3]} failed (${m[4]}) — your appointment wasn't changed` };
  if ((m = msg.match(/^booking NOT confirmed for (\S+) (\S+) (.+?)\(\d+\): the account page shows (.*?) — /))) return { at, kind: 'bad', text: `Booking ${m[1]} ${m[2]} in ${m[3]} NOT confirmed — your account page shows ${m[4]}. Check usvisa-info.com` };
  if ((m = msg.match(/^booked time at (\S+) (\S+) (.+)$/))) return { at, kind: 'good', icon: 'booked', text: `Booked ${m[1]} at ${m[2]} — ${m[3].replace(/\(\d+\)/g, '')}` };
  if ((m = msg.match(/^MATCH: (\S+) at (.+)$/))) return { at, kind: 'good', icon: 'found', text: `Found ${m[1]} in ${m[2].replace(/\(\d+\)/, '').replace(/ — booking now$/, '')}` };
  if ((m = msg.match(/^\[DRY RUN\] Would book appointment at (\S+) (\S+)/))) return { at, kind: 'warn', text: `Dry run: would have booked ${m[1]} ${m[2]}` };
  if ((m = msg.match(/^EARLIER THAN APPOINTMENT: (.+?)\(\d+\) (\S+) — (\d+)d before/))) return { at, kind: 'early', text: `${m[1]} had ${m[2]} — ${m[3]} days earlier than your appointment (outside your window)` };
  // older bot versions flagged any single city that dropped to 0; that's usually just booked out
  if ((m = msg.match(/^SOFT BAN pattern: (.+?) had dates, now returning 0$/))) return { at, kind: 'info', text: `${m[1]} returned 0 dates` };
  if (/^SOFT BAN pattern/.test(msg)) return { at, kind: 'bad', text: 'Every city returned 0 dates — possible soft ban' };
  if ((m = msg.match(/^no dates left: (.+?) \(/))) return { at, kind: 'info', text: `${m[1]}: no dates offered right now (daily window, taken or rate limited)` };
  // info, not good: it happens every afternoon when the daily window ends, so it shouldn't chime
  if ((m = msg.match(/^city has dates again: (.+)$/))) return { at, kind: 'info', text: `${m[1]} returning dates again` };
  if (msg.startsWith('connection lost while the computer was asleep')) return { at, kind: 'info', text: 'Computer was asleep — reconnecting' };
  if ((m = msg.match(/^Blocked\/hangup: .*Backing off (\d+)m/))) return { at, kind: 'bad', text: `Site dropped the connection — pausing ${m[1] / 60}h` };
  if ((m = msg.match(/^Session\/authentication error: (.*?)\.? Re-login in (\d+)m/))) {
    const why = /session expired/i.test(m[1]) ? 'Session expired' : 'Sign-in problem';
    return { at, kind: 'warn', text: `${why} — signing in again in ${m[2]} min` };
  }
  if ((m = msg.match(/^settings updated: (.*)$/))) return { at, kind: 'info', text: `Settings applied — ${m[1].replace(/\b(\d+)\b/g, id => facilityName(process.env.COUNTRY_CODE, id).startsWith('#') ? id : facilityName(process.env.COUNTRY_CODE, id))}` };
  if (/failures in a row/.test(msg)) return { at, kind: 'bad', text: 'Stopped after repeated failures — check the site manually' };
  if ((m = msg.match(/^daily budget used \((\d+)\/(\d+)\)/))) return { at, kind: 'warn', text: `Daily limit reached (${m[1]}/${m[2]}) — waiting for checks to free up` };
  return null;
}

// A request, a pause between cities, the rest between checks, or the order of cities
export function activity(p) {
  let m;
  if ((m = p.msg.match(/^request: (\S+) (.+?) → (?:(\d+) in (\d+)ms(?: · (.*))?|(?:(\d+) )?failed after (\d+)ms \((.*)\))$/)))
    return { at: p.at, kind: 'req', method: m[1], what: m[2], status: Number(m[3] ?? m[6]) || null, ms: Number(m[4] ?? m[7]), got: m[5] || null, error: m[8] || null };
  if ((m = p.msg.match(/^pause ([\d.]+)s before (.+)$/))) return { at: p.at, kind: 'pause', secs: Number(m[1]), what: m[2] };
  if ((m = p.msg.match(/^sleeping ([\d.]+)s/))) return { at: p.at, kind: 'rest', secs: Number(m[1]) };
  if ((m = p.msg.match(/^(next )?check order: (.+)$/))) return { at: p.at, kind: m[1] ? 'next-order' : 'order', cities: m[2].split(', ').map(c => c.replace(/\(\d+\)$/, '')) };
  return null;
}

// Index of the line that started the current run. A re-login after a pause logs a
// fresh "Initializing" too; treat it as the same run.
export function runStartIndex(lines) {
  let startIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('Initializing with current date')) continue;
    startIdx = i;
    if (!/Re-login in|Backing off/.test(lines[i - 1] || '')) break;
  }
  return startIdx;
}

// What the bot is doing right now, judged from its latest line
export function phaseOf(lastLine) {
  if (!lastLine) return { phase: 'checking', until: null };
  const t = Date.parse(lastLine.at);
  let m;
  if ((m = lastLine.msg.match(/^sleeping ([\d.]+)s/))) return { phase: 'waiting', until: new Date(t + m[1] * 1000).toISOString() };
  if ((m = lastLine.msg.match(/Backing off (\d+)m/))) return { phase: 'paused', until: new Date(t + m[1] * 60000).toISOString() };
  if ((m = lastLine.msg.match(/Re-login in (\d+)m/))) return { phase: 'relogin', until: new Date(t + m[1] * 60000).toISOString() };
  if ((m = lastLine.msg.match(/sleeping ([\d.]+)h until slots/))) return { phase: 'budget', until: new Date(t + m[1] * 3600000).toISOString() };
  if (lastLine.msg.startsWith('Logging in') || lastLine.msg.startsWith('Initializing')) return { phase: 'signing-in', until: null };
  return { phase: 'checking', until: null };
}

const nextDay = date => new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);

// The Start form: a booking window ending before the appointment you hold, so the bot
// can never move you to a later date. Returns the bot's command-line arguments.
export function startArgs({ from, to, dryRun }, appointment) {
  if (!DATE_RE.test(to || '')) return { error: '"To" must be a date (YYYY-MM-DD)' };
  if (from && !DATE_RE.test(from)) return { error: '"From" must be a date (YYYY-MM-DD)' };
  if (from && from > to) return { error: '"From" must be on or before "To"' };
  if (!appointment?.date) return { error: 'Set your current appointment first: the bot must know it to never book a later date' };
  if (to >= appointment.date) return { error: `"To" (${to}) must be before your current appointment (${appointment.date}), or the bot could move you to a later date` };
  // -c is exclusive (only dates before it count); --max is our ceiling, which steps down after each booking
  const args = ['src/index.js', '-c', nextDay(to), '--max', to];
  if (from) args.push('-m', from);
  if (dryRun) args.push('--dry-run');
  return { args };
}
