// Integration tests: whole downloader runs against a local stand-in for the site (fake-site.js, beside this file).
//
// These cover what the smoke suite can only cover with a real account: logging in, restoring and
// replacing a session, re-authenticating mid-run, and how failed requests end a run.  They need
// no network beyond loopback and no credentials.

import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startFakeSite } from './fake-site.js';

const DOWNLOADER = fileURLToPath(new URL('../../tailwindplus-downloader.js', import.meta.url));

// Formats a full run downloads: 3 frameworks x 2 versions x 3 modes.  eCommerce pages carry no
// mode, so they are downloaded once per framework and version.
const ALL_FORMATS = 18;
const FRAMEWORK_VERSIONS = 6;

let site;
let workDir;

before(async () => {
  site = await startFakeSite();
});

after(async () => {
  await site.close();
});

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'twp-integration-'));
  site.reset();
});

// The work directory holds session files, so it is not left behind.
afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

/**
 * A session expiry that fires once: on the first request to `route` once the site has taken
 * `formatChanges` format changes, which places it in a known pass.
 */
function expireOnce(route, formatChanges) {
  let fired = false;
  return (requestRoute, state) => {
    if (fired || requestRoute !== route || state.formatChanges < formatChanges) {
      return false;
    }
    fired = true;
    return true;
  };
}

const FEATURE_SECTIONS = 'GET /plus/ui-blocks/marketing/sections/feature-sections';

function inWorkDir(name) {
  return path.join(workDir, name);
}

function writeCredentials(password = site.state.account.password) {
  fs.writeFileSync(inWorkDir('credentials.json'), JSON.stringify({ email: site.state.account.email, password }));
}

/**
 * Writes a session file in the shape Playwright's storageState wrote, from cookie name/values.
 */
function writeSession(cookies) {
  const records = Object.entries(cookies).map(([name, value]) => ({
    name,
    value,
    domain: '127.0.0.1',
    path: '/',
    expires: Math.floor(Date.now() / 1000) + 3600,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax'
  }));
  fs.writeFileSync(inWorkDir('session.json'), JSON.stringify({ cookies: records, origins: [] }));
}

// Whoever runs the tests may have these set for their own downloads.
const NO_LOGIN_ENVIRONMENT = {
  TAILWINDPLUS_EMAIL: undefined,
  TAILWINDPLUS_PASSWORD: undefined,
  TAILWINDPLUS_REMEMBER: undefined,
  TAILWINDPLUS_TOKEN_FROM_RESET_PAGE: undefined
};

function loginEnvironment(password = site.state.account.password) {
  return { TAILWINDPLUS_EMAIL: site.state.account.email, TAILWINDPLUS_PASSWORD: password };
}

// Makes the downloader take its pipes for a terminal, so that it prompts and reads key presses.
const TERMINAL_STUB = 'data:text/javascript,process.stdin.isTTY = process.stdout.isTTY = true;';

// The newest file with a dated default name in the current directory of the runs.
function newestInWorkDir(extension) {
  return fs.readdirSync(workDir)
    .filter(name => name.startsWith('tailwindplus-components-') && name.endsWith(extension))
    .sort()
    .at(-1) ?? 'none';
}

/**
 * Runs the downloader against the fake site and collects what it produced.  Each option is passed
 * once: yargs collects a repeated option into an array.
 *
 * It runs non-interactively unless `answers` is given, which maps the text of a prompt to the keys
 * to send when it appears.
 */
function runDownloader({ session = inWorkDir('session.json'), credentials = inWorkDir('credentials.json'), baseUrl = site.url, workers = 3, output = 'output.json', dataHome = inWorkDir('data'), extraArgs = [], imports = [], env = {}, answers = null, onSpawn = null } = {}) {
  const args = [
    ...(answers ? ['--import', TERMINAL_STUB] : []),
    ...imports.flatMap(module => ['--import', module]),
    DOWNLOADER,
    ...(output ? [`--output=${inWorkDir(output)}`] : []),
    ...extraArgs,
    `--session=${session}`,
    `--credentials=${credentials}`,
    '--log',
    '--debug',
    `--workers=${workers}`,
    '--retries=2'
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: workDir,
      env: { ...process.env, TAILWINDPLUS_BASE_URL: baseUrl, XDG_DATA_HOME: dataHome, LOCALAPPDATA: dataHome, ...NO_LOGIN_ENVIRONMENT, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    onSpawn?.(child);

    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    let stdout = '';
    const unanswered = new Map(Object.entries(answers ?? {}));
    child.stdout.on('data', chunk => {
      stdout += chunk;
      for (const [prompt, keys] of unanswered) {
        if (stdout.includes(prompt)) {
          unanswered.delete(prompt);
          child.stdin.write(keys);
        }
      }
      // Unlike a terminal, a pipe left open would keep the finished run from exiting.
      if (unanswered.size === 0) {
        child.stdin.end();
      }
    });
    if (!answers) {
      child.stdin.end();
    }

    child.on('error', reject);
    child.on('close', (exitCode, signal) => {
      const read = (name) => (fs.existsSync(inWorkDir(name)) ? fs.readFileSync(inWorkDir(name), 'utf8') : null);
      const outputText = read('output.json');
      resolve({
        exitCode,
        signal,
        stderr,
        stdout,
        log: read(output ? `${path.basename(output, '.json')}.log` : newestInWorkDir('.log')) ?? '',
        output: outputText ? JSON.parse(outputText) : null
      });
    });
  });
}

