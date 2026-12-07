'use strict';

// smac Host-side Guest Sandbox Manager:
// For every approved & connected Client device directly bound to THIS Admin Host:
// 1. Auto-creates per-account isolated sandbox root: ~/smac-guests/<username>/
// 2. Spawns an isolated agent-server.js (SMAC_GUEST_MODE=1) bound to 127.0.0.1:<port>
//    default-bound to that account's Gateway Cloud API key & allowed models.
// 3. Authorizes that Client's SSH public key in authorized_keys with STRICT restricted
//    options (no-pty,no-agent-forwarding,no-X11-forwarding,no-user-rc,
//    permitopen="127.0.0.1:<port>",command="echo SMAC_TUNNEL_ONLY") — ZERO shell access!
// 4. Publishes { sandboxPort, sandboxToken, sandboxWorkspaceDir, sandboxReady } to
//    Gateway so the owning Client can connect its restricted tunnel + fixed-root sync.
// 5. Revokes SSH access & stops sandboxes immediately on disconnect/disable/logout.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const USER_HOME = process.env.USERPROFILE || os.homedir();
const DATA_DIR = path.join(USER_HOME, '.smac');
const ALLOC_FILE = path.join(DATA_DIR, 'guest-sandboxes.json');
const GUESTS_BASE_DIR = path.join(USER_HOME, 'smac-guests');
const SANDBOX_STATE_BASE_DIR = path.join(USER_HOME, '.smac-guest-sandboxes');
const AGENT_SERVER_SCRIPT = path.resolve(__dirname, '..', 'agent', 'agent-server.js');
const WIN_ADMIN_AUTH_KEYS = 'C:\\ProgramData\\ssh\\administrators_authorized_keys';
const TAG = '# smac-guest-tunnel:';
const PORT_MIN = 18800;
const PORT_MAX = 18899;

// safeUser -> { username, safeUser, rootDir, agentDir, workspaceLabel, port, token, child, startedAt, deviceIds: Set }
const activeSandboxes = new Map();
// deviceId -> `${port}|${token}|${workspaceLabel}`
const reportedToGateway = new Map();
let reconcileQueue = Promise.resolve();

function sanitizeUsername(raw) {
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 64) || '';
}

function sanitizePublicKeyCore(raw) {
  const line = String(raw || '').split(/\r?\n/)[0].trim();
  if (!line || line.length > 2048) return '';
  const m = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com)\s+([A-Za-z0-9+/=]+)/.exec(line);
  if (!m) return '';
  return m[1] + ' ' + m[2];
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(3).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (!IS_WIN) {
    try { fs.chmodSync(tmp, 0o600); } catch { }
  }
  fs.renameSync(tmp, file);
}

function loadAllocations() {
  const data = readJsonSafe(ALLOC_FILE);
  return (data && typeof data === 'object') ? data : {};
}

function allocateForUser(safeUser) {
  const allocs = loadAllocations();
  const existing = allocs[safeUser];
  if (existing && Number(existing.port) >= PORT_MIN && Number(existing.port) <= PORT_MAX && typeof existing.token === 'string' && existing.token.length >= 24) {
    return { port: Number(existing.port), token: existing.token };
  }
  const usedPorts = new Set(Object.values(allocs).map(v => Number(v && v.port)).filter(Boolean));
  let port = PORT_MIN;
  while (usedPorts.has(port) && port <= PORT_MAX) port += 1;
  if (port > PORT_MAX) port = PORT_MIN + Math.floor(Math.random() * (PORT_MAX - PORT_MIN + 1));
  const token = crypto.randomBytes(24).toString('hex');
  allocs[safeUser] = { port, token, updatedAt: Date.now() };
  try { writeJsonAtomic(ALLOC_FILE, allocs); } catch { }
  return { port, token };
}

function ensureUserDirs(safeUser) {
  const rootDir = path.resolve(GUESTS_BASE_DIR, safeUser);
  const rel = path.relative(GUESTS_BASE_DIR, rootDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('非法的客机沙箱目录名: ' + safeUser);
  }
  const agentDir = path.resolve(SANDBOX_STATE_BASE_DIR, safeUser);
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  return { rootDir, agentDir, workspaceLabel: '~/smac-guests/' + safeUser };
}

