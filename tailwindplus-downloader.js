#!/usr/bin/env node

import fs from 'fs';
import { isIP, setDefaultAutoSelectFamilyAttemptTimeout } from 'net';
import { fileURLToPath } from 'url';
import path from 'path';
import { inspect } from 'util';
import { read } from 'read';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { defaultDownloads } from './default-location.js';
import packageJson from './package.json' with { type: 'json' };

// ===================================================================================
//
//  Custom Error, Logger, Array and Format Classes
//
// ===================================================================================

class DownloaderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DownloaderError';
  }
}

/**
 * Session-level authentication failure.  Unlike an ordinary job failure this is not
 * retryable: every subsequent request would fail the same way, so it aborts the run
 * instead of being re-queued.  It is thrown only once re-authenticating has failed.
 */
class SessionError extends DownloaderError {
  constructor(message) {
    super(message);
    this.name = 'SessionError';
  }
}

/**
 * An interrupt received at a prompt, or before the download started.  Nothing has changed on the
 * account before then, so the run stops where it is rather than winding down through the format
 * passes.
 */
class InterruptedError extends DownloaderError {
  constructor() {
    super('Interrupted; no output written');
    this.name = 'InterruptedError';
  }
}

const LogLevel = {
  DEBUG: 1,
  INFO: 2,
  WARN: 3,
  ERROR: 4
};

// Where credentials came from, worded for log messages.
const CREDENTIAL_SOURCES = { environment: 'environment', file: 'credentials file', prompt: 'prompt' };

// Conventional exit code for a process ended by SIGINT: 128 + the signal number.
const INTERRUPT_EXIT_CODE = 130;

// A run that finished but skipped pages it could not download.
const INCOMPLETE_EXIT_CODE = 1;

// Shorter values are not redacted: they would match unrelated text, and a cookie that short is a
// flag rather than a credential.
const MIN_SECRET_LENGTH = 4;
const MIN_COOKIE_SECRET_LENGTH = 16;

// Request headers that carry the session, as an error or a dumped request may list them.  They are
// redacted by name because the site can replace their values at any response.
const SESSION_HEADERS = /\b((?:set-)?cookie|x-xsrf-token): \S[^\n]*/gi;

/**
 * Replaces the secrets a run has loaded with labels, in everything it prints.
 *
 * This is a safety net for text the downloader did not write, such as a library's error message.  A
 * value is recognised only when it is exactly one that was loaded, which is what the label's
 * "matches" states; a secret must still never be logged deliberately.
 */
class Redactor {
  constructor() {
    this._labels = new Map();
    this._pattern = null;
    this._loaded = null;
  }

  /**
   * Adds the login credentials.
   *
   * @param {{email: string, password: string, source: string}} credentials - Loaded credentials
   */
  addCredentials({ email, password, source }) {
    this._loaded = { email, password, source };
    this._add(email, `[REDACTED email, matches ${source}]`, MIN_SECRET_LENGTH);
    this._add(password, `[REDACTED password, matches ${source}]`, MIN_SECRET_LENGTH);
  }

  /**
   * Compares credentials about to be used with the ones loaded, showing neither.
   *
   * @param {{email: string, password: string}} used - Credentials about to be used
   * @returns {string} Whether each one matches, for the log
   */
  compareCredentials(used) {
    const { source, ...loaded } = this._loaded;
    return Object.entries(loaded)
      .map(([field, value]) => `${field} ${used[field] === value ? 'matches' : 'DIFFERS from'} ${source}`)
      .join(', ');
  }

  /**
   * Adds the values of a session's cookies.
   *
   * @param {Object[]} cookies - Cookie records
   */
  addCookies(cookies) {
    for (const { value } of cookies) {
      this._add(value, '[REDACTED session cookie]', MIN_COOKIE_SECRET_LENGTH);
    }
  }

  _add(value, label, minLength) {
    if (value.length < minLength) {
      return;
    }

    // As it is, and as it reads once quoted in JSON, inspected by Node, or put in a URL.  A cookie
    // may already be URL-encoded, so it is also matched decoded.
    const forms = [value, JSON.stringify(value).slice(1, -1), inspect(value).slice(1, -1)];
    for (const convert of [encodeURIComponent, decodeURIComponent]) {
      try {
        forms.push(convert(value));
      } catch {
        // Not convertible, so it cannot appear in that form.
      }
    }
    for (const form of forms) {
      this._labels.set(form, label);
    }

    // One pattern, longest first, so a secret that contains another is replaced whole, and a label
    // is never itself searched for a secret.
    const alternatives = [...this._labels.keys()]
      .sort((a, b) => b.length - a.length)
      .map(form => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    this._pattern = new RegExp(alternatives.join('|'), 'g');
  }

  /**
   * @param {string} text - Text about to be printed
   * @returns {string} The text with every secret replaced by its label
   */
  redact(text) {
    const withoutHeaders = text.replace(SESSION_HEADERS, '$1: [REDACTED session cookie]');
    return this._pattern
      ? withoutHeaders.replace(this._pattern, form => this._labels.get(form))
      : withoutHeaders;
  }
}

// Shared by the logger and the top-level fatal handler, which prints after the logger has closed.
const redactor = new Redactor();

class Logger {
  constructor(options = {}) {
    this.level = options.debug ? LogLevel.DEBUG : LogLevel.INFO;
    this.destination = options.log ? 'file' : 'console';
    this.log = options.log || null;
    this.identifierWidth = options.identifierWidth || 9;
    this.logStream = null;

    // Calculate the max width for level strings for padding
    this.levelWidth = Math.max(...Object.keys(LogLevel).map(level => level.length));

    if (this.destination === 'file') {
      this.logStream = fs.createWriteStream(this.log, { flags: 'w' });
    }
  }

  _log(level, rawMessage, stream = 'stdout') {
    if (level < this.level) {
      return;
    }

    const message = redactor.redact(rawMessage);

    const levelStr = Object.keys(LogLevel).find(key => LogLevel[key] === level);
    const paddedLevel = levelStr.padEnd(this.levelWidth);

    if (this.destination === 'file') {
      const timestamp = new Date().toISOString();
      this.logStream.write(`[${timestamp}] [${paddedLevel}] ${message}\n`);
    } else {
      const consoleMessage = `[${paddedLevel}] ${message}`;
      if (stream === 'stderr') {
        console.error(consoleMessage);
      } else {
        console.log(consoleMessage);
      }
    }
  }

  prefix(identifier) {
    const formattedIdentifier = `[${identifier.padEnd(this.identifierWidth)}]`;
    return {
      debug: (message) => this.debug(`${formattedIdentifier} ${message}`),
      info: (message) => this.info(`${formattedIdentifier} ${message}`),
      warn: (message) => this.warn(`${formattedIdentifier} ${message}`),
      error: (message) => this.error(`${formattedIdentifier} ${message}`),
    };
  }

  debug(message) {
    this._log(LogLevel.DEBUG, message, 'stdout');
  }

  info(message) {
    this._log(LogLevel.INFO, message, 'stdout');
  }

  warn(message) {
    this._log(LogLevel.WARN, message, 'stderr');
  }

  error(message) {
    this._log(LogLevel.ERROR, message, 'stderr');
  }

  /**
   * Closes the log stream, resolving once it has flushed.
   *
   * `end()` finishes asynchronously and `createWriteStream` opens the file lazily, so a caller
   * that exits the process without awaiting this loses buffered output — and a run that fails
   * early enough leaves no log file at all.
   *
   * @returns {Promise<void>} Resolves when the stream has finished, or immediately when logging
   *   to the console
   */
  close() {
    if (!this.logStream) {
      return Promise.resolve();
    }

    return new Promise(resolve => {
      // Resolve on error too: a shutdown must not hang because the log could not be written.
      this.logStream.once('error', resolve);
      this.logStream.end(resolve);
    });
  }
}

class ReflectingArray {
  /**
     * A list-like object that provides an iterator which alternates between
     * forward and reverse traversal on successive calls to its iterator.
     * @param {...*} items - The items to iterate over (like Array constructor)
     */
  constructor(...items) {
    this._items = items;
    this._direction = 1; // 1 for forward, -1 for backward
  }

  /**
     * Implements the iterable protocol. This method is a generator function
     * that yields items from the array, either forward or reversed,
     * and then flips the internal direction for the next iteration.
     * @returns {Generator} A generator object.
     */
  *[Symbol.iterator]() {
    if (this._direction === 1) {
      // Yield items in forward order
      yield* this._items;
    } else {
      // Yield items in reverse order
      for (let i = this._items.length - 1; i >= 0; i--) {
        yield this._items[i];
      }
    }
    this._direction *= -1; // Flip direction for the next iteration
  }
}

class Format {
  constructor(frameworkOrObj, version, mode) {
    if (typeof frameworkOrObj === 'object' && frameworkOrObj !== null) {
      // Object form: new Format({framework: 'html', version: 3, mode: 'dark'})
      this.framework = frameworkOrObj.framework;
      this.version = frameworkOrObj.version;
      this.mode = frameworkOrObj.mode;
    } else {
      // Bare values: new Format('html', 3, 'dark')
      this.framework = frameworkOrObj;
      this.version = version;
      this.mode = mode;
    }

    // Create string representation for comparison and display
    this._stringValue = this.mode === null ?
      `${this.framework}-v${this.version}` :
      `${this.framework}-v${this.version}-${this.mode}`;

    // Make immutable
    Object.freeze(this);
  }

  // Enable == comparison by implementing valueOf
  valueOf() {
    return this._stringValue;
  }

  // Enable string conversion
  toString() {
    return this._stringValue;
  }

