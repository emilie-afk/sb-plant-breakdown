// collector/src/amazon.mjs — checks for an Amazon Custom Analytics export
// before it is uploaded. Pure functions: no browser, no network, no files.
// Unit-tested with synthetic data (tests/collector-amazon.test.mjs).
//
// An export is accepted only when ALL of these hold; otherwise nothing is
// uploaded and the reason is reported:
//   1. the collection record is complete, and the range was a CUSTOM date
//      range whose on-page label equals the selected dates (Amazon's picker
//      can swap a typed range for a preset such as "MTD", whose coverage can
//      differ from its label);
//   2. the marketplace is the configured one and every selected day is over
//      in the reporting time zone;
//   3. the file is a complete workbook in the expected layout, with an ASIN on
//      every row, and its rows add up to its own Total line;
//   4. the file's totals equal the totals read off the page at export time;
//   5. the file's totals equal an independent daily report for exactly the
//      selected days (unless that check is explicitly skipped and recorded).
// Dates are never corrected by renaming: the period stored is the period
// selected, and the original file name is kept.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const AP = require('../../amazon-parse.js');
const SS = require('../../shared-sync.js');

export const AMAZON_FORMAT = 'custom analytics child item';
export const CUSTOM_MODE = 'Custom date range';
export const RECORD_FIELDS = ['selected_start', 'selected_end', 'range_mode', 'range_label_on_page',
  'marketplace', 'reporting_timezone', 'collected_at_utc', 'page_totals'];
const MEASURES = ['units', 'ordered_sales', 'order_items', 'sessions'];

function fail(code, message) { return { ok: false, code, message }; }
const ymd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const r2 = (v) => Math.round(((+v || 0) + Number.EPSILON) * 100) / 100;
const same = (a, b) => Math.abs((+a || 0) - (+b || 0)) < 0.005;

// "2026-11-10" -> "11/10/2026", the way the page labels a custom range.
export function pageLabelFor(start, end) {
  const f = (d) => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;
  return `${f(start)} - ${f(end)}`;
}

export function dateInZone(iso, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(iso));
  const g = (t) => parts.find(p => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}

// 1 + 2: the collection record.
export function checkRecord(rec, cfg = {}) {
  if (!rec || typeof rec !== 'object') return fail('record_incomplete', 'No collection record.');
  const missing = RECORD_FIELDS.filter(k => rec[k] == null || rec[k] === '');
  if (missing.length) return fail('record_incomplete', 'Collection record is missing: ' + missing.join(', ') + '.');
  if (!ymd(rec.selected_start) || !ymd(rec.selected_end) || rec.selected_start > rec.selected_end) {
    return fail('record_incomplete', 'Selected dates must be YYYY-MM-DD with start on or before end.');
  }
  if (rec.range_mode !== CUSTOM_MODE) {
    return fail('preset_substitution', `The range was "${rec.range_mode}", not "${CUSTOM_MODE}". Presets can cover different days than their label; re-collect with a custom range.`);
  }
  const want = pageLabelFor(rec.selected_start, rec.selected_end);
  if (String(rec.range_label_on_page).trim() !== want) {
    return fail('label_mismatch', `The page showed "${rec.range_label_on_page}" but the selected dates were ${want}.`);
  }
  const market = cfg.marketplace || 'United States';
  if (!String(rec.marketplace).startsWith(market)) {
    return fail('marketplace_mismatch', `Marketplace "${rec.marketplace}" is not the configured "${market}".`);
  }
  const tz = cfg.timeZone || 'America/Los_Angeles';
  if (!String(rec.reporting_timezone).startsWith(tz)) {
    return fail('timezone_mismatch', `Reporting time zone "${rec.reporting_timezone}" is not ${tz}.`);
  }
  if (isNaN(Date.parse(rec.collected_at_utc))) return fail('record_incomplete', 'collected_at_utc is not a valid time.');
  const today = dateInZone(rec.collected_at_utc, tz);
  if (rec.selected_end >= today) {
    return fail('incomplete_day', `The selected range ends ${rec.selected_end}, which was not over yet in ${tz} when collected (${today}).`);
  }
  const pt = rec.page_totals || {};
  const badTot = MEASURES.filter(k => typeof pt[k] !== 'number' || !isFinite(pt[k]));
  if (badTot.length) return fail('record_incomplete', 'Page totals are missing: ' + badTot.join(', ') + '.');
  return { ok: true };
}

// 3: the downloaded file name and workbook. `wb` is a SheetJS workbook (or
// null when it could not be read); `rows` its first sheet as arrays.
export function checkFileName(name) {
  if (!name || /\.(tmp|crdownload|part|download)$/i.test(name)) {
    return fail('incomplete_download', `"${name}" is a partial download.`);
  }
  if (!/\.xlsx$/i.test(name)) return fail('incomplete_download', `"${name}" is not an .xlsx export.`);
  return { ok: true };
}

