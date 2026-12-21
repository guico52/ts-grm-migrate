#!/bin/sh
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/work"
printf 'select 1;\nselect 2;\n' > "$tmp/work/sample.sql"
"${CODE_BIN:?Use the VS Code executable, not its CLI wrapper}" --disable-extensions --disable-workspace-trust --disable-gpu --skip-welcome --skip-release-notes --user-data-dir="$tmp/profile" --extensions-dir="$tmp/extensions" --extensionDevelopmentPath="$PWD/extensions/vscode" --extensionTestsPath="$PWD/extensions/vscode/test.cjs" "$tmp/work"
test -f "$tmp/work/passed"