  // Optional: explicit equals method for clarity
  equals(other) {
    return other instanceof Format && this.valueOf() === other.valueOf();
  }
}

// ===================================================================================
//
//  HTTP Client and Cookie Jar
//
// ===================================================================================

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// Redirects followed for one GET before it fails.  A guard against a redirect loop; the site
// itself redirects at most once.
const MAX_REDIRECTS = 10;

// Sentinel `expires` for a cookie that lasts until the session ends, as in Playwright's
// storageState format, which the session file keeps.
const SESSION_COOKIE_EXPIRES = -1;

/**
 * Reports whether a host is within a cookie domain (RFC 6265 §5.1.3): the domain itself, or a
 * subdomain of it.  An IP address matches only itself.
 *
 * @param {string} host - Lower-case request host
 * @param {string} domain - Lower-case cookie domain, without a leading dot
 * @returns {boolean} True when cookies for the domain may be sent to the host
 */
function domainMatches(host, domain) {
  if (host === domain) {
    return true;
  }
  return isIP(host) === 0 && host.endsWith(`.${domain}`);
}

/**
 * Reports whether a request path is within a cookie path (RFC 6265 §5.1.4).
 *
 * @param {string} requestPath - Path of the request URL
 * @param {string} cookiePath - Path the cookie is scoped to
 * @returns {boolean} True when the cookie may be sent for the path
 */
function pathMatches(requestPath, cookiePath) {
  if (requestPath === cookiePath) {
    return true;
  }
  return requestPath.startsWith(cookiePath) &&
    (cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/');
}

/**
 * The path a cookie is scoped to when it sets none (RFC 6265 §5.1.4): the request path up to,
 * but not including, its last slash.
 *
 * @param {string} requestPath - Path of the URL that set the cookie
 * @returns {string} Default cookie path
 */
function defaultCookiePath(requestPath) {
  const lastSlash = requestPath.lastIndexOf('/');
  return lastSlash <= 0 ? '/' : requestPath.slice(0, lastSlash);
}

/**
 * Reports whether a URL may carry `Secure` cookies.  Loopback hosts count as secure, as they do
 * in browsers, so a local test server can set cookies exactly as the site does.
 *
 * @param {URL} url - Request URL
 * @returns {boolean} True for https, and for http to a loopback host
 */
function isSecureContext(url) {
  if (url.protocol === 'https:') {
    return true;
  }
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/**
 * Reads a Set-Cookie header's attributes into a map keyed by lower-case name.  A repeated
 * attribute takes its last value, as RFC 6265 §5.3 has the cookie store use the last one.
 *
 * @param {string[]} attributes - The header's `;`-separated parts after the name and value
 * @returns {Map<string, string>} Attribute values; an attribute with no `=` maps to ''
 */
function readCookieAttributes(attributes) {
  const values = new Map();
  for (const attribute of attributes) {
    const equals = attribute.indexOf('=');
    const key = (equals === -1 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
    values.set(key, equals === -1 ? '' : attribute.slice(equals + 1).trim());
  }
  return values;
}

/**
 * The domain a cookie is stored under, in the session file's notation: the bare host for a
 * host-only cookie, and a leading dot for a Domain attribute, which also covers subdomains.
 *
 * @param {string|undefined} domainAttribute - The Domain attribute, when present
 * @param {string} host - Lower-case host that set the cookie
 * @returns {string|null} Stored domain, or null when the host may not set cookies for the domain
 */
function cookieDomain(domainAttribute, host) {
  const domain = (domainAttribute ?? '').replace(/^\./, '').toLowerCase();
  if (!domain) {
    return host;
  }

  // A dotless domain other than the host itself would be a top-level domain, such as `com`.
  if (!domainMatches(host, domain) || (!domain.includes('.') && domain !== host)) {
    return null;
  }

  return `.${domain}`;
}

/**
 * When a cookie expires, in seconds since the epoch.  Max-Age takes precedence over Expires, and
 * a lifetime that has already ended yields 0, which the jar treats as a deletion.  The site
 * deletes cookies that way, with `Max-Age=0`.
 *
 * @param {string|undefined} maxAge - The Max-Age attribute, when present
 * @param {string|undefined} expires - The Expires attribute, when present
 * @param {number} now - Current time in milliseconds
 * @returns {number} Expiry in seconds, or the session sentinel when neither attribute is usable
 */
function cookieExpires(maxAge, expires, now) {
  if (maxAge !== undefined && /^-?\d+$/.test(maxAge)) {
    const seconds = Number(maxAge);
    return seconds <= 0 ? 0 : Math.floor(now / 1000) + seconds;
  }

  const expiresAt = expires === undefined ? NaN : Date.parse(expires);
  if (!Number.isNaN(expiresAt)) {
    // Clamped at zero, so a date before 1970 can never read as the session sentinel.
    return Math.max(0, Math.floor(expiresAt / 1000));
  }

  return SESSION_COOKIE_EXPIRES;
}

/**
 * Parses one Set-Cookie header into a cookie record, in the shape the session file stores.
 *
 * Implements the parts of RFC 6265 §5.2 the site relies on: Domain, Path, Expires, Max-Age,
 * Secure, HttpOnly and SameSite.
 *
 * @param {string} header - Set-Cookie header value
 * @param {URL} requestUrl - URL of the response that set it
 * @param {number} [now=Date.now()] - Current time in milliseconds
 * @returns {Object|null} Cookie record, or null when the header is malformed or names a domain
 *   the responding host may not set cookies for
 */
function parseSetCookie(header, requestUrl, now = Date.now()) {
  const [pair, ...attributeParts] = header.split(';');
  const separator = pair.indexOf('=');
  const name = separator === -1 ? '' : pair.slice(0, separator).trim();
  if (!name) {
    return null;
  }

  const attributes = readCookieAttributes(attributeParts);
  const domain = cookieDomain(attributes.get('domain'), requestUrl.hostname.toLowerCase());
  if (domain === null) {
    return null;
  }

  const path = attributes.get('path');
  const sameSite = { strict: 'Strict', lax: 'Lax', none: 'None' }[attributes.get('samesite')?.toLowerCase()];

  return {
    name,
    value: pair.slice(separator + 1).trim(),
    domain,
    path: path?.startsWith('/') ? path : defaultCookiePath(requestUrl.pathname),
    expires: cookieExpires(attributes.get('max-age'), attributes.get('expires'), now),
    httpOnly: attributes.has('httponly'),
    secure: attributes.has('secure'),
    sameSite: sameSite ?? 'Lax'
  };
}

// What a cookie's name and value may contain to be sent in a Cookie header.  A browser-written
// session file can hold values a header cannot carry, such as characters beyond Latin-1, and
// `fetch` refuses the whole request when one is present.
const COOKIE_NAME = /^[\x21-\x3a\x3c\x3e-\x7e]+$/;
const COOKIE_VALUE = /^[\x20-\x3a\x3c-\x7e\x80-\xff]*$/;

/**
 * Reports whether a value read from a session file is a usable cookie record.
 *
 * @param {*} cookie - Candidate record
 * @returns {boolean} True when it has the fields the jar reads
 */
function isCookieRecord(cookie) {
  return typeof cookie?.name === 'string' && COOKIE_NAME.test(cookie.name) &&
    typeof cookie.value === 'string' && COOKIE_VALUE.test(cookie.value) &&
    typeof cookie.domain === 'string' && cookie.domain !== '' &&
    typeof cookie.path === 'string' && cookie.path.startsWith('/') &&
    Number.isFinite(cookie.expires);
}

/**
 * Holds cookies across requests and selects the ones each request carries.
 *
 * Records use Playwright's storageState shape, so session files written before the downloader
 * stopped using Playwright still load.  A domain with a leading dot also covers its subdomains;
 * one without is the exact host that set it.
 */
class CookieJar {
  /**
   * @param {Object[]} [cookies=[]] - Cookie records to start from
   * @param {Object} [options] - Jar options
   * @param {Function} [options.now=Date.now] - Clock in milliseconds, replaceable for tests
   */
  constructor(cookies = [], { now = Date.now } = {}) {
    this._now = now;
    this._cookies = new Map();
    for (const cookie of cookies) {
      this._store(cookie);
    }
  }

  static _key(cookie) {
    return `${cookie.domain}\u0000${cookie.path}\u0000${cookie.name}`;
  }

  _isExpired(cookie) {
    return cookie.expires !== SESSION_COOKIE_EXPIRES && cookie.expires * 1000 <= this._now();
  }

  _store(cookie) {
    const key = CookieJar._key(cookie);
    if (this._isExpired(cookie)) {
      this._cookies.delete(key);
    } else {
      this._cookies.set(key, cookie);
    }
  }

  /**
   * Stores the cookies a response set.
   *
   * @param {string[]} setCookieHeaders - The response's Set-Cookie header values
   * @param {URL} requestUrl - URL of the response
   */
  storeFromResponse(setCookieHeaders, requestUrl) {
    const now = this._now();
    for (const header of setCookieHeaders) {
      const cookie = parseSetCookie(header, requestUrl, now);
      if (cookie) {
        this._store(cookie);
      }
    }
  }

  /**
   * Lists the cookies a request to the URL carries, longest path first, as RFC 6265 orders them.
   *
   * @param {URL} url - Request URL
   * @returns {Object[]} Matching, unexpired cookie records
   */
  cookiesFor(url) {
    const host = url.hostname.toLowerCase();
    const secure = isSecureContext(url);

    return [...this._cookies.values()]
      .filter(cookie => {
        const domainMatch = cookie.domain.startsWith('.')
          ? domainMatches(host, cookie.domain.slice(1))
          : host === cookie.domain;

        return domainMatch &&
          pathMatches(url.pathname, cookie.path) &&
          (secure || !cookie.secure) &&
          !this._isExpired(cookie);
      })
      .sort((a, b) => b.path.length - a.path.length);
  }

  /**
   * @param {URL} url - Request URL
   * @returns {string} Cookie header value for a request to the URL; empty when none match
   */
  headerFor(url) {
    return this.cookiesFor(url).map(cookie => `${cookie.name}=${cookie.value}`).join('; ');
  }

  /**
   * @param {string} name - Cookie name
   * @param {URL} url - URL the cookie would be sent to
   * @returns {string|undefined} Value of the named cookie a request to the URL would carry
   */
  get(name, url) {
    return this.cookiesFor(url).find(cookie => cookie.name === name)?.value;
  }

  /**
   * @returns {Object[]} Every unexpired cookie record, for saving
   */
  toJSON() {
    return [...this._cookies.values()].filter(cookie => !this._isExpired(cookie));
  }
}

/**
 * Describes why a JSON file could not be read.  The parser's own message quotes the text around the
 * fault, which can be part of a cookie or a password, so it is not repeated.
 *
 * @param {Error} error - Error from reading or parsing the file
 * @returns {string} Reason that is safe to log
 */
function jsonFileProblem(error) {
  return error instanceof SyntaxError ? 'not valid JSON' : error.message;
}

/**
 * Reads the cookies from a session file.
 *
 * A missing, unreadable or malformed file is not an error: it means there is no session to
 * restore, and the run logs in instead.  The reason is returned so the caller can log it.
 *
 * @param {string} sessionPath - Session file path
 * @returns {{cookies: Object[], skipped: number, problem: string|null}} Usable cookie records, the
 *   number left out, and why none were read when the file could not be used
 */
function readSessionFile(sessionPath) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  } catch (error) {
    const problem = error.code === 'ENOENT' ? 'no session file' : `unreadable session file: ${jsonFileProblem(error)}`;
    return { cookies: [], skipped: 0, problem };
  }

  if (!Array.isArray(state?.cookies)) {
    return { cookies: [], skipped: 0, problem: 'session file has no cookie list' };
  }

  const cookies = state.cookies.filter(isCookieRecord);
  return { cookies, skipped: state.cookies.length - cookies.length, problem: null };
}

// Errors that prevent a file being replaced but not, necessarily, being written: a directory that is
// not writable, or a file that is itself a mount point, as in a container.
const REPLACE_REFUSED = new Set(['EACCES', 'EPERM', 'EBUSY', 'EROFS']);

const MAX_SYMLINKS = 40;

/**
 * Follows symbolic links to the path a write should go to, which need not exist yet.
 *
 * @param {string} filePath - Path that may be a symbolic link
 * @returns {string} The path at the end of the links
 * @throws {Error} When the links form a loop
 */
function followLinks(filePath) {
  let target = filePath;
  for (let links = 0; links < MAX_SYMLINKS; links++) {
    if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return target;
    }
    target = path.resolve(path.dirname(target), fs.readlinkSync(target));
  }
  throw new Error('too many symbolic links');
}

/**
 * Replaces a file by writing a temporary one, readable by the owner only, and renaming it into place.
 *
 * @param {string} filePath - File to replace
 * @param {string} content - New content
 * @throws {Error} When the file cannot be replaced; the original is then untouched
 */
function replaceFile(filePath, content) {
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, content, { mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    // The temporary file holds live cookies, so it must not outlive a failed write.
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/**
 * Writes cookies to a session file, readable by the owner only since the cookies authenticate
 * the account.  The file is replaced whole, so an interrupted write cannot leave a truncated session
 * behind.  Where it cannot be replaced, it is written in place.
 *
 * A missing directory is created.  A symbolic link is written through, to the file it points
 * to, rather than replaced.
 *
 * @param {string} sessionPath - Session file path
 * @param {Object[]} cookies - Cookie records
 * @throws {DownloaderError} When the file cannot be written
 */
function writeSessionFile(sessionPath, cookies) {
  const content = JSON.stringify({ cookies, origins: [] }, null, 2);

  try {
    const target = followLinks(sessionPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });

    // Something other than a file, such as /dev/null, must not be replaced by one.
    const existing = fs.statSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      fs.writeFileSync(target, content);
      return;
    }

    try {
      replaceFile(target, content);
    } catch (error) {
      if (!REPLACE_REFUSED.has(error.code)) {
        throw error;
      }
      fs.writeFileSync(target, content, { mode: 0o600 });
      restrictSessionFile(target);
    }
  } catch (error) {
    throw new DownloaderError(`Could not save the session to ${sessionPath}: ${error.message}`);
  }
}

/**
 * Restricts an existing session file to its owner.  Session files written while the downloader
 * used Playwright were created readable by everyone, and a session that stays valid is never
 * rewritten, so they are tightened when read.
 *
 * @param {string} sessionPath - Session file path
 * @returns {string|null} Why the permissions could not be changed, or null
 */
function restrictSessionFile(sessionPath) {
  try {
    if ((fs.statSync(sessionPath).mode & 0o077) !== 0) {
      fs.chmodSync(sessionPath, 0o600);
    }
    return null;
  } catch (error) {
    return error.message;
  }
}

/**
 * Resolves a redirect's Location against the URL that sent it.  Only http and https are
 * followed: anything else, such as a `data:` URL, would hand content the site did not serve to
 * the page parser.
 *
 * @param {string} location - Location header value
 * @param {URL} from - URL of the redirecting response
 * @param {string} request - The request, for error messages
 * @returns {URL} URL to request next
 * @throws {DownloaderError} When the location is not an http or https URL
 */
function redirectTarget(location, from, request) {
  let target;
  try {
    target = new URL(location, from);
  } catch {
    throw new DownloaderError(`${request} redirected to an invalid URL: ${location}`);
  }

  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new DownloaderError(`${request} redirected to a ${target.protocol} URL`);
  }

