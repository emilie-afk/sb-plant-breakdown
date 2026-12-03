# sb-plant-breakdown collector

A small Windows program that keeps the dashboard's saved sales reports up to date, so nobody has to upload files by
hand. When a collection fails, the dashboard shows the failure and keeps the last good report on screen.

## Files

- `src/lib.mjs`: pure functions, tested in `tests/collector.test.mjs` with synthetic fixtures.
- `src/browser.mjs`, `src/collect.mjs`, `src/login.mjs`, `src/upload.mjs`, `src/credentials.mjs`, `src/redact.mjs`:
  the program itself.
- `src/amazon.mjs`, `src/amazon-import.mjs`: checks an Amazon Custom Analytics child-item export against the record
  made when it was collected (selected dates, range mode, marketplace, time zone, collection time, page totals) and
  uploads it only if every check passes. Presets, partial downloads and totals that disagree with the page, the
  file's own Total line or an independent daily report are refused, never relabelled. Tested in
  `tests/collector-amazon.test.mjs` with synthetic data.
- `windows/`: scheduled-task scripts.

Setup, operation and recovery are in the team's private maintainer notes.
