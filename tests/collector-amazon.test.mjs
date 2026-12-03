// Amazon Custom Analytics import checks (collector/src/amazon.mjs) and the
// command (collector/src/amazon-import.mjs). Synthetic data only: invented
// ASINs, titles and figures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ROOT } from './load.mjs';
import { makeD1 } from './d1shim.mjs';
import worker from '../worker/src/index.js';
import * as A from '../collector/src/amazon.mjs';
import { parseCsv } from '../collector/src/lib.mjs';

const require = createRequire(import.meta.url);
const XLSX = require(path.join(ROOT, 'vendor/sheetjs/0.20.3/xlsx.full.min.js'));

const HEAD = ['Parent ASIN', 'Parent Item Name', 'ASIN', 'Item name', 'Sessions', 'Session Percentage (%)',
  'Session percentage B2B (%)', 'Page views', 'Page Views - Total - B2B', 'Featured Offer rate',
  'Featured offer percentage (B2B) (%)', 'Ordered units', 'B2B total ordered units', 'Unit Session Percentage (%)',
  'Unit session percentage B2B (%)', 'Ordered revenue ($)', 'B2B total ordered product sales ($)', 'Total order items',
  'B2B total ordered items'];
const link = (a) => ({ t: 's', f: `HYPERLINK("https://amazon.com/dp/${a}", "${a}")`, v: '' });

// Two products; Total line first, as Amazon writes it.
function workbookBuffer({ total = [300, 7, 70, 6], dropAsin = false } = {}) {
  const aoa = [HEAD,
    ['Total', '', '', '', total[0], 1, 0, 400, 0, 0.9, 0, total[1], '', 0.02, 0, total[2], '', total[3], ''],
    ['', 'Synthetic Parent A', '', 'Synthetic Echeveria Alpha', 200, 0.66, 0, 260, 0, 0.95, 0, 5, '', 0.025, 0, 50, '', 4, ''],
    ['', 'Synthetic Parent B', '', 'Synthetic Haworthia Beta', 100, 0.34, 0, 140, 0, 0.9, 0, 2, '', 0.02, 0, 20, '', 2, '']];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws.A3 = link('B0SYNPAR01'); ws.C3 = link('B0SYNCHD01');
  ws.A4 = link('B0SYNPAR02'); if (!dropAsin) ws.C4 = link('B0SYNCHD02');
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'metric-data');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
const record = (over = {}) => Object.assign({
  selected_start: '2026-11-10', selected_end: '2026-11-11', range_mode: 'Custom date range',
  range_label_on_page: '11/10/2026 - 11/11/2026', marketplace: 'United States (sellercentral.amazon.com)',
  reporting_timezone: 'America/Los_Angeles', collected_at_utc: '2026-12-03T08:43:53Z',
  page_totals: { units: 7, ordered_sales: 70, order_items: 6, sessions: 300 }
}, over);
const DAILY = [
  'Date,Ordered Product Sales,Units Ordered,Total Order Items,Sessions - Total',
  '11/9/26,$99.00,9,9,999',
  '11/10/26,$40.00,4,3,180',
  '11/11/26,$30.00,3,3,120',
  '11/12/26,$99.00,9,9,999'].join('\n');
const parse = (buf) => A.parseExport(XLSX.read(buf), XLSX);

test('a custom range with matching file, page and daily totals passes every check', () => {
  assert.equal(A.checkRecord(record()).ok, true);
  assert.equal(A.checkFileName('metric-data (4).xlsx').ok, true);
  const px = parse(workbookBuffer());
  assert.equal(px.check.ok, true, px.check.message);
  const t = A.fileTotals(px.parsed);
  assert.deepEqual(t, { units: 7, ordered_sales: 70, order_items: 6, sessions: 300 });
  assert.equal(A.checkPageTotals(t, record().page_totals).ok, true);
  const d = A.dailyTotals(parseCsv(DAILY), '2026-11-10', '2026-11-11');
  assert.equal(A.checkIndependent(t, d).ok, true);
});

