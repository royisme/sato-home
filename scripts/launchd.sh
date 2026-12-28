#!/bin/bash
# install|uninstall|status: the unified CLI owns launchctl and plist operations.
set -eu
exec "$(cd "$(dirname "$0")" && pwd)/homeagent" service "$@"
