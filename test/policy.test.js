import test from 'node:test';
import assert from 'node:assert/strict';
import { Policy, loadLimits, normalizeIp } from '../src/policy.js';

const make = () => {
  let t = Date.UTC(2026, 0, 1, 12);
  const p = new Policy(':memory:', loadLimits({ DAILY_SECONDS_PER_IP: 60 }), () => t);
  return { p, advance: (ms) => { t += ms; } };
};

test('quota: 60s per IP per day, resets next day', () => {
  const { p, advance } = make();
  assert.equal(p.authorizeCall('1.1.1.1', '+15550000001').remaining, 60);
  p.finishCall('1.1.1.1', 45);
  assert.equal(p.remainingSeconds('1.1.1.1'), 15);
  assert.equal(p.authorizeCall('1.1.1.1', '+15550000002').remaining, 15);
  p.finishCall('1.1.1.1', 15);
  assert.equal(p.authorizeCall('1.1.1.1', '+15550000003').code, 'quota');
  advance(86_400_000);
  assert.equal(p.authorizeCall('1.1.1.1', '+15550000003').ok, true);
});

test('concurrent calls from one IP are refused', () => {
  const { p } = make();
  assert.equal(p.authorizeCall('2.2.2.2', '+15550000001').ok, true);
  assert.equal(p.authorizeCall('2.2.2.2', '+15550000002').code, 'busy');
});

test('three very short answered calls ban the IP', () => {
  const { p } = make();
  for (let i = 0; i < 3; i++) {
    assert.equal(p.authorizeCall('3.3.3.3', `+1555000010${i}`).ok, true);
    p.finishCall('3.3.3.3', 2);
  }
  assert.equal(p.authorizeCall('3.3.3.3', '+15550000199').code, 'banned');
});

test('attempt rate limit per hour', () => {
  const { p } = make();
  for (let i = 0; i < 4; i++) { p.authorizeCall('4.4.4.4', `+1555000020${i}`); p.finishCall('4.4.4.4', 0); }
  assert.equal(p.authorizeCall('4.4.4.4', '+15550000299').code, 'rate');
});

test('one destination cannot be harassed from many IPs', () => {
  const { p } = make();
  for (let i = 0; i < 3; i++) { p.authorizeCall(`5.5.5.${i}`, '+15550000300'); p.finishCall(`5.5.5.${i}`, 0); }
  assert.equal(p.authorizeCall('5.5.5.9', '+15550000300').code, 'dest-limit');
});

test('opt-out blocks destination', () => {
  const { p } = make();
  p.optOut('+15550000400');
  assert.equal(p.authorizeCall('6.6.6.6', '+15550000400').code, 'optout');
});

test('IPv6 collapses to /64, IPv4-mapped unwraps', () => {
  assert.equal(normalizeIp('::ffff:9.9.9.9'), '9.9.9.9');
  assert.equal(normalizeIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), normalizeIp('2001:db8:1:2::1'));
});
