import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ensureClientSshKeyPair,
  getFixedWorkspaceDir,
  type AdminNodePayload,
} from './guest-bridge';

export interface TunnelConnectInput {
  hostNode: AdminNodePayload;
  sandboxPort: number;
  sandboxToken: string;
  sandboxWorkspaceDir?: string;
}

export interface WorkspaceSyncStats {
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  fileCount: number;
  lastError: string;
}

export interface ClientTunnelStatus {
  connected: boolean;
  connecting: boolean;
  hostAdminNodeId: string;
  hostAdminName: string;
  connectedIp: string;
  localPort: number;
  sandboxPort: number;
  agentUrl: string;
  workspaceDir: string;
  remoteWorkspaceDir: string;
  error: string;
  lastSyncAt: number;
  syncing: boolean;
  syncStats: WorkspaceSyncStats;
}

interface ManifestEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
}

interface SyncStateFile {
  scopeKey: string;
  files: Record<string, ManifestEntry>;
  updatedAt: number;
}

const GUEST_DATA_DIR = path.join(os.homedir(), '.smac-guest');
const SYNC_STATE_FILE = path.join(GUEST_DATA_DIR, 'sync-state.json');
const MAX_SYNC_FILE = 32 * 1024 * 1024;
const MAX_SYNC_FILES = 5000;
const SYNC_INTERVAL_MS = 6000;
const SYNC_SKIP_NAMES = new Set([
  '.git',
  '.svn',
  'node_modules',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '.smac-trash',
  '__pycache__',
]);

let sshProc: ChildProcess | null = null;
let syncTimer: ReturnType<typeof setInterval> | null = null;
let syncInFlight = false;
let activeToken = '';
let activeScopeKey = '';

const status: ClientTunnelStatus = {
  connected: false,
  connecting: false,
  hostAdminNodeId: '',
  hostAdminName: '',
  connectedIp: '',
  localPort: 0,
  sandboxPort: 0,
  agentUrl: '',
  workspaceDir: getFixedWorkspaceDir(),
  remoteWorkspaceDir: '',
  error: '',
  lastSyncAt: 0,
  syncing: false,
  syncStats: {
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    conflicts: 0,
    fileCount: 0,
    lastError: '',
  },
};

function resolveSshBinary(): string {
  if (process.platform === 'win32') {
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(sys)) return sys;
    return 'ssh.exe';
  }
  if (fs.existsSync('/usr/bin/ssh')) return '/usr/bin/ssh';
  return 'ssh';
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('无法分配本机隧道端口'));
      });
    });
  });
}

