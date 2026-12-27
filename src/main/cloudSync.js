const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cleanGameName } = require('./scanner');

const GENERIC_EXES = new Set([
  'game.exe',
  'launcher.exe',
  'start.exe',
  'client.exe',
  'main.exe',
  'app.exe',
  'play.exe',
  'run.exe',
  'boot.exe',
  'bootstrap.exe',
  'loader.exe',
  'win64.exe',
  'shipping.exe'
]);

async function smartFetch(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), timeoutMs);
  const opts = { ...options, signal: controller.signal };
  try {
    let fetcher = globalThis.fetch;
    try {
      const electron = require('electron');
      if (electron && electron.net && typeof electron.net.fetch === 'function') {
        fetcher = electron.net.fetch.bind(electron.net);
      }
    } catch (_) {}
    return await fetcher(url, opts);
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error('连接软路由超时，请检查地址或局域网连接');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeBaseUrl(url) {
  const s = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) {
    throw new Error('请输入有效的 http:// 或 https:// 软路由地址');
  }
  return s;
}

function normalizeMatchKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\-_.:：·•・/\\'"()（）\[\]【】!！?？,，。&]+/g, '')
    .trim();
}

function getExeName(exePath) {
  if (!exePath) return '';
  return path.basename(String(exePath)).toLowerCase();
}

function getFolderName(game) {
  const dir = game.installDir || (game.exePath ? path.dirname(game.exePath) : '');
  return dir ? path.basename(String(dir)) : '';
}

function computeCloudKey(game) {
  if (game.steamAppId) {
    return `steam_${game.steamAppId}`;
  }
  const basis =
    normalizeMatchKey(game.title) ||
    normalizeMatchKey(game.originalTitle) ||
    getExeName(game.exePath) ||
    game.id;
  const hash = crypto.createHash('sha1').update(basis).digest('hex').slice(0, 12);
  return `game_${hash}`;
}

function buildAuthHeaders(username, password) {
  return {
    'X-SoftHub-User': String(username || '').trim(),
    'X-SoftHub-Pass': String(password || '')
  };
}

