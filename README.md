# Origami

A fast, offline-first desktop email client for Arch Linux (Wayland/Hyprland-first).

See [docs/wiki/index.md](docs/wiki/index.md) for the verified project snapshot
and [docs/PLAN.md](docs/PLAN.md) for the long-term plan.

## Develop

The default UI is the lifted Proton Mail frontend running in the Electron shell
with the Rust core as a JSON-lines sidecar.

```sh
bash shell/build-frontend.sh
cargo build --release -p origami-app --bin origami-sidecar
cd shell && npm ci && npm start
```

## Build

GitHub Actions builds the lifted frontend, the Rust sidecar, and the Arch
package on version tags. To build the package locally:

```sh
cd packaging/arch
makepkg --cleanbuild --force --noconfirm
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

## Layout

- `crates/origami-core` — backend abstraction, sync engine, local store (UI-agnostic)
- `crates/origami-app` — Rust core shell/commands and the `origami-sidecar` binary
- `crates/origami-cli` — debug CLI
- `shell/` — Electron shell serving the lifted frontend
- `proton-webclients/` — vendored Proton Mail frontend with the Origami adapter
- `ui/` — legacy Svelte 5 frontend (dormant during the Proton lift)
- `docs/` — plan and ADRs
- `packaging/arch` — Arch PKGBUILD used by GitHub Actions
