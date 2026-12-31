// Unit tests for the downloader's pure logic: no network, browser or session, so these run in
// milliseconds and gate the slow smoke suite.
//
// Run with `node --test test/`, or through `npm test` which runs these first.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import {
  Redactor,
  decodeHtmlEntities,
  parseDataPageFromHtml,
  isEcommerceUrl,
  readLoginEnvironment,
  retryDecision,
  subcategoryOfRequiredFormat,
  sortSnippetsRecursively,
  Format
} from '../tailwindplus-downloader.js';

describe('readLoginEnvironment', () => {
  const credentials = { TAILWINDPLUS_EMAIL: 'user@example.com', TAILWINDPLUS_PASSWORD: 'correct horse' };

  test('an empty environment changes nothing about a login', () => {
    assert.deepEqual(readLoginEnvironment({}), { credentials: null, remember: true, tokenFromResetPage: false });
  });

  test('reads the credentials and the switches', () => {
    const env = { ...credentials, TAILWINDPLUS_REMEMBER: 'false', TAILWINDPLUS_TOKEN_FROM_RESET_PAGE: 'true' };
    assert.deepEqual(readLoginEnvironment(env), {
      credentials: { email: 'user@example.com', password: 'correct horse', source: 'environment' },
      remember: false,
      tokenFromResetPage: true
    });
  });

  test('an empty variable counts as unset', () => {
    const env = { TAILWINDPLUS_EMAIL: '', TAILWINDPLUS_PASSWORD: '', TAILWINDPLUS_REMEMBER: '' };
    assert.deepEqual(readLoginEnvironment(env), readLoginEnvironment({}));
  });

  test('refuses one credential without the other, never repeating its value', () => {
    assert.throws(() => readLoginEnvironment({ TAILWINDPLUS_PASSWORD: 'correct horse' }), error =>
      error.message === 'TAILWINDPLUS_PASSWORD is set but TAILWINDPLUS_EMAIL is not');
  });

  test('refuses a switch that is neither true nor false', () => {
    assert.throws(() => readLoginEnvironment({ TAILWINDPLUS_REMEMBER: 'no' }), /TAILWINDPLUS_REMEMBER must be true or false/);
  });
});

describe('decodeHtmlEntities', () => {
  test('decodes named entities', () => {
    assert.equal(decodeHtmlEntities('a &quot;b&quot; &lt;c&gt; &apos;d&apos;'), 'a "b" <c> \'d\'');
  });

  test('decodes decimal and hexadecimal references', () => {
    assert.equal(decodeHtmlEntities('&#39;&#x27;'), '\'\'');
  });

  test('decodes in a single pass', () => {
    // Sequential replaces would turn `&amp;` into `&` and then decode the `&quot;` that appears,
    // corrupting any page data containing a literal entity.
    assert.equal(decodeHtmlEntities('&amp;quot;'), '&quot;');
  });

  test('leaves unknown entities alone', () => {
    assert.equal(decodeHtmlEntities('&nbsp;&unknown;'), '&nbsp;&unknown;');
  });
});

describe('parseDataPageFromHtml', () => {
  test('parses the data-page attribute', () => {
    const html = '<div id="app" data-page="{&quot;props&quot;:{&quot;n&quot;:1}}"></div>';
    assert.deepEqual(parseDataPageFromHtml(html), { props: { n: 1 } });
  });

  test('returns null when absent', () => {
    assert.equal(parseDataPageFromHtml('<div id="app"></div>'), null);
  });

  test('returns null rather than throwing on malformed JSON', () => {
    assert.equal(parseDataPageFromHtml('<div data-page="{not json"></div>'), null);
  });
});

describe('isEcommerceUrl', () => {
  test('matches only eCommerce component pages', () => {
    assert.equal(isEcommerceUrl('https://tailwindcss.com/plus/ui-blocks/ecommerce/components/x'), true);
    assert.equal(isEcommerceUrl('https://tailwindcss.com/plus/ui-blocks/marketing/sections/heroes'), false);
  });
});

