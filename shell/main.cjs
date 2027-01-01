const { app, BrowserWindow, Tray, Menu, ipcMain, protocol, net, session, clipboard, shell, nativeTheme, nativeImage } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createUpdateManager } = require('./update.cjs');

app.setName('Origami');

// Lifted Proton Mail frontend build output (standalone mode).
// Packaged builds ship it as an extraResource next to the app.
const DIST =
    process.env.ORIGAMI_DIST ||
    [
        process.resourcesPath ? path.join(process.resourcesPath, 'proton-dist') : null,
        path.join(__dirname, '..', 'proton-dist'),
        '/tmp/opencode/proton-webclients/applications/mail/dist',
    ]
        .filter(Boolean)
        .find((p) => fs.existsSync(path.join(p, 'index.html'))) ||
    path.join(__dirname, '..', 'proton-dist');
// Rust core sidecar (crates/origami-app/src/bin/origami-sidecar.rs).
const SIDECAR =
    process.env.ORIGAMI_SIDECAR ||
    [
        process.resourcesPath ? path.join(process.resourcesPath, 'origami-sidecar') : null,
        // System-Electron installs (Arch package) place the sidecar next to
        // the app directory; dev/electron-builder layouts use target/.
        path.join(__dirname, '..', 'origami-sidecar'),
        // Daily-use launches run the optimized core. Debug builds are kept
        // as a fallback for development machines without release artifacts.
        path.join(__dirname, '..', 'target', 'release', 'origami-sidecar'),
        path.join(__dirname, '..', 'target', 'debug', 'origami-sidecar'),
    ]
        .filter(Boolean)
        .find((p) => fs.existsSync(p)) ||
    path.join(__dirname, '..', 'target', 'release', 'origami-sidecar');

protocol.registerSchemesAsPrivileged([
    {
        scheme: 'origami',
        privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
]);

let child = null;
let nextId = 1;
const pending = new Map();
const pendingSidecarEvents = [];
let pendingSidecarResync = false;
let rendererReady = false;

function resyncEventMessage() {
    return { event: 'sync-event', payload: { type: 'resync' } };
}

function queuePendingSidecarEvent(msg) {
    if (pendingSidecarEvents.length >= 200) {
        pendingSidecarEvents.shift();
        pendingSidecarResync = true;
    }
    pendingSidecarEvents.push(msg);
}

function forwardSidecarEvent(msg) {
    if (rendererReady && winRef && !winRef.isDestroyed()) {
        winRef.webContents.send('origami:sidecar-event', msg);
        return;
    }
    queuePendingSidecarEvent(msg);
}

function flushPendingSidecarEvents() {
    if (!rendererReady || !winRef || winRef.isDestroyed()) return;
    const queued = pendingSidecarEvents.splice(0);
    if (pendingSidecarResync) {
        pendingSidecarResync = false;
        winRef.webContents.send('origami:sidecar-event', resyncEventMessage());
    }
    for (const msg of queued) {
        winRef.webContents.send('origami:sidecar-event', msg);
    }
}

function startSidecar() {
    child = spawn(SIDECAR, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.on('error', (err) => console.error('sidecar failed to start:', err));
    child.on('exit', (code) => {
        console.error(`sidecar exited (${code})`);
        for (const { reject } of pending.values()) reject(new Error('Origami core exited'));
        pending.clear();
    });
    // Only '\n' frames sidecar responses. Node's readline also splits on
    // U+2028/U+2029, which can appear in email HTML and would corrupt a line.
    let buffer = '';
    const handleLine = (line) => {
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line) return;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            console.error('sidecar: non-JSON stdout line:', line.slice(0, 200));
            return;
        }
        if (msg && typeof msg === 'object' && typeof msg.event === 'string') {
            forwardSidecarEvent(msg);
            return;
        }
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.result ?? null);
        else entry.reject(new Error(String(msg.error ?? 'command failed')));
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            handleLine(line);
        }
    });
    child.on('close', () => {
        if (buffer) handleLine(buffer);
        buffer = '';
    });
}

function invoke(cmd, args) {
    return new Promise((resolve, reject) => {
        if (!child || child.stdin.destroyed) {
            reject(new Error('Origami core is not running'));
            return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, cmd, args: args ?? {} }) + '\n');
    });
}

