#!/usr/bin/env bash
set -euo pipefail

# Paced demo script for the <3-minute Virtax Holiday Hackathon screen recording.
# Usage:
#   ./scripts/demo.sh --sim          # Run against built-in 2-worker CoW simulator
#   ./scripts/demo.sh --live         # Run against live cluster ($VIRTAX_API / $VIRTAX_API_KEY)

MODE="${1:---sim}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ "$MODE" != "--sim" && "$MODE" != "--live" ]]; then
  echo "Usage: $0 [--sim | --live]"
  exit 1
fi

HELD_MS=1500
FLAG=""
if [[ "$MODE" == "--sim" ]]; then
  FLAG="--sim"
  HELD_MS=150
fi

echo "=== [1/5] Initial Cluster State (Stock Virtax Least-Given Placement) ==="
node dist/cli.js status $FLAG
sleep 1.5

echo ""
echo "=== [2/5] Proactive Placement Decision for a New Clone of pnt_pg17_warm_01 ==="
if [[ "$MODE" == "--sim" ]]; then
  node dist/cli.js place --sim --point pnt_pg17_warm_01
else
  FIRST_POINT=$(node dist/cli.js status --json | node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(s.snapshot.points[0]?.id ?? "")')
  if [[ -n "$FIRST_POINT" ]]; then
    node dist/cli.js place --point "$FIRST_POINT"
  fi
fi
sleep 1.5

echo ""
echo "=== [3/5] Computing CoW-Affinity Consolidation & Selective Pinning Plan ==="
node dist/cli.js plan $FLAG
sleep 1.5

echo ""
echo "=== [4/5] Applying Live Migrations (heldStill <= ${HELD_MS}ms) + Selective Point Pins ==="
node dist/cli.js apply $FLAG --held-still-ms "$HELD_MS"
sleep 1.5

echo ""
if [[ "$MODE" == "--sim" ]]; then
  echo "=== [5/5] Full Before/After Benchmark Summary ==="
  node dist/cli.js bench --sim
else
  echo "=== [5/5] Post-Consolidation Cluster Status ==="
  node dist/cli.js status
fi
