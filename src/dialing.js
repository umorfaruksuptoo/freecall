// Destination rules for South Asia, including the emergency-number guard.
//
// The guarantee: no emergency or short-code number can pass. Every South Asian
// subscriber number has at least 7 digits after the country code, so anything
// shorter is refused no matter what it is. The explicit list below is a second
// layer and documents the common ones.

export const MIN_SUBSCRIBER_DIGITS = 7;

// min/max = digits after the country code, without the national trunk "0".
export const COUNTRIES = {
  '93':  { name: 'Afghanistan', min: 9, max: 9 },
  '880': { name: 'Bangladesh', min: 8, max: 10 },
  '975': { name: 'Bhutan', min: 7, max: 8 },
  '91':  { name: 'India', min: 10, max: 10 },
  '960': { name: 'Maldives', min: 7, max: 7 },
  '977': { name: 'Nepal', min: 8, max: 10 },
  '92':  { name: 'Pakistan', min: 9, max: 10 },
  '94':  { name: 'Sri Lanka', min: 9, max: 9 },
};

// Known emergency / public-safety short codes (not exhaustive, see note above).
export const EMERGENCY_CODES = new Set([
  '911', '112', '999', '000', '110', '113', '114', '115', '119', '100', '101', '102', '103', '104',
  '105', '106', '107', '108', '109', '1098', '1099', '1090', '1091', '1930', '181', '1122', '1015',
  '15', '16', '17', '18', '1515', '1990', '1919', '199', '144', '1166', '1133', '1160', '1130',
]);

const CC_BY_LENGTH = Object.keys(COUNTRIES).sort((a, b) => b.length - a.length);

export function allowedCountries(env = process.env) {
  const list = (env.ALLOWED_COUNTRY_CODES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list.filter((c) => COUNTRIES[c]) : Object.keys(COUNTRIES);
}

/**
 * Validate and normalise a destination.
 * Returns { number: '+8801712345678', cc, country } or { error }, where error is one of
 * 'emergency-service' | 'invalid' | 'country'.
 */
export function parseDestination(raw, allowed = Object.keys(COUNTRIES)) {
  let s = String(raw ?? '').trim();
  // Only digits, spaces and common separators. No '*', '#', ',' (post-dial tricks) or letters.
  if (s.length > 25 || /[^\d\s().+-]/.test(s)) return { error: 'invalid' };
  s = s.replace(/[\s().-]/g, '');

  // Bare digits with no country code: short codes are emergency, the rest need a +.
  if (!s.startsWith('+') && !s.startsWith('00')) {
    const bare = s.replace(/^0+/, '');
    if (bare.length > 0 && (bare.length < MIN_SUBSCRIBER_DIGITS || EMERGENCY_CODES.has(bare)))
      return { error: 'emergency-service' };
    return { error: 'invalid' };
  }
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (!/^\+\d+$/.test(s)) return { error: 'invalid' };

  const digits = s.slice(1);
  const cc = CC_BY_LENGTH.find((c) => digits.startsWith(c));
  if (!cc || !allowed.includes(cc)) return { error: 'country' };

  const national = digits.slice(cc.length).replace(/^0+/, '');
  if (national.length < MIN_SUBSCRIBER_DIGITS || EMERGENCY_CODES.has(national))
    return { error: 'emergency-service' };
  const { min, max, name } = COUNTRIES[cc];
  if (national.length < min || national.length > max) return { error: 'invalid' };
  return { number: `+${cc}${national}`, cc, country: name };
}

/** Guard used at the last moment before a trunk dials. Throws if not dialable. */
export function assertDialable(e164, allowed) {
  const p = parseDestination(e164, allowed);
  if (p.error || p.number !== e164) throw new Error(`refusing to dial (${p.error || 'not normalised'})`);
  return p;
}

/** Best-effort conversion of a caller ID (maybe local format like 017...) to E.164. */
export function toE164(raw, defaultCc) {
  const s = String(raw ?? '').replace(/[\s().-]/g, '');
  if (!s) return null;
  const candidate = s.startsWith('+') || s.startsWith('00') ? s
    : (s.startsWith('0') && defaultCc ? `+${defaultCc}${s.slice(1)}` : null);
  if (!candidate) return null;
  return parseDestination(candidate).number ?? null;
}
