#!/usr/bin/env bash
# grammY AI bot 一键部署脚本
# 交互模式：  ./install.sh
# 免交互模式：./install.sh --token <BOTTOKEN> --owner <你的TG数字ID> --base <magpie网关/v1> --key <gateway key>
set -euo pipefail
cd "$(dirname "$0")"

C_G="\033[32m"; C_R="\033[31m"; C_Y="\033[33m"; C_0="\033[0m"
ok()   { echo -e "${C_G}✓${C_0} $*"; }
err()  { echo -e "${C_R}✗${C_0} $*"; }
warn() { echo -e "${C_Y}!${C_0} $*"; }

MODE="interactive"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --token) BOT_TOKEN="$2"; shift 2;;
    --owner) OWNER_ID="$2"; shift 2;;
    --base)  MAGPIE_BASE="$2"; shift 2;;
    --key)   MAGPIE_KEY="$2"; shift 2;;
    --noninteractive) MODE="noninteractive"; shift;;
    *) err "未知参数: $1"; exit 1;;
  esac
  shift
done

echo "── Telegram AI bot 部署 ─────────────────"

# ---- 1. Node.js 检查 ----
if ! command -v node >/dev/null 2>&1; then
  err "未安装 Node.js（需要 ≥18）"
  echo "  Debian/Ubuntu:  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs"
  echo "  Alpine:         apk add nodejs npm"
  exit 1
fi
NODE_MAJOR=$(node -v | sed 's/^v//' | cut -d. -f1)
if [ "$NODE_MAJOR" -lt 18 ]; then err "Node.js 版本过低（$(node -v)，需要 ≥18）"; exit 1; fi
ok "Node.js $(node -v)"

# ---- 2. 依赖 ----
npm install --no-fund --no-audit 2>&1 | tail -1
ok "依赖安装完成"

# ---- 3. 配置 ----
if [ -f .env ]; then
  warn ".env 已存在，保留现有配置（如需重配请先删除 .env）"
else
  if [ "$MODE" = "noninteractive" ]; then
    : "${BOT_TOKEN:?免交互模式需提供 --token}"; : "${OWNER_ID:?免交互模式需提供 --owner}"
    : "${MAGPIE_BASE:?免交互模式需提供 --base}"; : "${MAGPIE_KEY:?免交互模式需提供 --key}"
  else
    read -rp "Bot Token（@BotFather 获取）: " BOT_TOKEN
    read -rp "你的 Telegram 数字 ID（@userinfobot 获取）: " OWNER_ID
    read -rp "magpie 网关地址（如 https://muse.example.com/v1）: " MAGPIE_BASE
    read -rp "magpie gateway key: " MAGPIE_KEY
  fi
  {
    echo "BOT_TOKEN=$BOT_TOKEN"
    echo "OWNER_ID=$OWNER_ID"
    echo "MAGPIE_BASE=$MAGPIE_BASE"
    echo "MAGPIE_KEY=$MAGPIE_KEY"
    echo "MODEL_CHAT=auto/glm-5-3-flash"
    echo "MODEL_IMAGE=muse-image"
    echo "MODEL_VIDEO=muse-video"
  } > .env
  chmod 600 .env
fi
ok "配置就绪（.env）"

# ---- 4. 启动验证 ----
export $(grep -v '^#' .env | xargs)
if ! curl -s -m 15 "https://api.telegram.org/bot${BOT_TOKEN}/getMe" | grep -q '"ok":true'; then
  err "token 校验失败：检查 BOT_TOKEN 是否正确"
  exit 1
fi
ok "bot token 校验通过（@$(curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getMe" | grep -oE '"username":"[^"]*"' | cut -d'"' -f4)）"

# ---- 5. 服务化 ----
if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" = "0" ]; then
  cat > /etc/systemd/system/grammy-ai-bot.service <<UNIT
[Unit]
Description=Telegram AI bot (grammY)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$(pwd)
ExecStart=/usr/bin/node bot.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now grammy-ai-bot >/dev/null 2>&1
  sleep 3
  if systemctl is-active --quiet grammy-ai-bot; then
    ok "systemd 服务已启动并设置开机自启（journalctl -u grammy-ai-bot -f 看日志）"
  else
    warn "systemd 服务启动异常：journalctl -u grammy-ai-bot -n 20 排查"
  fi
else
  warn "未检测到 systemd 或非 root 运行，跳过服务化"
  echo "  手动运行:  node bot.mjs"
  echo "  建议用 pm2 / supervisor / rc 脚本托管"
fi

echo ""
ok "部署完成！给 bot 发 /start 验证；任意聊天 @$(curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getMe" | grep -oE '"username":"[^"]*"' | cut -d'"' -f4) 提示词 = inline 模式"
