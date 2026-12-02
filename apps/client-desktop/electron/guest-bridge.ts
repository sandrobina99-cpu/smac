import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface HostBindingPayload {
  hostName: string;
  publicKey: string;
  pairToken?: string;
  endpoints?: string[];
  zerotierNetworkId?: string;
  updatedAt?: number;
}

export interface AdminNodePayload {
  id: string;
  nodeName: string;
  hostname?: string;
  os?: string;
  sshUser?: string;
  sshPort?: number;
  primaryIp?: string;
  fallbackIp?: string;
  zerotierIp?: string;
  zerotierNetworkId?: string;
  publicKey: string;
  endpoints?: string[];
}

export interface GuestLocalStatus {
  deviceId: string;
  deviceName: string;
  hostname: string;
  os: string;
  sshUser: string;
  sshPort: number;
  primaryIp: string;
  fallbackIp: string;
  zerotierIp: string;
  zerotierNodeId: string;
  zerotierNetworkId: string;
  sshAuthorized: boolean;
  authorizedAdminNodeId: string;
  clientPublicKey: string;
  workspaceDir: string;
}

export interface ZeroTierCliNetwork {
  nwid: string;
  status: string;
  ipv4s: string[];
  routes?: string[];
  dev?: string;
}

export interface ZeroTierCliSnapshot {
  nodeId: string;
  networks: ZeroTierCliNetwork[];
}

export interface NetworkDetectOptions {
  targetNetworkId?: string;
  targetPeerZtIp?: string;
  ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  cliSnapshot?: ZeroTierCliSnapshot | null;
}

export interface DetectedNetworkIps {
  primaryIp: string;
  fallbackIp: string;
  zerotierIp: string;
  zerotierNodeId: string;
  zerotierNetworkId: string;
}

const GUEST_DATA_DIR = path.join(os.homedir(), '.smac-guest');
const CLIENT_SSH_KEY_FILE = path.join(GUEST_DATA_DIR, 'smac_client_ed25519');
const CLIENT_SSH_PUB_FILE = `${CLIENT_SSH_KEY_FILE}.pub`;
const FIXED_WORKSPACE_DIR = path.join(os.homedir(), 'smac-workspace');
const DEVICE_ID_FILE = path.join(GUEST_DATA_DIR, 'device-id');
const HOST_PROFILE_FILE = path.join(GUEST_DATA_DIR, 'host-profile.json');
const WIN_ADMIN_AUTH_KEYS = 'C:\\ProgramData\\ssh\\administrators_authorized_keys';
const HOST_TAG_PREFIX = '# smac-host:';
const LEGACY_HOST_TAG = 'smac-host-managed';

function detectPlatformLabel(): string {
  if (process.platform === 'win32') return 'Windows';
  if (process.platform === 'darwin') return 'macOS';
  return 'Linux';
}

function getOrCreateDeviceId(): string {
  try {
    if (fs.existsSync(DEVICE_ID_FILE)) {
      const existing = fs.readFileSync(DEVICE_ID_FILE, 'utf8').trim();
      if (existing.length >= 6) return existing;
    }
  } catch {
    // regenerate below
  }
  const hostSlug =
    os
      .hostname()
      .replace(/\.local$/i, '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 18) || 'guest';
  const id = `${hostSlug}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.mkdirSync(GUEST_DATA_DIR, { recursive: true });
    fs.writeFileSync(DEVICE_ID_FILE, `${id}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // ignore write failure
  }
  return id;
}

function normalizeNwid(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(s) ? s : '';
}

