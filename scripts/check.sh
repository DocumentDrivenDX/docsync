#!/bin/sh
# Type check and tests, with the pinned Bun. Everything fetched stays in the
# git-ignored .tools/ and node_modules/ directories.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
sh scripts/docsync.sh "$root/.tools" setup >/dev/null
bun="$root/.tools/bun-1.4.5/bun"
export BUN_INSTALL="$root/.tools/bun-home" BUN_INSTALL_CACHE_DIR="$root/.tools/bun-cache"
export BUN_RUNTIME_TRANSPILER_CACHE_PATH="$root/.tools/transpiler-cache"
[ -d node_modules/typescript ] || "$bun" install --ignore-scripts --registry=https://registry.npmjs.org
run() { "$bun" --no-install --no-env-file --config=/dev/null "$@"; }
run node_modules/typescript/bin/tsc --project tsconfig.json
run test ./tests
