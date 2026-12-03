// Unknown Amazon inventory must stay unknown along the whole path:
// import → shared storage (real Worker + migrations) → reload → period
// aggregation → group totals → out-of-stock alert. A blank cell read as 0
// would flag a product with traffic as out of stock. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT } from './load.mjs';
import { makeD1 } from './d1shim.mjs';
import worker from '../worker/src/index.js';

const require = createRequire(import.meta.url);
const AP = require(path.join(ROOT, 'amazon-parse.js'));
const AR = require(path.join(ROOT, 'amazon-report.js'));
const SS = require(path.join(ROOT, 'shared-sync.js'));
const PE = require(path.join(ROOT, 'period-engine.js'));
const PG = require(path.join(ROOT, 'product-grouping.js'));

const DASH = 'd'.repeat(40);
const env = () => ({ DB: makeD1(path.join(ROOT, 'worker', 'migrations')), DASHBOARD_SECRET: DASH, INGEST_SECRET: 'i'.repeat(40) });
async function call(e, method, p, body) {
  const res = await worker.fetch(new Request('https://w.example' + p, {
    method, headers: { authorization: 'Bearer ' + DASH, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), e);
  return res.json();
}
const helpers = { amazonSnapshotIdentity: AR.amazonSnapshotIdentity };

// The same rule the dashboard's alert panel applies (app.js renderAlerts).
const oosAlerts = (rows) => rows.filter(p => p.inv === 0 && p.glance >= 50).map(p => p.asin);

const HEAD = ['(Child) ASIN', 'Title', 'Sessions - Total', 'Units Ordered', 'Ordered Product Sales', 'Available Inventory Units'];
function month(rows) { return AP.parseAmazonMetricData([HEAD].concat(rows)); }
function snapOf(p, start, end) {
  return { id: 'amazon_' + start + '_' + end + '_synthetic', source: 'amazon', startDate: start, endDate: end,
           products: p.products, meta: { capabilities: p.capabilities, reportScope: p.capabilities.reportVersion, sourceFilename: 'synthetic.csv' } };
}
async function roundTrip(e, snap) {
  const conv = SS.sharedPayloadFromSnapshot(snap);
  assert.equal(conv.ok, true, conv.reason);
  const up = await call(e, 'POST', '/v1/ingest/product-report', conv.payload);
  assert.equal(up.outcome, 'succeeded', JSON.stringify(up.errors));
  const reps = (await call(e, 'GET', '/v1/reports?source=amazon')).reports;
  const rep = reps.find(r => r.period_start === snap.startDate);
  const rows = (await call(e, 'GET', '/v1/reports/' + encodeURIComponent(rep.id) + '/rows')).rows;
  return SS.sharedSnapshotFromReport(rep, rows, helpers);
}

const OCT = month([
  ['B0SYNTH001', 'Synthetic Echeveria Alpha', '200', '10', '$100.00', '14'],
  ['B0SYNTH002', 'Synthetic Echeveria Beta', '150', '3', '$30.00', ''],     // blank: unknown
  ['B0SYNTH003', 'Synthetic Haworthia Gamma', '90', '0', '$0.00', '0'],     // a real zero
  ['B0SYNTH004', 'Synthetic Sedum Delta', '120', '4', '$40.00', '']         // blank: unknown
]);
const NOV = month([
  ['B0SYNTH001', 'Synthetic Echeveria Alpha', '210', '11', '$110.00', '9'],
  ['B0SYNTH002', 'Synthetic Echeveria Beta', '160', '2', '$20.00', ''],
  ['B0SYNTH003', 'Synthetic Haworthia Gamma', '95', '0', '$0.00', '0']
  // B0SYNTH004 is absent from November: its current stock is unknown
]);

test('import: blank inventory is null, a reported zero stays 0', () => {
  const by = Object.fromEntries(OCT.products.map(p => [p.asin, p.inv]));
  assert.deepEqual(by, { B0SYNTH001: 14, B0SYNTH002: null, B0SYNTH003: 0, B0SYNTH004: null });
  assert.deepEqual(oosAlerts(OCT.products), ['B0SYNTH003']);
});

test('shared storage round trip keeps unknown inventory unknown', async () => {
  const e = env();
  const back = await roundTrip(e, snapOf(OCT, '2026-10-01', '2026-10-31'));
  const by = Object.fromEntries(back.products.map(p => [p.asin, p.inv]));
  assert.deepEqual(by, { B0SYNTH001: 14, B0SYNTH002: null, B0SYNTH003: 0, B0SYNTH004: null });
  assert.deepEqual(oosAlerts(back.products), ['B0SYNTH003'], 'only the reported zero can raise an alert');
  // records built from the reloaded snapshot keep null too
  const recs = back.products.map(p => AR.amazonToRecord(p));
  assert.equal(recs.find(r => r.asin === 'B0SYNTH002').cur.inv, null);
});

test('period aggregation and group totals never turn unknown into 0', async () => {
  const e = env();
  const oct = await roundTrip(e, snapOf(OCT, '2026-10-01', '2026-10-31'));
  const nov = await roundTrip(e, snapOf(NOV, '2026-11-01', '2026-11-30'));
  const recs = (s) => s.products.map(p => AR.amazonToRecord(p));
  const agg = PE.periodAggregate([
    { end: '2026-10-31', records: recs(oct) },
    { end: '2026-11-30', records: recs(nov) }
  ]);
  const inv = (asin) => { const r = agg.find(x => x.asin === asin); return r.cur ? r.cur.inv : r.inv; };
  assert.equal(inv('B0SYNTH001'), 9, 'latest month, not the sum');
  assert.equal(inv('B0SYNTH002'), null, 'blank in the latest month: unknown');
  assert.equal(inv('B0SYNTH003'), 0, 'reported zero');
  assert.equal(inv('B0SYNTH004'), null, 'absent from the latest month: unknown, not 0');
  const flat = agg.map(r => ({ asin: r.asin, inv: r.cur ? r.cur.inv : r.inv, glance: r.cur ? r.cur.glance : r.glance }));
  assert.deepEqual(oosAlerts(flat), ['B0SYNTH003']);

  // A group of known and unknown figures sums the known ones and counts the rest.
  const t = PG.groupTotals(agg.filter(r => /Echeveria/.test(r.title)));
  assert.equal(t.cur.inv, 9);
  assert.equal(t.cur.invUnknownN, 1);
  // A group with nothing known is unknown, not 0.
  const u = PG.groupTotals(agg.filter(r => r.asin === 'B0SYNTH004'));
  assert.equal(u.cur.inv, null);
});

test('rows stored before migration 0007 read back as before', async () => {
  const e = env();
  const back = await roundTrip(e, snapOf(OCT, '2026-10-01', '2026-10-31'));
  assert.ok(back);
  // Simulate a pre-0007 row: inv_known NULL keeps the stored figure.
  await e.DB.prepare('UPDATE report_rows SET inv_known = NULL').run();
  const rep = (await call(e, 'GET', '/v1/reports?source=amazon')).reports[0];
  const rows = (await call(e, 'GET', '/v1/reports/' + encodeURIComponent(rep.id) + '/rows')).rows;
  assert.equal(rows.find(r => r.asin === 'B0SYNTH001').cur.inv, 14);
  assert.equal(rows.find(r => r.asin === 'B0SYNTH002').cur.inv, 0, 'legacy rows keep their stored value');
});
