import { app, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

export const APP_USER_MODEL_ID = 'com.vibekit.app';

// Dev Electron is grouped under Start Menu's Electron.lnk unless every window
// declares its own AppUserModelID. Use an ID that no shortcut owns so Explorer
// falls back to the relaunch icon below instead of the Electron logo.
const DEV_WINDOW_APP_ID = 'com.vibekit.app.dev.window';

let appDetailsWarned = false;

/** Windows taskbars need a real .ico; a PNG silently falls back to Electron's icon. */
export function getWindowIconPath(): string {
  const ico = app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(app.getAppPath(), 'build', 'icon.ico');
  if (fs.existsSync(ico)) return ico;

  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.png')
    : path.join(app.getAppPath(), 'build', 'icon.png');
}

/**
 * Apply the icon and Windows taskbar identity before a window is first shown.
 * The window icon alone is not enough: Explorer resolves the taskbar button
 * from the window's AppUserModelID and its relaunch icon.
 */
export function applyWindowIdentity(win: BrowserWindow): void {
  if (win.isDestroyed()) return;

  const iconPath = getWindowIconPath();
  try {
    win.setIcon(iconPath);
  } catch {
    // Keep the constructor icon if the file is unavailable.
  }

  if (process.platform !== 'win32') return;

  try {
    win.setAppDetails({
      appId: app.isPackaged ? APP_USER_MODEL_ID : DEV_WINDOW_APP_ID,
      appIconPath: iconPath,
      appIconIndex: 0,
      relaunchCommand: app.isPackaged
        ? process.execPath
        : `"${process.execPath}" "${app.getAppPath()}"`,
      relaunchDisplayName: 'VibeKit',
    });
  } catch (err) {
    if (!appDetailsWarned) {
      appDetailsWarned = true;
      console.warn('Failed to set Windows app details:', err);
    }
  }
}
