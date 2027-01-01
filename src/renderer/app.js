const state = {
  games: [],
  fullscreen: false,
  runningMap: {}, // { [gameId]: string[] of instanceIds }
  settings: {
    posterScale: 1,
    minimizeOnLaunch: false,
    multiLaunchDelayMs: 1500,
    sortBy: 'addedAt',
    viewMode: 'grid'
  },
  filter: 'all', // all | recent | favorites | unscraped | genre:<name>
  search: '',
  selectedGameId: null,
  heroIndex: 0,
  scannedItems: [],
  scrapeTargetGameId: null,
  scrapeSource: 'steam',
  scrapeSearchResults: [],
  quickLaunchGameId: null
};

function getRunningInstances(gameId) {
  return Array.isArray(state.runningMap[gameId]) ? state.runningMap[gameId] : [];
}
function isGameRunning(gameId) {
  return getRunningInstances(gameId).length > 0;
}
function isInstanceRunning(gameId, instanceId) {
  return getRunningInstances(gameId).includes(instanceId);
}

const $ = (id) => document.getElementById(id);

// Utilities
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatPlayTime(seconds) {
  const sec = Number(seconds || 0);
  if (sec < 60) return sec > 0 ? '不到 1 分钟' : '0 分钟';
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hrs = (mins / 60).toFixed(1).replace(/\.0$/, '');
  return `${hrs} 小时`;
}

function formatRelativeDate(ts) {
  if (!ts) return '从未游玩';
  const d = new Date(ts);
  const diffDays = Math.floor((Date.now() - ts) / 86400000);
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays < 7) return `${diffDays} 天前`;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatFileSize(bytes) {
  if (!bytes) return '';
  if (bytes > 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function titleGradient(title) {
  let hash = 0;
  const s = String(title || 'Game');
  for (let i = 0; i < s.length; i++) {
    hash = s.charCodeAt(i) + ((hash << 5) - hash);
  }
  const h1 = Math.abs(hash) % 360;
  const h2 = (h1 + 48) % 360;
  return `linear-gradient(150deg, hsl(${h1}, 42%, 22%) 0%, hsl(${h2}, 48%, 13%) 100%)`;
}

function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3000);
}

// Data Filtering & Sorting
function getFilteredGames() {
  const q = state.search.trim().toLowerCase();
  let list = state.games.filter((g) => {
    if (state.filter === 'recent' && !g.lastPlayedAt) return false;
    if (state.filter === 'favorites' && !g.favorite) return false;
    if (state.filter === 'unscraped' && g.scraped) return false;
    if (state.filter.startsWith('genre:')) {
      const targetGenre = state.filter.slice(6);
      if (!Array.isArray(g.genres) || !g.genres.includes(targetGenre)) return false;
    }
    if (q) {
      const hay = [
        g.title,
        g.originalTitle,
        ...(g.genres || []),
        ...(g.developers || []),
        ...(g.publishers || [])
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sortBy = state.filter === 'recent' ? 'lastPlayedAt' : state.settings.sortBy || 'addedAt';
  list.sort((a, b) => {
    if (sortBy === 'title') {
      return (a.title || '').localeCompare(b.title || '', 'zh-CN');
    }
    if (sortBy === 'rating') {
      return (b.reviewScore || b.metacritic || 0) - (a.reviewScore || a.metacritic || 0);
    }
    return (b[sortBy] || 0) - (a[sortBy] || 0);
  });

  return list;
}

// Rendering
function renderSidebar() {
  const total = state.games.length;
  const recent = state.games.filter((g) => g.lastPlayedAt).length;
  const favs = state.games.filter((g) => g.favorite).length;
  const unscraped = state.games.filter((g) => !g.scraped).length;

  $('countAll').textContent = total;
  $('countRecent').textContent = recent;
  $('countFavorites').textContent = favs;
  $('countUnscraped').textContent = unscraped;

  const badge = $('unscrapedBadge');
  if (unscraped > 0) {
    badge.textContent = unscraped;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  // Stats footer
  $('statTotalGames').textContent = `${total} 款`;
  const totalSec = state.games.reduce((acc, g) => acc + (g.playTimeSeconds || 0), 0);
  $('statTotalTime').textContent = formatPlayTime(totalSec);

  // Active state on static nav items
  document.querySelectorAll('.sidebar .nav-item[data-filter]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === state.filter);
  });

  // Dynamic Genres
  const genreCounts = new Map();
  for (const g of state.games) {
    for (const genre of g.genres || []) {
      genreCounts.set(genre, (genreCounts.get(genre) || 0) + 1);
    }
  }
  const sortedGenres = Array.from(genreCounts.entries()).sort((a, b) => b[1] - a[1]);
  const genreList = $('genreList');
  if (sortedGenres.length === 0) {
    genreList.innerHTML = '<div class="genre-empty">刮削后自动生成类型</div>';
  } else {
    genreList.innerHTML = sortedGenres
      .map(([genre, count]) => {
        const key = `genre:${genre}`;
        const active = state.filter === key ? 'active' : '';
        return `
          <button class="nav-item ${active}" data-genre="${escapeHtml(genre)}">
            <span>${escapeHtml(genre)}</span>
            <span class="nav-count">${count}</span>
          </button>
        `;
      })
      .join('');

    genreList.querySelectorAll('button[data-genre]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.filter = `genre:${btn.dataset.genre}`;
        closeDetail();
        renderAll();
      });
    });
  }
}

function getHeroCandidates() {
  const withArt = state.games.filter((g) => g.backdropUrl || g.posterUrl);
  return withArt.length > 0 ? withArt : state.games;
}

function renderHero() {
  const banner = $('heroBanner');
  const shouldShow =
    state.games.length > 0 && state.filter === 'all' && !state.search.trim();

  if (!shouldShow) {
    banner.classList.add('hidden');
    return;
  }

  const candidates = getHeroCandidates();
  if (candidates.length === 0) {
    banner.classList.add('hidden');
    return;
  }

  if (state.heroIndex >= candidates.length) state.heroIndex = 0;
  const game = candidates[state.heroIndex];
  banner.classList.remove('hidden');

  const bgUrl = game.backdropUrl || game.posterUrl;
  const heroBg = $('heroBackdrop');
  if (bgUrl) {
    heroBg.style.backgroundImage = `url("${bgUrl}")`;
  } else {
    heroBg.style.backgroundImage = titleGradient(game.title);
  }

  $('heroYear').textContent = game.releaseYear || (game.developers?.[0] || '');

  const ratingEl = $('heroRating');
  if (game.reviewScore) {
    ratingEl.textContent = `★ ${game.reviewScore}% ${game.reviewDesc || ''}`.trim();
    ratingEl.classList.remove('hidden');
  } else if (game.metacritic) {
    ratingEl.textContent = `Metacritic ${game.metacritic}`;
    ratingEl.classList.remove('hidden');
  } else {
    ratingEl.classList.add('hidden');
  }

  const logoEl = $('heroLogo');
  const titleEl = $('heroTitle');
  if (game.logoUrl) {
    logoEl.src = game.logoUrl;
    logoEl.classList.remove('hidden');
    titleEl.classList.add('hidden');
  } else {
    logoEl.classList.add('hidden');
    titleEl.textContent = game.title;
    titleEl.classList.remove('hidden');
  }

  $('heroGenres').innerHTML = (game.genres || [])
    .slice(0, 4)
    .map((g) => `<span class="genre-chip">${escapeHtml(g)}</span>`)
    .join('');

  $('heroDesc').textContent =
    game.description || '点击「刮削 / 重新识别」自动拉取游戏高清海报、背景大图与中文简介。';

  const runningCnt = getRunningInstances(game.id).length;
  const profiles = game.launchProfiles || [];
  if (runningCnt > 0) {
    $('heroLaunchText').textContent = profiles.length > 1 ? `运行中 (${runningCnt}/${profiles.length})` : '运行中...';
  } else {
    $('heroLaunchText').textContent = profiles.length > 1 ? `多开启动 (${profiles.length})` : '立即启动';
  }

  $('heroLaunchBtn').onclick = () => triggerPlayAction(game.id);
  const heroStopBtn = $('heroStopBtn');
  heroStopBtn.classList.toggle('hidden', runningCnt === 0);
  heroStopBtn.onclick = () => stopAllInstances(game.id);
  $('heroDetailBtn').onclick = () => openDetail(game.id);
  $('heroNextBtn').classList.toggle('hidden', candidates.length <= 1);
  $('heroNextBtn').onclick = () => {
    state.heroIndex = (state.heroIndex + 1) % candidates.length;
    renderHero();
  };
}

function getSectionLabel() {
  if (state.search.trim()) return `搜索「${state.search.trim()}」`;
  if (state.filter === 'all') return '全部游戏';
  if (state.filter === 'recent') return '最近游玩';
  if (state.filter === 'favorites') return '我的收藏';
  if (state.filter === 'unscraped') return '待刮削游戏';
  if (state.filter.startsWith('genre:')) return state.filter.slice(6);
  return '游戏库';
}

function renderGames() {
  const emptyState = $('emptyState');
  const libraryView = $('libraryView');

  if (state.fullscreen) setTvArt(null);
  if (state.games.length === 0) {
    emptyState.classList.remove('hidden');
    libraryView.classList.add('hidden');
    return;
  }

  emptyState.classList.add('hidden');
  libraryView.classList.remove('hidden');

  const games = getFilteredGames();
  $('sectionTitle').textContent = getSectionLabel();
  $('sectionCount').textContent = `${games.length} 款`;

  const container = $('gamesContainer');
  const noMatch = $('noMatchState');

  if (games.length === 0) {
    container.innerHTML = '';
    noMatch.classList.remove('hidden');
    return;
  }
  noMatch.classList.add('hidden');

  const isList = !state.fullscreen && state.settings.viewMode === 'list';
  container.className = isList ? 'poster-list' : 'poster-grid';

  if (isList) {
    container.innerHTML = games.map((g) => renderListRow(g)).join('');
  } else {
    container.innerHTML = games.map((g) => renderPosterCard(g)).join('');
  }

  if (state.fullscreen) setTvArt(games[0]?.id);
  // Bind card interactions
  container.querySelectorAll('[data-game-id]').forEach((el) => {
    const id = el.dataset.gameId;
    if (state.fullscreen) el.addEventListener('pointerenter', () => setTvArt(id));
    el.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      openDetail(id);
    });
    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      triggerPlayAction(id);
    });
  });

  container.querySelectorAll('button[data-action]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      if (action === 'play') triggerPlayAction(id);
      else if (action === 'stop') stopAllInstances(id);
      else if (action === 'fav') toggleFavorite(id);
      else if (action === 'scrape') openScrapeModal(id);
      else if (action === 'edit') openEditModal(id);
    });
  });
}

