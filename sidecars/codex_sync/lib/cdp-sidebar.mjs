import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const INJECT_VERSION = '2.1.1';
const SIDECAR_ID = 'agy-codex-sync/codex_sync';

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
 * sidebar and toggles this plugin inside Antigravity's official right-hand side panel.
 */
export function buildSidebarInjectionScript({ sidecarId = SIDECAR_ID } = {}) {
  const safeSidecarId = JSON.stringify(String(sidecarId));
  const safeVer = JSON.stringify(INJECT_VERSION);

  return `(() => {
    const SIDECAR_ID = ${safeSidecarId};
    const VERSION = ${safeVer};
    const GLOBAL_KEY = '__agyCodexSyncSidebar';
    const BTN_ATTR = 'data-agy-codex-sync-root';
    const TAB_TITLES = ['agy&codex同步', '反重力 ⇄ Codex 同步', 'Codex 同步'];

    const prev = globalThis[GLOBAL_KEY];
    if (prev && prev.version === VERSION && prev.sidecarId === SIDECAR_ID) {
      prev.sync?.();
      return;
    }
    try { prev?.dispose?.(); } catch {}

    let observer = null;
    let syncTimer = 0;
    let busy = false;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const waitFor = async (selector, timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const el = document.querySelector(selector);
        if (el) return el;
        await sleep(30);
      }
      return null;
    };

    const isOfficialSidePanelOpen = () =>
      document.querySelector('[data-testid="toggle-aux-sidebar"]')?.getAttribute('aria-expanded') === 'true';

    const isCodexSyncVisible = () =>
      isOfficialSidePanelOpen() &&
      document.querySelector(\`[data-testid="sidecar-iframe-slot"][data-sidecar-id="\${SIDECAR_ID}"]\`)?.getAttribute('data-visible') === 'true';

    const updateButtonState = () => {
      const btn = document.querySelector(\`[\${BTN_ATTR}="sidebar-btn"]\`);
      if (!btn) return;
      const active = isCodexSyncVisible();
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      if (active) {
        btn.classList.add('bg-sidebar-muted', 'text-foreground');
        btn.classList.remove('bg-transparent', 'text-secondary-foreground');
      } else {
        btn.classList.remove('bg-sidebar-muted', 'text-foreground');
        btn.classList.add('bg-transparent', 'text-secondary-foreground');
      }
    };

    const findExistingTabButton = () => {
      for (const tab of document.querySelectorAll('.agy-aux-tab')) {
        const text = tab.textContent?.trim() || '';
        if (TAB_TITLES.some((title) => text.includes(title))) {
          return tab.querySelector('button');
        }
      }
      return null;
    };

    const toggleOfficialSidePanel = async () => {
      if (busy) return;
      busy = true;
      try {
        const toggleBtn = document.querySelector('[data-testid="toggle-aux-sidebar"]');
        if (!toggleBtn) return;

        // If already open and showing Codex Sync, collapse the official side panel
        if (isCodexSyncVisible()) {
          toggleBtn.click();
          await sleep(80);
          return;
        }

        // 1. Open the official right-hand side panel if collapsed
        if (!isOfficialSidePanelOpen()) {
          toggleBtn.click();
          await sleep(120);
        }

        // 2. If the tab is already open in the official tab bar, switch to it
        const existingTabBtn = findExistingTabButton();
        if (existingTabBtn) {
          existingTabBtn.click();
          await sleep(60);
          return;
        }

        // 3. Otherwise open it via the official New Tab -> Plugins -> Codex Sync menu
        let extTrigger = document.querySelector('[data-testid="new-tab-card-extensions"]');
        if (!extTrigger) {
          const newTabBtn = await waitFor('[data-testid="side-panel-new-tab-button"]', 1000);
          if (newTabBtn) {
            newTabBtn.click();
            extTrigger = await waitFor('[data-testid="new-tab-card-extensions"]', 1000);
          }
        }
        if (!extTrigger) return;

        extTrigger.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
        extTrigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        extTrigger.click();

        const submenuItem = await waitFor(
          \`[data-testid="plugins-submenu-item"][data-sidecar-id="\${SIDECAR_ID}"]\`,
          1500
        );
        if (submenuItem) {
          submenuItem.click();
          await sleep(80);
        }
      } finally {
        busy = false;
        updateButtonState();
      }
    };

    const mountSidebarButton = () => {
      const customizations = document.querySelector('a[href="/customizations"]');
      const navContainer = document.querySelector('[data-testid="sidebar-navigation-items"]') || customizations?.parentElement;
      if (!navContainer) return;

      const gitGraphMount = navContainer.querySelector('[data-agy-git-graph-root="sidebar-btn"]');
      const newChatBtn = navContainer.querySelector('[data-testid="new-conversation-button"]');
      const powertoolsMount = navContainer.querySelector('[data-agy-powertools-root="management"]');
      const anchor = gitGraphMount || newChatBtn || powertoolsMount || customizations;

      let btn = navContainer.querySelector(\`[\${BTN_ATTR}="sidebar-btn"]\`);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute(BTN_ATTR, 'sidebar-btn');
        btn.className = 'agy-button agy-button-custom inline-flex items-center font-medium transition-colors select-none outline-none cursor-pointer disabled:opacity-50 flex-grow w-full justify-start select-none font-normal min-w-0 gap-1.5 px-2 rounded-lg py-1.5 bg-transparent text-secondary-foreground hover:bg-sidebar-muted hover:text-foreground';
        btn.title = '打开/收起官方右侧栏「agy&codex同步」';
        btn.innerHTML = '<span class="shrink-0 flex items-center"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 16V4m0 0L3 8m4-4l4 4"/><path d="M17 8v12m0 0l4-4m-4 4l-4-4"/></svg></span><span class="truncate">agy&amp;codex同步</span>';
        btn.addEventListener('click', () => { void toggleOfficialSidePanel(); });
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
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'data-visible'],
    });
    mountSidebarButton();

    globalThis[GLOBAL_KEY] = {
      version: VERSION,
      sidecarId: SIDECAR_ID,
      sync: mountSidebarButton,
      toggle: toggleOfficialSidePanel,
      dispose: () => {
        clearTimeout(syncTimer);
        observer?.disconnect();
        document.querySelectorAll(\`[\${BTN_ATTR}]\`).forEach((el) => el.remove());
        // Clean up legacy v1 drawer/styles if upgrading from v1
        document.getElementById('agy-codex-sync-styles')?.remove();
        delete globalThis[GLOBAL_KEY];
      },
    };
  })();`;
}

/**
 * Connect to Antigravity's CDP port and keep the sidebar quick-launch button injected.
 */
export function startCdpSidebarInjector({ sidecarId = SIDECAR_ID, pollIntervalMs = 3500 } = {}) {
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

      const script = buildSidebarInjectionScript({ sidecarId });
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
