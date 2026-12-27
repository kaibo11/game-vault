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
        defaultScraperSource: 'steam',
        cloudServerUrl: 'http://192.168.71.38:8888',
        cloudUsername: 'root',
        cloudPassword: '1',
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

  _hydrateGame(game) {
    const v = game.artworkVersion || 1;
    const exeExists = game.exePath ? fs.existsSync(game.exePath) : false;
    return {
      ...game,
      exeExists,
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

  findByExePath(exePath) {
    if (!exePath) return null;
    const norm = path.normalize(exePath).toLowerCase();
    return this.data.games.find((g) => g.exePath && path.normalize(g.exePath).toLowerCase() === norm) || null;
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
