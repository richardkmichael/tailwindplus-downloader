// Unit tests for the HTTP layer: Set-Cookie parsing, the cookie jar, the session file, and the
// client's redirect, timeout and failure handling against a loopback server.

import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CookieJar,
  HttpClient,
  parseSetCookie,
  readSessionFile,
  writeSessionFile,
  restrictSessionFile,
  xsrfHeader,
  isLoginUrl,
  parseDataPageFromHtml
} from '../tailwindplus-downloader.js';

const SITE = new URL('https://tailwindcss.com/plus/ui-blocks');
const NOW = Date.UTC(2026, 10, 14, 12, 0, 0);
const NOW_SECONDS = NOW / 1000;

function cookie(overrides = {}) {
  return {
    name: 'a',
    value: '1',
    domain: 'tailwindcss.com',
    path: '/',
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: 'Lax',
    ...overrides
  };
}

describe('parseSetCookie', () => {
  test('reads the live site\'s session cookie', () => {
    const header = 'tailwind_plus_session=abc%3D; expires=Sat, 14 Nov 2026 14:00:00 GMT; Max-Age=7200; ' +
      'path=/; secure; httponly; samesite=lax';

    assert.deepEqual(parseSetCookie(header, SITE, NOW), {
      name: 'tailwind_plus_session',
      value: 'abc%3D',
      domain: 'tailwindcss.com',
      path: '/',
      expires: NOW_SECONDS + 7200,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax'
    });
  });

  test('keeps everything after the first = as the value', () => {
    assert.equal(parseSetCookie('a=b=c==', SITE, NOW).value, 'b=c==');
  });

  test('accepts an empty value', () => {
    assert.equal(parseSetCookie('a=', SITE, NOW).value, '');
  });

  test('rejects a header with no name', () => {
    assert.equal(parseSetCookie('=value', SITE, NOW), null);
    assert.equal(parseSetCookie('  =value', SITE, NOW), null);
  });

  test('rejects a header with no =', () => {
    assert.equal(parseSetCookie('novalue; path=/', SITE, NOW), null);
  });

  test('a cookie with neither Max-Age nor Expires lasts the session', () => {
    assert.equal(parseSetCookie('a=1', SITE, NOW).expires, -1);
  });

  test('Max-Age takes precedence over Expires, whichever comes first', () => {
    const later = 'Expires=Sun, 15 Nov 2026 12:00:00 GMT';
    assert.equal(parseSetCookie(`a=1; ${later}; Max-Age=60`, SITE, NOW).expires, NOW_SECONDS + 60);
    assert.equal(parseSetCookie(`a=1; Max-Age=60; ${later}`, SITE, NOW).expires, NOW_SECONDS + 60);
  });

  test('Max-Age of zero or below marks the cookie for deletion', () => {
    assert.equal(parseSetCookie('a=1; Max-Age=0', SITE, NOW).expires, 0);
    assert.equal(parseSetCookie('a=1; Max-Age=-5', SITE, NOW).expires, 0);
  });

  test('a non-numeric Max-Age is ignored in favour of Expires', () => {
    const parsed = parseSetCookie('a=1; Max-Age=soon; Expires=Sat, 14 Nov 2026 13:00:00 GMT', SITE, NOW);
    assert.equal(parsed.expires, NOW_SECONDS + 3600);
  });

  test('Expires is read in both date spellings servers send', () => {
    assert.equal(parseSetCookie('a=1; Expires=Sat, 14 Nov 2026 13:00:00 GMT', SITE, NOW).expires, NOW_SECONDS + 3600);
    assert.equal(parseSetCookie('a=1; Expires=Sat, 14-Nov-2026 13:00:00 GMT', SITE, NOW).expires, NOW_SECONDS + 3600);
  });

  test('an Expires before 1970 cannot be mistaken for a session cookie', () => {
    assert.equal(parseSetCookie('a=1; Expires=Wed, 31 Dec 1969 23:59:59 GMT', SITE, NOW).expires, 0);
  });

  test('an unparseable Expires is ignored', () => {
    assert.equal(parseSetCookie('a=1; Expires=whenever', SITE, NOW).expires, -1);
  });

  test('attribute names are case-insensitive and the last repeat wins', () => {
    const parsed = parseSetCookie('a=1; PATH=/one; Path=/two; SECURE; SameSite=STRICT', SITE, NOW);
    assert.equal(parsed.path, '/two');
    assert.equal(parsed.secure, true);
    assert.equal(parsed.sameSite, 'Strict');
  });

  test('an unknown SameSite value falls back to Lax', () => {
    assert.equal(parseSetCookie('a=1; SameSite=sometimes', SITE, NOW).sameSite, 'Lax');
    assert.equal(parseSetCookie('a=1; SameSite=None', SITE, NOW).sameSite, 'None');
  });

  describe('Domain', () => {
    test('without it, the cookie is for the exact host', () => {
      assert.equal(parseSetCookie('a=1', SITE, NOW).domain, 'tailwindcss.com');
    });

    test('with it, the cookie also covers subdomains, with or without a leading dot', () => {
      assert.equal(parseSetCookie('a=1; Domain=tailwindcss.com', SITE, NOW).domain, '.tailwindcss.com');
      assert.equal(parseSetCookie('a=1; Domain=.TailwindCSS.com', SITE, NOW).domain, '.tailwindcss.com');
    });

    test('a parent domain may be set from a subdomain', () => {
      const sub = new URL('https://www.tailwindcss.com/');
      assert.equal(parseSetCookie('a=1; Domain=tailwindcss.com', sub, NOW).domain, '.tailwindcss.com');
    });

    test('an unrelated domain is rejected', () => {
      assert.equal(parseSetCookie('a=1; Domain=example.com', SITE, NOW), null);
      assert.equal(parseSetCookie('a=1; Domain=css.com', SITE, NOW), null);
    });

    test('a subdomain of the host is rejected', () => {
      assert.equal(parseSetCookie('a=1; Domain=www.tailwindcss.com', SITE, NOW), null);
    });

    test('a top-level domain is rejected', () => {
      assert.equal(parseSetCookie('a=1; Domain=com', SITE, NOW), null);
    });

    test('an empty Domain is ignored', () => {
      assert.equal(parseSetCookie('a=1; Domain=', SITE, NOW).domain, 'tailwindcss.com');
    });

    test('a dotless host may name itself', () => {
      const local = new URL('http://localhost:8080/');
      assert.equal(parseSetCookie('a=1; Domain=localhost', local, NOW).domain, '.localhost');
    });
  });

  describe('Path', () => {
    test('defaults to the directory of the request path', () => {
      assert.equal(parseSetCookie('a=1', new URL('https://tailwindcss.com/plus/ui-blocks/language'), NOW).path, '/plus/ui-blocks');
      assert.equal(parseSetCookie('a=1', new URL('https://tailwindcss.com/plus'), NOW).path, '/');
      assert.equal(parseSetCookie('a=1', new URL('https://tailwindcss.com/'), NOW).path, '/');
    });

    test('a Path that does not start with / falls back to the default', () => {
      assert.equal(parseSetCookie('a=1; Path=plus', new URL('https://tailwindcss.com/plus/login'), NOW).path, '/plus');
    });
  });
});

