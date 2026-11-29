// Quota, abuse, identity and verified-account rules. Pure SQLite, so it is easy to test.
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);

export function loadLimits(env = process.env) {
  return {
    dailySeconds: num(env.DAILY_SECONDS_PER_IP, 300),
    verifiedDailySeconds: num(env.VERIFIED_DAILY_SECONDS, 300),
    reportBanHours: num(env.REPORT_BAN_HOURS, 72),
    logRetentionDays: num(env.CALL_LOG_RETENTION_DAYS, 14),
    maxAttemptsPerHour: num(env.MAX_CALL_ATTEMPTS_PER_HOUR, 4),
    maxPerDestPerDay: num(env.MAX_CALLS_PER_DESTINATION_PER_DAY, 3),
    shortCallSeconds: num(env.SHORT_CALL_SECONDS, 6),
    strikesBeforeBan: num(env.STRIKES_BEFORE_BAN, 3),
    banHours: num(env.BAN_HOURS, 24),
  };
}

/** Normalise an IP. IPv6 collapses to its /64 so one user cannot rotate through a whole subnet. */
export function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (net.isIPv4(ip)) return ip;
  if (net.isIPv6(ip)) {
    const full = expandV6(ip);
    return full.split(':').slice(0, 4).join(':') + '::/64';
  }
  return 'unknown';
}

function expandV6(ip) {
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const missing = ip.includes('::') ? 8 - h.length - t.length : 0;
  return [...h, ...Array(missing).fill('0'), ...t].map((g) => g.padStart(4, '0')).join(':');
}

