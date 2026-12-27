const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  '_commonredist',
  'commonredist',
  'redist',
  'directx',
  'vcredist',
  'support',
  'installers',
  '__installer',
  'bonus',
  'soundtrack',
  'artbook',
  'ost',
  'easyanticheat',
  'battleye',
  'prerequisites',
  'extras',
  'docs',
  'documentation',
  'manuals',
  'node_modules',
  '.git'
]);

const BLACKLIST_EXE_PATTERNS = [
  /unins\d*/i,
  /uninstall/i,
  /setup/i,
  /install/i,
  /redist/i,
  /vcredist/i,
  /vc_redist/i,
  /dxsetup/i,
  /directx/i,
  /crash/i,
  /reporter/i,
  /unitycrashhandler/i,
  /ue4prereq/i,
  /ueprereq/i,
  /prereq/i,
  /dotnet/i,
  /physx/i,
  /openal/i,
  /updater/i,
  /autoupdate/i,
  /patch(er)?/i,
  /benchmark/i,
  /dedicated/i,
  /server/i,
  /cleanup/i,
  /activation/i,
  /7z(a|g)?$/i,
  /rar$/i,
  /quickSFV/i,
  /md5/i,
  /ffmpeg/i,
  /cefprocess/i,
  /webhelper/i,
  /steamcmd/i,
  /easyanticheat/i,
  /beservice/i
];

const SECONDARY_EXE_PATTERNS = [
  /config/i,
  /setting/i,
  /tool/i,
  /editor/i,
  /modmanager/i,
  /launcher/i,
  /debug/i,
  /console/i
];

function cleanGameName(rawName) {
  let name = String(rawName || '').trim();
  // Remove bracketed metadata like [FitGirl Repack], (v1.2.3), 【中文版】
  name = name
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*(repack|v\d|build|codex|rune|gog|chs|cht|pc|rip|edition|goty|crack|steam|dlc)[^)]*\)/gi, ' ')
    .replace(/【[^】]*】/g, ' ')
    .replace(/（[^）]*）/g, ' ');

  // Remove release tags & version strings
  const noiseTokens = [
    /\bv?\d+\.\d+(\.\d+){0,2}[a-z]?\b/gi,
    /\bbuild[\s._-]*\d+\b/gi,
    /\b(codex|rune|empress|tenoke|flt|plaza|skidrow|prophet|hoodlum|cpy|dodi|fitgirl|elamigos|gog|repack|portable|steamrip|goldberg|ali213|3dm|dmgame)\b/gi,
    /\b(chs|cht|cn|eng|multi\d*|pc|win64|x64|x86)\b/gi,
    /(免安装|绿色版|中文版|简体中文|繁体中文|学习版|整合版|豪华版|终极版|年度版|典藏版|完整版|全DLC)/gi
  ];
  for (const re of noiseTokens) {
    name = name.replace(re, ' ');
  }

  // Replace separators with spaces
  name = name.replace(/[._]+/g, ' ').replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return name || rawName;
}

function tokenize(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function collectExes(dir, rootDir, depth, maxDepth, results) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const lower = entry.name.toLowerCase();
      if (SKIP_DIRS.has(lower) || lower.startsWith('.')) continue;
      // Skip Unreal Engine internal tools directory
      if (lower === 'engine' && depth === 0) continue;
      collectExes(fullPath, rootDir, depth + 1, maxDepth, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.exe')) {
      let size = 0;
      try {
        size = fs.statSync(fullPath).size;
      } catch (_) {}
      const relPath = path.relative(rootDir, fullPath);
      results.push({
        fullPath,
        relPath,
        fileName: entry.name,
        baseName: path.basename(entry.name, '.exe'),
        depth,
        size
      });
    }
  }
}