function snippetCounts(output) {
  const counts = {};
  for (const [product, categories] of Object.entries(output.tailwindplus)) {
    for (const subcategories of Object.values(categories)) {
      for (const components of Object.values(subcategories)) {
        for (const [name, component] of Object.entries(components)) {
          counts[`${product}/${name}`] = component.snippets.length;
        }
      }
    }
  }
  return counts;
}

function assertCompleteOutput(output) {
  assert.equal(output.component_count, 4);
  assert.deepEqual(snippetCounts(output), {
    'Marketing/Simple centered': ALL_FORMATS,
    'Marketing/Split with image': ALL_FORMATS,
    'Marketing/With icon grid': ALL_FORMATS,
    'Ecommerce/Simple': FRAMEWORK_VERSIONS
  });
}

describe('logging in from the environment', () => {
  test('credentials in the environment are used before a credentials file, and never logged', async () => {
    writeCredentials('wrong password');

    const run = await runDownloader({ env: loginEnvironment() });

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /password matches environment/);
    assert.ok(!(run.log + run.stderr).includes(site.state.account.password));
    assertCompleteOutput(run.output);
  });

  test('TAILWINDPLUS_REMEMBER=false logs in without a remember cookie', async () => {
    const run = await runDownloader({ env: { ...loginEnvironment(), TAILWINDPLUS_REMEMBER: 'false' } });

    assert.equal(run.exitCode, 0, run.log);
    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    assert.ok(saved.cookies.some(cookie => cookie.name === 'tailwind_plus_session'));
    assert.ok(!saved.cookies.some(cookie => cookie.name.startsWith('remember_web_')));
  });

  test('a login never loads the password reset page unless asked to', async () => {
    const routes = [];
    site.state.beforeRequest = route => { routes.push(route); };

    const run = await runDownloader({ env: loginEnvironment() });

    assert.equal(run.exitCode, 0, run.log);
    assert.ok(routes.includes('GET /plus/login'));
    assert.ok(!routes.includes('GET /plus/password/reset'));
  });

  test('with the token from the reset page, a run logs in where the login page cannot be loaded', async () => {
    // As the proxy of a cloud environment answers it.
    site.state.loginPageStatus = 502;

    const run = await runDownloader({ env: { ...loginEnvironment(), TAILWINDPLUS_TOKEN_FROM_RESET_PAGE: 'true' } });

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 1);
    assertCompleteOutput(run.output);
  });

  test('with the token from the reset page, a session that ends mid-run is replaced', async () => {
    site.state.loginPageStatus = 502;
    site.state.expireSessionsWhen = expireOnce(FEATURE_SECTIONS, 2);

    const run = await runDownloader({ env: { ...loginEnvironment(), TAILWINDPLUS_TOKEN_FROM_RESET_PAGE: 'true' } });

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 2);
    assertCompleteOutput(run.output);
  });

  test('with the token from the reset page, bad credentials still fail naming the reason', async () => {
    site.state.loginPageStatus = 502;

    const run = await runDownloader({
      env: { ...loginEnvironment('wrong password'), TAILWINDPLUS_TOKEN_FROM_RESET_PAGE: 'true' }
    });

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login failed: These credentials do not match our records\./);
    assert.equal(fs.existsSync(inWorkDir('session.json')), false);
  });

  test('a mistake in the environment fails the run before any request', async () => {
    const run = await runDownloader({ env: { TAILWINDPLUS_EMAIL: 'user@example.com' } });

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /TAILWINDPLUS_EMAIL is set but TAILWINDPLUS_PASSWORD is not/);
    assert.equal(site.state.sessions.size, 0);
  });
});

