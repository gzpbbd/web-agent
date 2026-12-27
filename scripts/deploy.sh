#!/usr/bin/env bash
# 一键构建并启动生产编排（在服务器上执行）。
#   bash scripts/deploy.sh            # 构建 + 启动（admin/engine/gateway/web/runner-public）
#   bash scripts/deploy.sh private    # 额外启动私有 runner 示例（需先填 RUNNER_PRIVATE*_TOKEN）
set -euo pipefail
cd "$(dirname "$0")/../deploy"
if [ ! -f .env ]; then
  echo "缺少 deploy/.env：先 cp ../.env.production.example .env 并填写" >&2
  exit 1
fi
SUDO=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi
${SUDO} docker compose --env-file .env up -d --build "$@"
${SUDO} docker compose ps