async function checkCloudStatus(serverUrl) {
  const base = normalizeBaseUrl(serverUrl);
  const res = await smartFetch(`${base}/api/gamevault/status`, {}, 8000);
  if (!res.ok) throw new Error(`软路由返回 HTTP ${res.status}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || '无法读取云端状态');
  return data;
}

async function uploadArtFile(base, headers, cloudKey, localRelPath, store) {
  if (!localRelPath) return null;
  const fullPath = store.resolveMediaPath(localRelPath);
  if (!fullPath || !fs.existsSync(fullPath)) return null;

  const filename = path.basename(fullPath);
  const buf = fs.readFileSync(fullPath);
  const qs = new URLSearchParams({ key: cloudKey, filename });
  const res = await smartFetch(
    `${base}/api/gamevault/push-artwork?${qs.toString()}`,
    {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/octet-stream'
      },
      body: buf
    },
    30000
  );
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`上传图片失败 (HTTP ${res.status}): ${txt.slice(0, 120)}`);
  }
  return filename;
}

async function downloadArtFile(base, cloudKey, filename, gameId, store) {
  if (!cloudKey || !filename) return null;
  const url = `${base}/api/gamevault/artwork/${encodeURIComponent(cloudKey)}/${encodeURIComponent(filename)}`;
  try {
    const res = await smartFetch(url, {}, 25000);
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    if (arr.byteLength < 256) return null;
    const dir = store.getArtworkDir(gameId);
    const safeName = path.basename(filename);
    const dest = path.join(dir, safeName);
    fs.writeFileSync(dest, Buffer.from(arr));
    return `${gameId}/${safeName}`;
  } catch (_) {
    return null;
  }
}

async function pushScrapedToCloud(store, options, onProgress) {
  const base = normalizeBaseUrl(options.serverUrl);
  const headers = buildAuthHeaders(options.username, options.password);
  const mode = options.mode === 'replace' ? 'replace' : 'merge';

  const allRaw = store.data.games || [];
  const targets = allRaw.filter(
    (g) => g.scraped || g.posterPath || g.backdropPath || (g.description && g.description.trim())
  );

  if (targets.length === 0) {
    throw new Error('当前游戏库中没有已刮削或带封面的游戏可供上传');
  }

  const total = targets.length;
  const cloudRecords = [];

  for (let i = 0; i < total; i++) {
    const g = targets[i];
    const cloudKey = computeCloudKey(g);
    onProgress?.({
      action: 'push',
      completed: i,
      total,
      message: `正在上传 (${i + 1}/${total})：${g.title}`
    });

    const [posterFile, backdropFile, logoFile] = await Promise.all([
      uploadArtFile(base, headers, cloudKey, g.posterPath, store),
      uploadArtFile(base, headers, cloudKey, g.backdropPath, store),
      uploadArtFile(base, headers, cloudKey, g.logoPath, store)
    ]);

    const shotFiles = [];
    const shots = Array.isArray(g.screenshotPaths) ? g.screenshotPaths.slice(0, 6) : [];
    for (const sp of shots) {
      const uploaded = await uploadArtFile(base, headers, cloudKey, sp, store);
      if (uploaded) shotFiles.push(uploaded);
    }

    const folderName = getFolderName(g);
    cloudRecords.push({
      cloudKey,
      title: g.title || '',
      originalTitle: g.originalTitle || '',
      cleanTitle: cleanGameName(g.title || folderName),
      folderName,
      exeName: getExeName(g.exePath),
      steamAppId: g.steamAppId || null,
      description: g.description || '',
      releaseDate: g.releaseDate || '',
      releaseYear: g.releaseYear || '',
      developers: Array.isArray(g.developers) ? g.developers : [],
      publishers: Array.isArray(g.publishers) ? g.publishers : [],
      genres: Array.isArray(g.genres) ? g.genres : [],
      metacritic: g.metacritic ?? null,
      reviewScore: g.reviewScore ?? null,
      reviewDesc: g.reviewDesc || '',
      artworkFiles: {
        poster: posterFile,
        backdrop: backdropFile,
        logo: logoFile,
        screenshots: shotFiles
      },
      updatedAt: Date.now()
    });
  }

  onProgress?.({
    action: 'push',
    completed: total,
    total,
    message: '正在写入云端元数据索引...'
  });

  const res = await smartFetch(
    `${base}/api/gamevault/push-metadata`,
    {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ mode, games: cloudRecords })
    },
    20000
  );

  if (res.status === 401 || res.status === 403) {
    throw new Error('软路由账号或密码错误，请在同步弹窗中检查后重试');
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`上传元数据失败 (HTTP ${res.status}): ${txt.slice(0, 120)}`);
  }

  const result = await res.json();
  return {
    uploadedCount: cloudRecords.length,
    cloudTotal: result.count || cloudRecords.length,
    updatedAt: result.updated_at || Math.floor(Date.now() / 1000)
  };
}

function collectTitleKeys(record) {
  const keys = new Set();
  const candidates = [
    record.title,
    record.originalTitle,
    record.cleanTitle,
    record.folderName,
    cleanGameName(record.title || ''),
    cleanGameName(record.folderName || '')
  ];
  for (const c of candidates) {
    const norm = normalizeMatchKey(c);
    if (norm && norm.length >= 2) keys.add(norm);
  }
  return keys;
}

function findMatchingCloudRecord(localGame, cloudGames) {
  const localSteamId = localGame.steamAppId ? Number(localGame.steamAppId) : null;
  if (localSteamId) {
    const bySteam = cloudGames.find((c) => c.steamAppId && Number(c.steamAppId) === localSteamId);
    if (bySteam) return bySteam;
  }

  const localFolder = getFolderName(localGame);
  const localKeys = collectTitleKeys({
    title: localGame.title,
    originalTitle: localGame.originalTitle,
    folderName: localFolder
  });

  for (const c of cloudGames) {
    const cKeys = collectTitleKeys(c);
    for (const lk of localKeys) {
      if (cKeys.has(lk)) return c;
    }
  }

  const localExe = getExeName(localGame.exePath);
  if (localExe && !GENERIC_EXES.has(localExe)) {
    const byExe = cloudGames.find((c) => c.exeName && c.exeName.toLowerCase() === localExe);
    if (byExe) return byExe;
  }

  return null;
}

async function pullMatchingFromCloud(store, options, onProgress) {
  const base = normalizeBaseUrl(options.serverUrl);
  onProgress?.({
    action: 'pull',
    completed: 0,
    total: 1,
    message: '正在从软路由拉取云端刮削库...'
  });

  const res = await smartFetch(`${base}/api/gamevault/metadata`, {}, 15000);
  if (!res.ok) throw new Error(`拉取云端数据失败 (HTTP ${res.status})`);
  const data = await res.json();
  const cloudGames = Array.isArray(data.games) ? data.games : [];

  if (cloudGames.length === 0) {
    throw new Error('软路由云端刮削库为空，请先在已有刮削数据的电脑上点击「上传到软路由」');
  }

  const localGames = [...(store.data.games || [])];
  if (localGames.length === 0) {
    throw new Error('本机游戏库为空：导入仅更新本地已有游戏，请先扫描本地游戏目录或添加 EXE');
  }

  // Strictly match ONLY games that already exist both locally and in the cloud
  const matchedPairs = [];
  for (const local of localGames) {
    const match = findMatchingCloudRecord(local, cloudGames);
    if (match) matchedPairs.push({ local, cloud: match });
  }

  const total = matchedPairs.length;
  const updatedTitles = [];

  for (let i = 0; i < total; i++) {
    const { local, cloud } = matchedPairs[i];
    onProgress?.({
      action: 'pull',
      completed: i,
      total,
      message: `正在更新本地游戏 (${i + 1}/${total})：${cloud.title || local.title}`
    });

    const art = cloud.artworkFiles || {};
    const [posterPath, backdropPath, logoPath] = await Promise.all([
      downloadArtFile(base, cloud.cloudKey, art.poster, local.id, store),
      downloadArtFile(base, cloud.cloudKey, art.backdrop, local.id, store),
      downloadArtFile(base, cloud.cloudKey, art.logo, local.id, store)
    ]);

    const shotPaths = [];
    const cloudShots = Array.isArray(art.screenshots) ? art.screenshots.slice(0, 6) : [];
    for (const sName of cloudShots) {
      const saved = await downloadArtFile(base, cloud.cloudKey, sName, local.id, store);
      if (saved) shotPaths.push(saved);
    }

    // Update ONLY scraped metadata & artwork; preserve local exePath, installDir, playtime, favorite
    const patch = {
      title: cloud.title || local.title,
      originalTitle: cloud.originalTitle || local.originalTitle || '',
      steamAppId: cloud.steamAppId ?? local.steamAppId ?? null,
      scraped: true,
      description: cloud.description || local.description || '',
      releaseDate: cloud.releaseDate || local.releaseDate || '',
      releaseYear: cloud.releaseYear || local.releaseYear || '',
      developers: Array.isArray(cloud.developers) && cloud.developers.length ? cloud.developers : local.developers,
      publishers: Array.isArray(cloud.publishers) && cloud.publishers.length ? cloud.publishers : local.publishers,
      genres: Array.isArray(cloud.genres) && cloud.genres.length ? cloud.genres : local.genres,
      metacritic: cloud.metacritic ?? local.metacritic ?? null,
      reviewScore: cloud.reviewScore ?? local.reviewScore ?? null,
      reviewDesc: cloud.reviewDesc || local.reviewDesc || '',
      artworkVersion: Date.now()
    };

    if (posterPath) patch.posterPath = posterPath;
    if (backdropPath) patch.backdropPath = backdropPath;
    if (logoPath) patch.logoPath = logoPath;
    else if (art.logo === null) patch.logoPath = null;
    if (shotPaths.length > 0) patch.screenshotPaths = shotPaths;

    store.updateGame(local.id, patch);
    updatedTitles.push(patch.title);
  }

  return {
    matchedCount: matchedPairs.length,
    updatedTitles,
    localTotal: localGames.length,
    cloudTotal: cloudGames.length,
    unmatchedLocalCount: localGames.length - matchedPairs.length,
    skippedCloudOnlyCount: Math.max(0, cloudGames.length - matchedPairs.length)
  };
}

module.exports = {
  checkCloudStatus,
  pushScrapedToCloud,
  pullMatchingFromCloud
};
