#!/usr/bin/env bash
# Render a .play script on the cluster and fetch the screenshots: tools/shots.sh tools/x.play
set -euo pipefail
cd "$(dirname "$0")/.."
K3S_CPU=2 K3S_MEM=6Gi ../tools/k3s-game.sh smearoo --cmd "mkdir -p out/shots; STARHERMIT_RENDER_CHECK_PNG=out/shots \$STARHERMIT . --render-check --no-motion-blur --script $1 2>&1 | grep -E 'PASS|FAIL|error|panic|Error' | head" --fetch out/shots
