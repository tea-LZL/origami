#!/usr/bin/env bash
# Build the vendored Proton Mail frontend (standalone) and stage its
# dist where the Electron shell serves it (../proton-dist).
#
# The vendored tree (proton-webclients/, pinned upstream 468d2801 +
# Origami lift patches) builds from public npm: private-registry
# packages are stubbed locally (stubs/) via pnpm overrides. First run
# installs dependencies (several minutes); later runs reuse them.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/proton-webclients/applications/mail"
export NODE_ENV=production
export TS_NODE_PROJECT="../../tsconfig.webpack.json"

# Prefer the pinned local toolchain when mise is available (developer
# machine). CI installs the same Node/pnpm versions via actions/setup-node
# and runs the plain `pnpm` command below.
if command -v mise >/dev/null 2>&1; then
    TOOLCHAIN=(mise exec node@26.15.1 pnpm@12.30.1 --)
else
    TOOLCHAIN=()
fi

cd "$APP"
if [ ! -d "$ROOT/proton-webclients/node_modules" ]; then
    "${TOOLCHAIN[@]}" pnpm install --ignore-scripts --trust-lockfile
fi
"${TOOLCHAIN[@]}" ./node_modules/.bin/proton-pack build --app-mode=standalone

mkdir -p "$ROOT/proton-dist"
rsync -a --delete "$APP/dist/" "$ROOT/proton-dist/"
echo "Staged frontend build at $ROOT/proton-dist"
