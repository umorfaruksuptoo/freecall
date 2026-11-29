'use strict';
const msg = document.getElementById('rmsg');
document.getElementById('rform').addEventListener('submit', async (e) => {
  e.preventDefault();
  msg.className = ''; msg.textContent = 'Sending…';
  try {
    const r = await fetch('/api/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ number: document.getElementById('rnum').value, note: document.getElementById('rnote').value }),
    });
    const d = await r.json();
    msg.textContent = d.message || 'Done.';
    msg.className = r.ok ? '' : 'err';
    if (r.ok) e.target.reset();
  } catch { msg.textContent = 'Could not send. Check your connection and try again.'; msg.className = 'err'; }
});
