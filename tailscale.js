// Remote access through Tailscale (https://tailscale.com): a private network between your own
// devices, so the dashboard works away from home without opening anything to the internet.
// The hub reads Tailscale's status, verifies same-account peers through the local Tailscale
// daemon, and turns on `tailscale serve` (an HTTPS address on your tailnet that forwards to the hub)
// without overwriting another service already using port 443.
const { execFile } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { safeEqual } = require('./security');
const transport = require('./transport');

// [path, extra args]. Besides the normal installs, a Windows PC can run Tailscale in user mode
// (no admin rights) from %LOCALAPPDATA%\dm-tailscale, listening on its own pipe.
function cli() {
  const candidates = process.platform === 'win32'
    ? [[path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), []],
       [path.join(process.env.LOCALAPPDATA || '', 'dm-tailscale', 'bin', 'tailscale.exe'), ['--socket=\\\\.\\pipe\\dm-tailscaled']]]
    : process.platform === 'darwin'
      ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'].map(f => [f, []])
      : ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale'].map(f => [f, []]);
  return candidates.find(([f]) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}

function run(args, timeout = 8000) {
  const c = cli();
  if (!c) return Promise.resolve({ ok: false, out: '', err: 'not installed' });
  const [exe, pre] = c;
  // launchd has no terminal. Without this, the Mac app can exit 0 with a GUI error
  // on stdout instead of returning the requested status or Serve configuration.
  const env = process.platform === 'darwin' ? { ...process.env, TAILSCALE_BE_CLI: '1' } : process.env;
  return new Promise(resolve => execFile(exe, pre.concat(args), { env, timeout, windowsHide: true, maxBuffer: 4 << 20 },
    (e, out, err) => resolve({ ok: !e, out: String(out || ''), err: String(err || (e && e.message) || '') })));
}

function isTailscaleIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (net.isIPv4(s)) {
    const [a, b] = s.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
  }
  return net.isIPv6(s) && /^fd7a:115c:a1e0:/i.test(s);
}

function cleanDns(name) {
  const s = String(name || '').trim().replace(/\.$/, '').toLowerCase();
  return /^[a-z0-9][a-z0-9.-]*\.ts\.net$/i.test(s) ? s : null;
}

function nodeExpired(node) {
  if (!node) return true;
  if (node.Expired) return true;
  if (node.KeyExpiry && node.KeyExpiry !== '0001-01-01T00:00:00Z') {
    const exp = Date.parse(node.KeyExpiry);
    if (Number.isFinite(exp) && exp <= Date.now()) return true;
  }
  return false;
}

function parsePeers(j) {
  const self = j?.Self || {};
  const selfUserId = Number.isInteger(self.UserID) && self.UserID > 0 ? self.UserID : null;
  const selfTagged = Array.isArray(self.Tags) && self.Tags.length > 0;
  const users = j?.User && typeof j.User === 'object' ? j.User : {};
  const account = selfUserId && users[String(selfUserId)]?.LoginName ? String(users[String(selfUserId)].LoginName) : null;
  const peers = [];
  if (j?.BackendState === 'Running' && selfUserId && !selfTagged) {
    for (const p of Object.values(j.Peer || {})) {
      if (!p || typeof p !== 'object') continue;
      if (p.ID && self.ID && p.ID === self.ID) continue;
      if (p.UserID !== selfUserId) continue;
      if (Array.isArray(p.Tags) && p.Tags.length > 0) continue;
      if (p.ShareeNode || p.AltSharerUserID || nodeExpired(p)) continue;
      const dnsName = cleanDns(p.DNSName);
      const ips = Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.map(String).filter(isTailscaleIp) : [];
      const ip = ips.find(a => net.isIPv4(a)) || ips[0] || null;
      const name = String(p.HostName || (dnsName ? dnsName.split('.')[0] : '') || ip || '').trim();
      peers.push({
        id: String(p.ID || ''),
        name,
        dnsName,
        os: String(p.OS || '').toLowerCase() || null,
        ip,
        ips,
        online: p.Online === true,
        lastSeen: p.LastSeen && p.LastSeen !== '0001-01-01T00:00:00Z' ? p.LastSeen : null,
      });
    }
    peers.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }
  return { selfUserId, selfTagged, account, peers };
}

