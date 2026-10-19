# sb-plant-breakdown collector

A small Windows program that keeps the dashboard's saved sales reports up to date, so nobody has to upload files by
hand. When a collection fails, the dashboard shows the failure and keeps the last good report on screen.

## Files

- `src/lib.mjs`: pure functions, tested in `tests/collector.test.mjs` with synthetic fixtures.
- `src/browser.mjs`, `src/collect.mjs`, `src/login.mjs`, `src/upload.mjs`, `src/credentials.mjs`, `src/redact.mjs`:
  the program itself.
- `windows/`: scheduled-task scripts.

Setup, operation and recovery are in the team's private maintainer notes.
