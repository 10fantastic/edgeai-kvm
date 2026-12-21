#!/bin/bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
modprobe ipkvm_hdmiin || echo HDMI-audio-card-unavailable >&2
exec python3 -u "$root/scripts/video-supervisor.py"
