const { BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');

class PlayMenu {
  constructor({ sessions, resume, stop, library, setInput }) {
    this.setInput = setInput;
    this.generation = 0;
    this.pendingKeys = [];
    this.sessions = sessions;
    this.resume = resume;
    this.stop = stop;
    this.library = library;
    this.win = null;
    this.current = null;
    ipcMain.handle('play:action', (event, action, pid) => {
      if (event.sender !== this.win?.webContents || !this.win.isVisible()) return false;
      if (action === 'library') return this.library();
      if (action === 'dismiss') return this.dismiss();
      if (action === 'resume') return this.select(pid);
      if (action === 'stop' && pid === this.current && this.sessions.has(pid)) return this.stop(pid);
      return false;
    });
  }

  navigate(key) {
    if (!this.win?.isVisible() || !this.sessions.size) return;
    if (this.win.webContents.isLoadingMainFrame()) {
      if (key.startsWith('Arrow') && this.pendingKeys.length < 3) this.pendingKeys.push(key);
      return;
    }
    this.win.webContents.send('play:navigate', key);
  }

  hide() {
    this.win?.hide();
  }

  async dismiss() {
    const generation = this.generation;
    // B and Guide should always dismiss, even if Windows denies foreground activation.
    await this.select(this.current);
    if (generation === this.generation) this.hide();
    return true;
  }

  async select(pid) {
    if (!this.sessions.has(pid)) return false;
    const generation = this.generation;
    const ok = await this.resume(pid);
    if (ok && generation === this.generation) {
      this.current = pid;
      this.hide();
    }
    return ok;
  }

  refresh() {
    if (!this.sessions.size) {
      this.current = null;
      this.hide();
      return;
    }
    if (!this.win || this.win.webContents.isLoadingMainFrame()) return;
    if (!this.sessions.has(this.current)) this.current = Array.from(this.sessions.keys()).pop();
    this.win.webContents.send('play:show', {
      active: this.current,
      games: Array.from(this.sessions.values(), ({ pid, title, name, startedAt }) => ({ pid, title, name, startedAt }))
    });
  }

  toggle(pid, point) {
    if (this.win?.isVisible()) {
      this.dismiss();
      return;
    }
    this.current = this.sessions.has(pid) ? pid : Array.from(this.sessions.keys()).pop();
    const display = screen.getDisplayNearestPoint(point ? screen.screenToDipPoint(point) : screen.getCursorScreenPoint());
    if (!this.win) {
      const win = this.win = new BrowserWindow({
        ...display.bounds, frame: false, transparent: true, show: false,
        focusable: true, skipTaskbar: true, resizable: false, hasShadow: false, backgroundColor: '#00000000',
        webPreferences: { preload: path.join(__dirname, 'playPreload.js'), sandbox: true, contextIsolation: true }
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.on('closed', () => {
        this.setInput(0);
        this.win = null;
      });
      win.on('hide', () => this.setInput(0));
      win.on('blur', () => win.hide());
      win.webContents.on('did-stop-loading', () => {
        if (!win.isVisible()) return;
        win.webContents.focus();
        this.refresh();
        for (const key of this.pendingKeys) this.navigate(key);
        this.pendingKeys = [];
      });
      win.loadFile(path.join(__dirname, '../renderer/play.html'));
    } else {
      this.win.setBounds(display.bounds);
      this.refresh();
    }
    this.pendingKeys = [];
    this.win.show();
    this.win.moveTop();
    this.win.focus();
    this.win.webContents.focus();
    if (this.win.isVisible()) this.setInput(++this.generation);
  }
}

module.exports = { PlayMenu };
