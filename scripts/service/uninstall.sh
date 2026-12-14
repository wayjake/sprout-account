#!/bin/sh
# Stop the always-on server and remove its LaunchAgent. See install.sh.
set -eu
LABEL="local.sprout-account"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
echo "Removed $LABEL."