  return target;
}

// Node gives up on each of a host's addresses but the last after 250ms by default, which is shorter
// than a connection over a slow or lossy link can take.
const ADDRESS_ATTEMPT_TIMEOUT = 2000;
setDefaultAutoSelectFamilyAttemptTimeout(ADDRESS_ATTEMPT_TIMEOUT);

/**
 * Describes why `fetch` failed.  It reports every network failure as "fetch failed", with the reason
 * in `cause`, which for a host with several addresses holds one error for each and no message.
 *
 * @param {Error} error - Error thrown by `fetch`
 * @returns {string} The reason
 */
function networkErrorReason(error) {
  const { cause } = error;
  const messages = (cause?.errors ?? [cause]).map(each => each?.message).filter(Boolean);
  return [...new Set(messages)].join('; ') || cause?.code || error.message;
}

/**
 * A minimal HTTP client over `fetch` that keeps cookies, which is all the site needs: every page
 * is server-rendered, and both logging in and changing the format are single requests.
 */
class HttpClient {
  /**
   * @param {Object} options - Client options
   * @param {number} options.timeout - Milliseconds a request may take, redirects and body included
   * @param {CookieJar} [options.jar] - Cookies to start from
   */
  constructor({ timeout, jar = new CookieJar() }) {
    this.timeout = timeout;
    this.jar = jar;
  }

  /**
   * Sends a GET, following redirects.
   *
   * @param {string} url - URL to fetch
   * @returns {Promise<{url: string, status: number, ok: boolean, location: string|null, text: string}>}
   *   The final response, with `url` naming the URL it came from after any redirects
   * @throws {DownloaderError} On a network failure, a timeout or a redirect loop
   */
  get(url) {
    return this._request('GET', url, { followRedirects: true });
  }

  /**
   * Sends a request without following a redirect, so the caller can read where it points.
   *
   * @param {string} method - HTTP method
   * @param {string} url - URL to send to
   * @param {Object} [options] - Request options
   * @param {Object} [options.headers] - Request headers
   * @param {string} [options.body] - Request body
   * @returns {Promise<{url: string, status: number, ok: boolean, location: string|null, text: string}>}
   *   The response
   * @throws {DownloaderError} On a network failure or a timeout
   */
  send(method, url, { headers = {}, body } = {}) {
    return this._request(method, url, { headers, body, followRedirects: false });
  }

  async _request(method, url, { headers = {}, body, followRedirects }) {
    // One deadline for the whole exchange, so a redirect or a slow body cannot extend it.
    const signal = AbortSignal.timeout(this.timeout);

    try {
      let currentUrl = new URL(url);

      for (let redirects = 0; ; redirects++) {
        const cookie = this.jar.headerFor(currentUrl);
        const response = await fetch(currentUrl, {
          method,
          headers: cookie ? { ...headers, cookie } : headers,
          body,
          redirect: 'manual',
          signal
        });

        this.jar.storeFromResponse(response.headers.getSetCookie(), currentUrl);
        const location = response.headers.get('location');

        if (followRedirects && REDIRECT_STATUSES.has(response.status) && location) {
          // An unread body holds its connection open until it is garbage collected.
          await response.body?.cancel();
          if (redirects >= MAX_REDIRECTS) {
            throw new DownloaderError(`${method} ${url} redirected more than ${MAX_REDIRECTS} times`);
          }
          currentUrl = redirectTarget(location, currentUrl, `${method} ${url}`);
          continue;
        }

        return {
          url: currentUrl.href,
          status: response.status,
          ok: response.ok,
          location,
          text: await response.text()
        };
      }
    } catch (error) {
      if (error instanceof DownloaderError) {
        throw error;
      }
      if (signal.aborted) {
        throw new DownloaderError(`${method} ${url} timed out after ${this.timeout}ms`);
      }
      throw new DownloaderError(`${method} ${url} failed: ${networkErrorReason(error)}`);
    }
  }
}

// ===================================================================================
//
//  Top-Level Helper Functions
//
// ===================================================================================

/**
 * Decodes the HTML entities the server uses when embedding JSON in the data-page
 * attribute.  A single left-to-right pass replaces each entity once, matching the
 * browser's native attribute decoding: named (&quot; &apos; &amp; &lt; &gt;) plus
 * decimal (&#NN;) and hex (&#xNN;) numeric entities.  The server encodes apostrophes
 * as &#x27;, so numeric forms must be handled, not just a fixed named set.
 *
 * @param {string} text - Attribute value to decode
 * @returns {string} Decoded text
 */
function decodeHtmlEntities(text) {
  const named = { quot: '"', apos: '\'', amp: '&', lt: '<', gt: '>' };
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(quot|apos|amp|lt|gt));/g,
    (match, hex, dec, name) => {
      if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
      if (dec !== undefined) return String.fromCodePoint(parseInt(dec, 10));
      return named[name];
    }
  );
}

/**
 * Extracts and parses the Inertia data-page JSON from raw page HTML.
 * The attribute is server-rendered onto div#app, so no browser is needed to read it.
 *
 * @param {string} html - Raw HTML of a server-rendered Inertia page
 * @returns {Object|null} Parsed data-page object, or null when missing or unparseable
 */
function parseDataPageFromHtml(html) {
  const match = html.match(/data-page="([^"]*)"/);
  if (!match) {
    return null;
  }
  try {
    return JSON.parse(decodeHtmlEntities(match[1]));
  } catch {
    return null;
  }
}

/**
 * Reports whether a URL is an eCommerce component page.  Those pages have no
 * light/dark/system controls, so their snippets carry a null mode and are identical across
 * the three mode passes of a framework/version.
 *
 * @param {string} url - Page URL
 * @returns {boolean} True when the URL is an eCommerce component page
 */
function isEcommerceUrl(url) {
  return url.startsWith(CONFIG.urls.eCommerce);
}

/**
 * Decides what becomes of a failed page.
 *
 * Separated from the queue and the logging so the boundary can be tested: an off-by-one here is
 * invisible in a run, since a page that is silently never retried looks the same as one that
 * succeeded first time.
 *
 * @param {number} retryCount - Attempts already made for this page
 * @param {number} retryLimit - Attempts allowed, from --retries
 * @returns {'retry'|'exhausted'} Whether the page is queued again
 */
function retryDecision(retryCount, retryLimit) {
  return retryCount < retryLimit ? 'retry' : 'exhausted';
}

/**
 * Validates that every component in a page's data-page matches the expected format and
 * returns the subcategory object.  eCommerce components carry no mode, so mode is
 * compared as null for eCommerce URLs.
 *
 * The data-page of a plain GET is static, so a mismatch cannot resolve by waiting: it
 * means the server rendered with a different account-level format (e.g. a user changed
 * the on-page controls while the script was running).  Callers treat it as a failure.
 *
 * @param {Object} pageData - Parsed data-page object
 * @param {string} url - Page URL, used for eCommerce detection and error messages
 * @param {Format} expectedFormat - Format every component snippet must match
 * @returns {Object} The subcategory object from the page data
 * @throws {DownloaderError} When component data is missing or the format mismatches
 */
function subcategoryOfRequiredFormat(pageData, url, expectedFormat) {
  const subcategory = pageData?.props?.subcategory;
  const components = subcategory?.components;

  if (!Array.isArray(components) || components.length === 0) {
    throw new DownloaderError(`No component data found on ${url}`);
  }

  const expectedMode = isEcommerceUrl(url) ? null : expectedFormat.mode;

  const allSnippetsValid = components.every(component => {
    const snippet = component.snippet;
    return snippet?.name === expectedFormat.framework &&
      snippet?.version === expectedFormat.version &&
      snippet?.mode === expectedMode;
  });

  if (!allSnippetsValid) {
    const firstSnippet = components[0].snippet ?? {};
    const foundFormat = new Format(firstSnippet.name, firstSnippet.version, firstSnippet.mode ?? null);
    throw new DownloaderError(`Format mismatch on ${url}: expected ${expectedFormat}, got ${foundFormat}`);
  }

  return subcategory;
}

/**
 * Sends the format-setting PUT through the given HTTP client, authenticated with the XSRF token
 * from the client's own cookie jar, setting the account-wide format.
 *
 * The response redirects back to the page the format was set from, which there is no reason to
 * follow: every caller verifies with a read of its own.
 *
 * @param {HttpClient} client - HTTP client whose session the format is set for
 * @param {Object} data - Request body; `snippet_lang` names the format
 * @returns {Promise<Object>} The response
 * @throws {DownloaderError} When the client has no XSRF-TOKEN cookie, or the request is rejected
 */
async function putSnippetLanguage(client, data) {
  const url = CONFIG.urls.language;
  const response = await client.send('PUT', url, {
    headers: { 'content-type': 'application/json', 'x-xsrf-token': xsrfHeader(client, url) },
    body: JSON.stringify(data)
  });

  if (response.status >= 400) {
    throw new DownloaderError(`request rejected with HTTP ${response.status}`);
  }

  return response;
}

/**
 * The `x-xsrf-token` header value the site requires on a state-changing request: the
 * XSRF-TOKEN cookie, URL-decoded.
 *
 * @param {HttpClient} client - HTTP client holding the session's cookies
 * @param {string} url - URL the request is sent to
 * @returns {string} Header value
 * @throws {DownloaderError} When the client holds no usable XSRF-TOKEN cookie for the URL
 */
function xsrfHeader(client, url) {
  const token = client.jar.get('XSRF-TOKEN', new URL(url));
  if (!token) {
    throw new DownloaderError('no XSRF-TOKEN cookie');
  }

  // The site replaces it on every response, and an error about the header would quote it.
  redactor.addCookies([{ value: token }]);

  try {
    return decodeURIComponent(token);
  } catch {
    throw new DownloaderError('malformed XSRF-TOKEN cookie');
  }
}

/**
 * Reports whether a URL is a login page, where the site sends any request it will not serve
 * without a session.
 *
 * @param {string} url - URL to check
 * @returns {boolean} True for a login page
 */
function isLoginUrl(url) {
  return /\/login\/?$/.test(new URL(url).pathname);
}

/**
 * Reads how to log in from the environment, for a run with nobody to prompt and nowhere to keep a
 * credentials file.  An empty variable counts as unset.
 *
 * @param {Object} env - Environment variables
 * @returns {{credentials: ({email: string, password: string, source: string}|null), remember: boolean,
 *   tokenFromResetPage: boolean}} The credentials, when set; whether to ask the site to remember the
 *   session; and whether to read the login's XSRF token from the password reset page
 * @throws {DownloaderError} When only one credential is set, or a switch is neither true nor false
 */
function readLoginEnvironment(env) {
  const { TAILWINDPLUS_EMAIL: email, TAILWINDPLUS_PASSWORD: password } = env;
  if (Boolean(email) !== Boolean(password)) {
    const [set, unset] = email ? ['EMAIL', 'PASSWORD'] : ['PASSWORD', 'EMAIL'];
    throw new DownloaderError(`TAILWINDPLUS_${set} is set but TAILWINDPLUS_${unset} is not`);
  }

  const readSwitch = (name, whenUnset) => {
    const value = env[name];
    if (!value) return whenUnset;
    if (value !== 'true' && value !== 'false') {
      throw new DownloaderError(`${name} must be true or false`);
    }
    return value === 'true';
  };

  return {
    credentials: email ? { email, password, source: CREDENTIAL_SOURCES.environment } : null,
    remember: readSwitch('TAILWINDPLUS_REMEMBER', true),
    tokenFromResetPage: readSwitch('TAILWINDPLUS_TOKEN_FROM_RESET_PAGE', false)
  };
}

function createConfig() {
  // The override exists for the integration tests, which run the downloader against a local
  // stand-in for the site.
  const base = process.env.TAILWINDPLUS_BASE_URL || 'https://tailwindcss.com';

  // Generate timestamp for both output filenames and JSON content
  const version = new Date().toISOString().slice(0, 19).replace(/:/g, '').replace('T', '-');
  const outputBase = 'tailwindplus-components';

  return {
    outputBase,
    version,
    output: `${outputBase}-${version}.json`,

    session: '.tailwindplus-downloader-session.json',
    credentials: '.tailwindplus-downloader-credentials.json',

    urls: {
      base,
      login: `${base}/plus/login`,
      passwordReset: `${base}/plus/password/reset`,
      plus: `${base}/plus`,
      discovery: `${base}/plus/ui-blocks`,
      eCommerce: `${base}/plus/ui-blocks/ecommerce`,
      // Sets the account-wide snippet format preference.
      language: `${base}/plus/ui-blocks/language`
    },

    // Lower the default timeout to notify sooner if requests are failing.
    timeout: 10000,

    // Times a failed page is retried, and the default for --retries.
    retries: 3,

    // Times a run re-authenticates before giving up on the session.  Distinct from the retry
    // above: a page can fail transiently, whereas an unrestorable session fails every request.
    reauthAttempts: 3,

    download: {
      frameworks: ['react', 'vue', 'html'],
      versions: [3, 4],
      modes: ['system', 'light', 'dark']
    }
  };
}

