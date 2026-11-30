import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const INJECT_VERSION = '1.0.0';

/**
 * Resolve the path to Antigravity's DevToolsActivePort file.
 */
export function resolveDevToolsPortFile({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  if (env.AGY_BROWSER_ACTIVE_PORT_FILE) return env.AGY_BROWSER_ACTIVE_PORT_FILE;
  if (env.ANTIGRAVITY_USER_DATA_DIR) return join(env.ANTIGRAVITY_USER_DATA_DIR, 'DevToolsActivePort');
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(xdg, 'Antigravity', 'DevToolsActivePort');
}

/**
 * Read the CDP HTTP port from DevToolsActivePort if available.
 */
export function readCdpPort(portFile = resolveDevToolsPortFile()) {
  try {
    if (!portFile || !existsSync(portFile)) return 0;
    const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/)[0]?.trim();
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
  } catch {
    return 0;
  }
}

/**
 * Build the self-contained renderer script injected into Antigravity windows.
 * It adds a quick-launch button below "Customizations" (or Powertools) in the left
 * sidebar and toggles a docked, resizable right-side drawer hosting the Sidecar UI.
 */
export function buildSidebarInjectionScript({ uiUrl }) {
  const safeUrl = JSON.stringify(String(uiUrl || ''));
  const safeVer = JSON.stringify(INJECT_VERSION);

  return `(() => {
    const UI_URL = ${safeUrl};
    const VERSION = ${safeVer};
    const GLOBAL_KEY = '__agyCodexSyncSidebar';
    const BTN_ATTR = 'data-agy-codex-sync-root';
    const WIDTH_KEY = 'agy_codex_sync_drawer_width';

    if (!UI_URL) return;
    const prev = globalThis[GLOBAL_KEY];
    if (prev && prev.version === VERSION && prev.uiUrl === UI_URL) {
      prev.sync?.();
      return;
    }
    try { prev?.dispose?.(); } catch {}

    let isOpen = false;
    let observer = null;
    let syncTimer = 0;

    const getDrawerWidth = () => {
      try {
        const saved = Number(localStorage.getItem(WIDTH_KEY));
        if (saved >= 380 && saved <= 1200) return saved;
      } catch {}
      return Math.min(700, Math.max(440, Math.round(window.innerWidth * 0.48)));
    };

    const ensureStyles = () => {
      if (document.getElementById('agy-codex-sync-styles')) return;
      const style = document.createElement('style');
      style.id = 'agy-codex-sync-styles';
      style.textContent = \`
        [\${BTN_ATTR}="drawer"] {
          position: fixed;
          top: 38px;
          right: 0;
          bottom: 0;
          z-index: 45;
          display: flex;
          flex-direction: column;
          background: hsl(var(--background, 240 10% 8%));
          border-left: 1px solid hsl(var(--border, 240 6% 20%));
          box-shadow: -8px 0 28px rgba(0, 0, 0, 0.35);
          color: hsl(var(--foreground, 0 0% 95%));
        }
        [\${BTN_ATTR}="resizer"] {
          position: absolute;
          top: 0;
          left: -3px;
          bottom: 0;
          width: 6px;
          cursor: ew-resize;
          z-index: 2;
        }
        [\${BTN_ATTR}="resizer"]:hover,
        [\${BTN_ATTR}="resizer"][data-dragging="1"] {
          background: rgba(59, 130, 246, 0.45);
        }
        [\${BTN_ATTR}="header"] {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          height: 36px;
          padding: 0 10px 0 12px;
          border-bottom: 1px solid hsl(var(--border, 240 6% 20%));
          background: hsl(var(--sidebar-background, 240 8% 10%));
          font-size: 12px;
          font-weight: 500;
          user-select: none;
          flex-shrink: 0;
        }
        [\${BTN_ATTR}="close-btn"] {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 24px;
          height: 24px;
          border-radius: 6px;
          border: none;
          background: transparent;
          color: hsl(var(--muted-foreground, 240 5% 65%));
          cursor: pointer;
        }
        [\${BTN_ATTR}="close-btn"]:hover {
          background: hsl(var(--muted, 240 5% 18%));
          color: hsl(var(--foreground, 0 0% 98%));
        }
        [\${BTN_ATTR}="iframe"] {
          flex: 1;
          width: 100%;
          height: 100%;
          border: none;
          background: transparent;
        }
      \`;
      document.head.appendChild(style);
    };

    const updateButtonState = () => {
      const btn = document.querySelector(\`[\${BTN_ATTR}="sidebar-btn"]\`);
      if (!btn) return;
      btn.setAttribute('aria-pressed', isOpen ? 'true' : 'false');
      if (isOpen) {
        btn.classList.add('bg-sidebar-muted', 'text-foreground');
        btn.classList.remove('bg-transparent', 'text-secondary-foreground');
      } else {
        btn.classList.remove('bg-sidebar-muted', 'text-foreground');
        btn.classList.add('bg-transparent', 'text-secondary-foreground');
      }
    };

    const closeDrawer = () => {
      isOpen = false;
      const drawer = document.querySelector(\`[\${BTN_ATTR}="drawer"]\`);
      if (drawer) drawer.style.display = 'none';
      updateButtonState();
    };

    const openDrawer = () => {
      ensureStyles();
      isOpen = true;
      let drawer = document.querySelector(\`[\${BTN_ATTR}="drawer"]\`);
      if (!drawer) {
        drawer = document.createElement('aside');
        drawer.setAttribute(BTN_ATTR, 'drawer');
        drawer.style.width = getDrawerWidth() + 'px';

        const resizer = document.createElement('div');
        resizer.setAttribute(BTN_ATTR, 'resizer');
        resizer.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          resizer.setAttribute('data-dragging', '1');
          const iframe = drawer.querySelector('iframe');
          if (iframe) iframe.style.pointerEvents = 'none';
          const onMove = (e) => {
            const w = Math.min(Math.max(380, window.innerWidth - e.clientX), Math.min(1200, window.innerWidth - 260));
            drawer.style.width = w + 'px';
            try { localStorage.setItem(WIDTH_KEY, String(Math.round(w))); } catch {}
          };
          const onUp = () => {
            resizer.removeAttribute('data-dragging');
            if (iframe) iframe.style.pointerEvents = '';
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        });

        const header = document.createElement('div');
        header.setAttribute(BTN_ATTR, 'header');

        const title = document.createElement('div');
        title.style.display = 'flex';
        title.style.alignItems = 'center';
        title.style.gap = '6px';
        title.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 16V4m0 0L3 8m4-4l4 4"/><path d="M17 8v12m0 0l4-4m-4 4l-4-4"/></svg><span>反重力 ⇄ Codex 同步</span>';

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.setAttribute(BTN_ATTR, 'close-btn');
        closeBtn.title = '关闭面板 (Esc)';
        closeBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
        closeBtn.addEventListener('click', closeDrawer);

        header.appendChild(title);
        header.appendChild(closeBtn);

        const iframe = document.createElement('iframe');
        iframe.setAttribute(BTN_ATTR, 'iframe');
        iframe.src = UI_URL;

        drawer.appendChild(resizer);
        drawer.appendChild(header);
        drawer.appendChild(iframe);
        document.body.appendChild(drawer);
      } else {
        drawer.style.display = 'flex';
        const iframe = drawer.querySelector('iframe');
        if (iframe && iframe.src !== UI_URL) iframe.src = UI_URL;
      }
      updateButtonState();
    };

    const toggleDrawer = () => {
      if (isOpen) closeDrawer();
      else openDrawer();
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape' && isOpen) closeDrawer();
    };
    window.addEventListener('keydown', onKeyDown);

    const mountSidebarButton = () => {
      const customizations = document.querySelector('a[href="/customizations"]');
      const navContainer = customizations?.parentElement || document.querySelector('[data-testid="sidebar-navigation-items"]');
      if (!navContainer) return;

      const powertoolsMount = navContainer.querySelector('[data-agy-powertools-root="management"]');
      const anchor = powertoolsMount || customizations;

      let btn = navContainer.querySelector(\`[\${BTN_ATTR}="sidebar-btn"]\`);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute(BTN_ATTR, 'sidebar-btn');
        btn.className = 'agy-button agy-button-custom inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer disabled:opacity-50 flex-grow w-full justify-start select-none font-normal min-w-0 gap-1.5 px-2 rounded-lg py-1.5 bg-transparent text-secondary-foreground hover:bg-sidebar-muted hover:text-foreground';
        btn.title = '打开反重力 ⇄ Codex 会话同步面板';
        btn.innerHTML = '<span class="shrink-0 flex items-center"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 16V4m0 0L3 8m4-4l4 4"/><path d="M17 8v12m0 0l4-4m-4 4l-4-4"/></svg></span><span class="truncate">Codex 同步</span>';
        btn.addEventListener('click', toggleDrawer);
      }

      const expectedNext = anchor ? anchor.nextSibling : null;
      if (btn.parentElement !== navContainer || (anchor && btn.previousSibling !== anchor)) {
        navContainer.insertBefore(btn, expectedNext);
      }
      updateButtonState();
    };

    const scheduleSync = () => {
      if (syncTimer) return;
      syncTimer = setTimeout(() => {
        syncTimer = 0;
        mountSidebarButton();
      }, 80);
    };

    observer = new MutationObserver(scheduleSync);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    mountSidebarButton();

    globalThis[GLOBAL_KEY] = {
      version: VERSION,
      uiUrl: UI_URL,
      sync: mountSidebarButton,
      open: openDrawer,
      close: closeDrawer,
      toggle: toggleDrawer,
      dispose: () => {
        clearTimeout(syncTimer);
        observer?.disconnect();
        window.removeEventListener('keydown', onKeyDown);
        document.querySelectorAll(\`[\${BTN_ATTR}]\`).forEach((el) => el.remove());
        document.getElementById('agy-codex-sync-styles')?.remove();
        delete globalThis[GLOBAL_KEY];
      },
    };
  })();`;
}

