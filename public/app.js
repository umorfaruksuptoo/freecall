'use strict';
const $ = (id) => document.getElementById(id);
const NAMES = { 880: 'Bangladesh', 91: 'India', 92: 'Pakistan', 94: 'Sri Lanka', 977: 'Nepal', 960: 'Maldives', 975: 'Bhutan', 93: 'Afghanistan' };
const CIRC = 2 * Math.PI * 42;
const CIRC_CALL = 2 * Math.PI * 44;

let identity = null, total = 300, left = 0, blocked = false, busy = false;
let ua = null, session = null, timer = null;

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function say(text, bad) { $('msg').textContent = text || ''; $('msg').className = bad ? 'err' : ''; }

function paint() {
  const frac = total ? Math.max(0, left / total) : 0;
  $('bar').style.strokeDasharray = String(CIRC);
  $('bar').style.strokeDashoffset = String(CIRC * (1 - frac));
  $('bar').classList.toggle('low', left <= 30);
  $('callbar').style.strokeDasharray = String(CIRC_CALL);
  $('callbar').style.strokeDashoffset = String(CIRC_CALL * (1 - frac));
  $('callbar').classList.toggle('low', left <= 30);
  $('ringtime').textContent = mmss(left);
  $('clock').textContent = mmss(left);
  $('clock').classList.toggle('low', left <= 30);
  $('left').textContent = left > 0 ? `${mmss(left)} of ${mmss(total)} left` : 'No free time left. Come back tomorrow (UTC).';
}

function showBlocked(title, body) {
  blocked = true;
  $('blocked-title').textContent = title;
  $('blocked-body').textContent = body;
  $('blocked').classList.remove('hidden');
  update();
}

function update() {
  const ready = !blocked && !busy && left > 0 && $('pledge').checked
    && document.querySelector('input[name=reason]:checked') && $('num').value.replace(/\D/g, '').length >= 5;
  $('call').disabled = !ready;
}

// Shows what will be dialled, so a mistyped number is caught before the call.
function preview() {
  const digits = $('num').value.replace(/\D/g, '');
  if (digits.length < 3) { $('preview').textContent = ''; return; }
  const m = /^(\+\d{1,3})(\d+)$/.exec(target().replace(/\s/g, ''));
  $('preview').textContent = m ? `Will call ${m[1]} ${m[2]}` : '';
}

function target() {
  const raw = $('num').value.trim();
  if (raw.startsWith('+') || raw.startsWith('00')) return raw;
  return `+${$('cc').value}${raw.replace(/\D/g, '').replace(/^0+/, '')}`;
}

async function init() {
  try {
    const r = await post('/api/session', { identity: store.get('identity') });
    const d = await r.json();
    if (!r.ok) {
      $('vn').textContent = '—'; $('left').textContent = 'Unavailable';
      return showBlocked('This connection is blocked', 'It was used to abuse or disturb people. If you think this is a mistake, try again tomorrow.');
    }
    identity = d.identity; store.set('identity', identity);
    $('vn').textContent = d.virtualNumber;
    $('copy').classList.remove('hidden');
    if (d.verified) { $('badge').textContent = d.dedicatedLine ? 'verified · own line' : 'verified'; $('badge').classList.remove('hidden'); }
    total = d.dailySeconds; left = d.remainingSeconds; paint();

    const sel = $('cc');
    for (const cc of d.countries) sel.add(new Option(`${NAMES[cc] || cc} (+${cc})`, cc));
    sel.value = store.get('cc') && d.countries.includes(store.get('cc')) ? store.get('cc') : (d.countries.includes('880') ? '880' : d.countries[0]);

    if (d.vpnBlocked) showBlocked('Please turn off your VPN or proxy', 'VPNs, proxies and Tor cannot be used here. This protects people from being harassed. Turn it off and reload the page.');
    else if (left <= 0) showBlocked('You have used today’s free time', 'It resets at midnight UTC. In an emergency, dial your national emergency number.');
  } catch {
    $('left').textContent = 'Offline';
    showBlocked('Cannot reach the service', 'Check your internet connection and reload the page.');
  }
  update();
}

function showCall(on) {
  $('dialer').classList.toggle('hidden', on);
  $('incall').classList.toggle('hidden', !on);
}

