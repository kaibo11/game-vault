const fs = require('fs');
const path = require('path');

const REQUEST_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
};

// Prefer Electron's net.fetch so requests automatically honor Windows system proxy (e.g. Clash Verge)
async function smartFetch(url, options = {}, timeoutMs = 18000) {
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
      throw new Error('网络请求超时，请检查网络连接或代理设置后重试');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractYear(dateStr) {
  if (!dateStr) return '';
  const m = String(dateStr).match(/(19|20)\d{2}/);
  return m ? m[0] : '';
}

async function fetchJson(url, timeoutMs = 18000) {
  const res = await smartFetch(url, { headers: REQUEST_HEADERS }, timeoutMs);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

async function downloadImage(urls, destPath, timeoutMs = 20000) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
  for (const url of list) {
    try {
      const res = await smartFetch(url, { headers: REQUEST_HEADERS }, timeoutMs);
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.startsWith('image/')) continue;
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength < 1024) continue;
      fs.writeFileSync(destPath, Buffer.from(arrayBuf));
      return destPath;
    } catch (_) {
      // Try next fallback URL
    }
  }
  return null;
}

async function resolveArtworkSource(source, destBasePath) {
  if (!source || typeof source !== 'string') return { ok: false, reason: null };
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, reason: null };

  if (/^https?:\/\//i.test(trimmed)) {
    const dest = `${destBasePath}.jpg`;
    const ok = await downloadImage([trimmed], dest, 18000);
    if (!ok) return { ok: false, reason: `图片下载失败: ${trimmed}` };
    return { ok: true, filePath: dest };
  }

  // Local file path
  if (fs.existsSync(trimmed)) {
    const ext = (path.extname(trimmed) || '.jpg').toLowerCase();
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? ext : '.jpg';
    const dest = `${destBasePath}${safeExt}`;
    fs.copyFileSync(trimmed, dest);
    return { ok: true, filePath: dest };
  }

  return { ok: false, reason: `找不到本地图片路径: ${trimmed}` };
}

function parseJsonLoose(input) {
  if (input && typeof input === 'object') return input;
  let text = String(input || '').trim();
  // Automatically strip markdown code fences (```json ... ```) pasted from AI chat
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  return JSON.parse(text);
}

