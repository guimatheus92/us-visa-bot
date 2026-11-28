import { VisaHttpClient } from './client.js';
import { WEEKDAYS, DEFAULT_DAILY_CAP } from './config.js';
import { facilityName, ascFacilityName } from './facilities.js';
import { RequestBudget } from './budget.js';
import { log, exitBot } from './utils.js';

// Based on https://github.com/jeangnc/us-visa-bot/issues/51: a hard ceiling so limited
// reschedule attempts are never spent on dates that are only slightly earlier
const toTs = (d) => Date.parse(d + 'T00:00:00Z');
const weekday = (d) => new Date(toTs(d)).getUTCDay();
// null means any day
const isAllowedDay = (d, weekdays) => !weekdays || weekdays.includes(weekday(d));
// Interview dates tried per check when the earlier ones have no slot (each costs a few requests)
const MAX_CANDIDATES = 3;

// The group page shows dates like "4 March, 2027"
const siteDate = (d) => {
  const t = new Date(toTs(d));
  return `${t.getUTCDate()} ${t.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })}, ${t.getUTCFullYear()}`;
};

// Last day of the month before `date`: after booking in November, only October is worth another attempt
export function nextMaxDate(date) {
  const d = new Date(toTs(date));
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).toISOString().slice(0, 10);
}

// The dashboard reads "Name(id)=..." with [A-Za-z ]+, so a name must be plain letters and spaces
const plainName = (name, fallback) => name.replace(/[^A-Za-z ]/g, '').trim() || fallback;

export class Bot {
  // Whether the last date list had dates, kept across the bot's own restarts so the
  // dashboard learns when dates stop and come back (e.g. the daily window)
  static lastHadDates = null;

  constructor(config, options = {}) {
    this.config = config;
    this.dryRun = options.dryRun || false;
    this.client = new VisaHttpClient(this.config.countryCode, this.config.email, this.config.password);
    this.budget = options.budget || new RequestBudget(config.dailyRequestCap || DEFAULT_DAILY_CAP);
    // Consecutive empty date lists: the daily window without dates, or rate limiting
    this.emptyStreak = 0;
    // True from the moment a booking is submitted until it is verified: a stop waits for it
    this.booking = false;
  }

  // "Sao Paulo(56)", as the dashboard expects in its tables and events
  get place() {
    const id = this.config.facilityId;
    return `${plainName(facilityName(this.config.countryCode, id), 'Consulate')}(${id})`;
  }

  ascPlace(id) {
    return `${plainName(ascFacilityName(this.config.countryCode, id), 'ASC')}(${id})`;
  }

  async initialize() {
    log('Initializing visa bot...');
    await this.budget.take(2); // sign-in page + sign-in
    return await this.client.login();
  }

  // Interview dates that satisfy every constraint, earliest first
  async checkAvailableDates(sessionHeaders, currentBookedDate, minDate, maxDate) {
    await this.budget.take(1);
    const dates = await this.client.checkAvailableDate(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId
    );
    const name = this.place.replace(/\(\d+\)$/, '');
    const budget = `[budget ${this.budget.used()}/${this.budget.cap}]`;

    if (!dates || dates.length === 0) {
      this.emptyStreak += 1;
      if (Bot.lastHadDates) log(`no dates left: ${name} (daily window or rate limit)`);
      Bot.lastHadDates = false;
      log(`no dates available (${this.emptyStreak} in a row)`);
      log(`earliest per city: ${this.place}=—×0  ${budget}`);
      return [];
    }

    if (Bot.lastHadDates === false) log(`city has dates again: ${name}`);
    Bot.lastHadDates = true;
    this.emptyStreak = 0;
    const currentTs = toTs(currentBookedDate);
    const maxTs = maxDate ? toTs(maxDate) : null;
    const minTs = minDate ? toTs(minDate) : null;
    const counts = { later: 0, afterMax: 0, beforeMin: 0, weekday: 0 };

    // Dates later than the current one are only counted; an earlier date that a rule
    // turned down gets its own line, which the dashboard shows as an event
    const turnedDown = (date, key, why) => {
      counts[key]++;
      const days = Math.round((currentTs - toTs(date)) / 86400000);
      log(`EARLIER THAN APPOINTMENT: ${this.place} ${date} — ${days}d before your ${currentBookedDate}, outside your window (${why})`);
      return false;
    };

    const goodDates = dates.filter(date => {
      const dateTs = toTs(date);

      if (dateTs >= currentTs) {
        counts.later++;
        return false;
      }

      if (maxTs && dateTs > maxTs) return turnedDown(date, 'afterMax', `after max date ${maxDate}`);
      if (minTs && dateTs < minTs) return turnedDown(date, 'beforeMin', `before minimum date ${minDate}`);

      if (!isAllowedDay(date, this.config.consulateWeekdays)) {
        return turnedDown(date, 'weekday', `${WEEKDAYS[weekday(date)]} is not an allowed interview weekday`);
      }

      return true;
    });

    goodDates.sort();
    log(`earliest per city: ${this.place}=${[...dates].sort()[0]}×${dates.length}  ${budget}`);

    if (goodDates.length === 0) {
      log(`no good dates — ${dates.length} polled, ${counts.later} later than current, ${counts.afterMax} after max date, ${counts.beforeMin} before min, ${counts.weekday} weekday`);
      return [];
    }

    log(`found ${goodDates.length} good dates: ${goodDates.join(', ')}`);
    return goodDates;
  }

