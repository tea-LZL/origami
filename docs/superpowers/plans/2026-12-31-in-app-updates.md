# In-App Updates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add in-app update checks, verified Arch package downloads, `pkexec`/polkit installation, fallback copyable `sudo pacman -U` commands, and restart UI to Origami.

**Architecture:** The Electron main process owns GitHub release checks, checksum verification, cache files, `pkexec`, and relaunch through a new `shell/update.cjs` service. Preload exposes a narrow `__ORIGAMI_SHELL__` update API to the lifted frontend, which shares one update state between a bottom-right toast and Settings → About.

**Tech Stack:** Electron main/preload (CommonJS), Node `node:test`, React + TypeScript + Vitest, existing Proton frontend adapter.

**Spec:** `docs/superpowers/specs/2026-12-31-in-app-updates-design.md`

## Global Constraints

- Do not commit unless the user explicitly asks; leave the working tree ready for review.
- Do not add runtime dependencies.
- Renderer has no network access; all GitHub API and package downloads stay in the Electron main process.
- Never shell-interpolate API/user values: `pkexec` receives argv directly; fallback commands use single-quote shell quoting.
- Verify SHA-256 before invoking `pkexec`; reject unexpected asset URLs/names and path traversal.
- Startup check is quiet; manual checks report errors. Installation always requires a user action and polkit prompt.
- Repo gates after implementation: `bash shell/build-frontend.sh`, targeted Vitest files, `node shell/check-tray.cjs`, `node --test shell/update.test.cjs`.

## Review Focus

- Wrong/missing release asset, non-x86_64 package, or foreign asset URL: no download/install; surface a safe failure. Tested in Task 1 (`selectReleaseAssets` tests).
- Checksum mismatch or malformed checksum filename: abort before `pkexec`, remove temp download, show no install command. Tested in Task 1 (manager checksum tests).
- `pkexec` denied/cancelled/missing or `pacman` non-zero: preserve verified package and show exact copyable `sudo pacman -U --noconfirm` command. Tested in Task 1 (manager failure test) and Tasks 3/4 (copy UI tests).
- Repeated Install/Check clicks while busy, or restart request: do not spawn duplicate downloads/processes; restart calls `app.relaunch()` then `app.exit(0)`. Tested in Tasks 1 and 2.
- Browser/e2e harness without `__ORIGAMI_SHELL__`, or startup check failure: update UI stays inert/unavailable and no unhandled rejection escapes. Tested in Task 3 (`adapter.update.test.ts`).

---

### Task 1: Core update service and tests

**Files:**
- Create: `shell/update.cjs`
- Test: `shell/update.test.cjs`

**Interfaces:**
- Produces:
  - `compareVersions(left: string, right: string): -1 | 0 | 1`
  - `selectReleaseAssets(release: object): { version: string; tagName: string; releaseUrl: string; packageName: string; packageUrl: string; checksumName: string; checksumUrl: string } | null`
  - `parseChecksum(text: string, expectedName: string): string | null`
  - `shellQuote(value: string): string`
  - `updateCommand(packagePath: string): string`
  - `createUpdateManager(deps: { app: any; net: any; spawn: any; fs: any; path: any; onState?: (state: UpdateState) => void }): { getState(): UpdateState; check(options?: { background?: boolean }): Promise<UpdateState>; install(): Promise<UpdateState>; dismiss(): UpdateState; restart(): void }`
  - `UpdateState`: `{ supported: boolean; status: 'idle'|'checking'|'up_to_date'|'available'|'downloading'|'installing'|'installed'|'failed'; currentVersion: string; latestVersion: string | null; releaseUrl: string | null; packageName: string | null; downloaded: number; total: number; error: string | null; command: string | null; dismissed: boolean }`

- [ ] **Step 1: Write failing `shell/update.test.cjs` tests**

