import fetch from "node-fetch";
import cheerio from 'cheerio';
import { writeFile } from 'node:fs/promises';
import { log } from './utils.js';
import { getBaseUri } from './config.js';
import { facilityName, ascFacilityName } from './facilities.js';
import { recordRequest } from './requestlog.js';

// Common headers
const COMMON_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-store'
};

const datesFound = body => (Array.isArray(body) && body.length
  ? `${body.length} dates, earliest ${body.map(item => item.date).sort()[0]}` : '0 dates');
const timesFound = body => {
  const times = [...(body?.business_times || []), ...(body?.available_times || [])];
  return times.length ? `${times.length} times, first ${times[0]}` : '0 times';
};

export class VisaHttpClient {
  constructor(countryCode, email, password) {
    this.baseUri = getBaseUri(countryCode);
    this.countryCode = countryCode;
    this.email = email;
    this.password = password;
  }

  // Public API methods
  async login() {
    log('Logging in');

    const anonymousHeaders = await this._anonymousRequest(`${this.baseUri}/users/sign_in`, {}, 'GET sign-in page')
      .then(response => this._extractHeaders(response));

    const loginData = {
      'utf8': '✓',
      'user[email]': this.email,
      'user[password]': this.password,
      'policy_confirmed': '1',
      'commit': 'Sign In'
    };

    return this._submitForm(`${this.baseUri}/users/sign_in`, anonymousHeaders, loginData)
      .then(res => ({
        ...anonymousHeaders,
        'Cookie': this._extractRelevantCookies(res)
      }));
  }

  // `query` scopes ASC lookups to a consulate slot: &consulate_id=..&consulate_date=..&consulate_time=..
  async checkAvailableDate(headers, scheduleId, facilityId, query = '') {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/days/${facilityId}.json?appointments[expedite]=false${query}`;

    return this._jsonRequest(url, headers, `GET ${query ? 'ASC dates' : 'dates'} ${this._place(facilityId, query)}`, datesFound)
      .then(data => data.map(item => item.date));
  }

  async checkAvailableTime(headers, scheduleId, facilityId, date, query = '') {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/times/${facilityId}.json?date=${date}&appointments[expedite]=false${query}`;

    return this._jsonRequest(url, headers, `GET ${query ? 'ASC times' : 'times'} ${this._place(facilityId, query)} ${date}`, timesFound)
      .then(data => data['business_times'][0] || data['available_times'][0]);
  }

  // "You have N remaining attempt(s)" from the scheduling limit warning; null when the account has no limit
  async remainingAttempts(headers, scheduleId) {
    const { $ } = await this._anonymousRequest(`${this.baseUri}/schedule/${scheduleId}/appointment`, headers, 'GET booking page')
      .then(response => this._loadPage(response));
    const match = $('body').text().match(/You have (\d+) remaining attempt/);
    return match ? Number(match[1]) : null;
  }

  // e.g. "Consular Appointment: 4 March, 2027, 07:30 ..." as shown on the group page
  async currentAppointment(headers, scheduleId) {
    const actions = await this._anonymousRequest(`${this.baseUri}/schedule/${scheduleId}/continue_actions`, headers, 'GET account page')
      .then(response => this._loadPage(response));
    const groupHref = actions.$('a[href*="/groups/"]').attr('href');
    if (!groupHref) return '';

    const { $ } = await this._anonymousRequest(new URL(groupHref, this.baseUri).href, actions.headers, 'GET account page')
      .then(response => this._loadPage(response));
    return $('.consular-appt').first().text().replace(/\s+/g, ' ').trim();
  }

