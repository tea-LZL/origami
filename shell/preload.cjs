const { contextBridge, ipcRenderer } = require('electron');

// The lifted Proton frontend's Origami adapter (origami/adapter.ts)
// looks for Tauri's invoke surface; expose the same shape backed by
// IPC to the Rust sidecar.
contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
    invoke: (cmd, args) => ipcRenderer.invoke('origami:invoke', cmd, args ?? {}),
});

const updateStateListeners = new Set();
let updateStateForwarder = null;
const sidecarEventListeners = new Set();
let sidecarEventForwarder = null;
const pendingSidecarMessages = [];
let pendingSidecarResync = false;

function ensureUpdateStateForwarder() {
    if (updateStateForwarder) return;
    updateStateForwarder = (_event, state) => {
        for (const listener of [...updateStateListeners]) {
            try {
                listener(state);
            } catch {
                // a renderer listener must not break update notifications
            }
        }
    };
    ipcRenderer.on('origami:update-state', updateStateForwarder);
}

function sidecarPayload(message) {
    return message && typeof message === 'object' && message.event
        ? message.payload
        : message;
}

function dispatchSidecarPayload(payload) {
    for (const listener of [...sidecarEventListeners]) {
        try {
            listener(payload);
        } catch {
            // a renderer listener must not break sidecar event delivery
        }
    }
}

function flushPendingSidecarMessages() {
    if (sidecarEventListeners.size === 0) return;
    if (pendingSidecarMessages.length === 0 && !pendingSidecarResync) return;
    const queued = pendingSidecarMessages.splice(0);
    if (pendingSidecarResync) {
        pendingSidecarResync = false;
        dispatchSidecarPayload({ type: 'resync' });
    }
    for (const message of queued) {
        dispatchSidecarPayload(sidecarPayload(message));
    }
}

function ensureSidecarEventForwarder() {
    if (sidecarEventForwarder) return;
    sidecarEventForwarder = (_event, message) => {
        if (sidecarEventListeners.size === 0) {
            if (pendingSidecarMessages.length >= 200) {
                pendingSidecarMessages.shift();
                pendingSidecarResync = true;
            }
            pendingSidecarMessages.push(message);
            return;
        }
        dispatchSidecarPayload(sidecarPayload(message));
    };
    ipcRenderer.on('origami:sidecar-event', sidecarEventForwarder);
}

// Small Electron shell helpers the renderer can rely on regardless of
// browser permission prompts (e.g. copying account emails).
contextBridge.exposeInMainWorld('__ORIGAMI_SHELL__', {
    copyText: (text) => ipcRenderer.invoke('origami:clipboard-write', text),
    openExternal: (url) => ipcRenderer.invoke('origami:external-open', String(url ?? '')),
    getDesktopIcon: () => ipcRenderer.invoke('origami:get-desktop-icon'),
    setDesktopIcon: (mode) => ipcRenderer.invoke('origami:set-desktop-icon', String(mode ?? 'light')),
    getUpdateState: () => ipcRenderer.invoke('origami:update-get-state'),
    checkForUpdates: (options) => ipcRenderer.invoke('origami:update-check', options ?? {}),
    installUpdate: () => ipcRenderer.invoke('origami:update-install'),
    dismissUpdate: () => ipcRenderer.invoke('origami:update-dismiss'),
    restartApp: () => ipcRenderer.invoke('origami:update-restart'),
    onUpdateState: (listener) => {
        if (typeof listener !== 'function') return () => {};
        ensureUpdateStateForwarder();
        updateStateListeners.add(listener);
        return () => {
            updateStateListeners.delete(listener);
        };
    },
    onSidecarEvent: (listener) => {
        if (typeof listener !== 'function') return () => {};
        ensureSidecarEventForwarder();
        sidecarEventListeners.add(listener);
        flushPendingSidecarMessages();
        return () => {
            sidecarEventListeners.delete(listener);
        };
    },
});

// Register IPC buffering before the renderer can subscribe, then tell main
// the renderer is ready to receive events that were queued during window load.
ensureSidecarEventForwarder();
ipcRenderer.send('origami:sidecar-ready');

// Dev verification (`electron . --e2e`): let the injected driver ask
// the main process for screenshots and clipboard state.
if (process.argv.includes('--e2e') || process.argv.includes('--origami-e2e')) {
    contextBridge.exposeInMainWorld('__ORIGAMI_E2E__', {
        shot: (name) => ipcRenderer.send('origami:e2e-shot', name),
        readClipboard: () => ipcRenderer.invoke('origami:e2e-clipboard-read'),
    });
}
