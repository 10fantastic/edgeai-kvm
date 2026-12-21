#!/bin/bash
# Unified start/stop/restart/status entrypoint for EdgeAI-KVM
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-}" in
  start)
    bash "$root/scripts/control.sh" start
    bash "$root/scripts/video.sh" start
    ;;
  stop)
    bash "$root/scripts/video.sh" stop || true
    bash "$root/scripts/control.sh" stop || true
    ;;
  restart)
    bash "$root/scripts/video.sh" stop || true
    bash "$root/scripts/control.sh" stop || true
    sleep 1
    bash "$root/scripts/control.sh" start
    bash "$root/scripts/video.sh" start
    ;;
  status)
    systemctl is-active ipkvm-control ipkvm-media ipkvm-video || true
    udc="$(cat /sys/kernel/config/usb_gadget/rockchip/UDC 2>/dev/null || true)"
    if [ -n "$udc" ] && [ -r "/sys/class/udc/$udc/state" ]; then
      cat "/sys/class/udc/$udc/state"
    else
      cat /sys/class/udc/*/state 2>/dev/null || true
    fi
    ;;
  *)
    echo "Usage: $0 start|stop|restart|status" >&2
    exit 2
    ;;
esac