async function checkSandboxHealth(port, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/info?health=1&token=${encodeURIComponent(token)}`, {
      signal: AbortSignal.timeout(1800)
    });
    if (!res.ok) return false;
    const json = await res.json().catch(() => null);
    return Boolean(json && json.ok);
  } catch {
    return false;
  }
}

async function waitForSandbox(agentDir, fallbackPort, token, timeoutMs = 9000) {
  const serverFile = path.join(agentDir, 'server.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const srv = readJsonSafe(serverFile);
    const port = (srv && Number(srv.port)) || fallbackPort;
    if (await checkSandboxHealth(port, token)) {
      return port;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  return 0;
}

function killSandboxChild(entry) {
  if (!entry || !entry.child) return;
  try {
    if (entry.child.exitCode == null && !entry.child.killed) {
      entry.child.kill('SIGTERM');
    }
  } catch { }
  entry.child = null;
}

async function ensureSandboxRunning({ username, safeUser, hostName, apiBaseUrl, apiKey, allowHostSubscriptions, trustMode }) {
  const dirs = ensureUserDirs(safeUser);
  const alloc = allocateForUser(safeUser);

  // Always write live guest-config.json so key rotations, allowHostSubscriptions, or trustMode toggles apply immediately
  writeJsonAtomic(path.join(dirs.agentDir, 'guest-config.json'), {
    username,
    safeUser,
    hostName,
    rootDir: dirs.rootDir,
    apiBaseUrl,
    apiKey,
    allowHostSubscriptions: Boolean(allowHostSubscriptions),
    trustMode: Boolean(trustMode),
    updatedAt: Date.now()
  });

  const existing = activeSandboxes.get(safeUser);
  if (existing && existing.child && existing.child.exitCode == null && !existing.child.killed) {
    const alive = await checkSandboxHealth(existing.port, existing.token);
    if (alive) {
      existing.allowHostSubscriptions = Boolean(allowHostSubscriptions);
      existing.trustMode = Boolean(trustMode);
      return existing;
    }
    killSandboxChild(existing);
    activeSandboxes.delete(safeUser);
  }

  // Also check if an already-running process with the same token is alive on alloc.port
  const preAlive = await checkSandboxHealth(alloc.port, alloc.token);
  if (preAlive) {
    const adopted = {
      username,
      safeUser,
      rootDir: dirs.rootDir,
      agentDir: dirs.agentDir,
      workspaceLabel: dirs.workspaceLabel,
      port: alloc.port,
      token: alloc.token,
      allowHostSubscriptions: Boolean(allowHostSubscriptions),
      trustMode: Boolean(trustMode),
      child: null,
      startedAt: new Date().toISOString(),
      deviceIds: new Set()
    };
    activeSandboxes.set(safeUser, adopted);
    return adopted;
  }

  const childEnv = Object.assign({}, process.env, {
    ELECTRON_RUN_AS_NODE: '1',
    SMAC_AGENT_DIR: dirs.agentDir,
    SMAC_GUEST_MODE: '1',
    SMAC_GUEST_ROOT: dirs.rootDir,
    SMAC_GUEST_USER: username,
    SMAC_GUEST_HOST_NAME: hostName,
    SMAC_GUEST_TOKEN: alloc.token,
    SMAC_GUEST_API_BASE_URL: apiBaseUrl,
    SMAC_GUEST_API_KEY: apiKey,
    SMAC_GUEST_ALLOW_HOST_SUBS: allowHostSubscriptions ? '1' : '0',
    SMAC_GUEST_TRUST_MODE: trustMode ? '1' : '0'
  });

  const child = spawn(process.execPath, [AGENT_SERVER_SCRIPT, '--port', String(alloc.port)], {
    cwd: dirs.rootDir,
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore']
  });

  const entry = {
    username,
    safeUser,
    rootDir: dirs.rootDir,
    agentDir: dirs.agentDir,
    workspaceLabel: dirs.workspaceLabel,
    port: alloc.port,
    token: alloc.token,
    allowHostSubscriptions: Boolean(allowHostSubscriptions),
    trustMode: Boolean(trustMode),
    child,
    startedAt: new Date().toISOString(),
    deviceIds: new Set()
  };

  child.on('exit', () => {
    if (activeSandboxes.get(safeUser) === entry) {
      activeSandboxes.delete(safeUser);
    }
  });

  const realPort = await waitForSandbox(dirs.agentDir, alloc.port, alloc.token, 9000);
  if (!realPort) {
    killSandboxChild(entry);
    throw new Error(`客机沙箱 (${username}) 启动超时`);
  }
  entry.port = realPort;
  if (realPort !== alloc.port) {
    const allocs = loadAllocations();
    allocs[safeUser] = { port: realPort, token: alloc.token, updatedAt: Date.now() };
    try { writeJsonAtomic(ALLOC_FILE, allocs); } catch { }
  }
  activeSandboxes.set(safeUser, entry);
  return entry;
}

// ---------- Restricted SSH authorized_keys (Tunnel-Only, Zero Shell) ----------

function authorizedKeyFiles(allowCreate) {
  const files = [path.join(USER_HOME, '.ssh', 'authorized_keys')];
  if (IS_WIN) {
    try {
      if (fs.existsSync(path.dirname(WIN_ADMIN_AUTH_KEYS))) {
        files.push(WIN_ADMIN_AUTH_KEYS);
      }
    } catch { }
  }
  return files.filter(f => allowCreate || fs.existsSync(f));
}

function buildRestrictedKeyLine(entry) {
  const opts = [
    'no-pty',
    'no-agent-forwarding',
    'no-X11-forwarding',
    'no-user-rc',
    `permitopen="127.0.0.1:${entry.port}"`,
    'command="echo SMAC_TUNNEL_ONLY"'
  ].join(',');
  return `${opts} ${entry.pubKeyCore} ${TAG}${entry.deviceId}`;
}

let lastAdminKeyUacHash = '';

function tryElevatedWriteWinAdminKeys(file, content) {
  if (!IS_WIN) return false;
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  if (lastAdminKeyUacHash === hash) return false;
  lastAdminKeyUacHash = hash;
  const tmpFile = path.join(os.tmpdir(), 'smac-guest-admin-keys-' + crypto.randomBytes(4).toString('hex') + '.txt');
  const scriptFile = path.join(os.tmpdir(), 'smac-guest-admin-keys-' + crypto.randomBytes(4).toString('hex') + '.ps1');
  try {
    fs.writeFileSync(tmpFile, content, 'utf8');
    const esc = s => String(s).replace(/'/g, "''");
    const ps = [
      `$src = '${esc(tmpFile)}'`,
      `$dst = '${esc(file)}'`,
      `Copy-Item -LiteralPath $src -Destination $dst -Force`,
      `& icacls.exe $dst /inheritance:r /grant '*S-1-5-18:F' /grant '*S-1-5-32-544:F' | Out-Null`
    ].join('\r\n');
    fs.writeFileSync(scriptFile, ps, 'utf8');
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-WindowStyle', 'Hidden', '-Command',
      `Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File','${esc(scriptFile)}') -Verb RunAs -WindowStyle Hidden -Wait`
    ], { windowsHide: true, timeout: 45000 });
    return r.status === 0;
  } catch {
    return false;
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch { }
    try { fs.rmSync(scriptFile, { force: true }); } catch { }
  }
}