function isIpv4(raw?: string): boolean {
  const ip = String(raw || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  return ip.split('.').every((p) => {
    const n = Number(p);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

function ipMatchesCidr(ip: string, cidr: string): boolean {
  const [net, prefixStr] = String(cidr || '').trim().split('/');
  if (!isIpv4(ip) || !isIpv4(net)) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > 32) return false;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(net) & mask);
}

function prefixOf(ip: string, octets: 2 | 3): string {
  if (!isIpv4(ip)) return '';
  return ip.split('.').slice(0, octets).join('.');
}

function isFakeProxyIp(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function isTailscaleIp(ip: string): boolean {
  return /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(ip);
}

function isVirtualOrProxyInterface(ifName: string, ip: string): boolean {
  if (isFakeProxyIp(ip)) return true;
  const lower = String(ifName || '').toLowerCase();
  return /vethernet|\bwsl\b|hyper-v|vmware|vmnet|virtualbox|\bvbox|docker|podman|virbr|\bbr-|\bveth|mihomo|clash|sing-box|\bmeta\b|wintun|hamachi|radmin|loopback|teredo|isatap/.test(
    lower,
  );
}

function extractNwidFromIfaceName(ifName: string): string {
  const m = /\[([0-9a-f]{16})\]/i.exec(String(ifName || ''));
  return m ? m[1].toLowerCase() : '';
}

function isZeroTierIfaceName(ifName: string): boolean {
  const lower = String(ifName || '').toLowerCase();
  return lower.includes('zerotier') || /^zt[0-9a-z_-]*/.test(lower) || /^feth\d+/.test(lower);
}

function findZeroTierCli(): { kind: 'exe' | 'bat' | 'posix'; path: string } | null {
  if (process.platform === 'win32') {
    const exeCandidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'ZeroTier', 'One', 'zerotier-one_x64.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ZeroTier', 'One', 'zerotier-one_x64.exe'),
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'ZeroTier', 'One', 'zerotier-one_x64.exe'),
    ];
    for (const p of exeCandidates) {
      if (fs.existsSync(p)) return { kind: 'exe', path: p };
    }
    const batCandidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'ZeroTier', 'One', 'zerotier-cli.bat'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ZeroTier', 'One', 'zerotier-cli.bat'),
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'ZeroTier', 'One', 'zerotier-cli.bat'),
    ];
    for (const p of batCandidates) {
      if (fs.existsSync(p)) return { kind: 'bat', path: p };
    }
    return null;
  }

  const posixCandidates = [
    '/usr/local/bin/zerotier-cli',
    '/opt/homebrew/bin/zerotier-cli',
    '/usr/sbin/zerotier-cli',
    '/usr/bin/zerotier-cli',
    '/Applications/ZeroTier.app/Contents/MacOS/zerotier-cli',
  ];
  for (const p of posixCandidates) {
    if (fs.existsSync(p)) return { kind: 'posix', path: p };
  }
  return null;
}

function runZeroTierCli(cli: { kind: 'exe' | 'bat' | 'posix'; path: string }, args: string[]): string {
  try {
    const res =
      cli.kind === 'exe'
        ? spawnSync(cli.path, ['-q', ...args], { encoding: 'utf8', timeout: 3000, windowsHide: true })
        : cli.kind === 'bat'
          ? spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cli.path}" ${args.join(' ')}`], {
              encoding: 'utf8',
              timeout: 3000,
              windowsHide: true,
            })
          : spawnSync(cli.path, args, { encoding: 'utf8', timeout: 3000 });
    return res.status === 0 ? String(res.stdout || '') : '';
  } catch {
    return '';
  }
}

