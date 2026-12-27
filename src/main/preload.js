const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getDroppedFilePath: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch (_) {
      return file?.path || '';
    }
  },
  // Window controls
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximizeWindow: () => ipcRenderer.invoke('window:toggleMaximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  isWindowMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  // Dialogs
  selectExe: () => ipcRenderer.invoke('dialog:selectExe'),
  selectFolder: () => ipcRenderer.invoke('dialog:selectFolder'),
  selectImage: () => ipcRenderer.invoke('dialog:selectImage'),
  selectJson: () => ipcRenderer.invoke('dialog:selectJson'),
  saveJson: (defaultName, jsonObj) => ipcRenderer.invoke('dialog:saveJson', defaultName, jsonObj),

  // Library CRUD
  listGames: () => ipcRenderer.invoke('games:list'),
  getRunningGames: () => ipcRenderer.invoke('games:running'),
  addGame: (data) => ipcRenderer.invoke('games:add', data),
  updateGame: (id, patch) => ipcRenderer.invoke('games:update', id, patch),
  deleteGame: (id) => ipcRenderer.invoke('games:delete', id),
  toggleFavorite: (id) => ipcRenderer.invoke('games:toggleFavorite', id),
  setCustomArtwork: (id, filePath, kind) => ipcRenderer.invoke('games:setArtwork', id, filePath, kind),

  // Launch & OS integration
  launchGame: (id) => ipcRenderer.invoke('games:launch', id),
  openGameFolder: (id) => ipcRenderer.invoke('games:openFolder', id),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // Scanner
  scanFolder: (folderPath) => ipcRenderer.invoke('scanner:scan', folderPath),
  importScannedGames: (items, autoScrape) => ipcRenderer.invoke('scanner:import', items, autoScrape),

  // Multi-source Scraper & JSON Metadata
  searchSteam: (query) => ipcRenderer.invoke('scraper:search', query),
  searchSource: (source, query) => ipcRenderer.invoke('scraper:searchSource', source, query),
  applySteamMatch: (gameId, appId) => ipcRenderer.invoke('scraper:apply', gameId, appId),
  applySourceMatch: (source, gameId, externalId, extra) =>
    ipcRenderer.invoke('scraper:applySource', source, gameId, externalId, extra),
  applyJsonMetadata: (gameId, jsonText) => ipcRenderer.invoke('scraper:applyJson', gameId, jsonText),
  exportGameJson: (gameId) => ipcRenderer.invoke('scraper:exportJson', gameId),
  autoScrapeOne: (gameId, query) => ipcRenderer.invoke('scraper:autoOne', gameId, query),
  batchScrapeUnscraped: (gameIds) => ipcRenderer.invoke('scraper:batch', gameIds),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),

  // Cloud Sync (Soft Router)
  checkCloudStatus: (serverUrl) => ipcRenderer.invoke('cloud:status', serverUrl),
  pushCloudScrapes: (options) => ipcRenderer.invoke('cloud:push', options),
  pullCloudScrapes: (options) => ipcRenderer.invoke('cloud:pull', options),

  // Events from main process
  onCloudProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('cloud:progress', listener);
    return () => ipcRenderer.removeListener('cloud:progress', listener);
  },
  onGameStatus: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('game:status', listener);
    return () => ipcRenderer.removeListener('game:status', listener);
  },
  onScrapeProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('scraper:progress', listener);
    return () => ipcRenderer.removeListener('scraper:progress', listener);
  },
  onWindowState: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('window:state', listener);
    return () => ipcRenderer.removeListener('window:state', listener);
  }
});
