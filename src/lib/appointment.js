import fs from 'fs';
import path from 'path';
import { ROOT, readAllLines } from './logfiles.js';

export const APPT_FILE = path.join(ROOT, '.appointment.json'); // manual entry from the dashboard
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// "[<ISO>] booked time at <date> <time> <city>(<id>) ..." -> the appointment the bot booked
export const BOOKED_RE = /^\[([^\]]+)\] .*?booked time at (\d{4}-\d{2}-\d{2}) (\S+) ([^(]+)/;

// The appointment you hold now: the newer of the manual entry and the bot's latest booking,
// so a booking made after you typed your appointment in replaces it
export function currentAppointment({ file = APPT_FILE, lines } = {}) {
  let manual = null;
  try {
    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (DATE_RE.test(a.date)) manual = { date: a.date, time: a.time || null, city: a.city || null, source: 'manual', at: fs.statSync(file).mtimeMs };
  } catch {}

  let booked = null;
  const all = lines || readAllLines({ days: 3650 });
  for (let i = all.length - 1; i >= 0 && !booked; i--) {
    const m = all[i].match(BOOKED_RE);
    if (m) booked = { date: m[2], time: m[3], city: m[4].trim(), source: 'bot', at: Date.parse(m[1]) };
  }

  const pick = !manual ? booked : !booked ? manual : (booked.at > manual.at ? booked : manual);
  if (!pick) return null;
  const { at, ...appointment } = pick;
  return appointment;
}
