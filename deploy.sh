#!/usr/bin/env bash
# 一键部署：优先 Docker；未安装 Docker 时自动回退到 Node 直启
#
#   ./deploy.sh              # 自动选择（Docker > Node）
#   ./deploy.sh --docker     # 强制 Docker
#   ./deploy.sh --node       # 强制 Node（后台运行，日志 logs/app.log）
#
# 数据统一落在 ./data（SQLite），可用 DATA_DIR 覆盖。
set -euo pipefail
cd "$(dirname "$0")"

MODE="auto"
for arg in "$@"; do
  case "$arg" in
    --docker) MODE="docker" ;;
    --node) MODE="node" ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $arg（可用 --docker / --node）"; exit 1 ;;
  esac
done

if [ -f .env ]; then set -a; . ./.env; set +a; fi
export PORT="${PORT:-3000}"
export DATA_DIR="${DATA_DIR:-./data}"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"

wait_health() {
  local tries="${1:-45}"
  printf '==> 等待健康检查'
  for _ in $(seq 1 "$tries"); do
    if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
      echo " 就绪"
      return 0
    fi
    printf '.'
    sleep 1
  done
  echo " 超时"
  return 1
}

have_docker() { command -v docker >/dev/null 2>&1; }

# 按端口反查监听进程的真实 PID。
# Windows/Git Bash 下 nohup 的 $! 只是包装进程，会先退出，因此启动后需按端口校正。
resolve_pid() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti "tcp:${PORT}" -sTCP:LISTEN 2>/dev/null | head -1
  elif command -v ss >/dev/null 2>&1; then
    ss -lptnH "sport = :${PORT}" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ano 2>/dev/null | grep -E "[:.]${PORT}[[:space:]]+.*LISTENING" | awk '{print $NF}' | head -1
  fi
}

if [ "$MODE" = "auto" ]; then
  if have_docker && docker compose version >/dev/null 2>&1; then MODE="docker"; else MODE="node"; fi
fi

# ---------- Docker 路径 ----------
if [ "$MODE" = "docker" ]; then
  have_docker || { echo "未检测到 docker，请改用 ./deploy.sh --node"; exit 1; }
  docker compose version >/dev/null 2>&1 || { echo "未检测到 docker compose 插件，请改用 ./deploy.sh --node"; exit 1; }
  echo "==> 模式: Docker"
  docker compose up -d --build
  if wait_health 60; then
    docker compose ps
    echo "==> 访问地址: http://127.0.0.1:${PORT}/"
    exit 0
  fi
  echo "!! 启动超时，查看日志: docker compose logs -f"
  exit 1
fi

# ---------- Node 路径（无 Docker 回退） ----------
echo "==> 模式: Node 直启"
command -v node >/dev/null 2>&1 || { echo "未检测到 node；请安装 Node 22.5+ 或改用 Docker"; exit 1; }

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$(node -p 'process.versions.node.split(".")[1]')"
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 5 ]; }; then
  echo "!! 当前 Node $(node -v)，内置 SQLite 需 22.5+"; exit 1
fi

mkdir -p "$DATA_DIR" logs

if curl -fsS "$HEALTH_URL" >/dev/null 2>&1; then
  echo "==> 服务已在运行: http://127.0.0.1:${PORT}/（如需重启请先停止旧进程）"
  exit 0
fi

# 按端口区分 pid 与日志：同目录跑多个端口（如灰度、临时验证）时不互相覆盖
PID_FILE="logs/app-${PORT}.pid"
LOG_FILE="logs/app-${PORT}.log"

echo "==> 后台启动"
nohup node --experimental-sqlite server.js > "$LOG_FILE" 2>&1 &
echo "$!" > "$PID_FILE"

if wait_health 45; then
  REAL_PID="$(resolve_pid)"
  if [ -n "$REAL_PID" ]; then echo "$REAL_PID" > "$PID_FILE"; fi
  echo "    PID $(cat "$PID_FILE")，日志 $LOG_FILE"
  echo "==> 访问地址: http://127.0.0.1:${PORT}/"
  exit 0
fi
echo "!! 启动超时，查看日志: tail -n 50 $LOG_FILE"
# 启动失败时回收自身拉起的进程，避免残留占用端口
kill "$(cat "$PID_FILE")" 2>/dev/null || true
rm -f "$PID_FILE"
exit 1