function inspectServe(serveJson, port, dnsName) {
  let httpsUrl = null, httpsPort = null;
  const usedHttpsPorts = new Set();
  const proxyRe = new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost):${port}/?$`);
  for (const [hostPort, site] of Object.entries(serveJson?.Web || {})) {
    const match = /^(.*):(\d+)$/.exec(hostPort);
    const host = (match ? match[1] : hostPort).toLowerCase();
    const pNum = match ? Number(match[2]) : 443;
    const proxies = Object.values(site?.Handlers || {}).map(h => h?.Proxy || '');
    if (proxies.some(p => proxyRe.test(p))) {
      httpsUrl = 'https://' + hostPort.replace(/:443$/, '');
      httpsPort = pNum;
    } else if (!dnsName || host === dnsName.toLowerCase()) {
      usedHttpsPorts.add(pNum);
    }
  }
  return { httpsUrl, httpsPort, port443Occupied: usedHttpsPorts.has(443), usedHttpsPorts: [...usedHttpsPorts] };
}

// Export only the public certificate of the locally configured Serve site.
// Concurrent proofs share the command. Fail temporarily during the cooldown
// rather than attesting a cached key after another rotation.
let certLookup, lastCertLookup = 0;
function publicCertificate(host) {
  if (!/^[a-z0-9][a-z0-9.-]*\.ts\.net$/i.test(host)) return Promise.resolve(null);
  if (certLookup?.host === host) return certLookup.pending;
  if (certLookup || Date.now() - lastCertLookup < 1000) return Promise.resolve(null);
  lastCertLookup = Date.now();
  const pending = run(['cert', '--cert-file=-', host], 5000)
    .then(r => r.ok && r.out.length <= 65536 ? r.out : null)
    .finally(() => { certLookup = null; });
  certLookup = { host, pending };
  return pending;
}

const statusCache = new Map();
function status(port, { fresh = false } = {}) {
  const now = Date.now(), prior = statusCache.get(port);
  if (prior?.pending) return prior.pending;
  // Even explicit refreshes share a cooldown and at most one subprocess chain.
  if (prior && now - prior.at < (fresh || prior.value?.state === 'Unavailable' ? 5000 : 30000)) return Promise.resolve(prior.value);
  const entry = prior || {};
  entry.pending = readStatus(port).then(value => {
    entry.value = value; entry.at = Date.now(); return value;
  }).finally(() => { entry.pending = null; });
  statusCache.set(port, entry);
  return entry.pending;
}

// A failed CLI invocation does not establish that Serve is off. Retry before
// reporting an unknown route, and never configure ports from a failed read.
async function readStatus(port) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 500));
    const result = await probeStatus(port);
    if (result) return result;
  }
  return { installed: true, running: false, state: 'Unavailable' };
}

async function probeStatus(port) {
  if (!cli()) return { installed: false };
  const r = await run(['status', '--json']);
  let j = null;
  try { j = JSON.parse(r.out); } catch {}
  if (!r.ok || !j?.BackendState) return null;
  const self = j.Self || {};
  const running = j.BackendState === 'Running';
  const ip = (self.TailscaleIPs || []).find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || null;
  const dnsName = String(self.DNSName || '').replace(/\.$/, '') || null;
  const { selfUserId, selfTagged, account, peers } = parsePeers(j);
  const magicDnsEnabled = j.CurrentTailnet?.MagicDNSEnabled !== false;
  let serveInfo = { httpsUrl: null, httpsPort: null, port443Occupied: false, usedHttpsPorts: [] };
  if (running) {
    if (!dnsName) {
      if (magicDnsEnabled) return null;
      return {
        installed: true, running: true, state: j.BackendState || null, magicDnsEnabled: false,
        ip, dnsName: null, ...serveInfo, urls: ip ? [`http://${ip}:${port}`] : [],
        tailnet: j.CurrentTailnet?.Name || null,
        account, selfId: self.ID || null, selfUserId, selfTagged,
        peers,
      };
    }
    const s = await run(['serve', 'status', '--json']);
    if (!s.ok) return null;
    try { serveInfo = inspectServe(JSON.parse(s.out), port, dnsName); } catch { return null; }
  }
  const urls = running ? [serveInfo.httpsUrl, ip && `http://${ip}:${port}`, dnsName && `http://${dnsName}:${port}`].filter(Boolean) : [];
  return {
    installed: true, running, state: j.BackendState || null, magicDnsEnabled,
    ip, dnsName, ...serveInfo, urls,
    tailnet: j.CurrentTailnet?.Name || null,
    account, selfId: self.ID || null, selfUserId, selfTagged,
    peers,
  };
}