function renderPosterCard(g) {
  const runningCnt = getRunningInstances(g.id).length;
  const isRunning = runningCnt > 0;
  const profileCount = (g.launchProfiles || []).length;
  const subParts = [];
  if (g.releaseYear) subParts.push(g.releaseYear);
  if (g.genres?.length) subParts.push(g.genres[0]);
  if (g.playTimeSeconds > 60) subParts.push(formatPlayTime(g.playTimeSeconds));
  const subtitle = subParts.join(' · ') || (g.scraped ? '已刮削' : '双击直接启动 EXE');

  let topLeftBadge = '';
  if (isRunning) {
    topLeftBadge = `<span class="running-dot-badge">${profileCount > 1 ? `运行中 ${runningCnt}/${profileCount}` : '运行中'}</span>`;
  } else if (g.reviewScore) {
    topLeftBadge = `<span class="score-pill">★ ${g.reviewScore}%</span>`;
  } else if (!g.scraped) {
    topLeftBadge = '<span class="unscraped-pill">待刮削</span>';
  }

  const topRightBadge = profileCount > 1 ? `<span class="multi-badge">×${profileCount} 多开</span>` : '';

  const artHtml = g.posterUrl
    ? `<img class="poster-img" src="${escapeHtml(g.posterUrl)}" alt="${escapeHtml(g.title)}" loading="lazy" />`
    : `<div class="poster-fallback" style="background:${titleGradient(g.title)}">
         ${g.iconUrl ? `<img class="poster-fallback-icon" src="${escapeHtml(g.iconUrl)}" alt="" />` : ''}
         <div class="poster-fallback-title">${escapeHtml(g.title)}</div>
         <div class="poster-fallback-hint">点击刮削封面</div>
       </div>`;

  return `
    <article class="poster-card" data-game-id="${g.id}" title="${escapeHtml(g.title)}（单击看详情 / 双击${profileCount > 1 ? '选择多开实例' : '启动 EXE'}）">
      <div class="poster-frame">
        ${artHtml}
        <div class="poster-top-badges">
          ${topLeftBadge}
          ${topRightBadge}
        </div>
        <div class="poster-hover-overlay">
          <div class="hover-top-actions">
            <button class="mini-glass-btn fav ${g.favorite ? 'active' : ''}" data-action="fav" data-id="${g.id}" title="${g.favorite ? '取消收藏' : '加入收藏'}">
              <svg viewBox="0 0 24 24" fill="${g.favorite ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
                <path d="M12 20.5l-1.4-1.3C5.4 14.5 2 11.4 2 7.6 2 4.5 4.4 2.2 7.4 2.2c1.7 0 3.4.8 4.6 2.1 1.2-1.3 2.9-2.1 4.6-2.1 3 0 5.4 2.3 5.4 5.4 0 3.8-3.4 6.9-8.6 11.6L12 20.5z"/>
              </svg>
            </button>
          </div>
          <div class="hover-center-play">
            ${isRunning && profileCount <= 1
              ? `<button class="play-circle-btn stop-mode" data-action="stop" data-id="${g.id}" title="关闭正在运行的游戏">
                   <svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
                 </button>`
              : `<button class="play-circle-btn" data-action="play" data-id="${g.id}" title="${profileCount > 1 ? '选择多开实例 / 关闭' : '立即启动 EXE'}">
                   <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
                 </button>`}
          </div>
          <div class="hover-bottom-actions">
            <button class="mini-glass-btn" data-action="scrape" data-id="${g.id}" title="刮削匹配">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>
              刮削
            </button>
            <button class="mini-glass-btn" data-action="edit" data-id="${g.id}" title="编辑游戏">编辑</button>
          </div>
        </div>
      </div>
      <div class="poster-caption">
        <div class="poster-title">${escapeHtml(g.title)}</div>
        <div class="poster-sub">${escapeHtml(state.fullscreen ? subParts.join(' · ') : subtitle)}</div>
      </div>
    </article>
  `;
}

function renderListRow(g) {
  const runningCnt = getRunningInstances(g.id).length;
  const isRunning = runningCnt > 0;
  const profileCount = (g.launchProfiles || []).length;
  const thumb = g.posterUrl
    ? `<img src="${escapeHtml(g.posterUrl)}" alt="" />`
    : `<div class="poster-fallback" style="background:${titleGradient(g.title)}; padding:6px;">
         ${g.iconUrl ? `<img style="width:28px;height:28px;object-fit:contain" src="${escapeHtml(g.iconUrl)}" alt="" />` : ''}
       </div>`;

  return `
    <div class="list-row" data-game-id="${g.id}">
      <div class="list-thumb">${thumb}</div>
      <div class="list-info">
        <div class="list-title-line">
          <span class="list-title">${escapeHtml(g.title)}</span>
          ${isRunning ? `<span class="running-dot-badge">${profileCount > 1 ? `运行中 ${runningCnt}/${profileCount}` : '运行中'}</span>` : ''}
          ${profileCount > 1 ? `<span class="multi-badge">×${profileCount} 多开</span>` : ''}
          ${g.reviewScore ? `<span class="score-pill">★ ${g.reviewScore}%</span>` : ''}
          ${!g.scraped ? '<span class="unscraped-pill">待刮削</span>' : ''}
        </div>
        <div class="list-meta">
          <span>${escapeHtml((g.genres || []).slice(0, 3).join(' / ') || '未分类')}</span>
          <span>游玩：${formatPlayTime(g.playTimeSeconds)}</span>
          <span>上次：${formatRelativeDate(g.lastPlayedAt)}</span>
        </div>
      </div>
      <div class="list-actions">
        <button class="btn btn-glass" data-action="scrape" data-id="${g.id}">刮削</button>
        ${isRunning ? `<button class="btn btn-stop" data-action="stop" data-id="${g.id}">关闭</button>` : ''}
        <button class="btn btn-play" data-action="play" data-id="${g.id}">
          <svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
          启动
        </button>
      </div>
    </div>
  `;
}

