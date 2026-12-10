import { app } from 'electron';

export interface LaunchAtStartupResult {
  supported: boolean;
  enabled: boolean;
  path?: string;
  error?: string;
}

/**
 * Register/unregister the app as a login item.
 * Packaged builds launch their own executable; dev builds must point the login
 * item at electron.exe plus the project path, otherwise Windows would open the
 * Electron shell without an app.
 */
export function applyLaunchAtStartup(enabled: boolean): LaunchAtStartupResult {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return { supported: false, enabled: false, error: '当前系统不支持登录项设置' };
  }
  try {
    const packaged = app.isPackaged;
    const path = process.execPath;
    const args = packaged ? [] : [app.getAppPath()];
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path,
      args,
      name: 'VibeKit',
    });
    const current = app.getLoginItemSettings({ path, args });
    return {
      supported: true,
      enabled: current.openAtLogin === true,
      path,
    };
  } catch (err) {
    return {
      supported: true,
      enabled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
