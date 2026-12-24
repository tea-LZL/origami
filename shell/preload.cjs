const { contextBridge, ipcRenderer } = require('electron');

// The lifted Proton frontend's Origami adapter (origami/adapter.ts)
// looks for Tauri's invoke surface; expose the same shape backed by
// IPC to the Rust sidecar.
contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
    invoke: (cmd, args) => ipcRenderer.invoke('origami:invoke', cmd, args ?? {}),
});

// Small Electron shell helpers the renderer can rely on regardless of
// browser permission prompts (e.g. copying account emails).
contextBridge.exposeInMainWorld('__ORIGAMI_SHELL__', {
    copyText: (text) => ipcRenderer.invoke('origami:clipboard-write', text),
    openExternal: (url) => ipcRenderer.invoke('origami:external-open', String(url ?? '')),
    getDesktopIcon: () => ipcRenderer.invoke('origami:get-desktop-icon'),
    setDesktopIcon: (mode) => ipcRenderer.invoke('origami:set-desktop-icon', String(mode ?? 'light')),
});

// Dev verification (`electron . --e2e`): let the injected driver ask
// the main process for screenshots and clipboard state.
if (process.argv.includes('--e2e') || process.argv.includes('--origami-e2e')) {
    contextBridge.exposeInMainWorld('__ORIGAMI_E2E__', {
        shot: (name) => ipcRenderer.send('origami:e2e-shot', name),
        readClipboard: () => ipcRenderer.invoke('origami:e2e-clipboard-read'),
    });
}