// HTTPS on the tailnet: https://<machine>.<tailnet>.ts.net (or :port if 443 is already used
// by another service) -> http://127.0.0.1:<port>.
// The first time, Tailscale may need HTTPS turned on for the tailnet; it prints a link for that.
const mutations = new Map();
function setHttps(port, on) {
  const previous = mutations.get(port);
  if (previous && (previous.pending || Date.now() - previous.finished < 5000)) {
    if (previous.on === on) return previous.pending || Promise.resolve(previous.result);
    return Promise.resolve({ ok: false, error: 'A Tailscale configuration change is already in progress or cooling down.' });
  }
  const entry = { on };
  entry.pending = configureHttps(port, on).then(result => { entry.result = result; return result; })
    .finally(() => { entry.pending = null; entry.finished = Date.now(); });
  mutations.set(port, entry);
  return entry.pending;
}

function candidateServePorts(port) {
  return [...new Set([443, port, 8443, 7779, 7780, 10000].filter(p => Number.isInteger(p) && p >= 1 && p <= 65535))];
}

function chooseServePort(port, prior) {
  if (prior?.httpsPort) return prior.httpsPort;
  if (!prior?.port443Occupied) return 443;
  const used = new Set(prior.usedHttpsPorts || []);
  for (const candidate of candidateServePorts(port)) {
    if (candidate !== 443 && !used.has(candidate)) return candidate;
  }
  return port;
}

async function configureHttps(port, on) {
  let prior = statusCache.get(port)?.value || null;
  if (!prior || prior.state === 'Unavailable') prior = await status(port, { fresh: true });
  if (!prior || !prior.installed || !prior.running || prior.state === 'Unavailable') {
    const error = !prior?.installed ? 'Tailscale is not installed.'
      : prior.state === 'Unavailable' ? 'Tailscale status is temporarily unavailable. Try again in a moment.'
      : 'Tailscale is not running.';
    return { ok: false, error, status: prior || { installed: true, running: false, state: 'Unavailable' } };
  }
  let r;
  if (on) {
    if (!prior.dnsName) {
      return { ok: false, error: 'Turn on MagicDNS in your Tailscale admin console to enable HTTPS.', status: prior };
    }
    const targetPort = chooseServePort(port, prior);
    const args = targetPort === 443
      ? ['serve', '--bg', `http://127.0.0.1:${port}`]
      : ['serve', '--bg', `--https=${targetPort}`, `http://127.0.0.1:${port}`];
    r = await run(args, 20e3);
  } else if (prior.httpsPort) {
    r = await run(['serve', `--https=${prior.httpsPort}`, 'off'], 15e3);
  } else {
    // Device Monitor isn't serving on any port; never disable another service's listener.
    return { ok: true, status: prior };
  }
  await statusCache.get(port)?.pending;
  statusCache.delete(port);
  const text = (r.out + '\n' + r.err).trim();
  const link = text.match(/https:\/\/login\.tailscale\.com\/\S+/);
  const st = await status(port, { fresh: true });
  if (on && !st.httpsUrl) return { ok: false, enableUrl: link ? link[0] : null, error: link ? 'HTTPS needs to be turned on for your tailnet first.' : text.split('\n').pop() || 'Tailscale refused.', status: st };
  return { ok: true, status: st };
}

// Verify that an incoming tailscale-serve request belongs to an untagged, non-shared,
// non-expired peer on the exact same Tailscale user account as this hub.
const whoisCache = new Map();
function lookupWhois(ip) {
  const now = Date.now(), prior = whoisCache.get(ip);
  if (prior?.pending) return prior.pending;
  if (prior && now - prior.at < 5000) return Promise.resolve(prior.value);
  if (whoisCache.size >= 64) {
    for (const [k, v] of whoisCache) if (!v.pending && now - v.at >= 5000) whoisCache.delete(k);
  }
  const entry = prior || {};
  entry.pending = run(['whois', '--json', ip], 5000).then(r => {
    if (!r.ok) return null;
    try { return JSON.parse(r.out); } catch { return null; }
  }).then(value => {
    entry.value = value; entry.at = Date.now(); return value;
  }).finally(() => { entry.pending = null; });
  whoisCache.set(ip, entry);
  return entry.pending;
}

