(() => {
  const { contextBridge, ipcRenderer } = require('electron')
  contextBridge.exposeInMainWorld('extensionManager', {
    list: () => ipcRenderer.invoke('extensions:list'),
    install: kind => ipcRenderer.invoke('extensions:install', kind),
    setEnabled: (id, enabled) => ipcRenderer.invoke('extensions:set-enabled', { id, enabled }),
    remove: id => ipcRenderer.invoke('extensions:remove', id),
    open: (id, type) => ipcRenderer.invoke('extensions:open', { id, type }),
    onChanged: callback => {
      const listener = () => callback()
      ipcRenderer.on('extensions:changed', listener)
      return () => ipcRenderer.removeListener('extensions:changed', listener)
    }
  })
})()
