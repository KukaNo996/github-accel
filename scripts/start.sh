#!/usr/bin/env bash
# 无 Docker 的一键启动（需 Node 22.5+）
set -euo pipefail
cd "$(dirname "$0")/.."
export NODE_OPTIONS="${NODE_OPTIONS:---experimental-sqlite}"
export DATA_DIR="${DATA_DIR:-./data}"
mkdir -p "$DATA_DIR"
exec node --experimental-sqlite server.js
