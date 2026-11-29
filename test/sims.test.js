import test from 'node:test';
import assert from 'node:assert/strict';
import { Policy, loadLimits } from '../src/policy.js';
import { SimPool } from '../src/sims.js';
import { CallTickets } from '../src/calls.js';
import { createTrunk } from '../src/trunks.js';
import { runCallApp } from '../src/ari.js';

const SIMS = [
  { id: 'a', endpoint: 'gw-1', dedicated: false, maxCalls: 1, dailyCapSeconds: 100 },
  { id: 'b', endpoint: 'gw-2', dedicated: false, maxCalls: 1, dailyCapSeconds: 100 },
  { id: 'v1', endpoint: 'gw-7', dedicated: true, maxCalls: 1, dailyCapSeconds: 100 },
];
function setup(opts) {
  let t = Date.UTC(2026, 0, 1, 12);
  const clock = () => t;
  const policy = new Policy(':memory:', loadLimits({ DAILY_SECONDS_PER_IP: 60 }), clock);
  const pool = new SimPool(policy.db, SIMS, { clock, ...opts });
  return { policy, pool, advance: (ms) => { t += ms; } };
}

test('shared pool picks the least-used SIM and never a dedicated one', () => {
  const { pool } = setup();
  const first = pool.acquire().sim;
  pool.release(first.id, 40);
  const next = pool.acquire().sim;
  assert.notEqual(next.id, first.id);      // the other SIM has used less today
  const third = pool.acquire().sim;
  assert.ok(['a', 'b'].includes(third.id));
  assert.equal(pool.acquire().error, 'lines-full'); // both busy; v1 is reserved
});

test('a SIM stops taking calls at its daily cap', () => {
  const { pool } = setup();
  const s = pool.acquire().sim; pool.release(s.id, 100);
  const s2 = pool.acquire().sim; pool.release(s2.id, 100);
  assert.equal(pool.acquire().error, 'lines-full');
  assert.equal(pool.status().find((x) => x.id === 'a').state, 'capped');
});

test('cap resets the next day', () => {
  const { pool, advance } = setup();
  for (let i = 0; i < 2; i++) pool.release(pool.acquire().sim.id, 100);
  assert.equal(pool.acquire().error, 'lines-full');
  advance(86_400_000);
  assert.ok(pool.acquire().sim);
});

test('repeated carrier failures park a SIM, then it recovers', () => {
  const { pool, advance } = setup();
  for (let i = 0; i < 3; i++) pool.markFailure('a');
  for (let i = 0; i < 5; i++) { const g = pool.acquire(); assert.equal(g.sim.id, 'b'); pool.release('b', 0); }
  advance(301_000);
  const ids = new Set();
  for (let i = 0; i < 2; i++) ids.add(pool.acquire().sim.id);
  assert.deepEqual([...ids].sort(), ['a', 'b']);
});

test('admin-disabled SIM is skipped', () => {
  const { pool } = setup();
  pool.setDisabled('a', true);
  assert.equal(pool.acquire().sim.id, 'b');
  assert.equal(pool.acquire().error, 'lines-full');
  assert.equal(pool.setDisabled('nope', true), false);
});

test('dedicated SIM serves only its owner and reports busy instead of borrowing the pool', () => {
  const { pool } = setup();
  assert.equal(pool.acquire({ dedicatedSimId: 'v1' }).sim.id, 'v1');
  assert.equal(pool.acquire({ dedicatedSimId: 'v1' }).error, 'sim-busy');
  assert.equal(pool.acquire().sim.id.length > 0, true); // shared pool unaffected
});

test('dedicated fallback to the pool is opt-in', () => {
  const { pool } = setup({ dedicatedFallback: true });
  pool.acquire({ dedicatedSimId: 'v1' });
  assert.ok(['a', 'b'].includes(pool.acquire({ dedicatedSimId: 'v1' }).sim.id));
});

