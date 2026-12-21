#!/usr/bin/env bash
# Optional external clipboard_hook example for EdgeAI-KVM (bidirectional).
#
# Configure in config/settings.json:
#   "clipboard_hook": "/usr/local/bin/edgeai-clipboard-hook"
#
# Contract:
#   Write mode (no args, triggered by POST /api/clipboard):
#     Input:  UTF-8 text on stdin (1..65536 bytes)
#     Output: Optional status/error message on stdout/stderr
#     Exit 0 on success, non-zero on error.
#
#   Read mode ($1 == "get", triggered by GET /api/clipboard):
#     Output: Target machine clipboard UTF-8 text on stdout (up to 65536 bytes)
#     Errors: Error details on stderr
#     Exit 0 on success, non-zero on error.
set -euo pipefail

if [ "${1:-}" = "get" ]; then
  # Example stub: replace with SSH + xclip -o / wl-paste / pbpaste / Windows Get-Clipboard
  printf '%s' "Example target clipboard text (replace with target clipboard read command)"
  exit 0
fi

payload="$(cat)"
if [ -z "$payload" ]; then
  echo "Empty clipboard payload" >&2
  exit 2
fi

# Example stub: replace with SSH + xclip / wl-copy / pbcopy / Windows Set-Clipboard
# for your target machine.
echo "Example hook: received ${#payload} chars (replace with target clipboard write command)"