async function verifyPeer(ip, headerLogin, port = 7777) {
  const cleanIp = String(ip || '').trim();
  const login = String(headerLogin || '').trim();
  if (!isTailscaleIp(cleanIp) || !login) return null;
  const st = await status(port);
  if (!st?.running || st.selfTagged || !st.selfUserId || !st.account) return null;
  if (!safeEqual(login.toLowerCase(), st.account.toLowerCase())) return null;
  const w = await lookupWhois(cleanIp);
  const node = w?.Node, user = w?.UserProfile;
  if (!node || !user) return null;
  if (node.User !== st.selfUserId || user.ID !== st.selfUserId) return null;
  if (!user.LoginName || !safeEqual(String(user.LoginName).toLowerCase(), st.account.toLowerCase())) return null;
  if (Array.isArray(node.Tags) && node.Tags.length > 0) return null;
  if (nodeExpired(node)) return null;
  const stableId = String(node.StableID || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,55}$/.test(stableId)) return null;
  // Require the peer to match an untagged, non-shared same-account node in status (or self for local testing).
  const peerMatch = (st.peers || []).find(p => p.id === stableId && p.ips.includes(cleanIp));
  if (!peerMatch && !(st.selfId && stableId === st.selfId)) return null;
  return {
    nodeId: stableId,
    name: peerMatch?.name || String(node.ComputedName || '').trim() || cleanIp,
    dnsName: cleanDns(node.Name) || peerMatch?.dnsName || null,
    ip: cleanIp,
    login: st.account,
  };
}

// HTTPS addresses where a hub might be on this computer's online same-account Tailscale peers.
async function peerUrls(port = 7777) {
  const st = await status(port);
  if (!st?.running) return [];
  const out = [];
  for (const p of (st.peers || []).slice(0, 32)) {
    if (!p.online || !p.dnsName) continue;
    out.push(`https://${p.dnsName}`, `https://${p.dnsName}:${port}`);
  }
  return out;
}

// Discover running Device Monitor hubs on online same-account Tailscale peers.
// Only probes verified HTTPS *.ts.net origins; never sends credentials or tries cleartext HTTP.
async function discoverHubs(port = 7777, { probe } = {}) {
  const st = await status(port, { fresh: true });
  if (!st?.installed) return { installed: false, running: false, hubs: [] };
  if (!st.running) return { installed: true, running: false, state: st.state || null, hubs: [] };
  if (st.selfTagged || !st.account) return { installed: true, running: true, account: st.account || null, tailnet: st.tailnet || null, hubs: [] };
  const probeFn = probe || (base => transport.hubJson(base, '/api/info', { timeout: 3000 }));
  const onlinePeers = (st.peers || []).filter(p => p.online && p.dnsName).slice(0, 32);
  const allPorts = candidateServePorts(port);
  const primaryPorts = [...new Set([443, port].filter(p => Number.isInteger(p) && p >= 1 && p <= 65535))];
  const fallbackPorts = allPorts.filter(p => !primaryPorts.includes(p));
  const urlFor = (dnsName, pNum) => pNum === 443 ? `https://${dnsName}` : `https://${dnsName}:${pNum}`;
  const probePeer = async (p, ports) => {
    const results = await Promise.all(ports.map(async pNum => {
      const url = urlFor(p.dnsName, pNum);
      try {
        const res = await probeFn(url);
        if (res?.pin && res?.json?.app === 'device-monitor') {
          return {
            name: typeof res.json.hostname === 'string' && res.json.hostname.trim() ? res.json.hostname.trim() : p.name,
            peerName: p.name,
            url,
            os: p.os,
            autoJoin: res.json.tailscaleAutoJoin === true,
          };
        }
      } catch {}
      return null;
    }));
    return results.find(Boolean) || null;
  };
  const found = await Promise.all(onlinePeers.map(async p =>
    (await probePeer(p, primaryPorts)) || (fallbackPorts.length ? await probePeer(p, fallbackPorts) : null)
  ));
  return {
    installed: true,
    running: true,
    account: st.account,
    tailnet: st.tailnet || null,
    dnsName: st.dnsName || null,
    hubs: found.filter(Boolean),
  };
}

module.exports = {
  status, setHttps, peerUrls, discoverHubs, verifyPeer, publicCertificate,
  isTailscaleIp, inspectServe, chooseServePort,
  installed: () => !!cli(),
};
