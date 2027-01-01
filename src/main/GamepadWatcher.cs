using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class GamepadWatcher {
  [StructLayout(LayoutKind.Sequential, Size = 16)]
  private struct State {
    public uint packet;
    public ushort buttons;
    public byte leftTrigger, rightTrigger;
    public short leftX, leftY, rightX, rightY;
  }

  [DllImport("xinput1_4.dll")]
  private static extern uint XInputGetState(uint index, out State state);

  // The standard XInput call masks Guide. Ordinal 100 is optional.
  [DllImport("xinput1_4.dll", EntryPoint = "#100")]
  private static extern uint XInputGetStateEx(uint index, out State state);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")]
  private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  private struct Rect { public int left, top, right, bottom; }
  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")]
  private static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hwnd);

  [DllImport("user32.dll")]
  private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

  // Positive generations target the overlay, negative ones the library. Zero disables navigation.
  private static volatile int menuId;
  private static void ListenForResume() {
    string line;
    while ((line = Console.ReadLine()) != null) {
      if (line.StartsWith("MENU ")) {
        int id;
        if (int.TryParse(line.Substring(5), out id)) menuId = id;
        continue;
      }
      int pid;
      if (!int.TryParse(line, out pid)) continue;
      bool focused = false;
      try {
        using (var game = Process.GetProcessById(pid)) {
          IntPtr hwnd = game.MainWindowHandle;
          if (hwnd != IntPtr.Zero) {
            if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9); // SW_RESTORE
            focused = SetForegroundWindow(hwnd) || GetForegroundWindow() == hwnd;
          }
        }
      } catch (ArgumentException) {} catch (InvalidOperationException) {} catch (System.ComponentModel.Win32Exception) {}
      Console.WriteLine("FOCUS {0} {1}", pid, focused ? 1 : 0);
    }
  }

  private static void Toggle() {
    IntPtr hwnd = GetForegroundWindow();
    uint pid;
    Rect rect;
    GetWindowThreadProcessId(hwnd, out pid);
    GetWindowRect(hwnd, out rect);
    Console.WriteLine("TOGGLE {0} {1} {2}", pid, (rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
  }

  private class MenuInput {
    private int generation, lastButtons, direction;
    private long repeatAt;
    private bool ready;

    public void Disconnect() {
      if (generation < 0) Console.WriteLine("NAV {0} Disconnected", generation);
      generation = 0;
    }

    public void Update(State pad, long now) {
      int id = menuId;
      if (id == 0) return;
      if (id != generation) {
        generation = id;
        if (id < 0) Console.WriteLine("NAV {0} Connected", id);
        ready = false;
        lastButtons = direction = 0;
      }
      int buttons = pad.buttons & 0x3000; // A / B
      int next = 0;
      // Exactly one axis wins on diagonals. XInput Y is positive upwards.
      int dpad = pad.buttons & 15;
      if ((dpad & 3) == 1) next = 1;
      else if ((dpad & 3) == 2) next = 2;
      else if ((dpad & 12) == 4) next = 3;
      else if ((dpad & 12) == 8) next = 4;
      else {
        int x = pad.leftX, y = pad.leftY;
        int threshold = direction == 0 ? 16500 : 11000;
        if (Math.Abs(x) > Math.Abs(y) && Math.Abs(x) >= threshold) next = x < 0 ? 3 : 4;
        else if (Math.Abs(y) >= threshold) next = y > 0 ? 1 : 2;
      }
      // Ignore buttons held in the game at the moment Guide opened the overlay.
      if (!ready) {
        ready = buttons == 0 && next == 0;
        return;
      }
      string key = null;
      int pressed = buttons & ~lastButtons;
      if ((pressed & 0x2000) != 0) key = "Escape";
      else if ((pressed & 0x1000) != 0) key = "Enter";
      else if (next != 0 && (direction != next || now >= repeatAt)) {
        key = next == 1 ? "ArrowUp" : next == 2 ? "ArrowDown" : next == 3 ? "ArrowLeft" : "ArrowRight";
        repeatAt = now + (direction == next ? 150 : 380);
      }
      direction = next;
      lastButtons = buttons;
      if (key != null) Console.WriteLine("NAV {0} {1}", id, key);
    }
  }

  private const ushort Guide = 0x0400;
  private const int HoldMs = 500;

  public static void Run(ushort combo, bool useGuide, int parentId) {
    new Thread(ListenForResume) { IsBackground = true }.Start();
    // Electron converts physical pixels to DIPs once, even across mixed DPI displays.
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) {}
    var clock = Stopwatch.StartNew();
    var input = new MenuInput();
    uint owner = 0;
    long[] nextProbe = new long[4];
    long[] heldUntil = new long[4];
    bool guideDown = false;
    long checkParent = 0;
    using (var parent = Process.GetProcessById(parentId)) {
      while (true) {
        long now = clock.ElapsedMilliseconds;
        if (now >= checkParent) {
          if (parent.HasExited) return;
          checkParent = now + 2000;
        }
        bool connected = false, guide = false, summon = false;
        bool ownerConnected = false;
        uint firstPad = 0;
        for (uint i = 0; i < 4; i++) {
          if (now < nextProbe[i]) continue;
          State state;
          uint status;
          try {
            status = useGuide ? XInputGetStateEx(i, out state) : XInputGetState(i, out state);
          } catch (EntryPointNotFoundException) {
            useGuide = false;
            Console.WriteLine("NO_GUIDE");
            status = XInputGetState(i, out state);
          }
          if (status != 0) {
            nextProbe[i] = now + 750;
            heldUntil[i] = 0;
            continue;
          }
          if (!connected) firstPad = i;
          connected = true;
          if (useGuide && (state.buttons & Guide) != 0) {
            if (!guideDown && !guide) owner = i;
            guide = true;
          }
          if (i == owner) {
            ownerConnected = true;
            if (menuId != 0 && (state.buttons & Guide) == 0) input.Update(state, now);
          }
          if (combo == 0 || (state.buttons & combo) != combo) {
            heldUntil[i] = 0;
          } else if (heldUntil[i] == 0) {
            heldUntil[i] = now + HoldMs;
          } else if (now >= heldUntil[i]) {
            heldUntil[i] = long.MaxValue;
            owner = i;
            ownerConnected = true;
            summon = true;
          }
        }
        if (!ownerConnected) {
          input.Disconnect();
          if (connected) owner = firstPad;
        }
        if (guide && !guideDown) Toggle();
        else if (summon && !guide) Console.WriteLine("SUMMON");
        guideDown = guide;
        Thread.Sleep(!connected ? 250 : (useGuide || menuId != 0) ? 12 : 60);
      }
    }
  }
}
