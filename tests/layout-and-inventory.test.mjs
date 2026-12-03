// Page layout (one toolbar, filters behind a toggle, technical notes under
// "Report details") and the rule that a blank inventory cell is unknown,
// never a zero that could raise an out-of-stock alert. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './load.mjs';

const require = createRequire(import.meta.url);
const AP = require(path.join(ROOT, 'amazon-parse.js'));
const body = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

function slice(id) {
  const s = body.indexOf('id="' + id + '"');
  const n = body.indexOf('class="tab-panel"', s + 10);
  return body.slice(s, n < 0 ? undefined : n);
}

test('header: Data settings and the account menu (with Sign out) sit on the title line', () => {
  const head = body.slice(body.indexOf('<header class="topbar">'), body.indexOf('</header>'));
  assert.match(head, /id="data-settings-btn"/);
  assert.match(head, /id="acct-menu"[\s\S]*id="sb-logout"/, 'Sign out is inside the account menu');
  assert.match(head, /id="sb-session-who"/);
});

test('each data tab: one toolbar with the period bar and one Export menu; report picker under Report details', () => {
  for (const [tab, period, snap, prov] of [
    ['tab-shopify', 'sb-period', 'shopify-snap-select', 'sb-provenance'],
    ['tab-vendors', 'vn-period', 'vendors-snap-select', 'vn-provenance'],
    ['tab-amazon', 'az-period', 'amazon-snap-select', 'az-provenance']]) {
    const t = slice(tab);
    const toolbar = t.slice(t.indexOf('class="toolbar"'), t.indexOf('</details>', t.indexOf('class="toolbar"')));
    assert.match(toolbar, new RegExp('id="' + period + '"'), period + ' in the toolbar');
    assert.match(toolbar, /class="menu export-menu"/, 'Export menu in the toolbar of ' + tab);
    assert.equal((t.match(/class="menu export-menu"/g) || []).length, 1, 'one Export menu in ' + tab);
    const details = t.slice(t.indexOf('class="panel report-details"'));
    assert.ok(t.indexOf('class="panel report-details"') > 0, 'Report details in ' + tab);
    assert.match(details, new RegExp('id="' + snap + '"'), snap + ' under Report details');
    assert.match(details, new RegExp('id="' + prov + '"'), prov + ' under Report details');
  }
});

test('filters: Measure and Search stay visible, the rest is behind the Filters toggle with chips', () => {
  for (const [bar, measure, search, hidden] of [
    ['shopify-scopebar', 'sb-measure', 'sb-search', ['sb-vendor', 'sb-ptype', 'sb-group', 'sb-channel', 'sb-plantscope', 'sb-flagged']],
    ['vendors-scopebar', 'vn-measure', 'vn-search', ['vn-ptype', 'vn-channel', 'vn-plantscope']],
    ['az-scopebar', 'az-measure', 'az-search', ['az-group', 'az-plantscope', 'az-flagged']]]) {
    const s = body.indexOf('id="' + bar + '"');
    const b = body.slice(s, body.indexOf('-reset"', s));
    const filters = b.slice(b.indexOf('<details class="filters"'), b.indexOf('</details>') + 10);
    assert.ok(b.indexOf('id="' + measure + '"') < b.indexOf('<details class="filters"'), measure + ' visible');
    assert.ok(b.indexOf('id="' + search + '"') < b.indexOf('<details class="filters"'), search + ' visible');
    for (const id of hidden) assert.match(filters, new RegExp('id="' + id + '"'), id + ' behind Filters');
    assert.match(b, new RegExp('data-chips-for="' + bar + '"'));
  }
});

test('a blank inventory cell stays unknown (null), so it cannot raise an out-of-stock alert', () => {
  const rows = [
    ['(Child) ASIN', 'Title', 'Sessions - Total', 'Units Ordered', 'Ordered Product Sales', 'Available Inventory Units'],
    ['B0SYNTH001', 'Synthetic Echeveria', '120', '6', '$60.00', '14'],
    ['B0SYNTH002', 'Synthetic Haworthia', '80', '2', '$20.00', ''],
    ['B0SYNTH003', 'Synthetic Sedum', '60', '0', '$0.00', '0']
  ];
  const p = AP.parseAmazonMetricData(rows);
  assert.equal(p.capabilities.hasInventory, true);
  const by = Object.fromEntries(p.products.map(x => [x.asin, x]));
  assert.equal(by.B0SYNTH001.inv, 14);
  assert.equal(by.B0SYNTH002.inv, null, 'blank is unknown, not 0');
  assert.equal(by.B0SYNTH003.inv, 0, 'a reported zero stays zero');
  const oos = p.products.filter(x => x.inv === 0 && x.glance > 0).map(x => x.asin);
  assert.deepEqual(oos, ['B0SYNTH003']);
});

test('a file without an inventory column keeps inventory hidden (0, not reported)', () => {
  const rows = [
    ['(Child) ASIN', 'Title', 'Sessions - Total', 'Units Ordered', 'Ordered Product Sales'],
    ['B0SYNTH001', 'Synthetic Echeveria', '120', '6', '$60.00']
  ];
  const p = AP.parseAmazonMetricData(rows);
  assert.equal(p.capabilities.hasInventory, false);
  assert.equal(p.products[0].inv, 0);
});
