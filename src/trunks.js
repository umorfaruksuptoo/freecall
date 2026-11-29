// Pluggable trunks. A trunk turns a validated E.164 number plus the chosen SIM into an
// Asterisk dial string. Add a new carrier by adding one entry to TYPES.
// Which SIM carries a call, and how many calls it can take, is decided by the SIM pool (sims.js).
import { assertDialable } from './dialing.js';

const FORMATS = {
  plus: (n) => n,                       // +8801712345678
  digits: (n) => n.slice(1),            // 8801712345678
  idd00: (n) => '00' + n.slice(1),      // 008801712345678
};

// sim.endpoint is the PJSIP endpoint name (sip / gsm-gateway) or the modem device (quectel).
const TYPES = {
  // Any SIP carrier, or a SIP GSM gateway (GoIP, Dinstar, OpenVox...) with one SIP account per SIM port.
  sip: (fmt) => (n, sim) => `PJSIP/${fmt(n)}@${sim.endpoint}`,
  'gsm-gateway': (fmt) => (n, sim) => `PJSIP/${fmt(n)}@${sim.endpoint}`,
  // USB GSM modems with chan_quectel, one device per SIM.
  quectel: (fmt) => (n, sim) => `Quectel/${sim.endpoint}/${fmt(n)}`,
  // Development only: calls a local test extension that plays a recording. No carrier, no cost.
  mock: () => (n) => `Local/${n.slice(1)}@mock-callee`,
};

export function createTrunk(env = process.env, allowedCc) {
  const type = env.TRUNK_TYPE || 'mock';
  const make = TYPES[type];
  if (!make) throw new Error(`Unknown TRUNK_TYPE "${type}". Use one of: ${Object.keys(TYPES).join(', ')}`);
  const fmtName = env.TRUNK_NUMBER_FORMAT || 'plus';
  const fmt = FORMATS[fmtName];
  if (!fmt) throw new Error(`Unknown TRUNK_NUMBER_FORMAT "${fmtName}"`);
  const build = make(fmt);
  return {
    type,
    // Last line of defence: every dial string is re-validated here.
    endpoint(e164, sim = { endpoint: 'carrier' }) {
      assertDialable(e164, allowedCc);
      return build(e164, sim);
    },
  };
}