describe('CookieJar', () => {
  const at = (now) => ({ now: () => now });

  test('a later cookie with the same name, domain and path replaces the earlier one', () => {
    const jar = new CookieJar([], at(NOW));
    jar.storeFromResponse(['a=1; Path=/'], SITE);
    jar.storeFromResponse(['a=2; Path=/'], SITE);
    assert.equal(jar.headerFor(SITE), 'a=2');
  });

  test('cookies differing only in path are kept apart, longest path first', () => {
    const jar = new CookieJar([], at(NOW));
    jar.storeFromResponse(['a=root; Path=/', 'a=plus; Path=/plus'], SITE);
    assert.equal(jar.headerFor(SITE), 'a=plus; a=root');
  });

  test('a cookie set with Max-Age=0 deletes the stored one', () => {
    const jar = new CookieJar([], at(NOW));
    jar.storeFromResponse(['a=1; Path=/', 'b=2; Path=/'], SITE);
    jar.storeFromResponse(['a=deleted; Path=/; Max-Age=0'], SITE);
    assert.equal(jar.headerFor(SITE), 'b=2');
    assert.deepEqual(jar.toJSON().map(c => c.name), ['b']);
  });

  test('a cookie that expires is no longer sent or saved', () => {
    let now = NOW;
    const jar = new CookieJar([], { now: () => now });
    jar.storeFromResponse(['a=1; Max-Age=60'], SITE);
    assert.equal(jar.headerFor(SITE), 'a=1');

    now = NOW + 60_000;
    assert.equal(jar.headerFor(SITE), '');
    assert.deepEqual(jar.toJSON(), []);
  });

  test('a cookie is sent one second before it expires', () => {
    const jar = new CookieJar([cookie({ expires: NOW_SECONDS + 1 })], at(NOW));
    assert.equal(jar.headerFor(SITE), 'a=1');
  });

  test('expired records in a loaded session are dropped', () => {
    const jar = new CookieJar([cookie({ expires: NOW_SECONDS - 1 }), cookie({ name: 'b' })], at(NOW));
    assert.deepEqual(jar.toJSON().map(c => c.name), ['b']);
  });

  test('a host-only cookie is not sent to subdomains', () => {
    const jar = new CookieJar([cookie()], at(NOW));
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/')), 'a=1');
    assert.equal(jar.headerFor(new URL('https://www.tailwindcss.com/')), '');
  });

  test('a domain cookie is sent to the domain and its subdomains, and nowhere else', () => {
    const jar = new CookieJar([cookie({ domain: '.tailwindcss.com' })], at(NOW));
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/')), 'a=1');
    assert.equal(jar.headerFor(new URL('https://www.tailwindcss.com/')), 'a=1');
    assert.equal(jar.headerFor(new URL('https://nottailwindcss.com/')), '');
    assert.equal(jar.headerFor(new URL('https://paddle.com/')), '');
  });

  test('cookies for other sites in a Playwright session file are never sent to this one', () => {
    const jar = new CookieJar([cookie({ name: '__cf_bm', domain: '.paddle.com' })], at(NOW));
    assert.equal(jar.headerFor(SITE), '');
  });

  test('a domain cookie for an IP address is not sent to a longer address', () => {
    const jar = new CookieJar([cookie({ domain: '.0.0.1' })], at(NOW));
    assert.equal(jar.headerFor(new URL('http://127.0.0.1/')), '');
  });

  test('a cookie is sent only below its path, on segment boundaries', () => {
    const jar = new CookieJar([cookie({ path: '/plus' })], at(NOW));
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/plus')), 'a=1');
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/plus/login')), 'a=1');
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/plusplus')), '');
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/')), '');
  });

  test('a path ending in / matches what is below it', () => {
    const jar = new CookieJar([cookie({ path: '/plus/' })], at(NOW));
    assert.equal(jar.headerFor(new URL('https://tailwindcss.com/plus/login')), 'a=1');
  });

  test('a Secure cookie is sent over https and to loopback, never over plain http elsewhere', () => {
    const secure = [cookie({ secure: true, domain: '.example.com' }), cookie({ name: 'l', secure: true, domain: 'localhost' }),
      cookie({ name: 'v4', secure: true, domain: '127.0.0.1' }), cookie({ name: 'v6', secure: true, domain: '[::1]' })];
    const jar = new CookieJar(secure, at(NOW));
    assert.equal(jar.headerFor(new URL('https://example.com/')), 'a=1');
    assert.equal(jar.headerFor(new URL('http://example.com/')), '');
    assert.equal(jar.headerFor(new URL('http://localhost:3000/')), 'l=1');
    assert.equal(jar.headerFor(new URL('http://127.0.0.1:3000/')), 'v4=1');
    assert.equal(jar.headerFor(new URL('http://[::1]:3000/')), 'v6=1');
  });

  test('get returns the value a request to the URL would carry', () => {
    const jar = new CookieJar([cookie({ name: 'XSRF-TOKEN', value: 'tok%3D' })], at(NOW));
    assert.equal(jar.get('XSRF-TOKEN', SITE), 'tok%3D');
    assert.equal(jar.get('missing', SITE), undefined);
    assert.equal(jar.get('XSRF-TOKEN', new URL('https://example.com/')), undefined);
  });

  test('host matching is case-insensitive', () => {
    const jar = new CookieJar([cookie()], at(NOW));
    assert.equal(jar.headerFor(new URL('https://TailwindCSS.com/')), 'a=1');
  });

  test('saved cookies load back into an equivalent jar', () => {
    const jar = new CookieJar([], at(NOW));
    jar.storeFromResponse(['a=1; Path=/; Max-Age=60; Secure; HttpOnly', 'b=2; Domain=tailwindcss.com'], SITE);
    const reloaded = new CookieJar(JSON.parse(JSON.stringify(jar.toJSON())), at(NOW));
    assert.equal(reloaded.headerFor(SITE), jar.headerFor(SITE));
    assert.deepEqual(reloaded.toJSON(), jar.toJSON());
  });
});