// Sender logos for the mail list (Proton's ContactImage asks for
// /api/core/v4/images/logo?Address=...&Size=...). Electron <img> loads
// bypass window.fetch, so the shell's protocol handler answers from a
// disk-cached favicon lookup and 404s (initials fallback) without one.
const logoMemCache = new Map();

function logoCacheDir() {
    return path.join(app.getPath('userData'), 'sender-logos');
}

// Bumped when logo processing changes so old raw favicons are re-fetched.
const LOGO_CACHE_VERSION = 2;

function logoKey(domain, size) {
    return `${domain}-${size}-v${LOGO_CACHE_VERSION}`.replace(/[^a-z0-9.-]/g, '_');
}

/** Strip an opaque near-white background that reaches all four corners
 *  (common in PNG/JPEG favicons) so the icon blends with the dark avatar
 *  tile instead of showing a white square. Transparent logos are untouched. */
function normalizeSenderLogo(buf) {
    try {
        const image = nativeImage.createFromBuffer(buf);
        if (image.isEmpty()) return null;
        const { width, height } = image.getSize();
        if (!width || !height) return null;
        const bitmap = Buffer.from(image.toBitmap());
        const nearWhite = (index) =>
            bitmap[index + 3] > 32 &&
            bitmap[index] >= 235 &&
            bitmap[index + 1] >= 235 &&
            bitmap[index + 2] >= 235;
        const corners = [
            0,
            (width - 1) * 4,
            (height - 1) * width * 4,
            ((height - 1) * width + width - 1) * 4,
        ];
        if (!corners.every(nearWhite)) return null;

        const seen = new Uint8Array(width * height);
        const stack = [];
        const push = (x, y) => {
            if (x < 0 || y < 0 || x >= width || y >= height) return;
            const index = y * width + x;
            if (seen[index]) return;
            const pixel = index * 4;
            if (!nearWhite(pixel)) return;
            seen[index] = 1;
            stack.push(x, y);
        };
        for (let x = 0; x < width; x++) {
            push(x, 0);
            push(x, height - 1);
        }
        for (let y = 0; y < height; y++) {
            push(0, y);
            push(width - 1, y);
        }
        while (stack.length > 0) {
            const y = stack.pop();
            const x = stack.pop();
            const pixel = (y * width + x) * 4;
            bitmap[pixel] = 0;
            bitmap[pixel + 1] = 0;
            bitmap[pixel + 2] = 0;
            bitmap[pixel + 3] = 0;
            push(x + 1, y);
            push(x - 1, y);
            push(x, y + 1);
            push(x, y - 1);
        }
        const png = nativeImage.createFromBitmap(bitmap, { width, height }).toPNG();
        return png.length > 0 ? { type: 'image/png', buf: png } : null;
    } catch {
        return null;
    }
}

async function readCachedLogo(key) {
    if (logoMemCache.has(key)) return logoMemCache.get(key);
    try {
        const raw = await fs.promises.readFile(path.join(logoCacheDir(), `${key}.json`), 'utf8');
        const meta = JSON.parse(raw);
        const entry = { type: meta.type, buf: Buffer.from(meta.data, 'base64') };
        if (entry.buf.length > 0) {
            logoMemCache.set(key, entry);
            return entry;
        }
    } catch {
        // no cache entry yet
    }
    return null;
}

async function writeCachedLogo(key, entry) {
    logoMemCache.set(key, entry);
    try {
        await fs.promises.mkdir(logoCacheDir(), { recursive: true });
        await fs.promises.writeFile(
            path.join(logoCacheDir(), `${key}.json`),
            JSON.stringify({ type: entry.type, data: entry.buf.toString('base64') }),
        );
    } catch {
        // cache write failure is non-fatal (memory cache still applies)
    }
}