Use `node:test` and `node:assert/strict`. Cover:
- `compareVersions('0.12.10', '0.12.2') === 1`, `compareVersions('v0.13.0', '0.12.2') === 1`, `compareVersions('0.13.0-rc.1', '0.13.0') === -1`, equal returns `0`.
- `selectReleaseAssets` selects `origami-0.13.0-8-x86_64.pkg.tar.zst` + `.sha256` from a release object, rejects missing checksum, wrong version/arch, and an asset URL whose host is not `github.com`.
- `parseChecksum('<64 hex>  origami-0.13.0-8-x86_64.pkg.tar.zst', ...)` returns lowercase hex; wrong filename/malformed text returns `null`.
- `updateCommand("/home/tea/O'Brien/origami pkg.tar.zst")` equals `sudo pacman -U --noconfirm '/home/tea/O'\''Brien/origami pkg.tar.zst'`.
- Manager with fake `app.getVersion() === '0.12.2'`, real temp `fs`/`path`, fake `net.fetch`, fake `spawn`:
  - check sees `v0.13.0` -> `status === 'available'`, `latestVersion === '0.13.0'`;
  - install downloads package + checksum, verifies digest, spawns exactly `pkexec` with args `['pacman','-U','--noconfirm', packagePath]`, success -> `status === 'installed'` and cached package is removed;
  - checksum mismatch -> `status === 'failed'`, `command === null`, no spawn call, temp file removed;
  - fake `pkexec` exits 126 with stderr `dismissed` -> `status === 'failed'`, `command === updateCommand(packagePath)`, package still exists;
  - second `install()` while first is pending returns current state without spawning/downloading twice;
  - `restart()` calls `app.relaunch()` and `app.exit(0)`;
  - `check({ background: true })` with rejected fetch leaves `status === 'idle'` and `error === null`.

- [ ] **Step 2: Run tests and verify failure**

Run: `mise exec node@26.15.1 -- node --test shell/update.test.cjs`
Expected: FAIL because `shell/update.cjs` does not exist.

- [ ] **Step 3: Implement `shell/update.cjs`**

Implement the exported helpers and factory above. Use:
- API URL `https://api.github.com/repos/tea-LZL/origami/releases/latest`, header `User-Agent: Origami/<currentVersion>`.
- Asset URL validation: `https://github.com/tea-LZL/origami/releases/download/...`; package name regex `^origami-<version>-\d+-x86_64\.pkg\.tar\.zst$`; checksum asset `<packageName>.sha256`.
- Download destination `path.join(app.getPath('cache'), 'origami', 'updates')`; write to `<package>.part` then rename; stream via `net.fetch` response body reader to update `downloaded`/`total`; use `crypto.createHash('sha256')` or read file hash to verify.
- `pkexec` via `spawn('pkexec', ['pacman', '-U', '--noconfirm', packagePath], { stdio: ['ignore', 'ignore', 'pipe'] })`; collect capped stderr; on exit 0 remove package and set `installed`; otherwise keep package and set `failed` with `command: updateCommand(packagePath)` and error text.
- `dismiss()` sets `dismissed: true` and emits; a new available version resets `dismissed: false`.
- `restart()` calls `app.relaunch(); app.exit(0)`.

- [ ] **Step 4: Run tests and syntax check**

Run:
```
mise exec node@26.15.1 -- node --check shell/update.cjs
mise exec node@26.15.1 -- node --test shell/update.test.cjs
```
Expected: all tests PASS, `node --check` exits 0. Do not commit.

---

### Task 2: Wire Electron main/preload IPC

**Files:**
- Modify: `shell/main.cjs`
- Modify: `shell/preload.cjs`
- Modify: `shell/check-tray.cjs`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: `createUpdateManager` and manager methods from Task 1.
- Produces IPC channels:
  - `origami:update-get-state` -> `UpdateState`
  - `origami:update-check` `(options?: { background?: boolean })` -> `UpdateState`
  - `origami:update-install` -> `UpdateState`
  - `origami:update-dismiss` -> `UpdateState`
  - `origami:update-restart` -> `void`
  - event `origami:update-state` with `UpdateState`
- Produces `__ORIGAMI_SHELL__` methods: `getUpdateState()`, `checkForUpdates(options?)`, `installUpdate()`, `dismissUpdate()`, `restartApp()`, `onUpdateState(listener)`.

- [ ] **Step 1: Extend `shell/check-tray.cjs` to fail first**

Add fake `webContents.send = () => {}`, `app.relaunch = () => { relaunchCalls += 1 }`, `app.exit = (code) => { exitCode = code }`; change fake `ipcMain.handle` to store handlers in a `Map`. After main loads, assert all five update channels are registered; invoke `origami:update-restart` and assert `relaunchCalls === 1` and `exitCode === 0`.

- [ ] **Step 2: Run the check and verify failure**

Run: `mise exec node@26.15.1 -- node shell/check-tray.cjs`
Expected: FAIL because update IPC handlers are missing.

- [ ] **Step 3: Implement `main.cjs` and `preload.cjs` wiring**

In `main.cjs`:
- `const { createUpdateManager } = require('./update.cjs');`
- Inside `app.whenReady()`, create `updateManager` with real `app`, `net`, `spawn`, `fs`, `path`, and `onState` sending `origami:update-state` to `winRef.webContents` when alive.
- Register the five `ipcMain.handle` channels next to existing handlers.
- Keep update failures unhandled only as returned states (never crash main).

