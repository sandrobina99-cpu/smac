import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  AdminNodeInfo,
  GuestDeviceBinding,
  GuestDeviceCommand,
  HandshakeStatus,
  HostBindingConfig,
} from '@sandrobina/shared';
import {
  getSetting,
  setSetting,
  type DbAdminNodeRecord,
  type DbGuestDeviceRecord,
  type DbUserRecord,
} from './db.js';
import { decryptSecret, encryptSecret } from './security.js';

interface JoinedGuestDeviceRow extends DbGuestDeviceRecord {
  account_username: string;
  account_display_name: string;
  account_enabled: number;
  account_allow_host_subscriptions?: number;
  account_trust_mode?: number;
  account_auto_approve_handshake?: number;
}

export interface UpsertGuestDeviceInput {
  id?: string;
  deviceName?: string;
  hostname?: string;
  os?: string;
  sshUser?: string;
  sshPort?: number;
  primaryIp?: string;
  fallbackIp?: string;
  zerotierIp?: string;
  zerotierNodeId?: string;
  zerotierNetworkId?: string;
  connected?: boolean;
  sshAuthorized?: boolean;
  clientPublicKey?: string;
  env?: Record<string, unknown> | null;
}

function sanitizeSshPublicKey(raw: unknown): string {
  const line = String(raw || '').split(/\r?\n/)[0].trim();
  if (!line || line.length > 2048) return '';
  if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com)\s+[A-Za-z0-9+/=]+(?:\s+[^\r\n]*)?$/.test(line)) {
    return '';
  }
  return line;
}

function parseHostIdList(raw: unknown): string[] {
  if (!raw) return [];
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      arr = trimmed.split(',');
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const id = String(item || '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= 64) break;
    }
  }
  return out;
}

