// Input validation and HTTP hardening for the hub.
const net = require('net');
const os = require('os');
const crypto = require('crypto');

// ---- device reports ----------------------------------------------------------
// Device ids come from agents (machine GUID / machine-id / IOPlatformUUID).
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const isValidId = id => typeof id === 'string' && ID_RE.test(id);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 120) => {
  if (v == null) return null;
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, max) : null;
};
const num = (v, min = 0, max = 1e18) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null;
};
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const PLATFORMS = new Set(['windows', 'linux', 'macos']);
const ACTIONS = new Set(['sleep', 'restart', 'shutdown']);
const MAC_RE = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;

function liveApps(rows, limit) {
  return list(rows, limit).filter(isObj).map(a => ({
    ...(['Claude Code','Codex','T3'].includes(a.name) && typeof a.task === 'string' ? { task: str(a.task, 64) } : {}),
    name: str(a.name, 64), cpu: num(a.cpu, 0, 100), gpu: num(a.gpu, 0, 100), mem: num(a.mem),
  })).filter(a => a.name);
}

// Rebuilds a report from known fields only, with every value coerced to the expected type.
// Anything an agent sends that isn't listed here is dropped, so the dashboard only ever sees
// strings where it expects strings and finite numbers where it expects numbers.
function normalizeReport(b) {
  const cpu = isObj(b.cpu) ? b.cpu : {};
  const mem = isObj(b.memory) ? b.memory : {};
  return {
    id: b.id,
    hostname: str(b.hostname, 64),
    platform: PLATFORMS.has(b.platform) ? b.platform : 'unknown',
    os: str(b.os, 120),
    uptime: num(b.uptime, 0, 1e10),
    formFactor: b.formFactor === 'laptop' || b.formFactor === 'desktop' ? b.formFactor : null,
    power: isObj(b.power) ? { cpu: num(b.power.cpu, 0, 5000) } : null,
    features: list(b.features, 8).filter(f => f === 'procs' || f === 'actions'),
    actions: list(b.actions, 8).filter(a => ACTIONS.has(a)),
    macs: list(b.macs, 8).filter(m => typeof m === 'string' && MAC_RE.test(m) && !/^(00[:-]){5}00$/.test(m)).map(m => m.toLowerCase().replace(/-/g, ':')),
    actionResult: isObj(b.actionResult) && typeof b.actionResult.id === 'string' && /^[a-f0-9]{12}$/.test(b.actionResult.id)
      ? { id: b.actionResult.id, ok: b.actionResult.ok === true, message: str(b.actionResult.message, 200) } : null,
    appVersion: typeof b.appVersion === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(b.appVersion) ? b.appVersion : null,
    cpu: {
      name: str(cpu.name, 120),
      usage: num(cpu.usage, 0, 100),
      cores: list(cpu.cores, 1024).map(v => num(v, 0, 100)),
      threads: num(cpu.threads, 0, 1e5),
      clockMHz: num(cpu.clockMHz, 0, 1e5),
      temp: num(cpu.temp, -60, 250),
      tempSource: cpu.tempSource === 'acpi' ? 'acpi' : null,
    },
    memory: { total: num(mem.total), used: num(mem.used) },
    apps: liveApps(b.apps, 3),
    otherTasks: liveApps(b.otherTasks, 8).filter(a => a.task),
    gpus: list(b.gpus, 32).filter(isObj).map(g => ({
      name: str(g.name, 120), vendor: str(g.vendor, 20),
      usage: num(g.usage, 0, 100), temp: num(g.temp, -60, 250),
      memUsed: num(g.memUsed), memTotal: num(g.memTotal),
      power: num(g.power, 0, 1e5), powerLimit: num(g.powerLimit, 0, 1e5),
      fan: num(g.fan, 0, 100), clockMHz: num(g.clockMHz, 0, 1e5),
    })),
    disks: list(b.disks, 64).filter(isObj).map(d => ({ name: str(d.name, 80), label: str(d.label, 80), total: num(d.total), used: num(d.used) })),
    net: isObj(b.net) ? { rx: num(b.net.rx), tx: num(b.net.tx) } : null,
    diskIO: isObj(b.diskIO) ? { read: num(b.diskIO.read), write: num(b.diskIO.write) } : null,
    temps: list(b.temps, 256).filter(isObj).map(t => ({ name: str(t.name, 80), parent: str(t.parent, 120), value: num(t.value, -60, 250) })),
    fans: list(b.fans, 64).filter(isObj).map(f => ({ name: str(f.name, 80), rpm: num(f.rpm, 0, 1e5) })),
    // AI models loaded per app (null = the agent doesn't check; [] = nothing loaded).
    ai: Array.isArray(b.ai) ? list(b.ai, 8).filter(isObj).map(g => ({
      app: str(g.app, 40), mem: num(g.mem),
      models: list(g.models, 16).filter(isObj).map(m => ({ name: str(m.name, 200), size: num(m.size), kind: str(m.kind, 30) })).filter(m => m.name),
    })).filter(g => g.app) : null,
  };
}

