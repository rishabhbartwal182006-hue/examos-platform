/**
 * Browser Lockdown Guard
 * Detects tab switches, window blur/split-screen, fullscreen exit,
 * blocks copy/paste/right-click/DevTools shortcuts, and watches for injected extension overlays.
 */
export class LockdownGuard {
  constructor({ onViolation, onFullscreenExit }) {
    this.onViolation = onViolation;
    this.onFullscreenExit = onFullscreenExit;
    this.active = false;
    this.lastBlurAt = 0;
    this.lastResizeAt = 0;
    this.observer = null;
    this.handlers = {};
  }

  async enterFullscreen() {
    const el = document.documentElement;
    if (!document.fullscreenElement && el.requestFullscreen) {
      try {
        await el.requestFullscreen();
        return true;
      } catch {
        return false;
      }
    }
    return Boolean(document.fullscreenElement);
  }

  start() {
    if (this.active) return;
    this.active = true;

    // 1. Tab switch detection
    this.handlers.visibility = () => {
      if (!this.active) return;
      if (document.hidden) {
        this.lastBlurAt = Date.now();
        this.onViolation('tab_switch', 'Switched browser tab or minimized window');
      }
    };
    document.addEventListener('visibilitychange', this.handlers.visibility);

    // 2. Window focus loss (Alt+Tab, clicking another app/AI window, second monitor)
    this.handlers.blur = () => {
      if (!this.active) return;
      const now = Date.now();
      if (now - this.lastBlurAt > 1200) {
        this.lastBlurAt = now;
        this.onViolation('window_blur', 'Window lost focus (possible app swap or second screen)');
      }
    };
    window.addEventListener('blur', this.handlers.blur);

    // 3. Fullscreen exit detection
    this.handlers.fullscreen = () => {
      if (!this.active) return;
      if (!document.fullscreenElement) {
        this.onViolation('fullscreen_exit', 'Exited fullscreen exam mode');
        if (this.onFullscreenExit) this.onFullscreenExit();
      }
    };
    document.addEventListener('fullscreenchange', this.handlers.fullscreen);

    // 4. Split-screen / window shrink detection
    this.handlers.resize = () => {
      if (!this.active) return;
      const now = Date.now();
      if (now - this.lastResizeAt < 2000) return;
      const widthRatio = window.innerWidth / window.screen.availWidth;
      const heightRatio = window.innerHeight / window.screen.availHeight;
      if (widthRatio < 0.85 || heightRatio < 0.8) {
        this.lastResizeAt = now;
        this.onViolation('window_resize', 'Window resized / split-screen detected');
      }
    };
    window.addEventListener('resize', this.handlers.resize);

    // 5. Block context menu, copy, cut, paste, drag
    this.handlers.prevent = (e) => {
      if (!this.active) return;
      e.preventDefault();
    };
    for (const evt of ['contextmenu', 'copy', 'cut', 'paste', 'dragstart']) {
      document.addEventListener(evt, this.handlers.prevent);
    }

    // 6. Block DevTools, PrintScreen, Copy/Paste, Save, Print, View Source shortcuts
    this.handlers.keydown = (e) => {
      if (!this.active) return;
      const key = e.key.toLowerCase();
      const ctrlOrMeta = e.ctrlKey || e.metaKey;

      const blocked =
        e.key === 'F12' ||
        e.key === 'PrintScreen' ||
        (ctrlOrMeta && e.shiftKey && ['i', 'j', 'c', 'k'].includes(key)) ||
        (ctrlOrMeta && ['u', 's', 'p', 'c', 'v', 'x', 'a'].includes(key));

      if (blocked) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'PrintScreen') {
          navigator.clipboard?.writeText('').catch(() => {});
          this.onViolation('screenshot_attempt', 'PrintScreen key pressed');
        } else {
          this.onViolation('blocked_shortcut', `Blocked shortcut attempted (${e.key})`, 'info');
        }
      }
    };
    window.addEventListener('keydown', this.handlers.keydown, true);

    // 7. Extension / AI sidebar DOM injection observer
    const allowedIds = new Set(['app', 'toast-container', 'fullscreen-lock-modal']);
    this.observer = new MutationObserver((mutations) => {
      if (!this.active) return;
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const el = /** @type {HTMLElement} */ (node);
          if (allowedIds.has(el.id)) continue;
          const tag = el.tagName?.toLowerCase() || '';
          const html = el.outerHTML || '';
          if (
            html.includes('chrome-extension://') ||
            html.includes('moz-extension://') ||
            tag.includes('grammarly') ||
            el.shadowRoot
          ) {
            el.remove();
            this.onViolation(
              'extension_detected',
              `Blocked injected browser extension element (<${tag}>)`
            );
          }
        }
      }
    });
    this.observer.observe(document.documentElement, { childList: true, subtree: false });
  }

  stop() {
    this.active = false;
    document.removeEventListener('visibilitychange', this.handlers.visibility);
    window.removeEventListener('blur', this.handlers.blur);
    document.removeEventListener('fullscreenchange', this.handlers.fullscreen);
    window.removeEventListener('resize', this.handlers.resize);
    for (const evt of ['contextmenu', 'copy', 'cut', 'paste', 'dragstart']) {
      document.removeEventListener(evt, this.handlers.prevent);
    }
    window.removeEventListener('keydown', this.handlers.keydown, true);
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
  }
}