test('verify: one SIM per account, own quota key, survives purge, revoke clears it', () => {
  const { policy } = setup();
  const a = policy.createIdentity('1.1.1.1'); const b = policy.createIdentity('2.2.2.2');
  assert.equal(policy.verifyAccount('VN-nope').code, 'not-found');
  assert.equal(policy.verifyAccount(a.virtualNumber, { simId: 'v1', dailySeconds: 600 }).ok, true);
  assert.equal(policy.verifyAccount(b.virtualNumber, { simId: 'v1' }).code, 'sim-taken');
  const ia = policy.getIdentity(a.id);
  assert.equal(policy.quotaKey(ia, '1.1.1.1'), `acct:${a.id}`);
  assert.equal(policy.dailyFor(ia), 600);
  assert.equal(policy.dailyFor(policy.getIdentity(b.id)), 60);
  assert.equal(policy.simOwner('v1'), a.virtualNumber);

  policy.db.prepare('UPDATE identities SET created = 0').run();
  policy.purgeOld();
  assert.ok(policy.getIdentity(a.id), 'verified account kept');
  assert.equal(policy.getIdentity(b.id), null, 'anonymous identity expired');

  policy.revokeAccount(a.virtualNumber);
  assert.equal(policy.quotaKey(policy.getIdentity(a.id), '1.1.1.1'), '1.1.1.1');
});

test('verified quota is per account, not per IP, and separate from the IP quota', () => {
  const { policy } = setup();
  const a = policy.createIdentity('9.9.9.9');
  policy.verifyAccount(a.virtualNumber, { dailySeconds: 300 });
  const key = `acct:${a.id}`;
  assert.equal(policy.authorizeCall(key, '+8801712345678', 300).remaining, 300);
  policy.finishCall(key, 250);
  assert.equal(policy.remainingSeconds(key, 300), 50);
  assert.equal(policy.remainingSeconds('9.9.9.9'), 60); // the shared IP is untouched
});

test('call end releases the SIM and records its usage; ARI failure marks it', async () => {
  const { policy, pool } = setup();
  const tickets = new CallTickets(policy, pool);
  const sim = pool.acquire().sim;
  policy.authorizeCall('3.3.3.3', '+8801712345678');
  const id = tickets.create({ ip: '3.3.3.3', dest: '+8801712345678', remaining: 60, sim });
  tickets.claim(id);
  tickets.finish(id, 30);
  assert.equal(pool.usedToday(sim.id), 30);
  assert.equal(pool.load(sim.id), 0);

  // Asterisk refuses the originate (ARI 500): the app reports the SIM as failing.
  const handlers = {};
  const ari = {
    app: 'freecall', on: (t, f) => { handlers[t] = f; },
    ring: async () => {}, hangup: async () => {}, answer: async () => {}, play: async () => {},
    originate: async () => { throw new Error('ARI POST /channels/x -> 500'); },
  };
  runCallApp({ ari, tickets, policy, pool, trunk: createTrunk({ TRUNK_TYPE: 'sip' }), env: {} });
  for (let i = 0; i < 3; i++) {
    const s = pool.acquire({ dedicatedSimId: null }).sim;
    policy.authorizeCall(`4.4.4.${i}`, `+880171234567${i}`);
    const tid = tickets.create({ ip: `4.4.4.${i}`, dest: `+880171234567${i}`, remaining: 60, sim: s });
    await handlers.StasisStart({ args: ['web', tid], channel: { id: `c${i}` } });
  }
  assert.equal(pool.status().find((x) => x.id === 'b').state, 'down'); // least-used SIM b took 3 failures and was parked
  assert.equal(pool.status().find((x) => x.id === 'a').state, 'ready');
});

test('trunk builds per-SIM dial strings', () => {
  const sip = createTrunk({ TRUNK_TYPE: 'gsm-gateway' });
  assert.equal(sip.endpoint('+8801712345678', { endpoint: 'gsm-gateway-3' }), 'PJSIP/+8801712345678@gsm-gateway-3');
  const q = createTrunk({ TRUNK_TYPE: 'quectel' });
  assert.equal(q.endpoint('+8801712345678', { endpoint: 'quectel2' }), 'Quectel/quectel2/+8801712345678');
});
