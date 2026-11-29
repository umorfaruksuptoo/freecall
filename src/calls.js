// One-time call tickets. The browser never sends a phone number over SIP: it dials a random
// ticket, and the server looks up the destination it already validated and authorised.
import { randomBytes } from 'node:crypto';

const UNCLAIMED_TTL_MS = 30_000;

export class CallTickets {
  constructor(policy, pool = null, clock = () => Date.now()) {
    this.policy = policy;
    this.pool = pool;
    this.now = clock;
    this.map = new Map();
  }

  // `ip` is the quota key: an IP address, or "acct:<id>" for verified accounts.
  create({ ip, dest, remaining, sim = null }) {
    const id = randomBytes(12).toString('hex');
    this.map.set(id, { id, ip, dest, remaining, sim, created: this.now(), claimed: false, done: false });
    return id;
  }

  get(id) { return this.map.get(id) ?? null; }

  /** Returns the ticket once, or null if unknown, expired, or already used. */
  claim(id) {
    const t = this.map.get(id);
    if (!t || t.claimed || t.done || this.now() - t.created > UNCLAIMED_TTL_MS) return null;
    t.claimed = true;
    return t;
  }

  /** End a call exactly once and charge the answered seconds. */
  finish(id, answeredSeconds = 0) {
    const t = this.map.get(id);
    if (!t || t.done) return null;
    t.done = true;
    // Never charge more than was granted (plus 2 s of signalling slack).
    const secs = Math.min(Math.max(0, answeredSeconds), t.remaining + 2);
    const res = this.policy.finishCall(t.ip, secs);
    if (t.sim) this.pool?.release(t.sim.id, secs);
    setTimeout(() => this.map.delete(id), 60_000).unref?.();
    return { ...res, seconds: secs };
  }

  /** Release tickets that were never used, and calls that outlived any possible limit. */
  sweep() {
    for (const t of this.map.values()) {
      if (t.done) continue;
      const age = this.now() - t.created;
      if ((!t.claimed && age > UNCLAIMED_TTL_MS) || age > (t.remaining + 90) * 1000) this.finish(t.id, 0);
    }
  }
}