function mapDeviceRow(
  row: JoinedGuestDeviceRow,
  masterKey?: Buffer,
  includeAdminOnly = true,
): GuestDeviceBinding {
  let env: Record<string, unknown> | null = null;
  if (row.env_json) {
    try {
      const parsed = JSON.parse(row.env_json);
      if (parsed && typeof parsed === 'object') env = parsed as Record<string, unknown>;
    } catch {
      env = null;
    }
  }
  let pendingCommand: GuestDeviceCommand | null = null;
  if (row.pending_command_json) {
    try {
      const parsedCmd = JSON.parse(row.pending_command_json);
      if (parsedCmd && typeof parsedCmd === 'object') pendingCommand = parsedCmd as GuestDeviceCommand;
    } catch {
      pendingCommand = null;
    }
  }
  const rawHandshake = String(row.handshake_status || 'connected');
  const handshakeStatus: HandshakeStatus = (['pending', 'connected', 'disconnected', 'rejected'] as const).includes(
    rawHandshake as HandshakeStatus,
  )
    ? (rawHandshake as HandshakeStatus)
    : 'connected';
  let sandboxToken: string | undefined;
  if (masterKey && row.sandbox_token_enc) {
    try {
      sandboxToken = decryptSecret(row.sandbox_token_enc, masterKey);
    } catch {
      sandboxToken = undefined;
    }
  }
  return {
    id: row.id,
    userId: Number(row.user_id),
    hostAdminNodeId: row.host_admin_node_id || '',
    hostAdminName: row.host_admin_name || '',
    handshakeStatus,
    pendingCommand,
    accountUsername: row.account_username || '',
    accountDisplayName: row.account_display_name || row.account_username || '',
    accountEnabled: Number(row.account_enabled) === 1,
    deviceName: row.device_name || row.hostname || row.primary_ip || row.id,
    hostname: row.hostname || '',
    os: row.os || '',
    sshUser: row.ssh_user || '',
    sshPort: Number(row.ssh_port) || 22,
    primaryIp: row.primary_ip || '',
    fallbackIp: row.fallback_ip || '',
    zerotierIp: row.zerotier_ip || '',
    zerotierNodeId: row.zerotier_node_id || '',
    zerotierNetworkId: row.zerotier_network_id || '',
    connected: Number(row.connected) === 1,
    sshAuthorized: Number(row.ssh_authorized) === 1,
    clientPublicKey: row.client_public_key || '',
    sandboxPort: Number(row.sandbox_port) || 0,
    ...(sandboxToken !== undefined ? { sandboxToken } : {}),
    sandboxWorkspaceDir: row.sandbox_workspace_dir || '',
    sandboxReady: Number(row.sandbox_ready) === 1,
    allowHostSubscriptions: Number(row.account_allow_host_subscriptions) === 1,
    ...(includeAdminOnly ? { trustMode: Number(row.account_trust_mode) === 1 } : {}),
    autoApproveHandshake: Number(row.auto_approve_handshake) === 1,
    autoApproveHostIds: parseHostIdList(row.auto_approve_host_ids),
    accountAutoApproveHandshake: Number(row.account_auto_approve_handshake) === 1,
    env,
    lastSeenAt: Number(row.last_seen_at) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

export function listAllBoundDevices(
  db: DatabaseSync,
  filterUserId?: number | null,
  masterKey?: Buffer,
  includeAdminOnly = true,
): GuestDeviceBinding[] {
  const baseSql = `
    SELECT
      g.*,
      u.username AS account_username,
      u.display_name AS account_display_name,
      u.enabled AS account_enabled,
      u.allow_host_subscriptions AS account_allow_host_subscriptions,
      u.trust_mode AS account_trust_mode,
      u.auto_approve_handshake AS account_auto_approve_handshake
    FROM guest_devices g
    INNER JOIN users u ON u.id = g.user_id
  `;
  const rows = filterUserId
    ? (db
        .prepare(`${baseSql} WHERE g.user_id = ? ORDER BY g.connected DESC, g.last_seen_at DESC`)
        .all(filterUserId) as unknown as JoinedGuestDeviceRow[])
    : (db
        .prepare(`${baseSql} ORDER BY g.connected DESC, g.last_seen_at DESC`)
        .all() as unknown as JoinedGuestDeviceRow[]);
  return rows.map((row) => mapDeviceRow(row, masterKey, includeAdminOnly));
}

export function listBoundDevicesForUser(
  db: DatabaseSync,
  user: Pick<DbUserRecord, 'id'>,
  masterKey?: Buffer,
  includeAdminOnly = true,
): GuestDeviceBinding[] {
  return listAllBoundDevices(db, user.id, masterKey, includeAdminOnly);
}

export function getBoundDeviceById(
  db: DatabaseSync,
  deviceId: string,
  masterKey?: Buffer,
  includeAdminOnly = true,
): GuestDeviceBinding | null {
  const row = db
    .prepare(
      `SELECT
         g.*,
         u.username AS account_username,
         u.display_name AS account_display_name,
         u.enabled AS account_enabled,
         u.allow_host_subscriptions AS account_allow_host_subscriptions,
         u.trust_mode AS account_trust_mode,
         u.auto_approve_handshake AS account_auto_approve_handshake
       FROM guest_devices g
       INNER JOIN users u ON u.id = g.user_id
       WHERE g.id = ?`,
    )
    .get(deviceId) as unknown as JoinedGuestDeviceRow | undefined;
  return row ? mapDeviceRow(row, masterKey, includeAdminOnly) : null;
}

export function upsertBoundDevice(
  db: DatabaseSync,
  userId: number,
  input: UpsertGuestDeviceInput,
  options: { isAdmin: boolean },
): GuestDeviceBinding {
  const rawId = String(input.id || '').trim();
  const id = rawId && /^[a-zA-Z0-9._:-]{3,96}$/.test(rawId)
    ? rawId
    : `dev_${crypto.randomBytes(10).toString('hex')}`;

  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(id) as unknown as DbGuestDeviceRecord | undefined;

  if (existing && Number(existing.user_id) !== userId && !options.isAdmin) {
    const err = new Error('该客机设备已绑定到其他账号，如需更改归属请联系唯一管理员在主机管理端重新绑定') as Error & {
      statusCode?: number;
    };
    err.statusCode = 403;
    throw err;
  }

  const now = Date.now();
  const deviceName = String(input.deviceName || existing?.device_name || input.hostname || input.primaryIp || id).trim();
  const hostname = String(input.hostname ?? existing?.hostname ?? '').trim();
  const osLabel = String(input.os ?? existing?.os ?? '').trim();
  const sshUser = String(input.sshUser ?? existing?.ssh_user ?? '').trim();
  const sshPortRaw = Number(input.sshPort ?? existing?.ssh_port ?? 22);
  const sshPort = Number.isFinite(sshPortRaw) && sshPortRaw >= 1 && sshPortRaw <= 65535
    ? Math.floor(sshPortRaw)
    : 22;
  const primaryIp = String(input.primaryIp ?? existing?.primary_ip ?? '').trim();
  const fallbackIp = String(input.fallbackIp ?? existing?.fallback_ip ?? '').trim();
  const zerotierIp = String(input.zerotierIp ?? existing?.zerotier_ip ?? '').trim();
  const zerotierNodeId = String(input.zerotierNodeId ?? existing?.zerotier_node_id ?? '').trim();
  const zerotierNetworkId = String(input.zerotierNetworkId ?? existing?.zerotier_network_id ?? '').trim();
  const connected = input.connected !== undefined ? (input.connected ? 1 : 0) : (existing ? existing.connected : 1);
  const sshAuthorized = input.sshAuthorized !== undefined
    ? (input.sshAuthorized ? 1 : 0)
    : (existing ? existing.ssh_authorized : 0);
  const envJson = input.env !== undefined
    ? (input.env ? JSON.stringify(input.env) : null)
    : (existing?.env_json ?? null);
  const clientPublicKey = input.clientPublicKey !== undefined
    ? sanitizeSshPublicKey(input.clientPublicKey) || (existing?.client_public_key ?? '')
    : (existing?.client_public_key ?? '');

  if (existing) {
    db.prepare(
      `UPDATE guest_devices
       SET user_id = ?, device_name = ?, hostname = ?, os = ?, ssh_user = ?, ssh_port = ?,
           primary_ip = ?, fallback_ip = ?, zerotier_ip = ?, zerotier_node_id = ?,
           zerotier_network_id = ?, connected = ?, ssh_authorized = ?, client_public_key = ?,
           env_json = ?, last_seen_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      userId,
      deviceName,
      hostname,
      osLabel,
      sshUser,
      sshPort,
      primaryIp,
      fallbackIp,
      zerotierIp,
      zerotierNodeId,
      zerotierNetworkId,
      connected,
      sshAuthorized,
      clientPublicKey,
      envJson,
      now,
      now,
      id,
    );
  } else {
    db.prepare(
      `INSERT INTO guest_devices (
         id, user_id, device_name, hostname, os, ssh_user, ssh_port,
         primary_ip, fallback_ip, zerotier_ip, zerotier_node_id, zerotier_network_id,
         connected, ssh_authorized, client_public_key, env_json, last_seen_at, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      userId,
      deviceName,
      hostname,
      osLabel,
      sshUser,
      sshPort,
      primaryIp,
      fallbackIp,
      zerotierIp,
      zerotierNodeId,
      zerotierNetworkId,
      connected,
      sshAuthorized,
      clientPublicKey,
      envJson,
      now,
      now,
      now,
    );
  }

  return getBoundDeviceById(db, id, undefined, options.isAdmin)!;
}

export function reassignDeviceAccount(
  db: DatabaseSync,
  deviceId: string,
  targetUserId: number,
  patch?: { deviceName?: string; connected?: boolean },
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(deviceId) as unknown as DbGuestDeviceRecord | undefined;
  if (!existing) return null;
  const now = Date.now();
  const nextName = patch?.deviceName !== undefined ? String(patch.deviceName).trim() || existing.device_name : existing.device_name;
  const nextConnected = patch?.connected !== undefined ? (patch.connected ? 1 : 0) : existing.connected;
  db.prepare(
    `UPDATE guest_devices
     SET user_id = ?, device_name = ?, connected = ?, updated_at = ?
     WHERE id = ?`,
  ).run(targetUserId, nextName, nextConnected, now, deviceId);
  return getBoundDeviceById(db, deviceId);
}

export function markDeviceDisconnected(
  db: DatabaseSync,
  deviceId: string,
  ownerUserId?: number,
  includeAdminOnly = true,
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(deviceId) as unknown as DbGuestDeviceRecord | undefined;
  if (!existing) return null;
  if (ownerUserId !== undefined && Number(existing.user_id) !== ownerUserId) {
    return null;
  }
  const now = Date.now();
  db.prepare(
    `UPDATE guest_devices
     SET connected = 0, ssh_authorized = 0, handshake_status = 'disconnected',
         host_admin_node_id = '', host_admin_name = '',
         sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
         updated_at = ?
     WHERE id = ?`,
  ).run(now, deviceId);
  return getBoundDeviceById(db, deviceId, undefined, includeAdminOnly);
}

export function deleteBoundDevice(
  db: DatabaseSync,
  deviceId: string,
  ownerUserId?: number,
): { deleted: boolean; previousUserId: number | null } {
  const existing = db
    .prepare('SELECT user_id FROM guest_devices WHERE id = ?')
    .get(deviceId) as { user_id: number } | undefined;
  if (!existing) return { deleted: false, previousUserId: null };
  if (ownerUserId !== undefined && Number(existing.user_id) !== ownerUserId) {
    return { deleted: false, previousUserId: null };
  }
  db.prepare('DELETE FROM guest_devices WHERE id = ?').run(deviceId);
  return { deleted: true, previousUserId: Number(existing.user_id) };
}

export function readHostBindingConfig(
  db: DatabaseSync,
  masterKey: Buffer,
): HostBindingConfig | null {
  const raw = getSetting(db, 'host_binding_json');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<HostBindingConfig>;
    let pairToken = '';
    const enc = getSetting(db, 'host_pair_token_enc');
    if (enc) {
      try {
        pairToken = decryptSecret(enc, masterKey);
      } catch {
        pairToken = '';
      }
    }
    const endpoints = Array.isArray(parsed.endpoints)
      ? parsed.endpoints.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    return {
      hostName: String(parsed.hostName || '').trim(),
      publicKey: String(parsed.publicKey || '').trim(),
      pairToken,
      endpoints,
      zerotierNetworkId: String(parsed.zerotierNetworkId || '').trim().toLowerCase(),
      updatedAt: Number(parsed.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

export function saveHostBindingConfig(
  db: DatabaseSync,
  masterKey: Buffer,
  patch: Partial<HostBindingConfig>,
): HostBindingConfig {
  const current = readHostBindingConfig(db, masterKey) || {
    hostName: '',
    publicKey: '',
    pairToken: '',
    endpoints: [],
    zerotierNetworkId: '',
    updatedAt: 0,
  };
  const now = Date.now();
  const nextHostName = patch.hostName !== undefined ? String(patch.hostName || '').trim() : current.hostName;
  const nextPublicKey = patch.publicKey !== undefined ? String(patch.publicKey || '').trim() : current.publicKey;
  const nextEndpoints = Array.isArray(patch.endpoints)
    ? Array.from(new Set(patch.endpoints.map((s) => String(s || '').trim().replace(/\/+$/, '')).filter(Boolean)))
    : current.endpoints;
  const nextZt = patch.zerotierNetworkId !== undefined
    ? String(patch.zerotierNetworkId || '').trim().toLowerCase()
    : current.zerotierNetworkId;
  const nextPairToken = typeof patch.pairToken === 'string' && patch.pairToken.trim()
    ? patch.pairToken.trim()
    : current.pairToken;

  setSetting(
    db,
    'host_binding_json',
    JSON.stringify({
      hostName: nextHostName,
      publicKey: nextPublicKey,
      endpoints: nextEndpoints,
      zerotierNetworkId: nextZt,
      updatedAt: now,
    }),
  );
  if (nextPairToken) {
    setSetting(db, 'host_pair_token_enc', encryptSecret(nextPairToken, masterKey));
  }
  return {
    hostName: nextHostName,
    publicKey: nextPublicKey,
    pairToken: nextPairToken,
    endpoints: nextEndpoints,
    zerotierNetworkId: nextZt,
    updatedAt: now,
  };
}


// ---------------------------------------------------------------------------
// Admin nodes (multiple machines logged into the single admin account)
// ---------------------------------------------------------------------------

function httpError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

function mapAdminNodeRow(row: DbAdminNodeRecord, now = Date.now()): AdminNodeInfo {
  let endpoints: string[] = [];
  try {
    const parsed = JSON.parse(row.endpoints_json || '[]');
    if (Array.isArray(parsed)) {
      endpoints = parsed.map((x) => String(x || '').trim()).filter(Boolean);
    }
  } catch {
    endpoints = [];
  }
  const lastSeenAt = Number(row.last_seen_at) || 0;
  return {
    id: row.id,
    nodeName: row.node_name || row.hostname || row.id,
    hostname: row.hostname || '',
    os: row.os || '',
    sshUser: row.ssh_user || '',
    sshPort: Number(row.ssh_port) || 22,
    primaryIp: row.primary_ip || '',
    fallbackIp: row.fallback_ip || '',
    zerotierIp: row.zerotier_ip || '',
    zerotierNodeId: row.zerotier_node_id || '',
    zerotierNetworkId: row.zerotier_network_id || '',
    publicKey: row.public_key || '',
    endpoints,
    online: now - lastSeenAt < ADMIN_NODE_ONLINE_MS,
    lastSeenAt,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

export const ADMIN_NODE_ONLINE_MS = 180_000;

export function listAdminNodes(db: DatabaseSync): AdminNodeInfo[] {
  const now = Date.now();
  const rows = db
    .prepare('SELECT * FROM admin_nodes ORDER BY last_seen_at DESC, created_at ASC')
    .all() as unknown as DbAdminNodeRecord[];
  return rows.map((r) => mapAdminNodeRow(r, now));
}

export function getAdminNodeById(db: DatabaseSync, nodeId: string): AdminNodeInfo | null {
  const row = db
    .prepare('SELECT * FROM admin_nodes WHERE id = ?')
    .get(nodeId) as unknown as DbAdminNodeRecord | undefined;
  return row ? mapAdminNodeRow(row) : null;
}

export interface UpsertAdminNodeInput {
  id?: string;
  nodeName?: string;
  hostname?: string;
  os?: string;
  sshUser?: string;
  sshPort?: number;
  primaryIp?: string;
  fallbackIp?: string;
  zerotierIp?: string;
  zerotierNodeId?: string;
  zerotierNetworkId?: string;
  publicKey?: string;
  endpoints?: string[];
}

export function upsertAdminNode(db: DatabaseSync, input: UpsertAdminNodeInput): AdminNodeInfo {
  const id = String(input.id || '').trim();
  if (!/^[a-zA-Z0-9._:-]{3,96}$/.test(id)) {
    throw httpError('管理员节点 ID 无效', 400);
  }
  const existing = db
    .prepare('SELECT * FROM admin_nodes WHERE id = ?')
    .get(id) as unknown as DbAdminNodeRecord | undefined;
  const now = Date.now();
  const str = (v: unknown, fallback: string) => String(v ?? fallback ?? '').trim();
  const hostname = str(input.hostname, existing?.hostname || '');
  const nodeName = str(input.nodeName, existing?.node_name || hostname || id) || hostname || id;
  const portRaw = Number(input.sshPort ?? existing?.ssh_port ?? 22);
  const sshPort = Number.isFinite(portRaw) && portRaw >= 1 && portRaw <= 65535 ? Math.floor(portRaw) : 22;
  const publicKey = str(input.publicKey, existing?.public_key || '').split(/\r?\n/)[0].trim();
  const endpoints = Array.isArray(input.endpoints)
    ? Array.from(new Set(input.endpoints.map((x) => String(x || '').trim()).filter(Boolean)))
    : (() => {
        try {
          return JSON.parse(existing?.endpoints_json || '[]') as string[];
        } catch {
          return [];
        }
      })();
  const vals = [
    nodeName,
    hostname,
    str(input.os, existing?.os || ''),
    str(input.sshUser, existing?.ssh_user || ''),
    sshPort,
    str(input.primaryIp, existing?.primary_ip || ''),
    str(input.fallbackIp, existing?.fallback_ip || ''),
    str(input.zerotierIp, existing?.zerotier_ip || ''),
    str(input.zerotierNodeId, existing?.zerotier_node_id || ''),
    str(input.zerotierNetworkId, existing?.zerotier_network_id || ''),
    publicKey,
    JSON.stringify(endpoints),
  ];
  if (existing) {
    db.prepare(
      `UPDATE admin_nodes SET node_name = ?, hostname = ?, os = ?, ssh_user = ?, ssh_port = ?,
         primary_ip = ?, fallback_ip = ?, zerotier_ip = ?, zerotier_node_id = ?, zerotier_network_id = ?,
         public_key = ?, endpoints_json = ?, last_seen_at = ?, updated_at = ?
       WHERE id = ?`,
    ).run(...(vals as [string, string, string, string, number, string, string, string, string, string, string, string]), now, now, id);
  } else {
    db.prepare(
      `INSERT INTO admin_nodes (id, node_name, hostname, os, ssh_user, ssh_port, primary_ip, fallback_ip,
         zerotier_ip, zerotier_node_id, zerotier_network_id, public_key, endpoints_json,
         last_seen_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, ...(vals as [string, string, string, string, number, string, string, string, string, string, string, string]), now, now, now);
  }
  return getAdminNodeById(db, id)!;
}

export function deleteAdminNode(db: DatabaseSync, nodeId: string): boolean {
  const info = db.prepare('DELETE FROM admin_nodes WHERE id = ?').run(nodeId);
  return Number(info.changes) > 0;
}

// ---------------------------------------------------------------------------
// Client handshake (direct host) + remote commands
// ---------------------------------------------------------------------------

export function requestClientHandshake(
  db: DatabaseSync,
  user: DbUserRecord,
  input: UpsertGuestDeviceInput & { targetAdminNodeId?: string },
  masterKey?: Buffer,
): GuestDeviceBinding {
  const targetId = String(input.targetAdminNodeId || '').trim();
  const node = targetId ? getAdminNodeById(db, targetId) : null;
  if (!node) {
    throw httpError('目标管理员主机不存在或已被移除，请刷新主机列表后重试', 404);
  }
  const prevRow = input.id
    ? (db
        .prepare(
          'SELECT host_admin_node_id, sandbox_ready, auto_approve_handshake, auto_approve_host_ids FROM guest_devices WHERE id = ?',
        )
        .get(String(input.id).trim()) as
        | {
            host_admin_node_id?: string;
            sandbox_ready?: number;
            auto_approve_handshake?: number;
            auto_approve_host_ids?: string;
          }
        | undefined)
    : undefined;
  const userAuto = Number(user.auto_approve_handshake) === 1;
  const deviceAutoFlag = Boolean(prevRow && Number(prevRow.auto_approve_handshake) === 1);
  const deviceAllowedHosts = prevRow ? parseHostIdList(prevRow.auto_approve_host_ids) : [];
  const deviceAuto = deviceAutoFlag && (deviceAllowedHosts.length === 0 || deviceAllowedHosts.includes(node.id));
  const auto = userAuto || deviceAuto;
  const keepSandbox = Boolean(
    auto && prevRow && prevRow.host_admin_node_id === node.id && Number(prevRow.sandbox_ready) === 1,
  );
  const device = upsertBoundDevice(
    db,
    user.id,
    { ...input, connected: auto, sshAuthorized: true },
    { isAdmin: false },
  );
  if (keepSandbox) {
    db.prepare(
      `UPDATE guest_devices
       SET host_admin_node_id = ?, host_admin_name = ?, handshake_status = ?,
           pending_command_json = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(node.id, node.nodeName, 'connected', Date.now(), device.id);
  } else {
    db.prepare(
      `UPDATE guest_devices
       SET host_admin_node_id = ?, host_admin_name = ?, handshake_status = ?,
           pending_command_json = NULL,
           sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
           updated_at = ?
       WHERE id = ?`,
    ).run(node.id, node.nodeName, auto ? 'connected' : 'pending', Date.now(), device.id);
  }
  return getBoundDeviceById(db, device.id, masterKey, false)!;
}

export function reviewHandshake(
  db: DatabaseSync,
  deviceId: string,
  action: 'approve' | 'reject',
  _actorAdminNodeId?: string,
  targetAdminNodeId?: string,
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(deviceId) as unknown as DbGuestDeviceRecord | undefined;
  if (!existing) return null;
  const approve = action === 'approve';
  const now = Date.now();
  if (approve) {
    const requestedTargetId = String(targetAdminNodeId || '').trim();
    if (requestedTargetId && requestedTargetId !== String(existing.host_admin_node_id || '')) {
      const targetNode = getAdminNodeById(db, requestedTargetId);
      if (!targetNode) {
        throw httpError('目标管理员主机不存在或已被移除', 404);
      }
      db.prepare(
        `UPDATE guest_devices
         SET host_admin_node_id = ?, host_admin_name = ?,
             handshake_status = 'connected', connected = 1, ssh_authorized = 1,
             sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
             updated_at = ?
         WHERE id = ?`,
      ).run(targetNode.id, targetNode.nodeName, now, deviceId);
    } else {
      db.prepare(
        `UPDATE guest_devices
         SET handshake_status = 'connected', connected = 1, ssh_authorized = 1, updated_at = ?
         WHERE id = ?`,
      ).run(now, deviceId);
    }
  } else {
    db.prepare(
      `UPDATE guest_devices
       SET handshake_status = 'rejected', connected = 0, ssh_authorized = 0,
           sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
           updated_at = ?
       WHERE id = ?`,
    ).run(now, deviceId);
  }
  return getBoundDeviceById(db, deviceId);
}

export function setDeviceAutoApprove(
  db: DatabaseSync,
  deviceId: string,
  input: {
    autoApprove: boolean;
    allowedAdminNodeIds?: string[];
    approveNow?: boolean;
    targetAdminNodeId?: string;
  },
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(deviceId) as unknown as DbGuestDeviceRecord | undefined;
  if (!existing) return null;
  const enabled = Boolean(input.autoApprove);
  const allowedIds = enabled ? parseHostIdList(input.allowedAdminNodeIds) : [];
  const allowedJson = allowedIds.length ? JSON.stringify(allowedIds) : '';
  const now = Date.now();
  db.prepare(
    `UPDATE guest_devices
     SET auto_approve_handshake = ?, auto_approve_host_ids = ?, updated_at = ?
     WHERE id = ?`,
  ).run(enabled ? 1 : 0, allowedJson, now, deviceId);

  if (enabled && input.approveNow !== false) {
    const requestedTargetId = String(input.targetAdminNodeId || '').trim();
    if (requestedTargetId) {
      const targetNode = getAdminNodeById(db, requestedTargetId);
      if (!targetNode) {
        throw httpError('目标管理员主机不存在或已被移除', 404);
      }
      const hostChanged = targetNode.id !== String(existing.host_admin_node_id || '');
      if (hostChanged) {
        db.prepare(
          `UPDATE guest_devices
           SET host_admin_node_id = ?, host_admin_name = ?,
               handshake_status = 'connected', connected = 1, ssh_authorized = 1,
               sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
               updated_at = ?
           WHERE id = ?`,
        ).run(targetNode.id, targetNode.nodeName, now, deviceId);
      } else {
        db.prepare(
          `UPDATE guest_devices
           SET handshake_status = 'connected', connected = 1, ssh_authorized = 1, updated_at = ?
           WHERE id = ?`,
        ).run(now, deviceId);
      }
    } else if (
      String(existing.handshake_status || '') === 'pending' &&
      (allowedIds.length === 0 || allowedIds.includes(String(existing.host_admin_node_id || '')))
    ) {
      db.prepare(
        `UPDATE guest_devices
         SET handshake_status = 'connected', connected = 1, ssh_authorized = 1, updated_at = ?
         WHERE id = ?`,
      ).run(now, deviceId);
    }
  }
  return getBoundDeviceById(db, deviceId);
}

export function updateDeviceSandbox(
  db: DatabaseSync,
  masterKey: Buffer,
  deviceId: string,
  input: {
    adminNodeId?: string;
    sandboxPort?: number;
    sandboxToken?: string;
    sandboxWorkspaceDir?: string;
    sandboxReady?: boolean;
  },
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(deviceId) as unknown as DbGuestDeviceRecord | undefined;
  if (!existing) return null;
  const hostId = String(existing.host_admin_node_id || '');
  if (input.adminNodeId && hostId && hostId !== input.adminNodeId) {
    throw httpError('仅限直连管理员主机更新该客机的沙箱状态', 403);
  }
  const ready = Boolean(input.sandboxReady);
  const rawPort = Number(input.sandboxPort || 0);
  const port = ready && Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535
    ? Math.floor(rawPort)
    : 0;
  const plainToken = ready ? String(input.sandboxToken || '').trim() : '';
  const tokenEnc = ready && plainToken ? encryptSecret(plainToken, masterKey) : '';
  const workspaceDir = ready ? String(input.sandboxWorkspaceDir || '').trim() : '';
  db.prepare(
    `UPDATE guest_devices
     SET sandbox_port = ?, sandbox_token_enc = ?, sandbox_workspace_dir = ?, sandbox_ready = ?, updated_at = ?
     WHERE id = ?`,
  ).run(port, tokenEnc, workspaceDir, ready && port > 0 && Boolean(tokenEnc) ? 1 : 0, Date.now(), deviceId);
  return getBoundDeviceById(db, deviceId, masterKey);
}

export function issueDeviceCommand(
  db: DatabaseSync,
  deviceId: string,
  command: GuestDeviceCommand,
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT id FROM guest_devices WHERE id = ?')
    .get(deviceId) as { id: string } | undefined;
  if (!existing) return null;
  db.prepare('UPDATE guest_devices SET pending_command_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(command),
    Date.now(),
    deviceId,
  );
  return getBoundDeviceById(db, deviceId);
}

export function ackDeviceCommand(
  db: DatabaseSync,
  deviceId: string,
  ownerUserId: number,
  result: { commandId: string; status: 'applied' | 'failed'; hostAdminNodeId?: string },
): GuestDeviceBinding | null {
  const existing = db
    .prepare('SELECT * FROM guest_devices WHERE id = ?')
    .get(deviceId) as unknown as DbGuestDeviceRecord | undefined;
  if (!existing || Number(existing.user_id) !== ownerUserId) return null;
  let pending: GuestDeviceCommand | null = null;
  if (existing.pending_command_json) {
    try {
      pending = JSON.parse(existing.pending_command_json) as GuestDeviceCommand;
    } catch {
      pending = null;
    }
  }
  if (pending && result.commandId && pending.id !== result.commandId) {
    return getBoundDeviceById(db, deviceId, undefined, false);
  }
  const now = Date.now();
  if (result.status === 'applied' && pending) {
    if (pending.type === 'switch_host') {
      const node = getAdminNodeById(db, String(result.hostAdminNodeId || pending.targetAdminNodeId || ''));
      db.prepare(
        `UPDATE guest_devices
         SET host_admin_node_id = ?, host_admin_name = ?, handshake_status = 'connected',
             connected = 1, ssh_authorized = 1, pending_command_json = NULL,
             sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
             updated_at = ?
         WHERE id = ?`,
      ).run(node?.id || pending.targetAdminNodeId || '', node?.nodeName || pending.targetAdminName || '', now, deviceId);
    } else {
      db.prepare(
        `UPDATE guest_devices
         SET host_admin_node_id = '', host_admin_name = '', handshake_status = 'disconnected',
             connected = 0, ssh_authorized = 0, pending_command_json = NULL,
             sandbox_port = 0, sandbox_token_enc = '', sandbox_workspace_dir = '', sandbox_ready = 0,
             updated_at = ?
         WHERE id = ?`,
      ).run(now, deviceId);
    }
  } else {
    db.prepare('UPDATE guest_devices SET pending_command_json = NULL, updated_at = ? WHERE id = ?').run(now, deviceId);
  }
  return getBoundDeviceById(db, deviceId, undefined, false);
}