  // Books the earliest date that has a slot. Moves on to the next date only when nothing was
  // submitted for one (no interview time or no ASC slot), so a check never submits twice.
  // Returns the booked date, or null.
  async bookEarliest(sessionHeaders, dates, maxDate) {
    const candidates = dates.slice(0, MAX_CANDIDATES);

    for (const [i, date] of candidates.entries()) {
      const result = await this.bookAppointment(sessionHeaders, date, maxDate);

      if (result !== null) {
        return result ? date : null;
      }

      if (i < candidates.length - 1) {
        log(`${date} cannot be booked right now, trying ${candidates[i + 1]}`);
      }
    }

    return null;
  }

  // true: booked. null: this date cannot be booked now, another date may work.
  // false: stop for this check. Exits when a submitted booking isn't confirmed.
  async bookAppointment(sessionHeaders, date, maxDate) {
    const { scheduleId, facilityId, ascFacilityId } = this.config;

    // Safety re-check before booking
    if (maxDate && toTs(date) > toTs(maxDate)) {
      log(`Refusing to book ${date} because it is after max date (${maxDate})`);
      return null;
    }

    if (!isAllowedDay(date, this.config.consulateWeekdays)) {
      log(`Refusing to book ${date} because ${WEEKDAYS[weekday(date)]} is not an allowed interview weekday`);
      return null;
    }

    this.budget.record(1);
    const time = await this.client.checkAvailableTime(sessionHeaders, scheduleId, facilityId, date);

    if (!time) {
      log(`no available time slots for date ${date}`);
      return null;
    }

    const asc = ascFacilityId ? await this.findAscSlot(sessionHeaders, date, time) : null;

    if (ascFacilityId && !asc) {
      return null;
    }

    // "<date> <time> Sao Paulo(56) + ASC <date> <time> Sao Paulo ASC Unidade Vila Mariana(60)"
    const slot = `${date} ${time} ${this.place}${asc ? ` + ASC ${asc.date} ${asc.time} ${this.ascPlace(asc.facilityId)}` : ''}`;
    log(`MATCH: ${date} at ${this.place} — booking now`);
    log(`booking ${slot}`);

    this.booking = true;
    try {
      this.budget.record(1);
      const attemptsBefore = this.dryRun ? null : await this.client.remainingAttempts(sessionHeaders, scheduleId);
      this.budget.record(this.dryRun ? 2 : 4);
      const submitted = await this.client.book(sessionHeaders, scheduleId, facilityId, date, time, asc, this.dryRun);

      if (!submitted) {
        return false;
      }

      if (this.dryRun) {
        log(`[DRY RUN] Would book appointment at ${slot}`);
        return true;
      }

      // Confirm against what the site actually shows; stop whenever the outcome is unclear
      let appointment, attemptsAfter;
      try {
        this.budget.record(3);
        appointment = await this.client.currentAppointment(sessionHeaders, scheduleId);
        attemptsAfter = await this.client.remainingAttempts(sessionHeaders, scheduleId);
      } catch (err) {
        log(`booking NOT confirmed for ${date} ${time} ${this.place}: the account page shows nothing readable (${err.message}) — check the site manually before restarting.`);
        exitBot(1);
      }

      if (new RegExp(`\\b${siteDate(date)}`).test(appointment)) {
        log(`booked time at ${slot}`);
        log(`attempts left: ${attemptsAfter ?? 'n/a'}`);
        return true;
      }

      // Only keep looking when nothing changed and the attempt counter proves no attempt was spent
      if (!appointment || attemptsBefore === null || attemptsAfter !== attemptsBefore) {
        log(`booking NOT confirmed for ${date} ${time} ${this.place}: the account page shows "${appointment}" — attempts left ${attemptsBefore} -> ${attemptsAfter}. Check the site manually before restarting.`);
        exitBot(1);
      }

      log(`booking FAILED for ${date} ${time} ${this.place}: not applied, slot probably taken (site still shows "${appointment}", attempts left ${attemptsAfter}). Keep looking.`);
      return false;
    } finally {
      this.booking = false;
    }
  }

  // The ASC slot must be booked together, otherwise the site drops the existing ASC appointment
  async findAscSlot(sessionHeaders, date, time) {
    const { scheduleId, facilityId, ascFacilityId, ascWeekdays } = this.config;
    const query = `&consulate_id=${facilityId}&consulate_date=${date}&consulate_time=${time}`;
    this.budget.record(1);
    const ascDates = await this.client.checkAvailableDate(sessionHeaders, scheduleId, ascFacilityId, query);

    if (!ascDates || ascDates.length === 0) {
      log(`no ASC dates available for consulate slot ${date} ${time}`);
      return null;
    }

    const ascDate = ascDates.find(d => isAllowedDay(d, ascWeekdays));

    if (!ascDate) {
      log(`no ASC dates on allowed weekdays (${ascWeekdays.map(d => WEEKDAYS[d]).join(', ')}) for consulate slot ${date} ${time}`);
      return null;
    }

    this.budget.record(1);
    const ascTime = await this.client.checkAvailableTime(sessionHeaders, scheduleId, ascFacilityId, ascDate, query);

    if (!ascTime) {
      log(`no ASC time slots for ${ascDate}`);
      return null;
    }

    return { facilityId: ascFacilityId, date: ascDate, time: ascTime };
  }
}
