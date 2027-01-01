const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { spawn, execFile } = require('child_process');

const { LibraryStore } = require('./store');
const { scanGamesDirectory, cleanGameName } = require('./scanner');
const {
  searchSteam,
  searchBySource,
  applyBySource,
  scrapeAndDownloadForGame,
  autoScrapeGame,
  applyMetadataJsonForGame,
  buildExportJson
} = require('./scraper');
const {
  checkCloudStatus,
  pushScrapedToCloud,
  pullMatchingFromCloud
} = require('./cloudSync');
const { GamepadHotkeyWatcher } = require('./gamepadHotkey');

// Register privileged media:// scheme for local cached artwork
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true
    }
  }
]);

let mainWindow = null;
let tray = null;
let hotkeyWatcher = null;
let isQuitting = false;
let store = null;
const runningInstances = new Map(); // `${gameId}::${instanceId}` -> { gameId, instanceId, pid, startedAt }
let isBatchScraping = false;

// Ensure single instance: launching a second time focuses the existing window
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    bringWindowToFront(false);
  });
}

function bringWindowToFront(fromGamepad = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  // Brief always-on-top pulse reliably overcomes Windows foreground focus lock
  try {
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.moveTop();
    mainWindow.focus();
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(false);
      }
    }, 200);
  } catch (_) {
    mainWindow.focus();
  }
  if (fromGamepad) {
    sendToRenderer('window:summoned', { source: 'gamepad' });
  }
}

