const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('EditorPreload', {
  isInitiallyFullscreen: () => ipcRenderer.sendSync('is-initially-fullscreen'),
  getInitialFile: () => ipcRenderer.invoke('get-initial-file'),
  getFile: (id) => ipcRenderer.invoke('get-file', id),
  loadScratchProject: (projectId) => ipcRenderer.invoke('load-scratch-project', projectId),
  isNativeCoreAvailable: () => ipcRenderer.sendSync('is-native-core-available'),
  loadSb3Fast: (id) => ipcRenderer.invoke('load-sb3-fast', id),
  saveSb3Fast: (id, projectJson, assets) => ipcRenderer.invoke('save-sb3-fast', id, projectJson, assets),
  decodeCostumesFast: (assets) => ipcRenderer.invoke('decode-costumes-fast', assets),
  decodeCachedCostumesFast: (requests) => ipcRenderer.invoke('decode-cached-costumes-fast', requests),
  decodeSoundsFast: (assets) => ipcRenderer.invoke('decode-sounds-fast', assets),
  decodeCachedSoundsFast: (requests) => ipcRenderer.invoke('decode-cached-sounds-fast', requests),
  buildBlocksXmlFast: (blocksJson, scripts, commentsJson) => ipcRenderer.invoke('build-blocks-xml-fast', blocksJson, scripts, commentsJson),
  clearCachedAssets: () => ipcRenderer.invoke('clear-cached-assets'),
  openedFile: (id) => ipcRenderer.invoke('opened-file', id),
  closedFile: () => ipcRenderer.invoke('closed-file'),
  dropPermissions: () => ipcRenderer.invoke('drop-permissions'),
  showSaveFilePicker: (suggestedName) => ipcRenderer.invoke('show-save-file-picker', suggestedName),
  showOpenFilePicker: () => ipcRenderer.invoke('show-open-file-picker'),
  setLocale: (locale) => ipcRenderer.sendSync('set-locale', locale),
  setChanged: (changed) => ipcRenderer.invoke('set-changed', changed),
  openNewWindow: () => ipcRenderer.invoke('open-new-window'),
  openAddonSettings: (search) => ipcRenderer.invoke('open-addon-settings', search),
  openPackager: () => ipcRenderer.invoke('open-packager'),
  openDesktopSettings: () => ipcRenderer.invoke('open-desktop-settings'),
  openPrivacy: () => ipcRenderer.invoke('open-privacy'),
  openAbout: () => ipcRenderer.invoke('open-about'),
  getPreferredMediaDevices: () => ipcRenderer.invoke('get-preferred-media-devices'),
  getAdvancedCustomizations: () => ipcRenderer.invoke('get-advanced-customizations'),
  setExportForPackager: (callback) => {
    exportForPackager = callback;
  },
  setIsFullScreen: (isFullScreen) => ipcRenderer.invoke('set-is-full-screen', isFullScreen),
  getOfflineLibraryStatus: () => ipcRenderer.invoke('offline-library:status'),
  startOfflineLibraryDownload: () => ipcRenderer.invoke('offline-library:download'),
  cancelOfflineLibraryDownload: () => ipcRenderer.invoke('offline-library:cancel'),
  removeOfflineLibrary: () => ipcRenderer.invoke('offline-library:remove'),
  onOfflineLibraryProgress: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('offline-library:progress', listener);
    return () => ipcRenderer.removeListener('offline-library:progress', listener);
  }
});

let exportForPackager = () => Promise.reject(new Error('exportForPackager missing'));

ipcRenderer.on('export-project-to-port', (e) => {
  const port = e.ports[0];
  exportForPackager()
    .then(({data, name}) => {
      port.postMessage({ data, name });
    })
    .catch((error) => {
      console.error(error);
      port.postMessage({ error: true });
    });
});

window.addEventListener('message', (e) => {
  if (e.source === window) {
    const data = e.data;
    if (data && typeof data.ipcStartWriteStream === 'string') {
      ipcRenderer.postMessage('start-write-stream', data.ipcStartWriteStream, e.ports);
    }
  }
});

ipcRenderer.on('enumerate-media-devices', (e) => {
  navigator.mediaDevices.enumerateDevices()
    .then((devices) => {
      e.sender.send('enumerated-media-devices', {
        devices: devices.map((device) => ({
          deviceId: device.deviceId,
          kind: device.kind,
          label: device.label
        }))
      });
    })
    .catch((error) => {
      console.error(error);
      e.sender.send('enumerated-media-devices', {
        error: `${error}`
      });
    });
});

contextBridge.exposeInMainWorld('PromptsPreload', {
  alert: (message) => ipcRenderer.sendSync('alert', message),
  confirm: (message) => ipcRenderer.sendSync('confirm', message),
});

// In some Linux environments, people may try to drag & drop files that we don't have access to.
// Remove when https://github.com/electron/electron/issues/30650 is fixed.
if (navigator.userAgent.includes('Linux')) {
  document.addEventListener('drop', (e) => {
    if (e.isTrusted) {
      for (const file of e.dataTransfer.files) {
        // Using webUtils is safe as we don't have a legacy build for Linux
        const {webUtils} = require('electron');
        const path = webUtils.getPathForFile(file);
        ipcRenderer.invoke('check-drag-and-drop-path', path);
      }
    }
  }, {
    capture: true
  });
}
