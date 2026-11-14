// A local stand-in for the TailwindPlus site, for the integration tests.
//
// It serves only what the downloader reads, in the shapes docs/TAILWINDPLUS_ARCHITECTURE.md
// records: server-rendered Inertia pages behind a Laravel session, a login form, and the
// account-wide format endpoint guarded by the XSRF header.  Cookies are set with the same
// attributes as the live site, Secure included, which browsers accept over loopback.
//
// The live login page is a React form.  This one is plain HTML with the same labels and button,
// which is all the downloader's browser login looks for, and a script that submits it the same
// way.
//
// Tests drive it through `site.state` and the options below, and read its counters afterwards.

import http from 'node:http';
import crypto from 'node:crypto';

const SESSION_COOKIE = 'tailwind_plus_session';
const SESSION_LIFETIME_SECONDS = 7200;
const BAD_CREDENTIALS = 'These credentials do not match our records.';
const REMEMBER_COOKIE = 'remember_web_59ba36addc2b2f9401580f014c7f58ea4e30989d';
const REMEMBER_LIFETIME_SECONDS = 34560000;
const FORMAT_PATTERN = /^(react|vue|html)-v(3|4)(-(system|light|dark))?$/;

// Three pages: two with modes, and one eCommerce page, whose snippets carry no mode.
const CATALOG = [
  {
    product: 'Marketing',
    productSlug: 'marketing',
    description: 'Heroes, feature sections and more.',
    categories: [{
      category: 'Page Sections',
      categorySlug: 'sections',
      subcategories: [
        { name: 'Hero Sections', slug: 'heroes', components: ['Simple centered', 'Split with image'] },
        { name: 'Feature Sections', slug: 'feature-sections', components: ['With icon grid'] }
      ]
    }]
  },
  {
    product: 'Ecommerce',
    productSlug: 'ecommerce',
    description: 'Checkout forms, shopping carts and product views.',
    categories: [{
      category: 'Components',
      categorySlug: 'components',
      subcategories: [
        { name: 'Product Lists', slug: 'product-lists', components: ['Simple'] }
      ]
    }]
  }
];

/**
 * Escapes JSON for a double-quoted HTML attribute the way the site does, apostrophes included.
 */
function escapeAttribute(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#x27;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function renderPage(page, html = '') {
  return `<!DOCTYPE html><html><body><div id="app" data-page="${escapeAttribute(JSON.stringify(page))}">${html}</div></body></html>`;
}

/**
 * The login form, with a script that submits it the way the live page's Inertia form does: a JSON
 * POST carrying the XSRF header, after which the page changes its URL to `/plus` on success, or
 * shows the error from the login page it was sent back to.  The page itself never navigates, so
 * a browser driving it sees what it sees on the live site.
 */
function loginForm(errors, extraScript) {
  const error = errors.email ? `<p role="alert">${errors.email}</p>` : '';
  return `<form action="/plus/login">
    <label for="email">Email</label><input id="email" name="email" type="email" required>
    <label for="password">Password</label><input id="password" name="password" type="password" required>
    <div id="errors">${error}</div>
    <button type="submit">Sign in to account</button>
  </form>
  <script>
    const form = document.querySelector('form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const cookie = document.cookie.split('; ').find(part => part.startsWith('XSRF-TOKEN='));
      const response = await fetch(form.action, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-xsrf-token': decodeURIComponent(cookie ? cookie.slice('XSRF-TOKEN='.length) : '')
        },
        body: JSON.stringify({ email: form.email.value, password: form.password.value, remember: true })
      });
      const landed = new URL(response.url).pathname;
      if (landed !== location.pathname) {
        history.pushState({}, '', landed);
        document.body.textContent = 'Signed in';
        return;
      }
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      document.querySelector('#errors').innerHTML = page.querySelector('#errors')?.innerHTML ?? '';
    });
    ${extraScript}
  </script>`;
}

function parseCookies(header = '') {
  const cookies = new Map();
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0) {
      cookies.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
    }
  }
  return cookies;
}