async function fetchSenderLogo(address, size) {
    const parsed = String(address || '').toLowerCase();
    const domain = (parsed.split('@')[1] || '').trim().replace(/[^a-z0-9.-]/g, '');
    if (!domain || !domain.includes('.') || domain.startsWith('.') || domain.endsWith('.')) return null;
    const key = logoKey(domain, size);
    const cached = await readCachedLogo(key);
    if (cached) return cached;
    // Google first: sizeable 64px PNGs with proper transparency. DDG's ICO
    // fallback is kept for domains Google cannot resolve.
    const sources = [
        `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${size}`,
        `https://icons.duckduckgo.com/ip3/${domain}.ico`,
    ];
    for (const src of sources) {
        try {
            const res = await net.fetch(src);
            if (!res.ok) continue;
            const type = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
            if (!type.startsWith('image/')) continue;
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length < 64) continue;
            const normalized = normalizeSenderLogo(buf);
            const entry = normalized ?? { type, buf };
            await writeCachedLogo(key, entry);
            return entry;
        } catch {
            // try next source
        }
    }
    return null;
}

const E2E = process.argv.includes('--e2e');

let winRef = null;
let trayRef = null;
let isQuitting = false;
let updateManager = null;

// ------------------------------------------------------------ desktop icon
// Two transparent monochrome Origami bird variants: light desktop backgrounds
// use the dark bird, dark desktop backgrounds use the white bird.
const DESKTOP_ICON_MODES = ['light', 'dark'];

function normalizeDesktopIconMode(value) {
    return value === 'dark' ? 'dark' : 'light';
}

function desktopIconCandidates(mode) {
    const name = `origami-icon-${mode}.png`;
    return [
        process.resourcesPath ? path.join(process.resourcesPath, 'origami-icons', name) : null,
        path.join(__dirname, '..', 'assets', name),
        path.join(__dirname, '..', 'crates', 'origami-app', 'icons', `icon-${mode}.png`),
    ].filter(Boolean);
}

function resolveDesktopIconPath(mode) {
    const normalized = normalizeDesktopIconMode(mode);
    const found = desktopIconCandidates(normalized).find((candidate) => fs.existsSync(candidate));
    if (found) return found;
    return path.join(__dirname, '..', 'crates', 'origami-app', 'icons', 'icon.png');
}

function desktopIconPrefPath() {
    return path.join(app.getPath('userData'), 'desktop-icon.json');
}

function hasSavedDesktopIconMode() {
    try {
        const parsed = JSON.parse(fs.readFileSync(desktopIconPrefPath(), 'utf8'));
        return DESKTOP_ICON_MODES.includes(parsed?.mode);
    } catch {
        return false;
    }
}

