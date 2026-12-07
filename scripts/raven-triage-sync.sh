#!/bin/zsh
# launchd wrapper for sync-meeting-notes.py: rotates the log (1 MB x 3) and runs one sync.
LOG_DIR="$HOME/Library/Logs/raven-triage"
LOG="$LOG_DIR/sync.log"
mkdir -p "$LOG_DIR"
if [[ -f "$LOG" && $(stat -f %z "$LOG") -gt 1048576 ]]; then
  for i in 2 1; do [[ -f "$LOG.$i" ]] && mv -f "$LOG.$i" "$LOG.$((i + 1))"; done
  mv -f "$LOG" "$LOG.1"
fi
# The GBrain SSH tunnel (com.gbrain.macmini-tunnel) logs to stderr without rotation: keep the last 2 MB, truncate in place.
TUNNEL_ERR="$HOME/.gbrain/macmini-tunnel.err"
if [[ -f "$TUNNEL_ERR" && $(stat -f %z "$TUNNEL_ERR") -gt 10485760 ]]; then
  tail -c 2097152 "$TUNNEL_ERR" | gzip -c > "$TUNNEL_ERR.1.gz" && : > "$TUNNEL_ERR"
fi
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
exec /usr/bin/python3 "${0:A:h}/sync-meeting-notes.py" "$@" >> "$LOG" 2>&1
