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
const { Updater } = require('./updater');
const { PlayMenu } = require('./playMenu');
const { getLoginMode, setLoginMode } = require('./login');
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
const runningInstances = new Map(); // PID -> tracked game session
let playMenu;
let pendingLaunches = 0;
let returnTimer;
let returnPending = false;
const loginTray = process.argv.includes('gamevault-login-tray');
const loginFullscreen = process.argv.includes('gamevault-login-fullscreen');
let isBatchScraping = false;
let updater;
let backgroundTasks = 0;
let gameLaunched = false;
let rendererStarted = false;

function updateBusy() {
  return Boolean(isQuitting || pendingLaunches || runningInstances.size || isBatchScraping || backgroundTasks);
}

function handleTask(channel, handler) {
  ipcMain.handle(channel, async (...args) => {
    backgroundTasks++;
    try { return await handler(...args); }
    finally { backgroundTasks--; }
  });
}

// Ensure single instance: launching a second time focuses the existing window
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    bringWindowToFront(false);
  });
}

let libraryGeneration = 0;

function suspendLibraryInput() {
  if (hotkeyWatcher?.menuId < 0) {
    hotkeyWatcher.setMenu(0);
    sendToRenderer('library:input', 'Disconnected');
  }
}

function restoreLibraryInput() {
  if (!mainWindow?.isVisible() || mainWindow.isMinimized() || playMenu?.win?.isVisible()) return;
  mainWindow.webContents.focus();
  if (!hotkeyWatcher?.child) return;
  const id = --libraryGeneration;
  hotkeyWatcher.setMenu(id);
  // Fullscreen teardown on another monitor can briefly retain foreground ownership.
  setTimeout(() => {
    if (hotkeyWatcher.menuId !== id || !mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isFocused()) mainWindow.focus();
    mainWindow.webContents.focus();
  }, 150);
}

function routeControllerInput(key, id) {
  if (id > 0) return playMenu.navigate(key);
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() ||
      mainWindow.isMinimized() || playMenu.win?.isVisible()) return;
  if (!mainWindow.isFocused() && !['Connected', 'Disconnected'].includes(key)) {
    // Only a freshly summoned window can reach this branch. Blur deactivates the route.
    if (!key.startsWith('Arrow')) return;
    mainWindow.focus();
    mainWindow.webContents.focus();
    if (!mainWindow.isFocused()) return;
  }
  sendToRenderer('library:input', key);
}

function bringWindowToFront(fromGamepad = false) {
  playMenu?.hide();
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
    restoreLibraryInput();
    sendToRenderer('window:summoned', { source: 'gamepad' });
  }
}

async function resumeGame(pid) {
  if (await hotkeyWatcher.resume(pid)) return true;
  // A background watcher may lack foreground rights. Try from the focused menu.
  if (!playMenu.win?.isFocused() || !runningInstances.has(pid) || !Number.isSafeInteger(pid)) return false;
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject WScript.Shell).AppActivate([int]' + pid + ')'
    ], { windowsHide: true, timeout: 1800 }, (err, result) => resolve(!err && result.trim() === 'True'));
  });
}

function handleGamepadHotkey(toggle, pid, point) {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (toggle && runningInstances.size) {
    suspendLibraryInput();
    playMenu.toggle(pid, point);
    return;
  }
  if (toggle && mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) {
    if (tray) mainWindow.hide();
    else mainWindow.minimize();
    return;
  }
  bringWindowToFront(true);
}

const iconPath = path.join(__dirname, 'gamevault.png');

