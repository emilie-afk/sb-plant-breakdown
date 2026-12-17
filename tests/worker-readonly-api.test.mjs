// The management dashboard's read-only API (/api/readonly/v1, READONLY_API_TOKEN). Real routes and migrations,
// synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readCsv, loadBrowserGlobals, ROOT, SAMPLE_FIXTURE } from './load.mjs';
import { makeD1 } from './d1shim.mjs';
import worker from '../worker/src/index.js';

const require = createRequire(import.meta.url);
const SR = require(path.join(ROOT, 'shopify-report.js'));
const PG = require(path.join(ROOT, 'product-grouping.js'));
const g = loadBrowserGlobals();
const sept = SR.parseShopifyProductReport(readCsv(SAMPLE_FIXTURE), { classify: (r) => PG.classifyRecord(r, { detectGenus: g.detectGenus, detectNonPlantType: g.detectNonPlantType }) });
const payload = () => ({
  source: 'shopify', reportScope: 'total_sales_by_product', period: { start: '2026-09-01', end: '2026-09-30' },
  timezone: 'America/Los_Angeles', currency: 'USD', sourceFilename: 'PRIVATE-FILE-NAME.csv', totals: sept.totals.current,
  rows: sept.records.map(r => ({ productId: r.productId || null, title: r.title, vendor: r.vendor, productType: r.ptype, cur: r.cur, prior: r.priorKnown ? r.prior : null })),
});
const K = { INGEST_SECRET: 'i'.repeat(40), VIEWER_SECRET: 'v'.repeat(40), UPLOAD_SECRET: 'u'.repeat(40), SETTINGS_SECRET: 's'.repeat(40),
  DASHBOARD_SECRET: 'd'.repeat(40), AUTH_SECRET: 'a'.repeat(40), REPORTING_SECRET: 'r'.repeat(40), READONLY_API_TOKEN: 'o'.repeat(40) };
const env = (over = {}) => ({ DB: makeD1(path.join(ROOT, 'worker', 'migrations')), ALLOWED_ORIGINS: 'https://dash.example', READONLY_API_ENABLED: 'true', ...K, ...over });
async function call(e, method, p, key, body, headers = {}) {
  const h = { 'content-type': 'application/json', ...headers }; if (key) h.authorization = 'Bearer ' + key;
  const r = await worker.fetch(new Request('https://w.example' + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), e);
  let j = null; try { j = await r.json(); } catch {} return { status: r.status, json: j, headers: r.headers };
}
const ID = encodeURIComponent('shopify:total_sales_by_product:2026-09-01:2026-09-30:r1');

const RO = K.READONLY_API_TOKEN;

test('the read-only token reads only /api/readonly/v1, never the other routes; other keys never read it', async () => {
  const e = env();
  assert.equal((await call(e, 'POST', '/v1/ingest/product-report', K.INGEST_SECRET, payload())).status, 200);
  assert.equal((await call(e, 'GET', '/api/readonly/v1/datasets/reports', RO)).status, 200);
  for (const [m, p] of [['GET', '/v1/reports'], ['GET', `/v1/reports/${ID}/rows`], ['GET', '/v1/imports'], ['GET', '/v1/settings/market_config'], ['GET', '/v1/ingest/coverage']])
    assert.equal((await call(e, m, p, RO)).status, 401, `${m} ${p}`);
  for (const [m, p, b] of [['POST', '/v1/ingest/product-report', payload()], ['PUT', '/v1/settings/catalog_mappings', { value: {}, baseVersion: 0 }]])
    assert.equal((await call(e, m, p, RO, b)).status, 401, `${m} ${p}`);
  for (const k of Object.entries(K).filter(([n]) => n !== 'READONLY_API_TOKEN').map(([, v]) => v))
    assert.equal((await call(e, 'GET', '/api/readonly/v1/datasets/reports', k)).status, 401);
  for (const m of ['POST', 'PUT', 'DELETE']) assert.equal((await call(e, m, '/api/readonly/v1/datasets/reports', RO, {})).status, 405);
});

