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
const exposed = {};
let updateStateForwarder = null;
let childInstance = null;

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
        this.webContents.send = () => {};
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
        send() {},
        on(channel, handler) {
            if (channel === 'origami:update-state') updateStateForwarder = handler;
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
        on() {},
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
