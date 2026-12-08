import { BrowserWindow, screen } from 'electron';
import * as path from 'path';
import { DEFAULT_ACCENT, accentGlow, hexToRgb } from '@shared/theme';
import { canUseAcrylic, canUseMica, isMacOS } from '../utils/platform';
import type { ConfigService } from '../services/ConfigService';

export type WindowType = 'search' | 'mini';

export interface WindowConfig {
  type: WindowType;
  width: number;
  height: number;
  transparent: boolean;
  frame: boolean;
  alwaysOnTop: boolean;
  skipTaskbar: boolean;
  resizable: boolean;
  vibrancy?: string;
}

interface SavedPosition {
  x: number;
  y: number;
}

export class WindowManager {
  private windows: Map<string, BrowserWindow> = new Map();
  private pluginOwners: Map<number, string> = new Map();
  private preloadPath: string;
  private rendererBaseUrl: string;
  private isDev: boolean;
  private iconPath = '';
  private configService: ConfigService | null = null;
  private searchPosition: SavedPosition | null = null;
  private pendingSearchHide: ReturnType<typeof setTimeout> | null = null;
  private miniStack: number[] = []; // stack of mini window IDs, newest last
  private lastEscTime = 0; // guard against double-fire
  private suppressSearchBlurUntil = 0;
  private notificationHud: BrowserWindow | null = null;
  private notificationHudTimer: ReturnType<typeof setTimeout> | null = null;
  private miniBoundsTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  // Canonical intended content size per window. Windows re-applies the
  // transparent window's invisible frame extents on every move and re-create,
  // so re-reading the actual size would feed a rounded-up value back as the
  // next target and the window would creep larger session after session.
  private windowDragSizes: Map<number, { width: number; height: number }> = new Map();
  // Actual content size minus intended size, captured once at creation. Saved
  // bounds stay in "intended" units so the frame extents never accumulate.
  private windowFrameOffsets: Map<number, { width: number; height: number }> = new Map();
  private pomodoroWidget: BrowserWindow | null = null;
  private strongReminderWindows: BrowserWindow[] = [];
  private hudActionHandler: ((actionId: string) => void) | null = null;
  private trayStatusHandler: ((text: string) => void) | null = null;

  constructor() {
    this.preloadPath = '';
    this.rendererBaseUrl = '';
    this.isDev = !!(process.env.ELECTRON_RENDERER_URL);
  }

  // Cancel any pending hide when another VibeKit window takes focus
  private cancelPendingHide(): void {
    if (this.pendingSearchHide) {
      clearTimeout(this.pendingSearchHide);
      this.pendingSearchHide = null;
    }
  }

