const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');

const {
    compareVersions,
    selectReleaseAssets,
    parseChecksum,
    shellQuote,
    updateCommand,
    createUpdateManager,
} = require('./update.cjs');

const PACKAGE_NAME = 'origami-0.13.0-8-x86_64.pkg.tar.zst';
const PACKAGE_BYTES = Buffer.from('fake arch package bytes');
const PACKAGE_SHA = crypto.createHash('sha256').update(PACKAGE_BYTES).digest('hex');

function release(overrides = {}) {
    const pkg = PACKAGE_NAME;
    const base = 'https://github.com/tea-LZL/origami/releases/download/v0.13.0';
    return {
        tag_name: 'v0.13.0',
        html_url: 'https://github.com/tea-LZL/origami/releases/tag/v0.13.0',
        assets: [
            { name: pkg, browser_download_url: `${base}/${pkg}` },
            { name: `${pkg}.sha256`, browser_download_url: `${base}/${pkg}.sha256` },
        ],
        ...overrides,
    };
}

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function fakeChild(exitCode = 0, stderrText = '') {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
        if (stderrText) child.stderr.write(stderrText);
        child.stderr.end();
        child.emit('close', exitCode, null);
    });
    return child;
}

function makeManager({ version = '0.12.2', handler, spawnImpl, appOverrides = {}, fsOverrides = null } = {}) {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'origami-update-test-'));
    const states = [];
    const spawnCalls = [];
    const fsImpl = fsOverrides ? { ...fs, ...fsOverrides } : fs;
    const app = {
        getVersion: () => version,
        getPath: (name) => {
            assert.equal(name, 'cache');
            return cacheDir;
        },
        relaunchCalls: 0,
        exitCodes: [],
        relaunch() {
            this.relaunchCalls += 1;
        },
        exit(code) {
            this.exitCodes.push(code);
        },
        ...appOverrides,
    };
    const net = {
        fetch: async (url) => handler(String(url)),
    };
    const spawn = (command, args, options) => {
        spawnCalls.push({ command, args, options });
        return spawnImpl ? spawnImpl(command, args, options) : fakeChild(0);
    };
    const manager = createUpdateManager({
        app,
        net,
        spawn,
        fs: fsImpl,
        path,
        onState: (state) => states.push(state),
    });
    return {
        manager,
        states,
        spawnCalls,
        app,
        cacheDir,
        cleanup: () => fs.rmSync(cacheDir, { recursive: true, force: true }),
    };
}

function standardHandler({ packageBytes = PACKAGE_BYTES, checksum = PACKAGE_SHA } = {}) {
    return (url) => {
        if (url.endsWith('/releases/latest')) return jsonResponse(release());
        if (url.endsWith('.sha256')) {
            return new Response(`${checksum}  ${PACKAGE_NAME}\n`, {
                status: 200,
                headers: { 'content-type': 'text/plain' },
            });
        }
        if (url.endsWith('.pkg.tar.zst')) {
            return new Response(packageBytes, {
                status: 200,
                headers: { 'content-length': String(packageBytes.length) },
            });
        }
        throw new Error(`unexpected URL: ${url}`);
    };
}

test('compareVersions compares numeric segments and prereleases', () => {
    assert.equal(compareVersions('0.12.10', '0.12.2'), 1);
    assert.equal(compareVersions('v0.13.0', '0.12.2'), 1);
    assert.equal(compareVersions('0.13.0-rc.1', '0.13.0'), -1);
    assert.equal(compareVersions('0.12.2', '0.12.2'), 0);
});

test('selectReleaseAssets picks the matching Arch package and checksum', () => {
    const selected = selectReleaseAssets(release());
    assert.ok(selected);
    assert.equal(selected.version, '0.13.0');
    assert.equal(selected.tagName, 'v0.13.0');
    assert.equal(selected.packageName, PACKAGE_NAME);
    assert.equal(selected.checksumName, `${PACKAGE_NAME}.sha256`);
    assert.equal(selected.releaseUrl, 'https://github.com/tea-LZL/origami/releases/tag/v0.13.0');
});

