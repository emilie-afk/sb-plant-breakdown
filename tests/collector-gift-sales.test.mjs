// Collector: gift-sales collection for the Marketing Dashboard, without a browser (exports and the dashboard are
// stubbed). Synthetic files only. The dashboard's own checks and reconciliation are tested in that repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as G from '../collector/src/gift-sales.mjs';
import * as L from '../collector/src/lib.mjs';

const CFG = { adminUrl: 'https://admin.shopify.com/store/example-store', timeZone: 'America/Los_Angeles', currency: 'USD',
  giftSales: { enabled: true, dashboardUrl: 'https://dashboard.example', recentDays: 14, chunkDays: 7 } };
const LINES = '"Day","Order name","Sales channel","Line type","Product ID","Product variant ID","Product variant SKU","Quantity ordered","Reversed quantity","Net items sold","Gross sales","Discounts","Sales reversals","Net sales","Shipping charges","Taxes","Total sales"\n' +
  '2026-03-02,"#900101","Online Store","Product",9101,91011,"SKU-1",1,0,1,10,0,0,10,0,0,10\n';
const TOTALS = '"Day","Sales channel","Quantity ordered","Reversed quantity","Net items sold","Gross sales","Discounts","Sales reversals","Net sales","Shipping charges","Taxes","Total sales"\n' +
  '2026-03-02,"Online Store",1,0,1,10,0,0,10,0,0,10\n';

test('queries: order lines by day, order, channel, line type, product, variant and SKU; totals by day and channel; no customer fields', () => {
  const p = { start: '2026-03-02', end: '2026-03-08' };
  const q = G.giftLinesQuery(p);
  assert.match(q, /GROUP BY day, order_name, sales_channel, line_type, product_id, product_variant_id, product_variant_sku/);
  assert.match(q, /SINCE 2026-03-02 UNTIL 2026-03-08/);
  assert.match(q, /LIMIT 5000/);
  assert.match(G.giftTotalsQuery(p), /GROUP BY sales_channel TIMESERIES day\n/);
  for (const x of [q, G.giftTotalsQuery(p)]) assert.doesNotMatch(x, /customer|email|address|billing/i);
  const url = G.giftReportUrl(CFG, q);
  assert.ok(url.startsWith('https://admin.shopify.com/store/example-store/analytics/reports/total_sales_by_product_variant?ql='));
  assert.equal(decodeURIComponent(url.split('?ql=')[1]), q);
  assert.throws(() => G.giftLinesQuery({ start: 'x', end: '2026-03-08' }));
  assert.throws(() => G.giftReportUrl({ adminUrl: 'https://evil.example/store/x' }, q));
});

test('periods: last 14 finished store days in weeks, newest first; previous month again on re-read days; backfill moves back', () => {
  // 2026-03-17 09:00 UTC is Mar 17 02:00 in Los Angeles: yesterday there is Mar 16.
  const now = new Date('2026-03-17T09:00:00Z');
  assert.deepEqual(G.giftPeriods(CFG.giftSales, now).map(p => [p.start, p.end, p.kind]),
    [['2026-03-10', '2026-03-16', 'recent'], ['2026-03-03', '2026-03-09', 'recent']]);
  const reread = G.giftPeriods({ ...CFG.giftSales, monthlyReread: [17] }, now);
  assert.deepEqual(reread.filter(p => p.kind === 'month_reread').map(p => [p.start, p.end]),
    [['2026-02-22', '2026-02-28'], ['2026-02-15', '2026-02-21'], ['2026-02-08', '2026-02-14'], ['2026-02-01', '2026-02-07']]);
  const bf = G.giftPeriods({ ...CFG.giftSales, monthlyReread: [], backfill: { earliest: '2026-02-20', maxChunksPerRun: 4 } }, now, {});
  assert.deepEqual(bf.filter(p => p.kind === 'backfill').map(p => [p.start, p.end]), [['2026-02-24', '2026-03-02'], ['2026-02-20', '2026-02-23']]);
  const later = G.giftPeriods({ ...CFG.giftSales, monthlyReread: [], backfill: { earliest: '2026-01-01', maxChunksPerRun: 1 } }, now, { backfilledFrom: '2026-02-10' });
  assert.deepEqual(later.filter(p => p.kind === 'backfill').map(p => [p.start, p.end]), [['2026-02-03', '2026-02-09']]);
});

