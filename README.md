# Origami

A fast, offline-first desktop email client for Arch Linux (Wayland/Hyprland-first).

See [docs/wiki/index.md](docs/wiki/index.md) for the verified project snapshot
and [docs/PLAN.md](docs/PLAN.md) for the long-term plan.

## Develop

```sh
npm --prefix ui install   # once
cargo tauri dev           # run dev build with hot reload
```

## Build

```sh
cargo tauri build
```

## Install (Arch)

GitHub Actions publishes an Arch package and checksum for version tags. Download
both files from the project's [Releases](https://github.com/tea-LZL/origami/releases),
then install with:

```sh
sha256sum -c origami-<version>-<pkgrel>-x86_64.pkg.tar.zst.sha256
sudo pacman -U ./origami-<version>-<pkgrel>-x86_64.pkg.tar.zst
```

Package dependencies come from the official Arch repositories. A signed pacman
repository is deferred until the application is more mature.

Version tags also publish an unsigned Windows NSIS installer (`*-setup.exe`) in
the same Release. That artifact is **not a supported Windows release** — it is
unsigned and SmartScreen warns on first run.

## Layout

- `crates/origami-core` — backend abstraction, sync engine, local store (UI-agnostic)
- `crates/origami-app` — Tauri shell (window, commands, events)
- `crates/origami-cli` — debug CLI
- `ui/` — Svelte 5 + Vite + TypeScript frontend
- `docs/` — plan and ADRs
- `packaging/arch` — Arch PKGBUILD used by GitHub Actions