describe('logging in', () => {
  test('a run with credentials and no session logs in, saves the session and downloads every format', async () => {
    writeCredentials();

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 1);
    assertCompleteOutput(run.output);

    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    const names = saved.cookies.map(cookie => cookie.name);
    assert.ok(names.includes('tailwind_plus_session'));
    assert.ok(names.includes('XSRF-TOKEN'));
    assert.deepEqual(saved.origins, []);

    // The session authenticates the account, so only its owner may read it.
    assert.equal(fs.statSync(inWorkDir('session.json')).mode & 0o777, 0o600);
    assert.equal(fs.readdirSync(workDir).filter(name => name.endsWith('.tmp')).length, 0);
  });

  test('the account format is restored when the run ends', async () => {
    writeCredentials();
    site.state.format = 'vue-v3-dark';

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.format, 'vue-v3-dark');
  });

  test('the password never appears in the log', async () => {
    writeCredentials();

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.ok(!(run.log + run.stderr).includes(site.state.account.password));
  });

  test('bad credentials fail a non-interactive run naming the reason the site gave, without saving a session', async () => {
    writeCredentials('wrong password');

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login failed: These credentials do not match our records\./);
    assert.equal(site.state.logins, 0);
    assert.equal(fs.existsSync(inWorkDir('session.json')), false);
    assert.equal(run.output, null);
  });

  test('a rejected login whose reason cannot be read says so', async () => {
    writeCredentials('wrong password');
    // The login page is loaded for the form, and again for the reason.
    site.state.beforeRequest = (route, state) => {
      if (route === 'GET /plus/login' && state.loginAttempts === 1) {
        state.loginPageStatus = 503;
      }
    };

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login failed: the reason could not be read \(HTTP 503\)/);
  });

  test('a rejected login can be tried again with other credentials', async () => {
    writeCredentials('wrong password');
    const { email, password } = site.state.account;

    const run = await runDownloader({
      answers: { 'Try again': '\r', 'Email:': `${email}\r`, 'Password:': `${password}\r`, 'Save credentials': 'n\r' }
    });

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.loginAttempts, 2);
    assert.match(run.log, /password matches prompt/);
    assertCompleteOutput(run.output);
  });

  test('the session a login saves is used by the next run, which does not log in', async () => {
    writeCredentials();
    const first = await runDownloader();
    assert.equal(first.exitCode, 0, first.log);
    fs.rmSync(inWorkDir('output.json'));
    fs.rmSync(inWorkDir('credentials.json'));

    const second = await runDownloader();

    assert.equal(second.exitCode, 0, second.log);
    assert.equal(site.state.loginAttempts, 1);
    assertCompleteOutput(second.output);
  });

  test('the login asks the site to remember the session, as its own form does', async () => {
    writeCredentials();

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    assert.ok(saved.cookies.some(cookie => cookie.name.startsWith('remember_web_')));
  });

  test('the old session\'s cookie the site deletes at login is not saved', async () => {
    writeCredentials();

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    // XSRF-TOKEN, the session, its random-name cookie and the remember cookie: nothing else.
    assert.equal(saved.cookies.length, 4);
    assert.ok(saved.cookies.every(cookie => cookie.value !== 'deleted'));
  });

  test('a login form answered with an error status fails the run and names the status', async () => {
    writeCredentials();
    site.state.loginStatus = 429;

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login form returned HTTP 429/);
    assert.equal(fs.existsSync(inWorkDir('session.json')), false);
  });

  test('a login form answered with 200 rather than a redirect fails the run', async () => {
    writeCredentials();
    site.state.loginStatus = 200;

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login form returned HTTP 200/);
  });

  test('a login page answered with an error fails the run and names the status', async () => {
    writeCredentials();
    site.state.loginPageStatus = 503;

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login page returned HTTP 503/);
    assert.equal(site.state.loginAttempts, 0);
  });

  test('a credentials file that is not valid JSON is reported without quoting it', async () => {
    fs.writeFileSync(inWorkDir('credentials.json'), '{"password":correct-horse}');

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Failed credentials load: not valid JSON/);
    assert.doesNotMatch(run.log + run.stderr, /correct/);
  });

  test('a login the site accepts without creating a session fails the run', async () => {
    writeCredentials();
    site.state.acceptWithoutSession = true;

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Login was accepted, but the session it created is not authenticated/);
    assert.doesNotMatch(run.log + run.stderr, /\[FATAL\]|Unexpected error/);
    assert.equal(fs.existsSync(inWorkDir('session.json')), false);
  });

  test('a new session that cannot be verified because of a server error is kept, with a warning', async () => {
    writeCredentials();
    site.state.onLogin = (state) => state.failingPages.set('/plus', 1);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /Could not verify the new session: .*HTTP 500/);
    assert.equal(site.state.logins, 1);
    assertCompleteOutput(run.output);
  });

  test('a session path in a directory that does not exist is created', async () => {
    writeCredentials();

    const run = await runDownloader({ session: inWorkDir('config/twp/session.json') });

    assert.equal(run.exitCode, 0, run.log);
    assert.ok(fs.existsSync(inWorkDir('config/twp/session.json')));
  });

  test('a session that cannot be saved does not fail the run', async () => {
    writeCredentials();
    fs.mkdirSync(inWorkDir('session.json'));

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /Could not save the session to .*The next run will log in again\./s);
    assertCompleteOutput(run.output);
  });

  test('saved credentials are readable by their owner only', async () => {
    fs.writeFileSync(inWorkDir('credentials.json'), '{}');
    fs.chmodSync(inWorkDir('credentials.json'), 0o644);
    const { email, password } = site.state.account;

    const run = await runDownloader({
      credentials: 'credentials.json',
      answers: { 'Email:': `${email}\r`, 'Password:': `${password}\r`, 'Save credentials': 'y\r' }
    });

    assert.equal(run.exitCode, 0, run.log);
    assert.ok(run.stdout.includes(`Save credentials to file '${fs.realpathSync(inWorkDir('credentials.json'))}'?`), run.stdout);
    assert.equal(fs.statSync(inWorkDir('credentials.json')).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(inWorkDir('credentials.json'), 'utf8')), { email, password });
  });

  test('credentials that cannot be saved do not fail the run', async () => {
    fs.mkdirSync(inWorkDir('credentials.json'));
    const { email, password } = site.state.account;

    const run = await runDownloader({
      answers: { 'Email:': `${email}\r`, 'Password:': `${password}\r`, 'Save credentials': 'y\r' }
    });

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /Could not save the credentials to /);
    assertCompleteOutput(run.output);
  });

  test('a run with neither a session nor credentials fails without prompting', async () => {
    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /No credentials found/);
    assert.equal(site.state.loginAttempts, 0);
  });

  test('a site that cannot be reached fails the run with a message, not a crash', async () => {
    writeCredentials();
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const unreachable = `http://127.0.0.1:${closed.address().port}`;
    await new Promise(resolve => closed.close(resolve));

    const run = await runDownloader({ baseUrl: unreachable });

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /GET .*\/plus failed: .*ECONNREFUSED/);
    assert.doesNotMatch(run.log + run.stderr, /\[FATAL\]|Unexpected error/);
    assert.equal(fs.existsSync(inWorkDir('session.json')), false);
  });
});

