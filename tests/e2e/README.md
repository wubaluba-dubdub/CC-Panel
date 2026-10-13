# The browser test

One Chromium, one panel booted from `dist/`, and a walk through the screens: sign in,
the project list, the Files tab (folder, file, editor, conflict, upload, download,
rename, delete), the command palette, and the same listing again in Persian. After
**every** step the walk asserts three empty lists:

1. `securitypolicyviolation` events, collected in the page itself
   (`document` and `window`, de-duplicated) before any of the page's scripts run;
2. the console text Chrome writes for a blocked resource;
3. `pageerror` — an uncaught exception.

Console errors that are not CSP — Chrome logging the panel's own intentional `412` and
`409` responses — are collected and printed in the run summary, never asserted: they are
correct behaviour, and a test that failed on them would be testing Chrome's logging.

## Running it

```sh
npm run test:e2e        # build, then playwright test
```

The build step is not optional: the walk starts `dist/server/index.js`, the same artefact
the container runs, so a stale `dist/` would be testing yesterday's code. There is no
`webServer` in `playwright.config.ts` and no browser download at install time — the run
needs a Chromium in the Playwright cache (`npx playwright install chromium` on a machine
that does not have one) and nothing else.

## What the run provides

`helpers.ts` boots a panel as a child process with an allowlisted environment: a temp
data directory outside the repository, a random base path, a random master key and a
random admin password. Two-factor is enrolled over HTTP through the same three endpoints
the setup screen uses, with a code from the *previous* thirty-second step, so the code the
browser then signs in with is never a replay.

Nothing generated is ever printed. Every console line and page error is redacted on
capture, the panel's own output is printed only when a step fails (also redacted), and the
walk refuses to take a screenshot while a password, a code or any secret material is on
screen. Screenshots go to `~/m22-prompts/m23-e2e-shots/` at 1280×800 and are overwritten
on each run.

## One walk, one session

The nine steps share one browser context and one document — the panel is a single-page
app and the walk never reloads it. That is deliberate, and it has one consequence worth
knowing before editing: **a failing step ends the walk.** Playwright restarts the worker
after a failure, `beforeAll` boots a fresh, signed-in-from-scratch panel, and every later
step then reports a second, unrelated failure. Read the first failure only.

## The download step

Step 6 is the one that proves a download rather than a link. It registers
`page.waitForEvent('download')` **before** clicking, so a navigation instead of a save
fails there rather than passing quietly; then it asserts `failure()` is null, that
`suggestedFilename()` is the Persian name of the fixture step 5 uploaded, and that every
byte Chrome saved equals a byte of that fixture. The file is saved outside the repository
and removed in a `finally`. The page URL is compared internally before and after the
click, so the assertion can fail without ever printing the base path.