test('off, unset and colliding tokens switch off only the read-only API; the other keys keep their access', async () => {
  assert.equal((await call(env({ READONLY_API_ENABLED: 'false' }), 'GET', '/api/readonly/v1', RO)).status, 503);
  assert.equal((await call(env({ READONLY_API_TOKEN: '' }), 'GET', '/api/readonly/v1', RO)).status, 503);
  const bad = env({ READONLY_API_TOKEN: K.VIEWER_SECRET });
  assert.equal((await call(bad, 'GET', '/api/readonly/v1/datasets/reports', K.VIEWER_SECRET)).json.error.code, 'reporting_misconfigured');
  for (const enabled of ['true', 'false']) {
    for (const [name, p] of [['VIEWER_SECRET', '/v1/reports'], ['DASHBOARD_SECRET', '/v1/imports'], ['REPORTING_SECRET', '/v1/reports']]) {
      const b = env({ READONLY_API_ENABLED: enabled, READONLY_API_TOKEN: K[name] });
      assert.equal((await call(b, 'GET', '/api/readonly/v1', K[name])).status, 503);
      const r = await call(b, 'GET', p, K[name]);
      const r0 = await call(env(), 'GET', p, K[name]);
      assert.equal(r0.status, 200); assert.equal(r.status, 200, `${name} keeps exactly its usual answer (${enabled})`);
    }
    // and the colliding value gains nothing beyond its own role
    const b = env({ READONLY_API_ENABLED: enabled, READONLY_API_TOKEN: K.VIEWER_SECRET });
    assert.equal((await call(b, 'PUT', '/v1/settings/catalog_mappings', K.VIEWER_SECRET, { value: {}, baseVersion: 0 })).status, 403);
  }
});

test('reports, rows and imports match the viewer reads; private fields withheld; nothing written', async () => {
  const e = env();
  await call(e, 'POST', '/v1/ingest/product-report', K.INGEST_SECRET, payload(), { 'x-sb-client': 'PRIVATE-HOST' });
  await call(e, 'POST', '/v1/ingest/product-report', K.INGEST_SECRET, { ...payload(), rows: 'not rows' });
  const count = async () => (await e.DB.prepare('SELECT (SELECT COUNT(*) FROM import_runs) a, (SELECT COUNT(*) FROM reports) b, (SELECT COUNT(*) FROM report_rows) c').first());
  const before = await count();
  const v = (await call(e, 'GET', '/v1/reports', K.VIEWER_SECRET)).json.reports[0];
  const r = (await call(e, 'GET', '/api/readonly/v1/datasets/reports', RO, undefined, { origin: 'https://dash.example' }));
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  const x = r.json.data[0];
  assert.equal(x.id, v.id); assert.deepEqual(x.totals, v.totals); assert.equal(x.revision, v.revision);
  assert.deepEqual(x.period, { from: v.period_start, to: v.period_end });
  const text = JSON.stringify(r.json);
  for (const s of ['PRIVATE-FILE-NAME', 'PRIVATE-HOST', 'content_hash', 'imported_by']) assert.ok(!text.includes(s), s);
  const vr = (await call(e, 'GET', `/v1/reports/${ID}/rows?offset=0&limit=5000`, K.VIEWER_SECRET)).json.rows;
  const all = [];
  let cur = null;
  do {
    const p = (await call(e, 'GET', `/api/readonly/v1/datasets/report-rows?report_id=${ID}&limit=50${cur ? '&cursor=' + cur : ''}`, RO)).json;
    all.push(...p.data); cur = p.pagination.next_cursor;
  } while (cur);
  assert.equal(all.length, vr.length);
  assert.deepEqual(all.map((y) => [y.seq, y.title, y.current]), vr.map((y) => [y.seq, y.title, y.cur]));
  const imp = (await call(e, 'GET', '/api/readonly/v1/datasets/imports', RO)).json.data;
  assert.ok(imp.some((i) => i.outcome === 'rejected'));
  assert.ok(!JSON.stringify(imp).includes('PRIVATE-HOST') && imp.every((i) => !('error_message' in i)));
  assert.equal((await call(e, 'GET', `/api/readonly/v1/datasets/reports/${ID}`, RO)).json.data.id, decodeURIComponent(ID));
  assert.equal((await call(e, 'GET', '/api/readonly/v1/datasets/report-rows', RO)).status, 400);
  assert.equal((await call(e, 'GET', '/api/readonly/v1/datasets/reports?from=2025-01-01&to=2025-01-31', RO)).json.status, 'empty');
  assert.deepEqual(await count(), before);
});

