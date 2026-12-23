// collector/src/gift-sales.mjs — gift-product sales for the Marketing Dashboard.
//
// For each period it exports two Shopify `sales` queries for the same dates (store time zone) and posts both files
// to the Marketing Dashboard, which stores them only if they reconcile with each other:
//   order lines   GROUP BY day, order_name, sales_channel, line_type, product_id, product_variant_id, product_variant_sku
//   day totals    GROUP BY sales_channel TIMESERIES day (every day listed, zero days included)
// The queries are opened on Shopify's built-in "Total sales by product variant" report through its URL; nothing is ever
// saved in Shopify (the collector never clicks Save). No customer columns are requested; a file with one is refused.
//
// What a scheduled run collects (config.giftSales):
//   recentDays        re-read the last N finished days every run (default 14): refunds, edits and late processing
//                     change recent days; identical content is recognised by the dashboard and stores nothing
//   monthlyReread     on these days of the month, also re-read the previous full month (older adjustments)
//   backfill          { earliest: "YYYY-MM-DD", maxChunksPerRun } fills older weeks, newest first (local state file);
//                     a failed period stays pending and is retried before the backfill moves further back
//   chunkDays         days per batch (default 7): keeps every file well under the query's row limit
// Failures (sign-in, download, a file refused here) are reported to the dashboard as exceptions; nothing is uploaded.
import fs from 'node:fs';
import path from 'node:path';
import { STORE_TZ, ymdInZone, EXIT } from './lib.mjs';

export const GIFT_ROW_LIMIT = 5000;
export const GIFT_REPORT_PATH = 'total_sales_by_product_variant';
const MEASURES = 'quantity_ordered, reversed_quantity, net_items_sold, gross_sales, discounts, sales_reversals, net_sales, shipping_charges, taxes, total_sales';
const isYmd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
const addDays = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

export function giftLinesQuery(p) {
  if (!isYmd(p.start) || !isYmd(p.end)) throw new Error('Bad period.');
  return ['FROM sales', `SHOW ${MEASURES}`,
    'GROUP BY day, order_name, sales_channel, line_type, product_id, product_variant_id, product_variant_sku',
    'WITH TOTALS', `SINCE ${p.start} UNTIL ${p.end}`, 'ORDER BY day, order_name', `LIMIT ${GIFT_ROW_LIMIT}`].join('\n');
}
export function giftTotalsQuery(p) {
  if (!isYmd(p.start) || !isYmd(p.end)) throw new Error('Bad period.');
  // TIMESERIES day lists every day of the period, a day without sales as one zero row: the dashboard requires a row
  // for each day, so a short or empty download can never stand for days it doesn't show.
  return ['FROM sales', `SHOW ${MEASURES}`, 'GROUP BY sales_channel TIMESERIES day', 'WITH TOTALS',
    `SINCE ${p.start} UNTIL ${p.end}`, 'ORDER BY day', `LIMIT ${GIFT_ROW_LIMIT}`].join('\n');
}
export function giftReportUrl(cfg, query) {
  const admin = new URL(cfg.adminUrl);
  if (admin.origin !== 'https://admin.shopify.com') throw new Error('adminUrl must be on https://admin.shopify.com');
  return `${admin.origin}${admin.pathname.replace(/\/$/, '')}/analytics/reports/${GIFT_REPORT_PATH}?ql=${encodeURIComponent(query)}`;
}

/** Splits [start, end] into chunks of `days`, newest first. */
export function chunk(start, end, days = 7) {
  const out = [];
  for (let e = end; e >= start; e = addDays(e, -days)) {
    const s = addDays(e, -(days - 1));
    out.push({ start: s < start ? start : s, end: e });
  }
  return out;
}