function toStringArray(val) {
  if (Array.isArray(val)) {
    return val.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    return val
      .split(/[,，、/]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parseSteamAppIdFromQuery(query) {
  const q = String(query || '').trim();
  if (/^\d{3,10}$/.test(q)) return Number(q);
  const urlMatch = q.match(/store\.steampowered\.com\/app\/(\d+)/i);
  if (urlMatch) return Number(urlMatch[1]);
  return null;
}

async function searchSteam(query) {
  const q = String(query || '').trim();
  if (!q) return [];

  // Direct Steam AppID or Store URL support
  const directAppId = parseSteamAppIdFromQuery(q);
  if (directAppId) {
    try {
      const details = await getSteamAppDetails(directAppId);
      return [
        {
          appId: directAppId,
          name: details.title,
          tinyImage: details.headerImage,
          posterPreview: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${directAppId}/library_600x900.jpg`,
          metascore: details.metacritic
        }
      ];
    } catch (_) {
      // Fall through to keyword search if numeric game title like "1942"
    }
  }

  const doSearch = async (term) => {
    const url = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=schinese&cc=CN`;
    const data = await fetchJson(url);
    if (!data || !Array.isArray(data.items)) return [];
    return data.items.map((item) => ({
      appId: item.id,
      name: item.name,
      tinyImage: item.tiny_image || '',
      posterPreview: `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${item.id}/library_600x900.jpg`,
      metascore: item.metascore ? Number(item.metascore) : null
    }));
  };

  let items = await doSearch(q);
  // If long query returns nothing, retry with shorter core words
  if (items.length === 0) {
    const words = q.split(/\s+/).filter(Boolean);
    if (words.length > 2) {
      items = await doSearch(words.slice(0, 2).join(' '));
    }
  }
  return items.slice(0, 12);
}

async function getSteamReviewSummary(appId) {
  try {
    const url = `https://store.steampowered.com/appreviews/${appId}?json=1&language=all&purchase_type=all&num_per_page=0&l=schinese`;
    const data = await fetchJson(url, 8000);
    const summary = data?.query_summary;
    if (!summary || !summary.total_reviews) return null;
    const pct = Math.round((summary.total_positive / summary.total_reviews) * 100);
    const descMap = {
      'Overwhelmingly Positive': '好评如潮',
      'Very Positive': '特别好评',
      'Positive': '好评',
      'Mostly Positive': '多半好评',
      'Mixed': '褒贬不一',
      'Mostly Negative': '多半差评',
      'Negative': '差评',
      'Very Negative': '特别差评',
      'Overwhelmingly Negative': '差评如潮'
    };
    const rawDesc = summary.review_score_desc || '';
    const desc = descMap[rawDesc] || rawDesc;
    return {
      score: pct,
      desc,
      totalReviews: summary.total_reviews
    };
  } catch (_) {
    return null;
  }
}

async function getSteamAppDetails(appId) {
  const url = `https://store.steampowered.com/api/appdetails?appids=${appId}&l=schinese&cc=CN`;
  const data = await fetchJson(url, 14000);
  const entry = data?.[String(appId)];
  if (!entry || !entry.success || !entry.data) {
    throw new Error(`未找到 Steam AppID ${appId} 的详细信息`);
  }
  const d = entry.data;
  const review = await getSteamReviewSummary(appId);

  const releaseDate = d.release_date?.date || '';
  const genres = Array.isArray(d.genres) ? d.genres.map((g) => g.description).filter(Boolean) : [];
  const screenshots = Array.isArray(d.screenshots)
    ? d.screenshots.slice(0, 6).map((s) => ({
        thumb: s.path_thumbnail,
        full: s.path_full
      }))
    : [];

  return {
    appId: Number(appId),
    title: d.name || '',
    shortDescription: stripHtml(d.short_description || ''),
    aboutDescription: stripHtml(d.about_the_game || ''),
    releaseDate,
    releaseYear: extractYear(releaseDate),
    developers: Array.isArray(d.developers) ? d.developers : [],
    publishers: Array.isArray(d.publishers) ? d.publishers : [],
    genres,
    metacritic: d.metacritic?.score ?? null,
    reviewScore: review?.score ?? null,
    reviewDesc: review?.desc || '',
    headerImage: d.header_image || '',
    backgroundImage: d.background_raw || d.background || '',
    screenshots
  };
}

async function scrapeAndDownloadForGame(gameId, appId, store) {
  const details = await getSteamAppDetails(appId);
  const dir = store.getArtworkDir(gameId);

  const posterUrls = [
    `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`,
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900_2x.jpg`,
    `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900.jpg`,
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_600x900.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/library_600x900_2x.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/library_600x900.jpg`,
    details.headerImage
  ];

  const backdropUrls = [
    `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`,
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/library_hero.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/library_hero.jpg`,
    details.screenshots[0]?.full,
    details.backgroundImage,
    details.headerImage
  ];

  const logoUrls = [
    `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/logo.png`,
    `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/logo.png`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/logo.png`
  ];

  const posterFile = path.join(dir, 'poster.jpg');
  const backdropFile = path.join(dir, 'backdrop.jpg');
  const logoFile = path.join(dir, 'logo.png');

  // Download artwork concurrently
  const [posterOk, backdropOk, logoOk, ...shotResults] = await Promise.all([
    downloadImage(posterUrls, posterFile),
    downloadImage(backdropUrls, backdropFile),
    downloadImage(logoUrls, logoFile, 8000),
    ...details.screenshots.slice(0, 4).map((shot, i) =>
      downloadImage([shot.full, shot.thumb], path.join(dir, `shot_${i}.jpg`), 12000)
    )
  ]);

  const screenshotPaths = shotResults
    .map((ok, i) => (ok ? `${gameId}/shot_${i}.jpg` : null))
    .filter(Boolean);

  const patch = {
    title: details.title,
    steamAppId: details.appId,
    scraped: true,
    description: details.shortDescription || details.aboutDescription.slice(0, 400),
    releaseDate: details.releaseDate,
    releaseYear: details.releaseYear,
    developers: details.developers,
    publishers: details.publishers,
    genres: details.genres,
    metacritic: details.metacritic,
    reviewScore: details.reviewScore,
    reviewDesc: details.reviewDesc,
    artworkVersion: Date.now()
  };

  if (posterOk) patch.posterPath = `${gameId}/poster.jpg`;
  if (backdropOk) patch.backdropPath = `${gameId}/backdrop.jpg`;
  if (logoOk) patch.logoPath = `${gameId}/logo.png`;
  else patch.logoPath = null;
  if (screenshotPaths.length > 0) patch.screenshotPaths = screenshotPaths;

  return store.updateGame(gameId, patch);
}

const BGM_HEADERS = {
  'User-Agent': 'GameVault/1.0 (https://github.com/gamevault-launcher)',
  'Accept': 'application/json'
};

const BGM_NOISE_TAGS = new Set([
  'pc', 'ios', 'android', 'switch', 'ns', 'ps4', 'ps5', 'ps3', 'ps2', 'psv', 'psp',
  'xbox', 'steam', 'win', 'windows', 'mac', 'linux', 'web', 'h5',
  '日本', '中国', '国产', '欧美', '美国', '韩国', '台湾', '汉化', '官中', '中文',
  '游戏', '单机', '网游', '免费', '手游', '移植', '重制'
]);

let ymgalTokenCache = { token: null, expiresAt: 0 };

function parseBangumiIdFromQuery(query) {
  const q = String(query || '').trim();
  const urlMatch = q.match(/(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)/i);
  if (urlMatch) return Number(urlMatch[1]);
  if (/^bgm[:\s#]?(\d{2,10})$/i.test(q)) return Number(q.replace(/^bgm[:\s#]?/i, ''));
  return null;
}

function extractInfoboxValues(infobox, keys) {
  if (!Array.isArray(infobox)) return [];
  const results = [];
  for (const item of infobox) {
    if (!keys.includes(item.key)) continue;
    if (typeof item.value === 'string') {
      results.push(...toStringArray(item.value));
    } else if (Array.isArray(item.value)) {
      for (const entry of item.value) {
        if (entry?.v) results.push(...toStringArray(entry.v));
      }
    }
  }
  return [...new Set(results)];
}

async function searchBangumi(query) {
  const q = String(query || '').trim();
  if (!q) return [];

  const directId = parseBangumiIdFromQuery(q);
  if (directId) {
    try {
      const d = await getBangumiDetails(directId);
      return [
        {
          source: 'bangumi',
          id: directId,
          name: d.title,
          subInfo: [d.releaseDate, d.reviewDesc].filter(Boolean).join(' · '),
          thumb: d.posterUrl || ''
        }
      ];
    } catch (_) {}
  }

  // Primary: Bangumi v0 POST search (short 5s timeout); fallback: fast legacy GET search
  try {
    const res = await smartFetch(
      'https://api.bgm.tv/v0/search/subjects?limit=12',
      {
        method: 'POST',
        headers: { ...BGM_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ keyword: q, filter: { type: [4] } })
      },
      5000
    );
    if (!res.ok) throw new Error(`Bangumi 搜索失败 (HTTP ${res.status})`);
    const data = await res.json();
    const list = Array.isArray(data.data) ? data.data : [];
    return list.map((item) => {
      const score = item.rating?.score ? `BGM ${item.rating.score}分` : '';
      return {
        source: 'bangumi',
        id: item.id,
        name: item.name_cn || item.name || '',
        originalName: item.name || '',
        subInfo: [item.date || '', score].filter(Boolean).join(' · '),
        thumb: (item.images?.common || item.images?.medium || item.images?.large || '').replace(/^http:\/\//i, 'https://')
      };
    });
  } catch (primaryErr) {
    const fallbackUrl = `https://api.bgm.tv/search/subject/${encodeURIComponent(q)}?type=4&responseGroup=medium&max_results=12`;
    const res = await smartFetch(fallbackUrl, { headers: BGM_HEADERS }, 18000);
    if (!res.ok) throw primaryErr;
    const data = await res.json();
    const list = Array.isArray(data.list) ? data.list : [];
    return list.map((item) => ({
      source: 'bangumi',
      id: item.id,
      name: item.name_cn || item.name || '',
      originalName: item.name || '',
      subInfo: item.air_date || `Bangumi #${item.id}`,
      thumb: (item.images?.common || item.images?.medium || item.images?.large || '').replace(/^http:\/\//i, 'https://')
    }));
  }
}

async function getBangumiDetails(subjectId) {
  const res = await smartFetch(`https://api.bgm.tv/v0/subjects/${subjectId}`, { headers: BGM_HEADERS }, 18000);
  if (!res.ok) throw new Error(`未找到 Bangumi 条目 ${subjectId}`);
  const d = await res.json();

  const developers = extractInfoboxValues(d.infobox, ['开发', '开发商', '制作']);
  const publishers = extractInfoboxValues(d.infobox, ['发行', '发行商']);
  const typeTags = extractInfoboxValues(d.infobox, ['游戏类型']);
  const communityTags = Array.isArray(d.tags)
    ? d.tags
        .map((t) => String(t.name || '').trim())
        .filter((t) => t && !/^(19|20)\d{2}/.test(t) && !BGM_NOISE_TAGS.has(t.toLowerCase()))
        .slice(0, 6)
    : [];

  const genres = [...new Set([...typeTags, ...communityTags])].slice(0, 6);
  const rawScore = Number(d.rating?.score || 0);
  const reviewScore = rawScore > 0 ? Math.min(100, Math.round(rawScore * 10)) : null;
  const reviewDesc = rawScore > 0 ? `Bangumi ${rawScore.toFixed(1)}分` : '';

  const largeImg = (d.images?.large || d.images?.common || '').replace(/^http:\/\//i, 'https://');

  return {
    subjectId: Number(subjectId),
    title: (d.name_cn || d.name || '').trim(),
    originalTitle: (d.name || '').trim(),
    description: String(d.summary || '').trim(),
    releaseDate: d.date || '',
    releaseYear: extractYear(d.date || ''),
    developers,
    publishers,
    genres,
    reviewScore,
    reviewDesc,
    posterUrl: largeImg
  };
}

async function scrapeFromBangumi(gameId, subjectId, store) {
  const details = await getBangumiDetails(subjectId);
  const dir = store.getArtworkDir(gameId);

  const posterFile = path.join(dir, 'poster.jpg');
  const backdropFile = path.join(dir, 'backdrop.jpg');

  const posterOk = details.posterUrl ? await downloadImage([details.posterUrl], posterFile) : null;
  let backdropOk = null;
  if (posterOk) {
    try {
      fs.copyFileSync(posterFile, backdropFile);
      backdropOk = backdropFile;
    } catch (_) {}
  }

  const patch = {
    title: details.title,
    originalTitle: details.originalTitle,
    scraped: true,
    description: details.description,
    releaseDate: details.releaseDate,
    releaseYear: details.releaseYear,
    developers: details.developers,
    publishers: details.publishers,
    genres: details.genres,
    reviewScore: details.reviewScore,
    reviewDesc: details.reviewDesc,
    logoPath: null,
    artworkVersion: Date.now()
  };

  if (posterOk) patch.posterPath = `${gameId}/poster.jpg`;
  if (backdropOk) patch.backdropPath = `${gameId}/backdrop.jpg`;

  return store.updateGame(gameId, patch);
}

// YMGal (月幕 Galgame) public API
async function getYmgalToken() {
  if (ymgalTokenCache.token && Date.now() < ymgalTokenCache.expiresAt - 60000) {
    return ymgalTokenCache.token;
  }
  const res = await smartFetch(
    'https://www.ymgal.games/oauth/token?grant_type=client_credentials&client_id=ymgal&client_secret=luna0327&scope=public',
    { headers: { 'User-Agent': 'GameVault/1.0' } },
    15000
  );
  if (!res.ok) throw new Error(`YMGal 认证失败 (HTTP ${res.status})`);
  const data = await res.json();
  if (!data.access_token) throw new Error('未能获取 YMGal 公开访问令牌');
  ymgalTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000
  };
  return ymgalTokenCache.token;
}

function parseYmgalIdFromQuery(query) {
  const q = String(query || '').trim();
  const urlMatch = q.match(/ymgal\.games\/GA(\d+)/i);
  if (urlMatch) return Number(urlMatch[1]);
  const gaMatch = q.match(/^GA(\d{2,10})$/i);
  if (gaMatch) return Number(gaMatch[1]);
  return null;
}

async function searchYmgal(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const token = await getYmgalToken();

  const directId = parseYmgalIdFromQuery(q);
  if (directId) {
    try {
      const d = await getYmgalDetails(directId);
      return [
        {
          source: 'ymgal',
          id: directId,
          name: d.title,
          originalName: d.originalTitle,
          subInfo: [d.releaseDate, d.developers?.[0]].filter(Boolean).join(' · '),
          thumb: d.posterUrl || '',
          extra: { orgName: d.developers?.[0] || '' }
        }
      ];
    } catch (_) {}
  }

  const url = `https://www.ymgal.games/open/archive/search-game?mode=list&keyword=${encodeURIComponent(q)}&pageNum=1&pageSize=12`;
  const res = await smartFetch(
    url,
    { headers: { Authorization: `Bearer ${token}`, version: '1', 'User-Agent': 'GameVault/1.0' } },
    18000
  );
  if (!res.ok) throw new Error(`YMGal 搜索失败 (HTTP ${res.status})`);
  const data = await res.json();
  const list = data?.data?.result || [];
  return list.map((item) => ({
    source: 'ymgal',
    id: item.id,
    name: item.chineseName || item.name || '',
    originalName: item.name || '',
    subInfo: [item.releaseDate || '', item.orgName || ''].filter(Boolean).join(' · '),
    thumb: item.mainImg || '',
    extra: { orgName: item.orgName || '' }
  }));
}

async function getYmgalDetails(gid, fallbackOrgName = '') {
  const token = await getYmgalToken();
  const res = await smartFetch(
    `https://www.ymgal.games/open/archive?gid=${gid}`,
    { headers: { Authorization: `Bearer ${token}`, version: '1', 'User-Agent': 'GameVault/1.0' } },
    18000
  );
  if (!res.ok) throw new Error(`未找到 YMGal 作品 GA${gid}`);
  const data = await res.json();
  const g = data?.data?.game;
  if (!g) throw new Error(`YMGal 作品 GA${gid} 数据为空`);

  let orgName = fallbackOrgName || '';
  if (!orgName && g.developerId) {
    try {
      const orgRes = await smartFetch(
        `https://www.ymgal.games/open/archive?orgId=${g.developerId}`,
        { headers: { Authorization: `Bearer ${token}`, version: '1', 'User-Agent': 'GameVault/1.0' } },
        10000
      );
      if (orgRes.ok) {
        const orgData = await orgRes.json();
        orgName = orgData?.data?.org?.chineseName || orgData?.data?.org?.name || '';
      }
    } catch (_) {}
  }

  const genres = ['Galgame', '视觉小说'];
  if (g.typeDesc) {
    for (const t of toStringArray(g.typeDesc)) {
      if (!genres.includes(t)) genres.push(t);
    }
  }

  return {
    gid: Number(gid),
    title: (g.chineseName || g.name || '').trim(),
    originalTitle: (g.name || '').trim(),
    description: String(g.introduction || '').replace(/^\s+/gm, '').trim(),
    releaseDate: g.releaseDate || '',
    releaseYear: extractYear(g.releaseDate || ''),
    developers: orgName ? [orgName] : [],
    publishers: orgName ? [orgName] : [],
    genres: genres.slice(0, 5),
    posterUrl: g.mainImg || ''
  };
}

async function scrapeFromYmgal(gameId, gid, store, extra = {}) {
  const details = await getYmgalDetails(gid, extra?.orgName || '');
  const dir = store.getArtworkDir(gameId);

  const posterFile = path.join(dir, 'poster.jpg');
  const backdropFile = path.join(dir, 'backdrop.jpg');

  const posterOk = details.posterUrl ? await downloadImage([details.posterUrl], posterFile) : null;
  let backdropOk = null;
  if (posterOk) {
    try {
      fs.copyFileSync(posterFile, backdropFile);
      backdropOk = backdropFile;
    } catch (_) {}
  }

  const patch = {
    title: details.title,
    originalTitle: details.originalTitle,
    scraped: true,
    description: details.description,
    releaseDate: details.releaseDate,
    releaseYear: details.releaseYear,
    developers: details.developers,
    publishers: details.publishers,
    genres: details.genres,
    logoPath: null,
    artworkVersion: Date.now()
  };

  if (posterOk) patch.posterPath = `${gameId}/poster.jpg`;
  if (backdropOk) patch.backdropPath = `${gameId}/backdrop.jpg`;

  return store.updateGame(gameId, patch);
}

async function searchBySource(source, query) {
  if (source === 'bangumi') return searchBangumi(query);
  if (source === 'ymgal') return searchYmgal(query);
  const items = await searchSteam(query);
  return items.map((item) => ({
    source: 'steam',
    id: item.appId,
    name: item.name,
    subInfo: `Steam AppID: ${item.appId}${item.metascore ? ` · MC ${item.metascore}` : ''}`,
    thumb: item.tinyImage || ''
  }));
}

async function applyBySource(source, gameId, externalId, store, extra = {}) {
  if (source === 'bangumi') return scrapeFromBangumi(gameId, externalId, store);
  if (source === 'ymgal') return scrapeFromYmgal(gameId, externalId, store, extra);
  return scrapeAndDownloadForGame(gameId, externalId, store);
}

async function autoScrapeGame(gameId, query, store, preferredSource = 'steam') {
  const order =
    preferredSource === 'bangumi'
      ? ['bangumi', 'steam']
      : preferredSource === 'ymgal'
        ? ['ymgal', 'bangumi', 'steam']
        : ['steam', 'bangumi'];

  for (const src of order) {
    try {
      const results = await searchBySource(src, query);
      if (results.length > 0) {
        const best = results[0];
        const updated = await applyBySource(src, gameId, best.id, store, best.extra);
        return { matched: true, source: src, game: updated };
      }
    } catch (err) {
      console.warn(`[AutoScrape:${src}] failed for "${query}":`, err.message);
    }
  }
  return { matched: false, message: `未在联网数据源找到与「${query}」匹配的游戏` };
}

async function applyMetadataJsonForGame(gameId, rawInput, store) {
  const existing = store.getRawGameById(gameId);
  if (!existing) throw new Error('未找到目标游戏');

  let data;
  try {
    data = parseJsonLoose(rawInput);
  } catch (err) {
    throw new Error(`JSON 格式解析失败：${err.message}`);
  }

  // If user pasted a single-item array, unwrap the first item
  if (Array.isArray(data)) {
    if (data.length === 0) throw new Error('JSON 数组为空');
    data = data[0];
  }

  if (!data || typeof data !== 'object') {
    throw new Error('JSON 内容必须是一个对象');
  }

  const dir = store.getArtworkDir(gameId);
  const warnings = [];
  const patch = {
    scraped: true,
    artworkVersion: Date.now()
  };

  if (data.title) patch.title = String(data.title).trim();
  if (data.originalTitle !== undefined) patch.originalTitle = String(data.originalTitle || '').trim();
  if (data.description !== undefined) patch.description = String(data.description || '').trim();
  if (data.releaseDate !== undefined) {
    patch.releaseDate = String(data.releaseDate || '').trim();
    patch.releaseYear = data.releaseYear ? String(data.releaseYear).trim() : extractYear(patch.releaseDate);
  } else if (data.releaseYear !== undefined) {
    patch.releaseYear = String(data.releaseYear || '').trim();
  }
  if (data.developers !== undefined) patch.developers = toStringArray(data.developers);
  if (data.publishers !== undefined) patch.publishers = toStringArray(data.publishers);
  if (data.genres !== undefined) patch.genres = toStringArray(data.genres);
  if (data.reviewScore !== undefined && data.reviewScore !== null && data.reviewScore !== '') {
    const score = Number(data.reviewScore);
    if (!Number.isNaN(score)) patch.reviewScore = Math.max(0, Math.min(100, Math.round(score)));
  }
  if (data.reviewDesc !== undefined) patch.reviewDesc = String(data.reviewDesc || '').trim();
  if (data.metacritic !== undefined && data.metacritic !== null && data.metacritic !== '') {
    const mc = Number(data.metacritic);
    if (!Number.isNaN(mc)) patch.metacritic = Math.max(0, Math.min(100, Math.round(mc)));
  }
  if (data.launchArgs !== undefined) patch.launchArgs = String(data.launchArgs || '').trim();

  const posterSrc = data.posterUrl || data.poster || data.coverUrl || data.cover;
  const backdropSrc = data.backdropUrl || data.backdrop || data.backgroundUrl || data.background;
  const logoSrc = data.logoUrl || data.logo;
  const shotsSrc = Array.isArray(data.screenshotUrls)
    ? data.screenshotUrls
    : Array.isArray(data.screenshots)
      ? data.screenshots
      : [];

  const [posterRes, backdropRes, logoRes, ...shotResList] = await Promise.all([
    posterSrc ? resolveArtworkSource(posterSrc, path.join(dir, 'poster')) : Promise.resolve(null),
    backdropSrc ? resolveArtworkSource(backdropSrc, path.join(dir, 'backdrop')) : Promise.resolve(null),
    logoSrc ? resolveArtworkSource(logoSrc, path.join(dir, 'logo')) : Promise.resolve(null),
    ...shotsSrc.slice(0, 6).map((s, idx) => resolveArtworkSource(s, path.join(dir, `shot_${idx}`)))
  ]);

  if (posterRes) {
    if (posterRes.ok) patch.posterPath = `${gameId}/${path.basename(posterRes.filePath)}`;
    else if (posterRes.reason) warnings.push(posterRes.reason);
  }
  if (backdropRes) {
    if (backdropRes.ok) patch.backdropPath = `${gameId}/${path.basename(backdropRes.filePath)}`;
    else if (backdropRes.reason) warnings.push(backdropRes.reason);
  }
  if (logoRes) {
    if (logoRes.ok) patch.logoPath = `${gameId}/${path.basename(logoRes.filePath)}`;
    else if (logoRes.reason) warnings.push(logoRes.reason);
  }
  if (shotsSrc.length > 0) {
    const savedShots = [];
    for (const sr of shotResList) {
      if (sr?.ok) savedShots.push(`${gameId}/${path.basename(sr.filePath)}`);
      else if (sr?.reason) warnings.push(sr.reason);
    }
    if (savedShots.length > 0) patch.screenshotPaths = savedShots;
  }

  const updated = store.updateGame(gameId, patch);
  return { game: updated, warnings };
}

function buildExportJson(game) {
  return {
    title: game.title || '',
    originalTitle: game.originalTitle || '',
    releaseDate: game.releaseDate || '',
    releaseYear: game.releaseYear || '',
    developers: game.developers || [],
    publishers: game.publishers || [],
    genres: game.genres || [],
    reviewScore: game.reviewScore ?? null,
    reviewDesc: game.reviewDesc || '',
    description: game.description || '',
    posterUrl: '',
    backdropUrl: '',
    screenshotUrls: []
  };
}

module.exports = {
  searchSteam,
  searchBangumi,
  searchYmgal,
  searchBySource,
  applyBySource,
  getSteamAppDetails,
  scrapeAndDownloadForGame,
  autoScrapeGame,
  applyMetadataJsonForGame,
  buildExportJson
};
