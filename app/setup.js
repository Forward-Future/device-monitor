const api = window.deviceMonitorApp;
const $ = id => document.getElementById(id);
const err = m => { $('err').textContent = m || ''; };
const busy = (on, label) => {
  for (const b of document.querySelectorAll('button')) b.disabled = on;
  if (label) $('err').textContent = label;
};
async function go(opts, label) {
  busy(true, label); $('err').style.color = 'var(--text-secondary)';
  const r = await api.setup(opts);
  busy(false); $('err').style.color = '';
  if (!r.ok) err(r.error);
}
$('hostBtn').onclick = () => go({ mode: 'host' }, 'Starting hub and checking Tailscale…');
const connect = () => go({ mode: 'client', hubUrl: $('addr').value }, 'Verifying the hub…');
$('connectBtn').onclick = connect;
$('addr').addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });

async function scanTailscale() {
  const refreshBtn = $('tsRefresh');
  const statusEl = $('tsStatus');
  const listEl = $('tsHubs');
  const dotEl = $('tsDot');
  if (!api.discoverTailscale) { $('tsBox').hidden = true; return; }
  refreshBtn.disabled = true;
  statusEl.textContent = 'Checking your Tailscale network…';
  try {
    const res = await api.discoverTailscale();
    listEl.replaceChildren();
    dotEl.classList.toggle('on', !!res?.running);
    if (!res?.installed) {
      listEl.hidden = true;
      statusEl.textContent = 'Tailscale is not installed. Sign in to Tailscale for one-click connect, or paste an invitation below.';
      return;
    }
    if (!res.running) {
      listEl.hidden = true;
      statusEl.textContent = 'Tailscale is installed but not connected. Sign in to Tailscale, then click Refresh.';
      return;
    }
    const hubs = Array.isArray(res.hubs) ? res.hubs : [];
    if (!hubs.length) {
      listEl.hidden = true;
      statusEl.textContent = res.account
        ? `Signed in to Tailscale (${res.account}). No Device Monitor hub found online yet.`
        : 'Tailscale is running, but no Device Monitor hub was found online yet.';
      return;
    }
    statusEl.textContent = hubs.length === 1
      ? `Found 1 Device Monitor hub on your Tailscale account${res.account ? ` (${res.account})` : ''}:`
      : `Found ${hubs.length} Device Monitor hubs on your Tailscale account${res.account ? ` (${res.account})` : ''}:`;
    for (const h of hubs) {
      const row = document.createElement('div');
      row.className = 'hub-row';
      const meta = document.createElement('div');
      meta.className = 'hub-meta';
      const name = document.createElement('div');
      name.className = 'hub-name';
      name.textContent = h.name || h.peerName || h.url;
      const url = document.createElement('div');
      url.className = 'hub-url';
      url.textContent = h.url;
      meta.append(name, url);
      const btn = document.createElement('button');
      btn.className = h.autoJoin ? 'primary sm' : 'sm';
      btn.textContent = h.autoJoin ? 'Connect' : 'Invite needed';
      btn.disabled = !h.autoJoin;
      if (h.autoJoin) {
        btn.addEventListener('click', () => go({ mode: 'client', method: 'tailscale', hubUrl: h.url }, `Connecting to ${h.name || h.url} via Tailscale…`));
      }
      row.append(meta, btn);
      listEl.append(row);
    }
    listEl.hidden = false;
  } catch {
    listEl.hidden = true;
    dotEl.classList.remove('on');
    statusEl.textContent = 'Could not check Tailscale right now. Try Refresh or paste an invitation below.';
  } finally {
    refreshBtn.disabled = false;
  }
}
$('tsRefresh').addEventListener('click', scanTailscale);
scanTailscale();
