#!/bin/bash
# ============================================================
#  OpsDesk launcher for Linux / Kylin / UOS (ASCII filename)
#
#  Why this file exists: the Chinese-named "启动.sh" is the nicer
#  entry point, but some unzip tools on minimal Chinese Linux
#  distributions mangle non-ASCII filenames. This ASCII-named
#  entry point always survives extraction intact.
#
#  Usage:
#     bash start.sh
#     chmod +x start.sh && ./start.sh
#     OPSDESK_PORT=5174 bash start.sh
#
#  Press Control + C to stop the server.
# ============================================================
DIR="$(cd "$(dirname "$0")" && pwd)"
. "$DIR/launcher.sh"
