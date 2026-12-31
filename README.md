# TailwindPlus Downloader

> [!NOTE]
> A TailwindPlus account is required.  The site serves nothing under `/plus` without a session, so
> every run logs in.

A downloader for TailwindPlus components (HTML, React, Vue) across Tailwind CSS v3 and v4 in
system, light, and dark modes. Includes a diff tool to compare any two formats, between downloads or
within one.

Download to a single JSON file (default) or directory tree of components, for multiple use-cases.

## Quick start

```bash
npx github:richardkmichael/tailwindplus-downloader#latest
```

Takes about a minute. You will be prompted for TailwindPlus credentials; the session is saved
automatically for re-use.

The components are saved in one place, whichever directory you run it from. To update them, run it
again.

| System       | Newest download                                          |
| ------------ | -------------------------------------------------------- |
| Mac or Linux | `~/.local/share/tailwindplus-downloader/components.json` |
| Windows      | `%LOCALAPPDATA%\tailwindplus-downloader\components.json` |

## Setup

`npx` requires no installation, and nothing beyond Node.js: the downloader logs in and reads the
site with plain HTTP requests, so no browser is downloaded or launched.

To use the agent skill, clone the repo and symlink, or copy the
[`contrib/tailwind-plus/`](contrib/tailwind-plus/) directory from GitHub:

```bash
git clone https://github.com/richardkmichael/tailwindplus-downloader
```

With a clone, in-repo commands are also available:
- `npx twp-downloader`
- `npx twp-diff`
- `npx twp-create-skeleton`

## Output

The JSON format is saved in a default location, and the directory format in a timestamped directory in
the current one. `--output` saves either somewhere else.

### JSON (default)

