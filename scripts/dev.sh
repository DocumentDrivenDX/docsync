#!/bin/sh
# One entry point for local work. Everything it fetches or caches stays in the
# git-ignored .tools/ and node_modules/ directories.
#   sh scripts/dev.sh check          type check and all tests
#   sh scripts/dev.sh build          write dist/release/
#   sh scripts/dev.sh plugin-check [<dir>]
#                                    build, then install into an isolated Claude
#                                    profile, from a stand-in marketplace or from
#                                    a checkout of DocumentDrivenDX/plugins
#   sh scripts/dev.sh publish-plugin <dir>
#                                    build, then copy the plugin into a checkout
#                                    of DocumentDrivenDX/plugins (no push); a
#                                    pushed v<version> tag runs this and pushes
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
# A directory argument is relative to where the caller stands.
dir=
[ -z "${2:-}" ] || dir=$(cd "$2" && pwd)
cd "$root"
case "${1:-check}" in
  lint)
    uv run --script skills/helix/scripts/check-comments.py --base "${BASE:-origin/main}"
    exit
    ;;
esac
sh scripts/docsync.sh "$root/.tools" setup >/dev/null
bun="$root/.tools/bun-1.4.5/bun"
export BUN_INSTALL="$root/.tools/bun-home" BUN_INSTALL_CACHE_DIR="$root/.tools/bun-cache"
export BUN_RUNTIME_TRANSPILER_CACHE_PATH="$root/.tools/transpiler-cache"
run() { "$bun" --no-install --no-env-file --config=/dev/null "$@"; }
[ -d node_modules/typescript ] || "$bun" install --frozen-lockfile --ignore-scripts --registry=https://registry.npmjs.org

case "${1:-check}" in
  check)
    echo "== typecheck"
    run node_modules/typescript/bin/tsc --project tsconfig.json
    echo "ok"
    echo "== tests"
    run test ./tests ;;
  build) run scripts/build.ts ;;
  plugin-check) run scripts/build.ts >/dev/null && run scripts/plugin-check.ts ${dir:+"$dir"} ;;
  publish-plugin)
    [ -n "$dir" ] || { echo "usage: $0 publish-plugin <plugins checkout>" >&2; exit 2; }
    run scripts/build.ts >/dev/null && run scripts/publish-plugin.ts "$dir" ;;
  *) echo "usage: $0 check|build|plugin-check|publish-plugin" >&2; exit 2 ;;
esac
