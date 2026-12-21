#!/bin/bash
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-}" in
 start)
    python3 "$root/scripts/gadget.py" start
    if ! systemctl is-active --quiet ipkvm-control; then
        systemd-run --unit=ipkvm-control --collect \
            -p Restart=on-failure -p RestartSec=2s -p StartLimitIntervalSec=0 -p TimeoutStopSec=8s \
            "$root/build/ipkvm-server" "$root"
    fi
    echo "Control page: $(python3 "$root/scripts/settings.py" control)/"
    ;;
 stop)
    if [ "$(systemctl show ipkvm-control.service -p LoadState --value)" = loaded ]; then
        systemctl stop ipkvm-control
    fi
    python3 "$root/scripts/gadget.py" restore
    ;;
 status)
    systemctl --no-pager status ipkvm-control
    cat /sys/class/udc/*/state
    ;;
 *) echo "Usage: $0 start|stop|status" >&2; exit 2 ;;
esac
