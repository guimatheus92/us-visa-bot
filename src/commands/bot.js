import { Bot, nextMaxDate } from '../lib/bot.js';
import { getConfig, WEEKDAYS } from '../lib/config.js';
import { log, sleep, isSocketHangupError, exitBot, onStopRequest } from '../lib/utils.js';

const COOLDOWN = 3600; // 1 hour in seconds
const EMPTY_LIST_LIMIT = 3; // consecutive empty date lists before pausing like a connection reset
const MAX_FAILURES = 3; // consecutive errors before pausing like a connection reset
const SIGN_OUT_TIMEOUT_MS = 20000;

// What a stop request needs: the bot (to wait for a booking in progress) and its open session
let activeBot = null;
let activeSession = null;
let stopping = false;
let stopHandlersSet = false;

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
  timer.unref?.();
  promise.then(resolve, reject).finally(() => clearTimeout(timer));
});

// Stop button, `npm run ui:stop` or Ctrl+C: finish a booking in progress, sign out, exit
export async function shutdown(bot = activeBot, session = activeSession) {
  if (bot?.booking) {
    log('stop requested during a booking — finishing the booking first');
    while (bot.booking) await sleep(0.5);
  }

  if (bot && session) {
    log('stop requested — signing out');
    try {
      const { confirmed, detail } = await withTimeout(bot.client.logout(session), SIGN_OUT_TIMEOUT_MS);
      log(confirmed ? `sign-out confirmed: ${detail}` : `sign-out NOT confirmed: ${detail}`);
    } catch (err) {
      log(`sign-out failed: ${err.message}`);
    }
  }

  exitBot(0);
}

function requestStop() {
  if (stopping) return;
  stopping = true;
  shutdown();
}

export async function botCommand(options) {
  if (!stopHandlersSet) {
    stopHandlersSet = true;
    onStopRequest(requestStop);
    process.on('SIGINT', requestStop);
    process.on('SIGTERM', requestStop);
  }

  const config = getConfig();
  const bot = new Bot(config, { dryRun: options.dryRun });
  activeBot = bot;
  activeSession = null;
  let currentBookedDate = options.current;
  const targetDate = options.target;
  const minDate = options.min;
  // options.max also carries a lowered ceiling across the retry restarts below
  let maxDate = options.max || config.maxDate;

  // A malformed date parses to NaN and would silently disable the ceiling
  if (maxDate && !/^\d{4}-\d{2}-\d{2}$/.test(maxDate)) {
    console.error(`Max date must be YYYY-MM-DD, got "${maxDate}"`);
    process.exit(1);
  }

  log(`Initializing with current date ${currentBookedDate}`);

  if (maxDate) {
    log(`Max date: ${maxDate}`);
  }

  if (config.consulateWeekdays || config.ascWeekdays) {
    const days = (weekdays) => (weekdays ? weekdays.map(d => WEEKDAYS[d]).join(', ') : 'all');
    log(`Weekdays: interview ${days(config.consulateWeekdays)}; ASC ${days(config.ascWeekdays)}`);
  }

  // STOP_AFTER_BOOKING is MAX_BOOKINGS=1; whichever limit comes first wins
  const bookingLimit = config.stopAfterBooking ? 1 : config.maxBookings;

  if (bookingLimit) {
    log(`Stops after ${bookingLimit} confirmed booking(s) (${options.bookings || 0} so far)`);
  }

  if (options.dryRun) {
    log(`[DRY RUN MODE] Bot will only log what would be booked without actually booking`);
  }

  if (targetDate) {
    log(`Target date: ${targetDate}`);
  }

  if (minDate) {
    log(`Minimum date: ${minDate}`);
  }

  try {
    const sessionHeaders = await bot.initialize();
    activeSession = sessionHeaders;

    while (true) {
      if (maxDate && maxDate < new Date().toISOString().slice(0, 10)) {
        log(`Max date ${maxDate} has passed, nothing left to look for. Stopping.`);
        exitBot(0);
      }

      const availableDates = await bot.checkAvailableDates(
        sessionHeaders,
        currentBookedDate,
        minDate,
        maxDate
      );

      // The site answered: earlier errors no longer count toward a pause
      if (options.failures) {
        options = { ...options, failures: 0 };
      }

      // Nothing to see while the list stays empty (daily window or rate limit); pause, then log in again
      if (bot.emptyStreak >= EMPTY_LIST_LIMIT) {
        log(`${bot.emptyStreak} empty date lists in a row (daily window or rate limit). Backing off ${COOLDOWN / 60}m...`);
        await sleep(COOLDOWN);
        return botCommand(options);
      }

      if (availableDates.length > 0) {
        const bookedDate = await bot.bookEarliest(sessionHeaders, availableDates, maxDate);

        if (bookedDate) {
          // Update current date; with a max date, only a whole month earlier is worth another attempt
          currentBookedDate = bookedDate;

          if (maxDate) {
            maxDate = nextMaxDate(bookedDate);
            log(`Rescheduled to ${bookedDate}. From now on only dates up to ${maxDate} count.`);
          }

          // options also carries the count across the retry restarts, so a pause cannot reset the limit
          const bookings = (options.bookings || 0) + 1;

          options = {
            ...options,
            current: currentBookedDate,
            max: maxDate,
            bookings
          };

          if (bookingLimit && bookings >= bookingLimit) {
            log(`Booking limit reached (${bookings} of ${bookingLimit}, STOP_AFTER_BOOKING / MAX_BOOKINGS). Stopping.`);
            exitBot(0);
          }

          if (targetDate && bookedDate <= targetDate) {
            log(`Target date reached! Successfully booked appointment on ${bookedDate}`);
            exitBot(0);
          }
        }
      }

      // A random wait within REFRESH_DELAY ("60" or "60-120")
      const { min, max } = config.refreshDelay;
      const delay = min + Math.random() * (max - min);
      log(`sleeping ${delay.toFixed(1)}s`);
      await sleep(delay);
    }
  } catch (err) {
    // Never retry right away: an error page once made the bot log in ~100 times in 15 seconds
    const failures = (options.failures || 0) + 1;
    options = { ...options, failures };

    if (isSocketHangupError(err)) {
      log(`Blocked/hangup: ${err.message}. Backing off ${COOLDOWN / 60}m (failure ${failures} in a row)...`);
      await sleep(COOLDOWN);
    } else if (failures >= MAX_FAILURES) {
      log(`Session/authentication error: ${err.message}. Backing off ${COOLDOWN / 60}m (failure ${failures} in a row)...`);
      await sleep(COOLDOWN);
    } else {
      // Whole minutes, so the dashboard's countdown matches the real wait
      const minutes = Math.max(1, Math.ceil(config.refreshDelay.min / 60));
      log(`Session/authentication error: ${err.message}. Re-login in ${minutes}m (failure ${failures})...`);
      await sleep(minutes * 60);
    }
    return botCommand(options);
  }
}