test('preset substitutions and label mismatches are refused, never relabelled', () => {
  assert.equal(A.checkRecord(record({ range_mode: 'MTD > Nov 1, 2026 (Nov) - Nov 29, 2026' })).code, 'preset_substitution');
  assert.equal(A.checkRecord(record({ range_label_on_page: 'Month to date: Nov 1, 2026 (Nov) - Nov 29, 2026' })).code, 'label_mismatch');
  assert.equal(A.checkRecord(record({ range_label_on_page: '11/10/2026 - 11/12/2026' })).code, 'label_mismatch');
});

test('marketplace, time zone, unfinished days and missing fields are refused', () => {
  assert.equal(A.checkRecord(record({ marketplace: 'Canada' })).code, 'marketplace_mismatch');
  assert.equal(A.checkRecord(record({ reporting_timezone: 'UTC' })).code, 'timezone_mismatch');
  // 2026-11-11 is still running in Los Angeles at 07:00 UTC on Nov 12
  assert.equal(A.checkRecord(record({ collected_at_utc: '2026-11-12T07:00:00Z' })).code, 'incomplete_day');
  assert.equal(A.checkRecord(record({ collected_at_utc: '2026-11-12T09:00:00Z' })).ok, true);
  const r = record(); delete r.page_totals;
  assert.equal(A.checkRecord(r).code, 'record_incomplete');
  assert.equal(A.checkRecord(record({ selected_start: '2026-11-12' })).code, 'record_incomplete');
});

test('partial or unreadable downloads are refused', () => {
  assert.equal(A.checkFileName('6865a696-82de.tmp').code, 'incomplete_download');
  assert.equal(A.checkFileName('metric-data.xlsx.crdownload').code, 'incomplete_download');
  assert.equal(A.parseExport(null, XLSX).check.code, 'incomplete_download');
  const truncated = workbookBuffer().subarray(0, 300);
  let wb = null; try { wb = XLSX.read(truncated); } catch { wb = null; }
  assert.equal(A.parseExport(wb, XLSX).check.ok, false);
});

test('rows that do not add up to the Total line, or missing ASINs, are refused', () => {
  assert.equal(parse(workbookBuffer({ total: [300, 8, 70, 6] })).check.code, 'total_row_mismatch');
  assert.equal(parse(workbookBuffer({ dropAsin: true })).check.code, 'missing_asin');
});

test('file totals must equal the page and the daily report for exactly the selected days', () => {
  const t = A.fileTotals(parse(workbookBuffer()).parsed);
  assert.equal(A.checkPageTotals(t, { units: 7, ordered_sales: 70.01, order_items: 6, sessions: 300 }).code, 'page_mismatch');
  const shifted = A.dailyTotals(parseCsv(DAILY), '2026-11-11', '2026-11-12');
  assert.equal(A.checkIndependent(t, shifted).code, 'independent_mismatch', 'a one-day shift is caught');
  const gap = A.dailyTotals(parseCsv(DAILY), '2026-11-10', '2026-11-14');
  assert.equal(A.checkIndependent(t, gap).code, 'independent_missing');
  assert.equal(A.checkIndependent(t, null).code, 'independent_missing');
});

test('the upload stores the selected period and the original file name; the Worker accepts it', async () => {
  const px = parse(workbookBuffer());
  const conv = A.buildPayload(px.parsed, record(), 'metric-data (4).xlsx');
  assert.equal(conv.ok, true);
  assert.deepEqual(conv.payload.period, { start: '2026-11-10', end: '2026-11-11' });
  assert.equal(conv.payload.sourceFilename, 'metric-data (4).xlsx');
  assert.equal(conv.payload.reportScope, 'custom analytics child item');
  const INGEST = 'i'.repeat(40);
  const e = { DB: makeD1(path.join(ROOT, 'worker', 'migrations')), DASHBOARD_SECRET: 'd'.repeat(40), INGEST_SECRET: INGEST };
  const res = await worker.fetch(new Request('https://w.example/v1/ingest/product-report', {
    method: 'POST', headers: { authorization: 'Bearer ' + INGEST, 'content-type': 'application/json' }, body: JSON.stringify(conv.payload)
  }), e);
  const j = await res.json();
  assert.equal(j.outcome, 'succeeded', JSON.stringify(j.errors));
});

