const crypto = require('node:crypto');
const { URL } = require('node:url');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const RELEASE_API_URL = 'https://api.github.com/repos/tea-LZL/origami/releases/latest';
const RELEASE_DOWNLOAD_PREFIX = '/tea-LZL/origami/releases/download/';
const MAX_STDERR = 8192;

function parseVersion(value) {
    let text = String(value ?? '').trim();
    if (text.startsWith('v') || text.startsWith('V')) text = text.slice(1);
    const [core, ...prereleaseParts] = text.split('-');
    const numbers = core.split('.').map((part) => {
        const parsed = Number.parseInt(part, 10);
        return Number.isFinite(parsed) ? parsed : 0;
    });
    while (numbers.length < 3) numbers.push(0);
    return { core: numbers, prerelease: prereleaseParts.join('-') };
}

function compareVersions(left, right) {
    const a = parseVersion(left);
    const b = parseVersion(right);
    const length = Math.max(a.core.length, b.core.length);
    for (let i = 0; i < length; i += 1) {
        const av = a.core[i] ?? 0;
        const bv = b.core[i] ?? 0;
        if (av !== bv) return av > bv ? 1 : -1;
    }
    if (a.prerelease && !b.prerelease) return -1;
    if (!a.prerelease && b.prerelease) return 1;
    if (a.prerelease !== b.prerelease) return a.prerelease > b.prerelease ? 1 : -1;
    return 0;
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAllowedAssetUrl(value) {
    try {
        const url = new URL(String(value));
        return url.protocol === 'https:' && url.hostname === 'github.com' && url.pathname.startsWith(RELEASE_DOWNLOAD_PREFIX);
    } catch {
        return false;
    }
}

function selectReleaseAssets(release) {
    if (!release || typeof release.tag_name !== 'string') return null;
    const tagName = release.tag_name.trim();
    const version = tagName.replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const packagePattern = new RegExp(`^origami-${escapeRegExp(version)}-\\d+-x86_64\\.pkg\\.tar\\.zst$`);
    const packageAsset = assets.find(
        (asset) =>
            asset &&
            typeof asset.name === 'string' &&
            packagePattern.test(asset.name) &&
            isAllowedAssetUrl(asset.browser_download_url),
    );
    if (!packageAsset) return null;
    const checksumName = `${packageAsset.name}.sha256`;
    const checksumAsset = assets.find(
        (asset) =>
            asset &&
            asset.name === checksumName &&
            isAllowedAssetUrl(asset.browser_download_url),
    );
    if (!checksumAsset) return null;
    const releaseUrl =
        typeof release.html_url === 'string' &&
        release.html_url.startsWith('https://github.com/tea-LZL/origami/releases/')
            ? release.html_url
            : `https://github.com/tea-LZL/origami/releases/tag/${tagName}`;
    return {
        version,
        tagName,
        releaseUrl,
        packageName: packageAsset.name,
        packageUrl: packageAsset.browser_download_url,
        checksumName,
        checksumUrl: checksumAsset.browser_download_url,
    };
}

function parseChecksum(text, expectedName) {
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const match = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+?)$/);
        if (!match) continue;
        if (match[2].trim() === expectedName) return match[1].toLowerCase();
    }
    return null;
}

function shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function updateCommand(packagePath) {
    return `sudo pacman -U --noconfirm ${shellQuote(packagePath)}`;
}

function runPkexec(spawn, packagePath) {
    return new Promise((resolve) => {
        let settled = false;
        let stderr = '';
        let child;
        try {
            child = spawn('pkexec', ['pacman', '-U', '--noconfirm', packagePath], {
                stdio: ['ignore', 'ignore', 'pipe'],
            });
        } catch (error) {
            resolve({ code: -1, stderr: String(error?.message ?? error) });
            return;
        }
        child.stderr?.on('data', (chunk) => {
            if (stderr.length < MAX_STDERR) stderr += String(chunk);
        });
        child.on('error', (error) => {
            if (settled) return;
            settled = true;
            resolve({ code: -1, stderr: `${String(error?.message ?? error)}${stderr ? `\n${stderr}` : ''}` });
        });
        child.on('close', (code) => {
            if (settled) return;
            settled = true;
            resolve({ code: code ?? -1, stderr });
        });
    });
}