In `preload.cjs`, add the six methods to `__ORIGAMI_SHELL__`; implement `onUpdateState` with a preload-level `Set` of listeners and a single `ipcRenderer.on('origami:update-state', ...)` forwarding to each listener.

- [ ] **Step 4: Update CI shell step**

In `.github/workflows/ci.yml` frontend job’s `Check Electron shell sources` step add:
```
node --check shell/update.cjs
node --test shell/update.test.cjs
```
before existing `node shell/check-tray.cjs`.

- [ ] **Step 5: Run checks**

Run:
```
mise exec node@26.15.1 -- node --check shell/main.cjs
mise exec node@26.15.1 -- node --check shell/preload.cjs
mise exec node@26.15.1 -- node --test shell/update.test.cjs
mise exec node@26.15.1 -- node shell/check-tray.cjs
```
Expected: all PASS. Do not commit.

---

### Task 3: Frontend update bridge and update toast

**Files:**
- Modify: `proton-webclients/applications/mail/src/app/origami/adapter.ts`
- Modify: `proton-webclients/applications/mail/src/app/components/layout/PrivateLayout.tsx`
- Create: `proton-webclients/applications/mail/src/app/origami/OrigamiUpdateToaster.tsx`
- Test: `proton-webclients/applications/mail/src/app/origami/OrigamiUpdateToaster.test.tsx`
- Test: `proton-webclients/applications/mail/src/app/origami/adapter.update.test.ts`

**Interfaces:**
- Consumes: `__ORIGAMI_SHELL__` update methods from Task 2.
- Produces from `adapter.ts`:
  - `OrigamiUpdateState` / `OrigamiUpdateStatus`
  - `getOrigamiUpdateState(): OrigamiUpdateState`
  - `subscribeOrigamiUpdateState(listener: () => void): () => void`
  - `startOrigamiUpdates(): void` (registers state listener, reads initial state, triggers one `{ background: true }` check per session)
  - `checkOrigamiUpdates(options?: { background?: boolean }): Promise<OrigamiUpdateState>`
  - `installOrigamiUpdate(): Promise<OrigamiUpdateState>`
  - `dismissOrigamiUpdate(): Promise<void>`
  - `restartOrigami(): Promise<void>`
  - `copyOrigamiUpdateCommand(command: string): Promise<boolean>`
  - `openOrigamiRelease(url: string): Promise<boolean>`
- Produces `<OrigamiUpdateToaster />` component with no props.

- [ ] **Step 1: Write failing tests**

`OrigamiUpdateToaster.test.tsx`: mock `./adapter` like `OrigamiDownloadToaster.test.tsx` with mutable update state + notify helper. Tests:
- available state (`latestVersion: '0.13.0'`) shows version and clicking `origami-update-toast:install` calls `installOrigamiUpdate`;
- downloading state shows `aria-valuenow` matching downloaded/total and no install button;
- installing state says installing/waiting for authorization;
- installed state shows Restart button that calls `restartOrigami`;
- failed state with `command: "sudo pacman -U --noconfirm '/tmp/x.pkg.tar.zst'"` displays that exact command and clicking `origami-update-toast:copy` calls `copyOrigamiUpdateCommand` with it and shows Copied;
- unavailable/unsupported or dismissed state renders nothing;
- dismiss button calls `dismissOrigamiUpdate`.

`adapter.update.test.ts`: reset modules and set/delete `window.__ORIGAMI_SHELL__`. Assert:
- with no bridge, `startOrigamiUpdates()` leaves state `supported: false`, `status: 'unavailable'` and `checkOrigamiUpdates()` resolves unavailable without throwing;
- with a fake bridge, `startOrigamiUpdates()` registers `onUpdateState`, calls `getUpdateState`, and calls `checkForUpdates({ background: true })` exactly once even when called twice;
- `checkOrigamiUpdates()` calls bridge `checkForUpdates` with default `{}`;
- `installOrigamiUpdate`, `dismissOrigamiUpdate`, `restartOrigami`, `copyOrigamiUpdateCommand`, `openOrigamiRelease` forward correctly and update/return state.

- [ ] **Step 2: Run tests and verify failure**

Run from repo root:
```
cd proton-webclients/applications/mail
mise exec node@26.15.1 -- ./node_modules/.bin/vitest --run \
  src/app/origami/OrigamiUpdateToaster.test.tsx \
  src/app/origami/adapter.update.test.ts
```
Expected: FAIL because new exports/components do not exist.

- [ ] **Step 3: Implement adapter helpers and `OrigamiUpdateToaster.tsx`**