// Paths are logged, so a secret in one shows what happens to a secret in any message.
describe('redacting secrets', () => {
  test('the email and password are replaced wherever they are logged', async () => {
    writeCredentials();
    const { email, password } = site.state.account;

    const run = await runDownloader({ session: inWorkDir(`${email} ${password}.json`) });

    assert.equal(run.exitCode, 0, run.log);
    assert.ok(run.log.includes('[REDACTED email, matches credentials file] [REDACTED password, matches credentials file].json'), run.log);
    assert.ok(!run.log.includes(email));
    assert.ok(!run.log.includes(password));
  });

  test('the log says that the login request holds the credentials that were loaded', async () => {
    writeCredentials();

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /Login request: email matches credentials file, password matches credentials file/);
  });

  test('a session cookie is replaced wherever it is logged', async () => {
    const cookies = site.state.createLoggedInSession();
    writeSession(cookies);

    const run = await runDownloader({ output: `${cookies.tailwind_plus_session}.json` });

    assert.match(run.log, /Starting download to .*\[REDACTED session cookie\]\.json/);
    assert.ok(!run.log.includes(cookies.tailwind_plus_session));
  });

  test('a crash does not reveal the password', async () => {
    writeCredentials();
    const { password } = site.state.account;

    // The file cannot be read, and the error names its path.
    const urlFile = inWorkDir(password);
    fs.writeFileSync(urlFile, '', { mode: 0o000 });
    const run = await runDownloader({ extraArgs: [`--debug-url-file=${urlFile}`] });

    assert.equal(run.exitCode, 1);
    assert.match(run.stderr, /\[FATAL\].*\[REDACTED password, matches credentials file\]/s);
    assert.match(run.log, /Unexpected error.*\[REDACTED password, matches credentials file\]/s);
    assert.ok(!(run.log + run.stderr).includes(password));
  });
});

describe('restoring a session', () => {
  test('a session check answered with a server error fails the run without logging in', async () => {
    writeSession(site.state.createLoggedInSession());
    writeCredentials();
    site.state.failingPages.set('/plus', Infinity);

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Request to http:\/\/127\.0\.0\.1:\d+\/plus failed with HTTP 500/);
    assert.equal(site.state.loginAttempts, 0);
  });

  test('a saved session in the Playwright storageState format is used without logging in', async () => {
    writeSession(site.state.createLoggedInSession());

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.loginAttempts, 0);
    assertCompleteOutput(run.output);
  });

  test('a session the site no longer recognises is replaced by a fresh login', async () => {
    writeCredentials();
    writeSession({ tailwind_plus_session: 'ended', 'XSRF-TOKEN': 'stale' });

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 1);
  });

  test('an unreadable session file leads to a fresh login rather than a crash', async () => {
    writeCredentials();
    fs.writeFileSync(inWorkDir('session.json'), '{"cookies":[{"value":secret-cookie}]}');

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /No session restored: unreadable session file/);
    assert.doesNotMatch(run.log, /secret/);
    assert.equal(site.state.logins, 1);
  });

  test('a session file without a cookie list leads to a fresh login rather than a crash', async () => {
    writeCredentials();
    fs.writeFileSync(inWorkDir('session.json'), JSON.stringify({ cookies: 'none' }));

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.match(run.log, /No session restored: session file has no cookie list/);
    assert.equal(site.state.logins, 1);
  });

  test('a saved session readable by others is restricted to its owner', async () => {
    writeSession(site.state.createLoggedInSession());
    fs.chmodSync(inWorkDir('session.json'), 0o644);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(fs.statSync(inWorkDir('session.json')).mode & 0o777, 0o600);
  });

  test('a cookie in a saved session that a request cannot carry is skipped, not fatal', async () => {
    writeSession({ ...site.state.createLoggedInSession(), browser_set: 'caf\u20ac' });

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.loginAttempts, 0);
  });

  test('a malformed cookie record in a saved session is skipped, not fatal', async () => {
    writeSession(site.state.createLoggedInSession());
    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    saved.cookies.push({ name: 'browser_set', value: 'x', domain: '127.0.0.1', path: '/', expires: -1 });
    fs.writeFileSync(inWorkDir('session.json'), JSON.stringify(saved));

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.loginAttempts, 0);
  });

  test('a malformed optional field in a saved cookie is dropped, not fatal', async () => {
    writeSession(site.state.createLoggedInSession());
    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    saved.cookies[0].partitionKey = 5;
    fs.writeFileSync(inWorkDir('session.json'), JSON.stringify(saved));

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.loginAttempts, 0);
  });

  test('expired cookies in a saved session are not sent', async () => {
    writeCredentials();
    const cookies = site.state.createLoggedInSession();
    const records = Object.entries(cookies).map(([name, value]) => ({
      name, value, domain: '127.0.0.1', path: '/', expires: 1, httpOnly: true, secure: true, sameSite: 'Lax'
    }));
    fs.writeFileSync(inWorkDir('session.json'), JSON.stringify({ cookies: records, origins: [] }));

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 1);
  });
});