// Detail View
function openDetail(gameId) {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  state.selectedGameId = gameId;

  const overlay = $('detailOverlay');
  overlay.classList.remove('hidden');

  const bgUrl = game.backdropUrl || game.posterUrl;
  $('detailBackdrop').style.backgroundImage = bgUrl ? `url("${bgUrl}")` : titleGradient(game.title);

  const posterImg = $('detailPosterImg');
  const posterFallback = $('detailPosterFallback');
  if (game.posterUrl) {
    posterImg.src = game.posterUrl;
    posterImg.classList.remove('hidden');
    posterFallback.classList.add('hidden');
  } else {
    posterImg.classList.add('hidden');
    posterFallback.classList.remove('hidden');
    posterFallback.style.background = titleGradient(game.title);
    posterFallback.innerHTML = `
      ${game.iconUrl ? `<img class="poster-fallback-icon" src="${escapeHtml(game.iconUrl)}" alt="" />` : ''}
      <div class="poster-fallback-title">${escapeHtml(game.title)}</div>
    `;
  }

  $('detailTitle').textContent = game.title;
  const profiles = game.launchProfiles || [];
  const runningCnt = getRunningInstances(game.id).length;
  const isRunning = runningCnt > 0;
  const runningPill = $('detailRunningPill');
  runningPill.classList.toggle('hidden', !isRunning);
  runningPill.textContent = profiles.length > 1 ? `● 运行中 (${runningCnt}/${profiles.length})` : '● 运行中';

  $('detailLaunchText').textContent =
    profiles.length > 1 ? `启动${profiles[0]?.name || '主客户端'}` : isRunning ? '运行中（再次启动）' : '开始游戏';

  const launchAllBtn = $('detailLaunchAllBtn');
  if (profiles.length > 1) {
    launchAllBtn.classList.remove('hidden');
    $('detailLaunchAllText').textContent = `一键全部多开 (${profiles.length})`;
  } else {
    launchAllBtn.classList.add('hidden');
  }

  const stopBtn = $('detailStopBtn');
  stopBtn.classList.toggle('hidden', !isRunning);
  $('detailStopText').textContent =
    profiles.length > 1 && runningCnt > 1 ? `关闭全部 (${runningCnt})` : '关闭游戏';

  const metaItems = [];
  if (game.releaseYear) metaItems.push(game.releaseYear);
  if (game.developers?.length) metaItems.push(`开发商：${game.developers.join(', ')}`);
  if (game.publishers?.length && game.publishers[0] !== game.developers?.[0]) {
    metaItems.push(`发行商：${game.publishers.join(', ')}`);
  }
  $('detailMetaLine').textContent = metaItems.join('  ·  ') || '本地单机游戏';

  const ratings = [];
  if (game.reviewScore) {
    ratings.push(`<span class="rating-badge">★ Steam ${game.reviewScore}% ${escapeHtml(game.reviewDesc || '')}</span>`);
  }
  if (game.metacritic) {
    ratings.push(`<span class="rating-badge meta">Metacritic ${game.metacritic}</span>`);
  }
  $('detailRatings').innerHTML = ratings.join('');

  $('detailGenres').innerHTML = (game.genres || [])
    .map((genre) => `<span class="genre-chip">${escapeHtml(genre)}</span>`)
    .join('');

  const favBtn = $('detailFavBtn');
  favBtn.classList.toggle('active', Boolean(game.favorite));
  $('detailFavText').textContent = game.favorite ? '已收藏' : '收藏';

  $('detailPlayTime').textContent = formatPlayTime(game.playTimeSeconds);
  $('detailPlayCount').textContent = `${game.playCount || 0} 次`;
  $('detailLastPlayed').textContent = formatRelativeDate(game.lastPlayedAt);
  $('detailReleaseDate').textContent = game.releaseDate || '—';

  $('detailDesc').textContent =
    game.description || (state.fullscreen ? '暂无简介' : '暂无简介。点击右上角「刮削 / 重新识别」即可从 Steam 自动拉取中文简介与截图，或点击「编辑信息」手动填写。');

  // Screenshots
  const shotsBlock = $('detailShotsBlock');
  const shotsGrid = $('detailShots');
  if (game.screenshotUrls?.length) {
    shotsBlock.classList.remove('hidden');
    shotsGrid.innerHTML = game.screenshotUrls
      .map((url) => `<img class="shot-thumb" src="${escapeHtml(url)}" alt="游戏截图" loading="lazy" />`)
      .join('');
    shotsGrid.querySelectorAll('.shot-thumb').forEach((img) => {
      img.addEventListener('click', () => {
        $('lightboxImg').src = img.src;
        $('lightbox').classList.remove('hidden');
      });
    });
  } else {
    shotsBlock.classList.add('hidden');
  }

  // Multi-Instance Launch Profiles list
  $('multiDelaySelect').value = String(state.settings.multiLaunchDelayMs ?? 1500);
  const instContainer = $('detailInstancesList');
  instContainer.innerHTML = profiles
    .map((p) => {
      const pRunning = isInstanceRunning(game.id, p.id);
      const statusBadge = pRunning
        ? '<span class="running-dot-badge">运行中</span>'
        : p.exeExists
          ? '<span class="exe-badge">EXE 就绪</span>'
          : '<span class="exe-badge missing">文件缺失</span>';

      return `
        <div class="instance-card ${pRunning ? 'running' : ''}">
          <div class="instance-info">
            <div class="instance-head">
              <span class="instance-name">${escapeHtml(p.name)}</span>
              ${p.isMain ? '<span class="badge-soft">主</span>' : '<span class="badge-soft green">多开分身</span>'}
              ${statusBadge}
            </div>
            <div class="instance-path">${escapeHtml(p.exePath || '未设置路径')}</div>
            ${p.launchArgs ? `<div class="muted">启动参数：<code>${escapeHtml(p.launchArgs)}</code></div>` : ''}
          </div>
          <div class="instance-actions">
            <button class="btn btn-play" data-inst-action="launch" data-inst-id="${escapeHtml(p.id)}">启动</button>
            <button class="btn ${pRunning ? 'btn-stop' : 'btn-danger-subtle'}" data-inst-action="stop" data-inst-id="${escapeHtml(p.id)}" title="${pRunning ? '立即关闭该实例' : '尝试按进程名强制关闭'}">关闭</button>
            <button class="btn btn-glass" data-inst-action="folder" data-inst-id="${escapeHtml(p.id)}">目录</button>
            <button class="btn btn-glass" data-inst-action="edit" data-inst-id="${escapeHtml(p.id)}">编辑</button>
            ${p.isMain ? '' : `<button class="btn btn-danger-subtle" data-inst-action="delete" data-inst-id="${escapeHtml(p.id)}">删除</button>`}
          </div>
        </div>
      `;
    })
    .join('');

  instContainer.querySelectorAll('button[data-inst-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.instAction;
      const instId = btn.dataset.instId;
      if (action === 'launch') {
        launchGame(game.id, instId);
      } else if (action === 'stop') {
        stopGame(game.id, instId);
      } else if (action === 'folder') {
        const ok = await window.api.openGameFolder(game.id, instId);
        if (!ok) showToast('找不到该实例目录', 'error');
      } else if (action === 'edit') {
        openInstanceModal(game.id, instId);
      } else if (action === 'delete') {
        const prof = profiles.find((x) => x.id === instId);
        if (!confirm(`确定要移除多开实例「${prof?.name || ''}」吗？（不会删除硬盘里的游戏文件）`)) return;
        const updated = await window.api.deleteInstance(game.id, instId);
        upsertGameInState(updated);
        showToast('已移除该多开实例');
      }
    });
  });
}

function closeDetail() {
  state.selectedGameId = null;
  $('detailOverlay').classList.add('hidden');
}

function renderAll() {
  document.documentElement.style.setProperty('--poster-scale', state.settings.posterScale || 1);
  $('posterScaleSlider').value = state.settings.posterScale || 1;
  $('sortSelect').value = state.settings.sortBy || 'addedAt';
  $('viewGridBtn').classList.toggle('active', state.settings.viewMode !== 'list');
  $('viewListBtn').classList.toggle('active', state.settings.viewMode === 'list');

  renderSidebar();
  renderHero();
  renderGames();
  if (state.selectedGameId) {
    const exists = state.games.some((g) => g.id === state.selectedGameId);
    if (exists) openDetail(state.selectedGameId);
    else closeDetail();
  }
  window.gamepadController?.onViewUpdated?.();
}

// Actions
async function refreshLibrary() {
  state.games = await window.api.listGames();
  renderAll();
}

function upsertGameInState(updatedGame) {
  if (!updatedGame) return;
  const idx = state.games.findIndex((g) => g.id === updatedGame.id);
  if (idx >= 0) state.games[idx] = updatedGame;
  else state.games.unshift(updatedGame);
  renderAll();
}

