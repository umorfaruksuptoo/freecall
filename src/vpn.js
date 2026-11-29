// VPN / proxy / Tor detection, so one person can't dodge the daily limit by hopping IPs.
// Detection is never perfect: it asks an IP-reputation service and caches the answer.
// Providers: "proxycheck" (proxycheck.io), "iphub" (iphub.info), or "none" (off).
import net from 'node:net';

const PRIVATE = [/^10\./, /^127\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^::1$/, /^f[cd]/i, /^fe80/i];
export const isPrivateIp = (ip) => !net.isIP(ip) || PRIVATE.some((r) => r.test(ip));

const PROVIDERS = {
  proxycheck: {
    url: (ip, key) => `https://proxycheck.io/v2/${encodeURIComponent(ip)}?vpn=1&asn=1${key ? `&key=${encodeURIComponent(key)}` : ''}`,
    headers: () => ({}),
    parse: (j, ip) => {
      const r = j?.[ip];
      if (j?.status !== 'ok' || !r) return null;
      return r.proxy === 'yes' ? { blocked: true, reason: String(r.type || 'proxy').toLowerCase() } : { blocked: false };
    },
  },
  iphub: {
    url: (ip) => `https://v2.api.iphub.info/ip/${encodeURIComponent(ip)}`,
    headers: (key) => ({ 'X-Key': key }),
    parse: (j) => (typeof j?.block === 'number' ? { blocked: j.block === 1, reason: 'vpn-or-hosting' } : null),
  },
};

export class VpnGuard {
  constructor({ provider = 'none', apiKey = '', failOpen = true, ttlMs = 24 * 3600_000,
    fetchImpl = fetch, clock = () => Date.now() } = {}) {
    if (provider !== 'none' && !PROVIDERS[provider]) throw new Error(`Unknown VPN_PROVIDER "${provider}"`);
    if (provider === 'iphub' && !apiKey) throw new Error('VPN_PROVIDER=iphub needs VPN_API_KEY');
    Object.assign(this, { provider, apiKey, failOpen, ttlMs, fetchImpl, now: clock, cache: new Map() });
  }

  get enabled() { return this.provider !== 'none'; }

  /** Resolves { blocked, reason?, checked }. Never throws. */
  async check(ip) {
    if (!this.enabled || isPrivateIp(ip)) return { blocked: false, checked: false };
    const hit = this.cache.get(ip);
    if (hit && hit.exp > this.now()) return hit.res;

    const p = PROVIDERS[this.provider];
    let res;
    try {
      const r = await this.fetchImpl(p.url(ip, this.apiKey), { headers: p.headers(this.apiKey), signal: AbortSignal.timeout(2500) });
      const parsed = r.ok ? p.parse(await r.json(), ip) : null;
      if (!parsed) throw new Error('unusable response');
      res = { ...parsed, checked: true };
      this.#remember(ip, res, this.ttlMs);
    } catch {
      // Lookup failed. Fail open by default: wrongly locking someone out in an emergency is worse
      // than letting one abuser through, and the daily limit and bans still apply.
      res = { blocked: !this.failOpen, reason: 'lookup-failed', checked: false };
      this.#remember(ip, res, 60_000);
    }
    return res;
  }

  #remember(ip, res, ttl) {
    if (this.cache.size > 20_000) this.cache.clear();
    this.cache.set(ip, { res, exp: this.now() + ttl });
  }
}

export function vpnFromEnv(env = process.env) {
  return new VpnGuard({
    provider: env.VPN_PROVIDER || 'none',
    apiKey: env.VPN_API_KEY || '',
    failOpen: env.VPN_FAIL_OPEN !== 'false',
  });
}
