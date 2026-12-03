// Amazon Custom Analytics exports (the replacement for Business Reports):
// ASINs arrive as HYPERLINK formulas with no cached value, and the Total line
// sits in the Parent ASIN column. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT } from './load.mjs';

const require = createRequire(import.meta.url);
const AP = require(path.join(ROOT, 'amazon-parse.js'));
const XLSX = require(path.join(ROOT, 'vendor/sheetjs/0.20.3/xlsx.full.min.js'));

const HEAD = ['Parent ASIN', 'Parent Item Name', 'ASIN', 'Item name', 'Sessions', 'Session Percentage (%)',
  'Page views', 'Featured Offer rate', 'Ordered units', 'Unit Session Percentage (%)', 'Ordered revenue ($)', 'Total order items'];
const link = (asin) => ({ t: 's', f: `HYPERLINK("https://amazon.com/dp/${asin}", "${asin}")`, v: '' });

// A workbook shaped like the export: formula cells for both ASIN columns.
function workbook() {
  const aoa = [HEAD,
    ['Total', '', '', '', 300, 1, 400, 0.9, 7, 0.0233, 70, 6],
    ['', 'Synthetic Parent Echeveria', '', 'Synthetic Echeveria Alpha', 200, 0.66, 260, 0.95, 5, 0.025, 50, 4],
    ['', 'Synthetic Parent Haworthia', '', 'Synthetic Haworthia Beta', 100, 0.34, 140, 0.9, 2, 0.02, 20, 2]];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws.A3 = link('B0SYNPAR01'); ws.C3 = link('B0SYNCHD01');
  ws.A4 = link('B0SYNPAR02'); ws.C4 = link('B0SYNCHD02');
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'metric-data');
  // Round-trip through a real .xlsx so the reader sees what the export holds.
  return XLSX.read(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}
const rowsOf = (wb) => XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });

test('without recovery the ASIN cells read as empty (the problem)', () => {
  const rows = rowsOf(workbook());
  assert.equal(rows[2][2], '', 'formula with no cached value reads blank');
});

test('HYPERLINK labels are recovered as plain text ASINs', () => {
  const wb = workbook();
  assert.equal(AP.amazonRecoverHyperlinkLabels(wb), 4);
  const rows = rowsOf(wb);
  assert.equal(rows[2][2], 'B0SYNCHD01');
  assert.equal(rows[3][0], 'B0SYNPAR02');
  const ws = wb.Sheets[wb.SheetNames[0]];
  assert.equal(ws.C3.f, undefined, 'the formula is dropped, not kept');
});

test('the export parses with ASINs and reconciles to its Total line in the Parent ASIN column', () => {
  const wb = workbook(); AP.amazonRecoverHyperlinkLabels(wb);
  const p = AP.parseAmazonMetricData(rowsOf(wb));
  assert.deepEqual(p.errors, []);
  assert.equal(p.rowCount, 2, 'the Total line is not a product');
  assert.deepEqual(p.products.map(x => x.asin), ['B0SYNCHD01', 'B0SYNCHD02'], 'child ASIN, not parent');
  assert.equal(p.capabilities.revenueBasis, 'ordered');
  assert.equal(p.capabilities.glanceBasis, 'Sessions');
  assert.ok(p.reconciliation && p.reconciliation.ok, JSON.stringify(p.reconciliation));
});

test('the full Custom Analytics child-item layout is a built-in format: no mapping dialog', () => {
  const full = ['Parent ASIN', 'Parent Item Name', 'ASIN', 'Item name', 'Sessions', 'Session Percentage (%)',
    'Session percentage B2B (%)', 'Page views', 'Page Views - Total - B2B', 'Featured Offer rate',
    'Featured offer percentage (B2B) (%)', 'Ordered units', 'B2B total ordered units', 'Unit Session Percentage (%)',
    'Unit session percentage B2B (%)', 'Ordered revenue ($)', 'B2B total ordered product sales ($)', 'Total order items',
    'B2B total ordered items'];
  const a = AP.amazonAssessFormat(full, null, []);
  assert.equal(a.needsMapping, false);
  const p = AP.parseAmazonMetricData([full, ['', 'P', 'B0SYNCHD01', 'Synthetic Echeveria', 10, 1, 0, 12, 0, 1, 0, 1, '', 0.1, 0, 8, '', 1, '']]);
  assert.equal(p.capabilities.reportVersion, 'custom analytics child item');
  assert.equal(p.products[0].asin, 'B0SYNCHD01', 'child ASIN column, not the parent');
});

test('only a HYPERLINK label is taken; other formulas and cells with values stay as they are', () => {
  assert.equal(AP.amazonHyperlinkLabel('HYPERLINK("https://x.example/dp/B0SYN", "B0SYN")'), 'B0SYN');
  assert.equal(AP.amazonHyperlinkLabel('hyperlink("u";"say ""hi""")'), 'say "hi"');
  assert.equal(AP.amazonHyperlinkLabel('HYPERLINK("u", A1)'), null, 'a reference is not evaluated');
  assert.equal(AP.amazonHyperlinkLabel('SUM(A1:A3)'), null);
  const wb = { Sheets: { s: {
    A1: { t: 's', f: 'SUM(B1:B2)', v: '' },
    A2: { t: 's', f: 'HYPERLINK("u", "kept")', v: 'already' },
    A3: { t: 's', f: 'HYPERLINK("u", "B0SYN0000X")', v: '' }
  } } };
  assert.equal(AP.amazonRecoverHyperlinkLabels(wb), 1);
  assert.equal(wb.Sheets.s.A1.f, 'SUM(B1:B2)');
  assert.equal(wb.Sheets.s.A2.v, 'already');
  assert.equal(wb.Sheets.s.A3.v, 'B0SYN0000X');
});
