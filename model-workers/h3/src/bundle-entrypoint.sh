#!/usr/bin/env bash
set -Eeuo pipefail

# Compatibility name for older Provider templates. New deployments use the
# explicit worker-entrypoint.sh so the three runtime stages are visible.
exec /opt/astra/h3/worker-entrypoint.sh "$@"
