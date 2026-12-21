#!/bin/sh
set -eu
root=$(pwd)
TGM_BIN="$root/dist/bin.mjs" node docs/examples/adopt-recover.mjs
project=$(mktemp -d "$root/.tgm-demo-XXXXXX")
trap 'rm -rf "$project"' EXIT
cp -R docs/examples/team/. "$project/"
cd "$project"
TGM_BIN="$root/dist/bin.mjs" SOURCE_SHA=1111111111111111111111111111111111111111 sh demo.sh