describe('session file', () => {
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twp-session-'));
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a missing file reports that there is no session', () => {
    assert.deepEqual(readSessionFile(path.join(dir, 'absent.json')), { cookies: [], skipped: 0, problem: 'no session file' });
  });

  test('a file that is not JSON is reported, not thrown', () => {
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, '{');
    const { cookies, problem } = readSessionFile(file);
    assert.deepEqual(cookies, []);
    assert.match(problem, /^unreadable session file: /);
  });

  test('JSON without a cookie list is reported', () => {
    for (const content of ['null', '[]', '{"cookies":{}}', '"text"']) {
      const file = path.join(dir, 'shape.json');
      fs.writeFileSync(file, content);
      assert.deepEqual(readSessionFile(file), { cookies: [], skipped: 0, problem: 'session file has no cookie list' }, content);
    }
  });

  test('records missing the fields the jar reads are skipped, the rest kept', () => {
    const file = path.join(dir, 'mixed.json');
    const good = cookie();
    const bad = [null, 7, {}, cookie({ name: '' }), cookie({ value: 1 }), cookie({ domain: '' }),
      cookie({ path: 'relative' }), cookie({ expires: 'never' }), cookie({ expires: NaN }),
      // Names and values a Cookie header cannot carry, which would make every request fail.
      cookie({ value: 'caf\u20ac' }), cookie({ value: 'a\nb' }), cookie({ value: 'a;b' }),
      cookie({ name: 'a=b' }), cookie({ name: 'a b' }), cookie({ name: 'a;b' })];
    fs.writeFileSync(file, JSON.stringify({ cookies: [good, ...bad] }));
    assert.deepEqual(readSessionFile(file), { cookies: [good], skipped: bad.length, problem: null });
  });

  test('a written session reads back, readable by its owner only, with no temporary file left', () => {
    const file = path.join(dir, 'written.json');
    writeSessionFile(file, [cookie()]);
    assert.deepEqual(readSessionFile(file), { cookies: [cookie()], skipped: 0, problem: null });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  });

  test('values a browser may have stored, within Latin-1 and without separators, are kept', () => {
    const file = path.join(dir, 'latin1.json');
    const kept = [cookie({ value: 'caf\u00e9' }), cookie({ name: 'b', value: '"quoted value"' }), cookie({ name: 'c', value: '' })];
    fs.writeFileSync(file, JSON.stringify({ cookies: kept }));
    assert.deepEqual(readSessionFile(file).cookies, kept);
  });

  test('a session file in a directory that does not exist yet is written, creating it', () => {
    const file = path.join(dir, 'new', 'nested', 'session.json');
    writeSessionFile(file, [cookie()]);
    assert.deepEqual(readSessionFile(file).cookies, [cookie()]);
  });

  test('a session file that is a symbolic link is written through the link', () => {
    const real = path.join(dir, 'real-session.json');
    const link = path.join(dir, 'linked-session.json');
    fs.writeFileSync(real, '{}');
    fs.symlinkSync(real, link);

    writeSessionFile(link, [cookie()]);

    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(readSessionFile(real).cookies, [cookie()]);
  });

  test('a symbolic link to a file that does not exist yet is written through, creating it', () => {
    const real = path.join(dir, 'not-yet', 'session.json');
    const middle = path.join(dir, 'middle-link.json');
    const link = path.join(dir, 'dangling-link.json');
    fs.symlinkSync(path.join('not-yet', 'session.json'), middle);
    fs.symlinkSync(middle, link);

    writeSessionFile(link, [cookie()]);

    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(middle).isSymbolicLink(), true);
    assert.deepEqual(readSessionFile(real).cookies, [cookie()]);
  });

  test('a loop of symbolic links fails with a DownloaderError', () => {
    const link = path.join(dir, 'loop.json');
    fs.symlinkSync(link, link);
    assert.throws(() => writeSessionFile(link, [cookie()]), { name: 'DownloaderError', message: /too many symbolic links/ });
  });

  test('replaces the file rather than rewriting it', () => {
    const file = path.join(dir, 'replaced.json');
    fs.writeFileSync(file, '{}');
    const before = fs.statSync(file).ino;
    writeSessionFile(file, [cookie()]);
    assert.notEqual(fs.statSync(file).ino, before);
  });

  test('a file that cannot be replaced is written in place, readable by its owner only', () => {
    for (const code of ['EACCES', 'EPERM', 'EBUSY']) {
      const file = path.join(dir, `in-place-${code}.json`);
      fs.writeFileSync(file, '{}', { mode: 0o644 });
      const rename = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error(code), { code }); });
      try {
        writeSessionFile(file, [cookie()]);
      } finally {
        rename.mock.restore();
      }
      assert.deepEqual(readSessionFile(file).cookies, [cookie()]);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  });

  test('something that is not a file is written to, never replaced', () => {
    const rename = mock.method(fs, 'renameSync');
    try {
      writeSessionFile('/dev/null', [cookie()]);
      assert.equal(rename.mock.callCount(), 0);
    } finally {
      rename.mock.restore();
    }
    assert.equal(fs.statSync('/dev/null').isFile(), false);
  });

  test('a write that fails throws a DownloaderError and leaves no temporary file', () => {
    const occupied = path.join(dir, 'occupied');
    fs.mkdirSync(path.join(occupied, 'session.json'), { recursive: true });

    assert.throws(() => writeSessionFile(path.join(occupied, 'session.json'), [cookie()]), {
      name: 'DownloaderError', message: /^Could not save the session to /
    });
    assert.deepEqual(fs.readdirSync(occupied), ['session.json']);
  });

  test('a session file readable by others is restricted to its owner', () => {
    const file = path.join(dir, 'open.json');
    fs.writeFileSync(file, '{}', { mode: 0o644 });
    fs.chmodSync(file, 0o644);

    assert.equal(restrictSessionFile(file), null);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  test('restricting a file that cannot be changed reports why, rather than throwing', () => {
    assert.match(restrictSessionFile(path.join(dir, 'absent.json')), /ENOENT/);
  });

  test('writing replaces an existing session', () => {
    const file = path.join(dir, 'replaced.json');
    writeSessionFile(file, [cookie({ value: 'old' })]);
    writeSessionFile(file, [cookie({ value: 'new' })]);
    assert.equal(readSessionFile(file).cookies[0].value, 'new');
  });
});