function queryZeroTierCliSnapshot(): ZeroTierCliSnapshot | null {
  const cli = findZeroTierCli();
  if (!cli) return null;

  let nodeId = '';
  const infoOut = runZeroTierCli(cli, ['-j', 'info']) || runZeroTierCli(cli, ['info']);
  if (infoOut.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(infoOut) as { address?: string };
      nodeId = String(obj.address || '').trim().toLowerCase();
    } catch {
      // ignore
    }
  } else {
    const m = /200\s+info\s+([0-9a-f]{10})/i.exec(infoOut);
    if (m) nodeId = m[1].toLowerCase();
  }

  const networks: ZeroTierCliNetwork[] = [];
  const netOut = runZeroTierCli(cli, ['-j', 'listnetworks']) || runZeroTierCli(cli, ['listnetworks']);
  const trimmed = netOut.trim();
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed) as Array<{
        nwid?: string;
        id?: string;
        status?: string;
        portDeviceName?: string;
        assignedAddresses?: string[];
        routes?: Array<{ target?: string }>;
      }>;
      if (Array.isArray(arr)) {
        for (const n of arr) {
          const nwid = normalizeNwid(n.nwid || n.id);
          if (!nwid) continue;
          const ipv4s: string[] = [];
          for (const a of Array.isArray(n.assignedAddresses) ? n.assignedAddresses : []) {
            const ip = String(a || '').split('/')[0].trim();
            if (isIpv4(ip) && !ipv4s.includes(ip)) ipv4s.push(ip);
          }
          const routes = Array.isArray(n.routes)
            ? n.routes.map((r) => String(r?.target || '').trim()).filter(Boolean)
            : [];
          networks.push({
            nwid,
            status: String(n.status || 'UNKNOWN'),
            ipv4s,
            routes,
            dev: String(n.portDeviceName || ''),
          });
        }
      }
    } catch {
      // ignore
    }
  } else if (trimmed) {
    for (const line of trimmed.split(/\r?\n/)) {
      const m = /^200\s+listnetworks\s+([0-9a-f]{16})\s+.*?\s+[0-9a-f]{2}(?::[0-9a-f]{2}){5}\s+(\S+)\s+\S+\s+(\S+)\s+(.+)$/i.exec(
        line.trim(),
      );
      if (!m) continue;
      const nwid = m[1].toLowerCase();
      const ipv4s: string[] = [];
      if (m[4].trim() !== '-') {
        for (const a of m[4].split(',')) {
          const ip = a.trim().split('/')[0].trim();
          if (isIpv4(ip) && !ipv4s.includes(ip)) ipv4s.push(ip);
        }
      }
      networks.push({ nwid, status: m[2], ipv4s, dev: m[3] });
    }
  }

  return { nodeId, networks };
}

function readSavedHostProfileHints(): { zerotierNetworkId: string; hostZerotierIp: string } {
  try {
    if (!fs.existsSync(HOST_PROFILE_FILE)) return { zerotierNetworkId: '', hostZerotierIp: '' };
    const raw = JSON.parse(fs.readFileSync(HOST_PROFILE_FILE, 'utf8')) as {
      zerotierNetworkId?: string;
      hostZerotierIp?: string;
    };
    return {
      zerotierNetworkId: normalizeNwid(raw?.zerotierNetworkId),
      hostZerotierIp: isIpv4(raw?.hostZerotierIp) ? String(raw.hostZerotierIp).trim() : '',
    };
  } catch {
    return { zerotierNetworkId: '', hostZerotierIp: '' };
  }
}

function pickBestIpv4FromPool(ipv4s: string[], peerIp: string, routes?: string[]): string {
  const valid = ipv4s.filter(isIpv4);
  if (!valid.length) return '';
  if (peerIp) {
    const p24 = prefixOf(peerIp, 3);
    const hit24 = valid.find((ip) => prefixOf(ip, 3) === p24);
    if (hit24) return hit24;
    const p16 = prefixOf(peerIp, 2);
    const hit16 = valid.find((ip) => prefixOf(ip, 2) === p16);
    if (hit16) return hit16;
  }
  if (Array.isArray(routes) && routes.length) {
    const hitRoute = valid.find((ip) => routes.some((r) => ipMatchesCidr(ip, r)));
    if (hitRoute) return hitRoute;
  }
  return valid[0];
}

