# In-app update check and Arch package installer

- Date: 2026-12-31
- Status: approved design
- Scope: Electron shell update service, preload bridge, Settings → About, update toast

## Intent

Let installed Origami users see when a newer GitHub release exists and install it
without leaving the app. The fast path downloads the release Arch package, verifies
its published SHA-256, and asks for privilege through `pkexec` so Quickshell's polkit
agent owns the sudo/polkit prompt. If that path is dismissed or fails, the user keeps
the verified download and gets the exact copyable `sudo pacman -U` command.

## Goals

- Check `tea-LZL/origami`'s latest GitHub release and compare it with the running
  app version.
- Show update availability in Settings → About and in a dismissible in-app update
  toast; run a quiet check once per launch and allow manual checks.
- Download the matching Arch package and its `.sha256` asset into the user cache,
  verify the digest, then run
  `pkexec pacman -U --noconfirm <downloaded-package>`.
- Show download/install progress, cancel-safe failures, and a success state with a
  Restart button.
- On install failure, keep the package and show the exact shell-quoted
  `sudo pacman -U --noconfirm '<path>'` command with a working Copy button.
- Work without new runtime dependencies and remain inert in browser/e2e harnesses.

## Non-goals

- Windows/macOS updates, a signed pacman repository, AppImage/deb migration, or
  `electron-updater`.
- Silent/unattended installation: every install requires the polkit prompt and a
  user click.
- Automatic restart. Restart is an explicit button after a successful install.
- Changing the Rust sidecar or core command protocol.

## Constraints

- The renderer has no network access by design; all GitHub API and asset downloads
  stay in the Electron main process and are exposed through `__ORIGAMI_SHELL__`.
- Never shell-interpolate user/API values. `pkexec` receives argv directly; the
  fallback command uses a single-quote-safe shell quoting helper.
- Trust only a package asset matching the release version and `.pkg.tar.zst`/
  `.pkg.tar.zst.sha256` names from the GitHub release response. Verify SHA-256 before
  invoking `pkexec`, and reject path traversal or unexpected host/redirect URLs.
- Use existing shell clipboard IPC for the Copy button and existing app lifecycle
  for restart. No credentials or tokens are used for the public GitHub API.

## Approaches considered

1. **Electron main service + React UI (chosen).** Main owns `net.fetch`, checksum
   verification, cache files, `pkexec`, and relaunch; preload exposes a narrow API;
   the lifted frontend renders toast and About controls. Fits the existing
   `__ORIGAMI_SHELL__` bridge and network boundary.
2. **Rust sidecar service.** Would split shell lifecycle/pkexec from core mail logic
   and add another IPC command family for no benefit.
3. **`electron-updater`/pacman repo.** Requires changing distribution/signing; the
   current release is a custom system-Electron Arch package, so it does not fit.

## Design

### Main process (`shell/update.cjs`, wired from `shell/main.cjs`)

- Keep a small state machine: `idle`, `checking`, `up_to_date`, `available`,
  `downloading`, `installing`, `installed`, `failed`.
- `check()` fetches
  `https://api.github.com/repos/tea-LZL/origami/releases/latest` with a User-Agent,
  parses `tag_name`, selects the `origami-<version>-*-x86_64.pkg.tar.zst` asset and
  its `.sha256`, and compares versions numerically (prerelease below its release).
- `install()` reuses a cached package only when its digest matches the release
  checksum; otherwise downloads both assets into
  `<app cache>/origami/updates/`, writes via temp file + rename, and verifies the
  checksum. Download errors report failure without an install command.
- On a verified package, spawn `pkexec` with
  `['pacman', '-U', '--noconfirm', packagePath]` and inherit the desktop environment
  so the running polkit agent (Quickshell on the target desktop) can prompt. Success
  marks `installed` and removes the cached package; non-zero exit, spawn error, or
  user dismissal marks `failed`, preserves the package, and returns the exact
  fallback command.
- Emit state changes to the renderer; expose IPC handlers for check, install,
  dismiss, restart (`app.relaunch(); app.exit(0)`), and checking current state.

### Preload bridge (`shell/preload.cjs`)

Add to `__ORIGAMI_SHELL__`:

- `getUpdateState()`, `checkForUpdates()`, `installUpdate()`, `dismissUpdate()`,
  `restartApp()`, and `onUpdateState(listener)` returning an unsubscribe function.

### Frontend (`origami/adapter.ts`, `OrigamiUpdateToaster.tsx`, Settings About)

- Adapter wraps the shell bridge with a shared module-level update state and
  subscription helpers, falling back to an inert `unavailable` state when the bridge
  is absent (browser/e2e harnesses).
- `OrigamiUpdateToaster` mounts beside `OrigamiDownloadToaster` in `PrivateLayout`.
  It runs the one-per-launch check, renders only for `available`, `downloading`,
  `installing`, `installed`, and `failed` states, offers Install/Retry, Restart, and
  Copy command, and can be dismissed.
- Settings → About shows current/latest version, a Check for updates button, state
  text, Install update when available, restart when installed, and the fallback
  command plus Copy button when failed. Release notes URL opens via the existing
  `openExternal` bridge.

### Verification

- Node unit check for version comparison, asset selection, checksum verification,
  shell quoting, and pkexec failure command generation.
- Extend shell mocked Electron check to cover update IPC registration and restart.
- Vitest tests for update toast states: available, downloading, installed/restart,
  and failed command copy.
- Manual check on the real Arch package: update prompt appears through Quickshell,
  success shows Restart, dismissing polkit leaves a copyable command.