describe('xsrfHeader', () => {
  const clientWith = (cookies) => new HttpClient({ timeout: 1000, jar: new CookieJar(cookies) });

  test('is the XSRF-TOKEN cookie, URL-decoded', () => {
    const client = clientWith([cookie({ name: 'XSRF-TOKEN', value: 'abc%3D%3D' })]);
    assert.equal(xsrfHeader(client, 'https://tailwindcss.com/plus/login'), 'abc==');
  });

  test('a missing cookie fails with a DownloaderError', () => {
    assert.throws(() => xsrfHeader(clientWith([]), 'https://tailwindcss.com/plus/login'), {
      name: 'DownloaderError', message: 'no XSRF-TOKEN cookie'
    });
  });

  test('a cookie for another site does not count', () => {
    const client = clientWith([cookie({ name: 'XSRF-TOKEN', domain: 'example.com' })]);
    assert.throws(() => xsrfHeader(client, 'https://tailwindcss.com/plus/login'), { message: 'no XSRF-TOKEN cookie' });
  });

  test('a cookie that is not valid URL encoding fails with a DownloaderError', () => {
    const client = clientWith([cookie({ name: 'XSRF-TOKEN', value: '%E0%A4%A' })]);
    assert.throws(() => xsrfHeader(client, 'https://tailwindcss.com/plus/login'), {
      name: 'DownloaderError', message: 'malformed XSRF-TOKEN cookie'
    });
  });
});