export class Policy {
  constructor(path = ':memory:', limits = loadLimits(), clock = () => Date.now()) {
    this.limits = limits;
    this.now = clock;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS usage (ip TEXT, day TEXT, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip, day));
      CREATE TABLE IF NOT EXISTS bans (ip TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT);
      CREATE TABLE IF NOT EXISTS strikes (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, ip TEXT, dest TEXT, ts INTEGER);
      CREATE INDEX IF NOT EXISTS attempts_ip ON attempts (ip, ts);
      CREATE INDEX IF NOT EXISTS attempts_dest ON attempts (dest, ts);
      CREATE TABLE IF NOT EXISTS identities (id TEXT PRIMARY KEY, ip TEXT, virtual_number TEXT UNIQUE, created INTEGER);
      CREATE TABLE IF NOT EXISTS dest_optout (number TEXT PRIMARY KEY, added INTEGER);
      CREATE TABLE IF NOT EXISTS active (ip TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS call_log (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, dest TEXT, reason TEXT, ts INTEGER);
      CREATE INDEX IF NOT EXISTS call_log_dest ON call_log (dest, ts);
      CREATE TABLE IF NOT EXISTS flags (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, dest TEXT, verdict TEXT, source TEXT, note TEXT, ts INTEGER);
      CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT, note TEXT, source TEXT, ts INTEGER, status TEXT NOT NULL DEFAULT 'pending', banned TEXT);
    `);
    // Verified accounts (added after v1, so migrate older databases in place).
    for (const col of ['verified INTEGER NOT NULL DEFAULT 0', 'sim_id TEXT', 'daily_seconds INTEGER']) {
      try { this.db.exec(`ALTER TABLE identities ADD COLUMN ${col}`); } catch { /* already there */ }
    }
  }

  // ---- verified accounts ---------------------------------------------------------
  /** Quota/ban key: verified accounts are tracked by account, everyone else by IP. */
  quotaKey(ident, ip) { return ident?.verified ? `acct:${ident.id}` : ip; }
  dailyFor(ident) {
    return ident?.verified ? (ident.daily_seconds ?? this.limits.verifiedDailySeconds) : this.limits.dailySeconds;
  }
  getByVirtualNumber(vn) {
    return this.db.prepare('SELECT * FROM identities WHERE virtual_number = ?').get(vn) ?? null;
  }
  /** Mark an account verified; optionally give it a dedicated SIM and its own daily allowance. */
  verifyAccount(vn, { simId = null, dailySeconds = null } = {}) {
    const ident = this.getByVirtualNumber(vn);
    if (!ident) return { ok: false, code: 'not-found' };
    if (simId) {
      const taken = this.db.prepare('SELECT virtual_number FROM identities WHERE sim_id = ? AND id != ?').get(simId, ident.id);
      if (taken) return { ok: false, code: 'sim-taken' };
    }
    this.db.prepare('UPDATE identities SET verified = 1, sim_id = ?, daily_seconds = ? WHERE id = ?')
      .run(simId, dailySeconds, ident.id);
    return { ok: true };
  }
  revokeAccount(vn) {
    const r = this.db.prepare('UPDATE identities SET verified = 0, sim_id = NULL, daily_seconds = NULL WHERE virtual_number = ?').run(vn);
    return { ok: r.changes > 0 };
  }
  simOwner(simId) {
    return this.db.prepare('SELECT virtual_number FROM identities WHERE sim_id = ?').get(simId)?.virtual_number ?? null;
  }
  unban(key) {
    this.db.prepare('DELETE FROM bans WHERE ip = ?').run(key);
    this.db.prepare('DELETE FROM strikes WHERE ip = ?').run(key);
  }

  day() { return new Date(this.now()).toISOString().slice(0, 10); }

  // ---- identity / virtual number -------------------------------------------------
  createIdentity(ip) {
    const id = randomBytes(12).toString('hex');
    let vn;
    for (;;) {
      const d = randomBytes(4).readUInt32BE() % 100000000;
      vn = `VN-${String(d).padStart(8, '0').replace(/(\d{4})(\d{4})/, '$1-$2')}`;
      try {
        this.db.prepare('INSERT INTO identities (id, ip, virtual_number, created) VALUES (?,?,?,?)').run(id, ip, vn, this.now());
        break;
      } catch (e) { if (!/UNIQUE/.test(String(e))) throw e; }
    }
    return { id, virtualNumber: vn };
  }
  getIdentity(id) {
    return this.db.prepare('SELECT * FROM identities WHERE id = ?').get(id) ?? null;
  }

  // ---- bans & strikes ------------------------------------------------------------
  banStatus(ip) {
    const row = this.db.prepare('SELECT until, reason FROM bans WHERE ip = ?').get(ip);
    if (!row) return null;
    if (row.until <= this.now()) { this.db.prepare('DELETE FROM bans WHERE ip = ?').run(ip); return null; }
    return row;
  }
  ban(ip, reason, hours = this.limits.banHours) {
    this.db.prepare('INSERT OR REPLACE INTO bans VALUES (?,?,?)')
      .run(ip, this.now() + hours * 3600_000, reason);
  }
  addStrike(ip, reason) {
    const row = this.db.prepare('SELECT count FROM strikes WHERE ip = ?').get(ip);
    const count = (row?.count ?? 0) + 1;
    this.db.prepare('INSERT OR REPLACE INTO strikes VALUES (?,?,?)').run(ip, count, this.now());
    if (count >= this.limits.strikesBeforeBan) {
      this.ban(ip, reason);
      this.db.prepare('DELETE FROM strikes WHERE ip = ?').run(ip);
      return { banned: true };
    }
    return { banned: false, count };
  }

  // ---- quota ---------------------------------------------------------------------
  usedToday(ip) {
    return this.db.prepare('SELECT seconds FROM usage WHERE ip = ? AND day = ?').get(ip, this.day())?.seconds ?? 0;
  }
  remainingSeconds(key, daily = this.limits.dailySeconds) {
    return Math.max(0, daily - this.usedToday(key));
  }
  charge(ip, seconds) {
    const s = Math.max(0, Math.ceil(seconds));
    this.db.prepare(`INSERT INTO usage VALUES (?,?,?) ON CONFLICT(ip, day) DO UPDATE SET seconds = seconds + excluded.seconds`)
      .run(ip, this.day(), s);
  }

  // ---- call gate -----------------------------------------------------------------
  /** Decide whether `ip` (an IP, or "acct:<id>" for verified accounts) may call `dest` now. Records the attempt when allowed. */
  authorizeCall(ip, dest, daily = this.limits.dailySeconds) {
    const ban = this.banStatus(ip);
    if (ban) return { ok: false, code: 'banned', until: ban.until };

    const remaining = this.remainingSeconds(ip, daily);
    if (remaining <= 0) return { ok: false, code: 'quota' };

    if (this.db.prepare('SELECT 1 FROM dest_optout WHERE number = ?').get(dest))
      return { ok: false, code: 'optout' };

    const act = this.db.prepare('SELECT expires FROM active WHERE ip = ?').get(ip);
    if (act && act.expires > this.now()) return { ok: false, code: 'busy' };

    const hourAgo = this.now() - 3600_000;
    const dayAgo = this.now() - 86_400_000;
    const perHour = this.db.prepare('SELECT COUNT(*) c FROM attempts WHERE ip = ? AND ts > ?').get(ip, hourAgo).c;
    if (perHour >= this.limits.maxAttemptsPerHour) {
      this.addStrike(ip, 'too many call attempts');
      return { ok: false, code: 'rate' };
    }
    const perDest = this.db.prepare('SELECT COUNT(*) c FROM attempts WHERE dest = ? AND ts > ?').get(dest, dayAgo).c;
    if (perDest >= this.limits.maxPerDestPerDay) return { ok: false, code: 'dest-limit' };

    this.db.prepare('INSERT INTO attempts (ip, dest, ts) VALUES (?,?,?)').run(ip, dest, this.now());
    this.db.prepare('INSERT OR REPLACE INTO active VALUES (?,?)').run(ip, this.now() + (remaining + 45) * 1000);
    return { ok: true, remaining };
  }

  /** Called when a call ends. `answeredSeconds` is the bridged duration (0 if nobody answered). */
  finishCall(ip, answeredSeconds) {
    this.db.prepare('DELETE FROM active WHERE ip = ?').run(ip);
    if (answeredSeconds > 0) this.charge(ip, answeredSeconds);
    if (answeredSeconds > 0 && answeredSeconds < this.limits.shortCallSeconds)
      return this.addStrike(ip, 'repeated very short calls');
    return { banned: false };
  }

  // ---- call log & abuse reports --------------------------------------------------
  // We keep only who (quota key) called which number and when, for a short time, so that an
  // abuse report about a number can be traced to the caller. No audio and no call content.
  logCall({ key, dest, reason }) {
    this.db.prepare('INSERT INTO call_log (key, dest, reason, ts) VALUES (?,?,?,?)').run(key, dest, reason ?? null, this.now());
  }
  /** The monitor warned this caller. Kept for admin review only; it never bans by itself. */
  logFlag({ key, dest, verdict, source, note }) {
    this.db.prepare('INSERT INTO flags (key, dest, verdict, source, note, ts) VALUES (?,?,?,?,?,?)')
      .run(key, dest, verdict, source, String(note ?? '').slice(0, 300), this.now());
  }
  listFlags(limit = 100) {
    return this.db.prepare('SELECT * FROM flags ORDER BY ts DESC LIMIT ?').all(limit);
  }

  /** Distinct callers of `dest` in the last `days`, most recent first. */
  callersOf(dest, days = 7) {
    return this.db.prepare(
      'SELECT key, MAX(ts) last, COUNT(*) calls FROM call_log WHERE dest = ? AND ts > ? GROUP BY key ORDER BY last DESC'
    ).all(dest, this.now() - days * 86_400_000);
  }
  /**
   * Record a report about `number`. With autoBan (the callee pressed 8 on the phone, so the caller
   * ID vouches for the number) the most recent caller is blocked at once.
   */
  reportNumber(number, { note = '', source = 'web', autoBan = false } = {}) {
    const callers = this.callersOf(number);
    const banned = [];
    if (autoBan && callers[0]) { this.ban(callers[0].key, 'reported by the person called', this.limits.reportBanHours); banned.push(callers[0].key); }
    const r = this.db.prepare('INSERT INTO reports (number, note, source, ts, status, banned) VALUES (?,?,?,?,?,?)')
      .run(number, String(note).slice(0, 500), source, this.now(), autoBan ? 'actioned' : 'pending', JSON.stringify(banned));
    return { id: Number(r.lastInsertRowid), matched: callers.length, banned };
  }
  listReports(status = 'pending') {
    return this.db.prepare('SELECT * FROM reports WHERE status = ? ORDER BY ts DESC LIMIT 200').all(status)
      .map((r) => ({ ...r, callers: this.callersOf(r.number) }));
  }
  /** Admin decision on a pending report: ban every recent caller of that number, or dismiss it. */
  actionReport(id, ban) {
    const r = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
    if (!r) return { ok: false, code: 'not-found' };
    const banned = [];
    if (ban) for (const c of this.callersOf(r.number)) { this.ban(c.key, 'reported abuse', this.limits.reportBanHours); banned.push(c.key); }
    this.db.prepare('UPDATE reports SET status = ?, banned = ? WHERE id = ?').run(ban ? 'actioned' : 'dismissed', JSON.stringify(banned), id);
    return { ok: true, banned };
  }

  optOut(number) {
    this.db.prepare('INSERT OR IGNORE INTO dest_optout VALUES (?,?)').run(number, this.now());
  }

  purgeOld() {
    const cutoff = this.now() - 3 * 86_400_000;
    this.db.prepare('DELETE FROM attempts WHERE ts < ?').run(cutoff);
    this.db.prepare("DELETE FROM reports WHERE status != 'pending' AND ts < ?").run(this.now() - 30 * 86_400_000);
    this.db.prepare('DELETE FROM flags WHERE ts < ?').run(this.now() - this.limits.logRetentionDays * 86_400_000);
    this.db.prepare('DELETE FROM call_log WHERE ts < ?').run(this.now() - this.limits.logRetentionDays * 86_400_000);
    this.db.prepare('DELETE FROM usage WHERE day < ?').run(new Date(cutoff).toISOString().slice(0, 10));
    this.db.prepare('DELETE FROM bans WHERE until < ?').run(this.now());
    this.db.prepare('DELETE FROM active WHERE expires < ?').run(this.now());
    // Only anonymous identities expire. Verified accounts (and their SIM assignment) are kept.
    this.db.prepare('DELETE FROM identities WHERE verified = 0 AND created < ?').run(this.now() - 30 * 86_400_000);
  }
}