const CONFIG = createConfig();

// ===================================================================================
//
//  JSON Sorting Utilities for Stable Output
//
// ===================================================================================

/**
 * Recursively finds and in-place sorts any array property named "snippets".
 *
 * @param {any} data The data structure to traverse (object or array).
 */
function sortSnippetsRecursively(data) {
  if (typeof data !== 'object' || data === null) {
    return; // Do nothing for primitives
  }

  // If the object has a 'snippets' array, sort it by name, version, and mode
  if (Array.isArray(data.snippets)) {
    data.snippets.sort((a, b) => {
      // 1. Compare by name (string comparison)
      const nameCompare = String(a.name ?? '').localeCompare(String(b.name ?? ''));
      if (nameCompare !== 0) return nameCompare;

      // 2. Compare by version (numeric comparison)
      // Treat missing versions as the lowest possible value
      const aVersion = a.version ?? -Infinity;
      const bVersion = b.version ?? -Infinity;
      if (aVersion !== bVersion) return aVersion - bVersion;

      // 3. Compare by mode (string comparison)
      return String(a.mode ?? '').localeCompare(String(b.mode ?? ''));
    });
  }

  // Recurse into every property of the object or element of the array
  for (const value of Object.values(data)) {
    sortSnippetsRecursively(value);
  }
}

/**
 * Replacer function to sort object keys for JSON.stringify
 */
function sortedObjects(key, value) {
  if (value instanceof Object && !(value instanceof Array)) {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  }
  return value;
}

// ===================================================================================
//
//  Downloader Class
//
// ===================================================================================

class TailwindPlusDownloader {
  constructor(options) {
    this.options = options;
    this.startTime = new Date();

    this.version = CONFIG.version;

    // Given to each worker to write to the same log file
    const baseLogger = new Logger({
      debug: this.options.debug,
      log: this.options.log,
      identifierWidth: 9
    });

    this.logger = baseLogger.prefix('Main');
    this.baseLogger = baseLogger;

    // The HTTP client used for every request.  A login builds a new client and swaps it in, rather
    // than logging in on this one: a worker may still be mid-request on the old session, and the
    // response it receives must not overwrite the new session's cookies.
    this.client = null;
    this.credentials = this.options.credentials;
    this.session = this.options.session;

    // Read when the run starts, so that a mistake in it ends the run with its message.
    this.loginEnvironment = null;

    this.componentData = {};
    this.componentCount = 0;

    // Pages that exhausted their retries.  A run that skipped pages has produced incomplete
    // output, which the exit code has to say.
    this.failedUrls = [];

    // Human-authored prose TailwindPlus ships alongside the components.  Kept beside the
    // component tree rather than on its nodes, so the tree stays a pure name-keyed tree.
    // Subcategories are keyed by the dotted "product.category.subcategory" path.
    this.descriptions = { products: {}, subcategories: {} };

    // Components actually downloaded.  Set when the output metadata is built.
    this.capturedComponentCount = null;

    // Set when the output directory holds an earlier download that is to be overwritten.
    this.replaceOutputDir = false;

    // Set when the download is also in the current directory, where it was saved before v5.
    this.inCurrentDirectory = false;

    this.urls = [];
    this.urlCount = 0;
    this.jobQueue = [];
    this.currentFormat = null;

    // The account-level format in effect when the run started.  The site persists the format
    // server-side, so it is restored when the format passes finish.
    this.initialFormat = null;

    // The format the account is on, as far as the site has confirmed.  Unlike `currentFormat`, it
    // does not change until the site accepts a format change.
    this.accountFormat = null;

    // Mid-run re-authentication state.  `sessionGeneration` increments on each successful
    // re-login; `_reauthPromise` single-flights concurrent re-auth attempts so a burst of
    // simultaneous session expiries across workers triggers exactly one login.
    this.sessionGeneration = 0;
    this._reauthPromise = null;

    // Why the session could not be restored, once that has happened.  Nothing logs in again after
    // that: the credentials that failed would fail again, and every attempt counts against the
    // site's login limit.
    this.sessionLost = null;

    // Set when an interrupt is received.  Workers stop taking jobs and the format loop stops
    // advancing, so the run unwinds through its normal teardown instead of being killed.
    this.interrupted = false;
  }

  _elapsedSecondsSinceStart() {
    return ((new Date() - this.startTime) / 1000).toFixed(1);
  }

  async start() {
    // Exiting from the `catch` would skip the `finally` below, leaving the account on the last
    // format and the log file unflushed.  Record the outcome, tear down, then exit.
    let succeeded = false;
    let exitCode = 0;

    const stopListening = this._listenForInterrupt();

    try {
      await this._checkOutputExists();
      await this._initializeSession();
      this._stopIfInterrupted();

      const discovery = await this._discoverUrls();
      this.urls = discovery.urls;
      this.urlCount = discovery.urlCount;
      this.componentCount = discovery.componentCount;
      this._stopIfInterrupted();

      const initialFormat = await this._detectFormat();
      this._stopIfInterrupted();
      this.initialFormat = initialFormat;
      this.accountFormat = initialFormat;
      const formats = this._generateFormats(this.initialFormat);

      this._showStartMessage();
      await this._processFormats(formats);

      // An interrupted run holds only the formats it got through, so writing would produce output
      // that looks complete but is not.
      if (this.interrupted) {
        this.logger.warn('Interrupted before the download finished; no output written');
        exitCode = INTERRUPT_EXIT_CODE;
      } else {
        if (this.options.outputFormat === 'dir') {
          this._processResultsAndWriteDirectory();
        } else {
          this._processResultsAndWriteOutput();
        }

        succeeded = true;

        // The output is written either way -- a partial catalogue is still worth keeping -- but a
        // run that skipped pages has not done what was asked, and must not report success.
        if (this.failedUrls.length > 0) {
          this.logger.error(`${this.failedUrls.length} page(s) could not be downloaded; the output is incomplete:`);
          for (const url of this.failedUrls) {
            this.logger.error(`  ${url}`);
          }
          exitCode = INCOMPLETE_EXIT_CODE;
        }
      }
    } catch (error) {
      // Logged here rather than after teardown, which closes the logger.  An unexpected error is
      // recorded before rethrowing, so `--log` captures why the run died; the rethrow still
      // reaches the top-level handler, which reports it on the console and sets the exit code.
      if (error instanceof InterruptedError) {
        this.logger.warn(error.message);
        exitCode = INTERRUPT_EXIT_CODE;
      } else if (error instanceof DownloaderError) {
        this.logger.error(error.message);
        this.logger.error('Exiting');
        exitCode = this.interrupted ? INTERRUPT_EXIT_CODE : 1;
      } else {
        this.logger.error(`Unexpected error: ${error.stack || error.message}`);
        throw error;
      }
    } finally {
      stopListening();
      await this.stop({ completed: succeeded });
    }

    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  }

  /**
   * Stops the run when an interrupt arrived during one of the steps before the download.  Those
   * steps do not check for one themselves, and each can take seconds.
   *
   * @throws {InterruptedError} When an interrupt has been received
   */
  _stopIfInterrupted() {
    if (this.interrupted) {
      throw new InterruptedError();
    }
  }

  /**
   * Prompts on the terminal.  A terminal prompt reads Ctrl-C itself, so no signal is raised for it;
   * it is recorded here as the interrupt it is.
   *
   * @param {Object} options - Options for `read`
   * @returns {Promise<string>} The answer
   * @throws {InterruptedError} When interrupted, before or during the prompt
   * @throws {DownloaderError} When the input ends without an answer
   */
  async _prompt(options) {
    this._stopIfInterrupted();

    // `read` never settles when the input ends, as Ctrl-D makes it, and with nothing left to wait for
    // the process would exit 0.  Reading an answer pauses the input as well, but has settled by the
    // time the check runs.
    let onPause;
    const inputEnded = new Promise((_resolve, reject) => {
      onPause = () => setImmediate(() => reject(new DownloaderError('Input ended before the prompt was answered')));
      process.stdin.once('pause', onPause);
    });

    let answer;
    try {
      answer = await Promise.race([read(options), inputEnded]);
    } catch (error) {
      if (error.message !== 'canceled') {
        throw error;
      }
      this.interrupted = true;
    } finally {
      process.stdin.off('pause', onPause);
    }

    this._stopIfInterrupted();
    return answer;
  }

  /**
   * Handles an interrupt by asking the run to wind itself down, rather than tearing down from
   * inside the signal handler.  Teardown from a handler would race the workers still making
   * requests, and would then run a second time when `start()` reaches its `finally`.
   *
   * A second interrupt exits at once: the orderly path waits for in-flight work and restores the
   * account format, and someone pressing Ctrl-C twice is asking not to wait for that.
   *
   * @returns {Function} Removes the listeners; call it once the run is unwinding
   */
  _listenForInterrupt() {
    const onInterrupt = (signal) => {
      if (this.interrupted) {
        // No teardown here: the log may lose its tail, which is the cost of being asked to stop now.
        this.logger.warn(`Received ${signal} again — exiting immediately`);
        process.exit(INTERRUPT_EXIT_CODE);
      }

      this.interrupted = true;
      this.logger.warn(`Received ${signal} — finishing in-flight work, then shutting down`);
      this.logger.warn('Press again to exit immediately');
    };

    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onInterrupt);

