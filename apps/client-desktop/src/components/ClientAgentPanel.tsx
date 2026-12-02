import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  formatDateTime,
  type AdminNodeInfo,
  type ClientProfile,
  type GuestDeviceBinding,
} from '@sandrobina/shared';
import type { ClientTunnelStatus, GuestLocalStatus } from '../types';
import type { ToastItem } from './ToastRegion';

interface ClientAgentPanelProps {
  profile: ClientProfile;
  localStatus: GuestLocalStatus | null;
  tunnelStatus: ClientTunnelStatus | null;
  onTunnelChange: (next: ClientTunnelStatus) => void;
  onGoHandshake: () => void;
  onRefreshProfile: () => Promise<void>;
  notify: (message: string, tone?: ToastItem['tone']) => void;
}

export function ClientAgentPanel({
  profile,
  localStatus,
  tunnelStatus,
  onTunnelChange,
  onGoHandshake,
  onRefreshProfile,
  notify,
}: ClientAgentPanelProps) {
  const [connecting, setConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [autoAttemptedKey, setAutoAttemptedKey] = useState('');

  const currentBound: GuestDeviceBinding | null = useMemo(
    () =>
      (profile.boundDevices ?? []).find((d) => localStatus && d.id === localStatus.deviceId) ??
      null,
    [localStatus, profile.boundDevices],
  );

  const directHost: AdminNodeInfo | null = useMemo(() => {
    if (!currentBound?.hostAdminNodeId) return null;
    return (profile.adminNodes ?? []).find((n) => n.id === currentBound.hostAdminNodeId) ?? null;
  }, [currentBound?.hostAdminNodeId, profile.adminNodes]);

  const sandboxReady = Boolean(
    currentBound?.connected &&
      currentBound.handshakeStatus === 'connected' &&
      currentBound.sandboxReady &&
      currentBound.sandboxPort &&
      currentBound.sandboxToken &&
      directHost,
  );

  const handleConnect = useCallback(
    async (silent = false) => {
      if (!window.desktopBridge?.connectTunnel) {
        if (!silent) notify('请在 smac 客户端桌面应用内连接受限 SSH 隧道', 'error');
        return;
      }
      if (!directHost || !currentBound?.sandboxPort || !currentBound?.sandboxToken) {
        if (!silent) notify('目标管理员主机沙箱尚未就绪，请稍候或刷新状态', 'error');
        return;
      }
      setConnecting(true);
      try {
        const st = await window.desktopBridge.connectTunnel({
          hostNode: directHost,
          sandboxPort: currentBound.sandboxPort,
          sandboxToken: currentBound.sandboxToken,
          sandboxWorkspaceDir: currentBound.sandboxWorkspaceDir || undefined,
        });
        onTunnelChange(st);
        if (!silent) {
          notify(`已建立到「${directHost.nodeName}」的受限 SSH 隧道，工作区同步已启动`, 'success');
        }
      } catch (err) {
        if (!silent) {
          notify(err instanceof Error ? err.message : '连接远程 Agent 隧道失败', 'error');
        }
      } finally {
        setConnecting(false);
      }
    },
    [currentBound, directHost, notify, onTunnelChange],
  );

  const handleDisconnect = useCallback(async () => {
    if (!window.desktopBridge?.disconnectTunnel) return;
    const st = await window.desktopBridge.disconnectTunnel();
    onTunnelChange(st);
    notify('已断开远程 Agent 受限隧道', 'info');
  }, [notify, onTunnelChange]);

  const handleSyncNow = useCallback(async () => {
    if (!window.desktopBridge?.syncWorkspaceNow) return;
    setSyncing(true);
    try {
      const st = await window.desktopBridge.syncWorkspaceNow();
      onTunnelChange(st);
      if (st.syncStats.lastError) {
        notify(`同步出错：${st.syncStats.lastError}`, 'error');
      } else {
        notify(
          `同步完成：共 ${st.syncStats.fileCount} 个文件（↑${st.syncStats.uploaded} ↓${st.syncStats.downloaded}）`,
          'success',
        );
      }
    } finally {
      setSyncing(false);
    }
  }, [notify, onTunnelChange]);

  const handleOpenWorkspace = useCallback(async () => {
    if (!window.desktopBridge?.openWorkspaceDir) return;
    try {
      const dir = await window.desktopBridge.openWorkspaceDir();
      notify(`已打开固定工作目录：${dir}`, 'info');
    } catch (err) {
      notify(err instanceof Error ? err.message : '打开工作目录失败', 'error');
    }
  }, [notify]);

  const handleOpenPopup = useCallback(async () => {
    if (!tunnelStatus?.agentUrl || !window.desktopBridge?.openAgentPopup) return;
    try {
      await window.desktopBridge.openAgentPopup(tunnelStatus.agentUrl);
    } catch (err) {
      notify(err instanceof Error ? err.message : '打开独立窗口失败', 'error');
    }
  }, [notify, tunnelStatus?.agentUrl]);

  // Auto-connect once when entering the Agent tab with a ready host sandbox
  useEffect(() => {
    if (!sandboxReady || !directHost || !currentBound) return;
    const key = `${directHost.id}:${currentBound.sandboxPort}`;
    if (tunnelStatus?.connected && tunnelStatus.hostAdminNodeId === directHost.id) return;
    if (connecting || autoAttemptedKey === key) return;
    setAutoAttemptedKey(key);
    void handleConnect(true);
  }, [
    autoAttemptedKey,
    connecting,
    currentBound,
    directHost,
    handleConnect,
    sandboxReady,
    tunnelStatus?.connected,
    tunnelStatus?.hostAdminNodeId,
  ]);

  const isConnected = Boolean(tunnelStatus?.connected && tunnelStatus.agentUrl);
  const localDir = tunnelStatus?.workspaceDir || localStatus?.workspaceDir || '~/smac-workspace';
  const remoteDir =
    currentBound?.sandboxWorkspaceDir || `~/smac-guests/${profile.user.username}`;
  const allowHostSubs = Boolean(profile.user.allowHostSubscriptions);

  return (
    <div className="client-agent-shell">
      <div className="client-agent-bar">
        <div className="client-agent-bar-left">
          <div className="client-agent-pills">
            <span className={`badge ${isConnected ? 'badge--ok' : sandboxReady ? 'badge--warn' : ''}`}>
              {isConnected
                ? `受限隧道已连 · ${tunnelStatus?.connectedIp || ''}`
                : connecting
                  ? '正在建立受限隧道…'
                  : sandboxReady
                    ? '主机沙箱就绪'
                    : '未连接沙箱'}
            </span>
            {directHost && (
              <span className="badge badge--accent">★ 主机 {directHost.nodeName}</span>
            )}
            <span className={`badge ${allowHostSubs ? 'badge--warn' : 'badge--ok'}`}>
              {allowHostSubs ? '默认云端 API · 允许主机订阅' : '默认绑定云端分发 API'}
            </span>
          </div>

          <div className="client-agent-sync-meta mono">
            <span>本机固定目录：{localDir}</span>
            <span aria-hidden="true">⇄</span>
            <span>主机隔离根目录：{remoteDir}</span>
            {isConnected && tunnelStatus && (
              <span>
                · {tunnelStatus.syncStats.fileCount} 文件
                {tunnelStatus.lastSyncAt
                  ? ` · 上次同步 ${formatDateTime(tunnelStatus.lastSyncAt)}`
                  : ''}
                {tunnelStatus.syncStats.lastError
                  ? ` · 同步异常：${tunnelStatus.syncStats.lastError}`
                  : ''}
              </span>
            )}
          </div>
        </div>

        <div className="client-agent-bar-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleOpenWorkspace()}
          >
            打开工作目录
          </button>
          {isConnected && (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={syncing || tunnelStatus?.syncing}
                onClick={() => void handleSyncNow()}
              >
                {syncing || tunnelStatus?.syncing ? '同步中…' : '立即同步'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleOpenPopup()}
              >
                独立窗口打开
              </button>
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => void handleDisconnect()}
              >
                断开隧道
              </button>
            </>
          )}
          {!isConnected && sandboxReady && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={connecting}
              onClick={() => void handleConnect(false)}
            >
              {connecting ? '连接中…' : '连接远程 Agent'}
            </button>
          )}
          {!sandboxReady && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void onRefreshProfile()}
            >
              刷新沙箱状态
            </button>
          )}
        </div>
      </div>

      {isConnected && tunnelStatus?.agentUrl ? (
        <div className="client-agent-frame-wrap">
          <iframe
            key={tunnelStatus.agentUrl}
            src={tunnelStatus.agentUrl}
            className="client-agent-frame"
            title="smac 远程 Agent 工作台"
          />
        </div>
      ) : (
        <section className="card client-agent-empty">
          <h2>远程 Agent 沙箱工作台（与主机端同款）</h2>
          {!currentBound || !directHost ? (
            <>
              <p>
                本机尚未与任何管理员主机建立握手连接。请先前往「主机握手与设备」选择一台在线管理员主机发起握手，批准后将自动在主机端创建专属隔离目录{' '}
                <code>{remoteDir}</code>，并与本机固定目录 <code>{localDir}</code> 自动双向同步。
              </p>
              <div className="row-actions">
                <button type="button" className="btn btn-primary" onClick={onGoHandshake}>
                  前往选择管理员主机并握手
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void handleOpenWorkspace()}
                >
                  先打开本机工作目录
                </button>
              </div>
            </>
          ) : currentBound.handshakeStatus === 'pending' ? (
            <>
              <p>
                握手请求已发送至管理员主机「<strong>{directHost.nodeName}</strong>
                」，等待管理员在管理端点击「批准接入」。批准后主机将自动拉起该账号的专属沙箱与受限 SSH 隧道。
              </p>
              <button type="button" className="btn" onClick={() => void onRefreshProfile()}>
                刷新审批状态
              </button>
            </>
          ) : !sandboxReady ? (
            <>
              <p>
                已直连管理员主机「<strong>{directHost.nodeName}</strong>
                」，正在等待主机端初始化该账号的隔离沙箱（若主机刚更新或尚未收到本机客户端 SSH 公钥，可在「主机握手与设备」重新点击一次握手以立即同步公钥）。
              </p>
              <div className="row-actions">
                <button type="button" className="btn btn-primary" onClick={() => void onRefreshProfile()}>
                  刷新沙箱状态
                </button>
                <button type="button" className="btn" onClick={onGoHandshake}>
                  返回握手页重新同步公钥
                </button>
              </div>
            </>
          ) : (
            <>
              <p>
                管理员主机「<strong>{directHost.nodeName}</strong>」的专属沙箱已就绪（固定根目录{' '}
                <code>{remoteDir}</code>，默认绑定当前账号的云端分发 API，严禁越权访问根目录外任何文件）。
              </p>
              {tunnelStatus?.error && (
                <div className="form-error" role="alert" style={{ maxWidth: '640px' }}>
                  {tunnelStatus.error}
                </div>
              )}
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={connecting}
                  onClick={() => void handleConnect(false)}
                >
                  {connecting ? '正在通过受限 SSH 隧道连接…' : '建立受限 SSH 隧道并进入 Agent'}
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
