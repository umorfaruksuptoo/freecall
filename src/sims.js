// SIM pool. Shared SIMs serve everyone (least-used first). SIMs flagged "dedicated" are held
// back for verified accounts that were assigned that exact SIM.
import { readFileSync, existsSync } from 'node:fs';

/** sims.json: [{ id, endpoint, dailyCapSeconds?, maxCalls?, dedicated? }] */
export function loadSims(path, env = process.env) {
  // SIMS_JSON lets hosts without a private file (Render) set the list as an environment variable.
  if (env.SIMS_JSON || (path && existsSync(path))) {
    const list = JSON.parse(env.SIMS_JSON || readFileSync(path, 'utf8'));
    const ids = new Set();
    return list.map((s) => {
      if (!s.id || !s.endpoint) throw new Error('each SIM needs "id" and "endpoint"');
      if (ids.has(s.id)) throw new Error(`duplicate SIM id ${s.id}`);
      ids.add(s.id);
      return {
        id: String(s.id), endpoint: String(s.endpoint), dedicated: !!s.dedicated,
        maxCalls: Number(s.maxCalls) || 1,
        dailyCapSeconds: Number(s.dailyCapSeconds) || Number(env.SIM_DAILY_CAP_SECONDS) || 3600,
      };
    });
  }
  // No file: a single shared SIM named after the trunk endpoint (keeps the simple setup working).
  return [{ id: 'default', endpoint: env.TRUNK_PJSIP_ENDPOINT || env.TRUNK_QUECTEL_DEVICE || 'carrier',
    dedicated: false, maxCalls: Number(env.TRUNK_MAX_LINES) || 1, dailyCapSeconds: Number(env.SIM_DAILY_CAP_SECONDS) || 3600 }];
}

export class SimPool {
  constructor(db, sims, { clock = () => Date.now(), failLimit = 3, cooldownMs = 300_000, dedicatedFallback = false } = {}) {
    this.db = db;
    this.sims = new Map(sims.map((s) => [s.id, s]));
    this.now = clock;
    this.failLimit = failLimit;
    this.cooldownMs = cooldownMs;
    this.dedicatedFallback = dedicatedFallback;
    this.active = new Map();
    this.fails = new Map();
    db.exec(`
      CREATE TABLE IF NOT EXISTS sim_usage (sim TEXT, day TEXT, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (sim, day));
      CREATE TABLE IF NOT EXISTS sim_state (sim TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0);
    `);
  }

  day() { return new Date(this.now()).toISOString().slice(0, 10); }
  has(id) { return this.sims.has(id); }
  isDedicated(id) { return !!this.sims.get(id)?.dedicated; }
  usedToday(id) {
    return this.db.prepare('SELECT seconds FROM sim_usage WHERE sim = ? AND day = ?').get(id, this.day())?.seconds ?? 0;
  }
  isDisabled(id) {
    return !!this.db.prepare('SELECT disabled FROM sim_state WHERE sim = ?').get(id)?.disabled;
  }
  setDisabled(id, disabled) {
    if (!this.sims.has(id)) return false;
    this.db.prepare('INSERT INTO sim_state VALUES (?,?) ON CONFLICT(sim) DO UPDATE SET disabled = excluded.disabled')
      .run(id, disabled ? 1 : 0);
    return true;
  }
  inCooldown(id) { return (this.fails.get(id)?.until ?? 0) > this.now(); }
  load(id) { return this.active.get(id) ?? 0; }

  /** Why a SIM can't take a call right now, or null if it can. */
  blocker(sim) {
    if (this.isDisabled(sim.id)) return 'disabled';
    if (this.inCooldown(sim.id)) return 'down';
    if (this.usedToday(sim.id) >= sim.dailyCapSeconds) return 'capped';
    if (this.load(sim.id) >= sim.maxCalls) return 'busy';
    return null;
  }

  /** Reserve a SIM. `dedicatedSimId` is set for verified accounts that own a SIM. */
  acquire({ dedicatedSimId = null } = {}) {
    if (dedicatedSimId) {
      const sim = this.sims.get(dedicatedSimId);
      const why = sim ? this.blocker(sim) : 'down';
      if (!why) return this.#take(sim);
      if (!this.dedicatedFallback) return { error: why === 'busy' ? 'sim-busy' : 'sim-down' };
    }
    const pick = [...this.sims.values()]
      .filter((s) => !s.dedicated && !this.blocker(s))
      .sort((a, b) => this.usedToday(a.id) - this.usedToday(b.id) || this.load(a.id) - this.load(b.id) || a.id.localeCompare(b.id))[0];
    return pick ? this.#take(pick) : { error: 'lines-full' };
  }

  #take(sim) {
    this.active.set(sim.id, this.load(sim.id) + 1);
    return { sim };
  }

  /** Give the SIM back and record the seconds it carried. */
  release(simId, answeredSeconds = 0) {
    if (!this.sims.has(simId)) return;
    this.active.set(simId, Math.max(0, this.load(simId) - 1));
    const s = Math.max(0, Math.ceil(answeredSeconds));
    if (s > 0) {
      this.db.prepare('INSERT INTO sim_usage VALUES (?,?,?) ON CONFLICT(sim, day) DO UPDATE SET seconds = seconds + excluded.seconds')
        .run(simId, this.day(), s);
      this.fails.delete(simId); // a call got through, so the SIM is healthy
    }
  }

  /** The carrier or modem refused to place a call. Repeated failures park the SIM for a while. */
  markFailure(simId) {
    const f = this.fails.get(simId) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= this.failLimit) { f.until = this.now() + this.cooldownMs; f.count = 0; }
    this.fails.set(simId, f);
  }

  /** Free shared lines, for a quick "are we full" answer in the UI. */
  freeSharedLines() {
    let n = 0;
    for (const s of this.sims.values()) if (!s.dedicated && !this.blocker(s)) n += s.maxCalls - this.load(s.id);
    return n;
  }

  status(policy) {
    return [...this.sims.values()].map((s) => ({
      id: s.id, endpoint: s.endpoint, dedicated: s.dedicated,
      owner: s.dedicated ? policy?.simOwner(s.id) ?? null : null,
      state: this.blocker(s) ?? 'ready',
      active: this.load(s.id), maxCalls: s.maxCalls,
      usedToday: this.usedToday(s.id), dailyCapSeconds: s.dailyCapSeconds,
    }));
  }

  purgeOld() {
    const cutoff = new Date(this.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    this.db.prepare('DELETE FROM sim_usage WHERE day < ?').run(cutoff);
  }
}
