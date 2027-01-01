(() => {
  const AXIS_DEADZONE = 0.45;
  const REPEAT_DELAY_MS = 340;
  const REPEAT_INTERVAL_MS = 115;

  const gpState = {
    connected: false,
    gamepadName: '',
    nativeNavigation: false,
    activeMode: false, // true when navigating with gamepad; hides on mouse move
    focusedEl: null,
    lastWallGameId: null,
    prevButtons: [],
    viewPressedAt: null,
    dirState: {
      up: { held: false, nextAt: 0 },
      down: { held: false, nextAt: 0 },
      left: { held: false, nextAt: 0 },
      right: { held: false, nextAt: 0 }
    },
    rafId: null
  };

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.disabled) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  }

  function getActiveContext() {
    const lightbox = document.getElementById('lightbox');
    if (lightbox && !lightbox.classList.contains('hidden')) {
      return { type: 'lightbox', root: lightbox };
    }
    const openModal = document.querySelector('.modal-backdrop:not(.hidden)');
    if (openModal) {
      return { type: 'modal', root: openModal };
    }
    const detail = document.getElementById('detailOverlay');
    if (detail && !detail.classList.contains('hidden')) {
      return { type: 'detail', root: detail };
    }
    return { type: 'library', root: document.getElementById('mainStage') || document.body };
  }

  function getFocusableElements(ctx) {
    if (!ctx || !ctx.root) return [];

    if (ctx.type === 'lightbox') {
      return [document.getElementById('lightboxClose')].filter(isVisible);
    }

    if (ctx.type === 'modal') {
      if (ctx.root.id !== 'quickLaunchModal') return [];
      const selector = [
        '.modal-body button',
        '.modal-footer button',
        '.modal-close'
      ].join(', ');
      return Array.from(ctx.root.querySelectorAll(selector)).filter(isVisible);
    }

    if (ctx.type === 'detail') {
      const selector = [
        '#detailLaunchBtn',
        '#detailLaunchAllBtn',
        '#detailStopBtn',
        '#detailFavBtn',
        '#detailBackBtn',
        '.instance-card button[data-inst-action="launch"]',
        '.instance-card button[data-inst-action="stop"]',
        '.shot-thumb'
      ].join(', ');
      return Array.from(ctx.root.querySelectorAll(selector)).filter(isVisible);
    }

    // Library view: prioritize poster cards / list rows (and empty state actions if empty)
    const emptyState = document.getElementById('emptyState');
    if (emptyState && !emptyState.classList.contains('hidden')) {
      return [];
    }

    const cards = Array.from(
      document.querySelectorAll('#gamesContainer .poster-card, #gamesContainer .list-row')
    ).filter(isVisible);

    if (cards.length > 0) {
      return cards;
    }

    const resetBtn = document.getElementById('resetFilterBtn');
    if (isVisible(resetBtn)) return [resetBtn];
    return [];
  }

  function setFocus(el, shouldScroll = true) {
    if (gpState.focusedEl && gpState.focusedEl !== el) {
      gpState.focusedEl.classList.remove('gp-focused');
    }
    gpState.focusedEl = el || null;
    if (el) {
      el.classList.add('gp-focused');
      if (el.dataset?.gameId) {
        gpState.lastWallGameId = el.dataset.gameId;
        window.gameVault?.setTvArt(el.dataset.gameId);
      }
      if (shouldScroll) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    }
    updateHud();
  }

  function clearFocus() {
    if (gpState.focusedEl) {
      gpState.focusedEl.classList.remove('gp-focused');
      gpState.focusedEl = null;
    }
  }

  function ensureValidFocus(preferDefault = false) {
    const ctx = getActiveContext();
    const candidates = getFocusableElements(ctx);
    if (candidates.length === 0) {
      clearFocus();
      return null;
    }

    if (!preferDefault && gpState.focusedEl && candidates.includes(gpState.focusedEl)) {
      return gpState.focusedEl;
    }

    // Context-aware default focus
    if (ctx.type === 'detail') {
      const stopBtn = document.getElementById('detailStopBtn');
      if (stopBtn && candidates.includes(stopBtn)) {
        setFocus(stopBtn, false);
        return stopBtn;
      }
      const launchBtn = document.getElementById('detailLaunchBtn');
      if (launchBtn && candidates.includes(launchBtn)) {
        setFocus(launchBtn, false);
        return launchBtn;
      }
    }

    if (ctx.type === 'library' && gpState.lastWallGameId) {
      const prevCard = candidates.find((el) => el.dataset?.gameId === gpState.lastWallGameId);
      if (prevCard) {
        setFocus(prevCard, true);
        return prevCard;
      }
    }

    setFocus(candidates[0], true);
    return candidates[0];
  }

  // 2D Spatial navigation using actual screen coordinates
  function findNextSpatial(current, candidates, direction) {
    if (!current || candidates.length <= 1) return candidates[0] || null;
    const curRect = current.getBoundingClientRect();
    const cx = curRect.left + curRect.width / 2;
    const cy = curRect.top + curRect.height / 2;

    let best = null;
    let bestScore = Infinity;

    for (const el of candidates) {
      if (el === current) continue;
      const r = el.getBoundingClientRect();
      const tx = r.left + r.width / 2;
      const ty = r.top + r.height / 2;
      const dx = tx - cx;
      const dy = ty - cy;

      let primary = 0;
      let secondary = 0;

      if (direction === 'right') {
        if (dx <= 8) continue;
        primary = dx;
        secondary = Math.abs(dy);
      } else if (direction === 'left') {
        if (dx >= -8) continue;
        primary = -dx;
        secondary = Math.abs(dy);
      } else if (direction === 'down') {
        if (dy <= 8) continue;
        primary = dy;
        secondary = Math.abs(dx);
      } else if (direction === 'up') {
        if (dy >= -8) continue;
        primary = -dy;
        secondary = Math.abs(dx);
      }

      // Strongly prefer elements aligned on the same row/column
      const score = primary + secondary * 2.6;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }

    // Wrap around horizontally on grid rows if needed? Better: keep natural clamping or row-wrap for left/right
    if (!best && (direction === 'left' || direction === 'right')) {
      const idx = candidates.indexOf(current);
      if (idx >= 0) {
        const nextIdx = direction === 'right' ? idx + 1 : idx - 1;
        if (nextIdx >= 0 && nextIdx < candidates.length) {
          return candidates[nextIdx];
        }
      }
    }

    return best || current;
  }

  function moveDirection(direction) {
    activateGamepadMode();
    const ctx = getActiveContext();
    const candidates = getFocusableElements(ctx);
    if (candidates.length === 0) return;

    if (!gpState.focusedEl || !candidates.includes(gpState.focusedEl)) {
      ensureValidFocus(true);
      return;
    }

    const next = findNextSpatial(gpState.focusedEl, candidates, direction);
    if (next && next !== gpState.focusedEl) {
      setFocus(next, true);
    }
  }

  function cycleCategory(delta) {
    const ctx = getActiveContext();
    if (ctx.type !== 'library') return;

    const navButtons = Array.from(document.querySelectorAll('.sidebar .nav-item:not([data-filter="unscraped"])')).filter(isVisible);
    if (navButtons.length === 0) return;

    let activeIdx = navButtons.findIndex((b) => b.classList.contains('active'));
    if (activeIdx < 0) activeIdx = 0;
    const nextIdx = (activeIdx + delta + navButtons.length) % navButtons.length;
    navButtons[nextIdx].click();
    document.querySelector('.sidebar .nav-item.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });

    // Refocus first card in the newly selected category
    setTimeout(() => ensureValidFocus(true), 40);
  }

  function scrollActiveContainer(deltaY) {
    const ctx = getActiveContext();
    let scroller = null;
    if (ctx.type === 'detail') {
      scroller = document.querySelector('#detailOverlay .detail-scroll');
    } else if (ctx.type === 'modal') {
      scroller = ctx.root.querySelector('.modal-body');
    } else {
      scroller = document.getElementById('libraryView');
    }
    if (scroller) {
      scroller.scrollBy({ top: deltaY, behavior: 'auto' });
    }
  }

  function handleConfirm() {
    activateGamepadMode();
    const ctx = getActiveContext();
    const el = ensureValidFocus(false);
    if (!el) return;

    if (el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'search')) {
      el.focus();
      return;
    }

    if (ctx.type === 'library' && el.dataset?.gameId) {
      if (window.gameVault?.openDetail) {
        window.gameVault.openDetail(el.dataset.gameId);
      } else {
        el.click();
      }
      setTimeout(() => ensureValidFocus(true), 50);
      return;
    }

    el.click();
    setTimeout(() => ensureValidFocus(false), 80);
  }

  function handleBack() {
    activateGamepadMode();
    const ctx = getActiveContext();

    if (ctx.type === 'lightbox') {
      document.getElementById('lightbox')?.classList.add('hidden');
      setTimeout(() => ensureValidFocus(false), 40);
      return;
    }

    if (ctx.type === 'modal') {
      ctx.root.classList.add('hidden');
      setTimeout(() => ensureValidFocus(false), 40);
      return;
    }

    if (ctx.type === 'detail') {
      if (window.gameVault?.closeDetail) {
        window.gameVault.closeDetail();
      } else {
        document.getElementById('detailBackBtn')?.click();
      }
      setTimeout(() => ensureValidFocus(true), 50);
      return;
    }

    // In library view, pressing B resets search/filter back to All Games if filtered
    const resetBtn = document.getElementById('resetFilterBtn');
    if (isVisible(resetBtn)) {
      resetBtn.click();
      setTimeout(() => ensureValidFocus(true), 50);
    }
  }

  function handleQuickActionX() {
    activateGamepadMode();
    const ctx = getActiveContext();

    if (ctx.type === 'library') {
      const el = ensureValidFocus(false);
      const gameId = el?.dataset?.gameId;
      if (gameId && window.gameVault?.launchGame) {
        window.gameVault.launchGame(gameId);
      }
      return;
    }

    if (ctx.type === 'detail') {
      document.getElementById('detailFavBtn')?.click();
    }
  }

  function handleQuickActionY() {
    activateGamepadMode();
    const ctx = getActiveContext();

    if (ctx.type === 'library') {
      const el = ensureValidFocus(false);
      const gameId = el?.dataset?.gameId;
      if (gameId && window.gameVault?.toggleFavorite) {
        window.gameVault.toggleFavorite(gameId);
      }
      return;
    }

    if (ctx.type === 'detail') {
      const stopBtn = document.getElementById('detailStopBtn');
      if (isVisible(stopBtn)) {
        stopBtn.click();
      }
    }
  }

  function handleStartButton() {
    activateGamepadMode();
    const ctx = getActiveContext();
    if (ctx.type === 'detail') {
      document.getElementById('detailLaunchBtn')?.click();
    } else if (ctx.type === 'library') {
      const el = ensureValidFocus(false);
      const gameId = el?.dataset?.gameId;
      if (gameId && window.gameVault?.launchGame) {
        window.gameVault.launchGame(gameId);
      }
    }
  }

  function handleSelectButton() {
    activateGamepadMode();
    const ctx = getActiveContext();
    if (ctx.type === 'library') {
      window.gameVault?.toggleFullscreen();
    }
  }

  function activateGamepadMode() {
    if (!gpState.activeMode) {
      gpState.activeMode = true;
      document.body.classList.add('gamepad-active');
      updateHud();
    }
  }

  function deactivateGamepadMode() {
    if (gpState.activeMode) {
      gpState.activeMode = false;
      document.body.classList.remove('gamepad-active');
      clearFocus();
      updateHud();
    }
  }

  function updateConnectionIndicator() {
    const pill = document.getElementById('gamepadStatusPill');
    if (!pill) return;
    pill.classList.toggle('hidden', !gpState.connected);
    if (gpState.connected) {
      pill.title = `已连接手柄：${gpState.gamepadName || '标准控制器'}（点击查看键位说明）`;
    }
  }

  function updateHud() {
    const hud = document.getElementById('gamepadHud');
    if (!hud) return;

    const shouldShow = gpState.connected && gpState.activeMode;
    hud.classList.toggle('hidden', !shouldShow);
    if (!shouldShow) return;

    const ctx = getActiveContext();
    let hints = [];
    if (ctx.type === 'library') {
      hints = [
        ['十字键 / 摇杆', '移动'],
        ['A', '查看详情'],
        ['X', '直接启动 EXE'],
        ['Y', '收藏'],
        ['LB / RB', '切换分类'],
        ['View', document.body.classList.contains('tv') ? '退出全屏' : '全屏']
      ];
    } else if (ctx.type === 'detail') {
      const stopVisible = isVisible(document.getElementById('detailStopBtn'));
      hints = [
        ['十字键 / 摇杆', '选择按钮'],
        ['A', stopVisible ? '关闭 / 确认' : '启动 / 确认'],
        ['B', '返回海报墙'],
        ['X', '收藏'],
        ...(stopVisible ? [['Y', '关闭游戏']] : []),
        ['右摇杆', '滚动页面']
      ];
    } else if (ctx.type === 'modal') {
      hints = [
        ['十字键 / 摇杆', '选择'],
        ['A', '确认'],
        ['B', '关闭弹窗'],
        ['右摇杆', '滚动列表']
      ];
    } else {
      hints = [['B', '关闭预览']];
    }

    hud.innerHTML = hints
      .map(([key, label]) => `<span class="gp-hint"><kbd>${key}</kbd>${label}</span>`)
      .join('');
  }

  function getActiveGamepad() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of pads) {
      if (pad && pad.connected) return pad;
    }
    return null;
  }

  function pollLoop(now) {
    gpState.rafId = requestAnimationFrame(pollLoop);

    const pad = getActiveGamepad();
    const wasConnected = gpState.connected;
    gpState.connected = Boolean(pad);
    if (pad && pad.id !== gpState.gamepadName) {
      gpState.gamepadName = pad.id;
    }
    if (gpState.connected !== wasConnected) {
      updateConnectionIndicator();
      updateHud();
    }

    // Critical: do NOT process controller input when GameVault window is unfocused
    // (prevents accidental clicks while actually playing a launched game!)
    if (!pad || !document.hasFocus()) {
      gpState.viewPressedAt = null;
      gpState.prevButtons = pad ? pad.buttons.map((b) => b.pressed) : [];
      return;
    }

    const buttons = pad.buttons.map((b) => Boolean(b.pressed));
    const justPressed = (idx) => Boolean(buttons[idx] && !gpState.prevButtons[idx]);

    // Standard Gamepad Mapping (XInput / Xbox / DualSense / Switch Pro)
    if (!gpState.nativeNavigation && justPressed(0)) handleConfirm();       // A / Cross
    if (!gpState.nativeNavigation && justPressed(1)) handleBack();          // B / Circle
    if (justPressed(2)) handleQuickActionX();  // X / Square
    if (justPressed(3)) handleQuickActionY();  // Y / Triangle
    if (justPressed(4)) cycleCategory(-1);     // LB / L1
    if (justPressed(5)) cycleCategory(1);      // RB / R1
    if (justPressed(8)) gpState.viewPressedAt = now;
    if (buttons[9] || buttons[4] || buttons[5]) gpState.viewPressedAt = null;
    if (!buttons[8] && gpState.viewPressedAt !== null) {
      if (now - gpState.viewPressedAt < 450) handleSelectButton();
      gpState.viewPressedAt = null;
    }
    if (justPressed(9) && !buttons[8] && !(buttons[4] && buttons[5])) handleStartButton();

    // LT / RT quick scroll
    if (pad.buttons[6]?.value > 0.5) scrollActiveContainer(-16);
    if (pad.buttons[7]?.value > 0.5) scrollActiveContainer(16);

    // Right analog stick smooth scroll
    const rx = pad.axes[2] || 0;
    const ry = pad.axes[3] || 0;
    if (Math.abs(ry) > 0.25) {
      activateGamepadMode();
      scrollActiveContainer(ry * 18);
    }
    void rx;

    // Directional input (Left stick + D-Pad) with smooth key repeat
    const lx = pad.axes[0] || 0;
    const ly = pad.axes[1] || 0;
    const dirs = {
      up: Boolean(buttons[12]) || ly < -AXIS_DEADZONE,
      down: Boolean(buttons[13]) || ly > AXIS_DEADZONE,
      left: Boolean(buttons[14]) || lx < -AXIS_DEADZONE,
      right: Boolean(buttons[15]) || lx > AXIS_DEADZONE
    };

    for (const dir of ['up', 'down', 'left', 'right']) {
      const st = gpState.dirState[dir];
      if (!gpState.nativeNavigation && dirs[dir]) {
        if (!st.held) {
          st.held = true;
          st.nextAt = now + REPEAT_DELAY_MS;
          moveDirection(dir);
        } else if (now >= st.nextAt) {
          st.nextAt = now + REPEAT_INTERVAL_MS;
          moveDirection(dir);
        }
      } else {
        st.held = false;
      }
    }

    gpState.prevButtons = buttons;
  }

  const arrowDirection = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

  function navigateLibrary(key) {
    if (key === 'Connected' || key === 'Disconnected') {
      gpState.nativeNavigation = key === 'Connected';
      return;
    }
    if (arrowDirection[key]) {
      ensureValidFocus(false);
      moveDirection(arrowDirection[key]);
    } else if (key === 'Enter') {
      handleConfirm();
    } else if (key === 'Escape') {
      handleBack();
    }
  }

  function initGamepad() {
    window.api.onLibraryInput(navigateLibrary);
    window.addEventListener('keydown', e => {
      if (!arrowDirection[e.key] || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target.closest('input, select, textarea, [contenteditable="true"]')) return;
      if (getActiveContext().type !== 'library') return;
      e.preventDefault();
      navigateLibrary(e.key);
    });
    window.addEventListener('gamepadconnected', (e) => {
      gpState.connected = true;
      gpState.gamepadName = e.gamepad?.id || '游戏手柄';
      updateConnectionIndicator();
      activateGamepadMode();
      ensureValidFocus(true);
      if (window.gameVault?.showToast) {
        window.gameVault.showToast('手柄已连接，支持十字键/摇杆操控海报墙', 'success');
      }
    });

    window.addEventListener('gamepaddisconnected', () => {
      const remaining = getActiveGamepad();
      gpState.connected = Boolean(remaining);
      gpState.gamepadName = remaining?.id || '';
      updateConnectionIndicator();
      if (!gpState.connected) {
        deactivateGamepadMode();
        if (window.gameVault?.showToast) {
          window.gameVault.showToast('手柄已断开连接');
        }
      }
    });

    // Moving the mouse cleanly exits gamepad focus highlight until next controller input
    let lastMouseX = 0;
    let lastMouseY = 0;
    window.addEventListener('mousemove', (e) => {
      if (Math.abs(e.clientX - lastMouseX) + Math.abs(e.clientY - lastMouseY) > 12) {
        lastMouseX = e.clientX;
        lastMouseY = e.clientY;
        deactivateGamepadMode();
      }
    });

    // Clicking gamepad status pill opens Settings keymap
    document.getElementById('gamepadStatusPill')?.addEventListener('click', () => {
      document.getElementById('btnSettings')?.click();
    });

    // Re-sync focus whenever library re-renders in gamepad mode
    window.gamepadController = {
      onViewUpdated: () => {
        if (gpState.activeMode) {
          setTimeout(() => ensureValidFocus(false), 30);
        }
      },
      focusDetailDefault: () => {
        if (gpState.activeMode) {
          setTimeout(() => ensureValidFocus(true), 40);
        }
      },
      activateFromSummon: () => {
        gpState.prevButtons = getActiveGamepad()?.buttons.map(b => b.pressed) || [];
        gpState.viewPressedAt = null;
        activateGamepadMode();
        ensureValidFocus(false);
        setTimeout(() => { if (gpState.activeMode) ensureValidFocus(false); }, 60);
      }
    };

    // Start polling loop (detects controllers already plugged in before launch too)
    gpState.rafId = requestAnimationFrame(pollLoop);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initGamepad);
  } else {
    initGamepad();
  }
})();