export function selectNetworkIps(opts: NetworkDetectOptions = {}): DetectedNetworkIps {
  const targetNwid = normalizeNwid(opts.targetNetworkId);
  const peerZtIp = isIpv4(opts.targetPeerZtIp) ? String(opts.targetPeerZtIp).trim() : '';
  const ifaces = opts.ifaces || os.networkInterfaces();
  const cliSnap = opts.cliSnapshot !== undefined ? opts.cliSnapshot : queryZeroTierCliSnapshot();

  const lanIps: string[] = [];
  const virtualLanIps: string[] = [];
  const tailscaleIps: string[] = [];
  const otherIps: string[] = [];

  // Map of ZeroTier candidate entries: { nwid, status, ipv4s, routes }
  const ztCandidates: Array<{ nwid: string; status: string; ipv4s: string[]; routes?: string[] }> = [];
  const cliDevToNwid = new Map<string, string>();
  if (cliSnap && Array.isArray(cliSnap.networks)) {
    for (const net of cliSnap.networks) {
      ztCandidates.push({
        nwid: normalizeNwid(net.nwid),
        status: String(net.status || ''),
        ipv4s: Array.isArray(net.ipv4s) ? net.ipv4s.filter(isIpv4) : [],
        routes: net.routes,
      });
      if (net.dev && net.nwid) {
        cliDevToNwid.set(net.dev.toLowerCase(), normalizeNwid(net.nwid));
      }
    }
  }

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    const lowerName = name.toLowerCase();
    const ifaceNwid = extractNwidFromIfaceName(name) || cliDevToNwid.get(lowerName) || '';
    const isZtIf = Boolean(ifaceNwid) || isZeroTierIfaceName(name);
    for (const addr of addrs) {
      if (!addr || addr.internal || addr.family !== 'IPv4') continue;
      const ip = String(addr.address || '').trim();
      if (!isIpv4(ip) || ip.startsWith('169.254.') || isFakeProxyIp(ip)) continue;

      if (isZtIf) {
        let entry = ifaceNwid ? ztCandidates.find((c) => c.nwid === ifaceNwid) : undefined;
        if (!entry) {
          entry = { nwid: ifaceNwid, status: 'OK', ipv4s: [] };
          ztCandidates.push(entry);
        }
        if (!entry.ipv4s.includes(ip)) entry.ipv4s.push(ip);
        continue;
      }
      if (isTailscaleIp(ip)) {
        if (!tailscaleIps.includes(ip)) tailscaleIps.push(ip);
        continue;
      }
      if (
        ip.startsWith('192.168.') ||
        ip.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
      ) {
        if (isVirtualOrProxyInterface(name, ip)) {
          if (!virtualLanIps.includes(ip)) virtualLanIps.push(ip);
        } else {
          if (!lanIps.includes(ip)) lanIps.push(ip);
        }
      } else if (!isVirtualOrProxyInterface(name, ip)) {
        if (!otherIps.includes(ip)) otherIps.push(ip);
      }
    }
  }

  // Sort real LAN IPs: prefer 192.168.x.x and non-.1 host addresses
  lanIps.sort((a, b) => {
    const score = (ip: string) => {
      let s = 0;
      if (ip.startsWith('192.168.')) s += 20;
      else if (ip.startsWith('172.')) s += 15;
      else if (ip.startsWith('10.')) s += 10;
      if (!ip.endsWith('.1')) s += 5;
      return s;
    };
    return score(b) - score(a);
  });

  let zerotierIp = '';
  let zerotierNetworkId = '';

  // 1. Exact target ZeroTier network ID match (never mix IPs from another ZeroTier network!)
  if (targetNwid) {
    const exact = ztCandidates.find((c) => c.nwid === targetNwid && c.ipv4s.length > 0);
    if (exact) {
      zerotierIp = pickBestIpv4FromPool(exact.ipv4s, peerZtIp, exact.routes);
      if (zerotierIp) zerotierNetworkId = targetNwid;
    }
  }

  // 2. Fallback: match target host's ZeroTier /24 (then /16) subnet across all local ZT adapters
  if (!zerotierIp && peerZtIp) {
    const p24 = prefixOf(peerZtIp, 3);
    const p16 = prefixOf(peerZtIp, 2);
    for (const prefix of [p24, p16]) {
      const octets: 2 | 3 = prefix === p24 ? 3 : 2;
      for (const c of ztCandidates) {
        const hit = c.ipv4s.find((ip) => prefixOf(ip, octets) === prefix);
        if (hit) {
          zerotierIp = hit;
          zerotierNetworkId = c.nwid || targetNwid || '';
          break;
        }
      }
      if (zerotierIp) break;
    }
  }

  // 3. Only when NO target network/peer IP was specified, pick the first active local ZeroTier IP
  if (!zerotierIp && !targetNwid && !peerZtIp) {
    const okCand =
      ztCandidates.find((c) => c.status.toUpperCase() === 'OK' && c.ipv4s.length > 0) ||
      ztCandidates.find((c) => c.ipv4s.length > 0);
    if (okCand) {
      zerotierIp = pickBestIpv4FromPool(okCand.ipv4s, '', okCand.routes);
      zerotierNetworkId = okCand.nwid || '';
    }
  }

  const ordered = [...lanIps, ...tailscaleIps, ...otherIps];
  const primaryIp = ordered[0] || zerotierIp || virtualLanIps[0] || '';
  const fallbackIp =
    [tailscaleIps[0], lanIps[1], otherIps[0], zerotierIp].find(
      (ip) => Boolean(ip) && ip !== primaryIp,
    ) || '';

  return {
    primaryIp,
    fallbackIp,
    zerotierIp,
    zerotierNodeId: cliSnap?.nodeId || '',
    zerotierNetworkId,
  };
}

