// collector/src/amazon-import.mjs — checks one Amazon Custom Analytics
// child-item export against its collection record and, only if every check
// passes, uploads it to shared storage with the collector key.
//
//   node src/amazon-import.mjs --config config.local.json --file "<export.xlsx>"
//        [--record "<export.xlsx>.collection.json"] [--daily "<by-day.csv>"]
//        [--skip-independent-check] [--dry-run]
//
// The collection record is written at export time (see collector/README.md,
// "Amazon"). It holds the selected dates, range mode, on-page range label,
// marketplace, reporting time zone, collection time and the page's totals.
//
// A refused file is never uploaded: it is copied to quarantine and the
// failure is reported to the dashboard (code and a short reason only). A
// private run record (checks, totals, file hash, result) is written to the
// collector's local runs folder, never to the repository.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { EXIT, parseCsv, validateConfig, isMainModule } from './lib.mjs';
import { scrub, safeError } from './redact.mjs';
import { checkRecord, checkFileName, parseExport, fileTotals, checkPageTotals, dailyTotals,
  checkIndependent, buildPayload, AMAZON_FORMAT } from './amazon.mjs';

const require = createRequire(import.meta.url);
const XLSX = require('../../vendor/sheetjs/0.20.3/xlsx.full.min.js');

const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : null; };
const flag = (n) => argv.includes('--' + n);
const log = (...a) => console.log(scrub(a.join(' ')));