/**
 * Connect to Antigravity's CDP port and keep the sidebar quick-launch button injected.
 */
export function startCdpSidebarInjector({ getUiUrl, pollIntervalMs = 3500 } = {}) {
  const attachedTargets = new Set();
  let stopped = false;

  const evaluateOnTarget = (wsUrl, script) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP timeout'));
      }, 6000);

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: script } }));
        ws.send(JSON.stringify({ id: 2, method: 'Runtime.evaluate', params: { expression: script } }));
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.id === 2) {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve();
          }
        } catch {}
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP ws error'));
      });
    });

  const tick = async () => {
    if (stopped) return;
    const uiUrl = typeof getUiUrl === 'function' ? getUiUrl() : '';
    if (!uiUrl) return;
    const port = readCdpPort();
    if (!port) return;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return;
      const targets = await res.json();
      const pages = targets.filter(
        (t) =>
          t?.type === 'page' &&
          t?.webSocketDebuggerUrl &&
          typeof t.url === 'string' &&
          (t.url.startsWith('https://127.0.0.1:') || t.url.startsWith('http://127.0.0.1:'))
      );

      const activeIds = new Set(pages.map((p) => p.id));
      for (const oldId of attachedTargets) {
        if (!activeIds.has(oldId)) attachedTargets.delete(oldId);
      }

      const script = buildSidebarInjectionScript({ uiUrl });
      for (const page of pages) {
        if (attachedTargets.has(page.id)) continue;
        try {
          await evaluateOnTarget(page.webSocketDebuggerUrl, script);
          attachedTargets.add(page.id);
        } catch {
          // Retry on next poll
        }
      }
    } catch {
      // CDP port not ready yet
    }
  };

  const interval = setInterval(tick, pollIntervalMs);
  interval.unref?.();
  void tick();

  return () => {
    stopped = true;
    clearInterval(interval);
  };
}
