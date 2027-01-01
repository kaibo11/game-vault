const { spawn } = require('child_process');

// Standard XInput button bitmasks (xinput1_4.dll)
// START = 0x0010, BACK = 0x0020, LB = 0x0100, RB = 0x0200
const COMBO_MASKS = {
  back_start: 0x0010 | 0x0020,
  lb_rb_start: 0x0100 | 0x0200 | 0x0010,
  lb_rb_back: 0x0100 | 0x0200 | 0x0020
};

function buildWatcherScript(mask, holdMs = 450, pollMs = 80) {
  return `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class XInputNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_GAMEPAD {
    public ushort wButtons;
    public byte bLeftTrigger;
    public byte bRightTrigger;
    public short sThumbLX;
    public short sThumbLY;
    public short sThumbRX;
    public short sThumbRY;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct XINPUT_STATE {
    public uint dwPacketNumber;
    public XINPUT_GAMEPAD Gamepad;
  }
  [DllImport("xinput1_4.dll")]
  public static extern uint XInputGetState(uint dwUserIndex, out XINPUT_STATE pState);
}
"@
$mask = [uint16]${mask}
$holdMs = ${holdMs}
$pollMs = ${pollMs}
$st = New-Object XInputNative+XINPUT_STATE
$holdStart = $null
$fired = $false
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()

while ($true) {
  $comboDown = $false
  for ($i = 0; $i -lt 4; $i++) {
    if ([XInputNative]::XInputGetState([uint32]$i, [ref]$st) -eq 0) {
      if (($st.Gamepad.wButtons -band $mask) -eq $mask) {
        $comboDown = $true
        break
      }
    }
  }
  if ($comboDown) {
    if ($null -eq $holdStart) {
      $holdStart = [Environment]::TickCount
      $fired = $false
    } elseif (-not $fired) {
      $elapsed = [Environment]::TickCount - $holdStart
      if ($elapsed -ge $holdMs) {
        $fired = $true
        [Console]::Out.WriteLine("SUMMON")
        [Console]::Out.Flush()
      }
    }
  } else {
    $holdStart = $null
    $fired = $false
  }
  Start-Sleep -Milliseconds $pollMs
}
`;
}

class GamepadHotkeyWatcher {
  constructor(onSummon) {
    this.onSummon = onSummon;
    this.child = null;
    this.currentCombo = 'off';
    this.stopped = false;
    this.restartTimer = null;
  }

  start(combo = 'back_start') {
    if (process.platform !== 'win32') return;
    this.stop();
    this.currentCombo = combo;
    if (!combo || combo === 'off' || !COMBO_MASKS[combo]) return;

    this.stopped = false;
    this._spawnWatcher(COMBO_MASKS[combo]);
  }

  _spawnWatcher(mask) {
    if (this.stopped) return;
    const script = buildWatcherScript(mask, 450, 80);
    const encoded = Buffer.from(script, 'utf16le').toString('base64');

    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        }
      );
      this.child = child;

      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line === 'SUMMON' && typeof this.onSummon === 'function') {
            this.onSummon();
          }
        }
      });

      child.on('exit', () => {
        if (this.child === child) this.child = null;
        if (!this.stopped && this.currentCombo !== 'off') {
          this.restartTimer = setTimeout(() => {
            if (!this.stopped && COMBO_MASKS[this.currentCombo]) {
              this._spawnWatcher(COMBO_MASKS[this.currentCombo]);
            }
          }, 5000);
        }
      });

      child.on('error', () => {
        if (this.child === child) this.child = null;
      });
    } catch (err) {
      console.warn('[GamepadHotkey] Failed to start XInput watcher:', err.message);
    }
  }

  stop() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.child) {
      try {
        this.child.kill();
      } catch (_) {}
      this.child = null;
    }
  }
}

module.exports = { GamepadHotkeyWatcher, COMBO_MASKS };
