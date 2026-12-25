// Collector: an automated ShipStation window that did not sign in is not
// opened again until a person signs in through the normal window.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './load.mjs';
import * as SS from '../collector/src/shipstation.mjs';

// ── ShipStation: an automated window that did not work is not reopened ──
test('ShipStation sign-in block: written on failure, kept across runs, cleared after a person signs in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssblock-'));
  assert.equal(SS.readSignInBlock(dir), null);
  const first = SS.writeSignInBlock(dir, 'ShipStation login_required', new Date('2026-10-19T09:00:00Z'));
  const again = SS.writeSignInBlock(dir, 'ShipStation login_required', new Date('2026-10-20T09:00:00Z'));
  assert.equal(again.since, first.since, 'the first failure date is kept');
  assert.ok(SS.readSignInBlock(dir).blocked);
  SS.clearSignInBlock(dir);
  assert.equal(SS.readSignInBlock(dir), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('collector: a blocked run skips the automated ShipStation window and says how to sign in', () => {
  const src = fs.readFileSync(path.join(ROOT, 'collector/src/collect.mjs'), 'utf8');
  const blockAt = src.indexOf('readSignInBlock(paths.base)'), openAt = src.indexOf('ss = ss || await openShipStation');
  assert.ok(blockAt > 0 && openAt > blockAt, 'the block is checked before any window opens');
  assert.match(src, /re-checked this run, still signed out; run npm run login:shipstation/);
  assert.match(src, /SS\.writeSignInBlock\(base/);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'collector/package.json'), 'utf8'));
  assert.match(pkg.scripts['login:shipstation'], /--shipstation/);
});

// ── a blocked run re-checks the saved session quietly instead of skipping it ──
test('collector: a blocked run re-checks the saved ShipStation session without the sign-in wait', () => {
  const src = fs.readFileSync(path.join(ROOT, 'collector/src/collect.mjs'), 'utf8');
  const blockAt = src.indexOf('if (block && mPeriods.length)');
  assert.ok(blockAt > 0, 'only re-checks when there is market data to collect');
  const recheckAt = src.indexOf('openShipStation(cfg, browser, { recheck: true })', blockAt);
  assert.ok(recheckAt > blockAt, 'the blocked branch opens ShipStation in re-check mode');
  assert.match(src, /async function openShipStation\(cfg, shopifyBrowser, opts = \{\}\)/);
  assert.match(src, /const wait = headed && !opts\.recheck \? \(cfg\.signInWaitMinutes \?\? 30\) : 0;/, 're-check never waits for a person');
  assert.match(src, /ShipStation re-check: still signed in; sign-in block cleared\./);
});

// ── settleAuthState: a sign-in page seen once is not proof of a sign-out ──
function fakePage(states) {
  // Each authState() call reads page.url() once; advance on every url() read.
  const pages = {
    authenticated: { url: 'https://app.shipstation.com/dashboard/reports/ProductSales', text: 'Product Sales', password: 0 },
    login_required: { url: 'https://app.shipstation.com/login', text: 'Sign in', password: 1 },
    unknown: { url: 'https://app.shipstation.com/loading', text: '', password: 0 }
  };
  let i = -1;
  const cur = () => pages[states[Math.min(i, states.length - 1)]];
  return {
    calls: () => i + 1,
    url() { i++; return cur().url; },
    locator(sel) {
      return {
        count: async () => (sel === 'input[type=password]' ? cur().password : 0),
        innerText: async () => cur().text
      };
    },
    waitForTimeout: async () => {}
  };
}
test('ShipStation settleAuthState: keeps watching through a passing sign-in page and returns authenticated', async () => {
  const page = fakePage(['login_required', 'unknown', 'authenticated']);
  assert.equal(await SS.settleAuthState(page, 60000), 'authenticated');
  assert.equal(page.calls(), 3, 'stops as soon as the page is signed in');
});
test('ShipStation settleAuthState: a page still on sign-in when the time is up is reported as login_required', async () => {
  const page = fakePage(['login_required']);
  assert.equal(await SS.settleAuthState(page, 0), 'login_required', 'reports what the page shows at the end');
  const slow = fakePage(['unknown', 'login_required']);
  assert.equal(await SS.settleAuthState(slow, 5), 'login_required');
});