function createUpdateManager({ app, net, spawn, fs, path, onState } = {}) {
    let state = {
        supported: true,
        status: 'idle',
        currentVersion: String(app.getVersion()),
        latestVersion: null,
        releaseUrl: null,
        packageName: null,
        downloaded: 0,
        total: 0,
        error: null,
        command: null,
        dismissed: false,
    };
    let releaseInfo = null;
    let checking = null;
    let activeCheckBackground = false;
    let installing = null;

    function getState() {
        return { ...state };
    }

    function emit(patch) {
        state = { ...state, ...patch };
        const snapshot = { ...state };
        try {
            onState?.(snapshot);
        } catch {
            // UI listener failures must not break the update state machine.
        }
        return snapshot;
    }

    function requestHeaders() {
        return {
            'User-Agent': `Origami/${state.currentVersion}`,
            Accept: 'application/vnd.github+json',
        };
    }

    function check(options = {}) {
        const background = Boolean(options.background);
        if (checking) {
            if (!background && activeCheckBackground) {
                activeCheckBackground = false;
                emit({ status: 'checking', error: null, command: null });
            }
            return checking;
        }
        if (state.status === 'downloading' || state.status === 'installing') {
            return Promise.resolve(getState());
        }
        activeCheckBackground = background;
        if (!background) emit({ status: 'checking', error: null, command: null });
        checking = (async () => {
            try {
                const response = await net.fetch(RELEASE_API_URL, { headers: requestHeaders() });
                if (!response || !response.ok) {
                    throw new Error(`GitHub release check failed (${response ? response.status : 'no response'})`);
                }
                const release = await response.json();
                const selected = selectReleaseAssets(release);
                if (!selected) throw new Error('Latest release has no matching Origami Arch package');
                releaseInfo = selected;
                if (compareVersions(selected.version, state.currentVersion) > 0) {
                    return emit({
                        status: 'available',
                        latestVersion: selected.version,
                        releaseUrl: selected.releaseUrl,
                        packageName: selected.packageName,
                        downloaded: 0,
                        total: 0,
                        error: null,
                        command: null,
                        dismissed: false,
                    });
                }
                return emit({
                    status: 'up_to_date',
                    latestVersion: selected.version,
                    releaseUrl: selected.releaseUrl,
                    packageName: null,
                    downloaded: 0,
                    total: 0,
                    error: null,
                    command: null,
                    dismissed: false,
                });
            } catch (error) {
                if (activeCheckBackground) return getState();
                return emit({ status: 'failed', error: String(error?.message ?? error), command: null });
            } finally {
                checking = null;
                activeCheckBackground = false;
            }
        })();
        return checking;
    }

    async function downloadPackage(info, packagePath, expectedChecksum) {
        const tempPath = `${packagePath}.part`;
        await fs.promises.rm(tempPath, { force: true });
        const response = await net.fetch(info.packageUrl, { headers: requestHeaders() });
        if (!response || !response.ok) {
            throw new Error(`Update download failed (${response ? response.status : 'no response'})`);
        }
        const total = Number(response.headers?.get?.('content-length') ?? 0) || 0;
        let downloaded = 0;
        let lastProgressAt = 0;
        const onChunk = (chunk) => {
            downloaded += chunk.length;
            const now = Date.now();
            if (now - lastProgressAt >= 80) {
                lastProgressAt = now;
                emit({ downloaded, total });
            }
        };
        let source;
        if (response.body && typeof response.body.getReader === 'function') {
            source = Readable.fromWeb(response.body);
        } else {
            source = Readable.from([Buffer.from(await response.arrayBuffer())]);
        }
        const progress = new Transform({
            transform(chunk, _encoding, callback) {
                onChunk(chunk);
                callback(null, chunk);
            },
        });
        try {
            await pipeline(source, progress, fs.createWriteStream(tempPath));
        } catch (error) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => {});
            throw error;
        }
        emit({ downloaded, total: total || downloaded });
        const actual = crypto.createHash('sha256').update(await fs.promises.readFile(tempPath)).digest('hex');
        if (actual !== expectedChecksum) {
            await fs.promises.rm(tempPath, { force: true }).catch(() => {});
            throw new Error('Downloaded update failed checksum verification');
        }
        await fs.promises.rename(tempPath, packagePath);
    }

    function startInstall(info) {
        installing = (async () => {
            try {
                const updatesDir = path.join(app.getPath('cache'), 'origami', 'updates');
                const packagePath = path.join(updatesDir, info.packageName);
                if (path.basename(info.packageName) !== info.packageName) {
                    return emit({ status: 'failed', error: 'Invalid update package name', command: null });
                }
                emit({
                    status: 'downloading',
                    latestVersion: info.version,
                    releaseUrl: info.releaseUrl,
                    packageName: info.packageName,
                    downloaded: 0,
                    total: 0,
                    error: null,
                    command: null,
                });
                let expectedChecksum;
                try {
                    await fs.promises.mkdir(updatesDir, { recursive: true });
                    const checksumResponse = await net.fetch(info.checksumUrl, { headers: requestHeaders() });
                    if (!checksumResponse || !checksumResponse.ok) {
                        throw new Error(`Update checksum download failed (${checksumResponse ? checksumResponse.status : 'no response'})`);
                    }
                    expectedChecksum = parseChecksum(await checksumResponse.text(), info.packageName);
                    if (!expectedChecksum) throw new Error('Release checksum file is invalid');
                    let cached = false;
                    try {
                        const existing = await fs.promises.readFile(packagePath);
                        const existingHash = crypto.createHash('sha256').update(existing).digest('hex');
                        if (existingHash === expectedChecksum) {
                            cached = true;
                            emit({ downloaded: existing.length, total: existing.length });
                        }
                    } catch {
                        cached = false;
                    }
                    if (!cached) await downloadPackage(info, packagePath, expectedChecksum);
                } catch (error) {
                    await fs.promises.rm(`${packagePath}.part`, { force: true }).catch(() => {});
                    if (error?.message === 'Downloaded update failed checksum verification') {
                        await fs.promises.rm(packagePath, { force: true }).catch(() => {});
                    }
                    return emit({ status: 'failed', error: String(error?.message ?? error), command: null });
                }
                emit({ status: 'installing', error: null, command: null });
                const result = await runPkexec(spawn, packagePath);
                if (result.code !== 0) {
                    const detail = result.stderr.trim() || `pkexec exited with code ${result.code}`;
                    return emit({
                        status: 'failed',
                        error: detail,
                        command: updateCommand(packagePath),
                    });
                }
                await fs.promises.rm(packagePath, { force: true }).catch(() => {});
                return emit({
                    status: 'installed',
                    latestVersion: info.version,
                    releaseUrl: info.releaseUrl,
                    packageName: info.packageName,
                    downloaded: 0,
                    total: 0,
                    error: null,
                    command: null,
                });
            } finally {
                installing = null;
            }
        })();
        return installing;
    }

    function install() {
        if (installing) return Promise.resolve(getState());
        if (state.status === 'downloading' || state.status === 'installing') {
            return Promise.resolve(getState());
        }
        if (!releaseInfo || (state.status !== 'available' && state.status !== 'failed')) {
            return (async () => {
                const checked = await check();
                if (checked.status !== 'available' || !releaseInfo) return checked;
                if (installing) return getState();
                return startInstall(releaseInfo);
            })();
        }
        return startInstall(releaseInfo);
    }

    function dismiss() {
        return emit({ dismissed: true });
    }

    function restart() {
        app.relaunch();
        app.exit(0);
    }

    return {
        getState,
        check,
        install,
        dismiss,
        restart,
    };
}

module.exports = {
    compareVersions,
    selectReleaseAssets,
    parseChecksum,
    shellQuote,
    updateCommand,
    createUpdateManager,
};