function triggerPlayAction(gameId) {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  if ((game.launchProfiles || []).length > 1) {
    openQuickLaunchModal(gameId);
  } else {
    launchGame(gameId, 'main');
  }
}

async function launchGame(gameId, instanceId = 'main') {
  try {
    const res = await window.api.launchGame(gameId, instanceId);
    if (res?.game) upsertGameInState(res.game);
    const label = res?.instanceName && res.instanceName !== '主客户端' ? ` - ${res.instanceName}` : '';
    if (res?.tracked === false) {
      showToast('已通过系统启动，无法跟踪该进程的快捷菜单和自动返回。');
    } else {
      showToast(`正在启动「${res?.game?.title || '游戏'}${label}」`, 'success');
    }
  } catch (err) {
    const msg = String(err.message || '启动失败，请检查 EXE 路径').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
    showToast(msg, 'error');
  }
}

async function launchAllInstances(gameId) {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  const delayMs = Number(state.settings.multiLaunchDelayMs ?? 1500);
  showToast(`正在按 ${(delayMs / 1000).toFixed(1)} 秒间隔错峰启动全部 ${(game.launchProfiles || []).length} 个客户端...`);
  try {
    const res = await window.api.launchAllInstances(gameId, delayMs);
    if (res?.game) upsertGameInState(res.game);
    if (res.errors?.length) {
      showToast(`已启动 ${res.launchedCount}/${res.total} 个，部分失败：${res.errors[0]}`, 'error');
    } else {
      showToast(`多开完成：已依次启动全部 ${res.launchedCount} 个客户端`, 'success');
    }
  } catch (err) {
    const msg = String(err.message || '多开启动失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
    showToast(msg, 'error');
  }
}

async function stopGame(gameId, instanceId = 'main') {
  try {
    const res = await window.api.stopGame(gameId, instanceId);
    if (res?.game) upsertGameInState(res.game);
    const label = res?.instanceName && res.instanceName !== '主客户端' ? ` - ${res.instanceName}` : '';
    if (res?.ok) {
      showToast(`已关闭「${res?.game?.title || '游戏'}${label}」`, 'success');
    } else {
      showToast('未检测到该游戏正在运行中的进程');
    }
  } catch (err) {
    const msg = String(err.message || '关闭失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
    showToast(msg, 'error');
  }
}

async function stopAllInstances(gameId) {
  try {
    const res = await window.api.stopAllInstances(gameId);
    if (res?.game) upsertGameInState(res.game);
    if (res?.ok) {
      showToast(`已关闭「${res?.game?.title || '游戏'}」（共关闭 ${res.closedCount} 个实例）`, 'success');
    } else {
      showToast('未检测到该游戏正在运行中的进程');
    }
  } catch (err) {
    const msg = String(err.message || '关闭失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
    showToast(msg, 'error');
  }
}

function openInstanceModal(gameId, instanceId = '') {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  $('instGameId').value = gameId;
  $('instId').value = instanceId;
  if (instanceId) {
    const prof = (game.launchProfiles || []).find((p) => p.id === instanceId);
    $('instanceModalTitle').textContent = `编辑启动实例：${prof?.name || ''}`;
    $('instName').value = prof?.name || '';
    $('instExePath').value = prof?.exePath || '';
    $('instLaunchArgs').value = prof?.launchArgs || '';
  } else {
    const nextNum = (game.launchProfiles || []).length + 1;
    $('instanceModalTitle').textContent = `为「${game.title}」添加多开客户端目录`;
    $('instName').value = `小号 ${nextNum - 1}`;
    $('instExePath').value = '';
    $('instLaunchArgs').value = '';
  }
  openModal('instanceModal');
  $('instName').focus();
}

function openQuickLaunchModal(gameId) {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  state.quickLaunchGameId = gameId;
  const profiles = game.launchProfiles || [];
  const delaySec = (Number(state.settings.multiLaunchDelayMs ?? 1500) / 1000).toFixed(1);
  const runningCnt = getRunningInstances(game.id).length;
  $('quickLaunchTitle').textContent = `${game.title} · 多开实例控制`;
  $('quickLaunchAllText').textContent = `⚡ 一键全部多开（${profiles.length} 个，间隔 ${delaySec}s）`;
  $('btnQuickStopAll').classList.toggle('hidden', runningCnt === 0);

  const list = $('quickLaunchList');
  list.innerHTML = profiles
    .map((p) => {
      const running = isInstanceRunning(game.id, p.id);
      return `
        <div class="quick-launch-row ${running ? 'running' : ''}">
          <div class="quick-launch-info">
            <div class="instance-head">
              <span class="instance-name">${escapeHtml(p.name)}</span>
              ${running ? '<span class="running-dot-badge">运行中</span>' : ''}
              ${!p.exeExists ? '<span class="exe-badge missing">文件缺失</span>' : ''}
            </div>
            <div class="quick-launch-sub" title="${escapeHtml(p.exePath)}">${escapeHtml(p.exePath)}</div>
          </div>
          <div class="quick-launch-btns">
            ${running ? `<button class="btn btn-stop" data-ql-stop="${escapeHtml(p.id)}">关闭</button>` : ''}
            <button class="btn btn-play" data-ql-inst="${escapeHtml(p.id)}">启动</button>
          </div>
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('button[data-ql-inst]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const instId = btn.dataset.qlInst;
      closeModal('quickLaunchModal');
      await launchGame(game.id, instId);
    });
  });

  list.querySelectorAll('button[data-ql-stop]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const instId = btn.dataset.qlStop;
      await stopGame(game.id, instId);
      openQuickLaunchModal(game.id);
    });
  });

  openModal('quickLaunchModal');
}

async function toggleFavorite(gameId) {
  const updated = await window.api.toggleFavorite(gameId);
  if (updated) {
    upsertGameInState(updated);
    showToast(updated.favorite ? '已加入收藏' : '已取消收藏');
  }
}

// Modals
function openModal(id) {
  $(id).classList.remove('hidden');
}
function closeModal(id) {
  $(id).classList.add('hidden');
}

function openAddModal() {
  $('gameModalTitle').textContent = '添加单机游戏';
  $('gameFormSubmit').textContent = '添加到海报墙';
  $('formGameId').value = '';
  $('formExePath').value = '';
  $('formTitle').value = '';
  $('formLaunchArgs').value = '';
  $('formDevelopers').value = '';
  $('formReleaseDate').value = '';
  $('formGenres').value = '';
  $('formDesc').value = '';
  $('formAutoScrape').checked = true;
  $('addAutoScrapeWrap').classList.remove('hidden');
  openModal('gameModal');
}

function openEditModal(gameId) {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  $('gameModalTitle').textContent = `编辑：${game.title}`;
  $('gameFormSubmit').textContent = '保存修改';
  $('formGameId').value = game.id;
  $('formExePath').value = game.exePath || '';
  $('formTitle').value = game.title || '';
  $('formLaunchArgs').value = game.launchArgs || '';
  $('formDevelopers').value = (game.developers || []).join(', ');
  $('formReleaseDate').value = game.releaseDate || '';
  $('formGenres').value = (game.genres || []).join(', ');
  $('formDesc').value = game.description || '';
  $('addAutoScrapeWrap').classList.add('hidden');
  openModal('gameModal');
}

const SOURCE_UI_META = {
  steam: {
    label: 'Steam',
    placeholder: '输入游戏名、Steam AppID（如 2358720）或商店链接，回车搜索...',
    hint: '提示：Steam 适合常规 PC 单机，自带高清 2:3 竖版海报与背景大图；若搜不到可一键切到 Bangumi 或 YMGal。'
  },
  bangumi: {
    label: 'Bangumi 番组计划',
    placeholder: '输入中文/日文游戏名，或粘贴 bgm.tv/subject/256076 链接...',
    hint: '提示：Bangumi 原生中文覆盖极全，适合手游、网游、主机模拟、二次元及老游戏。'
  },
  ymgal: {
    label: 'YMGal 月幕 Galgame',
    placeholder: '输入 Galgame 中文名/原名，或粘贴 ymgal.games/GA22374 链接...',
    hint: '提示：YMGal 专精 Galgame / 视觉小说，中文简介、社团与发售日期非常准确。'
  }
};

function setScrapeSource(source, autoSearch = false) {
  state.scrapeSource = SOURCE_UI_META[source] ? source : 'steam';
  const meta = SOURCE_UI_META[state.scrapeSource];
  document.querySelectorAll('#scrapeSourcePills .source-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.source === state.scrapeSource);
  });
  $('scrapeQueryInput').placeholder = meta.placeholder;
  $('scrapeHint').textContent = meta.hint;
  if (autoSearch && $('scrapeQueryInput').value.trim()) {
    runOnlineSearch();
  }
}

function switchScrapeTab(tabName) {
  document.querySelectorAll('.modal-tab[data-scrape-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.scrapeTab === tabName);
  });
  $('scrapeTabSteam').classList.toggle('hidden', tabName !== 'steam');
  $('scrapeTabJson').classList.toggle('hidden', tabName !== 'json');
}

async function openScrapeModal(gameId, defaultTab = 'steam') {
  const game = state.games.find((g) => g.id === gameId);
  if (!game) return;
  state.scrapeTargetGameId = gameId;
  $('scrapeQueryInput').value = game.title || '';
  $('scrapeResults').innerHTML = '';
  $('scrapeJsonInput').value = '';
  $('jsonStatusMsg').textContent = '';
  setScrapeSource(state.settings.defaultScraperSource || 'steam', false);
  switchScrapeTab(defaultTab);
  openModal('scrapeModal');
  if (defaultTab === 'steam') {
    $('scrapeQueryInput').focus();
    await runOnlineSearch();
  } else {
    $('scrapeJsonInput').focus();
  }
}

async function runOnlineSearch() {
  const query = $('scrapeQueryInput').value.trim();
  const container = $('scrapeResults');
  if (!query) return;

  const src = state.scrapeSource;
  const meta = SOURCE_UI_META[src] || SOURCE_UI_META.steam;
  container.innerHTML = `<div class="muted" style="padding:18px;">正在搜索 ${meta.label} 数据库...</div>`;
  try {
    const items = await window.api.searchSource(src, query);
    state.scrapeSearchResults = items || [];
    if (!state.scrapeSearchResults.length) {
      container.innerHTML = `<div class="muted" style="padding:18px;">在 ${meta.label} 未找到「${escapeHtml(query)}」。可以试试切换上方其他数据源，或缩短关键词。</div>`;
      return;
    }
    const thumbClass = src === 'steam' ? 'scrape-thumb' : 'scrape-thumb portrait';
    container.innerHTML = state.scrapeSearchResults
      .map(
        (item, idx) => `
        <div class="scrape-card">
          ${item.thumb ? `<img class="${thumbClass}" src="${escapeHtml(item.thumb)}" alt="" />` : `<div class="${thumbClass}"></div>`}
          <div class="scrape-info">
            <div class="scrape-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
            <div class="scrape-id">${escapeHtml(item.subInfo || `${meta.label} #${item.id}`)}</div>
          </div>
          <button class="btn btn-primary" data-apply-idx="${idx}">应用</button>
        </div>
      `
      )
      .join('');

    container.querySelectorAll('button[data-apply-idx]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const item = state.scrapeSearchResults[Number(btn.dataset.applyIdx)];
        if (!item) return;
        btn.disabled = true;
        btn.textContent = '下载中...';
        try {
          const updated = await window.api.applySourceMatch(
            item.source || src,
            state.scrapeTargetGameId,
            item.id,
            item.extra || {}
          );
          upsertGameInState(updated);
          closeModal('scrapeModal');
          showToast(`已通过 ${meta.label} 刮削「${updated.title}」`, 'success');
        } catch (err) {
          btn.disabled = false;
          btn.textContent = '应用';
          showToast(err.message || '刮削失败，请稍后重试', 'error');
        }
      });
    });
  } catch (err) {
    const cleanMsg = String(err.message || '网络连接异常').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
    container.innerHTML = `<div class="muted" style="padding:18px; color:#fda4af;">搜索失败：${escapeHtml(cleanMsg)}</div>`;
  }
}

// Scan Modal
function openScanModal() {
  state.scannedItems = [];
  $('scanFolderInput').value = '';
  $('scanResultsWrap').classList.add('hidden');
  $('scanList').innerHTML = '';
  $('btnImportScanned').disabled = true;
  $('scanStatusText').textContent = '选择目录后，会自动识别每个游戏子文件夹中的主 EXE（自动跳过卸载/运行库程序）。';
  openModal('scanModal');
}

function renderScannedItems() {
  const wrap = $('scanResultsWrap');
  const list = $('scanList');
  if (state.scannedItems.length === 0) {
    wrap.classList.add('hidden');
    $('btnImportScanned').disabled = true;
    return;
  }
  wrap.classList.remove('hidden');
  const newCount = state.scannedItems.filter((i) => !i.alreadyAdded).length;
  $('scanCountInfo').textContent = `共发现 ${state.scannedItems.length} 个目录，其中 ${newCount} 个为新游戏`;

  list.innerHTML = state.scannedItems
    .map((item, idx) => {
      const options = item.exes
        .map(
          (exe) =>
            `<option value="${escapeHtml(exe.fullPath)}" ${exe.fullPath === item.recommendedExe ? 'selected' : ''}>${escapeHtml(exe.relPath)} (${formatFileSize(exe.size)})</option>`
        )
        .join('');

      return `
        <div class="scan-item ${item.alreadyAdded ? 'already' : ''}" data-scan-idx="${idx}">
          <input type="checkbox" class="scan-check" ${item.alreadyAdded ? 'disabled' : 'checked'} />
          <div>
            <input type="text" class="scan-title-input" value="${escapeHtml(item.suggestedTitle)}" ${item.alreadyAdded ? 'disabled' : ''} />
            <div class="scan-folder-sub">${item.alreadyAdded ? '已在游戏库中 · ' : ''}${escapeHtml(item.folderName)}</div>
          </div>
          <select class="scan-exe-select" ${item.alreadyAdded ? 'disabled' : ''}>${options}</select>
        </div>
      `;
    })
    .join('');

  updateScanImportButton();
  list.querySelectorAll('.scan-check').forEach((cb) => {
    cb.addEventListener('change', updateScanImportButton);
  });
}

function updateScanImportButton() {
  const checked = document.querySelectorAll('#scanList .scan-check:checked').length;
  const btn = $('btnImportScanned');
  btn.disabled = checked === 0;
  btn.textContent = checked > 0 ? `导入选中的 ${checked} 款游戏` : '导入选中游戏';
}

function setTvArt(id) {
  if (!state.fullscreen) return;
  const game = state.games.find(g => g.id === id);
  const art = game?.backdropUrl || game?.posterUrl;
  $('tvArt').style.backgroundImage = art ? 'url("' + art + '")' : '';
}

function applyFullscreen(enabled) {
  if (enabled === state.fullscreen) return;
  state.fullscreen = enabled;
  document.body.classList.toggle('tv', enabled);
  $('tvLabel').textContent = enabled ? '退出全屏' : '全屏海报墙';
  if (enabled) {
    if (state.filter === 'unscraped') state.filter = 'all';
    state.search = $('searchInput').value = '';
    $('clearSearchBtn').classList.add('hidden');
  } else {
    $('tvArt').style.backgroundImage = '';
  }
  renderAll();
}

async function toggleFullscreen() {
  applyFullscreen(await window.api.fullscreen(!state.fullscreen));
}

function bindUpdates() {
  let timer;
  let phase = 'idle';
  const busy = () => state.selectedGameId || Object.keys(state.runningMap).length ||
    document.querySelector('.modal-backdrop:not(.hidden), #lightbox:not(.hidden), #scrapeProgressBar:not(.hidden)');

  function defer() {
    clearInterval(timer);
    timer = null;
    $('updateNotice').classList.add('hidden');
  }

  async function restart(manual) {
    defer();
    if (!await window.api.restartForUpdate(manual)) {
      if (manual) showToast('游戏或任务运行中，稍后可再次尝试');
      $('updateStatus').textContent = '新版已就绪，等待下次启动';
    }
  }

  function display(status, announce = false) {
    if (!status) return;
    phase = status.phase;
    $('currentVersion').textContent = 'v' + status.version;
    $('updateStatus').textContent = status.message;
    $('checkUpdate').disabled = phase === 'checking' || phase === 'disabled';
    $('settingAutoUpdate').disabled = phase === 'disabled';
    $('checkUpdate').textContent = phase === 'ready' ? '重启更新' : '检查更新';
    if (phase !== 'ready') defer();
    if (announce && phase === 'updated') showToast(status.message, 'success');
    if (!announce || phase !== 'ready' || !state.settings.autoUpdate || busy()) return;
    defer();
    let remaining = 10;
    $('updateTitle').textContent = status.message;
    $('updateNotice').classList.remove('hidden');
    function tick() {
      if (busy()) return defer();
      if (remaining <= 0) return restart(false);
      $('updateHint').textContent = remaining-- + ' 秒后自动重启 GameVault';
    }
    timer = setInterval(tick, 1000);
    tick();
  }

  $('settingAutoUpdate').addEventListener('change', async ({ target }) => {
    state.settings = await window.api.updateSettings({ autoUpdate: target.checked });
  });
  $('checkUpdate').addEventListener('click', async () => {
    if (phase === 'ready') return restart(true);
    display(await window.api.checkUpdates());
  });
  $('updateLater').addEventListener('click', defer);
  window.addEventListener('keydown', e => {
    if (timer && e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); defer(); }
  }, true);
  window.api.onUpdateStatus(status => display(status, true));
  window.api.updateStatus().then(status => display(status));
}

// Event Bindings
function bindEvents() {
  bindUpdates();
  $('btnTv').addEventListener('click', toggleFullscreen);
  window.api.onWindowState(({ fullscreen }) => {
    if (typeof fullscreen === 'boolean') applyFullscreen(fullscreen);
  });
  // Window controls
  $('winMin').addEventListener('click', () => window.api.minimizeWindow());
  $('winMax').addEventListener('click', () => window.api.toggleMaximizeWindow());
  $('winClose').addEventListener('click', () => window.api.closeWindow());

  // Search
  const searchInput = $('searchInput');
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    $('clearSearchBtn').classList.toggle('hidden', !state.search);
    renderHero();
    renderGames();
  });
  $('clearSearchBtn').addEventListener('click', () => {
    searchInput.value = '';
    state.search = '';
    $('clearSearchBtn').classList.add('hidden');
    renderHero();
    renderGames();
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      if (!e.repeat) toggleFullscreen();
    } else if (!state.fullscreen && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if (e.key === 'Escape') {
      if (!$('lightbox').classList.contains('hidden')) {
        $('lightbox').classList.add('hidden');
      } else if (document.querySelector('.modal-backdrop:not(.hidden)')) {
        document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
      } else if (state.selectedGameId) {
        closeDetail();
      } else if (state.fullscreen) {
        toggleFullscreen();
      }
    }
  });

  // Sidebar filters
  document.querySelectorAll('.sidebar .nav-item[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      closeDetail();
      renderAll();
    });
  });

  // Toolbar controls
  $('sortSelect').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ sortBy: e.target.value });
    renderGames();
  });
  $('posterScaleSlider').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    state.settings.posterScale = val;
    document.documentElement.style.setProperty('--poster-scale', val);
  });
  $('posterScaleSlider').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ posterScale: Number(e.target.value) });
  });
  $('viewGridBtn').addEventListener('click', async () => {
    state.settings = await window.api.updateSettings({ viewMode: 'grid' });
    renderAll();
  });
  $('viewListBtn').addEventListener('click', async () => {
    state.settings = await window.api.updateSettings({ viewMode: 'list' });
    renderAll();
  });
  $('resetFilterBtn').addEventListener('click', () => {
    state.filter = 'all';
    state.search = '';
    $('searchInput').value = '';
    $('clearSearchBtn').classList.add('hidden');
    renderAll();
  });

  // Top & Empty buttons
  $('btnAddGame').addEventListener('click', openAddModal);
  $('emptyAddBtn').addEventListener('click', openAddModal);
  $('btnScanFolder').addEventListener('click', openScanModal);
  $('emptyScanBtn').addEventListener('click', openScanModal);

  $('btnBatchScrape').addEventListener('click', async () => {
    const res = await window.api.batchScrapeUnscraped();
    if (!res.started) {
      showToast(res.reason || '无需刮削');
    } else {
      showToast(`开始批量刮削 ${res.total} 款游戏...`);
    }
  });

  // Cloud Sync Modal
  async function refreshCloudStatus(silent = false) {
    const url = $('cloudUrlInput').value.trim();
    const banner = $('cloudStatusBanner');
    if (!url) return;
    banner.textContent = '正在检测软路由云端连接...';
    try {
      const st = await window.api.checkCloudStatus(url);
      const timeStr = st.updated_at ? new Date(st.updated_at * 1000).toLocaleString('zh-CN') : '暂无记录';
      banner.textContent = `🟢 已连接软路由云端 · 当前已保存 ${st.count || 0} 款游戏刮削数据（最近更新：${timeStr}）`;
      if (!silent) showToast('软路由连接正常', 'success');
    } catch (err) {
      const msg = String(err.message || '连接失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      banner.textContent = `🔴 连接失败：${msg}`;
      if (!silent) showToast(`连接失败：${msg}`, 'error');
    }
  }

  $('btnCloudSync').addEventListener('click', () => {
    $('cloudUrlInput').value = state.settings.cloudServerUrl || 'http://192.168.71.38:8888';
    $('cloudUserInput').value = state.settings.cloudUsername || '';
    $('cloudPassInput').value = state.settings.cloudPassword || '';
    $('cloudProgressBox').classList.add('hidden');
    $('cloudProgressBox').textContent = '';
    openModal('cloudModal');
    refreshCloudStatus(true);
  });

  $('btnCheckCloud').addEventListener('click', () => refreshCloudStatus(false));

  $('btnCloudPush').addEventListener('click', async () => {
    const btnPush = $('btnCloudPush');
    const btnPull = $('btnCloudPull');
    const box = $('cloudProgressBox');
    btnPush.disabled = true;
    btnPull.disabled = true;
    box.classList.remove('hidden');
    box.textContent = '正在准备上传刮削信息与海报缓存...';
    try {
      const res = await window.api.pushCloudScrapes({
        serverUrl: $('cloudUrlInput').value.trim(),
        username: $('cloudUserInput').value.trim(),
        password: $('cloudPassInput').value,
        mode: $('cloudReplaceMode').checked ? 'replace' : 'merge'
      });
      state.settings = await window.api.getSettings();
      box.textContent = `✅ 上传完成！本次同步 ${res.uploadedCount} 款游戏（含海报/背景/截图），云端当前共保存 ${res.cloudTotal} 款游戏刮削数据。`;
      showToast(`已成功上传 ${res.uploadedCount} 款刮削数据到软路由`, 'success');
      refreshCloudStatus(true);
    } catch (err) {
      const msg = String(err.message || '上传失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      box.textContent = `❌ 上传失败：${msg}`;
      showToast(msg, 'error');
    } finally {
      btnPush.disabled = false;
      btnPull.disabled = false;
    }
  });

  $('btnCloudPull').addEventListener('click', async () => {
    const btnPush = $('btnCloudPush');
    const btnPull = $('btnCloudPull');
    const box = $('cloudProgressBox');
    btnPush.disabled = true;
    btnPull.disabled = true;
    box.classList.remove('hidden');
    box.textContent = '正在从软路由拉取并匹配本地已有游戏...';
    try {
      const res = await window.api.pullCloudScrapes({
        serverUrl: $('cloudUrlInput').value.trim()
      });
      state.settings = await window.api.getSettings();
      await refreshLibrary();
      const matchedPreview = res.updatedTitles?.length
        ? `\n已更新游戏：${res.updatedTitles.slice(0, 8).join('、')}${res.updatedTitles.length > 8 ? ' 等' : ''}`
        : '';
      box.textContent =
        `✅ 导入完成！匹配并更新本地已有游戏 ${res.matchedCount} 款` +
        `（本地共 ${res.localTotal} 款，云端共 ${res.cloudTotal} 款，未在本机安装的游戏已自动跳过）。` +
        matchedPreview;
      showToast(`已从软路由更新 ${res.matchedCount} 款本地游戏刮削信息`, 'success');
    } catch (err) {
      const msg = String(err.message || '导入失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      box.textContent = `❌ 导入失败：${msg}`;
      showToast(msg, 'error');
    } finally {
      btnPush.disabled = false;
      btnPull.disabled = false;
    }
  });

  // Detail View buttons
  $('detailBackBtn').addEventListener('click', closeDetail);
  $('detailLaunchBtn').addEventListener('click', () => {
    if (state.selectedGameId) launchGame(state.selectedGameId, 'main');
  });
  $('detailLaunchAllBtn').addEventListener('click', () => {
    if (state.selectedGameId) launchAllInstances(state.selectedGameId);
  });
  $('detailStopBtn').addEventListener('click', () => {
    if (state.selectedGameId) stopAllInstances(state.selectedGameId);
  });
  $('detailAddInstanceBtn').addEventListener('click', () => {
    if (state.selectedGameId) openInstanceModal(state.selectedGameId, '');
  });
  $('multiDelaySelect').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ multiLaunchDelayMs: Number(e.target.value) });
    showToast(`多开错峰间隔已设为 ${(Number(e.target.value) / 1000).toFixed(1)} 秒`, 'success');
  });

  // Instance Modal events
  $('btnPickInstExe').addEventListener('click', async () => {
    const picked = await window.api.selectExe();
    if (!picked) return;
    $('instExePath').value = picked.exePath;
  });
  $('instanceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const gameId = $('instGameId').value;
    const instId = $('instId').value;
    const payload = {
      name: $('instName').value.trim(),
      exePath: $('instExePath').value.trim(),
      launchArgs: $('instLaunchArgs').value.trim()
    };
    try {
      const updated = instId
        ? await window.api.updateInstance(gameId, instId, payload)
        : await window.api.addInstance(gameId, payload);
      upsertGameInState(updated);
      closeModal('instanceModal');
      showToast(instId ? '已更新启动实例' : '已添加多开客户端目录', 'success');
    } catch (err) {
      const msg = String(err.message || '保存失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      showToast(msg, 'error');
    }
  });

  // Quick Launch Modal events
  $('btnQuickLaunchAll').addEventListener('click', async () => {
    const gid = state.quickLaunchGameId;
    if (!gid) return;
    closeModal('quickLaunchModal');
    await launchAllInstances(gid);
  });
  $('btnQuickStopAll').addEventListener('click', async () => {
    const gid = state.quickLaunchGameId;
    if (!gid) return;
    closeModal('quickLaunchModal');
    await stopAllInstances(gid);
  });
  $('btnQuickOpenDetail').addEventListener('click', () => {
    const gid = state.quickLaunchGameId;
    closeModal('quickLaunchModal');
    if (gid) openDetail(gid);
  });
  $('detailFavBtn').addEventListener('click', () => {
    if (state.selectedGameId) toggleFavorite(state.selectedGameId);
  });
  $('detailOpenFolderBtn').addEventListener('click', async () => {
    if (!state.selectedGameId) return;
    const ok = await window.api.openGameFolder(state.selectedGameId);
    if (!ok) showToast('找不到游戏目录', 'error');
  });
  $('detailScrapeBtn').addEventListener('click', () => {
    if (state.selectedGameId) openScrapeModal(state.selectedGameId);
  });
  $('detailEditBtn').addEventListener('click', () => {
    if (state.selectedGameId) openEditModal(state.selectedGameId);
  });
  $('detailDeleteBtn').addEventListener('click', async () => {
    if (!state.selectedGameId) return;
    const game = state.games.find((g) => g.id === state.selectedGameId);
    if (!game) return;
    if (!confirm(`确定要从海报墙移除「${game.title}」吗？（不会删除电脑里的游戏文件）`)) return;
    await window.api.deleteGame(game.id);
    closeDetail();
    await refreshLibrary();
    showToast(`已移除「${game.title}」`);
  });

  $('detailReplacePosterBtn').addEventListener('click', async () => {
    if (!state.selectedGameId) return;
    const imgPath = await window.api.selectImage();
    if (!imgPath) return;
    const updated = await window.api.setCustomArtwork(state.selectedGameId, imgPath, 'poster');
    upsertGameInState(updated);
    showToast('已更新竖版海报', 'success');
  });
  $('detailReplaceBackdropBtn').addEventListener('click', async () => {
    if (!state.selectedGameId) return;
    const imgPath = await window.api.selectImage();
    if (!imgPath) return;
    const updated = await window.api.setCustomArtwork(state.selectedGameId, imgPath, 'backdrop');
    upsertGameInState(updated);
    showToast('已更新背景大图', 'success');
  });

  // Add/Edit Form
  $('btnPickExe').addEventListener('click', async () => {
    const picked = await window.api.selectExe();
    if (!picked) return;
    $('formExePath').value = picked.exePath;
    if (!$('formTitle').value.trim()) {
      $('formTitle').value = picked.suggestedTitle;
    }
  });

  $('gameForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('formGameId').value;
    const payload = {
      exePath: $('formExePath').value.trim(),
      title: $('formTitle').value.trim(),
      launchArgs: $('formLaunchArgs').value.trim(),
      developers: $('formDevelopers').value
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      releaseDate: $('formReleaseDate').value.trim(),
      genres: $('formGenres').value
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      description: $('formDesc').value.trim()
    };

    if (id) {
      const updated = await window.api.updateGame(id, payload);
      upsertGameInState(updated);
      closeModal('gameModal');
      showToast('已保存修改', 'success');
    } else {
      const res = await window.api.addGame(payload);
      if (res.duplicate) {
        showToast('该 EXE 已存在于游戏库中', 'error');
        return;
      }
      upsertGameInState(res.game);
      closeModal('gameModal');
      showToast(`已添加「${res.game.title}」`, 'success');

      if ($('formAutoScrape').checked) {
        showToast(`正在联网刮削「${res.game.title}」...`);
        try {
          const scrapeRes = await window.api.autoScrapeOne(res.game.id, res.game.title);
          if (scrapeRes.matched && scrapeRes.game) {
            upsertGameInState(scrapeRes.game);
            showToast(`自动刮削成功：${scrapeRes.game.title}`, 'success');
          } else {
            showToast(scrapeRes.message || '未自动匹配到，可点击「刮削」手动搜索');
          }
        } catch (err) {
          showToast('自动刮削失败，请稍后手动刮削', 'error');
        }
      }
    }
  });

  // Scan Modal actions
  $('btnChooseScanDir').addEventListener('click', async () => {
    const dir = await window.api.selectFolder();
    if (!dir) return;
    $('scanFolderInput').value = dir;
    $('scanStatusText').textContent = '正在扫描目录中的可执行文件...';
    try {
      const items = await window.api.scanFolder(dir);
      state.scannedItems = items;
      if (items.length === 0) {
        $('scanStatusText').textContent = '该目录下未发现包含 .exe 的游戏文件夹。';
      } else {
        $('scanStatusText').textContent = '已自动匹配推荐主 EXE，您可在下方微调名称或切换 EXE 后导入。';
      }
      renderScannedItems();
    } catch (err) {
      $('scanStatusText').textContent = `扫描出错：${err.message}`;
    }
  });

  $('scanSelectAll').addEventListener('change', (e) => {
    document.querySelectorAll('#scanList .scan-check:not(:disabled)').forEach((cb) => {
      cb.checked = e.target.checked;
    });
    updateScanImportButton();
  });

  $('btnImportScanned').addEventListener('click', async () => {
    const rows = document.querySelectorAll('#scanList .scan-item');
    const selected = [];
    rows.forEach((row) => {
      const cb = row.querySelector('.scan-check');
      if (!cb || !cb.checked) return;
      const idx = Number(row.dataset.scanIdx);
      const rawItem = state.scannedItems[idx];
      selected.push({
        title: row.querySelector('.scan-title-input').value.trim() || rawItem.suggestedTitle,
        exePath: row.querySelector('.scan-exe-select').value,
        installDir: rawItem.installDir,
        localImages: rawItem.localImages
      });
    });
    if (selected.length === 0) return;

    const autoScrape = $('scanAutoScrape').checked;
    const res = await window.api.importScannedGames(selected, autoScrape);
    closeModal('scanModal');
    await refreshLibrary();
    showToast(`成功导入 ${res.addedCount} 款游戏${autoScrape ? '，正在后台自动刮削...' : ''}`, 'success');
  });

  // Scrape Modal actions
  document.querySelectorAll('.modal-tab[data-scrape-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchScrapeTab(btn.dataset.scrapeTab));
  });
  document.querySelectorAll('#scrapeSourcePills .source-pill').forEach((btn) => {
    btn.addEventListener('click', () => setScrapeSource(btn.dataset.source, true));
  });

  $('btnRunScrapeSearch').addEventListener('click', runOnlineSearch);
  $('scrapeQueryInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runOnlineSearch();
    }
  });

  $('btnPickJsonFile').addEventListener('click', async () => {
    const picked = await window.api.selectJson();
    if (!picked) return;
    $('scrapeJsonInput').value = picked.content;
    $('jsonStatusMsg').textContent = `已加载文件：${picked.filePath}`;
    showToast('已载入 JSON 文件，点击「一键应用」即可刮削');
  });

  $('btnCopyAiPrompt').addEventListener('click', async () => {
    const game = state.games.find((g) => g.id === state.scrapeTargetGameId);
    const name = game?.title || '游戏名称';
    const prompt = `请为游戏《${name}》生成一个用于 GameVault 游戏海报墙导入的 JSON 刮削元数据，只输出纯 JSON，字段格式如下：
{
  "title": "${name}",
  "originalTitle": "英文名或原名",
  "releaseDate": "YYYY年M月D日",
  "releaseYear": "YYYY",
  "developers": ["开发商"],
  "publishers": ["发行商"],
  "genres": ["类型1", "类型2", "类型3"],
  "reviewScore": 90,
  "reviewDesc": "好评评价短语",
  "description": "100-200字中文精彩简介",
  "posterUrl": "高清竖版海报图片直链URL（或留空）",
  "backdropUrl": "高清横版背景大图直链URL（或留空）",
  "screenshotUrls": ["游戏截图直链URL1", "游戏截图直链URL2"]
}`;
    try {
      await navigator.clipboard.writeText(prompt);
      showToast('已复制 AI 提示词，直接发给 AI 即可生成导入 JSON！', 'success');
    } catch (_) {
      $('scrapeJsonInput').value = prompt;
      showToast('已填入提示词框，请全选复制');
    }
  });

  $('btnExportCurJson').addEventListener('click', async () => {
    if (!state.scrapeTargetGameId) return;
    const game = state.games.find((g) => g.id === state.scrapeTargetGameId);
    const data = await window.api.exportGameJson(state.scrapeTargetGameId);
    const saved = await window.api.saveJson(game?.title || 'game', data);
    if (saved) showToast(`已导出到：${saved}`, 'success');
  });

  $('btnApplyJsonScrape').addEventListener('click', async () => {
    if (!state.scrapeTargetGameId) return;
    const raw = $('scrapeJsonInput').value.trim();
    if (!raw) {
      showToast('请先粘贴 JSON 内容或选择 .json 文件', 'error');
      return;
    }
    const btn = $('btnApplyJsonScrape');
    btn.disabled = true;
    btn.textContent = '正在解析并下载图片...';
    $('jsonStatusMsg').textContent = '正在应用元数据并缓存图片，请稍候...';
    try {
      const res = await window.api.applyJsonMetadata(state.scrapeTargetGameId, raw);
      upsertGameInState(res.game);
      closeModal('scrapeModal');
      if (res.warnings?.length) {
        showToast(`已导入「${res.game.title}」，但有 ${res.warnings.length} 张图片未下载成功`, 'info');
      } else {
        showToast(`JSON 刮削成功：「${res.game.title}」`, 'success');
      }
    } catch (err) {
      $('jsonStatusMsg').textContent = err.message || '导入失败';
      showToast(err.message || 'JSON 导入失败', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '一键应用 JSON 刮削';
    }
  });

  // Settings Modal
  $('btnSettings').addEventListener('click', () => {
    window.api.getLoginMode().then(mode => { $('settingLogin').value = mode; });
    $('settingAutoUpdate').checked = state.settings.autoUpdate;
    $('settingAutoReturn').checked = state.settings.autoReturn;
    $('settingMinOnLaunch').checked = Boolean(state.settings.minimizeOnLaunch);
    $('settingMinToTray').checked = state.settings.minimizeToTrayOnClose !== false;
    $('settingGuideEnabled').checked = Boolean(state.settings.gamepadGuideEnabled);
    $('settingSummonCombo').value = state.settings.gamepadSummonCombo || 'back_start';
    $('settingDefaultSource').value = state.settings.defaultScraperSource || 'steam';
    openModal('settingsModal');
  });
  $('settingLogin').addEventListener('change', async ({ target }) => {
    target.disabled = true;
    try {
      target.value = await window.api.setLoginMode(target.value);
      showToast('已更新开机自启动设置', 'success');
    } catch {
      target.value = await window.api.getLoginMode();
      showToast('设置失败，请检查 Windows 启动应用设置', 'error');
    } finally {
      target.disabled = false;
    }
  });
  $('settingAutoReturn').addEventListener('change', async ({ target }) => {
    state.settings = await window.api.updateSettings({ autoReturn: target.checked });
    showToast('已保存游戏退出设置', 'success');
  });
  $('settingMinOnLaunch').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ minimizeOnLaunch: e.target.checked });
    showToast('设置已保存', 'success');
  });
  $('settingMinToTray').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ minimizeToTrayOnClose: e.target.checked });
    showToast(e.target.checked ? '已开启关闭时最小化到托盘' : '已设为关闭窗口时直接退出', 'success');
  });
  $('settingGuideEnabled').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ gamepadGuideEnabled: e.target.checked });
    showToast(state.settings.gamepadGuideEnabled ? '已开启 Xbox 徽标键' : '已关闭 Xbox 徽标键', 'success');
  });
  $('settingSummonCombo').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ gamepadSummonCombo: e.target.value });
    showToast(e.target.value === 'off' ? '已关闭手柄呼出组合键' : '已更新后台手柄呼出组合键', 'success');
  });
  $('settingDefaultSource').addEventListener('change', async (e) => {
    state.settings = await window.api.updateSettings({ defaultScraperSource: e.target.value });
    showToast('已更新默认刮削数据源', 'success');
  });

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  // Lightbox
  $('lightboxClose').addEventListener('click', () => $('lightbox').classList.add('hidden'));
  $('lightbox').addEventListener('click', (e) => {
    if (e.target === $('lightbox')) $('lightbox').classList.add('hidden');
  });

  // Drag-and-drop .exe directly onto the window
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (state.fullscreen) return;
    const files = Array.from(e.dataTransfer?.files || []);
    const exeFile = files.find((f) => /\.(exe|bat|lnk)$/i.test(f.name));
    if (!exeFile) return;
    const fullPath = window.api.getDroppedFilePath(exeFile);
    if (!fullPath) return;
    openAddModal();
    $('formExePath').value = fullPath;
    const base = exeFile.name.replace(/\.(exe|bat|lnk)$/i, '');
    $('formTitle').value = base;
    showToast('已识别拖入的启动程序，请确认名称后保存');
  });

  // Main Process push events
  window.api.onGameStatus(({ gameId, instanceId, running, runningMap, game }) => {
    if (runningMap && typeof runningMap === 'object') {
      state.runningMap = runningMap;
    } else if (gameId) {
      const cur = new Set(getRunningInstances(gameId));
      const key = instanceId || 'main';
      if (running) cur.add(key);
      else cur.delete(key);
      state.runningMap[gameId] = Array.from(cur);
    }
    if (game) upsertGameInState(game);
    else renderAll();
  });

  window.api.onWindowSummoned?.(({ source }) => {
    if (source === 'library') {
      closeDetail();
      closeModal('quickLaunchModal');
      $('lightbox').classList.add('hidden');
      window.gamepadController?.activateFromSummon?.();
      return;
    }
    window.gamepadController?.activateFromSummon?.();
    showToast('已通过手柄呼出 GameVault 到前台', 'success');
  });

  window.api.onCloudProgress((payload) => {
    const box = $('cloudProgressBox');
    if (box && payload?.message) {
      box.classList.remove('hidden');
      box.textContent = `⏳ ${payload.message}`;
    }
  });

  window.api.onScrapeProgress((payload) => {
    const bar = $('scrapeProgressBar');
    if (payload.updatedGame) {
      upsertGameInState(payload.updatedGame);
    }
    if (payload.active) {
      bar.classList.remove('hidden');
      $('scrapeProgressTitle').textContent = `正在刮削：${payload.currentTitle || ''}`;
      $('scrapeProgressCount').textContent = `${payload.completed}/${payload.total}`;
      const pct = payload.total > 0 ? Math.round((payload.completed / payload.total) * 100) : 0;
      $('scrapeProgressFill').style.width = `${pct}%`;
    } else if (payload.done) {
      $('scrapeProgressFill').style.width = '100%';
      $('scrapeProgressTitle').textContent = `刮削完成（成功 ${payload.succeeded}/${payload.total}）`;
      setTimeout(() => bar.classList.add('hidden'), 2600);
      showToast(`批量刮削完成：成功匹配 ${payload.succeeded}/${payload.total} 款游戏`, 'success');
    }
  });
}

// Init
async function init() {
  bindEvents();
  const [settings, games, running] = await Promise.all([
    window.api.getSettings(),
    window.api.listGames(),
    window.api.getRunningGames()
  ]);
  state.settings = { ...state.settings, ...settings };
  state.games = games || [];
  state.runningMap = running && typeof running === 'object' && !Array.isArray(running) ? running : {};
  renderAll();
  applyFullscreen(await window.api.fullscreen());
  window.api.rendererStarted();
}

// Expose hooks for gamepad controller
window.gameVault = {
  setTvArt,
  toggleFullscreen,
  openDetail,
  closeDetail,
  launchGame: triggerPlayAction,
  toggleFavorite,
  openScrapeModal,
  showToast
};

init();