function setupTray() {
  if (tray) return;
  try {
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error('Cannot load ' + iconPath);
    tray = new Tray(icon.resize({ width: 32, height: 32, quality: 'best' }));
    tray.setToolTip('GameVault · 单机游戏海报墙（单击显示 / 右键菜单）');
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
    if (!map[info.gameId].includes(info.instanceId)) map[info.gameId].push(info.instanceId);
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

function showLibrary() {
  bringWindowToFront();
  restoreLibraryInput();
  sendToRenderer('window:summoned', { source: 'library' });
  return true;
}

function scheduleReturn() {
  clearTimeout(returnTimer);
  if (!returnPending || pendingLaunches || runningInstances.size || isQuitting) return;
  returnTimer = setTimeout(() => {
    if (pendingLaunches || runningInstances.size || isQuitting) return;
    returnPending = false;
    if (store.getSettings().autoReturn) showLibrary();
  }, 350);
}

function finishSession(pid) {
  const session = runningInstances.get(pid);
  if (!session) return;
  runningInstances.delete(pid);
  const { gameId, instanceId, startedAt } = session;
  const elapsedSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  const raw = store.getRawGameById(gameId);
  const game = raw && elapsedSec >= 3
    ? store.updateGame(gameId, { playTimeSeconds: (raw.playTimeSeconds || 0) + elapsedSec })
    : store.getGameById(gameId);
  const runningMap = getRunningSnapshot();
  sendToRenderer('game:status', {
    gameId, instanceId, running: Boolean(runningMap[gameId]?.includes(instanceId)), runningMap, game
  });
  playMenu.refresh();
  returnPending = !runningInstances.size;
  scheduleReturn();
}

async function stopPid(pid) {
  if (!runningInstances.has(pid)) return false;
  const result = await runTaskkill(['/PID', String(pid), '/T', '/F']);
  // The child exit event is the sole authority for playtime and auto-return.
  return result.ok || !runningInstances.has(pid);
}

async function whileLaunching(fn) {
  gameLaunched = true;
  pendingLaunches++;
  try {
    return await fn();
  } finally {
    pendingLaunches--;
    scheduleReturn();
  }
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
    fullscreen: loginFullscreen,
    frame: false,
    icon: iconPath,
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
    if (loginFullscreen) sendToRenderer('window:state', { fullscreen: true });
    if (!loginTray || !tray) mainWindow.show();
  });
  mainWindow.on('enter-full-screen', () => sendToRenderer('window:state', { fullscreen: true }));
  mainWindow.on('leave-full-screen', () => sendToRenderer('window:state', { fullscreen: false }));
  for (const event of ['blur', 'hide', 'minimize']) mainWindow.on(event, suspendLibraryInput);
  mainWindow.on('closed', () => { playMenu?.win?.destroy(); });

  mainWindow.on('maximize', () => sendToRenderer('window:state', { maximized: true }));
  mainWindow.on('unmaximize', () => sendToRenderer('window:state', { maximized: false }));

  mainWindow.on('close', (event) => {
    const settings = store?.getSettings?.() || {};
    if (!isQuitting && tray && settings.minimizeToTrayOnClose) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function registerIpcHandlers() {
  ipcMain.handle('updates:status', () => updater?.status || {
    version: app.getVersion(), phase: 'disabled', message: '当前运行环境不启用更新'
  });
  ipcMain.handle('updates:check', () => updater?.check());
  ipcMain.handle('updates:restart', (event, manual) => {
    if (!updater || event.sender !== mainWindow.webContents || updateBusy()) return false;
    if (!manual && (gameLaunched || !store.getSettings().autoUpdate)) return false;
    return updater.restart();
  });
  ipcMain.on('updates:started', event => {
    if (rendererStarted || event.sender !== mainWindow.webContents) return;
    rendererStarted = true;
    updater?.started();
  });
  ipcMain.handle('login:get', getLoginMode);
  ipcMain.handle('login:set', (_, mode) => setLoginMode(mode));
  ipcMain.handle('window:fullscreen', (_, enabled) => {
    if (typeof enabled === 'boolean') mainWindow.setFullScreen(enabled);
    return mainWindow.isFullScreen();
  });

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
          suspendLibraryInput();
          returnPending = false;
          runningInstances.set(child.pid, {
            title: game.title,
            name: profile.name,
            gameId: id,
            instanceId: profile.id,
            pid: child.pid,
            startedAt: Date.now()
          });
          playMenu.refresh();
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

        child.once('exit', () => finishSession(child.pid));
      } catch (err) {
        if (!settled) reject(new Error(`启动失败: ${err.message}`));
      }
    });
  }

  // Launch Game (.exe) - supports specific instanceId
  ipcMain.handle('games:launch', async (_event, id, instanceId = 'main') => {
    return whileLaunching(() => launchSingleInstance(id, instanceId, { allowMinimize: true }));
  });

  // Launch ALL instances with stagger delay (for multi-boxing online games!)
  ipcMain.handle('games:launchAll', (_event, id, delayMs) => whileLaunching(async () => {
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
  }));

  async function stopSingleInstance(id, instanceId = 'main', allowImageFallback = true) {
    const profile = store.getLaunchProfile(id, instanceId);
    if (!profile) throw new Error('未找到该游戏实例');
    const sessions = [...runningInstances.values()].filter(s => s.gameId === id && s.instanceId === instanceId);
    let killed = false;
    for (const session of sessions) {
      if (await stopPid(session.pid)) killed = true;
    }

    // Only untracked profiles may need the legacy shell-launch fallback.
    if (!sessions.length && allowImageFallback && profile.exePath) {
      const exeName = path.basename(profile.exePath);
      if (exeName.toLowerCase().endsWith('.exe') && !PROTECTED_EXE_NAMES.has(exeName.toLowerCase())) {
        const res = await runTaskkill(['/IM', exeName, '/T', '/F']);
        killed = res.ok;
      }
    }

    return { ok: killed, instanceName: profile.name, game: store.getGameById(id) };
  }

  // Stop a specific running instance
  ipcMain.handle('games:stop', async (_event, id, instanceId = 'main') => {
    const game = store.getGameById(id);
    if (!game) throw new Error('未找到该游戏记录');
    const isMulti = (game.launchProfiles || []).length > 1;
    return stopSingleInstance(id, instanceId, !isMulti);
  });

  // Stop ALL running instances of a game
  ipcMain.handle('games:stopAll', async (_event, id) => {
    const game = store.getGameById(id);
    if (!game) throw new Error('未找到该游戏记录');
    const profiles = game.launchProfiles || [];
    const tracked = [...runningInstances.values()].some(s => s.gameId === id);
    let closedCount = 0;

    for (const p of profiles) {
      const res = await stopSingleInstance(id, p.id, !tracked);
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

  handleTask('scanner:import', async (_event, items, autoScrape) => {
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

  handleTask('scraper:apply', async (_event, gameId, appId) => {
    return scrapeAndDownloadForGame(gameId, appId, store);
  });

  handleTask('scraper:applySource', async (_event, source, gameId, externalId, extra) => {
    return applyBySource(source, gameId, externalId, store, extra);
  });

  handleTask('scraper:applyJson', async (_event, gameId, jsonText) => {
    return applyMetadataJsonForGame(gameId, jsonText, store);
  });

  ipcMain.handle('scraper:exportJson', async (_event, gameId) => {
    const game = store.getRawGameById(gameId);
    if (!game) throw new Error('游戏不存在');
    return buildExportJson(game);
  });

  handleTask('scraper:autoOne', async (_event, gameId, query) => {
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
    if (patch.autoUpdate === false) updater?.disable();
    if (patch.autoUpdate === true) updater?.check();
    if (hotkeyWatcher && (Object.hasOwn(patch, 'gamepadSummonCombo') || Object.hasOwn(patch, 'gamepadGuideEnabled'))) {
      suspendLibraryInput();
      hotkeyWatcher.start(updated);
    }
    return updated;
  });

  // Cloud Sync (Soft Router)
  ipcMain.handle('cloud:status', (_event, serverUrl) => checkCloudStatus(serverUrl));

  handleTask('cloud:push', async (_event, options) => {
    store.updateSettings({
      cloudServerUrl: options.serverUrl,
      cloudUsername: options.username,
      cloudPassword: options.password
    });
    return pushScrapedToCloud(store, options, (progress) => {
      sendToRenderer('cloud:progress', progress);
    });
  });

  handleTask('cloud:pull', async (_event, options) => {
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
  if (!gotSingleLock) return;
  store = new LibraryStore(app.getPath('userData'));
  const normalLaunch = app.isPackaged || path.resolve(app.getAppPath()) === path.resolve(__dirname, '../..');
  if (normalLaunch && process.platform === 'win32' && process.arch === 'x64' && !process.argv.includes('--gamevault-source')) {
    try {
      updater = new Updater({
        app, fetcher: (url, options) => net.fetch(url, options),
        settings: () => store.getSettings(), busy: updateBusy,
        publish: status => sendToRenderer('updates:status', status),
        mode: () => {
          if (!mainWindow) return process.argv.filter(a => a === 'gamevault-login-tray' || a === 'gamevault-login-fullscreen');
          if (!mainWindow.isVisible() || mainWindow.isMinimized()) return ['gamevault-login-tray'];
          return mainWindow.isFullScreen() ? ['gamevault-login-fullscreen'] : [];
        }
      });
      if (updater.route()) return;
    } catch (error) {
      console.warn('[Updater] Starting local version:', error.message);
      updater = null;
    }
  }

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

  playMenu = new PlayMenu({
    sessions: runningInstances,
    setInput: id => {
      if (id || hotkeyWatcher.menuId > 0) hotkeyWatcher.setMenu(id);
    },
    resume: resumeGame,
    stop: stopPid,
    library: showLibrary
  });
  hotkeyWatcher = new GamepadHotkeyWatcher(handleGamepadHotkey, routeControllerInput);
  hotkeyWatcher.start(store.getSettings());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else bringWindowToFront(false);
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  clearTimeout(returnTimer);
  updater?.abort?.abort();
  if (hotkeyWatcher) hotkeyWatcher.stop();
});

app.on('window-all-closed', () => {
  if (hotkeyWatcher) hotkeyWatcher.stop();
  if (process.platform !== 'darwin') app.quit();
});
