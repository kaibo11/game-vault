const { spawn } = require('child_process');
const { createInterface } = require('readline');
const fs = require('fs');
const path = require('path');

const COMBO_MASKS = {
  back_start: 0x0010 | 0x0020,
  lb_rb_start: 0x0100 | 0x0200 | 0x0010,
  lb_rb_back: 0x0100 | 0x0200 | 0x0020
};

class GamepadHotkeyWatcher {
  constructor(onSummon, onMenuInput) {
    this.onMenuInput = onMenuInput;
    this.menuId = 0;
    this.onSummon = onSummon;
    this.child = null;
    this.restartTimer = null;
  }

  start({ gamepadSummonCombo = 'back_start', gamepadGuideEnabled = true }) {
    this.stop();
    if (process.platform !== 'win32') return;
    const mask = Number(COMBO_MASKS[gamepadSummonCombo]) || 0;
    if (!mask && !gamepadGuideEnabled) return;

    const source = fs.readFileSync(path.join(__dirname, 'GamepadWatcher.cs'), 'utf8');
    const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${source}
'@
[GamepadWatcher]::Run(${mask}, ${gamepadGuideEnabled ? '$true' : '$false'}, ${process.pid})
`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const launch = () => {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child;
      child.stdin.on('error', () => this.finishResume?.(false));
      if (this.menuId) this.setMenu(this.menuId);
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (this.child !== child) return;
        if (line === 'NO_GUIDE') console.warn('[Gamepad] Guide unavailable, using standard XInput');
        const [event, pid, x, y] = line.split(' ');
        if (event === 'NAV' && this.menuId && Number(pid) === this.menuId) this.onMenuInput?.(x, this.menuId);
        if (event === 'TOGGLE') this.onSummon(true, Number(pid), { x: Number(x), y: Number(y) });
        if (event === 'SUMMON') this.onSummon(false);
        if (event === 'FOCUS') this.finishResume?.(x === '1', Number(pid));
      });
      let error = '';
      child.stderr.on('data', (chunk) => { error = (error + chunk).slice(-1500); });
      child.on('error', (err) => { error = err.message; });
      child.on('close', (code) => {
        // A replaced watcher must never restart or consume input.
        if (this.child !== child) return;
        this.child = null;
        if (this.menuId < 0) this.onMenuInput?.('Disconnected', this.menuId);
        console.warn('[Gamepad] Watcher exited:', code, error);
        this.restartTimer = setTimeout(launch, 5000);
      });
    };
    launch();
  }

  setMenu(id) {
    this.menuId = id;
    if (this.child?.stdin.writable) this.child.stdin.write('MENU ' + id + '\n');
  }

  resume(pid) {
    if (!this.child?.stdin.writable || this.finishResume) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => this.finishResume(false), 1200);
      this.finishResume = (ok, returnedPid = pid) => {
        if (pid !== returnedPid) return;
        clearTimeout(timeout);
        this.finishResume = null;
        resolve(ok);
      };
      this.child.stdin.write(String(pid) + '\n');
    });
  }

  stop() {
    this.finishResume?.(false);
    clearTimeout(this.restartTimer);
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
  }
}

module.exports = { GamepadHotkeyWatcher, COMBO_MASKS };
