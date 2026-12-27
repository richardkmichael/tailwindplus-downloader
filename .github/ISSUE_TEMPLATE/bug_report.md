---
name: Bug report
about: Something isn't working as expected
labels: bug
---

## Description

<!-- What happened?  What did you expect to happen? -->

## Steps to Reproduce

<!-- The exact command you ran.  Include all options. -->

```bash
# Via npx:
npx github:richardkmichael/tailwindplus-downloader#latest \
  --output=components.json \
  --log \
  --debug

# Or, from a local clone:
node tailwindplus-downloader.js \
  --output=components.json \
  --log \
  --debug
```

## Debug Log

<!--
Re-run with --log and --debug and paste the contents of the .log file here.
The log file is created alongside the output file with a .log extension.

The downloader replaces your email address, password and session cookies in the log with
[REDACTED ...] labels.  Check the log for them before posting it all the same.
-->

<details>
<summary>Debug log</summary>

```
paste log here
```

</details>

## Environment

<!-- Run each command and paste the output. -->

**Platform** (`uname -a`):

**Node** (`node --version`):

---

> [!WARNING]
>
> Do not attach your session file (`.tailwindplus-downloader-session.json`) or credentials file. The
> session file holds cookies that log in to your account.
