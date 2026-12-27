## Security Warnings
- Never use the timeout command to run anything.
- Do not use pkill with node and this script.

## Logging Best Practices
- Never console.log directly, always use the logger object if one exists.  The one exception is the
  top-level fatal handler, which runs after teardown has closed the logger and so has no other
  channel.

## The TailwindPlus Site

How the site itself behaves — where the page data lives, how a format change is made, how logging in
works, session cookies, URL structure — is written up in
[docs/TAILWINDPLUS_ARCHITECTURE.md](docs/TAILWINDPLUS_ARCHITECTURE.md).  Read it before changing how
the downloader reads the site, and when a download breaks in a way the logs do not explain.

It describes the site, not the downloader, so it stays accurate as the downloader changes.

## Testing Guidelines
- Run with `--log`.  It writes a debug log beside the output, same basename with a `.log` suffix.
- Leave `--output` at its default for a run limited by `--debug-short-test` or `--debug-url-file`.  It
  is timestamped and `.gitignore` matches it, so runs cannot clobber each other and downloaded
  components stay out of tracked paths.
- Give a full run an `--output`, such as `tailwindplus-components-test.json`.  Its default replaces the
  user's own download.

## Unit Tests

Cover the pure logic — entity decoding, page-data parsing, format selection, sorting, cookie
handling, the session file, the HTTP client against a loopback server, and the diff tool's
comparison logic.  No network beyond loopback, and they finish in about a second, so reach for these
first:

```bash
npm run test:unit    # unit tests only
npm test             # unit tests, then the integration tests, then the smoke suite
```

## Integration Tests

Run the whole downloader against a local stand-in for the site, `test/integration/fake-site.js`:
logging in, sessions, re-authentication, interrupts and failed requests.  They need no account and
no network beyond loopback, and take about 15 seconds.

```bash
npm run test:integration
```

`TAILWINDPLUS_BASE_URL` points the downloader at the stand-in.  When the site changes in a way the
downloader has to follow, change the stand-in to match, so these tests keep describing the real
site.

## Smoke Tests

Run the full suite from the repo root:

```bash
bash test/smoke-test.sh
```

Each run writes to a fresh `test/smoke-test-runs/run.PID/` directory so runs never overwrite each other and concurrent runs are safe.

Every test that downloads needs a session or credentials file and skips without one, so a
credential-free run covers argument handling, the abort paths and the diff tool.  CI runs in that
configuration; a real download is exercised by the weekly tailwindplus-monitor workflow instead.

Run only tests whose names contain a filter string (case-sensitive):

```bash
bash test/smoke-test.sh "auth"                     # all auth tests
bash test/smoke-test.sh "auth: credentials"        # one specific test
bash test/smoke-test.sh "JSON"                     # all JSON output tests
bash test/smoke-test.sh "non-TTY"                  # just the non-TTY abort tests
```

To debug a login or session failure, run with `--log --debug`.  The log records each step of the
login, with its HTTP status and redirect target, and never the credentials or cookie values.

Each test is self-contained in its own numbered subdirectory under `run.PID/` (e.g. `01-json-basic/`, `05-dir-exists-aborts/`).  Each test sets up its own preconditions and writes output to `output.json` or `output/` within its subdir.  Passing tests are cleaned up automatically; only failing test subdirs remain for inspection.  Check the relevant `output.log` file when a test fails.

## Testing a release tag via npx

Smoke-test with the URL file, leaving the output at its default.  With a URL file, that names the download and its
log `tailwindplus-components-<timestamp>`, which the repository ignores and which no earlier run
can clobber:

```bash
npx github:richardkmichael/tailwindplus-downloader#<tag> \
  --debug-url-file=test/many-test-urls.txt \
  --log
```

A successful run logs: "10 URLs … 92 individual components".

## Linting
- Run eslint as: `npm run lint:fix` (uses `eslint.config.cjs`; plain `npx eslint` won't pick up the config)
- To lint a specific file: `npx eslint --config eslint.config.cjs --fix <FILE>`
- Run shellcheck on shell scripts: `shellcheck test/smoke-test.sh`

## Commit Message Format

Use conventional commits:
- `feat:` — new user-visible feature
- `fix:` — bug fix
- `perf:` — performance improvement
- `refactor:` — code restructuring, no behavior change
- `chore:` — maintenance, deps, tooling
- `docs:` — documentation only
- `test:` — tests only
- Add `BREAKING CHANGE: <description>` in the commit body for breaking changes

Multi-part changes: use bullet points in the body.
