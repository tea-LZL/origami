// Regression check for the Electron tray/background lifecycle.
// Runs main.cjs against a mocked Electron API so it needs no display or
// sidecar binary.
const assert = require('assert');
const EventEmitter = require('events');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'origami-shell-check-'));
const windows = [];
const trays = [];
let quitCalls = 0;
let relaunchCalls = 0;
let exitCode = null;
const ipcHandlers = new Map();
const ipcMainOnHandlers = new Map();
const ipcRendererSent = [];
const exposed = {};
let updateStateForwarder = null;
let sidecarEventForwarder = null;
let childInstance = null;
const webContentsSent = [];

class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.destroyed = false;
        this.visible = true;
        this.minimized = false;
        this.focused = false;
        this.webContents = new EventEmitter();
        this.webContents.id = windows.length + 1;
        this.webContents.setWindowOpenHandler = () => {};
        this.webContents.insertCSS = () => Promise.resolve();
        this.webContents.executeJavaScript = () => Promise.resolve('{}');
        this.webContents.capturePage = () =>
            Promise.resolve({ toPNG: () => Buffer.alloc(0) });
        this.webContents.send = (channel, payload) => {
            webContentsSent.push({ channel, payload });
        };
        windows.push(this);
    }
    loadURL(url) {
        this.loadedUrl = url;
    }
    setIcon(icon) {
        this.icon = icon;
    }
    isDestroyed() {
        return this.destroyed;
    }
    isMinimized() {
        return this.minimized;
    }
    restore() {
        this.minimized = false;
    }
    show() {
        this.visible = true;
    }
    hide() {
        this.visible = false;
    }
    focus() {
        this.focused = true;
    }
    maximize() {
        this.maximized = true;
    }
}

class FakeTray extends EventEmitter {
    constructor(icon) {
        super();
        this.icon = icon;
        this.contextMenu = null;
        trays.push(this);
    }
    setToolTip(tooltip) {
        this.tooltip = tooltip;
    }
    setContextMenu(menu) {
        this.contextMenu = menu;
    }
    setImage(icon) {
        this.icon = icon;
    }
}