/** The periods a scheduled run collects today (dates in the store's time zone). */
export function giftPeriods(gcfg = {}, now = new Date(), state = {}, tz = STORE_TZ) {
  const days = Math.min(Math.max(gcfg.recentDays ?? 14, 1), 62);
  const size = Math.min(Math.max(gcfg.chunkDays ?? 7, 1), 31);
  const yesterday = addDays(ymdInZone(now, tz), -1);
  const out = chunk(addDays(yesterday, -(days - 1)), yesterday, size).map(p => ({ ...p, kind: 'recent' }));
  const today = ymdInZone(now, tz);
  const dom = Number(today.slice(8, 10));
  if ((gcfg.monthlyReread ?? [2, 16]).includes(dom)) {
    const first = today.slice(0, 8) + '01';
    const prevEnd = addDays(first, -1), prevStart = prevEnd.slice(0, 8) + '01';
    for (const p of chunk(prevStart, prevEnd, size)) {
      if (!out.some(o => o.start <= p.start && o.end >= p.end)) out.push({ ...p, kind: 'month_reread' });
    }
  }
  const bf = gcfg.backfill;
  const pending = Array.isArray(state.pending) ? state.pending.filter(p => isYmd(p.start) && isYmd(p.end)) : [];
  if (bf && pending.length) {
    // Periods that failed before are retried first; the backfill does not move further back until they succeed.
    for (const p of pending.slice(0, bf.maxChunksPerRun ?? 4)) if (!out.some(o => o.start === p.start && o.end === p.end)) out.push({ start: p.start, end: p.end, kind: 'backfill' });
  } else if (bf && isYmd(bf.earliest)) {
    const oldest = out.reduce((a, p) => (p.start < a ? p.start : a), yesterday);
    let cursor = state.backfilledFrom && state.backfilledFrom < oldest ? state.backfilledFrom : oldest;
    for (let i = 0; i < (bf.maxChunksPerRun ?? 4) && cursor > bf.earliest; i++) {
      const end = addDays(cursor, -1);
      const s = addDays(end, -(size - 1));
      const start = s < bf.earliest ? bf.earliest : s;
      out.push({ start, end, kind: 'backfill' });
      cursor = start;
    }
  }
  return out;
}

/**
 * Backfill state after one backfill period: the cursor moves to the oldest period attempted, and a period that did not
 * succeed is kept in `pending` (retried before anything older is planned) until it does.
 */
export const BACKFILL_OK = new Set(['accepted', 'unchanged', 'superseded', 'validated_dry_run']);
export function updateBackfillState(state, rec) {
  const next = { backfilledFrom: state.backfilledFrom || null, pending: Array.isArray(state.pending) ? state.pending.slice() : [] };
  if (!rec || !rec.period || rec.period.kind !== 'backfill' || rec.status === 'check_passed' || rec.status === 'check_failed') return next;
  const key = p => p.start + '|' + p.end;
  next.pending = next.pending.filter(p => key(p) !== key(rec.period));
  if (!BACKFILL_OK.has(rec.status)) next.pending.push({ start: rec.period.start, end: rec.period.end });
  if (!next.backfilledFrom || rec.period.start < next.backfilledFrom) next.backfilledFrom = rec.period.start;
  return next;
}

/** Collector-side checks before anything is sent (the dashboard repeats every check and reconciles). */
const CUSTOMER_RE = /(customer|buyer|e-?mail|phone|address|city|province|postal|zip|billing|recipient|company|first name|last name)/i;
export function precheckGiftExport(text, label) {
  const s = String(text || '').replace(/^\uFEFF/, '');
  if (!s.trim()) return [`The ${label} export is empty.`];
  const header = s.split(/\r?\n/, 1)[0];
  if (CUSTOMER_RE.test(header)) return [`The ${label} export has customer-looking columns; refused.`];
  const quotes = (s.match(/"/g) || []).length;
  if (quotes % 2) return [`The ${label} export ends inside a quoted value (incomplete download).`];
  const rows = s.split(/\r?\n/).filter(l => l.trim()).length - 1;
  if (rows >= GIFT_ROW_LIMIT) return [`The ${label} export has ${rows} rows, at the query limit; collect fewer days at a time.`];
  return [];
}

// ---- network ----
function dashboardBase(cfg) {
  const u = new URL(cfg.giftSales.dashboardUrl);
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !local) throw new Error('giftSales.dashboardUrl must be https.');
  return u.origin;
}
/** Retries only what a retry can fix (network, 429, 5xx). A 422 refusal is final: the dashboard explains it. */
export async function postGiftBatch(cfg, secret, body, { fetchImpl = fetch, attempts = 4, backoffMs = 5000, sleep } = {}) {
  const url = dashboardBase(cfg) + '/api/gift-sales/v1/batches';
  const wait = sleep || (ms => new Promise(r => setTimeout(r, ms)));
  let last = { ok: false, httpStatus: 0, error: 'not attempted' };
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret }, body: JSON.stringify(body) });
      let json = null; try { json = await res.json(); } catch { /* not json */ }
      last = { ok: res.ok, httpStatus: res.status, outcome: json && json.outcome, checkOk: !!(json && json.ok), problems: (json && json.problems) || null,
               error: res.ok ? null : ((json && (json.message || (json.error && json.error.message))) || `HTTP ${res.status}`) };
      if (res.status !== 429 && res.status < 500) return last;
    } catch (e) {
      last = { ok: false, httpStatus: 0, error: 'network: ' + String(e && e.message || e).split('\n')[0].slice(0, 120) };
    }
    if (i < attempts) await wait(backoffMs * 2 ** (i - 1));
  }
  return last;
}
export async function postGiftFailure(cfg, secret, info, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(dashboardBase(cfg) + '/api/gift-sales/v1/failures', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
      body: JSON.stringify({ run_id: info.runId, period: info.period, stage: info.stage, reason: String(info.reason || 'Collection failed.').slice(0, 480) }) });
    return res.ok;
  } catch { return false; }
}


