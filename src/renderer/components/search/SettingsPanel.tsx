import { createSignal, onMount, Show } from 'solid-js';
import type { ThemeVars } from '@shared/theme';
import type { UpdateState } from '@shared/types/update';
import HotkeyRecorder from './HotkeyRecorder';
import ThemePicker from './ThemePicker';
import { applyGlassOpacity, loadGlassOpacity, MIN_GLASS_OPACITY } from '../../theme';

type SettingsTab = 'general' | 'hotkey' | 'theme' | 'plugins' | 'about';

interface SettingsPanelProps {
  currentHotkey: string;
  aiWebHotkey: string;
  accentColor: string | null;
  surfaceColor: string | null;
  themeMode?: 'dark' | 'light';
  onSaveHotkey: (hk: string) => Promise<{ success: boolean }>;
  onSaveAiWebHotkey: (hk: string) => Promise<{ success: boolean }>;
  onSaveTheme: (colors: ThemeVars) => Promise<void>;
  onClose: () => void;
}

export default function SettingsPanel(props: SettingsPanelProps) {
  const [tab, setTab] = createSignal<SettingsTab>('hotkey');
  const [importStatus, setImportStatus] = createSignal('');
  const [glassOpacity, setGlassOpacity] = createSignal(1);
  const [updateState, setUpdateState] = createSignal<UpdateState | null>(null);
  const [updateMsg, setUpdateMsg] = createSignal('');
  const [launchAtStartup, setLaunchAtStartup] = createSignal(false);
  const [startupMsg, setStartupMsg] = createSignal('');

  const loadUpdateState = () => {
    void window.vibekitAPI?.update.getState().then(setUpdateState).catch(() => {});
  };

  onMount(() => {
    void loadGlassOpacity().then(setGlassOpacity).catch(() => {});
    void window.vibekitAPI?.settings.get('general.launchAtStartup')
      .then((value) => setLaunchAtStartup(value === true))
      .catch(() => {});
    loadUpdateState();
  });

  const handleOpacityInput = (value: number) => {
    const opacity = value / 100;
    setGlassOpacity(opacity);
    applyGlassOpacity(opacity); // live preview in this window
  };

  const handleOpacityCommit = () => {
    void window.vibekitAPI?.settings.set('appearance.glassOpacity', glassOpacity());
  };

  const handleLaunchAtStartup = async (enabled: boolean) => {
    setLaunchAtStartup(enabled);
    setStartupMsg(enabled ? '正在写入登录项…' : '正在移除登录项…');
    try {
      await window.vibekitAPI?.settings.set('general.launchAtStartup', enabled);
      setStartupMsg(enabled ? '已开启，下次登录系统会自动启动' : '已关闭开机自启');
    } catch (err) {
      setLaunchAtStartup(!enabled);
      setStartupMsg('设置失败：' + (err instanceof Error ? err.message : String(err)));
    }
  };

  const handleImport = async () => {
    setImportStatus('导入中…');
    const result = await window.vibekitAPI?.system.importPlugin();
    if (result?.success) setImportStatus('✓ 已导入: ' + result.pluginId);
    else setImportStatus('✗ 导入失败' + (result?.error ? ': ' + result.error : ''));
  };

  const handleToggleUpdate = async (enabled: boolean) => {
    const next = await window.vibekitAPI?.update.setEnabled(enabled).catch(() => null);
    if (next) setUpdateState(next);
  };

  const handleCheckUpdate = async () => {
    setUpdateMsg('正在检查…');
    const state = await window.vibekitAPI?.update.check().catch(() => null);
    if (!state) { setUpdateMsg('检查失败，请稍后重试'); return; }
    setUpdateState(state);
    if (state.error) setUpdateMsg('检查失败：' + state.error);
    else if (state.available) setUpdateMsg(`发现新版本 v${state.latest?.version}`);
    else setUpdateMsg('已是最新版本');
  };

  const handleOpenRelease = () => {
    void window.vibekitAPI?.update.openRelease();
  };

  const formatCheckTime = (ts: number | null): string => {
    if (!ts) return '尚未检查';
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  return (
    <div class="settings-panel">
      {/* Header with logo + tabs + close */}
      <div class="settings-panel-header">
        {/* 品牌 logo：模块 V */}
        <svg width="16" height="16" viewBox="0 0 64 64" aria-label="VibeKit" style="flex-shrink:0;margin-right:2px">
          <rect x="1" y="13" width="11" height="11" rx="3" fill="#6366F1"/>
          <rect x="52" y="13" width="11" height="11" rx="3" fill="#D946EF"/>
          <rect x="14" y="26" width="11" height="11" rx="3" fill="#8B5CF6"/>
          <rect x="39" y="26" width="11" height="11" rx="3" fill="#C15BF3"/>
          <rect x="26.5" y="39" width="11" height="11" rx="3" fill="#A855F7"/>
          <rect x="40" y="43.5" width="11" height="6.5" rx="1.25" fill="#67E8F9"/>
        </svg>
        <div class="settings-tabs">
          <button
            class="settings-tab"
            classList={{ active: tab() === 'general' }}
            onClick={() => setTab('general')}
          >
            通用
          </button>
          <button
            class="settings-tab"
            classList={{ active: tab() === 'hotkey' }}
            onClick={() => setTab('hotkey')}
          >
            快捷键
          </button>
          <button
            class="settings-tab"
            classList={{ active: tab() === 'theme' }}
            onClick={() => setTab('theme')}
          >
            外观
          </button>
          <button
            class="settings-tab"
            classList={{ active: tab() === 'plugins' }}
            onClick={() => setTab('plugins')}
          >
            插件
          </button>
          <button
            class="settings-tab"
            classList={{ active: tab() === 'about' }}
            onClick={() => setTab('about')}
          >
            关于
          </button>
        </div>
        <button class="hbtn" onClick={props.onClose} title="关闭">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
        </button>
      </div>

      {/* Content */}
      <div class="settings-panel-body">
        {tab() === 'general' && (
          <div class="general-settings">
            <div class="general-card">
              <div class="general-row">
                <div class="general-copy">
                  <div class="general-title">开机自启</div>
                </div>
                <label class="general-switch" title="开机自启">
                  <input
                    type="checkbox"
                    checked={launchAtStartup()}
                    onChange={(e) => void handleLaunchAtStartup(e.currentTarget.checked)}
                  />
                  <i></i>
                </label>
              </div>

              <Show when={startupMsg()}>
                <div class="general-status">{startupMsg()}</div>
              </Show>
            </div>
          </div>
        )}
        {tab() === 'hotkey' && (
          <div>
            <p class="text-xs text-text-secondary mb-1">搜索框</p>
            <HotkeyRecorder
              initialHotkey={props.currentHotkey}
              onSave={props.onSaveHotkey}
              onClose={() => {}}
              embedded
            />
            <p class="text-xs text-text-secondary mt-4 mb-1">AI 网页快开</p>
            <HotkeyRecorder
              initialHotkey={props.aiWebHotkey}
              onSave={props.onSaveAiWebHotkey}
              onClose={() => {}}
              embedded
            />
          </div>
        )}
        {tab() === 'theme' && (
          <div>
            <div class="appearance-opacity">
              <div class="appearance-opacity-head">
                <span>窗口不透明度</span>
                <span class="appearance-opacity-value">{Math.round(glassOpacity() * 100)}%</span>
              </div>
              <input
                class="appearance-slider"
                type="range"
                min={Math.round(MIN_GLASS_OPACITY * 100)}
                max={100}
                step={1}
                value={Math.round(glassOpacity() * 100)}
                onInput={(e) => handleOpacityInput(Number(e.currentTarget.value))}
                onChange={handleOpacityCommit}
              />
            </div>
            <ThemePicker
              accentColor={props.accentColor}
              surfaceColor={null}
              mode={props.themeMode}
              onSave={props.onSaveTheme}
              onClose={() => {}}
              embedded
            />
          </div>
        )}
        {tab() === 'plugins' && (
          <div style={{'text-align':'center','padding':'16px 0'}}>
            <p style={{'font-size':'13px','margin-bottom':'16px','opacity':'0.7'}}>从 .zip 文件导入插件</p>
            <button class="hotkey-recorder-btn" onClick={handleImport} style={{'min-width':'160px','padding':'10px 20px'}}>
              📦 选择插件包
            </button>
            {importStatus() && (
              <p style={{'font-size':'12px','margin-top':'12px','opacity':'0.7','color':importStatus().startsWith('✓')?'#22c55e':'#fca5a5'}}>
                {importStatus()}
              </p>
            )}
          </div>
        )}
        {tab() === 'about' && (
          <div class="about-panel">
            <div class="about-brand">
              <span class="about-name">VibeKit</span>
              <span class="about-version">v{updateState()?.currentVersion ?? '—'}</span>
            </div>

            <div class="about-update-card">
              <div class="about-row">
                <span class="about-label">版本更新</span>
                <label class="about-switch">
                  <input
                    type="checkbox"
                    checked={updateState()?.enabled ?? true}
                    onChange={(e) => void handleToggleUpdate(e.currentTarget.checked)}
                  />
                  <span>启动时检查</span>
                </label>
              </div>

              <Show when={updateState()?.available} fallback={
                <p class="about-hint">当前已是最新版本</p>
              }>
                <div class="about-new-version">
                  <span class="about-badge">新版本</span>
                  <span class="about-latest">v{updateState()?.latest?.version}</span>
                </div>
                <Show when={updateState()?.latest?.notes}>
                  <pre class="about-notes">{updateState()?.latest?.notes}</pre>
                </Show>
              </Show>

              <div class="about-actions">
                <button class="hotkey-recorder-btn" onClick={handleCheckUpdate} disabled={updateState()?.checking}>
                  {updateState()?.checking ? '检查中…' : '检查更新'}
                </button>
                <Show when={updateState()?.available}>
                  <button class="hotkey-recorder-btn" onClick={handleOpenRelease}>
                    前往下载
                  </button>
                </Show>
              </div>

              <p class="about-check-time">上次检查：{formatCheckTime(updateState()?.lastCheckAt ?? null)}</p>
              <Show when={updateMsg()}>
                <p class="about-msg">{updateMsg()}</p>
              </Show>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