function getDesktopIconMode() {
    try {
        const parsed = JSON.parse(fs.readFileSync(desktopIconPrefPath(), 'utf8'));
        if (DESKTOP_ICON_MODES.includes(parsed?.mode)) return parsed.mode;
    } catch {
        // no saved preference yet
    }
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function desktopExecLine() {
    const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`;
    const appPath = app.getAppPath();
    if (!appPath || /\.asar$/i.test(appPath) || appPath === path.dirname(process.execPath)) {
        return `${quote(process.execPath)} %u`;
    }
    return `${quote(process.execPath)} ${quote(appPath)} %u`;
}

function renderDesktopEntry(iconPath) {
    return [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Origami',
        'Comment=A fast, offline-first email client',
        `Exec=${desktopExecLine()}`,
        `Icon=${iconPath}`,
        'Terminal=false',
        'Categories=Network;Email;',
        'Keywords=email;mail;imap;',
        'MimeType=x-scheme-handler/mailto;',
        'StartupWMClass=origami',
        '',
    ].join('\n');
}

/** True when running the shell directly from the repository checkout
 *  (`electron shell/`). Dev runs must never create or rewrite the user's
 *  desktop launcher/icon, otherwise the launcher starts the checkout
 *  instead of the installed Arch package. */
function isRepoDevShell() {
    const appPath = app.getAppPath();
    if (!appPath) return false;
    const parent = path.resolve(appPath, '..');
    return (
        fs.existsSync(path.join(parent, 'Cargo.toml')) &&
        fs.existsSync(path.join(parent, 'proton-webclients'))
    );
}

function applyDesktopIcon(mode, { persist = false, createDesktopEntry = false } = {}) {
    const normalized = normalizeDesktopIconMode(mode);
    const iconPath = resolveDesktopIconPath(normalized);
    if (persist) {
        try {
            fs.mkdirSync(path.dirname(desktopIconPrefPath()), { recursive: true });
            fs.writeFileSync(desktopIconPrefPath(), JSON.stringify({ mode: normalized }, null, 2));
        } catch (err) {
            console.error('desktop icon preference write failed:', err);
        }
    }
    try {
        if (winRef && !winRef.isDestroyed()) winRef.setIcon(iconPath);
        if (trayRef) trayRef.setImage(iconPath);
    } catch {
        // window/tray icon update is best-effort on Linux
    }
    if (isRepoDevShell()) return normalized;
    try {
        const home = app.getPath('home');
        const iconDir = path.join(home, '.local', 'share', 'origami', 'desktop-icons');
        fs.mkdirSync(iconDir, { recursive: true });
        const selectedIcon = path.join(iconDir, `origami-${normalized}.png`);
        fs.copyFileSync(iconPath, selectedIcon);
        const appsDir = path.join(home, '.local', 'share', 'applications');
        const entries = [
            path.join(appsDir, 'origami.desktop'),
            path.join(appsDir, 'origami-shell.desktop'),
        ];
        let updated = false;
        for (const entry of entries) {
            if (!fs.existsSync(entry)) continue;
            const content = fs.readFileSync(entry, 'utf8');
            let next = /^Icon=.*$/m.test(content)
                ? content.replace(/^Icon=.*$/m, `Icon=${selectedIcon}`)
                : `${content.trimEnd()}\nIcon=${selectedIcon}\n`;
            // Repair launchers written by a dev checkout or an older layout,
            // without clobbering a user-customized Exec wrapper.
            const execMatch = /^Exec=(.*)$/m.exec(content);
            const execLine = execMatch?.[1] ?? '';
            const staleDevExec =
                !execMatch ||
                execLine.includes(`"${process.execPath}" %u`) ||
                /\belectron[^\s"]*["']?\s+["']?[^\s"']*\/shell(?:["'\s]|$)/i.test(execLine) ||
                /["']?[^\s"']*\/shell["']?\s+%u(?:\s|$)/i.test(execLine);
            if (staleDevExec) {
                next = /^Exec=.*$/m.test(next)
                    ? next.replace(/^Exec=.*$/m, `Exec=${desktopExecLine()}`)
                    : `${next.trimEnd()}\nExec=${desktopExecLine()}\n`;
            }
            if (next !== content) fs.writeFileSync(entry, next);
            updated = true;
        }
        if (!updated && createDesktopEntry) {
            fs.mkdirSync(appsDir, { recursive: true });
            fs.writeFileSync(entries[0], renderDesktopEntry(selectedIcon));
        }
    } catch (err) {
        console.error('desktop entry icon update failed:', err);
    }
    return normalized;
}

async function runE2E(win) {
    const driver = require('./e2e-driver.cjs');
    try {
        const json = await win.webContents.executeJavaScript(driver);
        fs.writeFileSync(path.join(__dirname, 'e2e-rects.json'), String(json));
        console.log('e2e: driver finished, results in e2e-rects.json');
    } catch (err) {
        console.error('e2e: driver failed:', err);
    }
    app.quit();
}

function showMainWindow() {
    if (!winRef || winRef.isDestroyed()) {
        createWindow();
    }
    if (!winRef) return;
    if (winRef.isMinimized()) winRef.restore();
    winRef.show();
    winRef.focus();
}

function quitApp() {
    isQuitting = true;
    app.quit();
}

function createTray() {
    if (trayRef) return trayRef;
    const tray = new Tray(resolveDesktopIconPath(getDesktopIconMode()));
    tray.setToolTip('Origami');
    tray.setContextMenu(
        Menu.buildFromTemplate([
            { label: 'Open Origami', click: () => showMainWindow() },
            { type: 'separator' },
            { label: 'Quit Origami', click: () => quitApp() },
        ]),
    );
    tray.on('click', () => showMainWindow());
    trayRef = tray;
    return tray;
}

function createWindow() {
    const win = new BrowserWindow({
        width: 1600,
        height: 1000,
        title: 'Origami',
        icon: resolveDesktopIconPath(getDesktopIconMode()),
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            additionalArguments: process.argv.includes('--e2e') ? ['--origami-e2e'] : [],
            // Background downloads and their progress toast must keep ticking
            // while the window is on another workspace or unfocused.
            backgroundThrottling: false,
        },
    });
    winRef = win;
    rendererReady = false;
    win.webContents.on('did-start-loading', () => {
        rendererReady = false;
    });
    // Closing the window keeps Origami syncing in the background; quit from
    // the tray menu (or app.quit) to stop the sidecar and exit.
    win.on('close', (event) => {
        if (isQuitting) return;
        event.preventDefault();
        win.hide();
    });
    // Remote message content must only load through the local privacy
    // proxy in the sidecar. Block direct http(s) requests from the app
    // window while leaving main-process net.fetch (sender logos) alone.
    session.defaultSession.webRequest.onBeforeRequest(
        { urls: ['http://*/*', 'https://*/*'] },
        (details, callback) => {
            const fromAppWindow =
                details.webContentsId !== undefined &&
                winRef &&
                details.webContentsId === winRef.webContents.id;
            // Image requests may follow a proxy-failure redirect to the
            // original host; everything else stays blocked.
            callback({ cancel: !!fromAppWindow && details.resourceType !== 'image' });
        },
    );
    // External links open in the default browser instead of navigating the
    // local app window (which would also be blocked by the network guard).
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (!E2E && /^(https?:|mailto:)/i.test(url)) {
            shell.openExternal(url).catch(() => {});
        }
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
        if (/^(https?:|mailto:)/i.test(url)) {
            event.preventDefault();
            if (!E2E) shell.openExternal(url).catch(() => {});
        }
    });
    // Origami CSS layer (upsell hides + accent tokens) on every load.
    win.webContents.on('did-finish-load', () => {
        win.webContents
            .insertCSS(fs.readFileSync(path.join(__dirname, 'origami.css'), 'utf8'))
            .catch(() => {});
    });
    win.loadURL('origami://app/');
    if (E2E) {
        win.maximize();
        win.webContents.once('did-finish-load', () => setTimeout(() => runE2E(win), 4000));
    }
    return win;
}

app.whenReady().then(() => {
    // The frontend bundle is replaced in place on rebuilds; never serve
    // stale chunks from the HTTP cache.
    session.defaultSession.clearCache().catch(() => {});
    updateManager = createUpdateManager({
        app,
        net,
        spawn,
        fs,
        path,
        onState: (state) => {
            if (winRef && !winRef.isDestroyed()) winRef.webContents.send('origami:update-state', state);
        },
    });
    startSidecar();
    protocol.handle('origami', async (request) => {
        const url = new URL(request.url);
        const pathname = decodeURIComponent(url.pathname);
        if (pathname === '/api/core/v4/images/logo') {
            const rawSize = parseInt(url.searchParams.get('Size') || '48', 10);
            const size = Math.min(256, Math.max(16, Number.isFinite(rawSize) ? rawSize : 48));
            const entry = await fetchSenderLogo(url.searchParams.get('Address') || '', size);
            if (!entry) return new Response('', { status: 404 });
            return new Response(new Uint8Array(entry.buf), {
                status: 200,
                headers: { 'Content-Type': entry.type, 'Cache-Control': 'max-age=86400' },
            });
        }
        // Local remote-image proxy for <img src="/api/core/v4/images?...">
        // requests forged by Proton's tracker-protection code.
        if (pathname === '/api/core/v4/images') {
            const imageUrl = url.searchParams.get('Url') || '';
            const dryRun = url.searchParams.get('DryRun') === '1';
            if (!imageUrl) {
                return new Response(null, { status: 204, headers: { 'x-pm-code': '2902' } });
            }
            try {
                const result = await invoke('proxy_remote_image', { url: imageUrl, dryRun });
                if (!result) {
                    return new Response(null, { status: 204, headers: { 'x-pm-code': '2902' } });
                }
                const headers = {
                    'Content-Type': result.contentType || 'image/png',
                    'x-pm-code': '1000',
                    'x-pm-tracker-provider': result.tracker || '',
                    'Cache-Control': 'max-age=86400',
                };
                if (!result.dataBase64) {
                    return new Response(null, { status: 200, headers });
                }
                const bytes = new Uint8Array(Buffer.from(result.dataBase64, 'base64'));
                return new Response(bytes, { status: 200, headers });
            } catch (err) {
                console.error('proxy image failed:', imageUrl.slice(0, 200), String(err).slice(0, 200));
                // Proxy fetch failed (hotlink protection, network policy, ...).
                // Try Chromium's network stack once, then let the <img> load
                // the original URL directly as a last resort.
                try {
                    let origin = '';
                    try {
                        origin = new URL(imageUrl).origin + '/';
                    } catch {
                        origin = '';
                    }
                    const response = await net.fetch(imageUrl, {
                        headers: {
                            Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                            'Accept-Language': 'en-US,en;q=0.9',
                            ...(origin ? { Referer: origin, Origin: origin.slice(0, -1) } : {}),
                            'Sec-Fetch-Dest': 'image',
                            'Sec-Fetch-Mode': 'no-cors',
                            'Sec-Fetch-Site': 'cross-site',
                        },
                    });
                    const type = (response.headers.get('content-type') || '')
                        .split(';')[0]
                        .trim()
                        .toLowerCase();
                    if (response.ok && type.startsWith('image/')) {
                        const buf = Buffer.from(await response.arrayBuffer());
                        if (buf.length <= 8 * 1024 * 1024) {
                            return new Response(new Uint8Array(buf), {
                                status: 200,
                                headers: { 'Content-Type': type, 'Cache-Control': 'max-age=86400' },
                            });
                        }
                    }
                } catch {
                    // fall through to direct redirect
                }
                return new Response(null, { status: 302, headers: { Location: imageUrl } });
            }
        }
        let filePath = path.join(DIST, pathname);
        try {
            const stat = await fs.promises.stat(filePath);
            if (stat.isDirectory()) filePath = path.join(filePath, 'index.html');
        } catch {
            // SPA fallback: extensionless paths are client-side routes.
            if (!path.extname(pathname)) filePath = path.join(DIST, 'index.html');
        }
        return net.fetch(pathToFileURL(filePath).href);
    });
    ipcMain.on('origami:sidecar-ready', (event) => {
        if (!winRef || winRef.isDestroyed()) return;
        if (event && event.sender && event.sender !== winRef.webContents) return;
        rendererReady = true;
        flushPendingSidecarEvents();
    });
    ipcMain.handle('origami:invoke', (_event, cmd, args) => invoke(cmd, args));
    ipcMain.handle('origami:update-get-state', () => updateManager.getState());
    ipcMain.handle('origami:update-check', (_event, options) => updateManager.check(options ?? {}));
    ipcMain.handle('origami:update-install', () => updateManager.install());
    ipcMain.handle('origami:update-dismiss', () => updateManager.dismiss());
    ipcMain.handle('origami:update-restart', () => {
        updateManager.restart();
    });
    ipcMain.handle('origami:clipboard-write', (_event, text) => {
        clipboard.writeText(String(text ?? ''));
        return true;
    });
    ipcMain.handle('origami:get-desktop-icon', () => getDesktopIconMode());
    ipcMain.handle('origami:set-desktop-icon', (_event, mode) =>
        applyDesktopIcon(mode, { persist: true, createDesktopEntry: true }),
    );
    ipcMain.handle('origami:external-open', async (_event, url) => {
        const target = String(url ?? '');
        if (!/^(https?:|mailto:)/i.test(target)) return false;
        if (E2E) {
            console.error('EXTERNAL OPEN (e2e suppressed)', target.slice(0, 160));
            return true;
        }
        try {
            await shell.openExternal(target);
            return true;
        } catch {
            return false;
        }
    });
    if (E2E) {
        ipcMain.handle('origami:e2e-clipboard-read', () => clipboard.readText());
    }
    ipcMain.on('origami:e2e-shot', (_event, name) => {
        if (!winRef) return;
        setTimeout(async () => {
            try {
                const img = await winRef.webContents.capturePage();
                fs.writeFileSync(path.join(__dirname, `e2e-${name}.png`), img.toPNG());
            } catch (err) {
                console.error('e2e: capture failed:', err);
            }
        }, 120);
    });
    createTray();
    createWindow();
    applyDesktopIcon(getDesktopIconMode(), { createDesktopEntry: true });
    nativeTheme.on?.('updated', () => {
        if (!hasSavedDesktopIconMode()) {
            applyDesktopIcon(getDesktopIconMode(), { createDesktopEntry: true });
        }
    });
});

app.on('activate', () => showMainWindow());
app.on('before-quit', () => {
    isQuitting = true;
    if (child) child.kill();
});
app.on('window-all-closed', () => {
    // Tray app: closing the last window must not exit; quit via the tray
    // menu or an explicit app.quit().
});
