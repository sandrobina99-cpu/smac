import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('desktopBridge', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch: Record<string, unknown>) =>
    ipcRenderer.invoke('config:set', patch),
  copyText: (text: string) => ipcRenderer.invoke('clipboard:writeText', text),
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateProgress: (cb: (p: { received: number; total: number }) => void) => {
    const listener = (_e: unknown, p: { received: number; total: number }) => cb(p);
    ipcRenderer.on('update:progress', listener);
    return () => ipcRenderer.removeListener('update:progress', listener);
  },
  detectAgents: (baseUrl: string) => ipcRenderer.invoke('agents:detect', baseUrl),
  applyAgent: (id: string, input: unknown) => ipcRenderer.invoke('agents:apply', id, input),
  restoreAgent: (id: string) => ipcRenderer.invoke('agents:restore', id),
  revealAgent: (id: string) => ipcRenderer.invoke('agents:reveal', id),
  getGuestStatus: (hostPublicKey?: string) =>
    ipcRenderer.invoke('guest:status', hostPublicKey),
  connectGuestHost: (hostBinding: unknown, deviceName?: string) =>
    ipcRenderer.invoke('guest:connect', hostBinding, deviceName),
  connectGuestAdminNode: (adminNode: unknown, deviceName?: string) =>
    ipcRenderer.invoke('guest:connect-node', adminNode, deviceName),
  disconnectGuestHost: (hostPublicKey?: string) =>
    ipcRenderer.invoke('guest:disconnect', hostPublicKey),
  connectTunnel: (input: unknown) => ipcRenderer.invoke('tunnel:connect', input),
  disconnectTunnel: () => ipcRenderer.invoke('tunnel:disconnect'),
  getTunnelStatus: () => ipcRenderer.invoke('tunnel:status'),
  syncWorkspaceNow: () => ipcRenderer.invoke('tunnel:sync-now'),
  openWorkspaceDir: () => ipcRenderer.invoke('workspace:open'),
  openAgentPopup: (agentUrl: string) => ipcRenderer.invoke('agent:open-popup', agentUrl),
});
