#!/usr/bin/env bash
# Optional external display_hook example for EdgeAI-KVM.
#
# Configure in config/settings.json:
#   "display_hook": "/usr/local/bin/edgeai-display-hook"
#
# Contract:
#   Input:  $1 is one of: status | kvm | monitor | clone | extend | toggle
#   Output: JSON object on stdout:
#     {"ok": true, "mode": "kvm"|"monitor"|"dual", "physicalOn": false, "kvmOn": true, "message": "..."}
#   Exit 0 on success, non-zero on error.
set -euo pipefail

mode="${1:-status}"
case "$mode" in
  status|kvm|monitor|clone|extend|toggle) ;;
  *)
    echo '{"ok":false,"mode":"unknown","physicalOn":false,"kvmOn":false,"message":"Invalid mode"}'
    exit 2
    ;;
esac

# Example stub: replace with SSH / DDC-CI / HDMI-CEC / Windows DisplayConfig command
# for your target machine.
echo '{"ok":true,"mode":"kvm","physicalOn":false,"kvmOn":true,"message":"Example hook: KVM output active"}'