function finish(message, bad) {
  clearInterval(timer); timer = null;
  try { ua && ua.stop(); } catch { /* already closed */ }
  ua = session = null; busy = false;
  $('mute').setAttribute('aria-pressed', 'false'); $('mute').textContent = 'Mute';
  showCall(false);
  say(message, bad);
  post('/api/status', { identity }).then((r) => r.json()).then((s) => {
    left = s.remainingSeconds; paint();
    if (s.banned) showBlocked('This connection is blocked', 'It was used to abuse or disturb people.');
    else if (left <= 0) showBlocked('You have used today’s free time', 'It resets at midnight UTC.');
    update();
  }).catch(() => update());
}

function startCall(e) {
  e.preventDefault();
  if ($('call').disabled) return;
  store.set('cc', $('cc').value);
  begin(false);
}

async function begin(acknowledged) {
  busy = true; update(); say('Checking…');
  const to = target();

  let info;
  try {
    const r = await post('/api/call', {
      identity, to, pledge: $('pledge').checked, acknowledged,
      reason: document.querySelector('input[name=reason]:checked').value,
      note: $('note').value.trim(),
    });
    info = await r.json();
    if (r.status === 409 && info.error === 'review') {
      // The monitor thinks this may not be an emergency. Ask once more; it never blocks by itself.
      say('');
      $('review-msg').textContent = ' ' + info.message;
      $('review').classList.remove('hidden');
      $('review-no').focus();
      return;
    }
    if (!r.ok) { busy = false; update(); return say(info.message || 'This call is not allowed.', true); }
  } catch { busy = false; update(); return say('Cannot reach the service. Check your connection.', true); }

  try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop()); }
  catch { busy = false; update(); return say('FreeCall needs your microphone. Allow it in the browser and try again.', true); }

  say('');
  showCall(true);
  $('calling').textContent = `Calling ${to}`;
  $('state').textContent = 'Connecting…';
  left = info.remainingSeconds; paint();

  ua = new JsSIP.UA({
    sockets: [new JsSIP.WebSocketInterface(info.sip.ws)],
    uri: `sip:guest${Date.now()}@${info.sip.domain}`,
    register: false,
  });
  ua.on('connected', () => {
    session = ua.call(`sip:${info.ticket}@${info.sip.domain}`, {
      mediaConstraints: { audio: true, video: false },
      pcConfig: { iceServers: info.iceServers },
      rtcOfferConstraints: { offerToReceiveAudio: true },
    });
    session.on('peerconnection', ({ peerconnection }) => { peerconnection.ontrack = (ev) => { $('remote').srcObject = ev.streams[0]; }; });
    session.on('progress', () => { $('state').textContent = 'Ringing…'; });
    session.on('confirmed', () => {
      $('state').textContent = 'Connected';
      timer = setInterval(() => { left = Math.max(0, left - 1); paint(); }, 1000);
    });
    session.on('ended', () => finish('Call ended.'));
    session.on('failed', () => finish('The call could not connect. The person may not have answered.', true));
  });
  ua.on('disconnected', () => { if (!session) finish('Could not reach the phone system. Try again shortly.', true); });
  ua.start();
}

$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('vn').textContent); $('copy').textContent = 'Copied'; } catch { $('copy').textContent = 'Press and hold to copy'; }
  setTimeout(() => { $('copy').textContent = 'Copy'; }, 1800);
});
$('mute').addEventListener('click', () => {
  if (!session) return;
  const on = $('mute').getAttribute('aria-pressed') !== 'true';
  try { if (on) session.mute({ audio: true }); else session.unmute({ audio: true }); } catch { return; }
  $('mute').setAttribute('aria-pressed', String(on));
  $('mute').textContent = on ? 'Unmute' : 'Mute';
});
$('form').addEventListener('submit', startCall);
$('review-yes').addEventListener('click', () => { $('review').classList.add('hidden'); begin(true); });
$('review-no').addEventListener('click', () => { $('review').classList.add('hidden'); busy = false; update(); say('Call cancelled.'); });
$('hang').addEventListener('click', () => { try { session && session.terminate(); } catch { /* ended */ } finish('Call ended.'); });
for (const id of ['pledge', 'num']) $(id).addEventListener('input', update);
for (const id of ['num', 'cc']) $(id).addEventListener('input', preview);
// The emergency-numbers panel starts closed on phones (saves space) and open on wide screens.
if (window.matchMedia('(min-width: 960px)').matches) $('tels').open = true;
document.querySelectorAll('input[name=reason]').forEach((r) => r.addEventListener('change', update));
init();