test('selectReleaseAssets rejects missing, wrong, and foreign assets', () => {
    const r = release();
    const missingChecksum = { ...r, assets: r.assets.filter((a) => !a.name.endsWith('.sha256')) };
    assert.equal(selectReleaseAssets(missingChecksum), null);

    const wrongVersion = {
        ...r,
        assets: [
            { name: 'origami-0.12.9-8-x86_64.pkg.tar.zst', browser_download_url: r.assets[0].browser_download_url },
            { name: 'origami-0.12.9-8-x86_64.pkg.tar.zst.sha256', browser_download_url: r.assets[1].browser_download_url },
        ],
    };
    assert.equal(selectReleaseAssets(wrongVersion), null);

    const wrongArch = {
        ...r,
        assets: [
            { name: 'origami-0.13.0-8-aarch64.pkg.tar.zst', browser_download_url: r.assets[0].browser_download_url },
            { name: 'origami-0.13.0-8-aarch64.pkg.tar.zst.sha256', browser_download_url: r.assets[1].browser_download_url },
        ],
    };
    assert.equal(selectReleaseAssets(wrongArch), null);

    const foreign = {
        ...r,
        assets: [
            { ...r.assets[0], browser_download_url: `https://evil.example/${PACKAGE_NAME}` },
            r.assets[1],
        ],
    };
    assert.equal(selectReleaseAssets(foreign), null);
});

test('parseChecksum accepts only the expected filename and valid digest', () => {
    assert.equal(parseChecksum(`${PACKAGE_SHA}  ${PACKAGE_NAME}\n`, PACKAGE_NAME), PACKAGE_SHA);
    assert.equal(parseChecksum(`${PACKAGE_SHA}  other.pkg.tar.zst\n`, PACKAGE_NAME), null);
    assert.equal(parseChecksum('not-a-checksum', PACKAGE_NAME), null);
});

test('updateCommand shell-quotes the package path', () => {
    assert.equal(
        updateCommand("/home/tea/O'Brien/origami pkg.tar.zst"),
        "sudo pacman -U --noconfirm '/home/tea/O'\\''Brien/origami pkg.tar.zst'",
    );
    assert.equal(shellQuote("a'b"), "'a'\\''b'");
});

test('manager checks for an available release', async () => {
    const harness = makeManager({ handler: standardHandler() });
    try {
        const state = await harness.manager.check();
        assert.equal(state.status, 'available');
        assert.equal(state.latestVersion, '0.13.0');
        assert.equal(state.currentVersion, '0.12.2');
        assert.equal(state.releaseUrl, 'https://github.com/tea-LZL/origami/releases/tag/v0.13.0');
    } finally {
        harness.cleanup();
    }
});

test('manager downloads, verifies, and installs through pkexec', async () => {
    const harness = makeManager({ handler: standardHandler() });
    try {
        await harness.manager.check();
        const state = await harness.manager.install();
        assert.equal(state.status, 'installed');
        assert.equal(harness.spawnCalls.length, 1);
        assert.equal(harness.spawnCalls[0].command, 'pkexec');
        const packagePath = path.join(harness.cacheDir, 'origami', 'updates', PACKAGE_NAME);
        assert.deepEqual(harness.spawnCalls[0].args, ['pacman', '-U', '--noconfirm', packagePath]);
        assert.equal(fs.existsSync(packagePath), false);
        assert.equal(state.command, null);
    } finally {
        harness.cleanup();
    }
});

test('manager aborts a checksum mismatch before pkexec', async () => {
    const wrongChecksum = '0'.repeat(64);
    const harness = makeManager({
        handler: standardHandler({ checksum: wrongChecksum }),
    });
    try {
        await harness.manager.check();
        const state = await harness.manager.install();
        assert.equal(state.status, 'failed');
        assert.equal(state.command, null);
        assert.equal(harness.spawnCalls.length, 0);
        const packagePath = path.join(harness.cacheDir, 'origami', 'updates', PACKAGE_NAME);
        assert.equal(fs.existsSync(packagePath), false);
        assert.equal(fs.existsSync(`${packagePath}.part`), false);
    } finally {
        harness.cleanup();
    }
});

test('manager keeps the package and returns a copyable command when pkexec fails', async () => {
    const harness = makeManager({
        handler: standardHandler(),
        spawnImpl: () => fakeChild(126, 'dismissed by user'),
    });
    try {
        await harness.manager.check();
        const state = await harness.manager.install();
        const packagePath = path.join(harness.cacheDir, 'origami', 'updates', PACKAGE_NAME);
        assert.equal(state.status, 'failed');
        assert.equal(state.command, updateCommand(packagePath));
        assert.equal(fs.existsSync(packagePath), true);
        assert.match(state.error, /dismissed by user/);
    } finally {
        harness.cleanup();
    }
});