// ── a shared browser profile (e.g. the GP collector's signed-in Edge profile) ──
test('collector: profileDir shares an existing profile, never edits its settings, and waits while it is busy', async () => {
  const B = await import('../collector/src/browser.mjs');
  const S = await import('../collector/src/signin.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-profile-'));
  try {
    const cfg = { browserChannel: 'msedge', profileDir: dir, profileWaitMinutes: 0 };
    const p = B.localPaths(cfg);
    assert.equal(p.profile, path.resolve(dir)); assert.equal(p.sharedProfile, true);
    assert.throws(() => B.localPaths({ profileDir: 'relative/profile' }), /absolute/);
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Default', 'Preferences'), JSON.stringify({ session: { restore_on_startup: 5 } }));
    assert.equal(S.keepSessionsAcrossRestarts(cfg), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8')).session.restore_on_startup, 5, 'untouched');
    assert.equal(B.profileInUse(dir), false, 'no lockfile: free');
    fs.writeFileSync(path.join(dir, 'lockfile'), '');
    assert.equal(B.profileInUse(dir), false, 'a stale lockfile nobody holds is free');
    await B.waitForProfile(cfg);   // free: returns at once
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const L = await import('../collector/src/lib.mjs');
  assert.equal(L.failureCodeFor(L.EXIT.PROFILE_BUSY), 'profile_in_use');
  const src = fs.readFileSync(path.join(ROOT, 'collector/src/collect.mjs'), 'utf8');
  assert.match(src, /openBrowser\(cfg\)\.catch\(profileBusy\)/);
  assert.match(src, /openShipStation\(cfg, browser\)\.catch\(profileBusy\)/);
});

// ── ShipStation export: a missed click names its step and is tried once more ──
test('ShipStation step: a failure names the step and keeps the sign-in code', async () => {
  await assert.rejects(SS.shipstationStep('Export to', async () => { throw new Error('locator.click: Timeout 30000ms exceeded.\nCall log: ...'); }),
    (e) => e.shipstationStep === 'Export to' && /^ShipStation step "Export to" failed: locator\.click: Timeout 30000ms exceeded\.$/.test(e.message));
  const signIn = Object.assign(new Error('signed out'), { code: 'sign_in' });
  await assert.rejects(SS.shipstationStep('Date range', async () => { throw signIn; }), (e) => e.code === 'sign_in');
  assert.equal(await SS.shipstationStep('CSV', async () => 7), 7);
});
test('ShipStation export: a missed click is tried once more; sign-in and wrong dates are not', async () => {
  const period = { start: '2026-12-05', end: '2026-12-11' };
  const stepFail = (name) => Object.assign(new Error(`ShipStation step "${name}" failed: timeout`), { shipstationStep: name });
  let calls = 0;
  const flaky = async () => { calls++; if (calls === 1) throw stepFail('Export to'); return { text: 'csv', shownRange: '2026-12-05..2026-12-11' }; };
  const out = await SS.exportProductSales({}, {}, period, { once: flaky });
  assert.equal(calls, 2); assert.equal(out.text, 'csv'); assert.equal(out.attempts, 2);
  assert.match(out.retriedAfter, /step "Export to"/);

  calls = 0;
  const ok = await SS.exportProductSales({}, {}, period, { once: async () => { calls++; return { text: 'csv', shownRange: '' }; } });
  assert.equal(calls, 1); assert.equal(ok.attempts, 1); assert.equal(ok.retriedAfter, null);

  calls = 0;
  await assert.rejects(SS.exportProductSales({}, {}, period, { once: async () => { calls++; throw stepFail('CSV'); } }), /step "CSV"/);
  assert.equal(calls, 2, 'gives up after the second attempt');

  for (const err of [Object.assign(stepFail('Date range'), { code: 'sign_in' }),
                     new Error('ShipStation was asked for ProductSales 2026-12-04..2026-12-11, not 2026-12-05..2026-12-11.'),
                     new Error('The Store filter is not "All Stores".')]) {
    calls = 0;
    await assert.rejects(SS.exportProductSales({}, {}, period, { once: async () => { calls++; throw err; } }));
    assert.equal(calls, 1, 'not retried: ' + err.message);
  }
});
test('collector: a market period that worked on the second attempt says so in the log', () => {
  const src = fs.readFileSync(path.join(ROOT, 'collector/src/collect.mjs'), 'utf8');
  assert.match(src, /first attempt failed \(\$\{out\.retriedAfter\}\); second attempt worked\./);
  const ss = fs.readFileSync(path.join(ROOT, 'collector/src/shipstation.mjs'), 'utf8');
  assert.match(ss, /runReq\.catch\(\(\) => \{\}\)/, 'an abandoned request wait cannot end the process');
  assert.match(ss, /dlPromise\.catch\(\(\) => \{\}\)/);
});