In `adapter.ts` add shared module state defaulting to `{ supported: false, status: 'unavailable', currentVersion: '', latestVersion: null, releaseUrl: null, packageName: null, downloaded: 0, total: 0, error: null, command: null, dismissed: false }`, listener Set, bridge start guard, and the exported functions above. Bridge errors must be swallowed into state where appropriate (no unhandled rejections).

Implement `OrigamiUpdateToaster.tsx` with styling matching `OrigamiDownloadToaster` (`position: fixed`, bottom-right, same CSS variables, z-index 10000), `role="status"`, `aria-live="polite"`, state-driven buttons, progress bar for downloading, and Copied feedback for command copy. Mount it next to `<OrigamiDownloadToaster />` in `PrivateLayout.tsx`.

- [ ] **Step 4: Run tests and verify pass**

Run the same Vitest command. Expected: all PASS. Also run `node`/TS build check via `bash shell/build-frontend.sh` after Task 4. Do not commit.

---

### Task 4: Settings → About update controls

**Files:**
- Create: `proton-webclients/applications/mail/src/app/origami/OrigamiUpdateSettings.tsx`
- Modify: `proton-webclients/applications/mail/src/app/origami/panels/OrigamiSettingsPanel.tsx`
- Test: `proton-webclients/applications/mail/src/app/origami/OrigamiUpdateSettings.test.tsx`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: update adapter helpers/state from Task 3.
- Produces `<OrigamiUpdateSettings />` rendered inside the existing Settings → About section.

- [ ] **Step 1: Write failing `OrigamiUpdateSettings.test.tsx`**

Mock `./adapter` (the module Task 3 added the update helpers to). Tests:
- `supported: true`, `status: 'idle'` shows current version and Check button; clicking `origami-update-settings:check` calls `checkOrigamiUpdates()` with no background arg.
- `status: 'available'`, `latestVersion: '0.13.0'` shows Install button; click calls `installOrigamiUpdate()`.
- `status: 'installed'` shows Restart button; click calls `restartOrigami()`.
- `status: 'failed'`, `command` set shows error, exact command, and Copy button calls `copyOrigamiUpdateCommand(command)` and shows Copied; button is ready for clipboard.
- `supported: false` renders nothing (browser/e2e harness unchanged).
- Release notes button calls `openOrigamiRelease(releaseUrl)`.

- [ ] **Step 2: Run tests and verify failure**

Run:
```
cd proton-webclients/applications/mail
mise exec node@26.15.1 -- ./node_modules/.bin/vitest --run \
  src/app/origami/OrigamiUpdateSettings.test.tsx
```
Expected: FAIL because component does not exist.

- [ ] **Step 3: Implement `OrigamiUpdateSettings.tsx` and wire into About**

Component uses `useEffect` to call `startOrigamiUpdates()`, subscribe to state, and render controls/status:
- current version (from state or existing `info`), latest version when known;
- Check for updates button disabled while `checking`/`downloading`/`installing`;
- Install update button when available, Restart when installed, error text and command + Copy button when failed with command;
- release notes link via `openOrigamiRelease` when `releaseUrl` exists.

In `OrigamiSettingsPanel.tsx`, import `<OrigamiUpdateSettings />` and render it in the existing `About` `DrawerAppSection` under the version text.

- [ ] **Step 4: Add frontend regression tests to CI**

In `.github/workflows/ci.yml` `Frontend regression tests` list add:
```
src/app/origami/OrigamiUpdateToaster.test.tsx \
src/app/origami/OrigamiUpdateSettings.test.tsx \
```
alongside existing tests.

- [ ] **Step 5: Run unit tests and build**

Run:
```
cd proton-webclients/applications/mail
mise exec node@26.15.1 -- ./node_modules/.bin/vitest --run \
  src/app/origami/OrigamiUpdateToaster.test.tsx \
  src/app/origami/OrigamiUpdateSettings.test.tsx \
  src/app/origami/adapter.update.test.ts
cd /home/tea/Projects/Origami
bash shell/build-frontend.sh
mise exec node@26.15.1 -- node --test shell/update.test.cjs
mise exec node@26.15.1 -- node shell/check-tray.cjs
```
Expected: all tests PASS and frontend build exits 0. Do not commit.

---

## Final Verification

- `git diff --check` and inspect diff for unintended changes.
- Run all commands above after final edits.
- Manual sanity check (if available on machine): Settings → About → Check for updates shows current/latest version; Install opens the Quickshell polkit prompt; cancel leaves package cached and shows copyable `sudo pacman -U --noconfirm '<path>'`; successful install offers Restart.