function detectNetworkIps(targetNetworkId?: string, targetPeerZtIp?: string): DetectedNetworkIps {
  const hints = readSavedHostProfileHints();
  return selectNetworkIps({
    targetNetworkId: normalizeNwid(targetNetworkId) || hints.zerotierNetworkId,
    targetPeerZtIp: isIpv4(targetPeerZtIp) ? targetPeerZtIp : hints.hostZerotierIp,
  });
}

function extractKeyCore(pubKey: string): string {
  const parts = String(pubKey || '').trim().split(/\s+/);
  if (parts.length >= 2 && /^(ssh-|ecdsa-)/.test(parts[0])) {
    return `${parts[0]} ${parts[1]}`;
  }
  return '';
}

function getAuthorizedKeyPaths(allowCreate = false): string[] {
  const userAuthKeys = path.join(os.homedir(), '.ssh', 'authorized_keys');
  if (process.platform === 'win32') {
    const out = [userAuthKeys];
    try {
      if (allowCreate ? fs.existsSync(path.dirname(WIN_ADMIN_AUTH_KEYS)) : fs.existsSync(WIN_ADMIN_AUTH_KEYS)) {
        out.push(WIN_ADMIN_AUTH_KEYS);
      }
    } catch {
      // ignore
    }
    return out;
  }
  return [userAuthKeys];
}

