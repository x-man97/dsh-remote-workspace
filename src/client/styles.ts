const CSS = `
.drw-root {
  --drw-bg: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #ffffff));
  --drw-soft: var(--dsw-alias-bg-layer-2, #f5f6f8);
  --drw-text: var(--dsw-alias-label-primary, #18202c);
  --drw-muted: var(--dsw-alias-label-secondary, #667085);
  --drw-border: var(--dsw-alias-border-l3, #e4e7ee);
  --drw-accent: #4f6bdb;
  --drw-accent-soft: color-mix(in srgb, var(--drw-accent) 12%, transparent);
  --drw-danger: #d34a4a;
  --drw-ok: #1f9d63;
  --drw-warn: #c98a1b;
  box-sizing: border-box;
  color: var(--drw-text);
  font: 14px/1.55 var(--dsh-font-family-content, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  height: 100%;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  padding: calc(22px + var(--dsh-frame-top-clearance, 0px)) 28px 0 max(28px, var(--dsh-frame-leading-clearance, 0px));
}
.drw-body { flex: 1 1 auto; min-height: 0; overflow: hidden; display: flex; flex-direction: column; padding-top: 2px; }
.drw-page { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.drw-page-ops { flex: none; }
.drw-page-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; padding: 2px 2px 32px 0; }
.drw-root *, .drw-root *::before, .drw-root *::after { box-sizing: border-box; }
.drw-root h1, .drw-root h2, .drw-root h3, .drw-root p { margin: 0; }
.drw-root button, .drw-root input, .drw-root select { font: inherit; color: inherit; }
.drw-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 18px; margin-bottom: 14px; }
.drw-title { font-size: 26px; font-weight: 650; letter-spacing: -0.01em; }
.drw-subtitle { margin-top: 4px; color: var(--drw-muted); font-size: 13px; }
.drw-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--drw-border); margin-bottom: 18px; }
.drw-tab { border: none; background: transparent; padding: 9px 14px; border-radius: 8px 8px 0 0; cursor: pointer; color: var(--drw-muted); font-weight: 550; position: relative; }
.drw-tab:hover { color: var(--drw-text); }
.drw-tab[data-active="true"] { color: var(--drw-text); }
.drw-tab[data-active="true"]::after { content: ""; position: absolute; left: 10px; right: 10px; bottom: -1px; height: 2px; background: var(--drw-accent); border-radius: 2px; }
.drw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 1px solid var(--drw-border); background: var(--drw-bg); color: var(--drw-text); padding: 6px 12px; min-height: 32px; border-radius: 8px; cursor: pointer; font-size: 13px; font-weight: 520; white-space: nowrap; }
.drw-btn:hover:not(:disabled) { background: var(--drw-soft); }
.drw-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.drw-btn-primary { background: var(--drw-accent); border-color: var(--drw-accent); color: #fff; }
.drw-btn-primary:hover:not(:disabled) { background: color-mix(in srgb, var(--drw-accent) 88%, #000); }
.drw-btn-danger { color: var(--drw-danger); }
.drw-btn-sm { padding: 3px 9px; min-height: 26px; font-size: 12px; border-radius: 7px; }
.drw-btn-ghost { border-color: transparent; background: transparent; }
.drw-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 14px; }
.drw-panel { border: 1px solid var(--drw-border); background: var(--drw-bg); border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; }
.drw-panel-title { font-size: 15px; font-weight: 620; margin-bottom: 10px; display: flex; align-items: center; gap: 8px; }
.drw-hint { color: var(--drw-muted); font-size: 12.5px; }
.drw-warnish { color: var(--drw-warn); font-size: 12.5px; }
.drw-card { position: relative; border: 1px solid var(--drw-border); background: var(--drw-bg); border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
.drw-card-dragging { opacity: 0.55; }
.drw-card-drop-before::before, .drw-card-drop-after::after { content: ''; position: absolute; left: 10px; right: 10px; height: 3px; border-radius: 2px; background: var(--drw-accent); pointer-events: none; }
.drw-card-drop-before::before { top: -8px; }
.drw-card-drop-after::after { bottom: -8px; }
.drw-card-head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; flex-wrap: wrap; }
.drw-card-title { font-size: 15px; font-weight: 620; display: flex; align-items: center; gap: 8px; }
.drw-drag-handle { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 18px; height: 24px; margin-right: -2px; border-radius: 5px; color: var(--drw-muted); cursor: grab; outline: none; }
.drw-drag-handle:hover, .drw-drag-handle:focus-visible { color: var(--drw-accent); background: var(--drw-soft); }
.drw-drag-handle:active { cursor: grabbing; }
.drw-card-meta { color: var(--drw-muted); font-size: 12.5px; margin-top: 3px; word-break: break-all; }
.drw-card-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.drw-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #9aa3b2; flex: none; }
.drw-dot[data-state="connected"] { background: var(--drw-ok); }
.drw-dot[data-state="failed"] { background: var(--drw-danger); }
.drw-dot[data-state="checking"], .drw-dot[data-state="provisioning"], .drw-dot[data-state="starting"], .drw-dot[data-state="tunnelling"] { background: var(--drw-warn); animation: drw-pulse 1.2s ease-in-out infinite; }
@keyframes drw-pulse { 50% { opacity: 0.35; } }
.drw-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 560; background: var(--drw-soft); color: var(--drw-muted); white-space: nowrap; }
.drw-badge[data-tone="ok"] { background: color-mix(in srgb, var(--drw-ok) 14%, transparent); color: var(--drw-ok); }
.drw-badge[data-tone="warn"] { background: color-mix(in srgb, var(--drw-warn) 16%, transparent); color: var(--drw-warn); }
.drw-badge[data-tone="danger"] { background: color-mix(in srgb, var(--drw-danger) 14%, transparent); color: var(--drw-danger); }
.drw-badge[data-tone="accent"] { background: var(--drw-accent-soft); color: var(--drw-accent); }
.drw-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.drw-table th { text-align: left; font-weight: 560; color: var(--drw-muted); font-size: 12px; padding: 8px 10px; border-bottom: 1px solid var(--drw-border); white-space: nowrap; }
.drw-table td { padding: 10px; border-bottom: 1px solid var(--drw-border); vertical-align: top; }
.drw-table tr:last-child td { border-bottom: none; }
.drw-table input[type="checkbox"] { width: 15px; height: 15px; accent-color: var(--drw-accent); cursor: pointer; }
.drw-table input[type="checkbox"]:disabled { cursor: not-allowed; opacity: 0.45; }
.drw-plugin-name { font-weight: 600; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.drw-plugin-desc { color: var(--drw-muted); font-size: 12px; margin-top: 2px; max-width: 520px; }
.drw-mono { font-family: var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
.drw-row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.drw-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
.drw-env-row { display: flex; align-items: center; gap: 6px; }
.drw-env-row .drw-input { flex: 1 1 0; min-width: 0; }
.drw-field label { font-size: 12.5px; color: var(--drw-muted); font-weight: 550; }
.drw-input, .drw-select { border: 1px solid var(--drw-border); background: var(--drw-bg); border-radius: 8px; padding: 7px 10px; min-height: 34px; color: var(--drw-text); width: 100%; }
.drw-input:focus, .drw-select:focus { outline: 2px solid var(--drw-accent-soft); border-color: var(--drw-accent); }
.drw-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 14px; }
.drw-empty { padding: 26px 18px; text-align: center; color: var(--drw-muted); border: 1px dashed var(--drw-border); border-radius: 12px; }
.drw-modal-mask { position: fixed; inset: 0; background: rgba(10, 14, 24, 0.42); display: flex; align-items: center; justify-content: center; z-index: 4000; padding: 18px; }
.drw-modal { background: var(--drw-bg); color: var(--drw-text); border-radius: 14px; border: 1px solid var(--drw-border); width: min(780px, 100%); max-height: min(86vh, 820px); display: flex; flex-direction: column; box-shadow: 0 24px 80px rgba(10, 14, 24, 0.3); }
.drw-modal-head { display: flex; justify-content: space-between; align-items: center; padding: 16px 20px; border-bottom: 1px solid var(--drw-border); }
.drw-modal-title { font-size: 17px; font-weight: 640; }
.drw-modal-body { padding: 16px 20px; overflow: auto; min-height: 0; }
.drw-modal-foot { padding: 12px 20px; border-top: 1px solid var(--drw-border); display: flex; justify-content: flex-end; gap: 8px; align-items: center; flex-wrap: wrap; }
.drw-advanced { margin: 2px 0 6px; }
.drw-advanced > summary { cursor: pointer; color: var(--drw-muted); font-size: 12.5px; font-weight: 550; padding: 4px 0; user-select: none; }
.drw-advanced > summary:hover { color: var(--drw-text); }
.drw-advanced[open] > summary { margin-bottom: 2px; }
.drw-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-size: 13px; }
.drw-check input { width: 15px; height: 15px; accent-color: var(--drw-accent); }
.drw-kv { display: flex; gap: 8px; align-items: baseline; font-size: 13px; margin: 3px 0; }
.drw-kv-k { color: var(--drw-muted); min-width: 84px; font-size: 12.5px; }
.drw-pre { background: var(--drw-soft); border-radius: 8px; padding: 10px 12px; overflow: auto; font-family: var(--dsh-font-family-code, ui-monospace, monospace); font-size: 11.5px; line-height: 1.5; max-height: 180px; margin: 6px 0 0; white-space: pre; }
.drw-step { display: flex; gap: 8px; align-items: flex-start; padding: 4px 0; font-size: 13px; }
.drw-step-icon { width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--drw-border); flex: none; margin-top: 1px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; }
.drw-step[data-state="running"] .drw-step-icon { border-color: var(--drw-warn); border-top-color: transparent; animation: drw-spin 0.8s linear infinite; }
.drw-step[data-state="done"] .drw-step-icon { border-color: var(--drw-ok); background: var(--drw-ok); color: #fff; }
.drw-step[data-state="error"] .drw-step-icon { border-color: var(--drw-danger); background: var(--drw-danger); color: #fff; }
@keyframes drw-spin { to { transform: rotate(360deg); } }
.drw-logs-layout { display: grid; grid-template-columns: minmax(220px, 280px) minmax(0, 1fr); gap: 14px; align-items: start; }
.drw-log-list { display: flex; flex-direction: column; gap: 6px; }
.drw-log-item-wrap { position: relative; display: flex; }
.drw-log-item { flex: 1; min-width: 0; text-align: left; border: 1px solid var(--drw-border); background: var(--drw-bg); color: var(--drw-text); border-radius: 10px; padding: 9px 34px 9px 11px; cursor: pointer; display: flex; flex-direction: column; gap: 6px; font: inherit; }
.drw-log-item:hover { background: var(--drw-soft); }
.drw-log-item[data-active="true"] { border-color: var(--drw-accent); background: var(--drw-accent-soft); }
.drw-log-item-del { position: absolute; top: 5px; right: 5px; width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; border: none; background: transparent; color: var(--drw-muted); border-radius: 6px; cursor: pointer; font-size: 14px; line-height: 1; }
.drw-log-item-del:hover { background: color-mix(in srgb, var(--drw-danger) 14%, transparent); color: var(--drw-danger); }
.drw-log-item-title { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.drw-log-item-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--drw-muted); font-size: 11.5px; }
.drw-log-detail { margin-bottom: 0; }
@media (max-width: 900px) { .drw-logs-layout { grid-template-columns: 1fr; } }
html { --drw-shell-h: max(36px, var(--dsh-frame-top-clearance, 0px)); }
/* Windows desktop: the AppFrame already pads its own 40px caption band (and its drag strip stays there);
   shifting #root too would move that native drag region down onto the remote webview and swallow clicks. */
html:not([data-windows-titlebar]) body.drw-has-shell #root { padding-top: var(--drw-shell-h); box-sizing: border-box; }
.drw-shell-bar { position: fixed; top: 0; left: 0; right: 0; height: var(--drw-shell-h); z-index: 3210; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 12px; background: var(--dsw-alias-bg-layer-2, #f1f2f5); border-bottom: 1px solid var(--dsw-alias-border-l3, #dfe2e8); color: var(--dsw-alias-label-primary, #18202c); font: 12.5px/1 var(--dsh-font-family-content, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif); box-sizing: border-box; -webkit-app-region: drag; }
html[data-platform="darwin"] .drw-shell-bar { padding-left: 96px; }
html[data-platform="darwin"][data-fullscreen] .drw-shell-bar { padding-left: 12px; }
/* Windows: the tab bar starts after the measured native caption controls (sidebar toggle, collapsed
   New Session button, menubar) instead of covering them with the full-width opaque drag strip. */
html[data-windows-titlebar] .drw-shell-bar { left: var(--drw-shell-lead, 12px); padding-left: 0; padding-right: 140px; }
html[data-windows-titlebar][data-fullscreen] .drw-shell-bar { left: var(--drw-shell-lead, 12px); padding-left: 0; padding-right: 10px; }
/* macOS hiddenInset: DSH chrome marks its draggable rows (sidebar logo row, conversation header, top strip)
   with data-window-drag. Native drag regions keep hit-testing even when the remote overlay covers them, so
   they swallow clicks over the top of the webview (remote sidebar DeepSeek logo, collapse toggle). Disable
   them while the overlay is open and keep only the shell bar draggable. */
body.drw-overlay-open [data-window-drag] { -webkit-app-region: no-drag !important; }
.drw-shell-bar button { font: inherit; color: inherit; -webkit-app-region: no-drag; }
/* The strip stays a native drag region (move window, double-click maximize/restore); only the tabs themselves opt out. */
.drw-shell-tabs { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; height: 100%; overflow-x: auto; overflow-y: hidden; }
.drw-shell-tab { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary, #667085); border-radius: 8px; cursor: pointer; white-space: nowrap; font-size: 12.5px; line-height: 1; -webkit-app-region: no-drag; }
.drw-shell-tab:hover { color: var(--dsw-alias-label-primary, #18202c); background: color-mix(in srgb, var(--dsw-alias-bg-layer-1, #fff) 55%, transparent); }
.drw-shell-tab[data-active="true"] { background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #18202c); border-color: var(--dsw-alias-border-l3, #dfe2e8); font-weight: 600; }
.drw-shell-tab-x { border: none; background: transparent; color: inherit; cursor: pointer; padding: 0 2px; border-radius: 4px; opacity: 0.7; font-size: 13px; line-height: 1; }
.drw-shell-tab-x:hover { opacity: 1; background: color-mix(in srgb, currentColor 14%, transparent); }
.drw-shell-actions { display: flex; gap: 6px; flex: none; align-items: center; -webkit-app-region: no-drag; }
.drw-shell-btn { border: 1px solid var(--dsw-alias-border-l3, #dfe2e8); background: var(--dsw-alias-bg-layer-1, #fff); color: var(--dsw-alias-label-primary, #18202c); border-radius: 8px; height: 26px; padding: 0 10px; font-size: 12px; cursor: pointer; white-space: nowrap; }
.drw-shell-btn:hover { background: var(--dsw-alias-bg-layer-2, #f1f2f5); }
.drw-shell-btn-danger { color: #d34a4a; }
.drw-overlay-body { position: fixed; top: var(--drw-shell-h, 36px); left: 0; right: 0; bottom: 0; z-index: 3000; background: #0e1116; display: flex; }
.drw-overlay-view { position: absolute; inset: 0; display: flex; }
.drw-overlay-view webview { flex: 1; width: 100%; height: 100%; border: none; }
.drw-overlay-status { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #aab4c5; font-size: 13px; flex-direction: column; gap: 8px; pointer-events: none; text-align: center; padding: 20px; }
.drw-toast { position: fixed; left: 50%; bottom: 30px; transform: translateX(-50%); background: #18202c; color: #fff; padding: 9px 16px; border-radius: 10px; z-index: 5000; font-size: 13px; max-width: min(640px, 86vw); box-shadow: 0 10px 30px rgba(0,0,0,0.25); }
.drw-list { display: flex; flex-direction: column; gap: 6px; }
.drw-file-row { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; padding: 3px 0; border-bottom: 1px dashed var(--drw-border); }
.drw-file-row:last-child { border-bottom: none; }
.drw-settings { max-width: 760px; }
.drw-settings-actions { display: flex; align-items: center; justify-content: flex-start; gap: 10px; flex-wrap: wrap; padding-bottom: 12px; }
.drw-settings .drw-panel { padding: 18px 20px; }
.drw-warnbox { border: 1px solid color-mix(in srgb, var(--drw-warn) 45%, var(--drw-border)); background: color-mix(in srgb, var(--drw-warn) 9%, transparent); color: var(--drw-text); border-radius: 10px; padding: 10px 12px; font-size: 12.5px; margin-bottom: 12px; }
.drw-errorbox { border: 1px solid color-mix(in srgb, var(--drw-danger) 45%, var(--drw-border)); background: color-mix(in srgb, var(--drw-danger) 9%, transparent); border-radius: 10px; padding: 10px 12px; font-size: 12.5px; margin-bottom: 12px; }
`

let styleEl: HTMLStyleElement | undefined

export function installStyles(): () => void {
  if (styleEl === undefined) {
    styleEl = document.createElement('style')
    styleEl.setAttribute('data-plugin', 'dsh-remote-workspace')
    styleEl.textContent = CSS
    document.head.appendChild(styleEl)
  }
  return () => {
    if (styleEl !== undefined) {
      styleEl.remove()
      styleEl = undefined
    }
  }
}