describe('re-authenticating mid-run', () => {
  test('a session that ends mid-run is restored by a single login shared by every worker', async () => {
    writeCredentials();
    site.state.expireSessionsWhen = expireOnce(FEATURE_SECTIONS, 3);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 2);
    assert.match(run.log, /Re-authentication succeeded/);
    assertCompleteOutput(run.output);
  });

  // The first pass fetches three pages with three workers, so component page requests 3 to 5 (after
  // the format probe and its check) are in flight together.
  test('workers that find the session ended at the same time share one login', async () => {
    writeCredentials();
    site.state.concurrentExpiry = { fromArrival: 3, requests: 3, lateMs: 0 };

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 2);
    assertCompleteOutput(run.output);
  });

  test('a response on the ended session that arrives after the re-login does not cause another', async () => {
    writeCredentials();
    site.state.concurrentExpiry = { fromArrival: 3, requests: 3, lateMs: 400 };

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 2);
    assertCompleteOutput(run.output);
  });

  test('credentials that stop working mid-run abort it, without retrying pages or writing output', async () => {
    writeCredentials();
    site.state.expireSessionsWhen = expireOnce(FEATURE_SECTIONS, 3);
    site.state.onSessionsExpired = (state) => {
      state.account.password = 'changed elsewhere';
    };

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Re-authentication failed/);
    assert.doesNotMatch(run.log, /Retrying|could not be downloaded/);
    assert.equal(run.output, null);
  });

  // The last of the three responses arrives after the re-login has failed, so its worker finds the
  // session ended on its own.
  test('once the session cannot be restored, nothing logs in again', async () => {
    writeCredentials();
    site.state.concurrentExpiry = { fromArrival: 3, requests: 3, lateMs: 3000 };
    site.state.onSessionsExpired = (state) => {
      state.account.password = 'changed elsewhere';
    };

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    // The first login, and the one re-login that failed.
    assert.equal(site.state.loginAttempts, 2);
  });

  test('a format that cannot be restored is reported with the format the account is on', async () => {
    writeCredentials();
    // The session ends at the fourth format change, which the site therefore never makes.
    site.state.expireSessionsWhen = expireOnce('PUT /plus/ui-blocks/language', 3);
    site.state.onSessionsExpired = (state) => {
      state.account.password = 'changed elsewhere';
    };

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.equal(site.state.loginAttempts, 2);
    assert.notEqual(site.state.format, 'react-v4-system');
    assert.ok(run.log.includes(`Failed to restore initial format react-v4-system; the account is left on ${site.state.format}`), run.log);
  });

  test('a run that cannot log in again restores the format when the session still works', async () => {
    writeSession(site.state.createLoggedInSession());
    site.state.onFormatChange = (state) => {
      if (state.formatChanges === 4) {
        state.anonymousPages.set('/plus/ui-blocks/marketing/sections/feature-sections', 1);
      }
    };

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Re-authentication failed: No credentials found/);
    assert.equal(site.state.formatChanges, 5);
    assert.equal(site.state.format, 'react-v4-system');
    assert.doesNotMatch(run.log, /Failed to restore|Could not confirm/);
  });

  test('a re-login that is rejected leaves the working session in use, so the format is restored', async () => {
    writeSession(site.state.createLoggedInSession());
    writeCredentials('wrong password');
    site.state.onFormatChange = (state) => {
      if (state.formatChanges === 4) {
        state.anonymousPages.set('/plus/ui-blocks/marketing/sections/feature-sections', 1);
      }
    };

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Re-authentication failed: Login failed/);
    assert.equal(site.state.format, 'react-v4-system');
  });

  // Two workers, three pages: one worker finds the session lost while the other is still reading.
  test('once the session is lost, workers finish the page in hand, take no more, and only then is the format changed', async () => {
    writeSession(site.state.createLoggedInSession());
    const events = [];
    site.state.anonymousPages.set('/plus/ui-blocks/marketing/sections/feature-sections', 1);
    site.state.beforeRequest = async (route, state) => {
      if (route.endsWith('/heroes') && state.formatChanges > 0) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      events.push(route);
    };

    const run = await runDownloader({ workers: 2 });

    assert.equal(run.exitCode, 1);
    assert.ok(!events.some(route => route.endsWith('/product-lists')), events.join('\n'));
    // The first pass's check and page, then the restore's change and check.
    assert.deepEqual(events.slice(-4).map(route => route.split('/').at(-1)), ['feature-sections', 'heroes', 'language', 'heroes']);
  });

  test('the session a mid-run re-login creates is saved for the next run', async () => {
    writeCredentials();
    site.state.expireSessionsWhen = expireOnce(FEATURE_SECTIONS, 3);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    const saved = JSON.parse(fs.readFileSync(inWorkDir('session.json'), 'utf8'));
    const sessionId = saved.cookies.find(cookie => cookie.name === 'tailwind_plus_session').value;
    assert.ok(site.state.sessions.get(sessionId)?.user, 'the saved session is live and logged in');
  });

  test('a session that ends just before a format change is re-established, and the run completes', async () => {
    writeCredentials();
    site.state.expireSessionsWhen = expireOnce('PUT /plus/ui-blocks/language', 3);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 2);
    assert.match(run.log, /Session expired setting format/);
    assertCompleteOutput(run.output);
  });

  test('a format change that keeps finding the session ended is given up on after the limit', async () => {
    writeCredentials();
    site.state.expireSessionsWhen = (route) => route === 'PUT /plus/ui-blocks/language';

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Session still invalid for the format change after 3 re-auth attempt\(s\)/);
  });

  test('a page served without an authenticated user is treated as an ended session', async () => {
    writeCredentials();
    site.state.anonymousPages.set('/plus/ui-blocks/marketing/sections/feature-sections', 1);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(site.state.logins, 2);
    assertCompleteOutput(run.output);
  });

  test('a session that keeps ending is given up on after the re-authentication limit', async () => {
    writeCredentials();
    site.state.expireSessionsWhen = (route) => route === FEATURE_SECTIONS;

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /after 3 re-auth attempt\(s\)/);
    assert.ok(site.state.logins <= 6, `logged in ${site.state.logins} times`);
  });
});

