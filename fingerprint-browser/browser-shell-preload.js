const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('browserShell', {
  state: () => ipcRenderer.invoke('tabs:list').then(res => res?.data || res),
  create: () => ipcRenderer.invoke('tabs:ordinary'),
  select: id => ipcRenderer.invoke('tabs:select', id),
  close: id => ipcRenderer.invoke('tabs:close', id),
  reorder: payload => ipcRenderer.invoke('tabs:reorder', payload),
  home: () => ipcRenderer.invoke('tabs:dashboard'),
  navigate: payload => ipcRenderer.invoke('tabs:navigate', payload),
  windowAction: action => ipcRenderer.invoke('window:action', action),
  devtools: id => ipcRenderer.invoke('tabs:devtools', id),
  saveAuth: id => ipcRenderer.invoke('tabs:save-auth', id),
  extensionToolbar: () => ipcRenderer.invoke('extensions:toolbar'),
  openExtensionPopup: input => ipcRenderer.invoke('extensions:popup', input),
  closeExtensionPopup: () => ipcRenderer.invoke('extensions:close-popup'),
  onExtensionsChanged: callback => { const listener = () => callback(); ipcRenderer.on('extensions:changed', listener); return () => ipcRenderer.removeListener('extensions:changed', listener) },
  onState: callback => { const listener = (_event, state) => callback(state?.data || state); ipcRenderer.on('tabs:changed', listener); return () => ipcRenderer.removeListener('tabs:changed', listener) },
  onFocusAddress: callback => { const listener = () => callback(); ipcRenderer.on('shell:focus-address', listener); return () => ipcRenderer.removeListener('shell:focus-address', listener) }
})