  // Returns true when the form was submitted (or would be, in dry-run); confirmation is up to the caller
  async book(headers, scheduleId, facilityId, date, time, asc = null, dryRun = false) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment`;

    // Same GET forms the browser walks: limit warning ("I understand") -> applicant picker -> reschedule form
    let page = await this._anonymousRequest(`${url}?confirmed_limit_message=1&commit=Continue`, headers, 'GET booking page')
      .then(response => this._loadPage(response));

    // Group schedules: select every applicant, "Continue" stores the selection in the session
    const applicants = page.$('input[name="applicants[]"]').map((_, el) => page.$(el).val()).get();
    if (applicants.length > 0) {
      log(`group schedule, selecting applicants: ${applicants.join(', ')}`);
      const query = new URLSearchParams([
        ...applicants.map(id => ['applicants[]', id]),
        ['confirmed_limit_message', '1'],
        ['commit', 'Continue']
      ]);
      page = await this._anonymousRequest(`${url}?${query}`, page.headers, 'GET booking page')
        .then(response => this._loadPage(response));
    }

    if (page.$('#appointments_consulate_appointment_facility_id').length === 0) {
      log('reschedule form not reached, not posting');
      return false;
    }

    // Mirror the form exactly: its own token and the submit button value
    const bookingData = {
      'authenticity_token': page.$('#appointment-form input[name="authenticity_token"]').val() || page.headers['X-CSRF-Token'],
      'confirmed_limit_message': '1',
      'use_consulate_appointment_capacity': 'true',
      'appointments[consulate_appointment][facility_id]': facilityId,
      'appointments[consulate_appointment][date]': date,
      'appointments[consulate_appointment][time]': time,
      'appointments[asc_appointment][facility_id]': asc?.facilityId ?? '',
      'appointments[asc_appointment][date]': asc?.date ?? '',
      'appointments[asc_appointment][time]': asc?.time ?? '',
      'commit': page.$('#appointments_submit').val() || 'Reschedule'
    };

    if (dryRun) {
      const token = bookingData.authenticity_token ? '<ok>' : '<MISSING>';
      log(`[DRY RUN] would POST ${JSON.stringify({ ...bookingData, authenticity_token: token })}`);
      return true;
    }

    const res = await this._submitFormWithRedirect(url, page.headers, bookingData, `POST book ${this._place(facilityId)} ${date} ${time}`);
    // The site's response is the only record of why a booking was not applied
    await writeFile('last-booking-response.html', await res.text());
    log(`booking response: ${res.status} ${res.url} (saved to last-booking-response.html)`);
    return true;
  }

  // Signs the session out, the same as clicking "Sign Out" on the site (a plain GET),
  // then proves it: with the cookie the site handed back, the account page must
  // now redirect to the sign-in page. Never throws on a missing cookie.
  async logout(headers) {
    const out = await this._timed('GET sign-out', fetch(`${this.baseUri}/users/sign_out`, {
      redirect: 'manual',
      headers: { ...headers, 'Accept': 'text/html' }
    }));
    if (out.status >= 400) return { confirmed: false, detail: `sign-out answered ${out.status}` };

    const session = out.headers.get('set-cookie') && this._parseCookies(out.headers.get('set-cookie'))['_yatri_session'];
    const cookie = session ? `_yatri_session=${session}` : headers['Cookie'];
    const check = await this._timed('GET account check', fetch(`${this.baseUri}/account`, {
      redirect: 'manual',
      headers: { ...headers, 'Cookie': cookie, 'Accept': 'text/html' }
    }));
    const location = check.headers.get('location') || '';
    if (check.status >= 300 && check.status < 400 && location.includes('/users/sign_in')) {
      return { confirmed: true, detail: 'account page now redirects to sign-in' };
    }
    const where = location ? ` → ${location.replace(/^https?:\/\/[^/]+/, '').replace(/\d{6,}/g, '…')}` : '';
    return { confirmed: false, detail: `account page still answered ${check.status}${where}` };
  }

  // Private request methods
  async _anonymousRequest(url, headers = {}, label = 'GET page') {
    return this._timed(label, fetch(url, {
      headers: {
        "User-Agent": "",
        "Accept": "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        ...headers
      }
    }));
  }

  // describe(body) adds what came back to the request's log line, e.g. "0 dates"
  async _jsonRequest(url, headers = {}, label = 'GET json', describe = null) {
    const started = Date.now();
    let res, body, text = '';
    try {
      res = await fetch(url, {
        headers: {
          ...headers,
          "Accept": "application/json",
          "X-Requested-With": "XMLHttpRequest"
        },
        cache: "no-store"
      });
      text = await res.text();
      body = JSON.parse(text);
    } catch (err) {
      const ms = Date.now() - started, error = err.code || err.message;
      log(`request: ${label} → ${res ? `${res.status} ` : ''}failed after ${ms}ms (${error})`);
      recordRequest({ label, url: this._path(url), status: res?.status ?? null, ms, bytes: text.length, error, preview: text.slice(0, 300) || undefined });
      throw err;
    }
    const ms = Date.now() - started;
    const what = body?.error ? `error: ${body.error}` : describe?.(body);
    log(`request: ${label} → ${res.status} in ${ms}ms${what ? ` · ${what}` : ''}`);
    recordRequest({
      label, url: this._path(url), status: res.status, ms, bytes: text.length, got: what || null,
      ...(Array.isArray(body) && { dates: body.map(item => item.date).sort() }),
      ...(body && !Array.isArray(body) && (body.available_times || body.business_times) && { times: [...(body.business_times || []), ...(body.available_times || [])] }),
      ...(body?.error && { error: body.error }),
    });
    return this._handleErrors(body);
  }

  async _submitForm(url, headers = {}, formData = {}, label = 'POST sign-in') {
    return this._timed(label, fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body: new URLSearchParams(formData)
    }));
  }

  async _submitFormWithRedirect(url, headers = {}, formData = {}, label = 'POST form') {
    return this._timed(label, fetch(url, {
      method: "POST",
      redirect: "follow",
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(formData)
    }));
  }

  // Logs one line per request (what was asked, the HTTP status and how long it took),
  // which the dashboard's Requests view reads, and keeps the details in logs/requests.jsonl
  async _timed(label, request) {
    const started = Date.now();
    try {
      const res = await request;
      const ms = Date.now() - started;
      log(`request: ${label} → ${res.status} in ${ms}ms`);
      const location = res.headers.get('location');
      recordRequest({ label, url: this._path(res.url), status: res.status, ms, bytes: Number(res.headers.get('content-length')) || null,
        ...(location && { redirect: this._path(location) }), ...(res.redirected && { redirect: this._path(res.url) }) });
      return res;
    } catch (err) {
      const ms = Date.now() - started, error = err.code || err.message;
      log(`request: ${label} → failed after ${ms}ms (${error})`);
      recordRequest({ label, status: null, ms, error });
      throw err;
    }
  }

  // The address without the host, for the request details
  _path(url) {
    try { const u = new URL(url, this.baseUri); return u.pathname + u.search; } catch { return String(url); }
  }

  // "Sao Paulo(56)"; ASC lookups (scoped by a consulate query) use the ASC location's name
  _place(facilityId, query = '') {
    return `${query ? ascFacilityName(this.countryCode, facilityId) : facilityName(this.countryCode, facilityId)}(${facilityId})`;
  }

  // Private utility methods
  async _extractHeaders(res) {
    return (await this._loadPage(res)).headers;
  }

  // Reads the body once and returns both the session headers and the parsed page
  async _loadPage(res) {
    const cookies = this._extractRelevantCookies(res);
    const html = await res.text();
    const $ = cheerio.load(html);
    const csrfToken = $('meta[name="csrf-token"]').attr('content');

    return {
      $,
      headers: {
        ...COMMON_HEADERS,
        "Cookie": cookies,
        "X-CSRF-Token": csrfToken,
        "Referer": this.baseUri,
        "Referrer-Policy": "strict-origin-when-cross-origin"
      }
    };
  }

  _extractRelevantCookies(res) {
    const setCookie = res.headers.get('set-cookie');
    const session = setCookie && this._parseCookies(setCookie)['_yatri_session'];

    // The site answers like this when it is unavailable or blocking us
    if (!session) {
      throw new Error(`no session cookie in the response (status ${res.status})`);
    }

    return `_yatri_session=${session}`;
  }

  _parseCookies(cookies) {
    const parsedCookies = {};

    cookies.split(';').map(c => c.trim()).forEach(c => {
      const [name, value] = c.split('=', 2);
      parsedCookies[name] = value;
    });

    return parsedCookies;
  }

  _handleErrors(response) {
    const errorMessage = response['error'];

    if (errorMessage) {
      throw new Error(errorMessage);
    }

    return response;
  }
}