test('backfill: a failed period stays pending and is retried before the backfill moves past it', () => {
  const gcfg = { ...CFG.giftSales, monthlyReread: [], backfill: { earliest: '2026-01-01', maxChunksPerRun: 2 } };
  const now = new Date('2026-03-17T09:00:00Z');
  let state = {};
  const run1 = G.giftPeriods(gcfg, now, state).filter(p => p.kind === 'backfill');
  assert.deepEqual(run1.map(p => [p.start, p.end]), [['2026-02-24', '2026-03-02'], ['2026-02-17', '2026-02-23']]);
  // The newer chunk fails, the older one succeeds.
  state = G.updateBackfillState(state, { period: run1[0], status: 'export_failed' });
  state = G.updateBackfillState(state, { period: run1[1], status: 'accepted' });
  assert.deepEqual(state, { backfilledFrom: '2026-02-17', pending: [{ start: '2026-02-24', end: '2026-03-02' }] });
  // Next run: only the failed period, nothing older.
  const run2 = G.giftPeriods(gcfg, now, state).filter(p => p.kind === 'backfill');
  assert.deepEqual(run2.map(p => [p.start, p.end]), [['2026-02-24', '2026-03-02']]);
  state = G.updateBackfillState(state, { period: run2[0], status: 'refused_by_dashboard' });
  assert.equal(state.pending.length, 1, 'still pending after another failure');
  state = G.updateBackfillState(state, { period: run2[0], status: 'unchanged' });
  assert.deepEqual(state.pending, []);
  // Then the backfill continues from where it was.
  assert.deepEqual(G.giftPeriods(gcfg, now, state).filter(p => p.kind === 'backfill').map(p => p.start), ['2026-02-10', '2026-02-03']);
  // Recent periods never touch the backfill state.
  assert.deepEqual(G.updateBackfillState(state, { period: { start: '2026-03-10', end: '2026-03-16', kind: 'recent' }, status: 'export_failed' }), state);
});

test('precheck refuses empty, cut-off, customer-column and limit-sized exports', () => {
  assert.deepEqual(G.precheckGiftExport(LINES, 'order-line'), []);
  assert.match(G.precheckGiftExport('', 'x')[0], /empty/);
  assert.match(G.precheckGiftExport(LINES.slice(0, -5) + '"cut', 'x')[0], /quoted/);
  assert.match(G.precheckGiftExport('"Day","Customer email"\n2026-03-02,"a@b"\n', 'x')[0], /customer/);
  const big = LINES.split('\n')[0] + '\n' + new Array(G.GIFT_ROW_LIMIT).fill('2026-03-02,"#1","Online Store","Product",1,1,"S",1,0,1,1,0,0,1,0,0,1').join('\n');
  assert.match(G.precheckGiftExport(big, 'x')[0], /query limit/);
});

test('config: giftSales is validated; the example config stays valid and off', () => {
  const ex = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'collector', 'config.example.json'), 'utf8'));
  assert.equal(ex.giftSales.enabled, false);
  const base = { ...ex, adminUrl: 'https://admin.shopify.com/store/x', reportId: '1', workerUrl: 'https://w.example' };
  assert.deepEqual(L.validateConfig(base).filter(e => /giftSales/.test(e)), []);
  assert.ok(L.validateConfig({ ...base, giftSales: { dashboardUrl: 'http://dashboard.example' } }).some(e => /https/.test(e)));
  assert.ok(L.validateConfig({ ...base, giftSales: { dashboardUrl: 'https://d.example', backfill: { earliest: 'soon' } } }).some(e => /earliest/.test(e)));
});

function harness(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization });
    const r = url.endsWith('/failures') ? { status: 200, json: { outcome: 'recorded' } } : responses.shift();
    if (r instanceof Error) throw r;
    return { ok: r.status < 300, status: r.status, json: async () => r.json };
  };
  return { calls, fetchImpl };
}
let n = 0;
const runId = () => `gsx_test_${++n}`;
const P1 = { start: '2026-03-02', end: '2026-03-08', kind: 'recent' };

test('sends both files with the store time zone and currency, retries a 503, stops on a 422 without reporting it twice', async () => {
  const records = [];
  const { calls, fetchImpl } = harness([{ status: 503, json: {} }, { status: 200, json: { outcome: 'accepted' } },
    { status: 422, json: { outcome: 'rejected', problems: ['Online Store on 2026-03-09: net adds up to 9 in the order lines but 10 in the day totals.'] } }]);
  const exports = [];
  const code = await G.collectGiftSales({ cfg: CFG, periods: [P1, { start: '2026-03-09', end: '2026-03-15', kind: 'recent' }],
    exportCsv: async (url) => { exports.push(url); return url.includes(encodeURIComponent('order_name')) ? LINES : TOTALS; },
    secret: 's'.repeat(40), runId, record: r => records.push(r), fetchImpl, sleep: async () => {} });
  assert.equal(code, L.EXIT.VALIDATION_FAILED);
  assert.equal(exports.length, 4);
  const batches = calls.filter(c => c.url === 'https://dashboard.example/api/gift-sales/v1/batches');
  assert.equal(batches.length, 3, 'one retry after the 503, none after the 422');
  assert.deepEqual(Object.keys(batches[0].body).sort(), ['collected_at', 'currency', 'day_totals_csv', 'lines_csv', 'period', 'run_id', 'schema_version', 'timezone']);
  assert.equal(batches[0].body.timezone, 'America/Los_Angeles');
  assert.equal(batches[0].body.lines_csv, LINES);
  assert.equal(batches[0].auth, 'Bearer ' + 's'.repeat(40));
  assert.equal(calls.filter(c => c.url.endsWith('/failures')).length, 0, 'the dashboard already raised its own exception for the refusal');
  assert.deepEqual(records.map(r => r.status), ['accepted', 'refused_by_dashboard']);
});