function parseAuthorizedAdminNodeId(): string {
  for (const file of getAuthorizedKeyPaths(false)) {
    try {
      if (!fs.existsSync(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const idx = line.indexOf(HOST_TAG_PREFIX);
        if (idx >= 0) {
          const id = line.slice(idx + HOST_TAG_PREFIX.length).trim().split(/\s+/)[0] || '';
          if (id) return id;
        }
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function hasPublicKeyInstalled(pubKey: string): boolean {
  const core = extractKeyCore(pubKey);
  if (!core) return false;
  for (const file of getAuthorizedKeyPaths(false)) {
    try {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes(core)) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function isManagedHostLine(line: string, extraCore?: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.includes(HOST_TAG_PREFIX) || trimmed.includes(LEGACY_HOST_TAG)) return true;
  if (extraCore && trimmed.includes(extraCore)) return true;
  return false;
}

// Strict single-direct-host replacement: strips ALL previous # smac-host:* and legacy managed lines,
// then installs ONLY the target admin host's key tagged with # smac-host:<adminNodeId>.
function replaceManagedHostKeyInFile(filePath: string, keyLine: string | null, extraCore?: string): { ok: boolean; removed: number } {
  try {
    const dir = path.dirname(filePath);
    if (keyLine && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (!keyLine && !fs.existsSync(filePath)) {
      return { ok: true, removed: 0 };
    }
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/);
    let removed = 0;
    const kept = lines.filter((line) => {
      if (isManagedHostLine(line, extraCore)) {
        removed += 1;
        return false;
      }
      return true;
    });
    while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
    if (keyLine) {
      kept.push(keyLine);
    }
    const next = kept.length ? `${kept.join('\n')}\n` : '';
    fs.writeFileSync(filePath, next, { encoding: 'utf8', mode: 0o600 });
    return { ok: true, removed };
  } catch {
    return { ok: false, removed: 0 };
  }
}

function resolveSshKeygenBinary(): string {
  if (process.platform === 'win32') {
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe');
    if (fs.existsSync(sys)) return sys;
    return 'ssh-keygen.exe';
  }
  if (fs.existsSync('/usr/bin/ssh-keygen')) return '/usr/bin/ssh-keygen';
  return 'ssh-keygen';
}

export function getFixedWorkspaceDir(): string {
  try {
    fs.mkdirSync(FIXED_WORKSPACE_DIR, { recursive: true });
  } catch {
    // ignore mkdir error
  }
  return FIXED_WORKSPACE_DIR;
}

export function ensureClientSshKeyPair(): {
  keyPath: string;
  pubPath: string;
  publicKey: string;
} {
  fs.mkdirSync(GUEST_DATA_DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(CLIENT_SSH_KEY_FILE) && fs.existsSync(CLIENT_SSH_PUB_FILE)) {
    const existingPub = fs.readFileSync(CLIENT_SSH_PUB_FILE, 'utf8').split(/\r?\n/)[0].trim();
    if (extractKeyCore(existingPub)) {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(CLIENT_SSH_KEY_FILE, 0o600); } catch { /* ignore */ }
      }
      return {
        keyPath: CLIENT_SSH_KEY_FILE,
        pubPath: CLIENT_SSH_PUB_FILE,
        publicKey: existingPub,
      };
    }
  }
  try {
    if (fs.existsSync(CLIENT_SSH_KEY_FILE)) fs.unlinkSync(CLIENT_SSH_KEY_FILE);
    if (fs.existsSync(CLIENT_SSH_PUB_FILE)) fs.unlinkSync(CLIENT_SSH_PUB_FILE);
  } catch {
    // ignore cleanup
  }
  const keygen = resolveSshKeygenBinary();
  const comment = `smac-client-${os.hostname().replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const res = spawnSync(
    keygen,
    ['-t', 'ed25519', '-N', '', '-C', comment, '-f', CLIENT_SSH_KEY_FILE],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 },
  );
  if (res.status !== 0 || !fs.existsSync(CLIENT_SSH_PUB_FILE)) {
    throw new Error(`无法生成客户端 SSH 密钥对 (${res.stderr || res.error?.message || 'ssh-keygen 不可用'})`);
  }
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(CLIENT_SSH_KEY_FILE, 0o600);
      fs.chmodSync(CLIENT_SSH_PUB_FILE, 0o644);
    } catch {
      // ignore
    }
  }
  const publicKey = fs.readFileSync(CLIENT_SSH_PUB_FILE, 'utf8').split(/\r?\n/)[0].trim();
  return {
    keyPath: CLIENT_SSH_KEY_FILE,
    pubPath: CLIENT_SSH_PUB_FILE,
    publicKey,
  };
}

export function getGuestLocalStatus(
  hostPublicKey?: string,
  targetZt?: { networkId?: string; peerIp?: string },
): GuestLocalStatus {
  const deviceId = getOrCreateDeviceId();
  const hostname = os.hostname().replace(/\.local$/i, '');
  const ips = detectNetworkIps(targetZt?.networkId, targetZt?.peerIp);
  let sshUser = '';
  try {
    sshUser = os.userInfo().username;
  } catch {
    sshUser = process.env.USER || process.env.USERNAME || '';
  }
  const authorizedAdminNodeId = parseAuthorizedAdminNodeId();
  const sshAuthorized = Boolean(authorizedAdminNodeId) || (hostPublicKey ? hasPublicKeyInstalled(hostPublicKey) : false);
  let clientPublicKey = '';
  try {
    clientPublicKey = ensureClientSshKeyPair().publicKey;
  } catch {
    clientPublicKey = '';
  }
  const workspaceDir = getFixedWorkspaceDir();
  return {
    deviceId,
    deviceName: hostname,
    hostname,
    os: detectPlatformLabel(),
    sshUser,
    sshPort: 22,
    primaryIp: ips.primaryIp,
    fallbackIp: ips.fallbackIp,
    zerotierIp: ips.zerotierIp,
    zerotierNodeId: ips.zerotierNodeId,
    zerotierNetworkId: ips.zerotierNetworkId,
    sshAuthorized,
    authorizedAdminNodeId,
    clientPublicKey,
    workspaceDir,
  };
}

export function connectLocalToAdminNode(
  adminNode: AdminNodePayload,
  customDeviceName?: string,
): {
  ok: boolean;
  sshAuthorized: boolean;
  authorizedAdminNodeId: string;
  device: {
    deviceId: string;
    deviceName: string;
    hostname: string;
    os: string;
    sshUser: string;
    sshPort: number;
    primaryIp: string;
    fallbackIp: string;
    zerotierIp: string;
    zerotierNodeId: string;
    zerotierNetworkId: string;
    targetAdminNodeId: string;
    connected: boolean;
    sshAuthorized: boolean;
    clientPublicKey: string;
  };
} {
  const nodeId = String(adminNode?.id || '').trim();
  const pubKey = String(adminNode?.publicKey || '').trim();
  const core = extractKeyCore(pubKey);
  if (!nodeId || !core) {
    throw new Error('目标管理员主机尚未同步有效的 SSH 公钥，请先在管理员端登录并同步网络拓扑');
  }

  const taggedKeyLine = `${core} ${HOST_TAG_PREFIX}${nodeId}`;
  let authorized = false;
  for (const targetFile of getAuthorizedKeyPaths(true)) {
    const r = replaceManagedHostKeyInFile(targetFile, taggedKeyLine);
    if (r.ok) authorized = true;
  }
  if (!authorized) {
    throw new Error('无法写入本机 SSH authorized_keys，请检查 ~/.ssh 目录权限');
  }

  try {
    fs.mkdirSync(GUEST_DATA_DIR, { recursive: true });
    fs.writeFileSync(
      HOST_PROFILE_FILE,
      JSON.stringify(
        {
          adminNodeId: nodeId,
          hostName: adminNode.nodeName || adminNode.hostname || 'smac-host',
          publicKey: pubKey,
          endpoints: Array.isArray(adminNode.endpoints) ? adminNode.endpoints : [],
          zerotierNetworkId: normalizeNwid(adminNode.zerotierNetworkId),
          hostZerotierIp: isIpv4(adminNode.zerotierIp) ? String(adminNode.zerotierIp).trim() : '',
          importedAt: Date.now(),
        },
        null,
        2,
      ),
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {
    // non-fatal
  }

  const status = getGuestLocalStatus(pubKey, {
    networkId: adminNode.zerotierNetworkId,
    peerIp: adminNode.zerotierIp,
  });
  return {
    ok: true,
    sshAuthorized: true,
    authorizedAdminNodeId: nodeId,
    device: {
      deviceId: status.deviceId,
      deviceName: (customDeviceName || '').trim() || status.hostname,
      hostname: status.hostname,
      os: status.os,
      sshUser: status.sshUser,
      sshPort: status.sshPort,
      primaryIp: status.primaryIp,
      fallbackIp: status.fallbackIp,
      zerotierIp: status.zerotierIp,
      zerotierNodeId: status.zerotierNodeId,
      zerotierNetworkId: status.zerotierNetworkId,
      targetAdminNodeId: nodeId,
      connected: true,
      sshAuthorized: true,
      clientPublicKey: status.clientPublicKey,
    },
  };
}

export function connectLocalToHost(
  hostBinding: HostBindingPayload,
  customDeviceName?: string,
) {
  return connectLocalToAdminNode(
    {
      id: 'legacy-host',
      nodeName: hostBinding.hostName || 'smac-host',
      publicKey: hostBinding.publicKey,
      endpoints: hostBinding.endpoints,
      zerotierNetworkId: hostBinding.zerotierNetworkId,
    },
    customDeviceName,
  );
}

export function disconnectLocalFromHost(hostPublicKey?: string): {
  ok: boolean;
  removedCount: number;
  deviceId: string;
} {
  const core = extractKeyCore(hostPublicKey || '');
  let removedCount = 0;
  for (const targetFile of getAuthorizedKeyPaths(false)) {
    const r = replaceManagedHostKeyInFile(targetFile, null, core || undefined);
    removedCount += r.removed;
  }
  return {
    ok: true,
    removedCount,
    deviceId: getOrCreateDeviceId(),
  };
}