describe('isLoginUrl', () => {
  test('matches the login page, with or without a query or trailing slash', () => {
    assert.equal(isLoginUrl('https://tailwindcss.com/plus/login'), true);
    assert.equal(isLoginUrl('https://tailwindcss.com/plus/login/'), true);
    assert.equal(isLoginUrl('https://tailwindcss.com/plus/login?next=/plus'), true);
  });

  test('does not match pages that merely mention login', () => {
    assert.equal(isLoginUrl('https://tailwindcss.com/plus'), false);
    assert.equal(isLoginUrl('https://tailwindcss.com/plus/ui-blocks/login-forms'), false);
    assert.equal(isLoginUrl('https://tailwindcss.com/plus/ui-blocks?from=/plus/login'), false);
  });
});

describe('HttpClient', () => {
  let server;
  let base;
  const received = [];

  // Routes for the client tests.  Each records the Cookie header it received.
  const routes = {
    '/set': (request, response) => {
      response.writeHead(302, { location: '/landing', 'set-cookie': ['first=1; Path=/'] });
      response.end();
    },
    '/landing': (request, response) => {
      response.writeHead(200, { 'set-cookie': ['second=2; Path=/'] });
      response.end('landed');
    },
    '/loop': (request, response) => {
      response.writeHead(302, { location: '/loop' });
      response.end();
    },
    '/hang': () => {},
    '/slow-body': (request, response) => {
      response.writeHead(200);
      response.write('partial');
    },
    '/echo': async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        method: request.method,
        body: Buffer.concat(chunks).toString(),
        contentType: request.headers['content-type'] ?? null
      }));
    },
    '/bad-location': (request, response) => {
      response.writeHead(302, { location: 'http://[' });
      response.end();
    },
    '/data-redirect': (request, response) => {
      response.writeHead(302, { location: 'data:text/html,<div id="app" data-page="{}"></div>' });
      response.end();
    },
    '/no-location': (request, response) => {
      response.writeHead(302);
      response.end('nowhere');
    }
  };

  before(async () => {
    server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://placeholder');
      received.push({ path: url.pathname, cookie: request.headers.cookie ?? null });
      // /slow-hop/N redirects to /slow-hop/N-1 after 100ms, down to /landing.
      const hop = /^\/slow-hop\/(\d+)$/.exec(url.pathname);
      if (hop) {
        const remaining = Number(hop[1]);
        setTimeout(() => {
          response.writeHead(302, { location: remaining > 1 ? `/slow-hop/${remaining - 1}` : '/landing' });
          response.end();
        }, 100);
        return;
      }

      const route = routes[url.pathname];
      if (route) {
        route(request, response);
      } else {
        response.writeHead(404);
        response.end();
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  test('get follows redirects, keeping cookies set at every hop, and reports the final URL', async () => {
    const client = new HttpClient({ timeout: 2000 });
    received.length = 0;

    const response = await client.get(`${base}/set`);

    assert.equal(response.status, 200);
    assert.equal(response.ok, true);
    assert.equal(response.url, `${base}/landing`);
    assert.equal(response.text, 'landed');
    assert.deepEqual(received.map(r => r.cookie), [null, 'first=1']);
    assert.equal(client.jar.headerFor(new URL(base)), 'first=1; second=2');
  });

  test('send does not follow a redirect, and reports where it points', async () => {
    const client = new HttpClient({ timeout: 2000 });
    const response = await client.send('POST', `${base}/set`);
    assert.equal(response.status, 302);
    assert.equal(response.ok, false);
    assert.equal(response.location, '/landing');
    assert.equal(response.url, `${base}/set`);
    assert.equal(client.jar.headerFor(new URL(base)), 'first=1');
  });

  test('send passes the method, body and headers through', async () => {
    const client = new HttpClient({ timeout: 2000 });
    const response = await client.send('PUT', `${base}/echo`, {
      headers: { 'content-type': 'application/json' },
      body: '{"snippet_lang":"html-v4"}'
    });
    assert.equal(response.status, 201);
    assert.deepEqual(JSON.parse(response.text), {
      method: 'PUT', body: '{"snippet_lang":"html-v4"}', contentType: 'application/json'
    });
  });

  test('a request with no matching cookies sends no Cookie header', async () => {
    const client = new HttpClient({ timeout: 2000 });
    received.length = 0;
    await client.get(`${base}/landing`);
    assert.equal(received[0].cookie, null);
  });

  test('a redirect without a Location is returned rather than followed', async () => {
    const client = new HttpClient({ timeout: 2000 });
    const response = await client.get(`${base}/no-location`);
    assert.equal(response.status, 302);
    assert.equal(response.text, 'nowhere');
  });

  test('a redirect loop fails with a DownloaderError', async () => {
    const client = new HttpClient({ timeout: 5000 });
    await assert.rejects(client.get(`${base}/loop`), { name: 'DownloaderError', message: /redirected more than 10 times/ });
  });

  test('an unparseable Location fails with a DownloaderError', async () => {
    const client = new HttpClient({ timeout: 2000 });
    await assert.rejects(client.get(`${base}/bad-location`), {
      name: 'DownloaderError', message: /redirected to an invalid URL: http:\/\/\[$/
    });
  });

  test('a redirect to a URL that is not http or https is refused', async () => {
    const client = new HttpClient({ timeout: 2000 });
    await assert.rejects(client.get(`${base}/data-redirect`), { name: 'DownloaderError', message: /redirected to a data: URL/ });
  });

  test('an invalid URL fails with a DownloaderError', async () => {
    const client = new HttpClient({ timeout: 2000 });
    await assert.rejects(client.get('not a url'), { name: 'DownloaderError', message: /^GET not a url failed: / });
  });

  test('a server that never answers times out with a DownloaderError', async () => {
    const client = new HttpClient({ timeout: 150 });
    await assert.rejects(client.get(`${base}/hang`), { name: 'DownloaderError', message: /timed out after 150ms/ });
  });

  test('one timeout covers every hop of a redirect chain', async () => {
    const client = new HttpClient({ timeout: 250 });
    await assert.rejects(client.get(`${base}/slow-hop/3`), { name: 'DownloaderError', message: /timed out after 250ms/ });
  });

  test('a body that never finishes counts against the same timeout', async () => {
    const client = new HttpClient({ timeout: 150 });
    await assert.rejects(client.get(`${base}/slow-body`), { name: 'DownloaderError', message: /timed out after 150ms/ });
  });

  test('a refused connection fails with a DownloaderError naming the cause', async () => {
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));

    const client = new HttpClient({ timeout: 2000 });
    await assert.rejects(client.get(`http://127.0.0.1:${port}/`), { name: 'DownloaderError', message: /ECONNREFUSED/ });
  });
});

