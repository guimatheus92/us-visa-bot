import dotenv from 'dotenv';
import { WEEKDAYS } from './weekdays.js';

dotenv.config();

export { WEEKDAYS };
export const DEFAULT_DAILY_CAP = 1500;
const MIN_REFRESH_DELAY = 30;

// "60" or "60-120" (a random wait in that range, as the dashboard writes it) -> { min, max }.
// Anything else stops the bot: a NaN delay would make it poll in a tight loop.
export function parseRefreshDelay(value) {
  const v = String(value ?? '').trim() || '60';
  const m = v.match(/^(\d+)(?:-(\d+))?$/);
  const min = m && Number(m[1]);
  const max = m && Number(m[2] ?? m[1]);

  if (!m || min < MIN_REFRESH_DELAY || max < min) {
    console.error(`REFRESH_DELAY must be seconds (at least ${MIN_REFRESH_DELAY}) or a range like 60-120; got "${value}"`);
    process.exit(1);
  }

  return { min, max };
}

// One consulate per run: its ASC slot and the one-booking-per-check rule depend on it
function parseFacilityId(value) {
  if (value && !/^\d+$/.test(value.trim())) {
    console.error(`FACILITY_ID must be a single consulate id (e.g. 56); got "${value}"`);
    process.exit(1);
  }
  return value && value.trim();
}

// "mon,wed" -> [1, 3]; unset or "all" -> null (any day)
export function parseWeekdays(value, name) {
  if (!value || value.trim().toLowerCase() === 'all') return null;

  const days = value.split(',').map(d => d.trim().toLowerCase());
  const invalid = days.filter(d => !WEEKDAYS.includes(d));

  if (invalid.length > 0) {
    console.error(`${name} must be "all" or a comma-separated list of ${WEEKDAYS.join(', ')}; got "${value}"`);
    process.exit(1);
  }

  return days.map(d => WEEKDAYS.indexOf(d));
}

// A typo must not silently disable a safety limit, so anything unexpected stops the bot
export function parseBoolean(value, name) {
  const v = (value || '').trim().toLowerCase();
  if (['', 'false', '0', 'no'].includes(v)) return false;
  if (['true', '1', 'yes'].includes(v)) return true;

  console.error(`${name} must be true or false; got "${value}"`);
  process.exit(1);
}

// Unset -> null (no limit)
export function parsePositiveInt(value, name) {
  const v = (value || '').trim();
  if (!v) return null;
  if (/^[1-9]\d*$/.test(v)) return Number(v);

  console.error(`${name} must be a positive whole number; got "${value}"`);
  process.exit(1);
}

export function getConfig() {
  const config = {
    email: process.env.EMAIL,
    password: process.env.PASSWORD,
    scheduleId: process.env.SCHEDULE_ID,
    facilityId: parseFacilityId(process.env.FACILITY_ID),
    ascFacilityId: process.env.ASC_FACILITY_ID,
    countryCode: process.env.COUNTRY_CODE,
    maxDate: process.env.MAX_DATE,
    consulateWeekdays: parseWeekdays(process.env.CONSULATE_WEEKDAYS, 'CONSULATE_WEEKDAYS'),
    ascWeekdays: parseWeekdays(process.env.ASC_WEEKDAYS, 'ASC_WEEKDAYS'),
    stopAfterBooking: parseBoolean(process.env.STOP_AFTER_BOOKING, 'STOP_AFTER_BOOKING'),
    maxBookings: parsePositiveInt(process.env.MAX_BOOKINGS, 'MAX_BOOKINGS'),
    dailyRequestCap: parsePositiveInt(process.env.DAILY_REQUEST_CAP, 'DAILY_REQUEST_CAP') || DEFAULT_DAILY_CAP,
    refreshDelay: parseRefreshDelay(process.env.REFRESH_DELAY)
  };

  validateConfig(config);
  return config;
}

function validateConfig(config) {
  const required = ['email', 'password', 'scheduleId', 'facilityId', 'countryCode'];
  const missing = required.filter(key => !config[key]);

  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.map(k => k.replace(/[A-Z]/g, c => '_' + c).toUpperCase()).join(', ')}`);
    process.exit(1);
  }
}

export function getBaseUri(countryCode) {
  return `https://ais.usvisa-info.com/en-${countryCode}/niv`;
}