// The command end to end (dry run): accepted, and a preset record refused with
// the file kept in quarantine. Private run records go to the local runs folder.
function runImport(dir, recOver, extra = []) {
  const file = path.join(dir, 'metric-data (4).xlsx');
  fs.writeFileSync(file, workbookBuffer());
  const rec = record(Object.assign({ collected_at_utc: new Date(fs.statSync(file).mtimeMs).toISOString() }, recOver));
  // keep the selected days finished relative to the collection time
  fs.writeFileSync(file + '.collection.json', JSON.stringify(rec));
  fs.writeFileSync(path.join(dir, 'daily.csv'), DAILY);
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'collector', 'config.example.json'), 'utf8'));
  Object.assign(cfg, { adminUrl: 'https://admin.shopify.com/store/synthetic', reportId: '1', workerUrl: null, localDir: path.join(dir, 'local'),
    shipstation: null, vendorMaster: null });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  return spawnSync(process.execPath, [path.join(ROOT, 'collector', 'src', 'amazon-import.mjs'), '--config', path.join(dir, 'config.json'),
    '--file', file, '--daily', path.join(dir, 'daily.csv'), '--dry-run', ...extra], { encoding: 'utf8' });
}

test('command: a valid export passes in a dry run and writes a private run record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz-ok-'));
  const r = runImport(dir, {});
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Checks passed: 2 rows, 7 units/);
  const runs = fs.readdirSync(path.join(dir, 'local', 'runs')).filter(f => f.startsWith('amazon_'));
  assert.equal(runs.length, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'local', 'runs', runs[0]), 'utf8'));
  assert.equal(rec.result.outcome, 'dry_run');
  assert.equal(rec.file, 'metric-data (4).xlsx');
  assert.match(rec.sha256, /^[0-9a-f]{64}$/);
});

test('command: a preset record is refused, nothing uploaded, the file quarantined', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz-bad-'));
  const r = runImport(dir, { range_mode: 'MTD > Nov 1, 2026 (Nov) - Nov 29, 2026' });
  assert.equal(r.status, 34, r.stdout + r.stderr);
  assert.match(r.stdout, /REFUSED \(preset_substitution\)/);
  assert.equal(fs.readdirSync(path.join(dir, 'local', 'quarantine')).length, 1);
});

// ---- review fixes: strict daily figures, Windows entry point ----------------
import { isMainModule } from '../collector/src/lib.mjs';

const DAILY_HEAD = 'Date,Ordered Product Sales,Units Ordered,Total Order Items,Sessions - Total';
const dailyWith = (rows) => parseCsv([DAILY_HEAD].concat(rows).join('\n'));
const GOOD_10 = '11/10/26,$40.00,4,3,180', GOOD_11 = '11/11/26,$30.00,3,3,120';

test('daily report: blank, malformed or non-finite figures are errors, never zero', () => {
  const t = A.fileTotals(parse(workbookBuffer()).parsed);
  for (const bad of ['11/11/26,,3,3,120', '11/11/26,$30.00,,3,120', '11/11/26,$30.00,3,3,—',
                     '11/11/26,$30.00,N/A,3,120', '11/11/26,$30.00,3,3,Infinity', '11/11/26,$30.00,3,3,1e3',
                     '11/11/26,$30.00,3abc,3,120', '11/11/26,"1,02",3,3,120']) {
    const d = A.dailyTotals(dailyWith([GOOD_10, bad]), '2026-11-10', '2026-11-11');
    assert.ok(d.error, 'refused: ' + bad);
    assert.equal(A.checkIndependent(t, d).code, 'independent_missing', bad);
  }
  // a blank figure that happens to make the totals line up must still be refused
  const sneaky = A.dailyTotals(dailyWith(['11/10/26,$70.00,7,6,300', '11/11/26,,,,']), '2026-11-10', '2026-11-11');
  assert.ok(sneaky.error);
});