async function probeAgentHealth(localPort: number, token: string): Promise<boolean> {
  try {
    const res = await fetch(
      `http://127.0.0.1:${localPort}/api/info?health=1&token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(1500) },
    );
    if (!res.ok) return false;
    const json = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return Boolean(json && json.ok);
  } catch {
    return false;
  }
}

function killProc(proc: ChildProcess | null): void {
  if (!proc) return;
  try {
    if (proc.exitCode == null && !proc.killed) {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

function ipv4Prefix(ip: string, octets: 2 | 3): string {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return '';
  return parts.slice(0, octets).join('.');
}

function isTailscaleIp(ip: string): boolean {
  return /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(ip);
}

function isPrivateLanIp(ip: string): boolean {
  return (
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(ip) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(ip) ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)
  );
}

function isVirtualLanAdapter(ifName: string): boolean {
  const lower = String(ifName || '').toLowerCase();
  return /vethernet|\bwsl\b|hyper-v|vmware|vmnet|virtualbox|\bvbox|docker|podman|virbr|\bbr-|\bveth|mihomo|clash|sing-box|\bmeta\b|wintun|loopback/.test(
    lower,
  );
}

function isZeroTierAdapter(ifName: string): boolean {
  const lower = String(ifName || '').toLowerCase();
  return lower.includes('zerotier') || /^zt[0-9a-z_-]*/.test(lower) || /^feth\d+/.test(lower);
}

export interface TunnelCandidate {
  ip: string;
  rank: number;
}

export function orderCandidateIps(
  node: AdminNodePayload,
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): TunnelCandidate[] {
  const lan24s = new Set<string>();
  const zt24s = new Set<string>();
  const zt16s = new Set<string>();
  let hasTailscale = false;

  for (const [name, list] of Object.entries(ifaces || {})) {
    const isZt = isZeroTierAdapter(name);
    const isVirt = !isZt && isVirtualLanAdapter(name);
    for (const item of list || []) {
      if (!item || item.internal || item.family !== 'IPv4') continue;
      const ip = String(item.address || '').trim();
      if (!ip || ip.startsWith('169.254.') || ip.startsWith('198.18.') || ip.startsWith('198.19.')) continue;
      if (isZt) {
        zt24s.add(ipv4Prefix(ip, 3));
        zt16s.add(ipv4Prefix(ip, 2));
      } else if (isTailscaleIp(ip)) {
        hasTailscale = true;
      } else if (!isVirt && isPrivateLanIp(ip)) {
        lan24s.add(ipv4Prefix(ip, 3));
      }
    }
  }

  const raw: string[] = [];
  for (const entry of [node.primaryIp, node.fallbackIp, node.zerotierIp]) {
    const ip = String(entry || '').trim();
    if (ip && !raw.includes(ip)) raw.push(ip);
  }

  const explicitZt = String(node.zerotierIp || '').trim();
  return raw
    .map((ip, idx) => {
      const p24 = ipv4Prefix(ip, 3);
      const p16 = ipv4Prefix(ip, 2);
      const isZtTarget = Boolean(explicitZt && ip === explicitZt);
      let rank = 3;
      if (!isZtTarget && !isTailscaleIp(ip) && lan24s.has(p24)) {
        rank = 0; // Same LAN /24
      } else if (zt24s.has(p24)) {
        rank = 1; // Same ZeroTier /24
      } else if (isZtTarget && zt16s.has(p16)) {
        rank = 1.5; // Same ZeroTier /16
      } else if (isTailscaleIp(ip) && hasTailscale) {
        rank = 2; // Both on Tailscale
      } else if (isZtTarget || !isPrivateLanIp(ip)) {
        rank = 3; // ZeroTier or public IP
      } else {
        rank = 4; // Unmatched foreign LAN or Tailscale without local Tailscale
      }
      return { ip, rank, idx };
    })
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map(({ ip, rank }) => ({ ip, rank }));
}

function candidateIpsFor(node: AdminNodePayload): TunnelCandidate[] {
  return orderCandidateIps(node);
}

// ---------- Fixed-Root Conflict-Safe Bidirectional Sync ----------

function sanitizeRel(raw: string): string {
  const s = String(raw || '').replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || /[\x00-\x1f]/.test(s)) return '';
  const parts = s.split('/').filter(Boolean);
  if (!parts.length) return '';
  for (const p of parts) {
    if (p === '.' || p === '..' || SYNC_SKIP_NAMES.has(p)) return '';
  }
  return parts.join('/');
}

function readSyncBaseline(scopeKey: string): Record<string, ManifestEntry> {
  try {
    const raw = JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8')) as SyncStateFile;
    if (raw && raw.scopeKey === scopeKey && raw.files && typeof raw.files === 'object') {
      return raw.files;
    }
  } catch {
    // fresh baseline
  }
  return {};
}

function writeSyncBaseline(scopeKey: string, files: Record<string, ManifestEntry>): void {
  try {
    fs.mkdirSync(GUEST_DATA_DIR, { recursive: true });
    const tmp = `${SYNC_STATE_FILE}.tmp-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ scopeKey, files, updatedAt: Date.now() }, null, 2),
      'utf8',
    );
    fs.renameSync(tmp, SYNC_STATE_FILE);
  } catch {
    // ignore
  }
}

function scanLocalWorkspace(rootDir: string): Record<string, ManifestEntry> {
  fs.mkdirSync(rootDir, { recursive: true });
  const realRoot = fs.realpathSync(rootDir);
  const files: Record<string, ManifestEntry> = {};
  const stack = [realRoot];
  let count = 0;

  while (stack.length && count < MAX_SYNC_FILES) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (SYNC_SKIP_NAMES.has(e.name) || e.isSymbolicLink() || e.name.includes('.smac-tmp-')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (count >= MAX_SYNC_FILES) break;
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.size > MAX_SYNC_FILE) continue;
      const rel = path.relative(realRoot, full).split(path.sep).join('/');
      if (!sanitizeRel(rel)) continue;
      try {
        const buf = fs.readFileSync(full);
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        files[rel] = {
          size: st.size,
          mtimeMs: Math.round(st.mtimeMs),
          sha256,
        };
        count += 1;
      } catch {
        continue;
      }
    }
  }
  return files;
}

function localFilePath(rootDir: string, rel: string): string {
  const safe = sanitizeRel(rel);
  if (!safe) throw new Error('非法同步路径');
  const full = path.resolve(rootDir, ...safe.split('/'));
  const relBack = path.relative(path.resolve(rootDir), full);
  if (!relBack || relBack.startsWith('..') || path.isAbsolute(relBack)) {
    throw new Error('同步路径越界');
  }
  return full;
}