export function parseExport(wb, XLSX) {
  if (!wb || !wb.SheetNames || !wb.SheetNames.length) return { check: fail('incomplete_download', 'The workbook could not be read.') };
  const recovered = AP.amazonRecoverHyperlinkLabels(wb);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
  const p = AP.parseAmazonMetricData(rows);
  if (!p.ok || p.errors.length) return { parsed: p, check: fail('incomplete_download', 'The export could not be parsed: ' + p.errors.join(' ')) };
  if (p.capabilities.reportVersion !== AMAZON_FORMAT) {
    return { parsed: p, check: fail('wrong_format', `Expected the "${AMAZON_FORMAT}" layout, got "${p.capabilities.reportVersion}".`) };
  }
  if (!p.rowCount) return { parsed: p, check: fail('incomplete_download', 'The export has no product rows.') };
  const noAsin = p.products.filter(x => !/^[A-Z0-9]{10}$/.test(String(x.asin || ''))).length;
  if (noAsin) return { parsed: p, check: fail('missing_asin', `${noAsin} of ${p.rowCount} rows have no ASIN.`) };
  if (!p.reconciliation) return { parsed: p, check: fail('incomplete_download', 'The export has no Total line to check its rows against.') };
  if (!p.reconciliation.ok) {
    const bad = p.reconciliation.checks.filter(c => !c.ok).map(c => `${c.measure} ${c.got} vs Total ${c.want}`);
    return { parsed: p, check: fail('total_row_mismatch', 'Rows do not add up to the Total line: ' + bad.join('; ') + '.') };
  }
  return { parsed: p, recovered, check: { ok: true } };
}

export function fileTotals(p) {
  const s = (k) => p.products.reduce((a, x) => a + (+x[k] || 0), 0);
  return { units: Math.round(s('units')), ordered_sales: r2(s('rev')), order_items: Math.round(s('orderItems')), sessions: Math.round(s('glance')) };
}

function compare(a, b) { return MEASURES.filter(k => !same(a[k], b[k])).map(k => `${k} ${a[k]} vs ${b[k]}`); }

// 4
export function checkPageTotals(file, page) {
  const d = compare(file, page);
  return d.length ? fail('page_mismatch', 'File totals differ from the page at export time: ' + d.join('; ') + '.') : { ok: true };
}

// 5: an independent daily report (Business Reports "Detail Page Sales and
// Traffic" by day, columns found by header). Every selected day must be there.
// Figures must all be present and numeric: a blank or malformed cell is an
// error, never a zero. Accepts "1,021.21", "$1,021.21", "(5.00)" for negatives.
export function strictNumber(v) {
  let t = String(v == null ? '' : v).trim();
  if (t === '') return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1).trim(); }
  t = t.replace(/^\$/, '').replace(/^-\$/, '-');
  if (!/^-?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(t)) return null;
  const n = Number(t.replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

// 5: an independent daily report (Business Reports "Detail Page Sales and
// Traffic" by day, columns found by header). Every selected day must appear
// exactly once, with every figure present and numeric.
const DAILY_MEASURES = [['Units Ordered', 'units'], ['Ordered Product Sales', 'ordered_sales'],
  ['Total Order Items', 'order_items'], ['Sessions - Total', 'sessions']];
export function dailyTotals(csvRows, start, end) {
  const h = (csvRows[0] || []).map(x => String(x).replace(/^\uFEFF/, '').trim());
  const col = (name) => h.indexOf(name);
  const need = ['Date'].concat(DAILY_MEASURES.map(m => m[0]));
  const miss = need.filter(n => col(n) < 0);
  if (miss.length) return { error: 'The daily report is missing columns: ' + miss.join(', ') + '.' };
  const dup = need.filter(n => h.indexOf(n) !== h.lastIndexOf(n));
  if (dup.length) return { error: 'The daily report has duplicate columns: ' + dup.join(', ') + '.' };
  const iso = (d) => {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(String(d).trim());
    if (!m) return null;
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    const out = `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    const t = new Date(out + 'T00:00:00Z');
    return !isNaN(t) && t.toISOString().slice(0, 10) === out ? out : null;   // rejects 2/30 etc.
  };
  const days = new Map();
  for (let i = 1; i < csvRows.length; i++) {
    const r = csvRows[i];
    const raw = r[col('Date')];
    const d = iso(raw);
    if (!d) return { error: `Row ${i + 1} of the daily report has an unreadable date "${String(raw).slice(0, 20)}".` };
    if (days.has(d)) return { error: `The daily report lists ${d} more than once.` };
    days.set(d, r);
  }
  const want = [];
  for (let t = Date.parse(start + 'T00:00:00Z'); t <= Date.parse(end + 'T00:00:00Z'); t += 86400000) want.push(new Date(t).toISOString().slice(0, 10));
  const missing = want.filter(d => !days.has(d));
  if (missing.length) return { error: 'The daily report has no row for: ' + missing.join(', ') + '.' };
  const totals = { units: 0, ordered_sales: 0, order_items: 0, sessions: 0 };
  for (const d of want) {
    const r = days.get(d);
    for (const [name, key] of DAILY_MEASURES) {
      const n = strictNumber(r[col(name)]);
      if (n == null) return { error: `${d}: "${name}" is "${String(r[col(name)] == null ? '' : r[col(name)]).slice(0, 20)}", not a number.` };
      totals[key] += n;
    }
  }
  totals.units = Math.round(totals.units); totals.order_items = Math.round(totals.order_items);
  totals.sessions = Math.round(totals.sessions); totals.ordered_sales = r2(totals.ordered_sales);
  return { totals, days: want.length };
}

export function checkIndependent(file, daily) {
  if (!daily) return fail('independent_missing', 'No independent daily report was given for the selected days.');
  if (daily.error) return fail('independent_missing', daily.error);
  const d = compare(file, daily.totals);
  return d.length ? fail('independent_mismatch', 'File totals differ from the daily report: ' + d.join('; ') + '.') : { ok: true };
}

// The upload payload: the period SELECTED, the original file name.
export function buildPayload(p, rec, originalName, client = 'collector amazon import') {
  const snap = {
    source: 'amazon', startDate: rec.selected_start, endDate: rec.selected_end, products: p.products,
    meta: { capabilities: p.capabilities, reportScope: p.capabilities.reportVersion, sourceFilename: originalName,
            timezone: 'America/Los_Angeles', currency: 'USD' }
  };
  return SS.sharedPayloadFromSnapshot(snap, { client });
}
