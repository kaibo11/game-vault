const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class LibraryStore {
  constructor(userDataPath) {
    this.baseDir = path.join(userDataPath, 'game-vault-data');
    this.dbPath = path.join(this.baseDir, 'library.json');
    this.artworkDir = path.join(this.baseDir, 'artwork');
    this.data = {
      games: [],
      settings: {
        scanFolders: [],
        posterScale: 1,
        minimizeOnLaunch: false,
        autoReturn: true,
        autoUpdate: true,
        minimizeToTrayOnClose: true,
        gamepadSummonCombo: 'back_start',
        gamepadGuideEnabled: true,
        defaultScraperSource: 'steam',
        multiLaunchDelayMs: 1500,
        cloudServerUrl: 'http://192.168.71.38:8888',
        cloudUsername: '',
        cloudPassword: '',
        sortBy: 'addedAt',
        sortOrder: 'desc',
        viewMode: 'grid'
      }
    };
    this._ensureDirs();
    this._load();
  }

  _ensureDirs() {
    fs.mkdirSync(this.baseDir, { recursive: true });
    fs.mkdirSync(this.artworkDir, { recursive: true });
  }

  _load() {
    if (!fs.existsSync(this.dbPath)) {
      this._save();
      return;
    }
    try {
      const raw = fs.readFileSync(this.dbPath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.games)) {
        this.data.games = parsed.games;
      }
      if (parsed.settings && typeof parsed.settings === 'object') {
        this.data.settings = { ...this.data.settings, ...parsed.settings };
        // Preserve the old global opt-out until the user enables Guide.
        if (parsed.settings.gamepadSummonCombo === 'off' && !Object.hasOwn(parsed.settings, 'gamepadGuideEnabled')) {
          this.data.settings.gamepadGuideEnabled = false;
        }
      }
    } catch (err) {
      console.error('[Store] Failed to load library.json, backing up corrupted file:', err);
      const backupPath = `${this.dbPath}.corrupt.${Date.now()}`;
      try {
        fs.copyFileSync(this.dbPath, backupPath);
      } catch (_) {}
      this._save();
    }
  }

  _save() {
    const tmpPath = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, this.dbPath);
  }

  getArtworkDir(gameId) {
    const dir = path.join(this.artworkDir, gameId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getMediaUrl(relPath, version) {
    if (!relPath) return null;
    const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const v = version ? `?v=${version}` : '';
    return `media://artwork/${normalized}${v}`;
  }

  resolveMediaPath(relPath) {
    const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const full = path.join(this.artworkDir, safeRel);
    if (!full.startsWith(this.artworkDir)) {
      return null;
    }
    return full;
  }

  _buildLaunchProfiles(game) {
    const mainExists = game.exePath ? fs.existsSync(game.exePath) : false;
    const profiles = [
      {
        id: 'main',
        name: game.mainInstanceName || '主客户端',
        exePath: game.exePath || '',
        launchArgs: game.launchArgs || '',
        exeExists: mainExists,
        isMain: true
      }
    ];
    if (Array.isArray(game.instances)) {
      for (const inst of game.instances) {
        if (!inst || !inst.id) continue;
        profiles.push({
          id: inst.id,
          name: inst.name || '分身客户端',
          exePath: inst.exePath || '',
          launchArgs: inst.launchArgs || '',
          exeExists: inst.exePath ? fs.existsSync(inst.exePath) : false,
          isMain: false
        });
      }
    }
    return profiles;
  }

  _hydrateGame(game) {
    const v = game.artworkVersion || 1;
    const launchProfiles = this._buildLaunchProfiles(game);
    const exeExists = launchProfiles[0]?.exeExists || false;
    return {
      ...game,
      exeExists,
      launchProfiles,
      posterUrl: this.getMediaUrl(game.posterPath, v),
      backdropUrl: this.getMediaUrl(game.backdropPath, v),
      logoUrl: this.getMediaUrl(game.logoPath, v),
      iconUrl: this.getMediaUrl(game.iconPath, v),
      screenshotUrls: Array.isArray(game.screenshotPaths)
        ? game.screenshotPaths.map((p) => this.getMediaUrl(p, v)).filter(Boolean)
        : []
    };
  }

  getAllGames() {
    return this.data.games.map((g) => this._hydrateGame(g));
  }

  getGameById(id) {
    const game = this.data.games.find((g) => g.id === id);
    return game ? this._hydrateGame(game) : null;
  }

  getRawGameById(id) {
    return this.data.games.find((g) => g.id === id) || null;
  }

  getLaunchProfile(gameId, instanceId = 'main') {
    const raw = this.getRawGameById(gameId);
    if (!raw) return null;
    const profiles = this._buildLaunchProfiles(raw);
    return profiles.find((p) => p.id === instanceId) || profiles[0] || null;
  }

  findByExePath(exePath) {
    if (!exePath) return null;
    const norm = path.normalize(exePath).toLowerCase();
    return (
      this.data.games.find((g) => {
        if (g.exePath && path.normalize(g.exePath).toLowerCase() === norm) return true;
        if (Array.isArray(g.instances)) {
          return g.instances.some((inst) => inst?.exePath && path.normalize(inst.exePath).toLowerCase() === norm);
        }
        return false;
      }) || null
    );
  }

  addGame(input) {
    const existing = this.findByExePath(input.exePath);
    if (existing) {
      return { duplicate: true, game: this._hydrateGame(existing) };
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    const game = {
      id,
      title: (input.title || '未命名游戏').trim(),
      originalTitle: input.originalTitle || '',
      exePath: input.exePath || '',
      installDir: input.installDir || (input.exePath ? path.dirname(input.exePath) : ''),
      launchArgs: input.launchArgs || '',
      mainInstanceName: input.mainInstanceName || '主客户端',
      instances: Array.isArray(input.instances) ? input.instances : [],
      steamAppId: input.steamAppId || null,
      scraped: Boolean(input.scraped),
      description: input.description || '',
      releaseDate: input.releaseDate || '',
      releaseYear: input.releaseYear || '',
      developers: Array.isArray(input.developers) ? input.developers : [],
      publishers: Array.isArray(input.publishers) ? input.publishers : [],
      genres: Array.isArray(input.genres) ? input.genres : [],
      metacritic: input.metacritic ?? null,
      reviewScore: input.reviewScore ?? null,
      reviewDesc: input.reviewDesc || '',
      posterPath: input.posterPath || null,
      backdropPath: input.backdropPath || null,
      logoPath: input.logoPath || null,
      iconPath: input.iconPath || null,
      screenshotPaths: Array.isArray(input.screenshotPaths) ? input.screenshotPaths : [],
      artworkVersion: now,
      favorite: Boolean(input.favorite),
      playCount: 0,
      playTimeSeconds: 0,
      lastPlayedAt: null,
      addedAt: now,
      updatedAt: now
    };

    this.data.games.unshift(game);
    this._save();
    return { duplicate: false, game: this._hydrateGame(game) };
  }

  updateGame(id, patch) {
    const idx = this.data.games.findIndex((g) => g.id === id);
    if (idx === -1) return null;
    const current = this.data.games[idx];
    const allowed = [
      'title', 'originalTitle', 'exePath', 'installDir', 'launchArgs',
      'mainInstanceName', 'instances',
      'steamAppId', 'scraped', 'description', 'releaseDate', 'releaseYear',
      'developers', 'publishers', 'genres', 'metacritic', 'reviewScore',
      'reviewDesc', 'posterPath', 'backdropPath', 'logoPath', 'iconPath',
      'screenshotPaths', 'artworkVersion', 'favorite', 'playCount',
      'playTimeSeconds', 'lastPlayedAt'
    ];
    const next = { ...current, updatedAt: Date.now() };
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        next[key] = patch[key];
      }
    }
    if (patch.exePath && !patch.installDir) {
      next.installDir = path.dirname(patch.exePath);
    }
    this.data.games[idx] = next;
    this._save();
    return this._hydrateGame(next);
  }

  deleteGame(id) {
    const idx = this.data.games.findIndex((g) => g.id === id);
    if (idx === -1) return false;
    this.data.games.splice(idx, 1);
    this._save();

    const dir = path.join(this.artworkDir, id);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {}
    return true;
  }

  copyCustomArtwork(gameId, sourceFilePath, kind) {
    if (!fs.existsSync(sourceFilePath)) {
      throw new Error('图片文件不存在');
    }
    const ext = (path.extname(sourceFilePath) || '.jpg').toLowerCase();
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? ext : '.jpg';
    const dir = this.getArtworkDir(gameId);
    const filename = `${kind}${safeExt}`;
    const dest = path.join(dir, filename);
    fs.copyFileSync(sourceFilePath, dest);
    const relPath = `${gameId}/${filename}`;
    const patch = { artworkVersion: Date.now() };
    if (kind === 'poster') patch.posterPath = relPath;
    else if (kind === 'backdrop') patch.backdropPath = relPath;
    else if (kind === 'logo') patch.logoPath = relPath;
    return this.updateGame(gameId, patch);
  }

  addInstance(gameId, input) {
    const raw = this.getRawGameById(gameId);
    if (!raw) throw new Error('游戏不存在');
    const exePath = String(input.exePath || '').trim();
    if (!exePath) throw new Error('请选择可执行文件路径');
    const instances = Array.isArray(raw.instances) ? [...raw.instances] : [];
    const inst = {
      id: crypto.randomUUID().slice(0, 8),
      name: String(input.name || '').trim() || `分身 ${instances.length + 2}`,
      exePath,
      launchArgs: String(input.launchArgs || '').trim()
    };
    instances.push(inst);
    return this.updateGame(gameId, { instances });
  }

  updateInstance(gameId, instanceId, input) {
    const raw = this.getRawGameById(gameId);
    if (!raw) throw new Error('游戏不存在');
    if (instanceId === 'main') {
      const patch = {};
      if (input.name !== undefined) patch.mainInstanceName = String(input.name || '').trim() || '主客户端';
      if (input.exePath !== undefined) {
        patch.exePath = String(input.exePath || '').trim();
        if (patch.exePath) patch.installDir = path.dirname(patch.exePath);
      }
      if (input.launchArgs !== undefined) patch.launchArgs = String(input.launchArgs || '').trim();
      return this.updateGame(gameId, patch);
    }
    const instances = Array.isArray(raw.instances) ? [...raw.instances] : [];
    const idx = instances.findIndex((i) => i.id === instanceId);
    if (idx === -1) throw new Error('未找到该多开实例');
    instances[idx] = {
      ...instances[idx],
      name: input.name !== undefined ? String(input.name || '').trim() || instances[idx].name : instances[idx].name,
      exePath: input.exePath !== undefined ? String(input.exePath || '').trim() : instances[idx].exePath,
      launchArgs: input.launchArgs !== undefined ? String(input.launchArgs || '').trim() : instances[idx].launchArgs
    };
    return this.updateGame(gameId, { instances });
  }

  deleteInstance(gameId, instanceId) {
    const raw = this.getRawGameById(gameId);
    if (!raw) throw new Error('游戏不存在');
    if (instanceId === 'main') {
      throw new Error('主客户端不能删除，如需修改请点击编辑');
    }
    const instances = (Array.isArray(raw.instances) ? raw.instances : []).filter((i) => i.id !== instanceId);
    return this.updateGame(gameId, { instances });
  }

  getSettings() {
    return { ...this.data.settings };
  }

  updateSettings(patch) {
    this.data.settings = { ...this.data.settings, ...patch };
    this._save();
    return { ...this.data.settings };
  }
}

module.exports = { LibraryStore };