  setConfigService(cs: ConfigService): void {
    this.configService = cs;
    // Restore saved position from config
    try {
      const saved = cs.getValue<SavedPosition | null>('searchWindowPosition');
      if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
        this.searchPosition = saved;
      }
    } catch {
      this.searchPosition = null;
    }
    // Layout v3 centers new plugin windows. Clear bounds saved by the old
    // top-right cascade so they don't keep reopening off-center. (v2 was the
    // first centered attempt; v3 re-clears anything an older running build
    // wrote back after that migration.)
    try {
      const layoutVersion = cs.getValue<number>('pluginWindowBoundsVersion') ?? 1;
      if (layoutVersion < 3) {
        cs.setValue('pluginWindowBounds', {});
        cs.setValue('pluginWindowBoundsVersion', 3);
      }
    } catch {
      // ignore migration failures
    }
  }

  setPreloadPath(preloadPath: string): void {
    this.preloadPath = preloadPath;
  }

  setIconPath(iconPath: string): void {
    this.iconPath = iconPath;
  }

  setRendererBaseUrl(url: string): void {
    this.rendererBaseUrl = url;
  }

  private getUrl(hash: string): string {
    if (this.rendererBaseUrl) {
      return `${this.rendererBaseUrl}#${hash}`;
    }
    return `app://renderer/index.html#${hash}`;
  }

  // Pass the persisted mode to the preload so the first paint uses the right theme.
  private themeModeArgument(): string {
    const mode = this.configService?.getValue('appearance.themeMode') === 'light' ? 'light' : 'dark';
    return `--theme-mode=${mode}`;
  }

  // --- Mini window bounds persistence ---

  private miniBoundsMap(): Record<string, { x: number; y: number; width: number; height: number }> {
    try {
      const value = this.configService?.getValue('pluginWindowBounds');
      return value && typeof value === 'object'
        ? (value as Record<string, { x: number; y: number; width: number; height: number }>)
        : {};
    } catch {
      return {};
    }
  }

  private centeredMiniPosition(width: number, height: number): { x: number; y: number } {
    const searchWin = this.windows.get('search');
    const display = searchWin && !searchWin.isDestroyed()
      ? screen.getDisplayMatching(searchWin.getBounds())
      : screen.getPrimaryDisplay();
    const area = display.workArea;
    const openCount = Array.from(this.windows.entries())
      .filter(([key, win]) => key.startsWith('mini-') && win && !win.isDestroyed() && win.isVisible())
      .length;
    // First window is dead center; additional windows open in a small
    // diagonal ring around the center instead of the old corner cascade.
    const offsets = [0, 28, -28, 56, -56, 84, -84, 112, -112];
    const offset = offsets[openCount % offsets.length];
    const centerX = area.x + Math.round((area.width - width) / 2);
    const centerY = area.y + Math.round((area.height - height) / 2);
    const x = Math.min(Math.max(centerX + offset, area.x), area.x + area.width - width);
    const y = Math.min(Math.max(centerY + offset, area.y), area.y + area.height - height);
    return { x, y };
  }

  private resolveMiniBounds(
    pluginId: string,
    defaultWidth?: number,
    defaultHeight?: number,
  ): { x: number; y: number; width: number; height: number } {
    const saved = this.miniBoundsMap()[pluginId];
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      const display = screen.getDisplayMatching({
        x: saved.x,
        y: saved.y,
        width: Math.max(1, saved.width || 0),
        height: Math.max(1, saved.height || 0),
      });
      const area = display.workArea;
      const width = Math.min(Math.max(saved.width || 480, 300), area.width);
      const height = Math.min(Math.max(saved.height || 580, 200), area.height);
      const x = Math.min(Math.max(saved.x, area.x), area.x + area.width - width);
      const y = Math.min(Math.max(saved.y, area.y), area.y + area.height - height);
      return { x, y, width, height };
    }
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(Math.max(defaultWidth || 480, 300), area.width);
    const height = Math.min(Math.max(defaultHeight || 580, 200), area.height);
    const position = this.centeredMiniPosition(width, height);
    return { x: position.x, y: position.y, width, height };
  }

  private persistMiniBounds(pluginId: string, win: BrowserWindow): void {
    if (!this.configService || win.isDestroyed()) return;
    try {
      const bounds = win.getBounds();
      // Persist the intended content size, minus the frame extents captured at
      // creation, so re-creating the window cannot inflate it a little more.
      const [contentWidth, contentHeight] = win.getContentSize();
      const offset = this.windowFrameOffsets.get(win.id);
      const size = this.windowDragSizes.get(win.id) ?? {
        width: contentWidth - (offset?.width ?? 0),
        height: contentHeight - (offset?.height ?? 0),
      };
      const map = { ...this.miniBoundsMap() };
      map[pluginId] = {
        x: bounds.x,
        y: bounds.y,
        width: size.width,
        height: size.height,
      };
      this.configService.setValue('pluginWindowBounds', map);
    } catch {
      // ignore persistence failures
    }
  }

  /** Freeze the intended size so frame rounding cannot grow it. */
  setWindowDragSize(win: BrowserWindow, size: { width: number; height: number }): void {
    if (win.isDestroyed()) return;
    this.windowDragSizes.set(win.id, { width: size.width, height: size.height });
  }

  /** Safety net for windows that were not created through createMiniToolWindow. */
  ensureWindowDragSize(win: BrowserWindow): void {
    if (win.isDestroyed() || this.windowDragSizes.has(win.id)) return;
    const [width, height] = win.getContentSize();
    this.windowDragSizes.set(win.id, { width, height });
    this.windowFrameOffsets.set(win.id, { width: 0, height: 0 });
  }

  /**
   * Update the intended size after a genuine user resize. Frame extents are
   * subtracted so the persisted value stays in creation-time units.
   */
  refreshWindowContentSize(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const canonical = this.windowDragSizes.get(win.id);
    if (!canonical) return;
    const offset = this.windowFrameOffsets.get(win.id) ?? { width: 0, height: 0 };
    const [width, height] = win.getContentSize();
    const next = { width: width - offset.width, height: height - offset.height };
    // Ignore the 1-2px rounding wobble that comes from moving the window.
    if (Math.abs(next.width - canonical.width) > 2 || Math.abs(next.height - canonical.height) > 2) {
      this.windowDragSizes.set(win.id, next);
    }
  }

  clearWindowDragSize(winId: number): void {
    this.windowDragSizes.delete(winId);
    this.windowFrameOffsets.delete(winId);
  }

  private schedulePersistMiniBounds(pluginId: string, win: BrowserWindow): void {
    const pending = this.miniBoundsTimers.get(pluginId);
    if (pending) clearTimeout(pending);
    this.miniBoundsTimers.set(pluginId, setTimeout(() => {
      this.miniBoundsTimers.delete(pluginId);
      this.persistMiniBounds(pluginId, win);
    }, 400));
  }

  private ensureWindowVisible(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    try {
      const bounds = win.getBounds();
      const display = screen.getDisplayMatching(bounds);
      const area = display.workArea;
      const width = Math.min(bounds.width, area.width);
      const height = Math.min(bounds.height, area.height);
      const x = Math.min(Math.max(bounds.x, area.x), area.x + area.width - width);
      const y = Math.min(Math.max(bounds.y, area.y), area.y + area.height - height);
      if (x !== bounds.x || y !== bounds.y || width !== bounds.width || height !== bounds.height) {
        win.setBounds({ x, y, width, height });
      }
    } catch {
      // best effort
    }
  }

  // Called after a drag ends so the new position is persisted immediately.
  persistWindowBounds(win: BrowserWindow): void {
    const pluginId = this.pluginOwners.get(win.id);
    if (pluginId) this.persistMiniBounds(pluginId, win);
  }

  private showSearchWindow(win: BrowserWindow, notifyFocused = true): void {
    this.cancelPendingHide();
    this.suppressSearchBlurUntil = Date.now() + 500;
    try { win.setAlwaysOnTop(true, 'pop-up-menu'); } catch {}
    if (!win.isVisible()) {
      win.showInactive();
    }
    setTimeout(() => {
      if (!win.isDestroyed() && win.isVisible()) {
        this.cancelPendingHide();
        win.focus();
        if (notifyFocused) {
          win.webContents.send('vibekit:search-focused');
        }
      }
    }, 16);
  }

  // --- Search Window (global floating bar) ---
  createSearchWindow(): BrowserWindow {
    const existing = this.windows.get('search');
    if (existing && !existing.isDestroyed()) {
      return existing;
    }

    const { width: screenWidth, height: screenHeight } = screen.getPrimaryDisplay().workAreaSize;
    const winWidth = 680;
    const winHeight = 480;

    // Use saved position if available, otherwise center
    let x: number;
    let y: number;

    if (this.searchPosition) {
      // Clamp to screen bounds
      x = Math.max(0, Math.min(this.searchPosition.x, screenWidth - winWidth));
      y = Math.max(0, Math.min(this.searchPosition.y, screenHeight - winHeight));
    } else {
      x = Math.round((screenWidth - winWidth) / 2);
      y = Math.round((screenHeight - winHeight) / 2.5);
    }

    const win = new BrowserWindow({
      width: winWidth,
      height: winHeight,
      x,
      y,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      show: false,
      title: 'VibeKit Search',
      icon: this.iconPath,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        webSecurity: true,
        additionalArguments: ['--window-type=search', this.themeModeArgument()],
      },
      ...this.getBlurOptions('search'),
    });

    // Save position when user moves the window
    win.on('moved', () => {
      const [wx, wy] = win.getPosition();
      this.searchPosition = { x: wx, y: wy };
      // Persist to config
      if (this.configService) {
        try {
          this.configService.setValue('searchWindowPosition', this.searchPosition);
        } catch {
          // ignore config write errors
        }
      }
    });

    // ESC: close newest mini window first, then hide search (stack-based)
    // Guard prevents double-fire when focus shifts between windows
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.key === 'Escape') {
        const now = Date.now();
        if (now - this.lastEscTime < 150) return; // debounce
        this.lastEscTime = now;
        if (this.miniStack.length > 0) {
          const topId = this.miniStack[this.miniStack.length - 1];
          const miniWin = BrowserWindow.fromId(topId);
          if (miniWin && !miniWin.isDestroyed()) {
            miniWin.close();
          } else {
            this.miniStack.pop();
          }
        } else {
          win.hide();
        }
      }
    });

    // Cancel pending hide when search regains focus
    win.on('focus', () => {
      this.cancelPendingHide();
      // Raise all mini tool windows above search
      for (const [key, w] of this.windows) {
        if (key.startsWith('mini-') && w && !w.isDestroyed() && w.isVisible()) {
          w.moveTop();
        }
      }
    });

    // Only hide on blur when NO other VibeKit windows exist
    win.on('blur', () => {
      this.cancelPendingHide();
      if (Date.now() < this.suppressSearchBlurUntil) return;
      const otherWindows = BrowserWindow.getAllWindows().filter(
        w => w.id !== win.id && !w.isDestroyed() && w.isVisible()
      );
      if (otherWindows.length === 0) {
        this.pendingSearchHide = setTimeout(() => {
          this.pendingSearchHide = null;
          win.hide();
        }, 200);
      }
    });

    // Prevent close, just hide
    win.on('close', (e) => {
      e.preventDefault();
      win.hide();
    });

    this.windows.set('search', win);

    win.loadURL(this.getUrl('search')).catch((err) => {
      console.error('Failed to load search window:', err);
    });

    return win;
  }

  // --- Mini Tool Window (floating plugin tool) ---
  createMiniToolWindow(
    pluginId: string,
    width?: number,
    height?: number,
    options?: { transparentBackground?: boolean },
  ): number {
    // Don't hide the search window when opening a mini tool
    this.cancelPendingHide();

    // Recorder: special non-iframe window
    if (pluginId === 'local.screen-recorder') {
      return this.createRecorderWindow(pluginId);
    }

    // Single-instance: if a mini window for this pluginId already exists, just focus it
    for (const [key, existingWin] of this.windows) {
      if (key.startsWith(`mini-${pluginId}-`) && existingWin && !existingWin.isDestroyed()) {
        if (existingWin.isMinimized()) existingWin.restore();
        this.ensureWindowVisible(existingWin);
        existingWin.show();
        existingWin.focus();
        existingWin.moveTop();
        existingWin.setAlwaysOnTop(true, 'pop-up-menu');
        return existingWin.id;
      }
    }

    const winKey = `mini-${pluginId}-${Date.now()}`;
    const bounds = this.resolveMiniBounds(pluginId, width, height);

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      // Width/height in pluginWindowBounds are content sizes. Without this,
      // frameless transparent windows inflate by their invisible frame extents
      // every time the window is re-created from persisted bounds.
      useContentSize: true,
      minWidth: 300,
      minHeight: 200,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: false,
      resizable: true,
      maximizable: false,
      show: false,
      title: `VibeKit - ${pluginId}`,
      icon: this.iconPath,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        webSecurity: true,
        additionalArguments: [`--plugin-id=${pluginId}`, this.themeModeArgument()],
      },
      ...this.getBlurOptions('mini', options?.transparentBackground === true),
    });

    // Capture the invisible frame delta once, at creation, while no user
    // resize has happened yet. Persisted bounds below stay in intended units.
    const [createdWidth, createdHeight] = win.getContentSize();
    this.windowFrameOffsets.set(win.id, {
      width: createdWidth - bounds.width,
      height: createdHeight - bounds.height,
    });
    this.windowDragSizes.set(win.id, { width: bounds.width, height: bounds.height });

    // Remember where the user puts each plugin window.
    win.on('moved', () => this.schedulePersistMiniBounds(pluginId, win));
    win.on('resize', () => {
      this.refreshWindowContentSize(win);
      this.schedulePersistMiniBounds(pluginId, win);
    });
    win.on('close', () => this.persistMiniBounds(pluginId, win));

    // Cancel search hide when this mini window gets focus
    win.on('focus', () => {
      this.cancelPendingHide();
    });
    // ESC: close this mini window
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.key === 'Escape') {
        this.lastEscTime = Date.now();
        win.close();
      }
    });

    let miniShownOnce = false;
    const showMiniWindow = () => {
      if (miniShownOnce || win.isDestroyed()) return;
      miniShownOnce = true;
      win.show();
      win.focus();
      win.setAlwaysOnTop(true, 'pop-up-menu');
      // Double-raise to overcome race with search bar z-order
      win.moveTop();
      setTimeout(() => win.moveTop(), 50);
    };

    // Show promptly; plugin iframe loading should not make the window feel dead.
    win.once('ready-to-show', showMiniWindow);
    win.webContents.on('did-finish-load', showMiniWindow);
    setTimeout(showMiniWindow, 350);

    const numericId = win.id;
    this.windows.set(winKey, win);
    this.pluginOwners.set(numericId, pluginId);
    // Push to stack so ESC can close newest first
    this.miniStack.push(numericId);

    win.loadURL(
      this.getUrl(`mini?pluginId=${encodeURIComponent(pluginId)}`)
    ).catch((err) => {
      console.error('Failed to load mini tool window:', err);
    });

    win.on('closed', () => {
      this.miniStack = this.miniStack.filter(id => id !== numericId);
      this.windows.delete(winKey);
      this.pluginOwners.delete(numericId);
      this.windowDragSizes.delete(numericId);
      this.windowFrameOffsets.delete(numericId);
      const pending = this.miniBoundsTimers.get(pluginId);
      if (pending) {
        clearTimeout(pending);
        this.miniBoundsTimers.delete(pluginId);
      }
    });

    return numericId;
  }

  /**
   * Pin/unpin a plugin window. Pinned windows float above other apps and stay
   * out of the taskbar, which is how a plugin can behave like a desktop widget.
   */
  setWindowPinned(win: BrowserWindow | null, pinned: boolean): { pinned: boolean } {
    if (!win || win.isDestroyed()) return { pinned: false };
    try {
      win.setAlwaysOnTop(pinned, 'floating');
      win.setSkipTaskbar(pinned);
      if (pinned) win.moveTop();
    } catch (err) {
      console.warn('Failed to set window pinned state:', err);
    }
    try {
      win.setVisibleOnAllWorkspaces(pinned, { visibleOnFullScreen: false });
    } catch { /* macOS-only; ignore elsewhere */ }
    return { pinned };
  }

  // --- Automation result window (floating output panel) ---
  createAutomationResultWindow(runId: string): number {
    const existing = this.windows.get('automation-result');
    if (existing && !existing.isDestroyed()) {
      existing.webContents.send('vibekit:automation-focus-run', runId);
      existing.show();
      existing.focus();
      existing.moveTop();
      existing.setAlwaysOnTop(true, 'pop-up-menu');
      return existing.id;
    }

    const display = screen.getPrimaryDisplay().workArea;
    const width = 720;
    const height = 600;
    const x = Math.round(display.x + (display.width - width) / 2);
    const y = Math.round(display.y + (display.height - height) / 2.2);

    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      minWidth: 480,
      minHeight: 340,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: false,
      resizable: true,
      maximizable: false,
      show: false,
      title: 'VibeKit - 自动化结果',
      icon: this.iconPath,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        webSecurity: true,
        additionalArguments: ['--window-type=automation-result', this.themeModeArgument()],
      },
      ...this.getBlurOptions('mini'),
    });

    const winKey = 'automation-result';
    this.windows.set(winKey, win);

    win.webContents.on('before-input-event', (_event, input) => {
      if (input.key === 'Escape') {
        this.lastEscTime = Date.now();
        win.close();
      }
    });

    win.on('focus', () => this.cancelPendingHide());

    let shown = false;
    const showWindow = () => {
      if (shown || win.isDestroyed()) return;
      shown = true;
      win.show();
      win.focus();
      win.setAlwaysOnTop(true, 'pop-up-menu');
      win.moveTop();
    };
    win.once('ready-to-show', showWindow);
    win.webContents.on('did-finish-load', showWindow);
    setTimeout(showWindow, 400);

    win.on('closed', () => {
      this.windows.delete(winKey);
    });

    win.loadURL(this.getUrl(`automation-result?runId=${encodeURIComponent(runId)}`)).catch((err) => {
      console.error('Failed to load automation result window:', err);
    });

    return win.id;
  }

  // --- Window operations ---
  getWindow(typeOrId: string): BrowserWindow | undefined {
    return this.windows.get(typeOrId);
  }

  getPluginIdForWindow(windowId: number): string | undefined {
    return this.pluginOwners.get(windowId);
  }

  getPluginWindows(): Array<{ id: number; pluginId: string }> {
    return Array.from(this.pluginOwners.entries()).map(([id, pluginId]) => ({ id, pluginId }));
  }

  toggleSearch(): void {
    const win = this.windows.get('search');
    if (!win || win.isDestroyed()) {
      const newWin = this.createSearchWindow();
      newWin.once('ready-to-show', () => {
        this.showSearchWindow(newWin);
      });
      return;
    }

    if (win.isVisible()) {
      this.cancelPendingHide();
      win.hide();
    } else {
      this.showSearchWindow(win);
    }
  }

  showSearch(): void {
    const win = this.windows.get('search');
    if (!win || win.isDestroyed()) {
      const newWin = this.createSearchWindow();
      newWin.once('ready-to-show', () => {
        this.showSearchWindow(newWin, false);
      });
      return;
    }
    this.showSearchWindow(win, false);
  }

  hideSearch(): void {
    const win = this.windows.get('search');
    if (win && !win.isDestroyed()) {
      win.hide();
    }
  }

  // Recorder: special window that doesn't use iframe sandbox
  private createRecorderWindow(pluginId: string): number {
    for (const [key, existingWin] of this.windows) {
      if (key.startsWith(`mini-${pluginId}-`) && existingWin && !existingWin.isDestroyed()) {
        existingWin.show();
        existingWin.focus();
        return existingWin.id;
      }
    }

    const winKey = `mini-${pluginId}-${Date.now()}`;
    const bounds = this.resolveMiniBounds(pluginId, 820, 640);
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: 700,
      minHeight: 500,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
        backgroundThrottling: false,
        additionalArguments: ['--window-type=recorder', this.themeModeArgument()],
      },
      ...this.getBlurOptions('recorder'),
    });
    win.on('moved', () => this.schedulePersistMiniBounds(pluginId, win));
    win.on('resized', () => this.schedulePersistMiniBounds(pluginId, win));
    win.on('close', () => this.persistMiniBounds(pluginId, win));

    if (this.iconPath) {
      try { win.setIcon(this.iconPath); } catch {}
    }

    this.windows.set(winKey, win);
    this.pluginOwners.set(win.id, pluginId);

    // Load recorder UI from renderer
    if (this.rendererBaseUrl) {
      win.loadURL(`${this.rendererBaseUrl}/recorder.html`);
    } else {
      const { app: electronApp } = require('electron');
      const recorderPath = path.join(electronApp.getAppPath(), 'out', 'renderer', 'recorder.html');
      win.loadFile(recorderPath);
    }

    win.setMenuBarVisibility(false);

    let recorderShownOnce = false;
    win.once('ready-to-show', () => {
      recorderShownOnce = true;
      win.show();
    });
    // Fallback: show after 2s even if ready-to-show doesn't fire
    setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isVisible() && !recorderShownOnce) {
        recorderShownOnce = true;
        win.show();
      }
    }, 2000);

    win.on('closed', () => {
      this.windows.delete(winKey);
      this.pluginOwners.delete(win.id);
      const pending = this.miniBoundsTimers.get(pluginId);
      if (pending) {
        clearTimeout(pending);
        this.miniBoundsTimers.delete(pluginId);
      }
    });

    return win.id;
  }

  closeMiniTool(windowId: number): void {
    let targetKey: string | null = null;
    let targetWin: BrowserWindow | null = null;
    for (const [key, win] of this.windows) {
      if (win.id === windowId && key.startsWith('mini-')) {
        targetKey = key;
        targetWin = win;
        break;
      }
    }
    if (targetWin) {
      targetWin.close();
      if (targetKey) this.windows.delete(targetKey);
      this.pluginOwners.delete(windowId);
    }
  }

  // --- Broadcast to all renderer windows ---
  broadcastToAll(channel: string, ...args: unknown[]): void {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, ...args);
      }
    }
  }

  // --- Chrome hooks (taskbar / tray / HUD actions) ---

  setHudActionHandler(handler: (actionId: string) => void): void {
    this.hudActionHandler = handler;
  }

  emitHudAction(actionId: string): void {
    try {
      this.hudActionHandler?.(actionId);
    } catch (err) {
      console.warn('HUD action handler failed:', err);
    }
    // Any action taken from the takeover overlay dismisses every screen.
    this.closeStrongReminder();
  }

  setTrayStatusHandler(handler: (text: string) => void): void {
    this.trayStatusHandler = handler;
  }

  updateTrayStatus(text: string): void {
    try {
      this.trayStatusHandler?.(text);
    } catch {
      // best effort
    }
  }

  /** Windows taskbar progress for a plugin's windows. Pass null to clear. */
  setPluginTaskbarProgress(pluginId: string, progress: number | null): void {
    for (const { id, pluginId: owner } of this.getPluginWindows()) {
      if (owner !== pluginId) continue;
      const win = BrowserWindow.fromId(id);
      if (!win || win.isDestroyed()) continue;
      try {
        if (progress == null || progress < 0) {
          win.setProgressBar(-1);
        } else {
          win.setProgressBar(Math.max(0, Math.min(1, progress)), { mode: 'normal' });
        }
      } catch {
        // best effort
      }
    }
  }

  // --- Pomodoro floating widget (always-on-top mini timer) ---

  togglePomodoroWidget(show: boolean): void {
    if (show) this.createPomodoroWidget();
    else this.closePomodoroWidget();
  }

  createPomodoroWidget(): void {
    if (this.pomodoroWidget && !this.pomodoroWidget.isDestroyed()) {
      this.pomodoroWidget.show();
      this.pomodoroWidget.moveTop();
      return;
    }

    let position: { x: number; y: number } | null = null;
    try {
      position = this.configService?.getValue('pomodoroWidgetPosition') ?? null;
    } catch {
      position = null;
    }
    const area = screen.getPrimaryDisplay().workArea;
    // The card sits inset so its shadow can fade out inside the transparent
    // window. If the shadow reaches past that margin it is hard-clipped at the
    // window bounds and reads as a dark rectangle on light desktops.
    const pad = 14;
    const width = 208 + pad * 2;
    const height = 110 + pad * 2;
    const x = position && Number.isFinite(position.x)
      ? Math.min(Math.max(position.x, area.x), area.x + area.width - width)
      : area.x + area.width - width - 10;
    const y = position && Number.isFinite(position.y)
      ? Math.min(Math.max(position.y, area.y), area.y + area.height - height)
      : area.y + area.height - height - 34;

    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.pomodoroWidget = win;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
    } catch { /* best effort */ }

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0;user-select:none}
      html,body{background:transparent;overflow:hidden;font-family:'Segoe UI Variable Text','Segoe UI','Microsoft YaHei',sans-serif}
      .widget{position:absolute;inset:14px;display:flex;align-items:center;gap:12px;padding:0 12px 0 14px;
        border-radius:18px;background:linear-gradient(160deg,rgba(24,25,46,.94),rgba(15,16,32,.94));
        border:1px solid var(--wc,rgba(129,140,248,.4));box-shadow:0 4px 10px rgba(0,0,0,.38),0 1px 2px rgba(0,0,0,.25);
        -webkit-app-region:drag;cursor:default;animation:wIn .2s ease-out}
      @keyframes wIn{from{opacity:0;transform:translateY(6px) scale(.97)}to{opacity:1;transform:none}}
      .ringbox{position:relative;width:62px;height:62px;flex-shrink:0}
      .ringbox svg{width:100%;height:100%;transform:rotate(-90deg)}
      .rt{fill:none;stroke:rgba(255,255,255,.08);stroke-width:6}
      .rp{fill:none;stroke:var(--wc,#818cf8);stroke-width:6;stroke-linecap:round;transition:stroke-dashoffset .5s linear}
      .rtime{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:#f1f2f8;font-variant-numeric:tabular-nums}
      .info{flex:1;min-width:0}
      .phase{font-size:10px;font-weight:600;letter-spacing:.06em;color:var(--wc,#818cf8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .label{font-size:11px;color:#c8c9da;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .status{font-size:9px;color:#7c7e96;margin-top:3px}
      .btns{display:flex;flex-direction:column;gap:5px;-webkit-app-region:no-drag}
      .wbtn{width:26px;height:26px;border:1px solid rgba(255,255,255,.12);border-radius:8px;background:rgba(255,255,255,.06);
        color:#f1f2f8;cursor:pointer;font-size:12px;line-height:1;display:flex;align-items:center;justify-content:center;padding:0}
      .wbtn:hover{background:rgba(255,255,255,.14)}
      .wbtn.primary{background:var(--wc,#818cf8);border-color:transparent}
    </style></head><body>
      <div class="widget" id="w">
        <div class="ringbox">
          <svg viewBox="0 0 62 62"><circle class="rt" cx="31" cy="31" r="26"/><circle class="rp" id="rp" cx="31" cy="31" r="26"/></svg>
          <div class="rtime" id="time">--:--</div>
        </div>
        <div class="info">
          <div class="phase" id="phase">专注</div>
          <div class="label" id="label"></div>
          <div class="status" id="status"></div>
        </div>
        <div class="btns">
          <button class="wbtn primary" id="btnToggle" title="开始 / 暂停">▶</button>
          <button class="wbtn" id="btnSkip" title="跳过">⏭</button>
          <button class="wbtn" id="btnClose" title="关闭悬浮窗">×</button>
        </div>
      </div>
      <script>
        var C = 2 * Math.PI * 26;
        var rp = document.getElementById('rp');
        rp.style.strokeDasharray = String(C);
        var pendingAction = null;
        function set(id, fn) {
          document.getElementById(id).addEventListener('click', function (e) {
            e.stopPropagation();
            pendingAction = fn;
          });
        }
        set('btnToggle', 'toggle'); set('btnSkip', 'skip'); set('btnClose', 'close');
        window.__pomoRender = function (data) {
          try {
            var pct = data.totalMs > 0 ? Math.max(0, Math.min(1, data.remainingMs / data.totalMs)) : 0;
            rp.style.strokeDashoffset = String(C * (1 - pct));
            rp.style.stroke = data.color;
            document.getElementById('w').style.setProperty('--wc', data.color);
            var t = Math.max(0, Math.ceil(data.remainingMs / 1000));
            var m = Math.floor(t / 60), s = t % 60;
            document.getElementById('time').textContent = (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
            document.getElementById('phase').textContent = data.phaseText;
            document.getElementById('label').textContent = data.label || '';
            document.getElementById('label').style.display = data.label ? 'block' : 'none';
            document.getElementById('status').textContent = data.statusText;
            document.getElementById('btnToggle').textContent = data.status === 'running' ? '❙❙' : '▶';
          } catch (err) {}
        };
        window.__pomoPoll = function () {
          var a = pendingAction;
          pendingAction = null;
          return a || '';
        };
      </script>
    </body></html>`;

    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive();
    });
    win.on('moved', () => {
      if (!this.configService || win.isDestroyed()) return;
      try {
        const [wx, wy] = win.getPosition();
        this.configService.setValue('pomodoroWidgetPosition', { x: wx, y: wy });
      } catch {
        // best effort
      }
    });
    win.on('closed', () => {
      if (this.pomodoroWidget === win) this.pomodoroWidget = null;
    });
  }

  closePomodoroWidget(): void {
    if (this.pomodoroWidget && !this.pomodoroWidget.isDestroyed()) {
      this.pomodoroWidget.destroy();
    }
    this.pomodoroWidget = null;
  }

  hasPomodoroWidget(): boolean {
    return !!this.pomodoroWidget && !this.pomodoroWidget.isDestroyed();
  }

  /**
   * Push timer state to the widget and read back any pending button action.
   * Follows the recorder-overlay pattern: no preload, pure executeJavaScript.
   * Returns the pending action id ('toggle' | 'skip' | 'close') or ''.
   */
  async updatePomodoroWidget(payload: Record<string, unknown>): Promise<string> {
    const win = this.pomodoroWidget;
    if (!win || win.isDestroyed()) return '';
    try {
      const result = await win.webContents.executeJavaScript(
        `window.__pomoRender(${JSON.stringify(payload)}); window.__pomoPoll();`,
        true,
      );
      return typeof result === 'string' ? result : '';
    } catch {
      return '';
    }
  }

  // --- In-app notification HUD (always visible, themed, actionable) ---

  /**
   * Resolve the current appearance into the small palette the HUD needs.
   * The HUD lives outside the renderer, so it cannot use the renderer's CSS
   * variables; this is the one place that mirrors them.
   */
  private getHudTheme(): {
    accent: string;
    accent2: string;
    glow: string;
    soft: string;
    border: string;
    light: boolean;
    bg1: string;
    bg2: string;
    text: string;
    text2: string;
    closeHover: string;
    buttonBg: string;
    buttonBorder: string;
    track: string;
  } {
    let light = false;
    let accent = DEFAULT_ACCENT;
    try {
      const appearance = this.configService?.get()?.appearance;
      light = appearance?.themeMode === 'light';
      if (appearance?.customAccentColor) accent = appearance.customAccentColor;
    } catch {
      // fall back to defaults
    }
    if (light && accent === DEFAULT_ACCENT) accent = '#4f46e5';
    const rgb = hexToRgb(accent);
    return {
      accent,
      accent2: `color-mix(in srgb, ${accent} 74%, #ffffff)`,
      glow: accentGlow(accent),
      soft: `rgba(${rgb},${light ? '.10' : '.16'})`,
      border: `rgba(${rgb},${light ? '.28' : '.38'})`,
      light,
      bg1: light ? 'rgba(255,255,255,.98)' : 'rgba(27,28,50,.98)',
      bg2: light ? 'rgba(247,248,252,.98)' : 'rgba(16,17,33,.98)',
      text: light ? '#1a1a2e' : '#f3f4fb',
      text2: light ? '#5b5b70' : '#a9abc2',
      closeHover: light ? 'rgba(0,0,0,.06)' : 'rgba(255,255,255,.09)',
      buttonBg: light ? 'rgba(0,0,0,.045)' : 'rgba(255,255,255,.07)',
      buttonBorder: light ? 'rgba(0,0,0,.12)' : 'rgba(255,255,255,.14)',
      track: light ? 'rgba(0,0,0,.07)' : 'rgba(255,255,255,.07)',
    };
  }

  showNotificationHud(
    title: string,
    body: string,
    pluginId: string,
    options?: {
      actions?: Array<{ id: string; label: string; primary?: boolean }>;
      sound?: { enabled: boolean; style: string; repeat?: number };
      icon?: string;
      appLabel?: string;
      /** How long the HUD stays on screen. Defaults: 30s with actions, 9s without. */
      timeoutMs?: number;
    },
  ): void {
    if (this.notificationHud && !this.notificationHud.isDestroyed()) {
      this.notificationHud.destroy();
    }
    if (this.notificationHudTimer) {
      clearTimeout(this.notificationHudTimer);
      this.notificationHudTimer = null;
    }

    const actions = Array.isArray(options?.actions) ? options!.actions! : [];
    const hasActions = actions.length > 0;
    const timeoutMs = Math.max(2000, Math.round(options?.timeoutMs ?? (hasActions ? 30000 : 9000)));
    const theme = this.getHudTheme();
    const icon = options?.icon || '🔔';
    const appLabel = options?.appLabel || '番茄钟';

    const display = screen.getPrimaryDisplay();
    // Transparent margin around the card: the shadow must fade to zero before
    // the window bounds. When it was clipped at a 6px inset it painted a gray
    // rectangular ring around the card whenever it contrasted with the desktop.
    const pad = 18;
    const width = 408 + pad * 2;
    const height = (hasActions ? 176 : 128) + pad * 2;
    const margin = 24;
    // Keep the card's on-screen top edge where the old 6px inset put it.
    const cardTop = margin + 6;
    const x = display.workArea.x + Math.round((display.workArea.width - width) / 2);
    const y = display.workArea.y + cardTop - pad;

    const win = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      hasShadow: false,
      webPreferences: {
        preload: this.preloadPath || undefined,
        contextIsolation: true,
        sandbox: false,
        nodeIntegration: false,
      },
    });
    this.notificationHud = win;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch { /* best effort */ }

    const payload = JSON.stringify({
      title,
      body,
      pluginId,
      actions,
      icon,
      appLabel,
      timeoutMs,
      sound: options?.sound ?? null,
    });
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{background:transparent;overflow:hidden;font-family:'Segoe UI Variable Text','Segoe UI','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased}
      :root{
        --accent:${theme.accent}; --accent-2:${theme.accent2}; --accent-glow:${theme.glow};
        --accent-soft:${theme.soft}; --accent-border:${theme.border};
        --hud-text:${theme.text}; --hud-text-2:${theme.text2}; --hud-bg-1:${theme.bg1}; --hud-bg-2:${theme.bg2};
        --hud-border:${theme.border}; --btn-bg:${theme.buttonBg}; --btn-border:${theme.buttonBorder};
        --track:${theme.track}; --close-hover:${theme.closeHover};
        color-scheme:${theme.light ? 'light' : 'dark'};
      }
      .hud{position:absolute;inset:${pad}px;display:flex;border-radius:18px;overflow:hidden;color:var(--hud-text);
        background:
          radial-gradient(320px 160px at 2% 0%, var(--accent-soft), transparent 72%),
          linear-gradient(180deg,var(--hud-bg-1),var(--hud-bg-2));
        border:1px solid var(--hud-border);
        box-shadow:0 4px 12px rgba(0,0,0,${theme.light ? '.16' : '.42'}),0 1px 3px rgba(0,0,0,${theme.light ? '.10' : '.28'}),inset 0 1px 0 rgba(255,255,255,${theme.light ? '.7' : '.045'});
        animation:hudIn .32s cubic-bezier(.16,1,.3,1);cursor:pointer}
      .hud::after{content:'';position:absolute;inset:0;border-radius:inherit;pointer-events:none;
        animation:hudPulse 2.4s ease-out infinite}
      @keyframes hudIn{from{opacity:0;transform:translateY(-12px) scale(.97)}to{opacity:1;transform:none}}
      @keyframes hudPulse{0%{box-shadow:inset 0 0 0 0 var(--accent-glow)}55%{box-shadow:inset 0 0 0 10px transparent}100%{box-shadow:inset 0 0 0 0 transparent}}
      .icon-wrap{flex-shrink:0;padding:18px 0 0 17px}
      .icon{position:relative;width:46px;height:46px;border-radius:15px;display:flex;align-items:center;justify-content:center;
        font-size:23px;line-height:1;background:var(--accent-soft);border:1px solid var(--accent-border);
        box-shadow:0 8px 24px var(--accent-soft)}
      .icon::after{content:'';position:absolute;inset:-1px;border-radius:inherit;border:1px solid var(--accent-border);
        animation:ringPulse 2.4s ease-out infinite}
      @keyframes ringPulse{0%{transform:scale(1);opacity:.85}70%{transform:scale(1.28);opacity:0}100%{opacity:0}}
      .content{flex:1;min-width:0;padding:13px 14px 12px 13px;display:flex;flex-direction:column}
      .top{display:flex;align-items:center;justify-content:space-between;gap:8px}
      .app{font-size:10px;font-weight:700;color:var(--accent);letter-spacing:.13em;text-transform:uppercase;
        white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .close{width:22px;height:22px;flex-shrink:0;border:0;border-radius:7px;background:transparent;color:var(--hud-text-2);
        cursor:pointer;font-size:16px;line-height:1;display:flex;align-items:center;justify-content:center;transition:background .15s,color .15s}
      .close:hover{background:var(--close-hover);color:var(--hud-text)}
      .title{margin-top:4px;font-size:15px;font-weight:700;letter-spacing:-.012em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      .body{margin-top:3px;font-size:11.5px;line-height:1.5;color:var(--hud-text-2);
        display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
      .actions{display:flex;gap:7px;margin-top:auto;padding-top:11px}
      .abtn{flex:1;height:34px;border:1px solid var(--btn-border);border-radius:9px;background:var(--btn-bg);
        color:var(--hud-text);font:inherit;font-size:12px;font-weight:600;cursor:pointer;padding:0 10px;
        transition:transform .12s ease,filter .15s,background .15s}
      .abtn:hover{filter:brightness(${theme.light ? '.96' : '1.12'})}
      .abtn:active{transform:scale(.97)}
      .abtn.primary{background:linear-gradient(135deg,var(--accent),var(--accent-2));border-color:transparent;color:#fff;
        box-shadow:0 6px 18px var(--accent-glow)}
      .abtn.primary:hover{filter:brightness(1.08)}
      .progress{position:absolute;left:0;right:0;bottom:0;height:3px;background:var(--track)}
      .progress span{display:block;height:100%;width:100%;background:var(--accent);transform-origin:left;
        animation:hudCountdown linear forwards}
      @keyframes hudCountdown{from{transform:scaleX(1)}to{transform:scaleX(0)}}
      @media (prefers-reduced-motion:reduce){
        .hud,.hud::after,.icon::after,.progress span{animation:none!important}
      }
    </style></head><body>
      <div class="hud" id="hud">
        <div class="icon-wrap"><div class="icon" id="icon"></div></div>
        <div class="content">
          <div class="top"><span class="app" id="app"></span><button class="close" id="close" title="关闭">×</button></div>
          <div class="title" id="title"></div>
          <div class="body" id="body"></div>
          <div class="actions" id="actions" style="display:none"></div>
        </div>
        <div class="progress" id="progress"><span id="progressBar"></span></div>
      </div>
      <script>
        var data = ${payload};
        document.getElementById('icon').textContent = data.icon;
        document.getElementById('app').textContent = data.appLabel;
        document.getElementById('title').textContent = data.title;
        document.getElementById('body').textContent = data.body;
        var bar = document.getElementById('progressBar');
        if (data.timeoutMs > 0) bar.style.animationDuration = data.timeoutMs + 'ms';
        else document.getElementById('progress').style.display = 'none';
        var actBox = document.getElementById('actions');
        if (data.actions && data.actions.length) {
          actBox.style.display = 'flex';
          data.actions.forEach(function (a) {
            var b = document.createElement('button');
            b.className = 'abtn' + (a.primary ? ' primary' : '');
            b.textContent = a.label;
            b.addEventListener('click', function (e) {
              e.stopPropagation();
              try { window.vibekitAPI.window.notifyHudAction(a.id); } catch (err) {}
              try { window.vibekitAPI.window.closeCurrent(); } catch (err2) { window.close(); }
            });
            actBox.appendChild(b);
          });
        }
        function playSound() {
          if (!data.sound || !data.sound.enabled) return;
          try {
            var Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            var ctx = new Ctx();
            var t0 = ctx.currentTime + 0.05;
            var seq = data.sound.style === 'ding' ? [[880, 0, .26], [660, .2, .34], [990, .4, .3]]
              : data.sound.style === 'pulse' ? [[520, 0, .16], [520, .26, .16], [520, .52, .16]]
              : [[523.25, 0, .3], [659.25, .18, .3], [783.99, .36, .42]];
            var repeat = Math.max(1, Math.min(3, Number(data.sound.repeat) || 1));
            for (var r = 0; r < repeat; r += 1) {
              seq.forEach(function (note) {
                var at = t0 + r * 1.15 + note[1];
                var osc = ctx.createOscillator();
                var gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.value = note[0];
                gain.gain.setValueAtTime(0.001, at);
                gain.gain.exponentialRampToValueAtTime(0.3, at + 0.025);
                gain.gain.exponentialRampToValueAtTime(0.001, at + note[2]);
                osc.connect(gain).connect(ctx.destination);
                osc.start(at);
                osc.stop(at + note[2] + 0.05);
              });
            }
          } catch (err) {}
        }
        document.getElementById('close').addEventListener('click', function (e) {
          e.stopPropagation();
          try { window.vibekitAPI.window.closeCurrent(); } catch (err) { window.close(); }
        });
        document.getElementById('hud').addEventListener('click', function () {
          try { window.vibekitAPI.window.createMiniTool(data.pluginId); } catch (e) {}
          try { window.vibekitAPI.window.closeCurrent(); } catch (e) {}
        });
        playSound();
      </script>
    </body></html>`;

    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive();
    });
    win.on('closed', () => {
      if (this.notificationHud === win) this.notificationHud = null;
      if (this.notificationHudTimer) {
        clearTimeout(this.notificationHudTimer);
        this.notificationHudTimer = null;
      }
    });
    this.notificationHudTimer = setTimeout(() => {
      if (!win.isDestroyed()) win.destroy();
    }, timeoutMs);
  }

  /**
   * Fullscreen takeover reminder ("强力模式"): one always-on-top overlay per
   * display. It never auto-dismisses — the user must pick an action or close
   * it. Any HUD action closes every overlay (see emitHudAction).
   */
  showStrongReminder(
    title: string,
    body: string,
    pluginId: string,
    options?: {
      actions?: Array<{ id: string; label: string; primary?: boolean }>;
      sound?: { enabled: boolean; style: string; repeat?: number };
      icon?: string;
      appLabel?: string;
    },
  ): void {
    this.closeStrongReminder();
    const actions = Array.isArray(options?.actions) ? options!.actions! : [];
    const theme = this.getHudTheme();
    const icon = options?.icon || '🍅';
    const appLabel = options?.appLabel || '番茄钟';
    const bg = theme.light ? '#f8f9fd' : '#080913';
    const softText = theme.light ? '#8b8ba0' : '#6f7188';
    const card = theme.light ? 'rgba(255,255,255,.78)' : 'rgba(255,255,255,.055)';
    const cardBorder = theme.light ? 'rgba(15,23,42,.12)' : 'rgba(255,255,255,.14)';
    const lightEdge = theme.light ? 'rgba(255,255,255,.85)' : 'rgba(255,255,255,.12)';
    const dotGrid = theme.light ? 'rgba(15,23,42,.10)' : 'rgba(255,255,255,.08)';
    const titleShadow = theme.light ? 'rgba(15,23,42,.12)' : 'rgba(0,0,0,.45)';
    const btnShadow = theme.light ? 'rgba(15,23,42,.14)' : 'rgba(0,0,0,.35)';

    screen.getAllDisplays().forEach((display, index) => {
      const payload = JSON.stringify({
        title,
        body,
        pluginId,
        actions,
        icon,
        appLabel,
        // Only one screen plays the alert tone.
        sound: index === 0 ? options?.sound ?? null : null,
      });
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
        *{box-sizing:border-box;margin:0;padding:0}
        html,body{width:100%;height:100%;overflow:hidden;background:${bg};
          font-family:'Segoe UI Variable Display','Segoe UI Variable Text','Segoe UI','Microsoft YaHei',sans-serif;
          -webkit-font-smoothing:antialiased}
        :root{
          --accent:${theme.accent}; --accent-2:${theme.accent2}; --accent-glow:${theme.glow};
          --accent-soft:${theme.soft}; --accent-border:${theme.border};
          --text:${theme.text}; --text-2:${theme.text2}; --text-3:${softText};
          --card:${card}; --card-border:${cardBorder};
          color-scheme:${theme.light ? 'light' : 'dark'};
        }
        .stage{position:fixed;inset:0;overflow:hidden;color:var(--text);
          background:
            radial-gradient(1100px 760px at 50% 4%, var(--accent-soft), transparent 62%),
            radial-gradient(900px 700px at 88% 96%, color-mix(in srgb, var(--accent) 12%, transparent), transparent 60%),
            radial-gradient(760px 560px at 8% 92%, color-mix(in srgb, var(--accent-2) 10%, transparent), transparent 62%),
            linear-gradient(180deg, ${theme.light ? '#fbfcff' : '#0a0b19'}, ${bg})}
        .stage::before{content:'';position:absolute;inset:0;pointer-events:none;
          background-image:radial-gradient(${dotGrid} 1px, transparent 1px);
          background-size:30px 30px;
          -webkit-mask-image:radial-gradient(circle at 50% 42%, transparent 0%, rgba(0,0,0,.45) 52%, #000 100%);
          mask-image:radial-gradient(circle at 50% 42%, transparent 0%, rgba(0,0,0,.45) 52%, #000 100%);
          opacity:.55}
        .stage::after{content:'';position:absolute;inset:0;pointer-events:none;
          box-shadow:inset 0 0 170px var(--accent-glow);
          opacity:.4;animation:edgePulse 3.6s ease-in-out infinite}
        @keyframes edgePulse{0%,100%{opacity:.22}50%{opacity:.72}}
        .aurora{position:absolute;border-radius:50%;filter:blur(110px);pointer-events:none;
          opacity:${theme.light ? '.32' : '.55'}}
        .a1{width:56vw;height:56vw;left:50%;top:-22vw;margin-left:-28vw;background:var(--accent);
          animation:drift1 16s ease-in-out infinite alternate}
        .a2{width:42vw;height:42vw;right:-10vw;bottom:-14vw;background:var(--accent-2);
          animation:drift2 20s ease-in-out infinite alternate}
        @keyframes drift1{to{transform:translate3d(-6vw,4vh,0) scale(1.08)}}
        @keyframes drift2{to{transform:translate3d(-8vw,-5vh,0) scale(1.12)}}
        .center{position:relative;z-index:2;height:100%;display:flex;flex-direction:column;
          align-items:center;justify-content:center;text-align:center;padding:6vh 6vw;
          animation:enter .65s cubic-bezier(.16,1,.3,1)}
        @keyframes enter{from{opacity:0;transform:translateY(28px) scale(.985);filter:blur(6px)}
          to{opacity:1;transform:none;filter:none}}
        .badge{display:inline-flex;align-items:center;gap:10px;padding:9px 18px;border-radius:999px;
          background:var(--accent-soft);border:1px solid var(--accent-border);color:var(--accent);
          font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase}
        .dot{width:8px;height:8px;border-radius:50%;background:var(--accent);
          animation:dotPulse 2s ease-out infinite}
        @keyframes dotPulse{0%{box-shadow:0 0 0 0 var(--accent-glow)}
          70%{box-shadow:0 0 0 10px transparent}100%{box-shadow:0 0 0 0 transparent}}
        .badge .sep{width:1px;height:12px;background:var(--accent-border)}
        .icon-wrap{position:relative;margin-top:clamp(28px,5vh,56px);display:flex;align-items:center;
          justify-content:center;width:clamp(150px,18vh,220px);height:clamp(150px,18vh,220px)}
        .icon{position:relative;z-index:2;width:clamp(96px,12vh,132px);height:clamp(96px,12vh,132px);
          border-radius:32%;display:flex;align-items:center;justify-content:center;
          font-size:clamp(46px,6vh,64px);line-height:1;
          background:linear-gradient(160deg,
            color-mix(in srgb, var(--accent) 26%, transparent),
            color-mix(in srgb, var(--accent) 10%, transparent));
          border:1px solid var(--accent-border);
          box-shadow:0 26px 80px var(--accent-glow), inset 0 1px 0 ${lightEdge};
          animation:iconPop .7s cubic-bezier(.16,1,.3,1) .1s backwards}
        @keyframes iconPop{from{transform:scale(.6);opacity:0}to{transform:none;opacity:1}}
        .ring{position:absolute;inset:0;border-radius:50%;border:1px solid var(--accent-border);
          opacity:0;animation:ringOut 3.2s ease-out infinite}
        .r2{animation-delay:1.05s}.r3{animation-delay:2.1s}
        @keyframes ringOut{0%{transform:scale(.62);opacity:.9}70%{opacity:0}
          100%{transform:scale(1.18);opacity:0}}
        .title{margin-top:clamp(24px,4vh,44px);font-size:clamp(44px,7vw,92px);font-weight:800;
          letter-spacing:-.035em;line-height:1.04;text-shadow:0 10px 40px ${titleShadow}}
        .body{margin-top:clamp(14px,2.4vh,24px);font-size:clamp(16px,1.7vw,23px);line-height:1.65;
          color:var(--text-2);max-width:min(760px,80vw);white-space:pre-line}
        .actions{display:flex;flex-wrap:wrap;justify-content:center;gap:clamp(12px,1.4vw,18px);
          margin-top:clamp(36px,6vh,64px)}
        .abtn{min-width:clamp(180px,20vw,230px);height:clamp(56px,7.2vh,68px);padding:0 34px;
          border-radius:18px;border:1px solid var(--card-border);background:var(--card);color:var(--text);
          font:inherit;font-size:clamp(16px,1.4vw,19px);font-weight:700;letter-spacing:-.01em;
          cursor:pointer;transition:transform .16s ease,box-shadow .2s ease,filter .18s;
          animation:enter .6s cubic-bezier(.16,1,.3,1) backwards}
        .abtn:nth-child(1){animation-delay:.18s}.abtn:nth-child(2){animation-delay:.26s}
        .abtn:nth-child(3){animation-delay:.34s}
        .abtn:hover{transform:translateY(-2px);box-shadow:0 16px 40px ${btnShadow}}
        .abtn:active{transform:translateY(0) scale(.985)}
        .abtn.primary{background:linear-gradient(135deg,var(--accent),var(--accent-2));
          border-color:transparent;color:#fff;box-shadow:0 18px 54px var(--accent-glow)}
        .abtn.primary:hover{filter:brightness(1.08)}
        .hint{margin-top:clamp(26px,4vh,44px);font-size:13px;letter-spacing:.12em;color:var(--text-3)}
        .escape{position:fixed;top:22px;right:26px;z-index:5;width:46px;height:46px;border-radius:50%;
          border:1px solid var(--card-border);background:var(--card);color:var(--text-2);
          font-size:24px;line-height:1;cursor:pointer;display:flex;align-items:center;
          justify-content:center;transition:background .16s,color .16s,transform .16s}
        .escape:hover{background:var(--accent-soft);color:var(--accent);transform:rotate(90deg)}
        @media (prefers-reduced-motion:reduce){
          .center,.icon,.abtn,.aurora,.dot,.ring,.stage::after{animation:none!important}
          .ring{opacity:.3}
        }
      </style></head><body>
        <div class="stage" role="alertdialog" aria-modal="true" aria-live="assertive">
          <div class="aurora a1"></div><div class="aurora a2"></div>
          <button class="escape" id="close" title="关闭提醒">×</button>
          <div class="center">
            <div class="badge"><span class="dot"></span><span id="app"></span><span class="sep"></span><span>时间到</span></div>
            <div class="icon-wrap">
              <span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>
              <div class="icon" id="icon"></div>
            </div>
            <h1 class="title" id="title"></h1>
            <p class="body" id="body"></p>
            <div class="actions" id="actions"></div>
            <p class="hint">强力模式 · 选择一项操作继续</p>
          </div>
        </div>
        <script>
          var data = ${payload};
          document.getElementById('icon').textContent = data.icon;
          document.getElementById('app').textContent = data.appLabel;
          document.getElementById('title').textContent = data.title;
          document.getElementById('body').textContent = data.body;
          var actBox = document.getElementById('actions');
          function fireAction(id) {
            try { window.vibekitAPI.window.notifyHudAction(id); }
            catch (err) { try { window.close(); } catch (err2) {} }
          }
          (data.actions || []).forEach(function (a) {
            var b = document.createElement('button');
            b.className = 'abtn' + (a.primary ? ' primary' : '');
            b.textContent = a.label;
            b.addEventListener('click', function (e) {
              e.stopPropagation();
              fireAction(a.id);
            });
            actBox.appendChild(b);
          });
          document.getElementById('close').addEventListener('click', function (e) {
            e.stopPropagation();
            fireAction('pomodoro:strong-dismiss');
          });
          document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
              e.preventDefault();
              fireAction('pomodoro:strong-dismiss');
            } else if (e.key === 'Enter') {
              var primary = actBox.querySelector('.abtn.primary') || actBox.querySelector('.abtn');
              if (primary) primary.click();
            }
          });
          function playSound() {
            if (!data.sound || !data.sound.enabled) return;
            try {
              var Ctx = window.AudioContext || window.webkitAudioContext;
              if (!Ctx) return;
              var ctx = new Ctx();
              var t0 = ctx.currentTime + 0.06;
              var seq = data.sound.style === 'ding' ? [[880, 0, .26], [660, .2, .34], [990, .4, .3]]
                : data.sound.style === 'pulse' ? [[520, 0, .16], [520, .26, .16], [520, .52, .16]]
                : [[523.25, 0, .3], [659.25, .18, .3], [783.99, .36, .42]];
              var repeat = Math.max(1, Math.min(3, Number(data.sound.repeat) || 1));
              for (var r = 0; r < repeat; r += 1) {
                seq.forEach(function (note) {
                  var at = t0 + r * 1.15 + note[1];
                  var osc = ctx.createOscillator();
                  var gain = ctx.createGain();
                  osc.type = 'sine';
                  osc.frequency.value = note[0];
                  gain.gain.setValueAtTime(0.001, at);
                  gain.gain.exponentialRampToValueAtTime(0.34, at + 0.025);
                  gain.gain.exponentialRampToValueAtTime(0.001, at + note[2]);
                  osc.connect(gain).connect(ctx.destination);
                  osc.start(at);
                  osc.stop(at + note[2] + 0.05);
                });
              }
            } catch (err) {}
          }
          playSound();
        </script>
      </body></html>`;

      const win = new BrowserWindow({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        show: false,
        frame: false,
        transparent: false,
        backgroundColor: bg,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        focusable: true,
        hasShadow: false,
        webPreferences: {
          preload: this.preloadPath || undefined,
          contextIsolation: true,
          sandbox: false,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      this.strongReminderWindows.push(win);
      try {
        win.setAlwaysOnTop(true, 'screen-saver');
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      } catch { /* best effort */ }

      void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return;
        win.show();
        win.focus();
      });
      win.on('closed', () => {
        this.strongReminderWindows = this.strongReminderWindows.filter((item) => item !== win);
      });
    });
  }

  closeStrongReminder(): void {
    const wins = this.strongReminderWindows;
    this.strongReminderWindows = [];
    for (const win of wins) {
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch { /* best effort */ }
      }
    }
  }

  // --- Cleanup ---
  destroyAll(): void {
    if (this.notificationHudTimer) {
      clearTimeout(this.notificationHudTimer);
      this.notificationHudTimer = null;
    }
    if (this.notificationHud && !this.notificationHud.isDestroyed()) {
      this.notificationHud.destroy();
    }
    this.notificationHud = null;
    this.closeStrongReminder();
    this.closePomodoroWidget();
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    }
    this.windows.clear();
  }

  // --- Platform-specific blur options ---
  private getBlurOptions(
    kind: 'search' | 'mini' | 'recorder',
    forceTransparent = false,
  ): Record<string, unknown> {
    const materialSetting = this.configService?.get()?.appearance.nativeMaterial ?? 'auto';
    const opts: Record<string, unknown> = {};

    // Plugins that draw their own panel need a genuinely transparent window;
    // native acrylic/vibrancy would paint an opaque material underneath.
    if (forceTransparent) {
      opts.transparent = true;
      opts.backgroundColor = '#00000000';
      return opts;
    }

    if (isMacOS()) {
      opts.transparent = true;
      opts.vibrancy = kind === 'search' ? 'fullscreen-ui' : 'under-window';
      opts.backgroundColor = '#00000000';
      opts.visualEffectState = 'active';
      return opts;
    }

    if (materialSetting !== 'off' && canUseAcrylic()) {
      // Native material must not be combined with transparent:true or opacity.
      opts.transparent = false;
      opts.backgroundColor = '#00000000';
      opts.backgroundMaterial = kind === 'recorder' ? 'mica' : 'acrylic';
      return opts;
    }

    if (materialSetting !== 'off' && canUseMica() && kind === 'recorder') {
      opts.transparent = false;
      opts.backgroundColor = '#00000000';
      opts.backgroundMaterial = 'mica';
      return opts;
    }

    // Windows 10 / reduced transparency / material disabled: CSS glass fallback.
    opts.transparent = true;
    opts.backgroundColor = '#00000000';
    return opts;
  }
}