/**
 * One gift-sales collection. `exportCsv(url)` downloads one report export (the browser in production, a stub in
 * tests). Returns the worst exit code.
 */
export async function collectGiftSales({ cfg, periods, exportCsv, secret, dryRun = false, checkOnly = false, log = () => {}, runId, record = () => {}, quarantineDir = null, fetchImpl = fetch, sleep }) {
  let worst = EXIT.OK;
  for (const period of periods) {
    const rid = runId();
    const rec = { runId: rid, kind: 'gift_sales', period, startedAt: new Date().toISOString(), dryRun, status: 'started' };
    let code = EXIT.OK, stage = 'download';
    let lines = null, totals = null;
    try {
      lines = await exportCsv(giftReportUrl(cfg, giftLinesQuery(period)));
      totals = await exportCsv(giftReportUrl(cfg, giftTotalsQuery(period)));
      stage = 'check';
      const problems = [...precheckGiftExport(lines, 'order-line'), ...precheckGiftExport(totals, 'day totals')];
      if (problems.length) { code = EXIT.VALIDATION_FAILED; rec.status = 'validation_failed'; rec.problems = problems; throw Object.assign(new Error(problems.join(' ')), { quiet: true }); }
      rec.download = { lineBytes: Buffer.byteLength(lines), totalBytes: Buffer.byteLength(totals) };
      if (dryRun) { rec.status = 'validated_dry_run'; log(`gift sales ${period.start}..${period.end}: downloaded and checked (dry run, nothing sent)`); }
      else {
        stage = 'upload';
        const up = await postGiftBatch(cfg, secret, { schema_version: 1, run_id: rid, period: { start: period.start, end: period.end },
          timezone: cfg.timeZone || STORE_TZ, currency: cfg.currency || 'USD', collected_at: new Date().toISOString(), lines_csv: lines, day_totals_csv: totals,
          ...(checkOnly ? { check_only: true } : {}) },
          { fetchImpl, sleep });
        rec.ingest = up;
        if (up.ok && checkOnly) {
          // Release check against the real exports: the dashboard ran every check and stored nothing.
          rec.status = up.checkOk ? 'check_passed' : 'check_failed';
          if (!up.checkOk) code = EXIT.VALIDATION_FAILED;
          log(`gift sales ${period.start}..${period.end}: ${rec.status}${up.checkOk ? '' : ': ' + (up.problems || []).join(' ')}`);
        }
        else if (up.ok) { rec.status = up.outcome; log(`gift sales ${period.start}..${period.end}: ${up.outcome}`); }
        else {
          code = up.httpStatus === 422 ? EXIT.VALIDATION_FAILED : EXIT.UPLOAD_FAILED;
          rec.status = up.httpStatus === 422 ? 'refused_by_dashboard' : 'upload_failed';
          log(`gift sales ${period.start}..${period.end}: ${rec.status}: ${(up.problems || []).join(' ') || up.error}`);
          if (quarantineDir) {
            for (const [n, t] of [['lines', lines], ['totals', totals]]) fs.writeFileSync(path.join(quarantineDir, `gift_sales_${n}_${period.start}_${period.end}_${rid}.csv`), t);
            rec.quarantine = true;
          }
        }
      }
    } catch (e) {
      if (code === EXIT.OK) { code = EXIT.EXPORT_FAILED; rec.status = 'export_failed'; }
      if (!e.quiet) rec.error = String(e && e.message || e).split('\n')[0].slice(0, 200);
      log(`gift sales ${period.start}..${period.end}: ${rec.status}${rec.error ? ' — ' + rec.error : ''}`);
    }
    // The dashboard raises its own exception for a refused batch; anything that never reached it is reported here.
    if (code !== EXIT.OK && !dryRun && !checkOnly && secret && rec.status !== 'refused_by_dashboard') {
      rec.failureReported = await postGiftFailure(cfg, secret, { runId: rid, period: { start: period.start, end: period.end },
        stage: stage === 'upload' ? 'upload' : stage, reason: [rec.status, (rec.problems || []).join(' '), rec.error || ''].filter(Boolean).join(': ') }, { fetchImpl });
    }
    rec.exitCode = code; rec.finishedAt = new Date().toISOString();
    record(rec);
    if (code !== EXIT.OK && worst === EXIT.OK) worst = code;
    if (code === EXIT.EXPORT_FAILED && /sign|captcha|log ?in/i.test(rec.error || '')) break;
  }
  return worst;
}