test('the vendor of each row is withheld unless READONLY_API_INCLUDE_FIELDS lists it', async () => {
  const e = env();
  await call(e, 'POST', '/v1/ingest/product-report', K.INGEST_SECRET, payload());
  const off = (await call(e, 'GET', `/api/readonly/v1/datasets/report-rows?report_id=${ID}&limit=5`, RO)).json;
  assert.ok(off.data.length > 0 && off.data.every((x) => !('vendor' in x)));
  assert.deepEqual(off.completeness, { fields_withheld: ['vendor'] });
  const e2 = { ...e, READONLY_API_INCLUDE_FIELDS: 'vendor' };
  const on = (await call(e2, 'GET', `/api/readonly/v1/datasets/report-rows?report_id=${ID}&limit=5`, RO)).json;
  assert.ok(on.data.every((x) => 'vendor' in x)); assert.deepEqual(on.completeness, { fields_withheld: [] });
});

test('market supplier-store channels are generalised on every page while vendor access is off', async () => {
  const e = env();
  const p = payload();
  const body = { ...p, source: 'market', reportScope: 'readonly_channel_fixture',
    rows: p.rows.map((r) => ({ ...r, vendor: 'Fictional Supplier', salesChannel: 'Fictional Supplier Store' })) };
  const imported = await call(e, 'POST', '/v1/ingest/product-report', K.INGEST_SECRET, body);
  assert.equal(imported.status, 200);
  const id = encodeURIComponent('market:readonly_channel_fixture:2026-09-01:2026-09-30:r1');
  let cursor = null, seen = 0, pages = 0;
  do {
    const result = await call(e, 'GET', `/api/readonly/v1/datasets/report-rows?report_id=${id}&limit=50${cursor ? '&cursor=' + cursor : ''}`, RO);
    assert.equal(result.status, 200);
    assert.ok(!JSON.stringify(result.json).includes('Fictional Supplier'));
    assert.ok(result.json.data.every((r) => !('vendor' in r) && r.sales_channel === 'Market'));
    assert.deepEqual(result.json.completeness.fields_withheld, ['vendor', 'sales_channel']);
    seen += result.json.data.length; pages++;
    cursor = result.json.pagination.next_cursor;
  } while (cursor);
  assert.equal(seen, body.rows.length);
  assert.ok(pages > 1);
  const original = await call(e, 'GET', `/v1/reports/${id}/rows?limit=5`, K.VIEWER_SECRET);
  assert.ok(original.json.rows.every((r) => r.salesChannel === 'Fictional Supplier Store'));
  const optedIn = await call({ ...e, READONLY_API_INCLUDE_FIELDS: 'vendor' }, 'GET', `/api/readonly/v1/datasets/report-rows?report_id=${id}&limit=5`, RO);
  assert.ok(optedIn.json.data.every((r) => r.vendor === 'Fictional Supplier' && r.sales_channel === 'Fictional Supplier Store'));
  assert.deepEqual(optedIn.json.completeness.fields_withheld, []);
});

test('non-market sales channels remain available when vendors are withheld', async () => {
  for (const source of ['shopify', 'amazon']) {
    const e = env();
    const p = payload();
    const body = { ...p, source, reportScope: 'readonly_channel_fixture',
      rows: p.rows.map((r) => ({ ...r, salesChannel: 'Online channel' })) };
    assert.equal((await call(e, 'POST', '/v1/ingest/product-report', K.INGEST_SECRET, body)).status, 200);
    const id = encodeURIComponent(`${source}:readonly_channel_fixture:2026-09-01:2026-09-30:r1`);
    const result = await call(e, 'GET', `/api/readonly/v1/datasets/report-rows?report_id=${id}&limit=5`, RO);
    assert.equal(result.status, 200);
    assert.ok(result.json.data.every((r) => r.sales_channel === 'Online channel' && !('vendor' in r)));
    assert.deepEqual(result.json.completeness.fields_withheld, ['vendor']);
  }
});