export async function main() {
  const cfgPath = arg('config') || 'config.local.json';
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^﻿/, '')); }
  catch (e) { console.error('Cannot read config ' + cfgPath + ': ' + safeError(e)); return EXIT.CONFIG; }
  const cfgErrs = validateConfig(cfg);
  if (cfgErrs.length) { console.error(cfgErrs.join('\n')); return EXIT.CONFIG; }
  const amz = Object.assign({ marketplace: 'United States', requireIndependentCheck: true, freshMinutes: 120 }, cfg.amazon || {});
  const file = arg('file');
  if (!file) { console.error('--file is required.'); return EXIT.CONFIG; }
  const recPath = arg('record') || file + '.collection.json';
  const dryRun = flag('dry-run');
  if (!dryRun && !cfg.workerUrl) { console.error('workerUrl is not set; use --dry-run or set it.'); return EXIT.CONFIG; }

  const { localPaths } = await import('./browser.mjs');
  const paths = localPaths(cfg);
  for (const d of [paths.base, paths.runs, paths.quarantine]) fs.mkdirSync(d, { recursive: true });

  const originalName = path.basename(file);
  const run = { kind: 'amazon-import', startedAt: new Date().toISOString(), file: originalName, record: null,
                checks: [], totals: {}, sha256: null, result: null };
  let rec = null;
  const finish = (code) => {
    run.finishedAt = new Date().toISOString();
    const stamp = run.startedAt.replace(/[:.]/g, '-');
    try { fs.writeFileSync(path.join(paths.runs, `amazon_${stamp}.json`), JSON.stringify(run, null, 1)); } catch { /* best effort */ }
    return code;
  };
  const refuse = async (c) => {
    run.result = { outcome: 'refused', code: c.code, message: c.message };
    log('REFUSED (' + c.code + '): ' + c.message);
    if (fs.existsSync(file)) {
      try { fs.copyFileSync(file, path.join(paths.quarantine, `amazon_${Date.now()}_${originalName}`)); } catch { /* best effort */ }
    }
    if (!dryRun) {
      const { reportFailure } = await import('./upload.mjs');
      const { ingestSecret } = await import('./credentials.mjs');
      let secret = null; try { secret = ingestSecret(cfg); } catch { /* reported below */ }
      if (secret) await reportFailure({ source: 'amazon', reportScope: AMAZON_FORMAT, errorCode: 'validation_failed',
        period: rec && rec.selected_start ? { start: rec.selected_start, end: rec.selected_end } : null,
        message: c.code + ': ' + c.message, client: 'collector amazon import' }, { workerUrl: cfg.workerUrl, secret });
    }
    return finish(EXIT.VALIDATION_FAILED);
  };
  const step = (name, c) => { run.checks.push({ check: name, ok: !!c.ok, code: c.code || null }); return c; };

  // 1-2: the collection record
  try { rec = JSON.parse(fs.readFileSync(recPath, 'utf8').replace(/^﻿/, '')); }
  catch (e) { return refuse({ code: 'record_incomplete', message: 'Cannot read the collection record ' + path.basename(recPath) + '.' }); }
  run.record = rec;
  let c = step('record', checkRecord(rec, { marketplace: amz.marketplace, timeZone: cfg.timeZone }));
  if (!c.ok) return refuse(c);

  // 3: the file itself
  c = step('file_name', checkFileName(originalName));
  if (!c.ok) return refuse(c);
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { return refuse({ code: 'incomplete_download', message: 'Cannot read the file.' }); }
  run.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const st = fs.statSync(file);
  const ageMin = (st.mtimeMs - Date.parse(rec.collected_at_utc)) / 60000;
  c = step('fresh_file', ageMin >= -5 && ageMin <= amz.freshMinutes ? { ok: true }
    : { ok: false, code: 'stale_file', message: `The file was saved ${Math.round(ageMin)} min from the recorded collection time; it may not be this export.` });
  if (!c.ok) return refuse(c);
  let wb = null;
  try { wb = XLSX.read(buf); } catch { wb = null; }
  const px = parseExport(wb, XLSX);
  c = step('workbook', px.check);
  if (!c.ok) return refuse(c);
  const totals = fileTotals(px.parsed);
  run.totals.file = totals;
  run.totals.page = rec.page_totals;

  // 4: same as the page at export time
  c = step('page_totals', checkPageTotals(totals, rec.page_totals));
  if (!c.ok) return refuse(c);

  // 5: independent daily report for exactly the selected days
  if (flag('skip-independent-check')) {
    if (amz.requireIndependentCheck) return refuse({ code: 'independent_missing', message: 'The independent check is required by the config (amazon.requireIndependentCheck).' });
    run.checks.push({ check: 'independent', ok: true, code: 'skipped' });
  } else {
    let daily = null;
    const dailyPath = arg('daily');
    if (dailyPath) {
      try { daily = dailyTotals(parseCsv(fs.readFileSync(dailyPath, 'utf8')), rec.selected_start, rec.selected_end); }
      catch (e) { daily = { error: 'Cannot read the daily report.' }; }
      if (daily.totals) run.totals.daily = daily.totals;
    }
    c = step('independent', checkIndependent(totals, daily));
    if (!c.ok) return refuse(c);
  }

  // Upload: the selected period, the original file name.
  const conv = buildPayload(px.parsed, rec, originalName);
  if (!conv.ok) return refuse({ code: 'payload', message: conv.reason });
  log(`Checks passed: ${px.parsed.rowCount} rows, ${totals.units} units, $${totals.ordered_sales} ordered sales, ` +
      `${rec.selected_start} → ${rec.selected_end} (${rec.range_mode}).`);
  if (dryRun) { run.result = { outcome: 'dry_run' }; log('Dry run: nothing uploaded.'); return finish(EXIT.OK); }
  const { uploadReport } = await import('./upload.mjs');
  const { ingestSecret } = await import('./credentials.mjs');
  let secret;
  try { secret = ingestSecret(cfg); } catch (e) { console.error(safeError(e)); return finish(EXIT.CONFIG); }
  const up = await uploadReport(conv.payload, { workerUrl: cfg.workerUrl, secret });
  run.result = { outcome: up.ok ? up.outcome : 'upload_failed', httpStatus: up.httpStatus, reportId: up.reportId || null,
                 revision: up.revision || null, overlaps: (up.overlaps || []).length, errors: up.errors || null };
  if (!up.ok) {
    try { fs.copyFileSync(file, path.join(paths.quarantine, `amazon_${Date.now()}_${originalName}`)); } catch { /* best effort */ }
    log('Upload failed or refused: ' + (up.error || up.httpStatus));
    return finish(EXIT.UPLOAD_FAILED);
  }
  log(up.outcome === 'unchanged' ? 'Already in shared storage (unchanged).' : `Uploaded: revision ${up.revision}.`);
  return finish(EXIT.OK);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  main().then(code => process.exit(code)).catch(e => { console.error(safeError(e)); process.exit(EXIT.UPLOAD_FAILED); });
}