    return () => {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onInterrupt);
    };
  }

  /**
   * Prepares the run's HTTP client and session: restores the saved session when there is one, and
   * logs in when it is missing or no longer valid.
   *
   * @throws {DownloaderError} When login is needed and fails
   */
  async _initializeSession() {
    this.loginEnvironment = readLoginEnvironment(process.env);

    const { cookies, skipped, problem } = readSessionFile(this.session);
    redactor.addCookies(cookies);
    if (problem) {
      this.logger.debug(`No session restored: ${problem}`);
    } else {
      this.logger.debug(`Loaded ${cookies.length} cookie(s) from saved session, skipped ${skipped} unusable`);

      const permissionProblem = restrictSessionFile(this.session);
      if (permissionProblem) {
        this.logger.warn(`Could not restrict the session file to its owner: ${permissionProblem}`);
      }
    }

    this.client = new HttpClient({ timeout: CONFIG.timeout, jar: new CookieJar(cookies) });

    if (await this._validateSession(this.client)) {
      this.logger.debug('Using existing valid session');
      return;
    }

    this._stopIfInterrupted();
    this.logger.debug('Authentication required');
    await this._login();
  }

  /**
   * Validates whether a client's session is authenticated with TailwindPlus, by reading the auth
   * state from the Inertia data-page JSON in the server-rendered response.  The session can
   * eventually expire, depending on TailwindPlus policy, and is then reported invalid.
   *
   * @param {HttpClient} client - Client whose session is checked
   * @returns {Promise<boolean>} True if session is valid (user is logged in)
   * @throws {DownloaderError} When the request fails, or the site answers with an error, since
   *   neither says anything about the session
   */
  async _validateSession(client) {
    this.logger.debug('Validating session');

    const response = await client.get(CONFIG.urls.plus);

    // An expired session redirects to the login page, which carries no authenticated user.
    const loginRedirect = isLoginUrl(response.url);
    if (!loginRedirect && !response.ok) {
      throw new DownloaderError(`Request to ${CONFIG.urls.plus} failed with HTTP ${response.status}`);
    }

    const pageData = loginRedirect ? null : parseDataPageFromHtml(response.text);

    const isAuthenticated = Boolean(pageData?.props?.auth?.user);
    this.logger.debug(`Session validation result: ${isAuthenticated ? 'valid' : 'invalid'}`);

    return isAuthenticated;
  }

  /**
   * Performs complete login flow for TailwindPlus authentication.
   * Obtains credentials, submits the login form, verifies the new session and saves it.
   * If the credentials do not work (typo, password change, etc.) they are prompted for again.
   * If the user provided credentials via a prompt, offer to save (update) the credentials file.
   * Storing credentials is a convenience, and not required.
   *
   * @param {Object} [options] - Login options
   * @param {boolean} [options.offerSave=true] - Whether prompted credentials may be saved
   * @throws {DownloaderError} When login fails or the user cancels
   */
  async _login({ offerSave = true } = {}) {
    this.logger.debug('Logging in');

    // Mutable, since it could be invalid (if a typo) and re-prompted during flow.
    let credentials = await this._obtainCredentials();

    while (true) {
      // A new client for each attempt, so neither a rejected attempt nor the expired session
      // carries cookies into the next.
      const client = new HttpClient({ timeout: CONFIG.timeout });
      const rejection = await this._submitLogin(client, credentials);
      redactor.addCookies(client.jar.toJSON());

      if (!rejection) {
        await this._verifyNewSession(client);
        this.logger.debug('Login successful');

        // The file only spares the next run a login, so failing to write it does not fail this one.
        try {
          writeSessionFile(this.session, client.jar.toJSON());
          this.logger.debug(`Session saved to ${this.session}`);
        } catch (error) {
          this.logger.warn(`${error.message}.  The next run will log in again.`);
        }

        this.client = client;
        break;
      }

      this.logger.error(`Login failed: ${rejection}`);

      if (!process.stdin.isTTY) {
        throw new DownloaderError(`Login failed: ${rejection} Cannot prompt for new credentials in non-interactive mode.`);
      }
      const answer = (await this._prompt({ prompt: 'Try again with new credentials? [Y/n]: ' })).toLowerCase();
      if (answer === 'n' || answer === 'no') {
        throw new DownloaderError('User aborted after failed login attempt.');
      }
      credentials = await this._promptCredentials();
    }

    // Only save if credentials came from user input (never when silently re-authenticating)
    if (offerSave && credentials.source === CREDENTIAL_SOURCES.prompt) {
      await this._trySaveCredentials(credentials);
    }
  }

  /**
   * Checks that an accepted login produced a session the site recognises.
   *
   * A session the site does not recognise means the login cannot work, so it is fatal.  A check
   * that could not be made, because the site answered with an error, is not: the login was
   * accepted, and a session that turns out to be unusable is caught by the next page read.
   *
   * @param {HttpClient} client - Client holding the new session
   * @throws {DownloaderError} When the site does not recognise the session
   */
  async _verifyNewSession(client) {
    let valid;
    try {
      valid = await this._validateSession(client);
    } catch (error) {
      this.logger.warn(`Could not verify the new session: ${error.message}`);
      return;
    }

    if (!valid) {
      throw new DownloaderError('Login was accepted, but the session it created is not authenticated');
    }
  }

  /**
   * Submits the login form as the site's own page does, through a client with no session.
   *
   * The form posts the credentials with the XSRF token from the login page's cookies.  The site
   * answers with a redirect either way: back to the page loaded before when it rejects the credentials,
   * with the reason flashed into the session for the next page load, and anywhere else when it
   * accepts them.
   *
   * A proxy that puts the real credentials into the login request may refuse to pass on a GET of the
   * same address, since a GET has no body to put them in.  The password reset page is the one other
   * page that gives a visitor an XSRF token, so it can be loaded instead of the login page.  Nothing
   * is submitted to it.
   *
   * @param {HttpClient} client - Client to log in; it holds the session afterwards
   * @param {{email: string, password: string}} credentials - Credentials to submit
   * @returns {Promise<string|null>} Why the site rejected the credentials, or null when it
   *   accepted them
   * @throws {DownloaderError} When the login page cannot be loaded, or the site answers the form
   *   with anything but a redirect
   */
  async _submitLogin(client, { email, password }) {
    const loginUrl = CONFIG.urls.login;
    const { remember, tokenFromResetPage } = this.loginEnvironment;
    const [tokenPageName, tokenPageUrl] = tokenFromResetPage
      ? ['Password reset page', CONFIG.urls.passwordReset]
      : ['Login page', loginUrl];

    // Loading a page first is what creates the session and the XSRF token the post needs.
    const tokenPage = await client.get(tokenPageUrl);
    this.logger.debug(`${tokenPageName}: HTTP ${tokenPage.status}`);
    if (!tokenPage.ok) {
      throw new DownloaderError(`${tokenPageName} returned HTTP ${tokenPage.status}`);
    }

    // Checks that nothing between loading the credentials and building the request has altered them.
    // They are redacted everywhere, so the log would not show it otherwise.
    const body = JSON.stringify({ email, password, remember });
    this.logger.debug(`Login request: ${redactor.compareCredentials(JSON.parse(body))}`);

    const response = await client.send('POST', loginUrl, {
      headers: {
        'content-type': 'application/json',
        accept: 'text/html',
        'x-xsrf-token': xsrfHeader(client, loginUrl)
      },
      body
    });

    let target = null;
    if (response.location) {
      try {
        target = new URL(response.location, loginUrl).href;
      } catch {
        throw new DownloaderError(`Login form redirected to an invalid URL: ${response.location}`);
      }
    }
    this.logger.debug(`Login form: HTTP ${response.status}${target ? `, redirected to ${target}` : ''}`);

    if (!REDIRECT_STATUSES.has(response.status) || !target) {
      throw new DownloaderError(`Login form returned HTTP ${response.status}`);
    }

    // The site sends a rejected login back to the last page the session loaded.
    if (!isLoginUrl(target) && target !== tokenPageUrl) {
      return null;
    }

    return this._readRejection(client, tokenPageUrl);
  }

  /**
   * Reads why the site rejected a login.  The reason is flashed into the session, so it appears on
   * the next page loaded.
   *
   * @param {HttpClient} client - Client whose login was rejected
   * @param {string} pageUrl - Page to read it from
   * @returns {Promise<string>} The reason, or why it could not be read
   */
  async _readRejection(client, pageUrl) {
    let errorsPage;
    try {
      errorsPage = await client.get(pageUrl);
    } catch (error) {
      return `the reason could not be read (${error.message}).`;
    }
    if (!errorsPage.ok) {
      return `the reason could not be read (HTTP ${errorsPage.status}).`;
    }
    const errors = parseDataPageFromHtml(errorsPage.text)?.props?.errors ?? {};
    const reasons = Object.values(errors).flat().filter(reason => typeof reason === 'string');

    return reasons.length > 0 ? reasons.join(' ') : 'the site gave no reason.';
  }

  /**
   * Obtains login credentials from the environment, the credentials file or a user prompt, in that
   * order
   *
   * @returns {Promise<{email: string, password: string, source: string}>} Credentials object with source indicator
   */
  async _obtainCredentials() {
    const fromEnvironment = this.loginEnvironment.credentials;
    if (fromEnvironment) {
      redactor.addCredentials(fromEnvironment);
      this.logger.debug('Credentials loaded from the environment');
      return fromEnvironment;
    }

    let credentials = this._tryLoadCredentials(this.credentials);
    if (!credentials) {
      if (!process.stdin.isTTY) {
        throw new DownloaderError(
          `No credentials found. Provide a credentials file (${this.credentials}), set TAILWINDPLUS_EMAIL and TAILWINDPLUS_PASSWORD, or run interactively.`
        );
      }
      credentials = await this._promptCredentials();
    }

    return credentials;
  }

  _tryLoadCredentials(path) {
    try {
      const credentials = JSON.parse(fs.readFileSync(path, 'utf8'));
      if (typeof credentials?.email !== 'string' || typeof credentials.password !== 'string') {
        this.logger.debug(`Failed credentials load: no email and password in ${path}`);
        return null;
      }
      const loaded = { email: credentials.email, password: credentials.password, source: CREDENTIAL_SOURCES.file };
      redactor.addCredentials(loaded);
      this.logger.debug(`Credentials loaded from: ${path}`);
      return loaded;
    } catch (error) {
      this.logger.debug(`Failed credentials load: ${jsonFileProblem(error)}`);
      return null;
    }
  }

  async _promptCredentials() {
    this.logger.info('\nTailwindPlus login required.');
    const email = await this._prompt({ prompt: 'Email: ' });
    const password = await this._prompt({ prompt: 'Password: ', silent: true, replace: '*' });
    const entered = { email: email.trim(), password: password.trim(), source: CREDENTIAL_SOURCES.prompt };
    redactor.addCredentials(entered);
    return entered;
  }

  async _checkOutputExists() {
    // Replaced without asking, because the previous download is kept.
    if (this.options.keepPrevious) return;

    const output = this.options.output;
    const isDir = this.options.outputFormat === 'dir';
    const kind = isDir ? 'directory' : 'file';

    if (!fs.existsSync(output)) return;

    // For directories, only warn if non-empty (empty dir has no data to lose)
    if (isDir && fs.readdirSync(output).length === 0) return;

    if (this.options.overwrite) {
      process.stderr.write(`Output ${kind} exists: ${output} — overwriting.\n`);
      this.logger.warn(`Output ${kind} exists: ${output} — overwriting.`);
    } else {
      // Non-interactive stdin (piped/CI): abort rather than hang
      if (!process.stdin.isTTY) {
        throw new DownloaderError(
          `Output ${kind} already exists: ${output}. Use --overwrite to overwrite.`
        );
      }

      process.stderr.write(`\nOutput ${kind} exists: ${output}\n`);
      process.stderr.write('Overwrite?  Will result in data loss.\n');
      const answer = await this._prompt({ prompt: '> NO/yes  (type `yes`): ' });
      if (answer.trim() !== 'yes') {
        throw new DownloaderError('Aborted.');
      }
      this.logger.warn(`Output ${kind} exists: ${output} — overwriting.`);
    }

    // A JSON file is replaced by writing it.  A directory is deleted first, so no file from the
    // previous download is left in it, but only once there is a download to replace it with.
    this.replaceOutputDir = isDir;
  }

  async _trySaveCredentials(credentials) {
    if (!process.stdin.isTTY) return;

    const save = await this._prompt({ prompt: `\nSave credentials to file '${path.resolve(this.credentials)}'? (WARNING: Security risk) [y/N]: ` });
    if (save.toLowerCase().startsWith('y')) {
      const { email, password } = credentials;
      try {
        // The mode applies only to a file this creates, so an existing one is restricted as well.
        fs.writeFileSync(this.credentials, JSON.stringify({ email, password }, null, 2), { mode: 0o600 });
        fs.chmodSync(this.credentials, 0o600);
        this.logger.info(`Credentials saved to ${this.credentials}`);
      } catch (error) {
        this.logger.warn(`Could not save the credentials to ${this.credentials}: ${error.message}`);
      }
    }
  }

  _processDiscoveredSubcategory(subcategory, debugUrlFilter) {
    if (!subcategory?.name || !subcategory.url || !subcategory.components) {
      return null;
    }

    const debugUrlFilterDisabled = debugUrlFilter.size === 0;
    if (debugUrlFilterDisabled || debugUrlFilter.has(subcategory.url)) {
      const match = subcategory.components.match(/^(?<componentCount>\d+)/);
      const componentCount = parseInt(match?.groups?.componentCount, 10) || 0;
      return { url: subcategory.url, componentCount };
    }

    return null;
  }

  /**
   * Discovers all component URLs by extracting from the data on the "main" TailwindPlus page
   * Extracts page data from data-page attribute and processes subcategories
   * Each subcategory object has a `name`, `url` and `components` (simple string, e.g., "12 components")
   *
   * @returns {Promise<{urls: string[], urlCount: number, componentCount: number}>} Discovery results
   * @throws {DownloaderError} When page data extraction fails or no products found
   */
  async _discoverUrls() {
    const url = CONFIG.urls.discovery;

    this.logger.debug(`Discovering component URLs from: ${url}`);

    const debugUrlFilter = this._initializeDebugFilter();

    // The product list is server-rendered into the page, so it is read rather than waited for.
    const response = await this.client.get(url);
    if (!response.ok) {
      throw new DownloaderError(`Request to ${url} failed with HTTP ${response.status}`);
    }

    const pageData = parseDataPageFromHtml(response.text);
    const products = pageData?.props?.products;
    if (!Array.isArray(products) || products.length === 0) {
      throw new DownloaderError(`No product data found on ${url}`);
    }

    // Product descriptions exist only here, on the discovery page; the component pages
    // carry a product object with just a name and URL.
    for (const product of products) {
      this.descriptions.products[product.name] = {
        description: product.description,
        pricing_description: product.pricing_description
      };
    }

    // Extract URLs from page data
    const subcategories = products.flatMap(p => p.categories?.flatMap(c => c.subcategories || []) || []);

    const urls = [];
    let totalComponentCount = 0;

    for (const subcategory of subcategories) {
      const subcategoryData = this._processDiscoveredSubcategory(subcategory, debugUrlFilter);
      if (subcategoryData) {
        urls.push(subcategoryData.url);
        totalComponentCount += subcategoryData.componentCount;
      }
    }

    this.logger.debug(`Discovered ${urls.length} component URLs with a total of ${totalComponentCount} individual components.`);
    return { urls, urlCount: urls.length, componentCount: totalComponentCount };
  }

  _initializeDebugFilter() {
    const urlFile = this.options.debugUrlFile;
    if (urlFile) {
      if (!fs.existsSync(urlFile)) {
        throw new DownloaderError(`URL file not found at: ${urlFile}`);
      }
      const urls = fs.readFileSync(urlFile, 'utf8').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));

      // An empty set means "no filtering" downstream, which would silently download every
      // component instead of the requested subset.  Refuse, as for a missing file.
      if (urls.length === 0) {
        throw new DownloaderError(`URL file contains no URLs: ${urlFile}`);
      }

      this.logger.info(`URL file mode enabled. Filtering by ${urls.length} URL(s) from: ${urlFile}`);
      return new Set(urls);
    }
    return new Set();
  }

  /**
   * Re-authenticates after a mid-run session expiry, coordinating concurrent workers.
   *
   * Single-flight: the first caller performs the login while any others await the same attempt.
   * `observedGeneration` is the session generation the caller saw before its failed request; if
   * the session was already refreshed since (another worker won the race), this returns
   * immediately so the caller simply retries.  A failed login is fatal and re-thrown as a
   * SessionError so the run aborts loudly instead of looping.
   *
   * @param {number} observedGeneration - Session generation observed before the failed request
   * @throws {SessionError} When re-authentication fails (e.g. credentials no longer valid)
   */
  _reauthenticate(observedGeneration) {
    if (this.sessionLost) {
      return Promise.reject(new SessionError(this.sessionLost));
    }
    if (this.sessionGeneration > observedGeneration) {
      return Promise.resolve();  // Another worker already refreshed the session; just retry.
    }
    if (!this._reauthPromise) {
      this._reauthPromise = (async () => {
        this.logger.warn('Session expired mid-run; re-authenticating with stored credentials');
        try {
          await this._login({ offerSave: false });
        } catch (error) {
          throw this._loseSession(`Re-authentication failed: ${error.message}`);
        }
        this.sessionGeneration++;
        this.logger.info('Re-authentication succeeded; resuming download');
      })().finally(() => {
        this._reauthPromise = null;
      });
    }
    return this._reauthPromise;
  }

  /**
   * Records that the session cannot be restored, which stops the workers taking further pages and
   * every later attempt to log in.
   *
   * @param {string} message - Why the session cannot be restored
   * @returns {SessionError} The error to throw
   */
  _loseSession(message) {
    this.sessionLost = message;
    return new SessionError(message);
  }

  /**
   * Fetches a page with a plain authenticated GET (no browser page) and returns its parsed
   * Inertia data-page object.  The format is an account-level server-side setting which a GET
   * cannot disturb, so concurrent reads are safe.
   *
   * On a mid-run session expiry (login redirect, or an unauthenticated data-page) it
   * re-authenticates and retries rather than failing, up to `CONFIG.reauthAttempts` times.  A
   * SessionError escapes only when the session cannot be restored.
   *
   * @param {string} url - Page URL to fetch
   * @returns {Promise<Object>} Parsed data-page object
   * @throws {SessionError} When re-authentication cannot restore a valid session
   * @throws {DownloaderError} When the request fails with a non-2xx status (retryable)
   */
  async _fetchPageData(url) {
    for (let sessionAttempt = 0; ; sessionAttempt++) {
      const observedGeneration = this.sessionGeneration;
      const response = await this.client.get(url);

      // A non-2xx that is not a login redirect is a transient/server problem, not a session
      // problem: surface it as retryable so the normal job retry handles it.
      const loginRedirect = isLoginUrl(response.url);
      if (!loginRedirect && !response.ok) {
        throw new DownloaderError(`Request to ${url} failed with HTTP ${response.status}`);
      }

      const pageData = loginRedirect ? null : parseDataPageFromHtml(response.text);
      if (pageData?.props?.auth?.user) {
        return pageData;
      }

      // The response is unauthenticated: the session died.  Re-authenticate and retry.
      if (sessionAttempt >= CONFIG.reauthAttempts) {
        throw this._loseSession(`Session still invalid for ${url} after ${sessionAttempt} re-auth attempt(s)`);
      }
      this.logger.warn(`Session expired fetching ${url}; re-authenticating (attempt ${sessionAttempt + 1}/${CONFIG.reauthAttempts})`);
      await this._reauthenticate(observedGeneration);
    }
  }

  /**
   * Detects the account's current format (e.g., html-v3-system) by fetching a probe page and
   * reading the format from its page data.
   *
   * @returns {Promise<Format>} Detected format object
   * @throws {DownloaderError} When no URLs available or format detection fails
   */
  async _detectFormat() {
    if (this.urls.length === 0) {
      throw new DownloaderError('No URLs available to detect current format');
    }

    // The rendered format is in the page data, so it is read rather than taken off the controls.
    const probeUrl = this._formatProbeUrl();
    const pageData = await this._fetchPageData(probeUrl);
    const snippet = pageData.props?.subcategory?.components?.find(component => component.snippet)?.snippet;
    if (!snippet) {
      throw new DownloaderError(`No component data found on ${probeUrl}`);
    }

    // A mode-less page cannot show the account's mode, and a null mode would generate a fourth,
    // invalid mode to download.  Fall back to the first configured mode.
    let mode = snippet.mode;
    if (mode === null) {
      mode = CONFIG.download.modes[0];
      this.logger.debug(`No mode on ${probeUrl}; assuming ${mode}`);
    }

    const detectedFormat = new Format(snippet.name, snippet.version, mode);
    this.logger.debug(`Detected format: ${detectedFormat}`);

    return detectedFormat;
  }

  /**
   * Generates all possible format combinations using ReflectingArray for efficient iteration
   * @param {Object} startFormat - Starting format to prioritize (e.g., the currently set format for the user account)
   * @returns {Array} Array of format objects with framework, version, and mode
   */
  _generateFormats(startFormat = new Format('react', 3, 'system')) {
    this.logger.debug(`Generating formats starting with: ${startFormat}`);
    const { framework: startFramework, version: startVersion, mode: startMode } = startFormat;

    // Setup the formats from the startFormat, then the remaining
    const frameworks = new ReflectingArray(startFramework, ...CONFIG.download.frameworks.filter(f => f !== startFramework));
    const versions = new ReflectingArray(startVersion, ...CONFIG.download.versions.filter(v => v !== startVersion));
    const modes = new ReflectingArray(startMode, ...CONFIG.download.modes.filter(m => m !== startMode));

    // Allows single element permutation, similar to Gray Code
    const formats = [];
    for (const framework of frameworks) {
      for (const version of versions) {
        for (const mode of modes) {
          formats.push(new Format(framework, version, mode));
        }
      }
    }
    return formats;
  }

  _showStartMessage() {
    if (this.options.debugShortTest) {
      this.logger.info(`Short test mode: Limiting to 2 URLs.`);
    }

    this.logger.info(`Starting download to ${this.options.keepPrevious ? CONFIG.output : this.options.output} with ${this.options.workers} workers`);
  }

  /**
   * Processes multiple formats by coordinating worker pool and job queue
   * Creates workers, manages job distribution, and handles format switching
   *
   * The job "queue" is just an array.  Each format is downloaded by using the collection of
   * discovered URLs (which must be downloaded for each format) to generate a job for each URL.  The
   * jobs are pushed onto the job queue array.  Each Worker reads from the queue array until there
   * are no jobs left remaining.  When all workers stop (i.e., no jobs remain) the next format is
   * set, the job queue re-populated, workers started, and URLs downloaded "again".  The format is a
   * persisted server-side user account-level setting, and so all URLs must be downloaded in the
   * current format before the format may be changed.  Because the setting persists beyond the run,
   * the format the account started on is restored once the passes finish.
   *
   * eCommerce pages are the exception: they have no mode controls and render identically in every
   * mode, so they are queued once per framework/version rather than once per format.
   *
   * @param {string[]} formats - Array of format identifiers to process
   * @throws {DownloaderError} When worker creation fails or format processing fails
   */
  async _processFormats(formats) {
    this.logger.debug(`Processing ${formats.length} formats`);

    const numberOfWorkers = Math.min(this.options.workers, this.urls.length);
    const workers = [];

    this.logger.debug(`Creating ${numberOfWorkers} workers`);
    for (let i = 0; i < numberOfWorkers; i++) {
      const worker = new Worker(i + 1, this, this.baseLogger);
      workers.push(worker);
    }

    // eCommerce pages render the same content in every mode, so only the first mode pass of
    // each framework/version needs them.  The remaining two passes skip those URLs entirely.
    const eCommerceDownloadedFor = new Set();

    // Authenticated mode: iterate through formats, setting account-level format.  The format the
    // account started on is restored in a `finally`, so a pass that throws partway does not strand
    // the account on the format it stopped on.
    try {
      for (const format of formats) {
        this.logger.info(`Starting download for format: ${format}`);

        // Workers reference this to sanity check data
        this.currentFormat = format;

        await this._setFormat(format);

        const frameworkVersion = `${format.framework}-v${format.version}`;
        const includeEcommerce = !eCommerceDownloadedFor.has(frameworkVersion);

        this._populateJobQueue({ includeEcommerce });

        // Run workers
        const failedBeforePass = this.failedUrls.length;
        // Every worker is waited for, even after one fails: a failure ends the pass, and the format
        // must not change while a worker is still reading a page.
        const outcomes = await Promise.allSettled(workers.map(worker => worker.start()));
        await Promise.all(workers.map(worker => worker.stop()));
        const failure = outcomes.find(outcome => outcome.status === 'rejected');
        if (failure) {
          throw failure.reason;
        }

        // Recorded after the pass, and only when its eCommerce pages actually downloaded.  Marking
        // beforehand would retire the framework and version on a pass that failed, leaving the two
        // later passes for the same pair -- which would have fetched the identical content -- to
        // skip it.
        const failedThisPass = this.failedUrls.slice(failedBeforePass);
        if (includeEcommerce && !failedThisPass.some(isEcommerceUrl)) {
          eCommerceDownloadedFor.add(frameworkVersion);
        }

        this.logger.info(`Downloaded format: ${format}`);

        if (this.interrupted) {
          break;
        }
      }
    } finally {
      await this._restoreInitialFormat();
    }

    this.logger.debug('All formats downloaded');
  }

  /**
   * A URL to read the account format from and verify it against.
   *
   * eCommerce components carry no mode, so a page that has one is preferred.  A run filtered to
   * eCommerce URLs alone has nowhere to read a mode from, and falls back to the first URL.
   *
   * @returns {string} URL to probe
   */
  _formatProbeUrl() {
    return this.urls.find(url => !isEcommerceUrl(url)) || this.urls[0];
  }

  /**
   * Sets the account-level format.
   *
   * The site takes the format directly, so no page is opened and no controls are driven.  This is
   * why the run's URLs need not include one that carries format controls, and why an eCommerce URL
   * may appear anywhere in a URL file.
   *
   * @param {Format} targetFormat - Target format
   * @throws {DownloaderError} When the request is rejected, or the format did not persist
   */
  async _setFormat(targetFormat) {
    this.logger.debug(`Setting format: ${targetFormat}`);

    try {
      await this._putFormat(targetFormat);

      // Verify it persisted server-side rather than trusting the response: a fresh GET must
      // render every component in the target format.
      const probeUrl = this._formatProbeUrl();
      const verifyData = await this._fetchPageData(probeUrl);
      subcategoryOfRequiredFormat(verifyData, probeUrl, targetFormat);

      this.logger.debug(`Set format: ${targetFormat}`);
    } catch (error) {
      throw new DownloaderError(`Failed to set format. ${error.message}`);
    }
  }

  /**
   * Sends the format change, re-authenticating when the session has ended.
   *
   * A request without a live session is redirected to the login page, whether or not it carries
   * the XSRF header, and the redirect is not an error status.  Taken at face value it would read as
   * success, and the check that follows would then fail on the unchanged format.
   *
   * @param {Format} targetFormat - Target format
   * @throws {SessionError} When re-authentication cannot restore a valid session
   * @throws {DownloaderError} When the request is rejected
   */
  async _putFormat(targetFormat) {
    for (let sessionAttempt = 0; ; sessionAttempt++) {
      const observedGeneration = this.sessionGeneration;
      const response = await putSnippetLanguage(this.client, { snippet_lang: targetFormat.toString() });

      const sessionEnded = REDIRECT_STATUSES.has(response.status) && response.location &&
        isLoginUrl(new URL(response.location, CONFIG.urls.language).href);
      if (!sessionEnded) {
        this.accountFormat = targetFormat;
        return;
      }

      if (sessionAttempt >= CONFIG.reauthAttempts) {
        throw this._loseSession(`Session still invalid for the format change after ${sessionAttempt} re-auth attempt(s)`);
      }
      this.logger.warn(`Session expired setting format ${targetFormat}; re-authenticating (attempt ${sessionAttempt + 1}/${CONFIG.reauthAttempts})`);
      await this._reauthenticate(observedGeneration);
    }
  }

  /**
   * Restores the account-level format captured at the start of the run.
   *
   * This is attempted even when the session could not be restored, since the one in hand may still
   * work: a single page served without a user, followed by a login that failed, also ends a run.
   * Nothing logs in again for it.
   *
   * A failed restore is logged and swallowed.  It must not fail an otherwise successful run, nor
   * replace the error that ended a failed one.
   */
  async _restoreInitialFormat() {
    // A run that aborted before detection never changed the account format.
    if (!this.initialFormat) {
      return;
    }

    this.logger.info(`Restoring initial format: ${this.initialFormat}`);

    try {
      await this._setFormat(this.initialFormat);
    } catch (error) {
      // The site can accept the change and the check that follows still fail.
      const outcome = this.accountFormat.toString() === this.initialFormat.toString()
        ? `Could not confirm that the account is back on its initial format ${this.initialFormat}`
        : `Failed to restore initial format ${this.initialFormat}; the account is left on ${this.accountFormat}`;
      this.logger.warn(`${outcome}. ${error.message}`);
    }
  }

  /**
   * Populates the job queue with one job per discovered URL.
   *
   * @param {Object} [options] - Queue population options
   * @param {boolean} [options.includeEcommerce=true] - When false, drop eCommerce URLs from the
   *   queue because this pass would re-download content already captured for the same
   *   framework and version
   */
  _populateJobQueue({ includeEcommerce = true } = {}) {
    this.logger.debug('Populating job queue from discovered URLs');

    let urlsToProcess = [...this.urls];

    if (this.options.debugShortTest) {
      urlsToProcess = urlsToProcess.slice(0, 2);
    }

    if (!includeEcommerce) {
      const nonEcommerceUrls = urlsToProcess.filter(url => !isEcommerceUrl(url));
      const skippedCount = urlsToProcess.length - nonEcommerceUrls.length;
      if (skippedCount > 0) {
        this.logger.debug(`Skipping ${skippedCount} eCommerce URL(s) already downloaded for this framework and version`);
      }
      urlsToProcess = nonEcommerceUrls;
    }

    // Transform the list of URLs to a list of jobs
    this.jobQueue = urlsToProcess.map(url => ({
      url,
      status: 'pending',
      retryCount: 0
    }));

    this.logger.debug(`Populated job queue with ${this.jobQueue.length} jobs for current format`);
  }

  /**
   * Records a subcategory's prose, keyed by its dotted "product.category.subcategory" path.
   *
   * Called by workers as they extract each page.  The prose does not vary with the snippet
   * format, so every format pass over a page records the same values: writes are idempotent
   * and last-writer-wins is correct.  A single synchronous assignment also means concurrent
   * workers cannot interleave a partial write.
   *
   * @param {string} product - Product name, e.g. "Marketing"
   * @param {string} category - Category name, e.g. "Page Sections"
   * @param {Object} subcategory - Subcategory object from the page data (`name`, `description`, `introduction`)
   */
  _recordSubcategoryDescription(product, category, subcategory) {
    const subcategoryPath = `${product}.${category}.${subcategory.name}`;
    this.descriptions.subcategories[subcategoryPath] = {
      description: subcategory.description,
      introduction: subcategory.introduction
    };
  }

  _mergeComponentData(target, source) {
    for (const [key, value] of Object.entries(source)) {
      if (value && typeof value === 'object') {
        if (Array.isArray(value.snippets)) {
          // This is a component - merge snippets
          if (!target[key]) {
            target[key] = { name: value.name, snippets: [] };
          }
          target[key].snippets = target[key].snippets.concat(value.snippets);
        } else {
          // This is a product / category / subcategory - recurse
          if (!target[key]) {
            target[key] = {};
          }
          this._mergeComponentData(target[key], value);
        }
      }
    }
  }

  _processJobResult(job) {
    if (job.status === 'completed' && job.data) {
      const componentCount = this._countComponents(job.data);
      this.logger.debug(`Processed ${this.currentFormat} for ${job.url} (${componentCount} components)`);

      this._mergeComponentData(this.componentData, job.data);

    } else if (job.status === 'failed') {
      // The worker that ran the job already reported the failure, under its own log prefix.
      // Report only what is decided here: whether the job is retried.

      // Re-queue failed job as pending, for retry, if under the retry limit.  This is the only
      // retry the user chooses; re-authentication attempts bound a session loop and stay internal.
      if (retryDecision(job.retryCount, this.options.retries) === 'retry') {
        job.retryCount++;
        job.status = 'pending';
        this.jobQueue.push(job);
        this.logger.warn(`Retrying ${job.url} (attempt ${job.retryCount}/${this.options.retries})`);
      } else {
        this.logger.error(`Max retries exceeded for ${job.url}, skipping`);
        this.failedUrls.push(job.url);
      }
    }
  }

  _countComponents(data) {
    let count = 0;
    for (const value of Object.values(data)) {
      if (value !== null && typeof value === 'object') {
        if (Array.isArray(value.snippets)) {
          count++;
        } else {
          count += this._countComponents(value);
        }
      }
    }
    return count;
  }

  _buildMetadata() {
    const durationSec = this._elapsedSecondsSinceStart();
    const componentCount = this._countComponents(this.componentData);
    this.capturedComponentCount = componentCount;

    this.logger.debug('Sorting component data for stable output');
    sortSnippetsRecursively(this.componentData);

    return {
      component_count: componentCount,
      download_duration: `${durationSec}s`,
      downloaded_at: this.startTime.toISOString(),
      downloader_version: packageJson.version,
      version: this.version,
    };
  }

  _processResultsAndWriteOutput() {
    if (this.options.keepPrevious && this.failedUrls.length > 0) {
      // A complete download is worth more than a newer one with pages missing.
      this.options.output = defaultDownloads().incomplete;
    }
    const outputFile = this.options.output;
    const metadata = this._buildMetadata();

    const outputData = {
      ...metadata,
      descriptions: this.descriptions,
      tailwindplus: this.componentData
    };

    this.logger.debug(`Writing output file: ${outputFile}`);
    // Unfortunately, using a replacer prevents V8's 2x fast-path serialization.
    // See: `Limitations`, https://v8.dev/blog/json-stringify
    const content = JSON.stringify(outputData, sortedObjects, 2);
    if (this.options.keepPrevious) {
      this._replaceDefaultDownload(outputFile, content);
      this.inCurrentDirectory = this._saveInCurrentDirectory(outputFile, CONFIG.output);
    } else {
      fs.writeFileSync(outputFile, content);
    }
  }

  /**
   * Writes a download to the default location, keeping the one it replaces for comparison.  It is
   * renamed into place, because another program may read the file at any time.
   */
  _replaceDefaultDownload(outputFile, content) {
    const { current, previous } = defaultDownloads();
    const temporaryPath = `${outputFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, content);
      if (outputFile === current && fs.existsSync(current)) {
        fs.renameSync(current, previous);
      }
      fs.renameSync(temporaryPath, outputFile);
    } catch (error) {
      fs.rmSync(temporaryPath, { force: true });
      throw error;
    }
  }

  /**
   * Adds the dated name in the current directory that was a file's only default before v5, for
   * scripts that read it there.  To be removed in v6, with `_showMoveNotice`.
   *
   * @returns {boolean} Whether it was saved
   */
  _saveInCurrentDirectory(file, name) {
    try {
      // A name left by a run in the same second is removed first, since copying to it would
      // overwrite the download it is linked to.
      fs.rmSync(name, { force: true });
      try {
        // A second name for the same file, which takes no space.
        fs.linkSync(file, name);
      } catch {
        // On another disk, or one without hard links.
        fs.copyFileSync(file, name);
      }
      return true;
    } catch (error) {
      // Not through the logger, which has closed when this saves its log.
      process.stderr.write(`Could not save ${name} in the current directory: ${error.message}\n`);
      return false;
    }
  }

  /**
   * Tells where else the files of a run without --output were saved, and that it will be the only
   * place from v6.
   */
  _showMoveNotice() {
    const files = [this.options.output];
    let saved = 'components';
    if (this.options.log === defaultDownloads().log) {
      files.push(this.options.log);
      saved = 'components and log';
    }
    const lines = [
      'NOTICE: The default file locations will change in v6.',
      `The ${saved} have also been saved to:`,
      ...files.map(file => `  ${file}`),
      'From v6, they will be saved only there, not in the current directory.',
      '(Use --output to save to a different path.)'
    ];

    // Shown even when --log sends the other messages to a file, and without their prefixes.
    process.stderr.write(`\n${lines.join('\n')}\n`);
    if (this.options.log) {
      lines.forEach(line => this.logger.warn(line));
    }
  }

  _processResultsAndWriteDirectory() {
    const outputDir = this.options.output;
    const metadata = this._buildMetadata();

    this.logger.debug(`Writing component directory: ${outputDir}`);
    if (this.replaceOutputDir) {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
    fs.mkdirSync(outputDir, { recursive: true });

    this._writeComponentFiles(outputDir, this.componentData, []);
    fs.writeFileSync(path.join(outputDir, 'metadata.json'), JSON.stringify(metadata, sortedObjects, 2));
    fs.writeFileSync(path.join(outputDir, 'descriptions.json'), JSON.stringify(this.descriptions, sortedObjects, 2));
  }

  _writeComponentFiles(outputDir, data, pathParts) {
    for (const [key, value] of Object.entries(data)) {
      if (!value || typeof value !== 'object') continue;
      if (Array.isArray(value.snippets)) {
        for (const snippet of value.snippets) {
          let ext;
          switch (snippet.name) {
          case 'react': ext = 'jsx'; break;
          case 'vue':   ext = 'vue'; break;
          default:      ext = 'html';
          }
          const modePart = snippet.mode ? `-${snippet.mode}` : '';
          const filename = `${snippet.name}${modePart}.${ext}`;
          const versionDir = `v${snippet.version}`;
          const snippetDir = path.join(outputDir, ...pathParts, key, versionDir);
          fs.mkdirSync(snippetDir, { recursive: true });
          fs.writeFileSync(path.join(snippetDir, filename), snippet.code);
        }
      } else {
        this._writeComponentFiles(outputDir, value, [...pathParts, key]);
      }
    }
  }

  _showStopMessage() {
    const durationSec = this._elapsedSecondsSinceStart();

    if (fs.existsSync(this.options.output)) {
      let savedMessage;
      if (this.options.outputFormat === 'dir') {
        savedMessage = `Download complete! Components saved to directory ${this.options.output}`;
      } else {
        const sizeKB = Math.round(fs.statSync(this.options.output).size / 1024);
        savedMessage = `Download complete! Components saved to ${this.inCurrentDirectory ? CONFIG.output : this.options.output} (${sizeKB} KB)`;
      }

      const messageLines = [
        `Discovered ${this.urlCount} URLs with ${this.componentCount} individual components.` +
          ` Captured ${this.capturedComponentCount}.`,
        savedMessage,
        `Duration: ${durationSec}s`
      ];

      messageLines.forEach(line => this.logger.info(line));

      if (this.inCurrentDirectory) {
        this._showMoveNotice();
      }
    } else {
      this.logger.info(`Download completed in ${durationSec}s. Discovered ${this.urlCount} URLs with ${this.componentCount} total components.`);
    }
  }

  /**
   * Tears down the run: reports the outcome and closes the logger.
   *
   * @param {Object} [options] - Teardown options
   * @param {boolean} [options.completed=true] - Whether the run finished its work.  A failed run
   *   skips the summary, which would otherwise report a download that did not happen
   */
  async stop({ completed = true } = {}) {
    this.logger.debug('--- Shutting down ---');

    if (completed) {
      this._showStopMessage();
    }

    const logInDefaultLocation = this.options.keepPrevious && this.options.log === defaultDownloads().log;
    await this.baseLogger.close();

    if (logInDefaultLocation) {
      this._saveInCurrentDirectory(this.options.log, CONFIG.output.replace(/\.json$/, '.log'));
    }
  }
}

// ===================================================================================
//
//  Worker Class
//
// ===================================================================================

class Worker {
  constructor(id, downloader, logger) {
    this.id = id;
    this.downloader = downloader;
    this.state = 'stopped';

    // Pad the worker ID to ensure consistent identifier length
    const identifier = `Worker ${id.toString().padStart(2, ' ')}`;
    this.logger = logger.prefix(identifier);
  }

  /**
   * Starts the worker and begins processing jobs from the downloader's job queue.
   * Jobs are plain HTTP GETs through the downloader's HTTP client.
   *
   * If a job (URL to download in the current format) fails, it is returned to the main downloader,
   * and re-queued to be attempted again; up to the --retries limit.  A job generally fails with a
   * timeout error caused by network failure.  Some such failures may be successfully retried,
   * however if the limit is reached the script must be re-run, because "partial downloads" are not
   * supported.  A mid-run session expiry is re-authenticated and resumed automatically; a
   * SessionError aborts the run only when the session cannot be restored.
   *
   * @throws {DownloaderError} When job processing encounters fatal errors
   */
  async start() {
    if (this.state === 'started') {
      this.logger.warn('Already started, returning without running jobs');
      return;
    }

    this.state = 'started';

    // Job processing loop.  An interrupt stops the worker taking new jobs; the job already in
    // flight is allowed to finish rather than being abandoned mid-request.
    while (!this.downloader.interrupted && !this.downloader.sessionLost && this.downloader.jobQueue.length > 0) {
      const job = this.downloader.jobQueue.shift();
      if (!job) break;

      try {
        this.logger.debug(`Started job: ${job.url}`);
        job.status = 'processing';

        const pageData = await this.extractPageData(job);

        job.data = pageData;
        job.status = 'completed';
        this.downloader._processJobResult(job);
        this.logger.debug(`Completed job: ${job.url}`);
      } catch (error) {
        // _fetchPageData already re-authenticates and retries on expiry; a SessionError here
        // means the session could not be restored (bad credentials, or it kept failing).
        // Abort rather than write partial data.
        if (error instanceof SessionError) {
          throw error;
        }
        this.logger.warn(`Job failed: ${job.url} - ${error.message}`);
        job.status = 'failed';
        this.downloader._processJobResult(job);
      }
    }

    this.logger.debug('Job queue empty');
  }

  // Whitelist snippet properties for serialization; exclude internal page data fields.
  _shapeSnippet(snippet) {
    const { code, name, language, version, mode, supportsDarkMode, preview } = snippet;
    return { code, name, language, version, mode, supportsDarkMode, preview };
  }

  /**
   * Extracts component data from a page and validates format consistency.
   * Fetches the job URL with a plain authenticated GET, parses the data-page JSON out of the raw
   * HTML, validates the expected format, and processes components.
   *
   * The code is not obtained from the `<code>` DOM elements visible on the page, but rather
   * directly from the server-rendered JSON on the #app root, so no browser page is needed at all.
   * This is significantly more reliable and much faster than (even automated) clicks on the page
   * elements to reveal the code.  It is a fatal error if the expected code format is not found in
   * the page JSON data.  This is to safeguard against the format being changed manually during
   * script execution.  (This can occur if a user browses the TailwindPlus site while the script is
   * running and changes the form controls.)
   *
   * @param {Object} job - Job object containing URL and hierarchy info (product/category/subcategory)
   * @returns {Promise<Object>} Component data organized by component name with HTML content
   * @throws {SessionError} When the session cannot be restored by re-authentication (aborts the run)
   * @throws {DownloaderError} When the request fails, data extraction fails, or format validation fails
   */
  async extractPageData(job) {
    const url = job.url;

    // Get expected format from downloader
    const expectedFormat = this.downloader.currentFormat;
    if (!expectedFormat) {
      throw new DownloaderError('No current format set by downloader');
    }

    const pageData = await this.downloader._fetchPageData(url);
    const subcategory = subcategoryOfRequiredFormat(pageData, url, expectedFormat);

    // Data is now guaranteed to be available and in the correct format
    const components = subcategory.components;
    const category = subcategory.category;
    const product = subcategory.category.product;

    this.downloader._recordSubcategoryDescription(product.name, category.name, subcategory);

    const componentData = {};
    componentData[product.name] = {};
    componentData[product.name][category.name] = {};
    componentData[product.name][category.name][subcategory.name] = {};

    // Transform components to expected structure
    components.forEach(component => {
      componentData[product.name][category.name][subcategory.name][component.name] = {
        name: component.name,
        snippets: [this._shapeSnippet(component.snippet)]
      };
    });

    this.logger.debug(`Extracted ${components.length} components from ${product.name}/${category.name}/${subcategory.name}`);
    return componentData;
  }

  /**
   * Stops the worker.  Workers read through the downloader's HTTP client and hold no
   * resources of their own, so there is nothing to dispose.
   */
  stop() {
    this.state = 'stopped';
  }
}

// ===================================================================================
//
//  Command-Line Argument Parsing and Main Execution
//
// ===================================================================================

function parseArgs() {
  const parser = yargs(hideBin(process.argv))
    .wrap(yargs().terminalWidth())
    .version('version', 'Show version number', packageJson.version)
    .strict()
    .option('output', {
      type: 'string',
      requiresArg: true,
      describe: `Path to save downloaded components. For --output-format=json (default): ${defaultDownloads().current}, keeping the previous download beside it, and until v6 also ${CONFIG.outputBase}-[TIMESTAMP].json. For --output-format=dir: ${CONFIG.outputBase}-[TIMESTAMP]/`
    })
    .option('workers', {
      type: 'number',
      requiresArg: true,
      default: 15,
      describe: 'Number of pages to download in parallel'
    })
    .option('show-config', {
      type: 'boolean',
      default: false,
      describe: 'Print the resolved configuration and exit'
    })
    .option('retries', {
      type: 'number',
      requiresArg: true,
      default: CONFIG.retries,
      describe: 'Times to retry a page that fails to download'
    })
    .option('session', {
      type: 'string',
      requiresArg: true,
      default: CONFIG.session,
      describe: 'Path to session file (optional)'
    })
    .option('credentials', {
      type: 'string',
      requiresArg: true,
      default: CONFIG.credentials,
      describe: 'Path to credentials file (optional)'
    })
    .option('log', {
      describe: 'Path to log file (optional). If without a path, defaults to the output filename with a .log extension.'
    })
    .option('debug', {
      type: 'boolean',
      default: false,
      describe: 'Enable debug level logging'
    })
    .option('debug-short-test', {
      type: 'boolean',
      describe: 'Limits download to two URLs for fast testing'
    })
    .option('debug-url-file', {
      type: 'string',
      requiresArg: true,
      describe: 'Process only specific URLs from a file, comments allowed with #'
    })
    .option('output-format', {
      choices: ['json', 'dir'],
      default: 'json',
      describe: 'Output format: json (single file) or dir (directory tree of individual component files)'
    })
    .option('overwrite', {
      type: 'boolean',
      default: false,
      describe: 'Overwrite existing output file or directory without prompting'
    })
    .check((argv) => {
      // yargs collects an option given more than once into an array, which no option here accepts:
      // a repeated --session would reach the file system as an array, and a repeated --workers
      // passes the bounds checks below because an array compares as NaN.
      const repeated = Object.keys(argv).find(key => key !== '_' && Array.isArray(argv[key]));
      if (repeated) {
        throw new Error(`--${repeated} was given more than once`);
      }

      // Validate workers bounds
      if (!(argv.workers > 0)) {
        throw new Error('workers must be a positive number');
      }
      if (argv.workers > 50) {
        throw new Error('workers should not exceed 50 to prevent resource exhaustion');
      }
      if (Number.isNaN(argv.retries)) {
        throw new Error('retries must be a number');
      }
      if (argv.debugUrlFile && !fs.existsSync(argv.debugUrlFile)) {
        throw new Error(`URL file not found: ${argv.debugUrlFile}`);
      }
      return true;
    })
    .usage('Usage: $0 [options]')
    .example('$0 --output=components.json', 'Download to specific file')
    .example('$0 --output-format=dir --output=components/', 'Write components as a directory tree')
    .example('$0 --workers=5 --debug', 'Slower download with debug logging')
    .epilog('Options can be specified as --option=value or --option value')
    .help('help')
    .alias('help', 'h');

  const argv = parser.parseSync();

  // Derived rather than listed by hand: a list has to be updated whenever an option is added, and
  // one missed there is accepted on the command line but undefined everywhere it is read, silently,
  // since reading an absent property is not an error.
  //
  // Values come from argv, dropping yargs' own `_` and `$0` and the hyphenated spellings that
  // duplicate the camelCase ones.
  const YARGS_INTERNAL = new Set(['_', '$0']);
  const options = Object.fromEntries(
    Object.entries(argv).filter(([key]) => !YARGS_INTERNAL.has(key) && !key.includes('-'))
  );

  // An option that is declared, unset and has no default is absent from argv entirely.  Add it so
  // every option is present and --show-config can list it; reading one is undefined either way.
  // Best-effort: `getOptions` is yargs' own accessor, and losing it would cost only the listing.
  const YARGS_OWN = new Set(['help', 'version']);
  const toCamelCase = (key) => key.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());

  for (const declared of Object.keys(parser.getOptions().key)) {
    const key = toCamelCase(declared);
    if (!YARGS_OWN.has(key) && !(key in options)) {
      options[key] = undefined;
    }
  }

  return options;
}

async function main() {
  const options = parseArgs();

  // Derive output path default based on format when not explicitly specified
  if (!options.output) {
    if (options.outputFormat === 'dir') {
      options.output = `${CONFIG.outputBase}-${CONFIG.version}`;
    } else if (options.debugShortTest || options.debugUrlFile) {
      // Only some of the components, which must not replace a whole download.
      options.output = CONFIG.output;
    } else {
      options.output = defaultDownloads().current;
      options.keepPrevious = true;
    }
  }

  // Derive log filename if --log is used as a flag
  if (options.log === true) {
    if (options.keepPrevious) {
      options.log = defaultDownloads().log;
    } else if (options.output.endsWith('.json')) {
      options.log = options.output.replace(/\.json$/, '.log');
    } else {
      options.log = options.output + '.log';
    }
  }

  if (options.showConfig) {
    // Written to stdout rather than through the logger: this is the output that was asked for,
    // like --help, and must not be prefixed or diverted into a --log file.
    //
    // Unset options are rendered as null rather than dropped, so every option and its state is
    // visible; an option missing entirely would otherwise look the same as one left at a default.
    const withUnset = (key, value) => (value === undefined ? null : value);
    process.stdout.write(`${JSON.stringify({ constants: CONFIG, options }, withUnset, 2)}\n`);
    return;
  }

  if (options.keepPrevious) {
    fs.mkdirSync(path.dirname(options.output), { recursive: true, mode: 0o700 });
    if (options.log === defaultDownloads().log) {
      // Opening the last run's log would empty it under its name in the current directory too.
      fs.rmSync(options.log, { force: true });
    }
  }

  const downloader = new TailwindPlusDownloader(options);
  await downloader.start();
}

// Exported for unit tests.  These are the parts that need no session, so they can be called
// directly rather than through a download.
export {
  Redactor,
  CookieJar,
  HttpClient,
  parseSetCookie,
  readSessionFile,
  writeSessionFile,
  restrictSessionFile,
  xsrfHeader,
  isLoginUrl,
  readLoginEnvironment,
  decodeHtmlEntities,
  parseDataPageFromHtml,
  isEcommerceUrl,
  retryDecision,
  subcategoryOfRequiredFormat,
  sortSnippetsRecursively,
  Format
};

// Run only when executed, not when imported.  `npm` installs the bin as a symlink, so both sides
// are resolved to their real paths before comparing.
const executedDirectly = process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (executedDirectly) {
  const exitFatally = (error) => {
    console.error('[FATAL]', redactor.redact(inspect(error)));
    process.exit(1);
  };

  // Node prints an error that nothing handles as it is, so those are taken here as well.
  process.on('uncaughtException', exitFatally);
  main().catch(exitFatally);
}