test('manager ignores a second install while one is in progress', async () => {
    let child;
    const harness = makeManager({
        handler: standardHandler(),
        spawnImpl: () => {
            child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            return child;
        },
    });
    try {
        await harness.manager.check();
        const first = harness.manager.install();
        for (let i = 0; i < 100 && harness.spawnCalls.length === 0; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const second = await harness.manager.install();
        assert.equal(second.status, 'installing');
        assert.equal(harness.spawnCalls.length, 1);
        child.emit('close', 0, null);
        const firstState = await first;
        assert.equal(firstState.status, 'installed');
    } finally {
        harness.cleanup();
    }
});

test('manager quiet background check swallows network failures', async () => {
    const harness = makeManager({
        handler: () => Promise.reject(new Error('offline')),
    });
    try {
        const state = await harness.manager.check({ background: true });
        assert.equal(state.status, 'idle');
        assert.equal(state.error, null);
    } finally {
        harness.cleanup();
    }
});

test('manager promotes an in-flight background check when a manual check starts', async () => {
    let rejectFetch;
    const pending = new Promise((_, reject) => {
        rejectFetch = reject;
    });
    const harness = makeManager({ handler: () => pending });
    try {
        const background = harness.manager.check({ background: true });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(harness.manager.getState().status, 'idle');

        const manual = harness.manager.check();
        assert.equal(harness.manager.getState().status, 'checking');
        rejectFetch(new Error('offline'));
        const state = await manual;
        assert.equal(state.status, 'failed');
        assert.match(state.error, /offline/);
        await background;
    } finally {
        harness.cleanup();
    }
});

test('manager retries pkexec from cached package without rechecking the release', async () => {
    let apiCalls = 0;
    let packageCalls = 0;
    const baseHandler = standardHandler();
    const handler = (url) => {
        if (url.endsWith('/releases/latest')) apiCalls += 1;
        if (url.endsWith('.pkg.tar.zst')) packageCalls += 1;
        return baseHandler(url);
    };
    let spawnCount = 0;
    const harness = makeManager({
        handler,
        spawnImpl: () => {
            spawnCount += 1;
            return fakeChild(spawnCount === 1 ? 126 : 0, spawnCount === 1 ? 'dismissed' : '');
        },
    });
    try {
        await harness.manager.check();
        const failed = await harness.manager.install();
        assert.equal(failed.status, 'failed');
        assert.equal(apiCalls, 1);
        assert.equal(packageCalls, 1);

        const installed = await harness.manager.install();
        assert.equal(installed.status, 'installed');
        assert.equal(apiCalls, 1, 'retry must not re-hit the release API');
        assert.equal(packageCalls, 1, 'retry must reuse the verified cached package');
        assert.equal(harness.spawnCalls.length, 2);
    } finally {
        harness.cleanup();
    }
});

test('manager fails cleanly when the package write stream errors', async () => {
    const harness = makeManager({
        handler: standardHandler(),
        fsOverrides: {
            createWriteStream: () =>
                new Writable({
                    write(_chunk, _encoding, callback) {
                        callback(new Error('disk full'));
                    },
                }),
        },
    });
    try {
        await harness.manager.check();
        const state = await Promise.race([
            harness.manager.install(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 500)),
        ]);
        assert.equal(state.status, 'failed');
        assert.match(state.error, /disk full/);
        assert.equal(harness.spawnCalls.length, 0);
    } finally {
        harness.cleanup();
    }
});

test('manager throttles progress and does not fake total without Content-Length', async () => {
    const chunks = Array.from({ length: 50 }, (_, i) => new Uint8Array(1024).fill(i % 255));
    const packageBytes = Buffer.concat(chunks);
    const checksum = crypto.createHash('sha256').update(packageBytes).digest('hex');
    const handler = (url) => {
        if (url.endsWith('/releases/latest')) return jsonResponse(release());
        if (url.endsWith('.sha256')) {
            return new Response(`${checksum}  ${PACKAGE_NAME}\n`, { status: 200 });
        }
        if (url.endsWith('.pkg.tar.zst')) {
            const stream = new ReadableStream({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(chunk);
                    controller.close();
                },
            });
            return new Response(stream, { status: 200 });
        }
        throw new Error(`unexpected URL: ${url}`);
    };
    const harness = makeManager({ handler });
    try {
        await harness.manager.check();
        const state = await harness.manager.install();
        assert.equal(state.status, 'installed');
        const progress = harness.states.filter((item) => item.status === 'downloading');
        assert.ok(progress.length <= 5, `expected throttled progress, got ${progress.length}`);
        assert.ok(
            progress
                .filter((item) => item.downloaded < packageBytes.length)
                .every((item) => item.total === 0),
            'in-flight progress without Content-Length must stay indeterminate',
        );
    } finally {
        harness.cleanup();
    }
});

test('manager dismiss and restart update state and app lifecycle', async () => {
    const harness = makeManager({ handler: standardHandler() });
    try {
        await harness.manager.check();
        const dismissed = harness.manager.dismiss();
        assert.equal(dismissed.dismissed, true);
        harness.manager.restart();
        assert.equal(harness.app.relaunchCalls, 1);
        assert.deepEqual(harness.app.exitCodes, [0]);
    } finally {
        harness.cleanup();
    }
});
