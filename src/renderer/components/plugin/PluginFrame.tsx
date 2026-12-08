import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { getCurrentAccent, onThemeChange } from '../../theme';
import { dispatchPluginMethod, loadPluginPermissionContext, type PluginPermissionContext } from '../../pluginBridge';
import MiniDragStrip from '../MiniDragStrip';

interface PluginFrameProps {
  pluginId: string;
}

// Handle postMessage from plugin iframe and route through the Bridge API table
function handlePluginMessage(e: MessageEvent, pluginId: string, permissionContext: PluginPermissionContext | null) {
  const d = e.data;
  if (!d || d.src !== 'vibekit-plugin') return;

  // Handle theme request — send the full theme back to iframe
  if (d.type === 'vibekit-request-theme' && d.pluginId === pluginId) {
    const { accent, glow, surface, glass, mode } = getCurrentAccent();
    (e.source as Window).postMessage({ type: 'vibekit-theme', accent, glow, surface, glass, mode }, '*');
    return;
  }

  if (d.pluginId !== pluginId) return;

  const api = window.vibekitAPI;
  if (!api) return sendError(e.source as Window, d.id, 'API not available');

  (async () => {
    try {
      const result = await dispatchPluginMethod(api, pluginId, d.method, d.params ?? {}, permissionContext);
      (e.source as Window).postMessage({ id: d.id, result, src: 'vibekit-plugin' }, '*');
    } catch (err: unknown) {
      sendError(e.source as Window, d.id, err instanceof Error ? err.message : String(err));
    }
  })();
}

function sendError(target: Window, id: string, message: string) {
  target.postMessage({ id, error: message, src: 'vibekit-plugin' }, '*');
}

export default function PluginFrame(props: PluginFrameProps) {
  let iframeRef!: HTMLIFrameElement;
  let permissionContext: PluginPermissionContext | null = null;
  const [transparentBg, setTransparentBg] = createSignal(false);
  const [hideClose, setHideClose] = createSignal(false);

  // Send theme vars to iframe
  const sendThemeToIframe = () => {
    const { accent, glow, surface, glass, mode } = getCurrentAccent();
    iframeRef.contentWindow?.postMessage({ type: 'vibekit-theme', accent, glow, surface, glass, mode }, '*');
  };

  onMount(() => {
    const handler = (e: MessageEvent) => {
      // Only accept messages from this plugin's iframe.
      if (!iframeRef.contentWindow || e.source !== iframeRef.contentWindow) return;
      handlePluginMessage(e, props.pluginId, permissionContext);
    };
    window.addEventListener('message', handler);

    // Resolve the plugin manifest + permission state once per window instead of
    // on every bridge RPC.
    if (window.vibekitAPI) {
      void loadPluginPermissionContext(window.vibekitAPI, props.pluginId).then((context) => {
        permissionContext = context;
        if (context?.plugin.transparentBackground === true) setTransparentBg(true);
        if (context?.plugin.hideCloseButton === true) setHideClose(true);
      });
    }

    // Listen for theme changes and forward to iframe
    const unsubTheme = onThemeChange(() => {
      sendThemeToIframe();
    });

    // Forward routed push events to this plugin's iframe.
    const unsubEvents = window.vibekitAPI?.onEvent('vibekit:bridge-event', (data: any) => {
      iframeRef.contentWindow?.postMessage({ type: 'vibekit-event', event: data?.event, payload: data?.payload }, '*');
    });

    onCleanup(() => {
      window.removeEventListener('message', handler);
      if (unsubTheme) unsubTheme();
      if (unsubEvents) unsubEvents();
    });
  });

  return (
    <div classList={{ 'mini-window-root': true, 'mini-window-plain': transparentBg() }}>
      <MiniDragStrip />
      <Show when={!hideClose()}>
        <button
          class="plugin-close-btn no-drag"
          onClick={() => window.vibekitAPI?.window.closeCurrent()}
          title="关闭 (Esc)"
          aria-label="关闭"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M18 6 6 18" /><path d="m6 6 12 12" />
          </svg>
        </button>
      </Show>
      <div class="mini-window-body">
        <iframe
          ref={iframeRef}
          class="plugin-iframe"
          src={`app://${encodeURIComponent(props.pluginId)}/view.html`}
          sandbox="allow-scripts allow-forms allow-modals allow-downloads"
        />
      </div>
    </div>
  );
}
