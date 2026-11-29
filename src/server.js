import 'dotenv/config';
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Policy, loadLimits, normalizeIp } from './policy.js';
import { parseDestination, allowedCountries } from './dialing.js';
import { createTrunk } from './trunks.js';
import { CallTickets } from './calls.js';
import { SimPool, loadSims } from './sims.js';
import { vpnFromEnv } from './vpn.js';
import { monitorFromEnv } from './monitor.js';
import { Ari, runCallApp } from './ari.js';

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;

const required = ['ARI_URL', 'ARI_USER', 'ARI_PASS', 'SIP_WSS_URL', 'SIP_DOMAIN'];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing env vars: ${missing.join(', ')}\nCopy .env.example to .env and fill it in.`);
  process.exit(1);
}

const dataDir = env.DATA_DIR || join(here, '..', 'data'); // on Render, point this at the persistent disk
mkdirSync(dataDir, { recursive: true });
const limits = loadLimits(env);
const allowed = allowedCountries(env);
const policy = new Policy(join(dataDir, 'calls.db'), limits);
const pool = new SimPool(policy.db, loadSims(env.SIMS_FILE || join(here, '..', 'config', 'sims.json'), env),
  { dedicatedFallback: env.DEDICATED_FALLBACK === 'true' });
const tickets = new CallTickets(policy, pool);
const vpn = vpnFromEnv(env);
const monitor = monitorFromEnv(env);
const trunk = createTrunk(env, allowed);
setInterval(() => { policy.purgeOld(); pool.purgeOld(); }, 3600_000).unref();
setInterval(() => tickets.sweep(), 5000).unref();

// ---- Asterisk ----------------------------------------------------------------------
const ari = new Ari({ url: env.ARI_URL, user: env.ARI_USER, pass: env.ARI_PASS, app: env.ARI_APP || 'freecall' });
runCallApp({ ari, tickets, trunk, policy, pool, env });
(function connectLoop() {
  ari.connect().then(() => console.log('[ari] connected')).catch((e) => {
    console.error(`[ari] cannot connect (${e.message}), retrying in 5s`);
    setTimeout(connectLoop, 5000);
  });
})();

// ---- HTTP --------------------------------------------------------------------------
const app = express();
app.set('trust proxy', Number(env.TRUST_PROXY || 0));
app.disable('x-powered-by');
app.use(express.json({ limit: '2kb' }));
const clientIp = (req) => normalizeIp(req.ip);

const hits = new Map();
function apiLimiter(max, windowMs) {
  return (req, res, next) => {
    const key = `${clientIp(req)}:${req.path}`;
    const now = Date.now();
    const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    arr.push(now);
    hits.set(key, arr);
    if (arr.length > max) return res.status(429).json({ error: 'rate-limit' });
    next();
  };
}
setInterval(() => hits.clear(), 600_000).unref();

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'microphone=(self)',
    'X-Frame-Options': 'DENY',
    // Scripts and styles only from this site. The browser may open wss:// connections to the SIP server.
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  });
  next();
});
app.get('/healthz', (req, res) => res.type('text').send('ok'));
app.use(express.static(join(here, '..', 'public')));

function iceServers(identity) {
  const servers = [{ urls: env.STUN_URL || 'stun:stun.l.google.com:19302' }];
  if (env.TURN_URL && env.TURN_SECRET) {
    // coturn "use-auth-secret": short-lived credentials, nothing static is shipped to browsers.
    const username = `${Math.floor(Date.now() / 1000) + 600}:${identity}`;
    const credential = createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
    servers.push({ urls: env.TURN_URL.split(','), username, credential });
  }
  return servers;
}

function who(req) {
  const ip = clientIp(req);
  const ident = typeof req.body?.identity === 'string' ? policy.getIdentity(req.body.identity) : null;
  const key = policy.quotaKey(ident, ip);
  return { ip, ident, key, daily: policy.dailyFor(ident) };
}

app.post('/api/session', apiLimiter(20, 60_000), async (req, res) => {
  const ip = clientIp(req);
  let ident = who(req).ident;
  // Verified accounts are judged by account; an IP ban doesn't lock out someone we vetted.
  const banned = policy.banStatus(ident?.verified ? `acct:${ident.id}` : ip);
  if (banned) return res.status(403).json({ error: 'banned', until: banned.until });
  if (ident) policy.db.prepare('UPDATE identities SET ip = ? WHERE id = ?').run(ip, ident.id);
  else {
    const c = policy.createIdentity(ip);
    ident = policy.getIdentity(c.id);
  }
  const key = policy.quotaKey(ident, ip);
  const daily = policy.dailyFor(ident);
  const vpnBlocked = ident.verified ? false : (await vpn.check(ip)).blocked;
  res.json({
    vpnBlocked,
    identity: ident.id,
    virtualNumber: ident.virtual_number,
    verified: !!ident.verified,
    dedicatedLine: !!ident.sim_id,
    remainingSeconds: policy.remainingSeconds(key, daily),
    dailySeconds: daily,
    countries: allowed,
  });
});

// POST (not GET) so the identity secret never lands in URLs or access logs.
app.post('/api/status', apiLimiter(60, 60_000), (req, res) => {
  const { key, daily } = who(req);
  res.json({ remainingSeconds: policy.remainingSeconds(key, daily), dailySeconds: daily, banned: !!policy.banStatus(key) });
});

const MESSAGES = {
  'emergency-service': 'This service cannot call emergency services or short codes. Hang up and dial your local emergency number from a phone.',
  invalid: 'That is not a valid phone number. Use the format +<country code><number>.',
  country: 'Calls to that country are not available yet.',
  banned: 'This connection is blocked for misuse.',
  quota: 'You have used your free calling time for today.',
  optout: 'This number has asked not to receive calls from this service.',
  busy: 'You already have a call in progress.',
  rate: 'Too many call attempts. Please wait before trying again.',
  'dest-limit': 'This number has received too many calls today.',
  'lines-full': 'All lines are busy right now. Please try again in a minute.',
  'sim-busy': 'Your dedicated line is busy. Try again in a moment.',
  'sim-down': 'Your dedicated line is unavailable right now.',
  unavailable: 'The phone system is starting up. Try again shortly.',
  vpn: 'VPNs, proxies and Tor cannot be used with this service. Please turn yours off and try again. This protects people from being harassed.',
  pledge: 'Please confirm that this is a real emergency and that you will not disturb anyone.',
  reason: 'Please choose what kind of emergency this is.',
};
const fail = (res, code, status = 403) => res.status(status).json({ error: code, message: MESSAGES[code] });

const REASONS = ['medical', 'accident', 'fire-rescue', 'safety', 'missing-person', 'other-urgent'];

app.post('/api/call', apiLimiter(10, 60_000), async (req, res) => {
  const { ip, ident, key, daily } = who(req);
  if (!ident) return fail(res, 'invalid', 400);
  if (req.body?.pledge !== true) return fail(res, 'pledge', 400);
  if (!REASONS.includes(req.body?.reason)) return fail(res, 'reason', 400);

  const dest = parseDestination(req.body?.to, allowed);
  if (dest.error) return fail(res, dest.error, 400);

  // "Never disturb anyone": warn callers who don't look like they're in an emergency. Advisory only:
  // they can confirm and continue, and nothing here bans anyone. See src/monitor.js.
  if (req.body?.acknowledged !== true) {
    const a = await monitor.assess({ reason: req.body.reason, note: req.body?.note });
    if (a.level === 'warn') {
      policy.logFlag({ key, dest: dest.number, verdict: a.verdict, source: a.source, note: a.note });
      return res.status(409).json({ error: 'review', message: a.message });
    }
  }

  if (!ari.ready) return fail(res, 'unavailable', 503);
  if (!ident.verified && (await vpn.check(ip)).blocked) return fail(res, 'vpn', 403);

  // Reserve a SIM first (a verified account with its own SIM only ever uses that SIM)...
  const got = pool.acquire({ dedicatedSimId: ident.verified ? ident.sim_id : null });
  if (got.error) return fail(res, got.error, 503);

  // ...then apply quota and abuse rules, giving the SIM back if the call isn't allowed.
  const gate = policy.authorizeCall(key, dest.number, daily);
  if (!gate.ok) {
    pool.release(got.sim.id, 0);
    return fail(res, gate.code, gate.code === 'rate' ? 429 : 403);
  }

  policy.logCall({ key, dest: dest.number, reason: req.body.reason });
  const ticket = tickets.create({ ip: key, dest: dest.number, remaining: gate.remaining, sim: got.sim });
  res.json({
    ticket,
    remainingSeconds: gate.remaining,
    sip: { ws: env.SIP_WSS_URL, domain: env.SIP_DOMAIN },
    iceServers: iceServers(ident.id),
  });
});

// Anyone who got an unwanted call can report their number. Reports wait for a human to review
// (the instant route is pressing 8 when ringing the number back, which proves the caller ID).
app.post('/api/report', apiLimiter(5, 3600_000), (req, res) => {
  const n = parseDestination(req.body?.number, allowed);
  if (n.error) return res.status(400).json({ error: n.error, message: 'Enter the phone number that received the unwanted call, with country code.' });
  policy.reportNumber(n.number, { note: req.body?.note, source: 'web' });
  res.json({ ok: true, message: 'Thank you. We have received your report and will review it.' });
});

// ---- admin (disabled unless ADMIN_TOKEN is set) -------------------------------------
const admin = express.Router();
const adminAuth = (req, res, next) => {
  if (!env.ADMIN_TOKEN) return res.status(404).end();
  const got = Buffer.from(req.get('authorization') || '');
  const want = Buffer.from(`Bearer ${env.ADMIN_TOKEN}`);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return res.status(401).json({ error: 'unauthorized' });
  next();
};
admin.use(apiLimiter(20, 60_000), adminAuth);

admin.get('/sims', (req, res) => res.json(pool.status(policy)));

admin.post('/accounts/verify', (req, res) => {
  const { virtualNumber, simId = null, dailySeconds = null } = req.body ?? {};
  if (simId && (!pool.has(simId) || !pool.isDedicated(simId)))
    return res.status(400).json({ error: 'simId must be a SIM marked "dedicated": true in sims.json' });
  if (dailySeconds != null && !(Number.isInteger(dailySeconds) && dailySeconds > 0 && dailySeconds <= 7200))
    return res.status(400).json({ error: 'dailySeconds must be an integer between 1 and 7200' });
  const r = policy.verifyAccount(String(virtualNumber), { simId, dailySeconds });
  res.status(r.ok ? 200 : 400).json(r);
});
admin.post('/accounts/revoke', (req, res) => res.json(policy.revokeAccount(String(req.body?.virtualNumber))));
admin.post('/sims/disable', (req, res) => res.json({ ok: pool.setDisabled(String(req.body?.simId), true) }));
admin.post('/sims/enable', (req, res) => res.json({ ok: pool.setDisabled(String(req.body?.simId), false) }));
admin.get('/flags', (req, res) => res.json(policy.listFlags()));
admin.get('/reports', (req, res) => res.json(policy.listReports(String(req.query.status || 'pending'))));
admin.post('/reports/action', (req, res) => res.json(policy.actionReport(Number(req.body?.id), req.body?.ban === true)));
admin.post('/unban', (req, res) => { policy.unban(String(req.body?.key)); res.json({ ok: true }); });
app.use('/admin', admin);

const port = Number(env.PORT || 3000);
app.listen(port, () => console.log(`freeonlinecall on :${port} | trunk=${trunk.type} sims=${pool.sims.size} vpn=${vpn.provider} monitor=${monitor.aiEnabled ? 'ai+rules' : 'rules'} | countries=${allowed.join(',')}`));
