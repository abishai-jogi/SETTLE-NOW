#!/bin/sh
set -eu
exec node "$(dirname "$0")/e2e-preview-check.mjs" "$@"
