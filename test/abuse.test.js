import test from 'node:test';
import assert from 'node:assert/strict';
import { Policy, loadLimits } from '../src/policy.js';
import { VpnGuard, isPrivateIp } from '../src/vpn.js';

const json = (body, ok = true) => async () => ({ ok, json: async () => body });

test('proxycheck: VPN is blocked, clean IP is not, answers are cached', async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const ip = decodeURIComponent(url.split('/v2/')[1].split('?')[0]);
    return { ok: true, json: async () => ({ status: 'ok', [ip]: ip === '8.8.4.4' ? { proxy: 'yes', type: 'VPN' } : { proxy: 'no' } }) };
  };
  const g = new VpnGuard({ provider: 'proxycheck', fetchImpl });
  assert.deepEqual(await g.check('8.8.4.4'), { blocked: true, reason: 'vpn', checked: true });
  assert.equal((await g.check('1.1.1.1')).blocked, false);
  await g.check('8.8.4.4'); await g.check('8.8.4.4');
  assert.equal(calls, 2);
});

test('iphub: block=1 means VPN or hosting', async () => {
  const g1 = new VpnGuard({ provider: 'iphub', apiKey: 'k', fetchImpl: json({ block: 1 }) });
  const g0 = new VpnGuard({ provider: 'iphub', apiKey: 'k', fetchImpl: json({ block: 0 }) });
  assert.equal((await g1.check('8.8.8.8')).blocked, true);
  assert.equal((await g0.check('8.8.8.8')).blocked, false);
  assert.throws(() => new VpnGuard({ provider: 'iphub' }));
});

test('lookup failure fails open by default, closed if configured', async () => {
  const boom = async () => { throw new Error('network'); };
  assert.equal((await new VpnGuard({ provider: 'proxycheck', fetchImpl: boom }).check('8.8.8.8')).blocked, false);
  assert.equal((await new VpnGuard({ provider: 'proxycheck', fetchImpl: boom, failOpen: false }).check('8.8.8.8')).blocked, true);
  assert.equal((await new VpnGuard({ provider: 'proxycheck', fetchImpl: json({}, false) }).check('8.8.8.8')).blocked, false);
});

test('cache expires and the provider can be off or unknown', async () => {
  let t = 0, calls = 0;
  const g = new VpnGuard({ provider: 'proxycheck', ttlMs: 1000, clock: () => t,
    fetchImpl: async () => { calls++; return { ok: true, json: async () => ({ status: 'ok', '8.8.8.8': { proxy: 'no' } }) }; } });
  await g.check('8.8.8.8'); t = 2000; await g.check('8.8.8.8');
  assert.equal(calls, 2);
  assert.equal((await new VpnGuard({ provider: 'none' }).check('8.8.8.8')).checked, false);
  assert.throws(() => new VpnGuard({ provider: 'nope' }));
});

test('private and invalid IPs are never sent to the provider', async () => {
  let calls = 0;
  const g = new VpnGuard({ provider: 'proxycheck', fetchImpl: async () => { calls++; return { ok: true, json: async () => ({}) }; } });
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.20.0.1', '::1', 'unknown', '']) assert.equal((await g.check(ip)).blocked, false);
  assert.equal(calls, 0);
  assert.equal(isPrivateIp('8.8.8.8'), false);
});

// ---- reports ----------------------------------------------------------------------
function setup() {
  let t = Date.UTC(2026, 0, 10, 12);
  const p = new Policy(':memory:', loadLimits({ DAILY_SECONDS_PER_IP: 60 }), () => t);
  return { p, advance: (ms) => { t += ms; } };
}
const NUM = '+8801712345678';

test('pressing 8 blocks the most recent caller of that number', () => {
  const { p, advance } = setup();
  p.logCall({ key: '1.1.1.1', dest: NUM, reason: 'other-urgent' }); advance(60_000);
  p.logCall({ key: '2.2.2.2', dest: NUM, reason: 'other-urgent' });
  const r = p.reportNumber(NUM, { source: 'ivr', autoBan: true });
  assert.deepEqual(r.banned, ['2.2.2.2']);
  assert.ok(p.banStatus('2.2.2.2'));
  assert.equal(p.banStatus('1.1.1.1'), null);
  assert.equal(p.authorizeCall('2.2.2.2', '+8801700000000').code, 'banned');
});

test('web reports wait for review; actioning bans every recent caller, dismissing bans nobody', () => {
  const { p } = setup();
  p.logCall({ key: '1.1.1.1', dest: NUM }); p.logCall({ key: 'acct:abc', dest: NUM }); p.logCall({ key: '3.3.3.3', dest: '+8801799999999' });
  const a = p.reportNumber(NUM, { note: 'harassment', source: 'web' });
  assert.equal(a.banned.length, 0);
  assert.equal(p.banStatus('1.1.1.1'), null);
  assert.equal(p.listReports('pending').length, 1);
  assert.equal(p.listReports('pending')[0].callers.length, 2);

  const res = p.actionReport(a.id, true);
  assert.deepEqual(res.banned.sort(), ['1.1.1.1', 'acct:abc']);
  assert.ok(p.banStatus('acct:abc'));
  assert.equal(p.banStatus('3.3.3.3'), null);
  assert.equal(p.listReports('pending').length, 0);

  const b = p.reportNumber(NUM, { source: 'web' });
  p.unban('1.1.1.1');
  assert.equal(p.actionReport(b.id, false).banned.length, 0);
  assert.equal(p.banStatus('1.1.1.1'), null);
  assert.equal(p.actionReport(9999, true).code, 'not-found');
});

test('reports ban for the configured time and call logs are deleted after retention', () => {
  const { p, advance } = setup();
  p.logCall({ key: '5.5.5.5', dest: NUM });
  p.reportNumber(NUM, { autoBan: true, source: 'ivr' });
  advance(71 * 3600_000); assert.ok(p.banStatus('5.5.5.5'));
  advance(2 * 3600_000); assert.equal(p.banStatus('5.5.5.5'), null);
  advance(15 * 86_400_000); p.purgeOld();
  assert.equal(p.callersOf(NUM, 365).length, 0);
});

test('default daily limit is 5 minutes per IP', () => {
  assert.equal(loadLimits({}).dailySeconds, 300);
});