// Running processes, sent only while someone has the Processes panel open.
function normalizeProcesses(v) {
  if (!Array.isArray(v)) return null;
  return v.slice(0, 120).filter(isObj).map(p => ({
    pid: num(p.pid, 0, 1e9), name: str(p.name, 80), cmd: str(p.cmd, 160), user: str(p.user, 40),
    cpu: num(p.cpu, 0, 100), mem: num(p.mem), gpu: num(p.gpu, 0, 100), gpuMem: num(p.gpuMem),
  })).filter(p => p.pid != null && p.name);
}

// ---- DNS-rebinding protection -------------------------------------------------
// A web page on some other site can't read the hub's API cross-origin, but with DNS rebinding
// it can make its own hostname resolve to the hub. Only answer requests addressed to this
// machine by IP, localhost, or this machine's own name.
// Names must also look like DNS names: the Host value is written into the install scripts the
// hub serves (inside quoted strings), so no quotes or shell characters may get through.
const HOSTNAME_RE = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;
function hostAllowed(hostHeader, extra = []) {
  if (!hostHeader) return false;
  let host = String(hostHeader).trim().toLowerCase();
  const match = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::(\d{1,5}))?$/.exec(host);
  if (!match || (match[3] && (+match[3] > 65535 || +match[3] < 1))) return false;
  if (match[1]) return net.isIPv6(match[1]);
  host = match[2];
  if (net.isIP(host)) return true;
  if (host.length > 253 || !HOSTNAME_RE.test(host)) return false;
  const me = os.hostname().toLowerCase();
  const allowed = new Set(['localhost', me, `${me}.local`, `${me}.lan`, `${me}.home`, `${me}.home.arpa`, ...extra.map(h => String(h).toLowerCase())]);
  if (allowed.has(host)) return true;
  return host.startsWith(me + '.') && host.endsWith('.ts.net');   // Tailscale MagicDNS
}

// ---- LAN-only peers (discovery) ---------------------------------------------
function isPrivateAddress(ip) {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

// Who may connect at all: this PC, the home network and Tailscale. Anything else (a router port
// forward, UPnP, a public IPv6 address) is refused even if a firewall lets it through.
function isLocalAddress(ip) {
  let a = String(ip || '').toLowerCase();
  if (a.startsWith('::ffff:')) a = a.slice(7);
  if (net.isIPv4(a)) return isPrivateAddress(a);
  if (!net.isIPv6(a)) return false;
  return a === '::1' || /^fe[89ab]/.test(a) || /^f[cd]/.test(a);   // loopback, link-local, unique-local
}

// Constant-time comparison for secrets.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// Browsers send Origin on cross-site POST/PUT/PATCH/DELETE; refuse those (CSRF from other sites,
// including pages that target 127.0.0.1). Agents and the app send no Origin.
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { return new URL(o).host === String(req.headers.host || '').toLowerCase(); } catch { return false; }
}

// ---- response headers -----------------------------------------------------------
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// HTML pages get a per-response script nonce: only the page's own <script> blocks run, so an
// injected <script> or inline event handler would be blocked even if escaping were ever missed.
function htmlWithNonce(html) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const body = String(html).replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);
  const csp = [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "manifest-src 'self'",
    "worker-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
  return { body, headers: { 'Content-Security-Policy': csp, 'X-Frame-Options': 'DENY' } };
}

module.exports = { isValidId, normalizeReport, normalizeProcesses, cleanText: str, ACTIONS, hostAllowed, isPrivateAddress, isLocalAddress, safeEqual, cookie, sameOrigin, htmlWithNonce, BASE_HEADERS };
