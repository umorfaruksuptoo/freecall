import test from 'node:test';
import assert from 'node:assert/strict';
import { Policy, loadLimits } from '../src/policy.js';
import { CallTickets } from '../src/calls.js';
import { createTrunk } from '../src/trunks.js';
import { runCallApp } from '../src/ari.js';

function setup() {
  let t = Date.UTC(2026, 0, 1, 12);
  const clock = () => t;
  const policy = new Policy(':memory:', loadLimits({ DAILY_SECONDS_PER_IP: 60 }), clock);
  const tickets = new CallTickets(policy, null, clock);
  return { policy, tickets, advance: (ms) => { t += ms; } };
}

test('ticket is single use and expires', () => {
  const { tickets, advance } = setup();
  const id = tickets.create({ ip: '1.1.1.1', dest: '+8801712345678', remaining: 60 });
  assert.ok(tickets.claim(id));
  assert.equal(tickets.claim(id), null);
  const id2 = tickets.create({ ip: '1.1.1.2', dest: '+8801712345678', remaining: 60 });
  advance(31_000);
  assert.equal(tickets.claim(id2), null);
});

test('finish charges at most the granted time, and only once', () => {
  const { policy, tickets } = setup();
  policy.authorizeCall('2.2.2.2', '+8801712345678');
  const id = tickets.create({ ip: '2.2.2.2', dest: '+8801712345678', remaining: 60 });
  tickets.claim(id);
  tickets.finish(id, 500);
  assert.equal(policy.usedToday('2.2.2.2'), 62);
  tickets.finish(id, 500);
  assert.equal(policy.usedToday('2.2.2.2'), 62);
});

test('sweep releases an unused ticket so the IP is not stuck busy', () => {
  const { policy, tickets, advance } = setup();
  assert.equal(policy.authorizeCall('3.3.3.3', '+8801712345678').ok, true);
  tickets.create({ ip: '3.3.3.3', dest: '+8801712345678', remaining: 60 });
  advance(31_000);
  tickets.sweep();
  assert.equal(policy.authorizeCall('3.3.3.3', '+8801712345679').ok, true);
});

// Fake Asterisk: records what the app asks for and lets the test fire events.
function fakeAri() {
  const handlers = {};
  const log = [];
  return {
    app: 'freecall',
    log,
    on: (type, fn) => { handlers[type] = fn; },
    emit: (type, ev) => handlers[type](ev),
    ring: async (id) => log.push(['ring', id]),
    answer: async (id) => log.push(['answer', id]),
    hangup: async (id) => log.push(['hangup', id]),
    play: async () => {},
    originate: async (id, q) => log.push(['originate', id, q.endpoint, q.callerId]),
    createBridge: async (id) => log.push(['bridge', id]),
    addToBridge: async (id, ch) => log.push(['add', id, ch.join('+')]),
    destroyBridge: async () => {},
  };
}

test('full call: ticket -> originate -> bridge -> hangup charges the answered time', async () => {
  const { policy, tickets } = setup();
  const ari = fakeAri();
  runCallApp({ ari, tickets, policy, trunk: createTrunk({ TRUNK_TYPE: 'mock' }), env: { CENTRAL_CALLER_ID: 'Central' } });
  assert.equal(policy.authorizeCall('4.4.4.4', '+8801712345678').ok, true);
  const id = tickets.create({ ip: '4.4.4.4', dest: '+8801712345678', remaining: 60 });

  await ari.emit('StasisStart', { args: ['web', id], channel: { id: 'web-chan' } });
  assert.deepEqual(ari.log.find((l) => l[0] === 'originate'),
    ['originate', `out-${id}`, 'Local/8801712345678@mock-callee', 'Central']);

  await ari.emit('StasisStart', { args: ['out', id], channel: { id: `out-${id}` } });
  assert.ok(ari.log.some((l) => l[0] === 'add' && l[2] === `web-chan+out-${id}`));

  await new Promise((r) => setTimeout(r, 1100));
  await ari.emit('ChannelDestroyed', { channel: { id: 'web-chan' } });
  const used = policy.usedToday('4.4.4.4');
  assert.ok(used >= 1 && used <= 3, `used=${used}`);
  assert.ok(ari.log.some((l) => l[0] === 'hangup' && l[1] === `out-${id}`));
  assert.equal(policy.authorizeCall('4.4.4.4', '+8801712345670').ok, true); // slot released
});

test('unknown ticket is hung up and never dialled', async () => {
  const { policy, tickets } = setup();
  const ari = fakeAri();
  runCallApp({ ari, tickets, policy, trunk: createTrunk({ TRUNK_TYPE: 'mock' }), env: {} });
  await ari.emit('StasisStart', { args: ['web', 'deadbeef'], channel: { id: 'x' } });
  assert.deepEqual(ari.log, [['hangup', 'x']]);
});

test('an emergency destination that somehow got into a ticket is refused by the trunk', async () => {
  const { policy, tickets } = setup();
  const ari = fakeAri();
  runCallApp({ ari, tickets, policy, trunk: createTrunk({ TRUNK_TYPE: 'sip' }), env: {} });
  policy.authorizeCall('5.5.5.5', '+880999');
  const id = tickets.create({ ip: '5.5.5.5', dest: '+880999', remaining: 60 });
  await ari.emit('StasisStart', { args: ['web', id], channel: { id: 'w' } });
  assert.ok(!ari.log.some((l) => l[0] === 'originate'));
  assert.ok(ari.log.some((l) => l[0] === 'hangup'));
});