const app = new EventEmitter();
app.setName = () => {};
app.getVersion = () => '0.12.2';
app.getAppPath = () => path.join(__dirname, '..');
app.getPath = (name) => {
    const dir = path.join(tempHome, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
};
app.whenReady = () => Promise.resolve();
app.quit = () => {
    quitCalls += 1;
    app.emit('before-quit');
};
app.relaunch = () => {
    relaunchCalls += 1;
};
app.exit = (code) => {
    exitCode = code;
};

const nativeTheme = new EventEmitter();
nativeTheme.shouldUseDarkColors = false;

const electronMock = {
    app,
    BrowserWindow: FakeBrowserWindow,
    Tray: FakeTray,
    contextBridge: {
        exposeInMainWorld(name, api) {
            exposed[name] = api;
        },
    },
    ipcRenderer: {
        invoke: () => Promise.resolve(),
        send(channel, ...args) {
            ipcRendererSent.push({ channel, args });
        },
        on(channel, handler) {
            if (channel === 'origami:update-state') updateStateForwarder = handler;
            if (channel === 'origami:sidecar-event') sidecarEventForwarder = handler;
        },
        removeListener() {},
    },
    Menu: {
        buildFromTemplate(template) {
            return { template };
        },
    },
    ipcMain: {
        handle(channel, handler) {
            ipcHandlers.set(channel, handler);
        },
        on(channel, handler) {
            ipcMainOnHandlers.set(channel, handler);
        },
    },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    net: { fetch: () => Promise.reject(new Error('network unavailable in check')) },
    session: {
        defaultSession: {
            clearCache: () => Promise.resolve(),
            webRequest: { onBeforeRequest() {} },
        },
    },
    clipboard: { readText: () => '', writeText() {} },
    shell: { openExternal: () => Promise.resolve() },
    nativeTheme,
    nativeImage: {
        createFromBuffer: () => ({ isEmpty: () => true }),
        createFromBitmap: () => ({ toPNG: () => Buffer.alloc(0) }),
    },
};

function fakeSpawn() {
    const child = new EventEmitter();
    child.stdin = { destroyed: false, write() {}, end() {} };
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.killed = false;
    child.kill = () => {
        child.killed = true;
    };
    childInstance = child;
    return child;
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronMock;
    if (request === 'child_process') return { spawn: fakeSpawn };
    return originalLoad.call(this, request, parent, isMain);
};

async function run() {
    require(path.join(__dirname, 'main.cjs'));
    require(path.join(__dirname, 'preload.cjs'));
    await new Promise((resolve) => setImmediate(resolve));

    const shellBridge = exposed.__ORIGAMI_SHELL__;
    assert.ok(shellBridge && typeof shellBridge.onUpdateState === 'function');
    let updateEvents = 0;
    const unsubscribe = shellBridge.onUpdateState(() => {
        updateEvents += 1;
    });
    assert.strictEqual(typeof unsubscribe, 'function', 'onUpdateState must return an unsubscribe function');
    assert.ok(updateStateForwarder, 'preload must register an update state IPC listener');
    updateStateForwarder(null, { status: 'available' });
    assert.strictEqual(updateEvents, 1);
    unsubscribe();
    updateStateForwarder(null, { status: 'installed' });
    assert.strictEqual(updateEvents, 1, 'unsubscribed update listener must not be called');

    assert.ok(sidecarEventForwarder, 'preload must register a sidecar event listener at load');
    const bufferedPreloadEvent = { type: 'resync' };
    sidecarEventForwarder(null, { event: 'sync-event', payload: bufferedPreloadEvent });
    assert.strictEqual(typeof shellBridge.onSidecarEvent, 'function', 'preload must expose onSidecarEvent');
    const sidecarReceived = [];
    const unsubscribeSidecar = shellBridge.onSidecarEvent((event) => sidecarReceived.push(event));
    assert.strictEqual(typeof unsubscribeSidecar, 'function');
    assert.deepStrictEqual(sidecarReceived, [bufferedPreloadEvent], 'preload must flush events queued before subscribe');

    // Events produced after createWindow but before the renderer-ready
    // handshake must be buffered until preload confirms its listener exists.
    const earlyPayload = {
        type: 'newEnvelope',
        accountId: 'acc-ready',
        folder: 'INBOX',
        envelope: { id: 'env-ready', subject: 'Buffered' },
    };
    webContentsSent.length = 0;
    childInstance.stdout.emit(
        'data',
        JSON.stringify({ event: 'sync-event', payload: earlyPayload }) + '\n',
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(
        webContentsSent.filter((item) => item.channel === 'origami:sidecar-event').length,
        0,
        'events before renderer-ready must not be forwarded and dropped',
    );
    const readyHandler = ipcMainOnHandlers.get('origami:sidecar-ready');
    assert.ok(readyHandler, 'main must register the renderer-ready handshake');
    readyHandler({ sender: windows[0].webContents });
    assert.deepStrictEqual(
        webContentsSent.find((item) => item.channel === 'origami:sidecar-event')?.payload,
        { event: 'sync-event', payload: earlyPayload },
    );

    // Buffer overflow during load must produce a synthetic resync ahead of
    // the retained tail instead of silently dropping the oldest updates.
    windows[0].webContents.emit('did-start-loading');
    webContentsSent.length = 0;
    for (let index = 0; index < 201; index += 1) {
        childInstance.stdout.emit(
            'data',
            JSON.stringify({
                event: 'sync-event',
                payload: { type: 'newEnvelope', accountId: 'acc-overflow', index },
            }) + '\n',
        );
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(webContentsSent.length, 0);
    readyHandler({ sender: windows[0].webContents });
    assert.strictEqual(webContentsSent[0]?.payload?.event, 'sync-event');
    assert.deepStrictEqual(webContentsSent[0]?.payload?.payload, { type: 'resync' });
    assert.strictEqual(webContentsSent.length, 201, 'resync plus 200 retained events');

    webContentsSent.length = 0;
    const syncPayload = {
        type: 'newEnvelope',
        accountId: 'acc-1',
        folder: 'INBOX',
        envelope: { id: 'env-1', subject: 'Hello' },
    };
    childInstance.stdout.emit(
        'data',
        JSON.stringify({ event: 'sync-event', payload: syncPayload }) + '\n',
    );
    await new Promise((resolve) => setImmediate(resolve));
    const forwarded = webContentsSent.find((item) => item.channel === 'origami:sidecar-event');
    assert.deepStrictEqual(forwarded?.payload, { event: 'sync-event', payload: syncPayload });
    sidecarReceived.length = 0;
    sidecarEventForwarder(null, { event: 'sync-event', payload: syncPayload });
    assert.deepStrictEqual(sidecarReceived, [syncPayload]);
    unsubscribeSidecar();
    sidecarEventForwarder(null, { event: 'sync-event', payload: syncPayload });
    assert.strictEqual(sidecarReceived.length, 1, 'unsubscribed sidecar listener must not be called');

    // Preload buffer overflow must also emit a synthetic resync before the
    // retained tail when the renderer has not subscribed yet.
    for (let index = 0; index < 201; index += 1) {
        sidecarEventForwarder(null, {
            event: 'sync-event',
            payload: { type: 'newEnvelope', accountId: 'acc-preload-overflow', index },
        });
    }
    const overflowReceived = [];
    const unsubscribeOverflow = shellBridge.onSidecarEvent((event) =>
        overflowReceived.push(event)
    );
    assert.strictEqual(overflowReceived.length, 201, 'preload resync plus 200 retained events');
    assert.deepStrictEqual(overflowReceived[0], { type: 'resync' });
    unsubscribeOverflow();

    const mainSource = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
    const localRequires = [
        ...mainSource.matchAll(/^const .*? = require\('\.\/([^']+\.cjs)'\);/gm),
    ].map((match) => match[1]);
    const pkgbuild = fs.readFileSync(path.join(__dirname, '..', 'packaging', 'arch', 'PKGBUILD'), 'utf8');
    const shellPackage = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    for (const file of localRequires) {
        assert.ok(
            pkgbuild.includes(`shell/${file}`),
            `packaging/arch/PKGBUILD must install shell/${file}`,
        );
        assert.ok(
            Array.isArray(shellPackage.build?.files) && shellPackage.build.files.includes(file),
            `shell/package.json build.files must include ${file}`,
        );
    }

    for (const channel of [
        'origami:update-get-state',
        'origami:update-check',
        'origami:update-install',
        'origami:update-dismiss',
        'origami:update-restart',
    ]) {
        assert.ok(ipcHandlers.has(channel), `missing update IPC handler ${channel}`);
    }
    await ipcHandlers.get('origami:update-restart')();
    assert.strictEqual(relaunchCalls, 1, 'restart must relaunch');
    assert.strictEqual(exitCode, 0, 'restart must exit with code 0');

    assert.strictEqual(trays.length, 1, 'expected one tray icon');
    const tray = trays[0];
    const desktopEntry = path.join(
        app.getPath('home'),
        '.local',
        'share',
        'applications',
        'origami.desktop',
    );
    const desktopIconPath = (mode) =>
        path.join(app.getPath('home'), '.local', 'share', 'origami', 'desktop-icons', `origami-${mode}.png`);
    assert.ok(fs.existsSync(tray.icon), `tray icon must exist: ${tray.icon}`);
    assert.strictEqual(path.basename(tray.icon), 'origami-icon-light.png');
    assert.ok(fs.existsSync(desktopEntry), 'startup must create a desktop entry');
    assert.match(fs.readFileSync(desktopEntry, 'utf8'), new RegExp(`^Icon=${desktopIconPath('light')}$`, 'm'));

    nativeTheme.shouldUseDarkColors = true;
    nativeTheme.emit('updated');
    assert.strictEqual(path.basename(tray.icon), 'origami-icon-dark.png');
    assert.match(fs.readFileSync(desktopEntry, 'utf8'), new RegExp(`^Icon=${desktopIconPath('dark')}$`, 'm'));

    await ipcHandlers.get('origami:set-desktop-icon')({}, 'light');
    assert.strictEqual(path.basename(tray.icon), 'origami-icon-light.png');
    assert.match(fs.readFileSync(desktopEntry, 'utf8'), new RegExp(`^Icon=${desktopIconPath('light')}$`, 'm'));
    nativeTheme.shouldUseDarkColors = false;
    nativeTheme.emit('updated');
    assert.strictEqual(path.basename(tray.icon), 'origami-icon-light.png', 'saved icon choice must win over theme');

    // A repo dev checkout must not create or rewrite the user's desktop entry.
    const savedDesktopEntry = fs.readFileSync(desktopEntry, 'utf8');
    const realGetAppPath = app.getAppPath;
    fs.rmSync(desktopEntry);
    app.getAppPath = () => path.join(__dirname);
    await ipcHandlers.get('origami:set-desktop-icon')({}, 'dark');
    assert.ok(!fs.existsSync(desktopEntry), 'dev checkout must not create a user desktop entry');
    fs.writeFileSync(
        desktopEntry,
        '[Desktop Entry]\nType=Application\nName=Origami\nExec="/usr/lib/electron43/electron" "/home/tea/Projects/Origami/shell" %u\nIcon=/tmp/dev-icon.png\n',
    );
    await ipcHandlers.get('origami:set-desktop-icon')({}, 'dark');
    assert.match(
        fs.readFileSync(desktopEntry, 'utf8'),
        /^Exec="\/usr\/lib\/electron43\/electron" "\/home\/tea\/Projects\/Origami\/shell" %u$/m,
        'dev checkout must not rewrite the user desktop entry',
    );

    // Installing/packaged startup must repair a dev-pointing launcher entry.
    app.getAppPath = realGetAppPath;
    fs.writeFileSync(desktopEntry, savedDesktopEntry.replace(/^Exec=.*$/m, 'Exec="/usr/lib/electron43/electron" "/home/tea/Projects/Origami/shell" %u'));
    await ipcHandlers.get('origami:set-desktop-icon')({}, 'light');
    const repairedEntry = fs.readFileSync(desktopEntry, 'utf8');
    assert.doesNotMatch(repairedEntry, /Projects\/Origami\/shell/, 'packaged startup must repair dev Exec line');
    assert.match(repairedEntry, new RegExp(`^Icon=${desktopIconPath('light')}$`, 'm'));

    // A user-customized launcher Exec must not be overwritten on startup.
    fs.writeFileSync(
        desktopEntry,
        '[Desktop Entry]\nType=Application\nName=Origami\nExec=/usr/bin/env FOO=1 origami %u\nIcon=/tmp/custom-icon.png\n',
    );
    await ipcHandlers.get('origami:set-desktop-icon')({}, 'dark');
    assert.match(
        fs.readFileSync(desktopEntry, 'utf8'),
        /^Exec=\/usr\/bin\/env FOO=1 origami %u$/m,
        'custom launcher Exec must be preserved',
    );

    assert.strictEqual(tray.tooltip, 'Origami');
    assert.ok(tray.contextMenu, 'tray needs a context menu');
    const items = tray.contextMenu.template;
    assert.strictEqual(items[0].label, 'Open Origami');
    assert.strictEqual(items[1].type, 'separator');
    assert.strictEqual(items[2].label, 'Quit Origami');

    assert.strictEqual(windows.length, 1, 'expected one window');
    const win = windows[0];

    // Closing the window hides it instead of quitting.
    let prevented = false;
    win.emit('close', {
        preventDefault() {
            prevented = true;
        },
    });
    assert.strictEqual(prevented, true, 'close should be prevented');
    assert.strictEqual(win.visible, false, 'close should hide the window');
    assert.strictEqual(win.destroyed, false, 'window must stay alive in background');
    assert.strictEqual(quitCalls, 0, 'closing the window must not quit');

    // Left-clicking the tray restores the hidden window.
    tray.emit('click');
    assert.strictEqual(win.visible, true, 'tray click should show the window');
    assert.strictEqual(win.focused, true, 'tray click should focus the window');

    // "Open Origami" restores and unminimizes the window.
    win.hide();
    win.minimized = true;
    items[0].click();
    assert.strictEqual(win.visible, true, 'Open Origami should show the window');
    assert.strictEqual(win.minimized, false, 'Open Origami should unminimize');

    // If the window was destroyed, Open Origami recreates it.
    win.destroyed = true;
    itemClick(items[0]);
    assert.strictEqual(windows.length, 2, 'Open Origami should recreate a missing window');
    const recreated = windows[1];
    assert.strictEqual(recreated.visible, true);
    assert.strictEqual(recreated.focused, true);

    // Closing all windows must not quit the tray app.
    app.emit('window-all-closed');
    assert.strictEqual(quitCalls, 0, 'window-all-closed must not quit while in tray');

    // "Quit Origami" exits and stops the sidecar.
    items[2].click();
    assert.strictEqual(quitCalls, 1, 'Quit Origami should call app.quit');
    assert.ok(childInstance && childInstance.killed, 'quitting should stop the sidecar');

    // Once quitting, the window close event is no longer intercepted.
    let quitPrevented = false;
    recreated.emit('close', {
        preventDefault() {
            quitPrevented = true;
        },
    });
    assert.strictEqual(quitPrevented, false, 'quit must allow the window to close');

    console.log('tray lifecycle check passed');
}

function itemClick(item) {
    item.click();
}

run()
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    })
    .finally(() => {
        Module._load = originalLoad;
        fs.rmSync(tempHome, { recursive: true, force: true });
    });