test('daily report: duplicate or unreadable dates are errors', () => {
  assert.match(A.dailyTotals(dailyWith([GOOD_10, GOOD_11, '11/11/26,$1.00,1,1,1']), '2026-11-10', '2026-11-11').error, /more than once/);
  assert.match(A.dailyTotals(dailyWith([GOOD_10, GOOD_11, 'Total,$70.00,7,6,300']), '2026-11-10', '2026-11-11').error, /unreadable date/);
  assert.match(A.dailyTotals(dailyWith([GOOD_10, '2/30/26,$1.00,1,1,1']), '2026-11-10', '2026-11-10').error, /unreadable date/);
  assert.match(A.dailyTotals(parseCsv([DAILY_HEAD + ',Units Ordered', GOOD_10 + ',4'].join('\n')), '2026-11-10', '2026-11-10').error, /duplicate columns/);
  assert.equal(A.dailyTotals(dailyWith([GOOD_10, GOOD_11]), '2026-11-10', '2026-11-11').totals.ordered_sales, 70);
});

test('entry point: Windows paths with drive letters and spaces are recognised', () => {
  const url = 'file:///C:/Users/someone/Documents/Team%20Files/2026/Dec%202026/repo/collector/src/amazon-import.mjs';
  assert.equal(isMainModule('C:\\Users\\someone\\Documents\\Team Files\\2026\\Dec 2026\\repo\\collector\\src\\amazon-import.mjs', url, 'win32'), true);
  assert.equal(isMainModule('c:\\users\\someone\\documents\\team files\\2026\\dec 2026\\repo\\collector\\src\\amazon-import.mjs', url, 'win32'), true);
  assert.equal(isMainModule('C:\\Users\\someone\\other.mjs', url, 'win32'), false);
  assert.equal(isMainModule('/srv/Team Files/collector/src/amazon-import.mjs', 'file:///srv/Team%20Files/collector/src/amazon-import.mjs', 'linux'), true);
  assert.equal(isMainModule(undefined, url, 'win32'), false);
});

test('command: runs from a folder whose path has spaces, and a blank daily figure blocks it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz space dir '));
  // copy the code under a path with spaces, as on the team's laptop
  const code = path.join(dir, 'repo copy');
  for (const f of ['amazon-parse.js', 'shared-sync.js', 'shopify-report.js', 'product-grouping.js', 'market-report.js', 'vendor-master.js', 'genus-data.js', 'exclusions.js']) {
    if (fs.existsSync(path.join(ROOT, f))) fs.cpSync(path.join(ROOT, f), path.join(code, f));
  }
  fs.cpSync(path.join(ROOT, 'vendor'), path.join(code, 'vendor'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'collector', 'src'), path.join(code, 'collector', 'src'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'collector', 'config.example.json'), path.join(code, 'collector', 'config.example.json'));
  const run = (daily) => {
    const file = path.join(dir, 'metric-data (4).xlsx');
    fs.writeFileSync(file, workbookBuffer());
    fs.writeFileSync(file + '.collection.json', JSON.stringify(record({ collected_at_utc: new Date(fs.statSync(file).mtimeMs).toISOString() })));
    fs.writeFileSync(path.join(dir, 'daily.csv'), daily);
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'collector', 'config.example.json'), 'utf8'));
    Object.assign(cfg, { adminUrl: 'https://admin.shopify.com/store/synthetic', reportId: '1', workerUrl: null, localDir: path.join(dir, 'local'), shipstation: null, vendorMaster: null });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
    return spawnSync(process.execPath, [path.join(code, 'collector', 'src', 'amazon-import.mjs'), '--config', path.join(dir, 'config.json'),
      '--file', file, '--daily', path.join(dir, 'daily.csv'), '--dry-run'], { encoding: 'utf8', cwd: dir });
  };
  const ok = run(DAILY);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Checks passed/, 'the command actually ran (not a silent no-op)');
  const bad = run(DAILY.replace('11/11/26,$30.00,3,3,120', '11/11/26,$30.00,,3,120'));
  assert.equal(bad.status, 34, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /REFUSED \(independent_missing\).*not a number/);
});