function moveLocalToTrash(rootDir: string, rel: string): void {
  const full = localFilePath(rootDir, rel);
  if (!fs.existsSync(full)) return;
  const trashDir = path.join(rootDir, '.smac-trash');
  fs.mkdirSync(trashDir, { recursive: true });
  const dest = path.join(trashDir, `${Date.now()}_${path.basename(full)}`);
  try {
    fs.renameSync(full, dest);
  } catch {
    try { fs.unlinkSync(full); } catch { /* ignore */ }
  }
}

async function uploadFileToSandbox(
  localPort: number,
  token: string,
  rootDir: string,
  rel: string,
  entry: ManifestEntry,
): Promise<void> {
  const full = localFilePath(rootDir, rel);
  const buf = fs.readFileSync(full);
  const res = await fetch(
    `http://127.0.0.1:${localPort}/api/sync/file?rel=${encodeURIComponent(rel)}`,
    {
      method: 'PUT',
      headers: {
        'X-Smac-Token': token,
        'X-Smac-Mtime': String(entry.mtimeMs),
        'Content-Type': 'application/octet-stream',
      },
      body: buf,
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!res.ok) {
    throw new Error(`上传 ${rel} 失败 (HTTP ${res.status})`);
  }
}

async function downloadFileFromSandbox(
  localPort: number,
  token: string,
  rootDir: string,
  rel: string,
): Promise<ManifestEntry> {
  const res = await fetch(
    `http://127.0.0.1:${localPort}/api/sync/file?rel=${encodeURIComponent(rel)}`,
    {
      method: 'GET',
      headers: { 'X-Smac-Token': token },
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!res.ok) {
    throw new Error(`下载 ${rel} 失败 (HTTP ${res.status})`);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  const full = localFilePath(rootDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const tmp = `${full}.smac-tmp-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, buf);
  const mtimeHeader = Number(res.headers.get('x-smac-mtime') || 0);
  if (Number.isFinite(mtimeHeader) && mtimeHeader > 946684800000) {
    const dt = new Date(mtimeHeader);
    try { fs.utimesSync(tmp, dt, dt); } catch { /* ignore */ }
  }
  fs.renameSync(tmp, full);
  const st = fs.statSync(full);
  return {
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
}

async function deleteFileOnSandbox(
  localPort: number,
  token: string,
  rel: string,
): Promise<void> {
  await fetch(
    `http://127.0.0.1:${localPort}/api/sync/file?rel=${encodeURIComponent(rel)}`,
    {
      method: 'DELETE',
      headers: { 'X-Smac-Token': token },
      signal: AbortSignal.timeout(15000),
    },
  );
}

export async function syncWorkspaceNow(): Promise<ClientTunnelStatus> {
  if (!status.connected || !status.localPort || !activeToken) {
    return getTunnelStatus();
  }
  if (syncInFlight) return getTunnelStatus();

  syncInFlight = true;
  status.syncing = true;
  const rootDir = getFixedWorkspaceDir();
  status.workspaceDir = rootDir;

  let uploaded = 0;
  let downloaded = 0;
  let deleted = 0;
  let conflicts = 0;

  try {
    const manifestRes = await fetch(
      `http://127.0.0.1:${status.localPort}/api/sync/manifest`,
      {
        headers: { 'X-Smac-Token': activeToken },
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!manifestRes.ok) {
      throw new Error(`获取主机沙箱清单失败 (HTTP ${manifestRes.status})`);
    }
    const manifestJson = (await manifestRes.json()) as {
      ok?: boolean;
      files?: Record<string, ManifestEntry>;
    };
    const remoteFiles = manifestJson.files || {};
    const localFiles = scanLocalWorkspace(rootDir);
    const prevFiles = readSyncBaseline(activeScopeKey);
    const nextBaseline: Record<string, ManifestEntry> = {};

    const allRels = new Set([
      ...Object.keys(localFiles),
      ...Object.keys(remoteFiles),
      ...Object.keys(prevFiles),
    ]);

    for (const rel of allRels) {
      if (!sanitizeRel(rel)) continue;
      const loc = localFiles[rel] || null;
      const rem = remoteFiles[rel] || null;
      const prev = prevFiles[rel] || null;

      if (loc && rem) {
        if (loc.sha256 === rem.sha256) {
          nextBaseline[rel] = loc;
          continue;
        }
        const locChanged = !prev || prev.sha256 !== loc.sha256;
        const remChanged = !prev || prev.sha256 !== rem.sha256;

        if (locChanged && !remChanged) {
          await uploadFileToSandbox(status.localPort, activeToken, rootDir, rel, loc);
          uploaded += 1;
          nextBaseline[rel] = loc;
        } else if (remChanged && !locChanged) {
          const saved = await downloadFileFromSandbox(status.localPort, activeToken, rootDir, rel);
          downloaded += 1;
          nextBaseline[rel] = saved;
        } else {
          // Both changed differently -> preserve conflict copy & keep newer as canonical
          conflicts += 1;
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const ext = path.extname(rel);
          const stem = ext ? rel.slice(0, -ext.length) : rel;
          const conflictRel = `${stem}.conflict-${stamp}${ext}`;
          const locFull = localFilePath(rootDir, rel);
          const locCopy = fs.readFileSync(locFull);
          const conflictFull = localFilePath(rootDir, conflictRel);
          if (loc.mtimeMs >= rem.mtimeMs) {
            // Remote loses -> fetch remote bytes into conflict copy, push local to remote
            const remRes = await fetch(
              `http://127.0.0.1:${status.localPort}/api/sync/file?rel=${encodeURIComponent(rel)}`,
              { headers: { 'X-Smac-Token': activeToken }, signal: AbortSignal.timeout(30000) },
            );
            if (remRes.ok) {
              const remBuf = Buffer.from(await remRes.arrayBuffer());
              fs.mkdirSync(path.dirname(conflictFull), { recursive: true });
              fs.writeFileSync(conflictFull, remBuf);
              const cEntry: ManifestEntry = {
                size: remBuf.length,
                mtimeMs: Date.now(),
                sha256: crypto.createHash('sha256').update(remBuf).digest('hex'),
              };
              await uploadFileToSandbox(status.localPort, activeToken, rootDir, conflictRel, cEntry);
              nextBaseline[conflictRel] = cEntry;
            }
            await uploadFileToSandbox(status.localPort, activeToken, rootDir, rel, loc);
            uploaded += 1;
            nextBaseline[rel] = loc;
          } else {
            // Local loses -> save local copy to conflictRel, download remote to rel
            fs.mkdirSync(path.dirname(conflictFull), { recursive: true });
            fs.writeFileSync(conflictFull, locCopy);
            const cEntry: ManifestEntry = {
              size: locCopy.length,
              mtimeMs: loc.mtimeMs,
              sha256: loc.sha256,
            };
            await uploadFileToSandbox(status.localPort, activeToken, rootDir, conflictRel, cEntry);
            nextBaseline[conflictRel] = cEntry;
            const saved = await downloadFileFromSandbox(status.localPort, activeToken, rootDir, rel);
            downloaded += 1;
            nextBaseline[rel] = saved;
          }
        }
      } else if (loc && !rem) {
        if (prev && prev.sha256 === loc.sha256) {
          // Deleted on Host while local stayed unchanged -> move local to trash
          moveLocalToTrash(rootDir, rel);
          deleted += 1;
        } else {
          // New or modified locally -> upload to Host
          await uploadFileToSandbox(status.localPort, activeToken, rootDir, rel, loc);
          uploaded += 1;
          nextBaseline[rel] = loc;
        }
      } else if (!loc && rem) {
        if (prev && prev.sha256 === rem.sha256) {
          // Deleted locally while Host stayed unchanged -> delete on Host
          await deleteFileOnSandbox(status.localPort, activeToken, rel);
          deleted += 1;
        } else {
          // New or modified on Host -> download locally
          const saved = await downloadFileFromSandbox(status.localPort, activeToken, rootDir, rel);
          downloaded += 1;
          nextBaseline[rel] = saved;
        }
      }
    }

    writeSyncBaseline(activeScopeKey, nextBaseline);
    status.lastSyncAt = Date.now();
    status.syncStats = {
      uploaded,
      downloaded,
      deleted,
      conflicts,
      fileCount: Object.keys(nextBaseline).length,
      lastError: '',
    };
  } catch (err) {
    status.syncStats = {
      ...status.syncStats,
      lastError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    syncInFlight = false;
    status.syncing = false;
  }

  return getTunnelStatus();
}

// ---------- Tunnel Lifecycle ----------

export function disconnectTunnel(): ClientTunnelStatus {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
  killProc(sshProc);
  sshProc = null;
  activeToken = '';
  activeScopeKey = '';
  status.connected = false;
  status.connecting = false;
  status.connectedIp = '';
  status.localPort = 0;
  status.sandboxPort = 0;
  status.agentUrl = '';
  status.error = '';
  status.syncing = false;
  return getTunnelStatus();
}

export async function connectTunnel(input: TunnelConnectInput): Promise<ClientTunnelStatus> {
  const { hostNode, sandboxPort, sandboxToken, sandboxWorkspaceDir } = input;
  if (!hostNode || !hostNode.id || !hostNode.sshUser) {
    throw new Error('目标管理员主机 SSH 信息不完整，请刷新主机列表');
  }
  if (!sandboxPort || sandboxPort < 1024 || !sandboxToken) {
    throw new Error('主机尚未就绪该账号的隔离沙箱，请确认握手已批准且管理员端在线');
  }

  // Already connected to the exact same host + sandbox port + token
  if (
    status.connected &&
    sshProc &&
    sshProc.exitCode == null &&
    status.hostAdminNodeId === hostNode.id &&
    status.sandboxPort === sandboxPort &&
    activeToken === sandboxToken &&
    (await probeAgentHealth(status.localPort, sandboxToken))
  ) {
    return getTunnelStatus();
  }

  disconnectTunnel();

  const keyPair = ensureClientSshKeyPair();
  const candidates = candidateIpsFor(hostNode);
  if (!candidates.length) {
    throw new Error('目标管理员主机没有可用的 IP 地址（局域网 / Tailscale / ZeroTier）');
  }

  const workspaceDir = getFixedWorkspaceDir();
  status.connecting = true;
  status.hostAdminNodeId = hostNode.id;
  status.hostAdminName = hostNode.nodeName || hostNode.hostname || hostNode.id;
  status.sandboxPort = sandboxPort;
  status.workspaceDir = workspaceDir;
  status.remoteWorkspaceDir = sandboxWorkspaceDir || '';
  status.error = '';

  const sshBin = resolveSshBinary();
  const sshPort = Number(hostNode.sshPort) || 22;
  const errors: string[] = [];

  for (let i = 0; i < candidates.length; i += 1) {
    const { ip, rank } = candidates[i];
    const hasMore = i < candidates.length - 1;
    const connectTimeoutSec = hasMore && rank >= 4 ? 3 : 6;
    const probeWindowMs = hasMore && rank >= 4 ? 4500 : 9000;
    const localPort = await allocateLoopbackPort();
    const args = [
      '-N',
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', `ConnectTimeout=${connectTimeoutSec}`,
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-i', keyPair.keyPath,
      '-p', String(sshPort),
      '-L', `127.0.0.1:${localPort}:127.0.0.1:${sandboxPort}`,
      `${hostNode.sshUser}@${ip}`,
    ];

    let stderrText = '';
    const proc = spawn(sshBin, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
      if (stderrText.length > 2000) stderrText = stderrText.slice(-2000);
    });

    let exited = false;
    proc.once('exit', () => {
      exited = true;
    });

    const deadline = Date.now() + probeWindowMs;
    let healthy = false;
    while (Date.now() < deadline && !exited) {
      if (await probeAgentHealth(localPort, sandboxToken)) {
        healthy = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    if (healthy && !exited) {
      sshProc = proc;
      activeToken = sandboxToken;
      activeScopeKey = `${hostNode.id}|${sandboxWorkspaceDir || sandboxPort}`;
      status.connected = true;
      status.connecting = false;
      status.connectedIp = ip;
      status.localPort = localPort;
      status.agentUrl = `http://127.0.0.1:${localPort}/?token=${encodeURIComponent(sandboxToken)}`;
      status.error = '';

      proc.once('exit', () => {
        if (sshProc === proc) {
          sshProc = null;
          if (syncTimer) {
            clearInterval(syncTimer);
            syncTimer = null;
          }
          status.connected = false;
          status.connecting = false;
          status.agentUrl = '';
          status.error = '受限 SSH 隧道已断开，请点击重新连接';
        }
      });

      // Kick off immediate bidirectional sync + periodic sync every 6s
      void syncWorkspaceNow();
      syncTimer = setInterval(() => {
        void syncWorkspaceNow();
      }, SYNC_INTERVAL_MS);
      if (typeof syncTimer.unref === 'function') syncTimer.unref();

      return getTunnelStatus();
    }

    killProc(proc);
    const errLine = stderrText.trim().split(/\r?\n/).slice(-1)[0] || '连接超时或被拒绝';
    errors.push(`${ip}: ${errLine}`);
  }

  status.connecting = false;
  status.connected = false;
  status.error = `无法建立到管理员主机「${status.hostAdminName}」的受限 SSH 隧道（${errors.join('；')}）`;
  throw new Error(status.error);
}

export function getTunnelStatus(): ClientTunnelStatus {
  return {
    ...status,
    syncStats: { ...status.syncStats },
  };
}