function createTrayIcon() {
  // Crisp 16x16 indigo-blue gamepad badge PNG encoded inline (zero external asset dependency)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#4b83ff"/><stop offset="100%" stop-color="#8358ff"/></linearGradient></defs>
    <rect x="2" y="2" width="28" height="28" rx="8" fill="url(#g)"/>
    <rect x="6" y="10" width="20" height="12" rx="5" fill="none" stroke="#fff" stroke-width="2.2"/>
    <path d="M10 16h4M12 14v4" stroke="#fff" stroke-width="2" stroke-linecap="round"/>
    <circle cx="20" cy="15" r="1.3" fill="#fff"/>
    <circle cx="22.5" cy="17.5" r="1.3" fill="#fff"/>
  </svg>`;
  const img = nativeImage.createFromDataURL('data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'));
  return img.resize({ width: 16, height: 16 });
}

function setupTray() {
  if (tray) return;
  try {
    tray = new Tray(createTrayIcon());
    tray.setToolTip('GameVault · 单机游戏海报墙（双击显示 / 手柄组合键呼出）');
    const menu = Menu.buildFromTemplate([
      { label: '显示 GameVault 前台', click: () => bringWindowToFront(false) },
      { type: 'separator' },
      {
        label: '彻底退出',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => bringWindowToFront(false));
    tray.on('double-click', () => bringWindowToFront(false));
  } catch (err) {
    console.warn('[Tray] Failed to create tray icon:', err.message);
  }
}

function getRunningSnapshot() {
  const map = {};
  for (const info of runningInstances.values()) {
    if (!map[info.gameId]) map[info.gameId] = [];
    map[info.gameId].push(info.instanceId);
  }
  return map;
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function runTaskkill(args) {
  return new Promise((resolve) => {
    execFile('taskkill.exe', args, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim()
      });
    });
  });
}

const PROTECTED_EXE_NAMES = new Set([
  'explorer.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe',
  'conhost.exe', 'svchost.exe', 'system', 'winlogon.exe', 'csrss.exe', 'electron.exe', 'gamevault.exe'
]);

function recordSessionPlaytimeAndClear(runKey) {
  const session = runningInstances.get(runKey);
  if (!session) return null;
  runningInstances.delete(runKey);
  const elapsedSec = Math.max(0, Math.round((Date.now() - session.startedAt) / 1000));
  const raw = store.getRawGameById(session.gameId);
  if (raw && elapsedSec >= 3) {
    return store.updateGame(session.gameId, {
      playTimeSeconds: (raw.playTimeSeconds || 0) + elapsedSec
    });
  }
  return store.getGameById(session.gameId);
}

function parseLaunchArgs(argsStr) {
  if (!argsStr || !argsStr.trim()) return [];
  const matches = argsStr.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  return matches.map((s) => s.replace(/^"|"$/g, ''));
}

async function extractExeIcon(gameId, exePath) {
  if (!exePath || !fs.existsSync(exePath)) return null;
  try {
    const icon = await app.getFileIcon(exePath, { size: 'large' });
    if (!icon || icon.isEmpty()) return null;
    const png = icon.toPNG();
    if (!png || png.length === 0) return null;
    const dir = store.getArtworkDir(gameId);
    const dest = path.join(dir, 'icon.png');
    fs.writeFileSync(dest, png);
    return `${gameId}/icon.png`;
  } catch (err) {
    console.warn('[Icon] Failed to extract exe icon:', err.message);
    return null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    backgroundColor: '#090b10',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('maximize', () => sendToRenderer('window:state', { maximized: true }));
  mainWindow.on('unmaximize', () => sendToRenderer('window:state', { maximized: false }));

  mainWindow.on('close', (event) => {
    const settings = store?.getSettings?.() || {};
    if (!isQuitting && settings.minimizeToTrayOnClose) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function registerIpcHandlers() {
  // Window controls
  ipcMain.handle('window:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });
  ipcMain.handle('window:toggleMaximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('window:close', () => {
    if (mainWindow) mainWindow.close();
  });
  ipcMain.handle('window:isMaximized', () => {
    return mainWindow ? mainWindow.isMaximized() : false;
  });

  // File & folder dialogs
  ipcMain.handle('dialog:selectExe', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择游戏启动程序 (.exe)',
      properties: ['openFile'],
      filters: [
        { name: '可执行文件', extensions: ['exe', 'bat', 'lnk'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths.length) return null;
    const exePath = res.filePaths[0];
    const folderName = path.basename(path.dirname(exePath));
    const fileName = path.basename(exePath, path.extname(exePath));
    const suggestedTitle = cleanGameName(folderName.length > 2 ? folderName : fileName);
    return { exePath, suggestedTitle, installDir: path.dirname(exePath) };
  });

  ipcMain.handle('dialog:selectFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择游戏存放目录（自动扫描子文件夹内的游戏）',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('dialog:selectImage', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择图片',
      properties: ['openFile'],
      filters: [{ name: '图片文件', extensions: ['jpg', 'jpeg', 'png', 'webp'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('dialog:selectJson', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择刮削元数据 JSON 文件',
      properties: ['openFile'],
      filters: [{ name: 'JSON 刮削文件', extensions: ['json', 'txt'] }]
    });
    if (res.canceled || !res.filePaths.length) return null;
    const filePath = res.filePaths[0];
    const content = fs.readFileSync(filePath, 'utf-8');
    return { filePath, content };
  });

  ipcMain.handle('dialog:saveJson', async (_event, defaultName, jsonObj) => {
    const safeName = String(defaultName || 'game-metadata').replace(/[\\/:*?"<>|]/g, '_');
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出游戏刮削 JSON',
      defaultPath: `${safeName}.json`,
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return null;
    fs.writeFileSync(res.filePath, JSON.stringify(jsonObj, null, 2), 'utf-8');
    return res.filePath;
  });

  // Library CRUD
  ipcMain.handle('games:list', () => store.getAllGames());
  ipcMain.handle('games:running', () => getRunningSnapshot());

  // Multi-instance management
  ipcMain.handle('games:addInstance', (_event, gameId, input) => store.addInstance(gameId, input));
  ipcMain.handle('games:updateInstance', async (_event, gameId, instanceId, input) => {
    const updated = store.updateInstance(gameId, instanceId, input);
    if (updated && instanceId === 'main' && input.exePath) {
      const iconRel = await extractExeIcon(gameId, input.exePath);
      if (iconRel) {
        return store.updateGame(gameId, { iconPath: iconRel, artworkVersion: Date.now() });
      }
    }
    return updated;
  });
  ipcMain.handle('games:deleteInstance', (_event, gameId, instanceId) => store.deleteInstance(gameId, instanceId));

  ipcMain.handle('games:add', async (_event, input) => {
    const result = store.addGame(input);
    if (!result.duplicate && result.game?.exePath) {
      const iconRel = await extractExeIcon(result.game.id, result.game.exePath);
      if (iconRel) {
        result.game = store.updateGame(result.game.id, { iconPath: iconRel });
      }
    }
    return result;
  });

  ipcMain.handle('games:update', async (_event, id, patch) => {
    const updated = store.updateGame(id, patch);
    if (updated && patch.exePath) {
      const iconRel = await extractExeIcon(id, patch.exePath);
      if (iconRel) {
        return store.updateGame(id, { iconPath: iconRel, artworkVersion: Date.now() });
      }
    }
    return updated;
  });

  ipcMain.handle('games:delete', (_event, id) => store.deleteGame(id));

  ipcMain.handle('games:toggleFavorite', (_event, id) => {
    const raw = store.getRawGameById(id);
    if (!raw) return null;
    return store.updateGame(id, { favorite: !raw.favorite });
  });

  ipcMain.handle('games:setArtwork', (_event, id, filePath, kind) => {
    return store.copyCustomArtwork(id, filePath, kind);
  });

  async function launchSingleInstance(id, instanceId = 'main', { allowMinimize = true } = {}) {
    const game = store.getRawGameById(id);
    if (!game) throw new Error('未找到该游戏记录');
    const profile = store.getLaunchProfile(id, instanceId);
    if (!profile || !profile.exePath || !fs.existsSync(profile.exePath)) {
      throw new Error(`找不到可执行文件（${profile?.name || '客户端'}）：\n${profile?.exePath || '（未设置路径）'}`);
    }

    const cwd = path.dirname(profile.exePath);
    const args = parseLaunchArgs(profile.launchArgs);
    const ext = path.extname(profile.exePath).toLowerCase();
    const now = Date.now();
    const runKey = `${id}::${profile.id}`;

    const updatedGame = store.updateGame(id, {
      playCount: (game.playCount || 0) + 1,
      lastPlayedAt: now
    });

    const settings = store.getSettings();

    // For .lnk or .bat, use shell.openPath directly
    if (ext === '.lnk' || ext === '.bat') {
      const openErr = await shell.openPath(profile.exePath);
      if (openErr) throw new Error(`启动失败: ${openErr}`);
      if (allowMinimize && settings.minimizeOnLaunch && mainWindow) mainWindow.minimize();
      return { ok: true, game: updatedGame, instanceName: profile.name, tracked: false };
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      try {
        const child = spawn(profile.exePath, args, {
          cwd,
          detached: false,
          stdio: 'ignore',
          windowsHide: false
        });

        child.once('spawn', () => {
          settled = true;
          runningInstances.set(runKey, {
            gameId: id,
            instanceId: profile.id,
            pid: child.pid,
            startedAt: Date.now()
          });
          sendToRenderer('game:status', {
            gameId: id,
            instanceId: profile.id,
            running: true,
            runningMap: getRunningSnapshot(),
            game: updatedGame
          });
          if (allowMinimize && settings.minimizeOnLaunch && mainWindow) {
            mainWindow.minimize();
          }
          resolve({ ok: true, game: updatedGame, instanceName: profile.name, tracked: true });
        });

        child.once('error', async (err) => {
          if (settled) return;
          if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'UNKNOWN') {
            try {
              const openErr = await shell.openPath(profile.exePath);
              if (openErr) {
                settled = true;
                reject(new Error(`启动失败: ${openErr}`));
                return;
              }
              settled = true;
              if (allowMinimize && settings.minimizeOnLaunch && mainWindow) mainWindow.minimize();
              resolve({ ok: true, game: updatedGame, instanceName: profile.name, tracked: false });
              return;
            } catch (fallbackErr) {
              settled = true;
              reject(new Error(`启动失败: ${fallbackErr.message}`));
              return;
            }
          }
          settled = true;
          reject(new Error(`启动失败: ${err.message}`));
        });

        child.once('exit', () => {
          const session = runningInstances.get(runKey);
          runningInstances.delete(runKey);
          let latest = store.getGameById(id);
          if (session) {
            const elapsedSec = Math.max(0, Math.round((Date.now() - session.startedAt) / 1000));
            const raw = store.getRawGameById(id);
            if (raw && elapsedSec >= 3) {
              latest = store.updateGame(id, {
                playTimeSeconds: (raw.playTimeSeconds || 0) + elapsedSec
              });
            }
          }
          sendToRenderer('game:status', {
            gameId: id,
            instanceId: profile.id,
            running: false,
            runningMap: getRunningSnapshot(),
            game: latest
          });
        });
      } catch (err) {
        if (!settled) reject(new Error(`启动失败: ${err.message}`));
      }
    });
  }

  // Launch Game (.exe) - supports specific instanceId
  ipcMain.handle('games:launch', async (_event, id, instanceId = 'main') => {
    return launchSingleInstance(id, instanceId, { allowMinimize: true });
  });

  // Launch ALL instances with stagger delay (for multi-boxing online games!)
  ipcMain.handle('games:launchAll', async (_event, id, delayMs) => {
    const game = store.getGameById(id);
    if (!game) throw new Error('未找到该游戏记录');
    const profiles = game.launchProfiles || [];
    if (profiles.length === 0) throw new Error('没有配置启动实例');

    const stagger = Math.max(0, Number(delayMs ?? store.getSettings().multiLaunchDelayMs ?? 1500));
    const launched = [];
    const errors = [];

    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      if (!p.exeExists) {
        errors.push(`${p.name}: 文件缺失`);
        continue;
      }
      try {
        await launchSingleInstance(id, p.id, { allowMinimize: false });
        launched.push(p.name);
      } catch (err) {
        errors.push(`${p.name}: ${err.message}`);
      }
      if (i < profiles.length - 1 && stagger > 0) {
        await new Promise((r) => setTimeout(r, stagger));
      }
    }

    const settings = store.getSettings();
    if (launched.length > 0 && settings.minimizeOnLaunch && mainWindow) {
      mainWindow.minimize();
    }

    return {
      ok: launched.length > 0,
      launchedCount: launched.length,
      total: profiles.length,
      launched,
      errors,
      game: store.getGameById(id)
    };
  });

  async function stopSingleInstance(id, instanceId = 'main', allowImageFallback = true) {
    const profile = store.getLaunchProfile(id, instanceId);
    if (!profile) throw new Error('未找到该游戏实例');
    const runKey = `${id}::${profile.id}`;
    const session = runningInstances.get(runKey);

    let killed = false;
    if (session?.pid) {
      const res = await runTaskkill(['/PID', String(session.pid), '/T', '/F']);
      killed = res.ok;
    }

    // Fallback: kill by exact exe filename if launched via UAC/shell.openPath or spawned child detached
    if (!killed && allowImageFallback && profile.exePath) {
      const exeName = path.basename(profile.exePath);
      if (exeName.toLowerCase().endsWith('.exe') && !PROTECTED_EXE_NAMES.has(exeName.toLowerCase())) {
        const res = await runTaskkill(['/IM', exeName, '/T', '/F']);
        killed = res.ok;
      }
    }

    const latest = recordSessionPlaytimeAndClear(runKey) || store.getGameById(id);
    sendToRenderer('game:status', {
      gameId: id,
      instanceId: profile.id,
      running: false,
      runningMap: getRunningSnapshot(),
      game: latest
    });

    return { ok: killed || Boolean(session), instanceName: profile.name, game: latest };
  }

  // Stop a specific running instance
  ipcMain.handle('games:stop', async (_event, id, instanceId = 'main') => {
    const game = store.getGameById(id);
    if (!game) throw new Error('未找到该游戏记录');
    const isMulti = (game.launchProfiles || []).length > 1;
    // For multi-instance with distinct tracked PID, avoid image-name kill so sibling instances stay alive
    const runKey = `${id}::${instanceId}`;
    const hasTrackedPid = Boolean(runningInstances.get(runKey)?.pid);
    return stopSingleInstance(id, instanceId, !(isMulti && hasTrackedPid));
  });

  // Stop ALL running instances of a game
  ipcMain.handle('games:stopAll', async (_event, id) => {
    const game = store.getGameById(id);
    if (!game) throw new Error('未找到该游戏记录');
    const profiles = game.launchProfiles || [];
    let closedCount = 0;

    for (const p of profiles) {
      const res = await stopSingleInstance(id, p.id, true);
      if (res.ok) closedCount++;
    }

    return {
      ok: closedCount > 0,
      closedCount,
      game: store.getGameById(id)
    };
  });

  ipcMain.handle('games:openFolder', (_event, id, instanceId = 'main') => {
    const profile = store.getLaunchProfile(id, instanceId);
    if (profile?.exePath && fs.existsSync(profile.exePath)) {
      shell.showItemInFolder(profile.exePath);
      return true;
    }
    const game = store.getRawGameById(id);
    if (!game) return false;
    if (game.exePath && fs.existsSync(game.exePath)) {
      shell.showItemInFolder(game.exePath);
      return true;
    }
    if (game.installDir && fs.existsSync(game.installDir)) {
      shell.openPath(game.installDir);
      return true;
    }
    return false;
  });

  ipcMain.handle('shell:openExternal', (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      return shell.openExternal(url);
    }
    return false;
  });

  // Scanner
  ipcMain.handle('scanner:scan', (_event, folderPath) => {
    const existingExes = new Set(store.getAllGames().map((g) => g.exePath).filter(Boolean));
    return scanGamesDirectory(folderPath, existingExes);
  });

  ipcMain.handle('scanner:import', async (_event, items, autoScrape) => {
    const addedGames = [];
    for (const item of items) {
      const res = store.addGame({
        title: item.title,
        exePath: item.exePath,
        installDir: item.installDir
      });
      if (!res.duplicate && res.game) {
        const iconRel = await extractExeIcon(res.game.id, res.game.exePath);
        if (iconRel) {
          res.game = store.updateGame(res.game.id, { iconPath: iconRel });
        }
        // Copy local cover/backdrop if present in folder
        if (item.localImages?.poster) {
          try {
            res.game = store.copyCustomArtwork(res.game.id, item.localImages.poster, 'poster');
          } catch (_) {}
        }
        if (item.localImages?.backdrop) {
          try {
            res.game = store.copyCustomArtwork(res.game.id, item.localImages.backdrop, 'backdrop');
          } catch (_) {}
        }
        addedGames.push(res.game);
      }
    }

    if (autoScrape && addedGames.length > 0) {
      // Trigger batch scraping asynchronously so modal closes smoothly
      runBatchScrape(addedGames.map((g) => g.id));
    }

    return { addedCount: addedGames.length, games: addedGames };
  });

  // Scraper (Steam / Bangumi / YMGal / JSON)
  ipcMain.handle('scraper:search', (_event, query) => searchSteam(query));
  ipcMain.handle('scraper:searchSource', (_event, source, query) => searchBySource(source, query));

  ipcMain.handle('scraper:apply', async (_event, gameId, appId) => {
    return scrapeAndDownloadForGame(gameId, appId, store);
  });

  ipcMain.handle('scraper:applySource', async (_event, source, gameId, externalId, extra) => {
    return applyBySource(source, gameId, externalId, store, extra);
  });

  ipcMain.handle('scraper:applyJson', async (_event, gameId, jsonText) => {
    return applyMetadataJsonForGame(gameId, jsonText, store);
  });

  ipcMain.handle('scraper:exportJson', async (_event, gameId) => {
    const game = store.getRawGameById(gameId);
    if (!game) throw new Error('游戏不存在');
    return buildExportJson(game);
  });

  ipcMain.handle('scraper:autoOne', async (_event, gameId, query) => {
    const raw = store.getRawGameById(gameId);
    if (!raw) throw new Error('游戏不存在');
    const searchTerm = query || cleanGameName(raw.title);
    const preferred = store.getSettings().defaultScraperSource || 'steam';
    return autoScrapeGame(gameId, searchTerm, store, preferred);
  });

  ipcMain.handle('scraper:batch', async (_event, gameIds) => {
    if (isBatchScraping) {
      return { started: false, reason: '已有批量刮削任务正在运行' };
    }
    const targets = Array.isArray(gameIds) && gameIds.length > 0
      ? gameIds
      : store.getAllGames().filter((g) => !g.scraped).map((g) => g.id);

    if (targets.length === 0) {
      return { started: false, reason: '所有游戏均已完成刮削' };
    }

    runBatchScrape(targets);
    return { started: true, total: targets.length };
  });

  // Settings
  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:update', (_event, patch) => {
    const updated = store.updateSettings(patch);
    if (Object.prototype.hasOwnProperty.call(patch, 'gamepadSummonCombo') && hotkeyWatcher) {
      hotkeyWatcher.start(updated.gamepadSummonCombo);
    }
    return updated;
  });

  // Cloud Sync (Soft Router)
  ipcMain.handle('cloud:status', (_event, serverUrl) => checkCloudStatus(serverUrl));

  ipcMain.handle('cloud:push', async (_event, options) => {
    store.updateSettings({
      cloudServerUrl: options.serverUrl,
      cloudUsername: options.username,
      cloudPassword: options.password
    });
    return pushScrapedToCloud(store, options, (progress) => {
      sendToRenderer('cloud:progress', progress);
    });
  });

  ipcMain.handle('cloud:pull', async (_event, options) => {
    store.updateSettings({ cloudServerUrl: options.serverUrl });
    return pullMatchingFromCloud(store, options, (progress) => {
      sendToRenderer('cloud:progress', progress);
    });
  });
}

async function runBatchScrape(gameIds) {
  if (isBatchScraping || !gameIds.length) return;
  isBatchScraping = true;
  const total = gameIds.length;
  let completed = 0;
  let succeeded = 0;

  sendToRenderer('scraper:progress', {
    active: true,
    completed: 0,
    total,
    succeeded: 0,
    currentTitle: '准备开始刮削...'
  });

  for (const id of gameIds) {
    const raw = store.getRawGameById(id);
    if (!raw) {
      completed++;
      continue;
    }
    sendToRenderer('scraper:progress', {
      active: true,
      completed,
      total,
      succeeded,
      currentTitle: raw.title
    });

    try {
      const preferred = store.getSettings().defaultScraperSource || 'steam';
      const res = await autoScrapeGame(id, cleanGameName(raw.title), store, preferred);
      if (res.matched) {
        succeeded++;
        sendToRenderer('scraper:progress', {
          active: true,
          completed: completed + 1,
          total,
          succeeded,
          currentTitle: res.game.title,
          updatedGame: res.game
        });
      }
    } catch (err) {
      console.warn(`[BatchScrape] Failed for ${raw.title}:`, err.message);
    }

    completed++;
    // Polite delay between Steam API requests
    if (completed < total) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }

  isBatchScraping = false;
  sendToRenderer('scraper:progress', {
    active: false,
    completed: total,
    total,
    succeeded,
    done: true
  });
}

app.whenReady().then(() => {
  store = new LibraryStore(app.getPath('userData'));

  // Serve cached local artwork via media://artwork/<gameId>/<file>
  protocol.handle('media', (request) => {
    try {
      const urlObj = new URL(request.url);
      if (urlObj.hostname !== 'artwork') {
        return new Response('Not Found', { status: 404 });
      }
      const relPath = decodeURIComponent(urlObj.pathname.replace(/^\/+/, ''));
      const fullPath = store.resolveMediaPath(relPath);
      if (!fullPath || !fs.existsSync(fullPath)) {
        return new Response('Not Found', { status: 404 });
      }
      return net.fetch(pathToFileURL(fullPath).toString());
    } catch (err) {
      return new Response('Bad Request', { status: 400 });
    }
  });

  registerIpcHandlers();
  createWindow();
  setupTray();

  hotkeyWatcher = new GamepadHotkeyWatcher(() => {
    bringWindowToFront(true);
  });
  hotkeyWatcher.start(store.getSettings().gamepadSummonCombo || 'back_start');

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else bringWindowToFront(false);
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  if (hotkeyWatcher) hotkeyWatcher.stop();
});

app.on('window-all-closed', () => {
  if (hotkeyWatcher) hotkeyWatcher.stop();
  if (process.platform !== 'darwin') app.quit();
});
