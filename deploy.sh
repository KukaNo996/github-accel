#!/usr/bin/env bash
# 一键部署（Docker）：构建镜像并后台启动，数据落在 ./data
set -euo pipefail
cd "$(dirname "$0")"

if [ -f .env ]; then set -a; . ./.env; set +a; fi

command -v docker >/dev/null 2>&1 || { echo "未检测到 docker，请先安装 Docker"; exit 1; }

echo "==> 构建并启动"
docker compose up -d --build

echo "==> 等待健康检查"
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT:-3000}/api/health" >/dev/null 2>&1; then
    echo "==> 已就绪: http://127.0.0.1:${PORT:-3000}/"
    docker compose ps
    exit 0
  fi
  sleep 1
done

echo "!! 启动超时，请查看日志: docker compose logs -f"
exit 1