describe('retryDecision', () => {
  test('retries while attempts remain', () => {
    assert.equal(retryDecision(0, 3), 'retry');
    assert.equal(retryDecision(2, 3), 'retry');
  });

  test('gives up once the limit is reached', () => {
    assert.equal(retryDecision(3, 3), 'exhausted');
    assert.equal(retryDecision(4, 3), 'exhausted');
  });

  test('--retries=0 means no retry at all', () => {
    assert.equal(retryDecision(0, 0), 'exhausted');
  });

  test('an absent limit gives up rather than retrying forever', () => {
    // --retries was once declared but never carried through, leaving the limit undefined.  The
    // comparison was false for every page, so nothing was ever retried and each failure went
    // straight to exhausted -- silently, because that is also what a correct limit eventually says.
    assert.equal(retryDecision(0, undefined), 'exhausted');
  });
});

describe('Format', () => {
  test('renders framework, version and mode', () => {
    assert.equal(String(new Format('vue', 4, 'dark')), 'vue-v4-dark');
  });

  test('omits the mode when there is none', () => {
    assert.equal(String(new Format('html', 3, null)), 'html-v3');
  });

  test('accepts the object form', () => {
    assert.equal(String(new Format({ framework: 'react', version: 4, mode: 'light' })), 'react-v4-light');
  });

  test('compares by value', () => {
    assert.ok(new Format('html', 4, 'dark').equals(new Format('html', 4, 'dark')));
    assert.ok(!new Format('html', 4, 'dark').equals(new Format('html', 4, 'light')));
  });
});

describe('subcategoryOfRequiredFormat', () => {
  const pageDataFor = (snippet) => ({
    props: { subcategory: { name: 'Heroes', components: [{ name: 'One', snippet }] } }
  });
  const marketing = 'https://tailwindcss.com/plus/ui-blocks/marketing/sections/heroes';
  const ecommerce = 'https://tailwindcss.com/plus/ui-blocks/ecommerce/components/product-lists';

  test('returns the subcategory when every snippet matches', () => {
    const pageData = pageDataFor({ name: 'html', version: 4, mode: 'dark' });
    const subcategory = subcategoryOfRequiredFormat(pageData, marketing, new Format('html', 4, 'dark'));
    assert.equal(subcategory.name, 'Heroes');
  });

  test('throws when a snippet is in another format', () => {
    const pageData = pageDataFor({ name: 'html', version: 4, mode: 'light' });
    assert.throws(
      () => subcategoryOfRequiredFormat(pageData, marketing, new Format('html', 4, 'dark')),
      /Format mismatch/
    );
  });

  test('expects a null mode on eCommerce pages, whatever mode was asked for', () => {
    const pageData = pageDataFor({ name: 'html', version: 4, mode: null });
    const subcategory = subcategoryOfRequiredFormat(pageData, ecommerce, new Format('html', 4, 'dark'));
    assert.equal(subcategory.name, 'Heroes');
  });

  test('throws when there is no component data', () => {
    const pageData = { props: { subcategory: { name: 'Heroes', components: [] } } };
    assert.throws(
      () => subcategoryOfRequiredFormat(pageData, marketing, new Format('html', 4, 'dark')),
      /No component data/
    );
  });
});

describe('sortSnippetsRecursively', () => {
  test('orders snippets by name, then version, then mode', () => {
    const data = {
      Component: {
        snippets: [
          { name: 'vue', version: 4, mode: 'light' },
          { name: 'html', version: 4, mode: 'dark' },
          { name: 'html', version: 3, mode: 'light' },
          { name: 'html', version: 4, mode: 'light' }
        ]
      }
    };

    sortSnippetsRecursively(data);

    assert.deepEqual(
      data.Component.snippets.map(s => `${s.name}-v${s.version}-${s.mode}`),
      ['html-v3-light', 'html-v4-dark', 'html-v4-light', 'vue-v4-light']
    );
  });

  test('reaches snippets nested anywhere in the tree', () => {
    const data = { Product: { Category: { Sub: { Item: { snippets: [
      { name: 'vue', version: 3, mode: null },
      { name: 'html', version: 3, mode: null }
    ] } } } } };

    sortSnippetsRecursively(data);

    assert.deepEqual(data.Product.Category.Sub.Item.snippets.map(s => s.name), ['html', 'vue']);
  });
});

