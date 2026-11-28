import fs from 'fs';
import { fileURLToPath } from 'url';

export function sleep(seconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, seconds * 1000);
  });
}

export function log(message) {
  console.log(`[${new Date().toISOString()}]`, message);
}

export function isSocketHangupError(err) {
  return err.code === 'ECONNRESET' ||
         err.code === 'ENOTFOUND' ||
         err.code === 'ETIMEDOUT' ||
         err.message.includes('socket hang up') ||
         err.message.includes('network') ||
         err.message.includes('connection');
}

// A graceful-stop request. Windows has no catchable kill signal, so the
// dashboard and the stop script ask the bot to stop by creating this file.
export const STOP_FILE = fileURLToPath(new URL('../../.stop-request', import.meta.url));

// How long a stop waits for the bot (a booking in progress, then the sign-out) before forcing it
export const STOP_WAIT_MS = 120000;

// The dashboard writes the bot's pid here when it starts it
export const PID_FILE = fileURLToPath(new URL('../../bot.pid', import.meta.url));

// Every way the bot ends: the dashboard shows "Bot stopped" and stops treating it as running
export function exitBot(code) {
  log('bot stopped');
  try {
    if (Number(fs.readFileSync(PID_FILE, 'utf8').trim()) === process.pid) fs.rmSync(PID_FILE, { force: true });
  } catch {}
  process.exit(code);
}

export function onStopRequest(handler) {
  fs.rmSync(STOP_FILE, { force: true }); // left over from an earlier run
  setInterval(() => {
    if (!fs.existsSync(STOP_FILE)) return;
    fs.rmSync(STOP_FILE, { force: true });
    handler();
  }, 1000).unref();
}