Downloads all components to a single JSON file. See [Data Format](#data-format).

Use with the [TailwindPlus MCP server](https://github.com/richardkmichael/mcp-tailwindplus), use the
agent skill, or query directly with `jq`.

With `--log`, the log of the last run is beside it as `components.log`.

Until version 6, both files are also in the current directory, where earlier versions saved them, as
`tailwindplus-components-[TIMESTAMP].json` and `.log`. If a script of yours reads them there, add
`--output` to the script. The two names are for one file, so it uses disk space once, unless the
directories are on different disks.

A new download replaces `components.json`, and the one it replaces is kept beside it as
`components-previous.json`, for the [diff tool](#diff). If some pages cannot be downloaded, the
result is saved as `components-incomplete.json`, and the others stay as they are. On a Mac or Linux,
`XDG_DATA_HOME` replaces `~/.local/share` if it is set.

```bash
# → ~/.local/share/tailwindplus-downloader/components.json
npx github:richardkmichael/tailwindplus-downloader#latest

# → ./twp.json
npx github:richardkmichael/tailwindplus-downloader#latest --output ./twp.json
```

### Directory

Downloads each component snippet as an individual file in a directory tree. See [Data Format](#data-format).

Agents can discover and read components using CLI tools (`ls`, `cat`, etc.) without loading the full
JSON into context.

```bash
# → tailwindplus-components-[TIMESTAMP]/
npx github:richardkmichael/tailwindplus-downloader#latest --output-format=dir

npx github:richardkmichael/tailwindplus-downloader#latest --output-format=dir --output=./twp
```

## Credentials

Eventually the saved session will expire and you will be prompted for credentials again.  To avoid
prompting, save credentials as a JSON file:

```bash
echo '{"email": "your-email@example.com", "password": "your-password"}' > .tailwindplus-downloader-credentials.json
```

Or set them in the environment, which is used before the file:

| Variable                             | Meaning                                                          |
| ------------------------------------ | ---------------------------------------------------------------- |
| `TAILWINDPLUS_EMAIL`                 | Account email                                                    |
| `TAILWINDPLUS_PASSWORD`              | Account password                                                 |
| `TAILWINDPLUS_REMEMBER`              | `false` for a session that ends two hours after its last use     |
| `TAILWINDPLUS_TOKEN_FROM_RESET_PAGE` | `true` to log in without loading the login page; see below       |

### In a cloud environment

Some cloud environments keep secrets outside the machine and have a proxy add them to requests, so a
program there never holds the real password.  In a Claude Code cloud environment:

1. Allow the domain `tailwindcss.com`.
2. Add a network secret of type Body parameter for `tailwindcss.com`, with the path prefix
   `/plus/login` and two parameters, `email` and `password`, holding the real values.
3. Set these environment variables.  The proxy replaces the two placeholders in the login request.

```bash
TAILWINDPLUS_EMAIL=placeholder
TAILWINDPLUS_PASSWORD=placeholder
TAILWINDPLUS_REMEMBER=false
TAILWINDPLUS_TOKEN_FROM_RESET_PAGE=true
NODE_USE_ENV_PROXY=1
```

That proxy refuses to load the login page, because a GET has no body to put the secret in.  The login
needs a token from a page of the site, so `TAILWINDPLUS_TOKEN_FROM_RESET_PAGE` reads it from the
password reset page instead.  Nothing is submitted there, and no password is reset.
`NODE_USE_ENV_PROXY` makes Node.js use the proxy.

The session cookies do reach the machine, in the saved session file.

## Using with an agent

### MCP Server

> [!TIP]
> Use the [TailwindPlus MCP server](https://github.com/richardkmichael/mcp-tailwindplus).  It uses the JSON file from the downloader.

Ask for a component:

```
> I need a simple one-line search input to put in the app header.

 mcp-tailwindplus - Get Component by Full Name (MCP)(full_name: "Application UI.Forms.Input Groups.Input with leading icon", framework: "react", tailwind_version: "4")
  ⎿  {
       "version": "2025-07-14-204017",
       "full_name": "Application UI.Forms.Input Groups.Input with leading icon",
     … +15 lines (ctrl+r to expand)

 mcp-tailwindplus - Get Component by Full Name (MCP)(full_name: "Application UI.Forms.Input Groups.Input with keyboard shortcut", framework: "react", tailwind_version: "4")
  ⎿  {
       "version": "2025-07-14-204017",
       "full_name": "Application UI.Forms.Input Groups.Input with keyboard shortcut",
     … +16 lines (ctrl+r to expand)


 Perfect! Here are two ideal options for a header search input:

  1. Input with Leading Icon

  Application UI.Forms.Input Groups.Input with leading icon
  - Simple search input with magnifying glass icon
  - Just swap the EnvelopeIcon for MagnifyingGlassIcon
  - Clean, compact design perfect for headers

  2. Input with Keyboard Shortcut

  Application UI.Forms.Input Groups.Input with keyboard shortcut
  - Shows "⌘K" shortcut hint
  - Modern search UX that users expect
  - Great for power users

  For a header, I'd recommend the first one with a search icon - it's the most recognizable and space-efficient.
```

### Agent skill

A skill in [`contrib/tailwind-plus/`](contrib/tailwind-plus/) allows the agent to automatically
browse and read components from the directory output when asked to build UI. See [Setup](#setup) for
installation options.

Install by symlinking into a skills directory:

```bash
# Global
ln -s /path/to/tailwindplus-downloader/contrib/tailwind-plus ~/.claude/skills/tailwind-plus

# Project
ln -s /path/to/tailwindplus-downloader/contrib/tailwind-plus .claude/skills/tailwind-plus
```

### Skeleton file

The full JSON file is too large for LLM context. A skeleton file contains component names without
code, allowing the LLM to search names and use `jq` to fetch specific component code on demand via a
command execution MCP server.

```bash
# Within the repo:
npm run create-skeleton
npm run create-skeleton -- twp.json   # specific file (note: -- is required by npm)

# Via npx:
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-create-skeleton
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-create-skeleton twp.json
```

Add the skeleton file as context to a coding session. Example `jq` query:

```
jq '.tailwindplus.Marketing."Page Sections"."Hero Sections"."Simple centered".snippets[] | select(.name == "html" and .version == 4) | .code' --raw-output path/to/twp.json
```

## Additional usage

```bash
# Help (includes all options and debug flags)
npx github:richardkmichael/tailwindplus-downloader#latest --help

# Adjust workers (default 15)
npx github:richardkmichael/tailwindplus-downloader#latest --workers 10

# Overwrite existing output without prompting (useful in scripts)
npx github:richardkmichael/tailwindplus-downloader#latest --output=./twp --overwrite

# Custom credentials or session file
npx github:richardkmichael/tailwindplus-downloader#latest --credentials ./my-credentials.json
npx github:richardkmichael/tailwindplus-downloader#latest --session ./my-session.json

# Times to retry a page that fails to download (default 3)
npx github:richardkmichael/tailwindplus-downloader#latest --retries 5

# Print the resolved configuration and exit
npx github:richardkmichael/tailwindplus-downloader#latest --show-config
```

Within the repo, or with a global install, short-form aliases are available:
`npx twp-downloader`, `npx twp-diff`, `npx twp-create-skeleton`.

## Limitations

Do not change the format in the TailwindPlus web UI while a download is running. The downloader sets
the account format and verifies that pages come back in it, so a change made underneath the run
fails jobs with a format mismatch.

## Diff

Works with the JSON single file output to compare components between downloads, and to compare one
format against another. The diff tool is helpful because TailwindPlus undergoes small fixes for
which there is no changelog.

```bash
# Compare the newest download with the previous one
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff

# Compare specific files
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff --old-file old.json --new-file new.json

# List only the components added or removed
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff --names-only

# Help
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff --help
```

Without file names, it compares the two downloads in the [default location](#json-default). If the
current directory has two or more named `tailwindplus-components-[TIMESTAMP].json`, it compares the
two newest of those instead.

It prints each component that changed, was added or was removed, and each product or subcategory
description that changed, then a summary.  Changed code is written to `diffs/`, one file for each
format, replacing the diffs of an earlier run.  `--verbose` also shows progress and what did not
change.

Only the code is compared.  A snippet's preview is left out, because small changes to the preview
page itself change nearly every one.

The exit code follows `diff`, so a script can tell whether anything changed:

| Exit code | Meaning                                                                    |
| --------- | -------------------------------------------------------------------------- |
| 0         | Nothing differs                                                            |
| 1         | A component or description differs, or a component was added or removed    |
| 2         | No answer: a bad option, a file that cannot be read, or nothing to compare |

### Comparing formats

`--from` and `--to` name a format outright, using the same `framework-vN-mode` names the downloader
uses in its output and in directory-tree filenames.  Any format can be compared against any other,
across frameworks, versions and modes, and either side can come from either file.

```bash
# What a mode changes, within a single download
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff \
  --file components.json --from html-v4-light --to html-v4-dark

# How two frameworks differ, within a single download
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff \
  --file components.json --from html-v4-system --to vue-v4-system

# One format, between two downloads
npx --package=github:richardkmichael/tailwindplus-downloader#latest -- twp-diff \
  --old-file old.json --new-file new.json --from react-v4-dark --to react-v4-dark
```

`--file` reads both sides from one download.  `--from` and `--to` replace `--tw`, `--tw-from`,
`--tw-to` and `--framework`, which continue to work on their own.

A format written without a mode, `html-v4`, names the mode-less format.  eCommerce components are
downloaded that way and exist in 6 formats rather than 18, so asking a mode of them cannot match:
they are skipped, and the run reports how many were skipped and why.

## Dependencies

- Node.js on a current LTS line — 22, 24 or 26 — and npm.  Odd-numbered releases are not
  long-term support lines and are not supported; `npm` warns rather than refusing, so a run on one
  may fail in less obvious ways.
- git — optional, provides better diffs (recommended)

## Data Format

### JSON output

The downloader produces a JSON file with this structure:

```json
{
  "version": "2025-07-14-235056",
  "downloaded_at": "2025-07-14T23:50:56Z",
  "component_count": 33,
  "download_duration": "27.2s",
  "downloader_version": "3.4.0",
  "descriptions": {
    "products": {
      "Marketing": {
        "description": "Heroes, feature sections, newsletter sign up forms — ...",
        "pricing_description": "Heroes, feature sections, newsletter sign up forms — ..."
      }
    },
    "subcategories": {
      "Marketing.Page Sections.Hero Sections": {
        "description": "Hero section examples for Tailwind CSS, designed and built ...",
        "introduction": "Use these Tailwind CSS hero section examples to add ..."
      }
    }
  },
  "tailwindplus": {
    "Marketing": {
      "Page Sections": {
        "Hero Sections": {
          "Simple centered": {
            "name": "Simple centered",
            "snippets": [
              {
                "code": "<div class=\"...\">...</div>",
                "language": "html",
                "mode": "light",
                "name": "html",
                "preview": "...",
                "supportsDarkMode": true,
                "version": 4
              },
              {
                "code": "<div class=\"dark:bg-gray-900...\">...</div>",
                "language": "html",
                "mode": "dark",
                "name": "html",
                "preview": "...",
                "supportsDarkMode": true,
                "version": 4
              },
              {
                "code": "<div className=\"...\">...</div>",
                "language": "jsx",
                "mode": "light",
                "name": "react",
                "preview": "...",
                "supportsDarkMode": true,
                "version": 4
              },
              {
                "code": "<div className=\"dark:bg-gray-900...\">...</div>",
                "language": "jsx",
                "mode": "dark",
                "name": "react",
                "preview": "...",
                "supportsDarkMode": true,
                "version": 4
              }
            ]
          }
        }
      }
    }
  }
}
```

The `descriptions` section holds the prose TailwindPlus publishes for each product and
subcategory.  It sits beside the component tree rather than on its nodes, so the tree stays a
plain name-keyed hierarchy.  Subcategory keys are the dotted `product.category.subcategory` path
into that tree.  Categories and components have no descriptions upstream.

### Directory output

```
tailwindplus-components-[TIMESTAMP]/
├── metadata.json
├── descriptions.json
└── Marketing/
    └── Page Sections/
        └── Hero Sections/
            └── Simple centered/
                ├── v3/
                │   ├── html-light.html
                │   ├── html-dark.html
                │   ├── html-system.html
                │   ├── react-light.jsx
                │   ├── react-dark.jsx
                │   ├── react-system.jsx
                │   ├── vue-light.vue
                │   └── ...
                └── v4/
                    ├── html-light.html
                    └── ...
```

## How It Works

TailwindPlus renders each page's component data into the HTML as JSON, so the code is read out of
the response rather than off the rendered page.  Every step is a plain HTTP request.

1. Prompts for credentials, if not provided, and logs in to establish a session
2. Saves the session automatically, to use it on the next run -- no need to store credentials
3. Reads the component hierarchy from the discovery page
4. Sets the format -- framework, TailwindCSS version and mode -- with a single request
5. Runs workers to fetch component pages in parallel
6. Organizes the result into a hierarchy (JSON file or directory) matching the site

Logging in is a request too: the credentials are posted to the login form, as the site's own page
does, and the session cookies it returns are saved.  No browser is involved at any point.

## Development

### Code Quality

This project uses ESLint for code quality control.

```bash
# Check code style
npm run lint

# Fix auto-fixable issues
npm run lint:fix
```

CI also runs ShellCheck against the smoke-test harness, so check that before pushing changes to it:

```bash
shellcheck test/smoke-test.sh
```

### Testing

Unit tests cover the pure logic -- entity decoding, page-data parsing, format selection, sorting,
cookie handling and the session file -- and need no network.

```bash
npm run test:unit
```

Integration tests run the whole downloader against a local stand-in for the site, covering logging
in, sessions and failed requests.  They need no account.

```bash
npm run test:integration
```

The smoke tests cover option permutations (JSON and directory output, `--overwrite`, `--log`,
default timestamped paths, interrupts) using real downloads.  Every test that downloads skips
itself unless a session or credentials file is present, leaving argument handling, the abort paths
and the diff tool to run without an account.

```bash
npm run smoke-test    # smoke tests only
npm test              # unit tests, then integration tests, then smoke tests
```

### The `latest` tag

`latest` floats: every final release moves it onto that release, which is what makes the `#latest`
install commands above resolve to the newest version.  Installs re-read the tag from the remote
each time, so they always get the current one.

A clone does not.  It keeps whatever `latest` pointed at when it was cloned, and neither `git pull`
nor `git fetch --tags` will move it -- git declines to overwrite a tag it already holds, reporting
`[rejected] latest -> latest (would clobber existing tag)` and still exiting 0, so it is easy to
miss.  To update it:

```bash
git fetch origin --force refs/tags/latest:refs/tags/latest
```

Prefer that to `git fetch --tags --force`, which force-updates every tag whose name matches one on
the remote -- including any local tag of your own that happens to share a name.
