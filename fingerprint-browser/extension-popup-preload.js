(() => {
  const { ipcRenderer } = require('electron')
  window.addEventListener('pointerdown', () => ipcRenderer.send('extensions:dismiss-popup'), true)
  window.addEventListener('keydown', event => { if (event.key === 'Escape') ipcRenderer.send('extensions:dismiss-popup') }, true)
})()