function scoreExe(exe, folderName) {
  let score = 0;
  const base = exe.baseName;
  const relLower = exe.relPath.toLowerCase();

  for (const re of BLACKLIST_EXE_PATTERNS) {
    if (re.test(base)) {
      score -= 1000;
      break;
    }
  }

  for (const re of SECONDARY_EXE_PATTERNS) {
    if (re.test(base)) {
      score -= 35;
    }
  }

  // Unreal Engine shipping binary is almost always the real game executable
  if (/win64-shipping$/i.test(base)) {
    score += 90;
  }

  // Prefer root or standard binary locations
  if (exe.depth === 0) score += 45;
  else if (/binaries[\\/](win64|win32)/i.test(relLower)) score += 50;
  else if (/bin[\\/](x64|win64)/i.test(relLower)) score += 35;
  else score -= exe.depth * 10;

  // Name similarity with folder name
  const folderTokens = tokenize(cleanGameName(folderName));
  const exeTokens = tokenize(base);
  let matched = 0;
  for (const ft of folderTokens) {
    if (exeTokens.some((et) => et.includes(ft) || ft.includes(et))) {
      matched++;
    }
  }
  score += matched * 30;

  // Larger executables are usually the main game binary
  if (exe.size > 0) {
    score += Math.min(40, Math.log10(exe.size) * 5);
  }

  return score;
}

function findLocalImages(gameDir) {
  const result = { poster: null, backdrop: null };
  let entries;
  try {
    entries = fs.readdirSync(gameDir, { withFileTypes: true });
  } catch (_) {
    return result;
  }
  const imageExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!imageExts.has(ext)) continue;
    const lower = path.basename(entry.name, ext).toLowerCase();
    const full = path.join(gameDir, entry.name);
    if (!result.poster && ['poster', 'cover', 'folder', 'boxart'].includes(lower)) {
      result.poster = full;
    } else if (!result.backdrop && ['backdrop', 'fanart', 'background', 'hero'].includes(lower)) {
      result.backdrop = full;
    }
  }
  return result;
}

function scanGamesDirectory(rootDir, existingExePaths = new Set()) {
  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new Error('所选目录不存在');
  }

  const normalizedExisting = new Set(
    Array.from(existingExePaths).map((p) => path.normalize(p).toLowerCase())
  );

  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const subdirs = entries.filter(
    (e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name.toLowerCase())
  );

  const candidates = [];

  for (const dir of subdirs) {
    const gameDir = path.join(rootDir, dir.name);
    const exes = [];
    collectExes(gameDir, gameDir, 0, 3, exes);
    if (exes.length === 0) continue;

    const scored = exes
      .map((exe) => ({ ...exe, score: scoreExe(exe, dir.name) }))
      .sort((a, b) => b.score - a.score);

    // Filter out clearly junk installers if better options exist
    const viable = scored.filter((e) => e.score > -500);
    const finalExes = viable.length > 0 ? viable : scored;
    const best = finalExes[0];

    const alreadyAdded = finalExes.some((e) =>
      normalizedExisting.has(path.normalize(e.fullPath).toLowerCase())
    );

    const localImages = findLocalImages(gameDir);

    candidates.push({
      folderName: dir.name,
      suggestedTitle: cleanGameName(dir.name),
      installDir: gameDir,
      recommendedExe: best.fullPath,
      exes: finalExes.slice(0, 8).map((e) => ({
        fullPath: e.fullPath,
        relPath: e.relPath,
        fileName: e.fileName,
        size: e.size
      })),
      localImages,
      alreadyAdded
    });
  }

  // Fallback: if no game subfolders matched, check if rootDir itself is a single game folder
  if (candidates.length === 0) {
    const exes = [];
    collectExes(rootDir, rootDir, 0, 2, exes);
    if (exes.length > 0) {
      const folderName = path.basename(rootDir);
      const scored = exes
        .map((exe) => ({ ...exe, score: scoreExe(exe, folderName) }))
        .sort((a, b) => b.score - a.score);
      const viable = scored.filter((e) => e.score > -500);
      const finalExes = viable.length > 0 ? viable : scored;
      const best = finalExes[0];
      const alreadyAdded = normalizedExisting.has(path.normalize(best.fullPath).toLowerCase());
      candidates.push({
        folderName,
        suggestedTitle: cleanGameName(folderName),
        installDir: rootDir,
        recommendedExe: best.fullPath,
        exes: finalExes.slice(0, 8).map((e) => ({
          fullPath: e.fullPath,
          relPath: e.relPath,
          fileName: e.fileName,
          size: e.size
        })),
        localImages: findLocalImages(rootDir),
        alreadyAdded
      });
    }
  }

  return candidates;
}

module.exports = {
  cleanGameName,
  scanGamesDirectory
};