function rewriteGuestAuthorizedFile(file, entries) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { raw = ''; }
  const existingLines = raw.split(/\r?\n/);
  const kept = existingLines.filter(line => !line.includes(TAG));
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const nextLines = kept.slice();
  for (const item of entries) {
    if (!item || !item.pubKeyCore || !item.port || !item.deviceId) continue;
    nextLines.push(buildRestrictedKeyLine(item));
  }
  const next = nextLines.join('\n') + (nextLines.length ? '\n' : '');
  const normalizedPrev = existingLines.join('\n').replace(/\n+$/, '') + (raw ? '\n' : '');
  if (next === normalizedPrev || (!raw && !next)) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, next, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch (err) {
    if (IS_WIN && path.resolve(file).toLowerCase() === path.resolve(WIN_ADMIN_AUTH_KEYS).toLowerCase() && (err && (err.code === 'EACCES' || err.code === 'EPERM'))) {
      if (tryElevatedWriteWinAdminKeys(file, next)) return true;
      try { console.warn('[guest-sandbox] failed to update administrators_authorized_keys (needs elevation):', err.message); } catch { }
    }
    return false;
  }
}

function syncRestrictedGuestKeys(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let changed = false;
  for (const file of authorizedKeyFiles(list.length > 0)) {
    if (rewriteGuestAuthorizedFile(file, list)) changed = true;
  }
  return changed;
}

// ---------- Reconcile All Approved Guest Devices Bound to This Host ----------