describe('Redactor', () => {
  const credentials = { email: 'user@example.com', password: 'p"a\\s\'s w%rd', source: 'prompt' };
  const passwordLabel = '[REDACTED password, matches prompt]';

  test('leaves text alone when nothing has been loaded', () => {
    assert.equal(new Redactor().redact('user@example.com'), 'user@example.com');
  });

  test('replaces every occurrence, naming where the value was loaded from', () => {
    const redactor = new Redactor();
    redactor.addCredentials(credentials);
    assert.equal(redactor.redact(`${credentials.email} ${credentials.password} ${credentials.password}`),
      `[REDACTED email, matches prompt] ${passwordLabel} ${passwordLabel}`);
  });

  test('replaces a password that has been quoted, inspected or URL-encoded', () => {
    const redactor = new Redactor();
    redactor.addCredentials(credentials);
    const { password } = credentials;
    assert.equal(redactor.redact(JSON.stringify({ password })), `{"password":"${passwordLabel}"}`);
    assert.equal(redactor.redact(encodeURIComponent(password)), passwordLabel);
    assert.ok(redactor.redact(inspect({ password })).includes(passwordLabel));
  });

  test('a value that differs from the one loaded gets no label', () => {
    const redactor = new Redactor();
    redactor.addCredentials({ ...credentials, password: 'correct horse' });
    assert.equal(redactor.redact('correct hors'), 'correct hors');
  });

  test('a secret that contains another is replaced whole, and labels are not searched', () => {
    const redactor = new Redactor();
    redactor.addCredentials({ email: 'password', password: 'password123', source: 'credentials file' });
    assert.equal(redactor.redact('password123 password'),
      '[REDACTED password, matches credentials file] [REDACTED email, matches credentials file]');
  });

  test('the label follows the latest source of the same value', () => {
    const redactor = new Redactor();
    redactor.addCredentials({ ...credentials, source: 'credentials file' });
    redactor.addCredentials(credentials);
    assert.equal(redactor.redact(credentials.password), passwordLabel);
  });

  test('replaces cookie values, encoded or decoded, but not short flags', () => {
    const redactor = new Redactor();
    redactor.addCookies([{ value: 'abcdefghijklmnop%3D' }, { value: '1' }]);
    assert.equal(redactor.redact('abcdefghijklmnop%3D abcdefghijklmnop= 1'),
      '[REDACTED session cookie] [REDACTED session cookie] 1');
  });

  test('replaces session headers whose values were never loaded', () => {
    const text = 'GET /plus\n  - cookie: tailwind_plus_session=new; b=2\n  - x-xsrf-token: new\n  - accept: */*';
    assert.equal(new Redactor().redact(text),
      'GET /plus\n  - cookie: [REDACTED session cookie]\n  - x-xsrf-token: [REDACTED session cookie]\n  - accept: */*');
  });

  test('compares credentials with the ones loaded, whatever their length, showing neither', () => {
    const redactor = new Redactor();
    redactor.addCredentials({ email: 'user@example.com', password: 'abc', source: 'credentials file' });
    assert.equal(redactor.compareCredentials({ email: 'user@example.com', password: 'abc' }),
      'email matches credentials file, password matches credentials file');
    assert.equal(redactor.compareCredentials({ email: 'user@example.com', password: 'ab' }),
      'email matches credentials file, password DIFFERS from credentials file');
  });

  test('an empty password matches nothing', () => {
    const redactor = new Redactor();
    redactor.addCredentials({ ...credentials, password: '' });
    assert.equal(redactor.redact('abc'), 'abc');
  });
});
