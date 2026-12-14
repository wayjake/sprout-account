#!/bin/sh
# Run Sprout Account as an always-on macOS LaunchAgent: the production build,
# started at login, restarted if it dies, on a fixed loopback port. This is what
# Claude Code's MCP tools (/mcp) talk to, so the app has to be up for them.
#
#   npm run service:install     # build, write the plist, start it
#   npm run service:restart     # rebuild and restart, after code or schema changes
#   npm run service:uninstall   # stop it and remove the plist
#
# The plist is generated here rather than committed, because it holds this
# machine's absolute paths. Secrets stay in .env, which bun loads from the
# working directory; nothing sensitive goes into the plist.
#
# SPROUT_SERVICE_PORT overrides the port (default 4580). It is deliberately not
# SPROUT_PORT, which the desktop app reads for a different server and ledger.
set -eu

LABEL="local.sprout-account"
PORT="${SPROUT_SERVICE_PORT:-4580}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BUN="$(command -v bun || true)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/sprout-account.log"
DOMAIN="gui/$(id -u)"

if [ -z "$BUN" ]; then
  echo "bun is not on PATH — install it first (https://bun.sh)." >&2
  exit 1
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 \
  && ! launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  echo "Port $PORT is already in use. Pick another: SPROUT_SERVICE_PORT=<port> npm run service:install" >&2
  exit 1
fi

echo "Building…"
(cd "$ROOT" && npx react-router build >/dev/null)

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$BUN</string>
    <string>--bun</string>
    <string>$ROOT/node_modules/@react-router/serve/bin.cjs</string>
    <string>./build/server/index.js</string>
  </array>
  <!-- bun loads .env from here, and DATABASE_PATH is relative to it. -->
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <!-- Loopback only: the app has no login, and /mcp reads files by path. -->
    <key>HOST</key><string>127.0.0.1</string>
    <key>PORT</key><string>$PORT</string>
    <key>NODE_ENV</key><string>production</string>
    <key>PATH</key><string>$(dirname "$BUN"):/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- A crash loop (Turso unreachable at boot, say) retries every 30 s, not 10. -->
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"

echo "Sprout Account is running at http://127.0.0.1:$PORT (MCP: http://localhost:$PORT/mcp)"
echo "Logs: $LOG"