async function runReconcile({ localAdminNodeId, hostName, gatewayDevices, gatewayUsers, apiBaseUrl, reportSandboxFn }) {
  const devices = Array.isArray(gatewayDevices) ? gatewayDevices : [];
  const usersById = new Map();
  const usersByName = new Map();
  for (const u of (Array.isArray(gatewayUsers) ? gatewayUsers : [])) {
    if (!u) continue;
    usersById.set(Number(u.id), u);
    if (u.username) usersByName.set(String(u.username), u);
  }

  const desiredUsers = new Set();
  const desiredTunnelEntries = [];
  const desiredDeviceIds = new Set();

  for (const gd of devices) {
    if (!gd || !gd.id) continue;
    if (gd.hostAdminNodeId !== localAdminNodeId) continue;
    if (gd.handshakeStatus !== 'connected' || !gd.connected) continue;
    if (gd.accountEnabled === false) continue;

    const pubKeyCore = sanitizePublicKeyCore(gd.clientPublicKey);
    if (!pubKeyCore) continue;

    const userObj = usersById.get(Number(gd.userId)) || usersByName.get(String(gd.accountUsername || ''));
    if (userObj && userObj.enabled === false) continue;

    const username = (userObj && userObj.username) || gd.accountUsername || '';
    const safeUser = sanitizeUsername(username);
    if (!safeUser) continue;

    const apiKey = (userObj && userObj.apiKey) || '';
    const allowHostSubs = userObj ? Boolean(userObj.allowHostSubscriptions) : Boolean(gd.allowHostSubscriptions);
    const trustMode = userObj ? Boolean(userObj.trustMode) : Boolean(gd.trustMode);

    try {
      const sb = await ensureSandboxRunning({
        username,
        safeUser,
        hostName: hostName || os.hostname().replace(/\.local$/i, ''),
        apiBaseUrl,
        apiKey,
        allowHostSubscriptions: allowHostSubs,
        trustMode
      });
      desiredUsers.add(safeUser);
      desiredDeviceIds.add(gd.id);
      sb.deviceIds.add(gd.id);
      desiredTunnelEntries.push({
        deviceId: gd.id,
        pubKeyCore,
        port: sb.port
      });

      const sig = `${sb.port}|${sb.token}|${sb.workspaceLabel}`;
      const alreadySameOnGw = Boolean(
        gd.sandboxReady && Number(gd.sandboxPort) === sb.port && gd.sandboxWorkspaceDir === sb.workspaceLabel
      );
      if (typeof reportSandboxFn === 'function' && (reportedToGateway.get(gd.id) !== sig || !alreadySameOnGw)) {
        reportedToGateway.set(gd.id, sig);
        await reportSandboxFn(gd.id, {
          adminNodeId: localAdminNodeId,
          sandboxPort: sb.port,
          sandboxToken: sb.token,
          sandboxWorkspaceDir: sb.workspaceLabel,
          sandboxReady: true
        }).catch(() => {
          reportedToGateway.delete(gd.id);
        });
      }
    } catch (err) {
      console.error('[guest-sandbox] start failed for', safeUser, err && err.message ? err.message : err);
    }
  }

  // Update authorized_keys so only currently approved devices have restricted tunnel access
  syncRestrictedGuestKeys(desiredTunnelEntries);

  // Stop sandboxes for users who no longer have any active devices connected to this host
  for (const [safeUser, entry] of Array.from(activeSandboxes.entries())) {
    if (!desiredUsers.has(safeUser)) {
      killSandboxChild(entry);
      activeSandboxes.delete(safeUser);
    }
  }

  // Clean stale report cache entries
  for (const devId of Array.from(reportedToGateway.keys())) {
    if (!desiredDeviceIds.has(devId)) {
      reportedToGateway.delete(devId);
    }
  }
}

function reconcile(ctx) {
  reconcileQueue = reconcileQueue
    .then(() => runReconcile(ctx))
    .catch(err => {
      console.error('[guest-sandbox] reconcile error:', err && err.message ? err.message : err);
    });
  return reconcileQueue;
}

function stopAll() {
  for (const [safeUser, entry] of Array.from(activeSandboxes.entries())) {
    killSandboxChild(entry);
    activeSandboxes.delete(safeUser);
  }
  reportedToGateway.clear();
  try { syncRestrictedGuestKeys([]); } catch { }
}

function getPublicSandboxes() {
  const out = {};
  for (const [safeUser, entry] of activeSandboxes.entries()) {
    out[safeUser] = {
      username: entry.username,
      safeUser,
      workspaceLabel: entry.workspaceLabel,
      rootDir: entry.rootDir,
      port: entry.port,
      running: Boolean(entry.child ? (entry.child.exitCode == null && !entry.child.killed) : true),
      allowHostSubscriptions: Boolean(entry.allowHostSubscriptions),
      trustMode: Boolean(entry.trustMode),
      startedAt: entry.startedAt
    };
  }
  return out;
}

module.exports = {
  reconcile,
  stopAll,
  getPublicSandboxes,
  sanitizeUsername,
  sanitizePublicKeyCore,
  buildRestrictedKeyLine
};
