const { app } = require('electron');

const { originalLauncher } = require('./updater');
const name = 'GameVault';
function loginOptions(mode) {
  const { path, args } = originalLauncher(app);
  args.push('gamevault-login-' + mode);
  return { name, path, args };
}

function getLoginMode() {
  if (process.platform !== 'win32') return 'off';
  // Electron's openAtLogin may refer to its default entry rather than our named one.
  const { launchItems } = app.getLoginItemSettings({ path: originalLauncher(app).path });
  const item = launchItems.find(i => i.scope === 'user' && i.name === name && i.enabled);
  if (item) {
    for (const mode of ['tray', 'fullscreen']) {
      const { args } = loginOptions(mode);
      if (args.length === item.args.length && args.every((arg, i) => arg === item.args[i])) return mode;
    }
  }
  return 'off';
}

function setLoginMode(mode) {
  if (process.platform !== 'win32' || !['off', 'tray', 'fullscreen'].includes(mode)) {
    throw new Error('无效的登录启动方式');
  }
  const enabled = mode !== 'off';
  app.setLoginItemSettings({ ...loginOptions(mode), openAtLogin: enabled, enabled });
  if (getLoginMode() !== mode) throw new Error('请检查 Windows 启动应用设置');
  return mode;
}

module.exports = { getLoginMode, setLoginMode };
