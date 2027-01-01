const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const { versionOf, newer, verifyRelease, keyFile } = require('./release');

const maxBytes = 400 * 1024 * 1024;
const executable = 'GameVault.exe';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

function catalogRelease(data) {
  if (!data?.ok || !Array.isArray(data.items)) throw new Error('下载中心目录格式错误');
  const item = data.items.find(i => i?.id === 'gamevault-win' && i.category === 'gamevault');
  if (!item?.exists || !/\.zip$/i.test(item.filename) || !versionOf(item.version)) {
    throw new Error('下载中心没有可用的 GameVault 绿色版');
  }
  if (!Number.isSafeInteger(item.size) || item.size < 22 || item.size > maxBytes) throw new Error('更新包大小异常');
  return { version: versionOf(item.version), size: item.size };
}

async function fetchFile(fetcher, url, signal) {
  const response = await fetcher(url, { signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
  if (response.status !== 200 || !response.body) throw new Error('下载中心请求失败（HTTP ' + response.status + '）');
  return response;
}

async function checkCatalog(fetcher, base, signal) {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const response = await fetchFile(fetcher, base + '/api/catalog', timeout);
  const chunks = [];
  let total = 0;
  for await (const part of response.body) {
    total += part.length;
    if (total > 2097152) throw new Error('下载中心目录过大');
    chunks.push(part);
  }
  return catalogRelease(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

async function extract(file, dir, version) {
  // Run only after authentication. Paths are passed as environment values, never code.
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const code = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    '[IO.Compression.ZipFile]::ExtractToDirectory($env:GV_ZIP,$env:GV_STAGE)';
  await promisify(execFile)(ps, ['-NoProfile', '-NonInteractive', '-Command', code], {
    windowsHide: true, timeout: 120000, env: { ...process.env, GV_ZIP: file, GV_STAGE: dir }
  });
  let root = dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.length === 1 && entries[0].isDirectory()) root = path.join(dir, entries[0].name);
  const appDir = path.join(root, 'resources', 'app');
  const pkg = readJson(path.join(appDir, 'package.json'));
  if (pkg.name !== 'game-vault' || pkg.version !== version || pkg.main !== 'src/main/main.js' ||
      !fs.statSync(path.join(root, executable)).isFile() || !fs.statSync(path.join(appDir, pkg.main)).isFile() ||
      !fs.statSync(path.join(appDir, 'src/renderer/index.html')).isFile() ||
      fs.readFileSync(path.join(appDir, 'src/main/update-public.pem'), 'utf8').trim().replace(/\r/g, '') !==
        fs.readFileSync(keyFile, 'utf8').trim().replace(/\r/g, '')) {
    throw new Error('更新包内容、版本或发布密钥不匹配');
  }
  return root;
}

async function stageRelease({ fetcher, base, release, cache, signal, report }) {
  const work = fs.mkdtempSync(path.join(cache, '.stage-'));
  const zip = path.join(work, 'download.zip');
  const { version, size } = release;
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(240000)]);
    const response = await fetchFile(fetcher, base + '/download/gamevault-win', timeout);
    let total = 0, last = -1;
    await pipeline(response.body, async function* (chunks) {
      for await (const part of chunks) {
        total += part.length;
        if (total > size) throw new Error('更新包超出声明大小');
        const percent = Math.floor(total * 100 / size);
        if (percent !== last) report('正在下载 v' + version + ' · ' + percent + '%');
        last = percent;
        yield part;
      }
    }, fs.createWriteStream(zip, { flags: 'wx' }), { signal: timeout });
    if (total !== size) throw new Error('更新包下载不完整');
    report('正在验证 v' + version + ' 的签名');
    await verifyRelease(zip, version);
    signal.throwIfAborted();
    report('正在准备 v' + version);
    const root = await extract(zip, path.join(work, 'unpacked'), version);
    signal.throwIfAborted();
    const target = path.join(cache, version);
    if (fs.existsSync(target)) throw new Error('目标版本目录已存在，请检查更新缓存');
    fs.renameSync(root, target);
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

// Keep the original shortcut, login entry and source tree intact. All versions
// installed by the same launcher share a small, atomically replaced state file.
function installPaths(app) {
  const base = path.join(process.env.LOCALAPPDATA, 'GameVault', 'updates');
  const exeDir = path.dirname(process.execPath);
  const relative = path.relative(base, exeDir).split(path.sep);
  const installed = app.isPackaged && relative.length === 2 &&
    /^[0-9a-f]{20}$/.test(relative[0]) && relative[1] === app.getVersion();
  const origin = app.isPackaged ? process.execPath : app.getAppPath();
  const channel = crypto.createHash('sha256').update(origin.toLowerCase()).digest('hex').slice(0, 20);
  const cache = installed ? path.dirname(exeDir) : path.join(base, channel);
  return { cache, installed, file: path.join(cache, 'state.json') };
}

function originalLauncher(app) {
  const fallback = { path: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] };
  if (process.platform !== 'win32') return fallback;
  const paths = installPaths(app);
  if (paths.installed) {
    try {
      const launcher = readJson(paths.file).launcher;
      if (launcher && fs.existsSync(launcher.path)) return launcher;
    } catch {}
  }
  return fallback;
}

class Updater {
  constructor({ app, fetcher, settings, publish, busy, mode }) {
    Object.assign(this, { app, fetcher, settings, publish, busy, mode });
    const paths = installPaths(app);
    this.paths = paths;
    this.version = app.getVersion();
    this.state = {};
    try { this.state = readJson(paths.file); } catch {}
    this.status = { version: this.version, phase: 'idle', message: '尚未检查更新' };
  }

  save(patch) {
    const { file, cache } = this.paths;
    const next = { ...this.state, ...patch };
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(next), 'utf8');
    fs.renameSync(file + '.tmp', file);
    this.state = next;
  }

  notify(phase, message) {
    this.status = { version: this.version, phase, message };
    this.publish(this.status);
    return this.status;
  }

  target(version) {
    if (!version || versionOf(version) !== version) return null;
    const exe = path.join(this.paths.cache, version, executable);
    return fs.existsSync(exe) ? exe : null;
  }

  launch(version, trial) {
    const execPath = this.target(version);
    if (!execPath || !newer(version, this.version)) return false;
    if (trial) this.save({ trial: version, ready: null });
    const args = this.mode();
    this.app.relaunch({ execPath, args });
    this.app.quit();
    return true;
  }

  route() {
    // A trial is promoted only after the new renderer has loaded the library.
    const { trial, ready, current } = this.state;
    if (trial && this.paths.installed && trial === this.version) return false;
    if (trial) this.save({ trial: null, failed: trial });
    if (this.settings().autoUpdate && ready && this.launch(ready, true)) return true;
    return this.launch(current, false);
  }

  started() {
    if (this.paths.installed && this.state.trial === this.version) {
      const previous = this.state.current;
      this.save({ current: this.version, previous, failed: null, trial: null });
      this.notify('updated', '已更新至 v' + this.version);
      return;
    }
    if (this.settings().autoUpdate) this.check();
  }

  disable() {
    this.abort?.abort();
    this.notify('idle', '启动时自动更新已关闭');
  }

  async check() {
    if (this.abort) return this.status;
    const controller = this.abort = new AbortController();
    const signal = controller.signal;
    const report = msg => { if (!signal.aborted) this.notify('checking', msg); };
    try {
      if (newer(this.state.ready, this.version) && this.target(this.state.ready)) {
        return this.notify('ready', 'v' + this.state.ready + ' 已就绪');
      }
      const url = new URL(this.settings().cloudServerUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('请检查软路由地址');
      }
      const base = url.href.replace(/\/+$/, '');
      report('正在检查软路由下载中心');
      const release = await checkCatalog(this.fetcher, base, signal);
      if (!newer(release.version, this.version)) {
        return this.notify('latest', '无需更新 · 软路由 v' + release.version);
      }
      if (this.state.failed === release.version) throw new Error('v' + release.version + ' 上次启动未完成，已保留原版');
      fs.mkdirSync(this.paths.cache, { recursive: true });
      await stageRelease({ fetcher: this.fetcher, base, release, cache: this.paths.cache, signal, report });
      this.save({ ready: release.version, launcher: originalLauncher(this.app) });
      return this.notify('ready', 'v' + release.version + ' 已就绪');
    } catch (error) {
      if (signal.aborted) return this.status;
      const message = error.message;
      return this.notify('error', /^[\u4e00-\u9fff]|^v\d/.test(message) ? message : '无法完成更新，请检查软路由连接、更新包和磁盘空间');
    } finally {
      this.abort = null;
    }
  }

  restart() {
    if (this.busy() || !this.state.ready) return false;
    return this.launch(this.state.ready, true);
  }
}

module.exports = { Updater, originalLauncher, catalogRelease, stageRelease };