function setCookie(name, value, { maxAge = SESSION_LIFETIME_SECONDS, httpOnly = true } = {}) {
  const expires = new Date(Date.now() + maxAge * 1000).toUTCString();
  return `${name}=${value}; expires=${expires}; Max-Age=${maxAge}; path=/; secure;${httpOnly ? ' httponly;' : ''} samesite=lax`;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/**
 * Starts the site on a free loopback port.
 *
 * @param {Object} [options] - Site behaviour
 * @param {string} [options.email='user@example.com'] - Account email
 * @param {string} [options.password='correct horse'] - Account password
 * @param {string} [options.format='react-v4-system'] - The account's format when the run starts
 * @returns {Promise<Object>} `{ url, state, reset, close }`; `state` holds the account, the
 *   counters and the hooks tests set, and `reset` restores them
 */
export async function startFakeSite({
  email = 'user@example.com',
  password = 'correct horse',
  format = 'react-v4-system'
} = {}) {
  const initial = () => ({
    account: { email, password },
    format,
    sessions: new Map(),

    // Counters.
    logins: 0,
    loginAttempts: 0,
    formatChangeAttempts: 0,
    formatChanges: 0,
    componentPageRequests: 0,

    // Hooks.
    //
    // `loginPageStatus`, `loginStatus` and `formatStatus` answer the login page, the login form
    // and the format endpoint with that status instead of serving them.
    //
    // `loginPageScript` is run by the login page, after the form is on it.
    //
    // `beforeRequest(route, state)` is awaited before every request is handled, so a test can hold
    // a request back or act at a known point in a run.  `acceptWithoutSession`
    // accepts correct credentials without authenticating the session.
    //
    // `expireSessionsWhen(route, state)` is asked about every request, as `"METHOD /path"`; when
    // it returns true, every session ends and the request is answered as an unauthenticated one
    // would be.  `onSessionsExpired` runs when that happens.
    //
    // `failingPages` maps a page path to the number of times a GET of it answers 500 before
    // succeeding; Infinity never succeeds.  `anonymousPages` does the same with a 200 that
    // carries no authenticated user.  `failingFormatChanges` holds the attempt numbers, counted
    // from 1, of format changes that answer 500.
    //
    // `droppedRoutes` holds the routes, as `"METHOD /path"`, whose connection is closed without an
    // answer.
    //
    // `onLogin` runs after each successful login, and `onFormatChange` after each format change.
    //
    // `concurrentExpiry`, as `{ fromArrival, requests, lateMs }`, makes several workers find the
    // session ended at once.  Counting component page requests as they arrive, from number
    // `fromArrival` on it holds `requests` of them, ends every session, and releases them all, the
    // last one `lateMs` later, by which time the first has logged in again.
    loginPageStatus: null,
    loginPageScript: '',
    beforeRequest: null,
    concurrentExpiry: null,
    onLogin: null,
    onFormatChange: null,
    anonymousPages: new Map(),
    failingFormatChanges: new Set(),
    loginStatus: null,
    formatStatus: null,
    acceptWithoutSession: false,
    expireSessionsWhen: null,
    onSessionsExpired: null,
    failingPages: new Map(),
    droppedRoutes: new Set()
  });

  const state = initial();

  /**
   * Restores the account, the counters and the hooks, and ends every session.
   */
  function reset() {
    Object.assign(state, initial());
    componentArrivals = 0;
    heldForExpiry = [];
  }

  let base = null;

  function newSession() {
    const session = {
      id: crypto.randomBytes(20).toString('hex'),
      // Includes characters that are URL-encoded in the cookie, as the live token's base64 is.
      xsrf: `${crypto.randomBytes(18).toString('base64')}==`,
      user: null,
      flashedErrors: {},
      // The live site also sets a cookie with a random 40-character name per session.
      extraCookie: crypto.randomBytes(20).toString('hex')
    };
    state.sessions.set(session.id, session);
    return session;
  }

  /**
   * Creates a logged-in session directly, for tests that start from a saved session file.
   */
  state.createLoggedInSession = () => {
    const session = newSession();
    session.user = { email: state.account.email };
    return { [SESSION_COOKIE]: session.id, 'XSRF-TOKEN': encodeURIComponent(session.xsrf) };
  };

  function sessionCookies(session) {
    return [
      setCookie('XSRF-TOKEN', encodeURIComponent(session.xsrf), { httpOnly: false }),
      setCookie(SESSION_COOKIE, session.id),
      setCookie(session.extraCookie, 'x')
    ];
  }

  function respond(response, session, status, { body = '', location = null, headers = {} } = {}) {
    const allHeaders = { 'content-type': 'text/html; charset=utf-8', ...headers };
    if (location) {
      allHeaders.location = new URL(location, base).href;
    }
    if (session) {
      allHeaders['set-cookie'] = [...(allHeaders['set-cookie'] ?? []), ...sessionCookies(session)];
    }
    response.writeHead(status, allHeaders);
    response.end(body);
  }

  function inertia(component, session, props = {}) {
    return renderPage({
      component,
      url: '/plus',
      version: 'fake-version',
      props: { errors: {}, auth: session.user ? { user: session.user } : null, ...props }
    });
  }

  function snippetFor(componentName, isEcommerce) {
    const [framework, version, mode] = state.format.split('-');
    const snippetMode = isEcommerce ? null : mode;
    return {
      name: framework,
      language: framework === 'react' ? 'jsx' : framework,
      version: Number(version.slice(1)),
      mode: snippetMode,
      supportsDarkMode: !isEcommerce,
      preview: `<p>${componentName}</p>`,
      code: `<${framework} v${version} ${snippetMode}> ${componentName} & 'quoted' "text"`
    };
  }

  function discoveryProps() {
    return {
      products: CATALOG.map(product => ({
        name: product.product,
        url: `${base}/plus/ui-blocks/${product.productSlug}`,
        description: product.description,
        pricing_description: product.description,
        categories: product.categories.map(category => ({
          name: category.category,
          subcategories: category.subcategories.map(subcategory => ({
            name: subcategory.name,
            url: `${base}/plus/ui-blocks/${product.productSlug}/${category.categorySlug}/${subcategory.slug}`,
            components: `${subcategory.components.length} components`
          }))
        }))
      }))
    };
  }

  function findSubcategory(pathname) {
    for (const product of CATALOG) {
      for (const category of product.categories) {
        for (const subcategory of category.subcategories) {
          const path = `/plus/ui-blocks/${product.productSlug}/${category.categorySlug}/${subcategory.slug}`;
          if (path === pathname) {
            return { product, category, subcategory };
          }
        }
      }
    }
    return null;
  }

  function componentProps(found) {
    const { product, category, subcategory } = found;
    const isEcommerce = product.productSlug === 'ecommerce';

    // Each component is listed twice, once per preview variant, as on the live site.
    const components = subcategory.components.flatMap(name => ['light', 'dark'].map(preview => ({
      name,
      uuid: crypto.randomUUID(),
      preview,
      snippet: snippetFor(name, isEcommerce)
    })));

    return {
      subcategory: {
        name: subcategory.name,
        description: `${subcategory.name} description`,
        introduction: `${subcategory.name} introduction`,
        category: { name: category.category, product: { name: product.product } },
        components
      }
    };
  }

  async function handleLoginForm(request, response, session) {
    state.loginAttempts++;
    if (state.loginStatus) {
      return respond(response, session, state.loginStatus, { body: 'refused' });
    }

    // The form posts JSON; anything else would not reach the credentials check.
    if (!request.headers['content-type']?.startsWith('application/json')) {
      return respond(response, session, 415, { body: 'Unsupported Media Type' });
    }

    if (request.headers['x-xsrf-token'] !== session.xsrf) {
      return respond(response, session, 419, { body: 'Page Expired' });
    }

    const credentials = JSON.parse(await readBody(request));

    const accepted = credentials.email === state.account.email &&
      credentials.password === state.account.password;

    if (!accepted) {
      session.flashedErrors = { email: BAD_CREDENTIALS };
      return respond(response, session, 302, { location: '/plus/login' });
    }

    if (state.acceptWithoutSession) {
      return respond(response, session, 302, { location: '/plus' });
    }

    // Logging in replaces the session, and deletes the old session's random-name cookie.
    state.sessions.delete(session.id);
    const oldExtraCookie = session.extraCookie;
    const loggedInSession = newSession();
    loggedInSession.user = { email: state.account.email };
    state.logins++;
    state.onLogin?.(state);

    const cookies = [setCookie(oldExtraCookie, 'deleted', { maxAge: 0 })];
    if (credentials.remember === true) {
      cookies.push(setCookie(REMEMBER_COOKIE, crypto.randomBytes(20).toString('hex'), { maxAge: REMEMBER_LIFETIME_SECONDS }));
    }

    return respond(response, loggedInSession, 302, { location: '/plus', headers: { 'set-cookie': cookies } });
  }

  async function handleFormatChange(request, response, session) {
    state.formatChangeAttempts++;
    if (state.failingFormatChanges.has(state.formatChangeAttempts)) {
      return respond(response, session, 500, { body: 'Server Error' });
    }
    if (state.formatStatus) {
      return respond(response, session, state.formatStatus, { body: 'refused' });
    }
    if (request.headers['x-xsrf-token'] !== session.xsrf) {
      return respond(response, session, 419, { body: 'Page Expired' });
    }
    const { snippet_lang: requested } = JSON.parse(await readBody(request));
    if (!FORMAT_PATTERN.test(requested ?? '')) {
      return respond(response, session, 422, { body: 'invalid format' });
    }
    state.format = requested;
    state.formatChanges++;
    state.onFormatChange?.(state);
    return respond(response, session, 302, { location: '/plus/ui-blocks' });
  }

  function handleComponentPage(response, session, url, found) {
    state.componentPageRequests++;

    const remainingAnonymous = state.anonymousPages.get(url.pathname) ?? 0;
    if (remainingAnonymous > 0) {
      state.anonymousPages.set(url.pathname, remainingAnonymous - 1);
      return respond(response, session, 200, {
        body: inertia('ComponentCategory', { user: null }, componentProps(found))
      });
    }

    return respond(response, session, 200, { body: inertia('ComponentCategory', session, componentProps(found)) });
  }

  function handleLoginPage(response, session) {
    if (state.loginPageStatus) {
      return respond(response, session, state.loginPageStatus, { body: 'unavailable' });
    }
    if (session.user) {
      return respond(response, session, 302, { location: '/plus' });
    }
    const errors = session.flashedErrors;
    session.flashedErrors = {};
    const page = { component: 'Login', url: '/plus/login', version: 'fake-version', props: { errors, auth: null } };
    return respond(response, session, 200, { body: renderPage(page, loginForm(errors, state.loginPageScript)) });
  }

  /**
   * Routes a request that has a logged-in session.
   */
  async function handleAuthenticated(request, response, session, url) {
    const route = `${request.method} ${url.pathname}`;

    if (route === 'GET /plus') {
      return respond(response, session, 200, { body: inertia('Home', session) });
    }
    if (route === 'GET /plus/ui-blocks') {
      return respond(response, session, 200, { body: inertia('Discovery', session, discoveryProps()) });
    }
    if (route === 'PUT /plus/ui-blocks/language') {
      return await handleFormatChange(request, response, session);
    }

    const found = request.method === 'GET' ? findSubcategory(url.pathname) : null;
    if (found) {
      return handleComponentPage(response, session, url, found);
    }

    return respond(response, session, 404, { body: 'Not Found' });
  }

  /**
   * Finds the request's session, starting one when there is none, as Laravel does.
   */
  function sessionFor(request) {
    const sessionId = parseCookies(request.headers.cookie).get(SESSION_COOKIE);
    return state.sessions.get(sessionId) ?? newSession();
  }

  function endAllSessions() {
    state.sessions.clear();
    state.onSessionsExpired?.(state);
  }

  let componentArrivals = 0;
  let heldForExpiry = [];

  async function holdForConcurrentExpiry(request, url) {
    const plan = state.concurrentExpiry;
    if (!plan || request.method !== 'GET' || !findSubcategory(url.pathname)) {
      return;
    }

    componentArrivals++;
    if (componentArrivals < plan.fromArrival || heldForExpiry.length >= plan.requests) {
      return;
    }

    const released = new Promise(resolve => heldForExpiry.push(resolve));
    if (heldForExpiry.length === plan.requests) {
      endAllSessions();
      heldForExpiry.forEach((release, index) => {
        if (index === plan.requests - 1) {
          setTimeout(release, plan.lateMs);
        } else {
          release();
        }
      });
    }
    await released;
  }

  async function handle(request, response) {
    const url = new URL(request.url, base);
    const route = `${request.method} ${url.pathname}`;

    await state.beforeRequest?.(route, state);

    if (state.droppedRoutes.has(route)) {
      request.socket.destroy();
      return;
    }
    await holdForConcurrentExpiry(request, url);

    if (state.expireSessionsWhen?.(route, state)) {
      endAllSessions();
    }

    const session = sessionFor(request);

    const remainingFailures = request.method === 'GET' ? (state.failingPages.get(url.pathname) ?? 0) : 0;
    if (remainingFailures > 0) {
      state.failingPages.set(url.pathname, remainingFailures - 1);
      return respond(response, session, 500, { body: 'Server Error' });
    }

    if (route === 'GET /plus/login') {
      return handleLoginPage(response, session);
    }
    if (route === 'POST /plus/login') {
      return await handleLoginForm(request, response, session);
    }

    // Everything else under /plus requires a session.
    if (!session.user) {
      return respond(response, session, 302, { location: '/plus/login' });
    }

    return await handleAuthenticated(request, response, session, url);
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch(error => {
      response.writeHead(500);
      response.end(String(error));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    url: base,
    state,
    reset,
    close: () => new Promise(resolve => {
      server.closeAllConnections();
      server.close(resolve);
    })
  };
}
