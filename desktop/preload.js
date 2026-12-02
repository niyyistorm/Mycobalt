const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('myCobaltDesktop', {
  isDesktop: true,
  downloadUrl: (url, filename) => {
    ipcRenderer.send('cobalt-download-url', { url, filename });
  },
  pickDownloadFolder: () => ipcRenderer.invoke('cobalt-pick-folder'),
  saveToFolder: (payload) => ipcRenderer.invoke('cobalt-save-to-folder', payload),
  cancelFolderDownload: (taskId) => {
    ipcRenderer.send('cobalt-cancel-folder-download', taskId);
  },
  openFolder: (filePath) => {
    ipcRenderer.send('cobalt-show-in-folder', filePath);
  },
  checkFilesExist: (filePaths) => ipcRenderer.invoke('cobalt-check-files-exist', filePaths),
  deleteFiles: (filePaths) => ipcRenderer.invoke('cobalt-delete-files', filePaths),
  getAppInfo: () => ipcRenderer.invoke('cobalt-get-app-info'),
  getDownloadPrefs: () => ipcRenderer.invoke('cobalt-get-download-prefs'),
  pickDefaultDownloadFolder: () => ipcRenderer.invoke('cobalt-pick-default-folder'),
  setAlwaysAskFolder: (alwaysAsk) => ipcRenderer.invoke('cobalt-set-always-ask-folder', alwaysAsk),
  clearDefaultDownloadFolder: () => ipcRenderer.invoke('cobalt-clear-default-folder'),
  onDownloadProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('cobalt-download-progress', listener);
    return () => ipcRenderer.removeListener('cobalt-download-progress', listener);
  },
});
