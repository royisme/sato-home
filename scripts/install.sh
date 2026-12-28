#!/bin/bash
# One-command install; the TypeScript entry owns every step.
set -eu
repo="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo"
exec bun run "$repo/apps/gateway/src/ops/install.ts"
