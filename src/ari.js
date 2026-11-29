// Minimal Asterisk REST Interface client and the call-control app. No third-party deps.
import { toE164 } from './dialing.js';

export class Ari {
  constructor({ url, user, pass, app }) {
    this.base = url.replace(/\/$/, '') + '/ari';
    this.auth = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
    this.app = app;
    this.user = user; this.pass = pass;
    this.handlers = new Map();
    this.ready = false;
  }

  on(type, fn) { this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]); }

  async req(method, path, query = {}) {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null)).toString();
    const res = await fetch(`${this.base}${path}${qs ? `?${qs}` : ''}`, { method, headers: { Authorization: this.auth } });
    if (!res.ok) throw new Error(`ARI ${method} ${path} -> ${res.status}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  }

  /** Connect the events WebSocket. Resolves when open; reconnects automatically afterwards. */
  connect() {
    return new Promise((resolve, reject) => {
      const wsUrl = this.base.replace(/^http/, 'ws') +
        `/events?app=${encodeURIComponent(this.app)}&api_key=${encodeURIComponent(`${this.user}:${this.pass}`)}`;
      const ws = new WebSocket(wsUrl);
      let opened = false;
      ws.onopen = () => { opened = true; this.ready = true; resolve(); };
      ws.onmessage = (m) => {
        let ev; try { ev = JSON.parse(m.data); } catch { return; }
        for (const fn of this.handlers.get(ev.type) ?? []) {
          Promise.resolve(fn(ev)).catch((e) => console.error('[ari] handler error', ev.type, e.message));
        }
      };
      ws.onclose = () => {
        this.ready = false;
        if (!opened) return reject(new Error('ARI websocket closed before opening'));
        console.error('[ari] disconnected, retrying in 3s');
        setTimeout(() => this.connect().catch(() => {}), 3000);
      };
      ws.onerror = () => {};
    });
  }

  ring(id) { return this.req('POST', `/channels/${id}/ring`); }
  answer(id) { return this.req('POST', `/channels/${id}/answer`); }
  hangup(id) { return this.req('DELETE', `/channels/${id}`).catch(() => {}); }
  play(id, media) { return this.req('POST', `/channels/${id}/play`, { media }).catch(() => {}); }
  originate(id, q) { return this.req('POST', `/channels/${id}`, q); }
  createBridge(id) { return this.req('POST', '/bridges', { type: 'mixing', bridgeId: id }); }
  addToBridge(id, channels) { return this.req('POST', `/bridges/${id}/addChannel`, { channel: channels.join(',') }); }
  destroyBridge(id) { return this.req('DELETE', `/bridges/${id}`).catch(() => {}); }
}

/** Wire call control: web leg dials a ticket, we originate the carrier leg, bridge, enforce the limit. */
export function runCallApp({ ari, tickets, trunk, policy, pool = null, env }) {
  const callerId = env.CENTRAL_CALLER_ID || 'FreeCall';
  const legs = new Map();       // ticketId -> state
  const ticketOf = new Map();   // channelId -> ticketId

  async function end(ticketId) {
    const l = legs.get(ticketId);
    if (!l) return;
    legs.delete(ticketId);
    clearTimeout(l.timer); clearTimeout(l.warn); clearTimeout(l.watchdog);
    const secs = l.answeredAt ? Math.ceil((Date.now() - l.answeredAt) / 1000) : 0;
    tickets.finish(ticketId, secs);
    ticketOf.delete(l.inboundId); ticketOf.delete(l.outboundId);
    await Promise.all([ari.hangup(l.inboundId), ari.hangup(l.outboundId)]);
    if (l.bridgeId) await ari.destroyBridge(l.bridgeId);
  }

  async function onWeb(channel, ticketId) {
    const t = tickets.claim(ticketId);
    if (!t) return ari.hangup(channel.id);

    const l = { inboundId: channel.id, outboundId: `out-${ticketId}`, bridgeId: null, answeredAt: 0 };
    l.watchdog = setTimeout(() => end(ticketId), 40_000); // carrier never answered
    legs.set(ticketId, l);
    ticketOf.set(l.inboundId, ticketId);
    ticketOf.set(l.outboundId, ticketId);

    try {
      await ari.ring(channel.id);
      await ari.originate(l.outboundId, {
        endpoint: trunk.endpoint(t.dest, t.sim),   // re-validates: emergency numbers throw here
        app: ari.app,
        appArgs: `out,${ticketId}`,
        callerId,
        timeout: 30,
      });
    } catch (e) {
      console.error('[call] could not start', e.message);
      if (t.sim && /^ARI /.test(e.message)) pool?.markFailure(t.sim.id); // carrier/modem refused, not a bad number
      await end(ticketId);
    }
  }

  async function onOut(channel, ticketId) {
    const l = legs.get(ticketId);
    const t = tickets.get(ticketId);
    if (!l || !t) return ari.hangup(channel.id);

    await ari.answer(l.inboundId);
    l.bridgeId = `br-${ticketId}`;
    await ari.createBridge(l.bridgeId);
    await ari.addToBridge(l.bridgeId, [l.inboundId, l.outboundId]);
    l.answeredAt = Date.now();
    clearTimeout(l.watchdog);
    // The hard limit lives here, on our side: hang up both legs when the free time is gone.
    l.timer = setTimeout(() => end(ticketId), t.remaining * 1000);
    if (t.remaining > 8) l.warn = setTimeout(() => ari.play(l.inboundId, 'sound:beep'), (t.remaining - 5) * 1000);
  }

  // The person being called rings back and presses 9 to block this service from calling them.
  async function onIncoming(channel) {
    const num = toE164(channel.caller?.number, env.DEFAULT_COUNTRY_CODE);
    await ari.answer(channel.id);
    ari.play(channel.id, 'sound:custom/optout-prompt'); // "Press 8 to report abuse, 9 to never be called again"
    const done = setTimeout(() => ari.hangup(channel.id), 30_000);
    legs.set(`in-${channel.id}`, { num, done });
  }

  ari.on('StasisStart', async (ev) => {
    const [kind, ticketId] = ev.args ?? [];
    const ch = ev.channel;
    if (kind === 'web') return onWeb(ch, ticketId);
    if (kind === 'out') return onOut(ch, ticketId);
    if (kind === 'incoming') return onIncoming(ch);
    return ari.hangup(ch.id);
  });

  ari.on('ChannelDtmfReceived', async (ev) => {
    const l = legs.get(`in-${ev.channel.id}`);
    if (l && ev.digit === '9') {
      if (l.num) policy.optOut(l.num);
      await ari.play(ev.channel.id, 'sound:custom/optout-done');
      setTimeout(() => ari.hangup(ev.channel.id), 3000);
    }
    // 8 = report abuse. The caller ID vouches for the number, so the last caller is blocked at once.
    if (l && ev.digit === '8') {
      if (l.num) { policy.reportNumber(l.num, { source: 'ivr', autoBan: true }); policy.optOut(l.num); }
      await ari.play(ev.channel.id, 'sound:custom/report-done');
      setTimeout(() => ari.hangup(ev.channel.id), 3000);
    }
  });

  const gone = (ev) => {
    const id = ev.channel.id;
    const t = ticketOf.get(id);
    if (t) return end(t);
    const l = legs.get(`in-${id}`);
    if (l) { clearTimeout(l.done); legs.delete(`in-${id}`); }
  };
  ari.on('StasisEnd', gone);
  ari.on('ChannelDestroyed', gone);
}
