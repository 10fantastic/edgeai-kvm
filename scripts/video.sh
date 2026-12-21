#!/bin/bash
# Usage: sudo bash scripts/video.sh start|stop|status
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-}" in
    start)
        media_config=$(python3 "$root/scripts/settings.py" render-media)
        media_api=$(python3 "$root/scripts/settings.py" media_api)
        python3 "$root/scripts/edid.py" apply
        if ! systemctl is-active --quiet ipkvm-media.service; then
            systemd-run --unit=ipkvm-media --collect \
                -p Restart=on-failure -p RestartSec=2s -p StartLimitIntervalSec=0 -p TimeoutStopSec=8s \
                "$root/bin/mediamtx" "$media_config"
        fi
        for ((i=0; i<25; i++)); do
            if curl -fsS "$media_api" >/dev/null 2>&1; then
                break
            fi
            sleep 0.2
        done
        curl -fsS "$media_api" >/dev/null
        if ! systemctl is-active --quiet ipkvm-video.service; then
            systemd-run --unit=ipkvm-video --collect \
                -p Restart=on-failure -p RestartSec=2s -p StartLimitIntervalSec=0 -p TimeoutStopSec=8s \
                /bin/bash "$root/scripts/publish-video.sh"
        fi
        echo "Player: $(python3 "$root/scripts/settings.py" player)"
        ;;
    stop)
        for unit in ipkvm-video.service ipkvm-media.service; do
            if [ "$(systemctl show "$unit" -p LoadState --value)" = loaded ]; then
                systemctl stop "$unit"
            fi
        done
        ;;
    status)
        systemctl --no-pager status ipkvm-media.service ipkvm-video.service
        curl -fsS "$(python3 "$root/scripts/settings.py" media_api)"
        echo
        ;;
    *) echo "Usage: $0 start|stop|status" >&2; exit 2 ;;
esac
