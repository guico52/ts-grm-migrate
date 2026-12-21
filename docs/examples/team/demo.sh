#!/bin/sh
# Run in a fresh checkout containing ts-grm-migrate.config.mjs and model.mjs.
set -eu
: "${SOURCE_SHA:?Provide the source revision}"
tgm() { "${TGM_BIN:-./node_modules/.bin/tgm}" "$@" --config ts-grm-migrate.config.mjs --json; }
tgm central --baseline root --source "$SOURCE_SHA" --target memory --app-version demo > generated.json
digest=$(node -p "require('./generated.json').baseline")
tgm central-check --baseline "$digest"
tgm central-history
test -e team.sqlite || touch team.sqlite
tgm plan --pending --out review.json
tgm verify --target memory --plan review.json