test('a download failure or a refused file is reported to the dashboard as an exception and nothing is sent', async () => {
  const records = [];
  const { calls, fetchImpl } = harness([]);
  const code = await G.collectGiftSales({ cfg: CFG, periods: [P1], exportCsv: async (url) => url.includes(encodeURIComponent('order_name')) ? LINES.slice(0, -3) + '"x' : TOTALS,
    secret: 's'.repeat(40), runId, record: r => records.push(r), fetchImpl });
  assert.equal(code, L.EXIT.VALIDATION_FAILED);
  assert.equal(calls.filter(c => c.url.endsWith('/batches')).length, 0);
  const f = calls.find(c => c.url.endsWith('/failures'));
  assert.equal(f.body.stage, 'check');
  assert.deepEqual(f.body.period, { start: '2026-03-02', end: '2026-03-08' });
  assert.match(f.body.reason, /incomplete download/);

  const { calls: c2, fetchImpl: f2 } = harness([]);
  const code2 = await G.collectGiftSales({ cfg: CFG, periods: [P1, { start: '2026-02-23', end: '2026-03-01', kind: 'recent' }],
    exportCsv: async () => { throw new Error('Shopify sign-in needed: signed_out'); }, secret: 's'.repeat(40), runId, fetchImpl: f2 });
  assert.equal(code2, L.EXIT.EXPORT_FAILED);
  assert.equal(c2.filter(c => c.url.endsWith('/failures')).length, 1, 'a sign-in problem stops the run after the first period');
  assert.equal(c2[0].body.stage, 'download');
});

test('a dry run downloads and checks but sends nothing; an unreachable dashboard keeps both files in quarantine', async () => {
  const { calls, fetchImpl } = harness([]);
  const records = [];
  assert.equal(await G.collectGiftSales({ cfg: CFG, periods: [P1], exportCsv: async (u) => u.includes(encodeURIComponent('order_name')) ? LINES : TOTALS,
    secret: null, dryRun: true, runId, record: r => records.push(r), fetchImpl }), L.EXIT.OK);
  assert.equal(calls.length, 0);
  assert.equal(records[0].status, 'validated_dry_run');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gift-q-'));
  const down = harness([new Error('ECONNRESET'), new Error('ECONNRESET')]);
  const code = await G.collectGiftSales({ cfg: CFG, periods: [P1], exportCsv: async (u) => u.includes(encodeURIComponent('order_name')) ? LINES : TOTALS,
    secret: 's'.repeat(40), runId, fetchImpl: down.fetchImpl, quarantineDir: dir, sleep: async () => {} });
  // postGiftBatch is called with the default 4 attempts; two network errors then the harness runs out (also an error).
  assert.equal(code, L.EXIT.UPLOAD_FAILED);
  assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('gift_sales_')).length, 2);
  assert.equal(down.calls.filter(c => c.url.endsWith('/failures')).length, 1);
});

test('check-only sends the real files for every check and never reports a failure as an exception', async () => {
  const { calls, fetchImpl } = harness([{ status: 200, json: { outcome: 'checked', ok: true } }, { status: 200, json: { outcome: 'checked', ok: false, problems: ['x'] } }]);
  const records = [];
  const code = await G.collectGiftSales({ cfg: CFG, periods: [P1, { start: '2026-03-09', end: '2026-03-15' }], exportCsv: async (u) => u.includes(encodeURIComponent('order_name')) ? LINES : TOTALS,
    secret: 's'.repeat(40), checkOnly: true, runId, record: r => records.push(r), fetchImpl });
  assert.equal(code, L.EXIT.VALIDATION_FAILED);
  assert.deepEqual(records.map(r => r.status), ['check_passed', 'check_failed']);
  assert.equal(calls.filter(c => c.url.endsWith('/batches')).every(c => c.body.check_only === true), true);
  assert.equal(calls.filter(c => c.url.endsWith('/failures')).length, 0);
});