describe('network failure reasons', () => {
  async function reasonFor(cause) {
    const failing = mock.method(globalThis, 'fetch', () => Promise.reject(new TypeError('fetch failed', { cause })));
    try {
      return await new HttpClient({ timeout: 2000 }).get('http://site.example/').catch(error => error.message);
    } finally {
      failing.mock.restore();
    }
  }

  test('names each address\'s error for a host with several', async () => {
    const cause = Object.assign(new AggregateError([new Error('refused ::1'), new Error('refused 127.0.0.1')]), { code: 'ECONNREFUSED' });
    assert.equal(await reasonFor(cause), 'GET http://site.example/ failed: refused ::1; refused 127.0.0.1');
  });

  test('falls back to the code, then to the error itself', async () => {
    assert.equal(await reasonFor(Object.assign(new AggregateError([]), { code: 'ETIMEDOUT' })), 'GET http://site.example/ failed: ETIMEDOUT');
    assert.equal(await reasonFor(undefined), 'GET http://site.example/ failed: fetch failed');
  });
});

describe('fuzzing', () => {
  // A small deterministic generator, so a failure reproduces from the seed alone.
  function random(seed) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const PIECES = ['a', 'Z', '0', '=', ';', ' ', '.', '/', '-', '%3D', '"', ',', '\t', 'é', '\u{1F600}',
    'Domain', 'domain=', '.tailwindcss.com', 'tailwindcss.com', 'com', 'Path=', '/plus', 'Max-Age=',
    '-1', '0', '9999999999999999999', 'Expires=', 'Thu, 01 Jan 1970 00:00:00 GMT', 'Secure', 'HttpOnly',
    'SameSite=', 'None', 'strict', '&', '&quot;', '&#x27;', '&#', '{', '}', '[', ']', ':', 'data-page="'];

  function randomText(next, maxPieces) {
    const count = Math.floor(next() * maxPieces);
    let text = '';
    for (let i = 0; i < count; i++) {
      text += PIECES[Math.floor(next() * PIECES.length)];
    }
    return text;
  }

  test('parseSetCookie never throws, and every cookie it returns is one the jar can store and send', () => {
    const next = random(0x5eed);
    const jar = new CookieJar([], { now: () => NOW });

    for (let i = 0; i < 5000; i++) {
      const header = randomText(next, 16);
      const parsed = parseSetCookie(header, SITE, NOW);
      if (parsed === null) continue;

      assert.ok(parsed.name.length > 0, header);
      assert.ok(!parsed.name.includes(';') && !parsed.value.includes(';'), header);
      assert.ok(parsed.path.startsWith('/'), header);
      assert.ok(Number.isInteger(parsed.expires) && parsed.expires >= -1, header);
      assert.ok(parsed.domain === 'tailwindcss.com' || parsed.domain === '.tailwindcss.com', header);

      jar.storeFromResponse([header], SITE);
    }

    // Everything stored survives a save and reload unchanged.
    const saved = JSON.parse(JSON.stringify(jar.toJSON()));
    assert.deepEqual(new CookieJar(saved, { now: () => NOW }).toJSON(), saved);
  });

  test('parseDataPageFromHtml never throws on arbitrary markup', () => {
    const next = random(0xda7a);
    for (let i = 0; i < 5000; i++) {
      const html = `<div id="app" data-page="${randomText(next, 24)}"></div>`;
      assert.notEqual(parseDataPageFromHtml(html), undefined, html);
    }
  });
});
