#!/bin/bash
# Ordinary unit tests never take control of the attached computer.
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-unit}" in
    unit)
        build=${IPKVM_BUILD_DIR:-"$root/build-server"}
        cmake -S "$root" -B "$build" -DIPKVM_BUILD_VIDEO=OFF -DBUILD_TESTING=ON
        cmake --build "$build" -j2
        ctest --test-dir "$build" --output-on-failure
        if command -v node >/dev/null; then node "$root/tests/mobile-input.cjs"; fi
        ;;
    live)
        python3 "$root/tests/control_smoke.py"
        python3 "$root/tests/agent_api.py"
        ;;
    faults)
        python3 "$root/tests/recovery.py" encoder muxer media supervisor control
        python3 "$root/tests/snapshot_recovery.py"
        ;;
    native)
        python3 "$root/tests/native_video.py"
        ;;
    *) echo "Usage: $0 unit|live|faults|native" >&2; exit 2 ;;
esac
