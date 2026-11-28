import fs from 'fs';
import dotenv from 'dotenv';
import { log, sleep } from './utils.js';

const WINDOW_MS = 24 * 60 * 60 * 1000;
const STATE_FILE = new URL('../../.request-budget.json', import.meta.url);
const ENV_FILE = new URL('../../.env', import.meta.url);

// The cap currently in .env, or null. Never exits: a bad value just keeps the old cap.
function capFromEnv() {
  try {
    const v = String(dotenv.parse(fs.readFileSync(ENV_FILE)).DAILY_REQUEST_CAP || '').trim();
    return /^[1-9]\d*$/.test(v) ? Number(v) : null;
  } catch {
    return null;
  }
}

// Rolling 24h request counter, persisted so restarts don't reset it
export class RequestBudget {
  constructor(cap) {
    this.cap = cap;
    this.stamps = this._load();
  }

  used() {
    this._prune();
    return this.stamps.length;
  }

  // Blocks until a request slot is free, then records it
  async take(n = 1) {
    this._prune();
    while (this.stamps.length + n > this.cap) {
      const waitMs = this.stamps[0] + WINDOW_MS - Date.now() + 1000;
      log(`daily budget used (${this.stamps.length}/${this.cap}) — sleeping ${(waitMs / 3600000).toFixed(1)}h until slots free up`);
      // short naps so a cap raised in .env takes effect without a restart
      const until = Date.now() + waitMs;
      while (Date.now() < until && this.stamps.length + n > this.cap) {
        await sleep(Math.min(60000, until - Date.now()) / 1000);
        const next = capFromEnv();
        if (next && next !== this.cap) {
          log(`daily cap ${this.cap} → ${next}`);
          this.cap = next;
        }
        this._prune();
      }
    }
    this.record(n);
  }

  // Counts requests without ever waiting (used for booking)
  record(n = 1) {
    const now = Date.now();
    for (let i = 0; i < n; i++) this.stamps.push(now);
    this._save();
  }

  _prune() {
    const cutoff = Date.now() - WINDOW_MS;
    while (this.stamps.length && this.stamps[0] < cutoff) this.stamps.shift();
  }

  _load() {
    try {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).filter(Number.isFinite);
    } catch {
      return [];
    }
  }

  _save() {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(this.stamps));
    } catch (err) {
      log(`budget save failed: ${err.message}`);
    }
  }
}
