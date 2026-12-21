#!/bin/sh
# Use a baseline supplied by the protected branch. No writes to Git or the database.
set -eu
: "${TGM_BASELINE:?Set the reviewed history digest or root}"
exec ./node_modules/.bin/tgm central-check --baseline "$TGM_BASELINE" --json