describe('format changes', () => {
  test('a format change that fails mid-run still restores the starting format', async () => {
    writeCredentials();
    site.state.format = 'vue-v3-dark';
    site.state.failingFormatChanges.add(3);

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.equal(site.state.format, 'vue-v3-dark');
  });

  test('an interrupted run writes no output, restores the starting format and exits 130', async () => {
    writeCredentials();
    site.state.format = 'html-v3-light';
    let child = null;
    site.state.onFormatChange = (state) => {
      if (state.formatChanges === 2) {
        child.kill('SIGINT');
      }
    };

    const run = await runDownloader({ onSpawn: spawned => { child = spawned; } });

    assert.equal(run.exitCode, 130, run.log);
    assert.equal(run.output, null);
    assert.equal(site.state.format, 'html-v3-light');
  });

  test('an interrupt before the download starts stops the run without changing the format', async () => {
    writeSession(site.state.createLoggedInSession());
    let child = null;
    site.state.beforeRequest = async (route) => {
      if (route === 'GET /plus/ui-blocks') {
        child.kill('SIGINT');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };

    const run = await runDownloader({ onSpawn: spawned => { child = spawned; } });

    assert.equal(run.exitCode, 130, run.log);
    assert.match(run.log, /Interrupted; no output written/);
    assert.equal(site.state.formatChangeAttempts, 0);
    assert.equal(run.output, null);
  });

  test('an interrupt while the format is detected stops the run without changing the format', async () => {
    writeSession(site.state.createLoggedInSession());
    let child = null;
    site.state.beforeRequest = async (route) => {
      if (route.endsWith('/heroes')) {
        child.kill('SIGINT');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };

    const run = await runDownloader({ onSpawn: spawned => { child = spawned; } });

    assert.equal(run.exitCode, 130, run.log);
    assert.equal(site.state.formatChangeAttempts, 0);
  });

  test('an interrupt while the saved session is checked stops the run without logging in', async () => {
    writeCredentials();
    let child = null;
    const routes = [];
    site.state.beforeRequest = async (route) => {
      routes.push(route);
      if (route === 'GET /plus') {
        child.kill('SIGINT');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };

    const run = await runDownloader({ onSpawn: spawned => { child = spawned; } });

    assert.equal(run.exitCode, 130, run.log);
    // The check is redirected to the login page, which is as far as the run goes.
    assert.deepEqual(routes, ['GET /plus', 'GET /plus/login']);
  });

  for (const [prompt, answers] of [
    ['email', { 'Email:': '\x03' }],
    ['password', { 'Email:': 'user@example.com\r', 'Password:': '\x03' }]
  ]) {
    test(`Ctrl-C at the ${prompt} prompt stops the run`, async () => {
      const run = await runDownloader({ answers });

      assert.equal(run.exitCode, 130, run.log);
      assert.match(run.log, /Interrupted; no output written/);
      assert.doesNotMatch(run.log + run.stderr, /\[FATAL\]|Unexpected error/);
      assert.equal(site.state.loginAttempts, 0);
    });
  }

  test('Ctrl-D at a prompt fails the run', async () => {
    const run = await runDownloader({ answers: { 'Email:': '\x04' } });

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Input ended before the prompt was answered/);
  });

  test('Ctrl-C at the overwrite prompt stops the run and keeps the file', async () => {
    fs.writeFileSync(inWorkDir('output.json'), '{"kept":true}');

    const run = await runDownloader({ answers: { 'NO/yes': '\x03' } });

    assert.equal(run.exitCode, 130, run.log);
    assert.deepEqual(run.output, { kept: true });
  });

  test('Ctrl-C at a mid-run login prompt restores the starting format and exits 130', async () => {
    writeSession(site.state.createLoggedInSession());
    site.state.onFormatChange = (state) => {
      if (state.formatChanges === 4) {
        state.anonymousPages.set('/plus/ui-blocks/marketing/sections/feature-sections', 1);
      }
    };

    const run = await runDownloader({ answers: { 'Email:': '\x03' } });

    assert.equal(run.exitCode, 130, run.log);
    assert.equal(site.state.format, 'react-v4-system');
    assert.equal(run.output, null);
  });

  test('an interrupt during a login that is refused exits 130', async () => {
    writeCredentials('wrong password');
    let child = null;
    site.state.beforeRequest = async (route) => {
      if (route === 'POST /plus/login') {
        child.kill('SIGINT');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };

    const run = await runDownloader({ onSpawn: spawned => { child = spawned; } });

    assert.equal(run.exitCode, 130, run.log);
    assert.equal(site.state.loginAttempts, 1);
  });

  test('an interrupt during login stops the run once the login finishes', async () => {
    writeCredentials();
    let child = null;
    site.state.beforeRequest = async (route) => {
      if (route === 'POST /plus/login') {
        child.kill('SIGINT');
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };

    const run = await runDownloader({ onSpawn: spawned => { child = spawned; } });

    assert.equal(run.exitCode, 130, run.log);
    assert.doesNotMatch(run.log, /Discovering component URLs/);
    assert.equal(site.state.formatChangeAttempts, 0);
  });

  test('a format change the site rejects fails the run and names the status', async () => {
    writeCredentials();
    site.state.formatStatus = 419;

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Failed to set format\. request rejected with HTTP 419/);
  });
});

describe('overwriting a directory', () => {
  const overwrite = { output: 'components', extraArgs: ['--output-format=dir', '--overwrite'] };

  beforeEach(() => {
    fs.mkdirSync(inWorkDir('components'));
    fs.writeFileSync(inWorkDir('components/earlier.txt'), 'earlier');
  });

  test('a run that fails leaves the earlier download in place', async () => {
    const run = await runDownloader(overwrite);

    assert.equal(run.exitCode, 1);
    assert.deepEqual(fs.readdirSync(inWorkDir('components')), ['earlier.txt']);
  });

  test('a run that completes leaves nothing of the earlier download', async () => {
    writeSession(site.state.createLoggedInSession());

    const run = await runDownloader(overwrite);

    assert.equal(run.exitCode, 0, run.log);
    assert.ok(fs.existsSync(inWorkDir('components/metadata.json')));
    assert.equal(fs.existsSync(inWorkDir('components/earlier.txt')), false);
  });
});

describe('the default location', () => {
  const inDefault = (name) => inWorkDir(path.join('data', 'tailwindplus-downloader', name));
  const versionOf = (name) => JSON.parse(fs.readFileSync(inDefault(name), 'utf8')).version;

  test('a new download replaces the last one, which is kept as the previous one', async () => {
    writeCredentials();
    const first = await runDownloader({ output: null });
    assert.equal(first.exitCode, 0, first.log);
    assertCompleteOutput(JSON.parse(fs.readFileSync(inDefault('components.json'), 'utf8')));
    assert.equal(fs.existsSync(inDefault('components-previous.json')), false);
    const firstVersion = versionOf('components.json');
    const firstDated = newestInWorkDir('.json');
    const firstLog = newestInWorkDir('.log');

    // Versions are in whole seconds.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const second = await runDownloader({ output: null });

    assert.equal(second.exitCode, 0, second.log);
    assert.equal(versionOf('components-previous.json'), firstVersion);
    assert.notEqual(versionOf('components.json'), firstVersion);
    assert.deepEqual(fs.readdirSync(inDefault('.')).sort(),
      ['components-previous.json', 'components.json', 'components.log']);

    // Until v6, each is also in the current directory, as the same file.
    for (const [dated, name] of [[firstDated, 'components-previous.json'], [newestInWorkDir('.json'), 'components.json']]) {
      assert.equal(fs.statSync(inWorkDir(dated)).ino, fs.statSync(inDefault(name)).ino);
    }
    assert.equal(fs.statSync(inWorkDir(newestInWorkDir('.log'))).ino, fs.statSync(inDefault('components.log')).ino);
    assert.equal(fs.readFileSync(inWorkDir(firstLog), 'utf8'), first.log);
    assert.match(second.log, /Components saved to tailwindplus-components-[-\d]+\.json/);
    const notice = [
      'NOTICE: The default file locations will change in v6.',
      'The components and log have also been saved to:',
      `  ${inDefault('components.json')}`,
      `  ${inDefault('components.log')}`,
      'From v6, they will be saved only there, not in the current directory.',
      '(Use --output to save to a different path.)'
    ];
    assert.ok(second.stderr.includes(`\n${notice.join('\n')}\n`), second.stderr);
    assert.ok(notice.every(line => second.log.includes(line)), second.log);
  });

  test('a download that cannot be linked in the current directory is copied there', async () => {
    writeCredentials();
    const failingLink = 'data:text/javascript,import fs from "node:fs"; fs.linkSync = () => { throw new Error("no links"); };';

    const run = await runDownloader({ output: null, imports: [failingLink] });

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(fs.readFileSync(inWorkDir(newestInWorkDir('.json')), 'utf8'), fs.readFileSync(inDefault('components.json'), 'utf8'));
    assert.equal(fs.readFileSync(inDefault('components.log'), 'utf8'), run.log);
  });

  test('a download saved with --output has no other copy and no notice', async () => {
    writeCredentials();

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assert.equal(newestInWorkDir('.json'), 'none');
    assert.equal(fs.existsSync(inWorkDir('data')), false);
    assert.doesNotMatch(run.log + run.stderr, /NOTICE/);
  });

  test('a download with pages missing does not replace a complete one', async () => {
    writeCredentials();
    const first = await runDownloader({ output: null });
    assert.equal(first.exitCode, 0, first.log);
    const complete = fs.readFileSync(inDefault('components.json'), 'utf8');
    site.state.failingPages.set('/plus/ui-blocks/marketing/sections/feature-sections', Infinity);

    const second = await runDownloader({ output: null });

    assert.equal(second.exitCode, 1);
    assert.equal(fs.readFileSync(inDefault('components.json'), 'utf8'), complete);
    assert.equal(fs.existsSync(inDefault('components-previous.json')), false);
    assert.ok(fs.existsSync(inDefault('components-incomplete.json')));
  });

  test('a run of only some pages is saved in the current directory', async () => {
    writeCredentials();

    const run = await runDownloader({ output: null, extraArgs: ['--debug-short-test'] });

    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(fs.existsSync(inDefault('components.json')), false);
    assert.ok(fs.readdirSync(workDir).some(name => /^tailwindplus-components-.*\.json$/.test(name)));
  });
});

describe('failed pages', () => {
  test('a discovery page that gets no answer ends the run with a message, not a crash', async () => {
    writeSession(site.state.createLoggedInSession());
    site.state.droppedRoutes.add('GET /plus/ui-blocks');

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /GET http:\/\/127\.0\.0\.1:\d+\/plus\/ui-blocks failed: /);
    assert.doesNotMatch(run.log + run.stderr, /\[FATAL\]|Unexpected error/);
  });

  test('a format change that gets no answer ends the run with a message, not a crash', async () => {
    writeSession(site.state.createLoggedInSession());
    site.state.droppedRoutes.add('PUT /plus/ui-blocks/language');

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /PUT http:\/\/127\.0\.0\.1:\d+\/plus\/ui-blocks\/language failed: /);
    assert.doesNotMatch(run.log + run.stderr, /\[FATAL\]|Unexpected error/);
    assert.equal(run.output, null);
  });

  test('a discovery page that fails ends the run, naming the status', async () => {
    writeCredentials();
    site.state.failingPages.set('/plus/ui-blocks', Infinity);

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /Request to http:\/\/127\.0\.0\.1:\d+\/plus\/ui-blocks failed with HTTP 500/);
  });

  test('a page that fails transiently is retried and the run completes', async () => {
    writeCredentials();
    site.state.failingPages.set('/plus/ui-blocks/marketing/sections/feature-sections', 2);

    const run = await runDownloader();

    assert.equal(run.exitCode, 0, run.log);
    assertCompleteOutput(run.output);
  });

  test('a page that never succeeds makes the run exit non-zero, naming the page', async () => {
    writeCredentials();
    site.state.failingPages.set('/plus/ui-blocks/marketing/sections/feature-sections', Infinity);

    const run = await runDownloader();

    assert.equal(run.exitCode, 1);
    assert.match(run.log, /page\(s\) could not be downloaded/);
    assert.match(run.log, /feature-sections/);
    assert.ok(run.output, 'the partial output is still written');
  });
});
