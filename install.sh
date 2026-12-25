#!/usr/bin/env bash
# grammY AI bot 一键部署
#
# 方式一（一条命令，任意空目录执行）：
#   curl -fsSL https://raw.githubusercontent.com/qianhu111/grammy-ai-bot/master/install.sh | bash -s -- \
#     --token <BOTTOKEN> --owner <你的TG数字ID> --base <magpie网关/v1> --key <gateway key>
#   wget 同理：wget -qO- <同上URL> | bash -s -- --token ...
#   不带参数则为交互模式（逐项询问）
#
# 方式二（仓库目录内就地安装/升级，.env 与会话数据保留）：
#   git clone https://github.com/qianhu111/grammy-ai-bot.git && cd grammy-ai-bot && ./install.sh
set -euo pipefail

REPO="qianhu111/grammy-ai-bot"
BRANCH="master"
APP_DIR="/opt/grammy-ai-bot"

C_G="\033[32m"; C_R="\033[31m"; C_Y="\033[33m"; C_0="\033[0m"
ok()   { echo -e "${C_G}✓${C_0} $*"; }
err()  { echo -e "${C_R}✗${C_0} $*"; }
warn() { echo -e "${C_Y}!${C_0} $*"; }

MODE="interactive"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --token) BOT_TOKEN="$2"; MODE="flags"; shift 2;;
    --owner) OWNER_ID="$2"; MODE="flags"; shift 2;;
    --base)  MAGPIE_BASE="$2"; MODE="flags"; shift 2;;
    --key)   MAGPIE_KEY="$2"; MODE="flags"; shift 2;;
    *) err "未知参数: $1"; exit 1;;
  esac
  shift
done

# ---- 0. 下载器：curl 优先，wget 兜底（Alpine 自带 busybox wget）----
fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else err "需要 curl 或 wget 之一"; exit 1; fi
}

# ---- 交互式询问：优先 stdin，curl|bash 管道模式自动改读终端 ----
ask() { # ask <提示> <结果变量名>
  local prompt="$1" input=""
  if [ -t 0 ]; then
    read -rp "$prompt: " input
  elif [ -e /dev/tty ]; then
    printf "%s" "$prompt: " > /dev/tty
    read -r input < /dev/tty
  else
    input=""
  fi
  printf -v "$2" "%s" "$input"
}

echo "── Telegram AI bot 一键部署 ─────────────────"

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

# ---- 2. 获取项目文件（就地升级时 .env/sessions 自动保留）----
if [ -f "./bot.mjs" ] && [ -f "./package.json" ]; then
  ok "检测到仓库目录，就地安装/升级"
else
  mkdir -p "$(dirname "$APP_DIR")"
  TARBALL=$(mktemp)
  fetch "https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz" "$TARBALL"
  mkdir -p "$APP_DIR"
  tar xzf "$TARBALL" -C "$APP_DIR" --strip-components=1
  rm -f "$TARBALL"
  cd "$APP_DIR"
  ok "项目文件已就位：$APP_DIR"
fi

# ---- 3. 依赖 ----
npm install --no-fund --no-audit 2>&1 | tail -1
ok "依赖安装完成"

# ---- 4. 配置 ----
if [ -f .env ]; then
  warn ".env 已存在，保留现有配置（改配置请直接编辑 .env 后重启服务）"
else
  if [ "$MODE" = "flags" ]; then
    : "${BOT_TOKEN:?缺少 --token}"; : "${OWNER_ID:?缺少 --owner}"
    : "${MAGPIE_BASE:?缺少 --base}"; : "${MAGPIE_KEY:?缺少 --key}"
  else
    ask "Bot Token（@BotFather 创建 bot 后获取）" BOT_TOKEN
    ask "你的 Telegram 数字 ID（给 @userinfobot 发消息查看）" OWNER_ID
    ask "magpie 网关地址（OpenAI 兼容入口，以 /v1 结尾）" MAGPIE_BASE
    ask "magpie gateway key" MAGPIE_KEY
    ask "对话模型/路由组名（必填，如你的 Routing group 或模型名）" MODEL_CHAT
  fi
  {
    echo "BOT_TOKEN=$BOT_TOKEN"
    echo "OWNER_ID=$OWNER_ID"
    echo "MAGPIE_BASE=$MAGPIE_BASE"
    echo "MAGPIE_KEY=$MAGPIE_KEY"
    echo "MODEL_CHAT=$MODEL_CHAT"
    # 以下可选：配置了走 HTTP；不配置走 MCP（magpie 默认生图/生视频模型）
    # MODEL_IMAGE=
    # MODEL_VIDEO=
  } > .env
  chmod 600 .env
fi
ok "配置就绪（.env）"

# ---- 5. token 校验 ----
export $(grep -v '^#' .env | xargs)
if ! curl -s -m 15 "https://api.telegram.org/bot${BOT_TOKEN}/getMe" | grep -q '"ok":true'; then
  err "token 校验失败：检查 BOT_TOKEN 是否正确"
  exit 1
fi
BOT_USER=$(curl -s -m 15 "https://api.telegram.org/bot${BOT_TOKEN}/getMe" | grep -oE '"username":"[^"]*"' | cut -d'"' -f4)
ok "bot token 校验通过（@$BOT_USER）"

# ---- 6. 服务化（systemd + root）----
if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" = "0" ]; then
  cat > /etc/systemd/system/grammy-ai-bot.service <<UNIT
[Unit]
Description=Telegram AI bot (grammY)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$APP_DIR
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
  echo "  建议用 pm2 / supervisor / OpenRC 托管"
fi

echo ""
ok "部署完成！给 @$BOT_USER 发 /start 验证；任意聊天 @$BOT_USER 提示词 = inline 模式"
