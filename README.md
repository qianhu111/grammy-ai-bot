# Telegram AI 助手 Bot（grammY + magpie 网关）

基于 [grammY](https://grammy.dev) 框架的私人 Telegram AI 助手 bot，通过 [magpie](https://usemagpie.ai) 网关接入大模型能力：AI 对话、生图、生视频、识图、联网问答，支持 **Inline 模式**（任意聊天 `@bot 提示词` 直接调用）。

## 功能

| 功能 | 用法 | 说明 |
|---|---|---|
| 💬 AI 对话 | 私聊直接发文字 | 走 magpie 路由组 |
| 📷 识图 | 发照片（配文可附问题） | 走 magpie-vision 识别模型 |
| 🖼 生图 | `/img 提示词` | 画幅由 `/cfg` 设置（1:1 / 16:9 / 9:16） |
| 🎬 生视频 | `/vid 提示词` | 5 秒短视频 |
| 🌐 联网搜索 | `/web 问题` | 先搜网出结果 |
| 📄 读网页 | `/url 链接` | 抓取网页 + AI 总结要点 |
| ⚙️ 画幅设置 | `/cfg` | 引导式设置，session 持久化 |
| 🖥 高级 | `/code`、`/mcp` | 远程执行 JS / 直调任意 MCP 工具 |
| **Inline 模式** | 任意聊天 `@bot 提示词` | 💬 对话 / 🖼 生图三档 / 🎬 生视频两档 / 🌐 联网问答，占位消息完成后原地替换 |

生成期间每 10 秒原地更新「⏳ 已运行 x 秒…」进度。

## 前置要求

- **magpie 网关**：已完成模型接入（chat 路由组）、启用了 MCP hub（magpie-image / magpie-web-search / magpie-vision 等 server），且有 gateway key
- **Node.js ≥ 18**
- 一个 Telegram bot（@BotFather 创建）

## 快速开始（一条命令）

**curl**：

```bash
curl -fsSL https://raw.githubusercontent.com/qianhu111/grammy-ai-bot/master/install.sh | bash -s -- \
  --token <BOTTOKEN> \
  --owner <你的TG数字ID> \
  --base https://你的magpie域名/v1 \
  --key <gateway key>
```

**wget**（把第一行换成）：

```bash
wget -qO- https://raw.githubusercontent.com/qianhu111/grammy-ai-bot/master/install.sh | bash -s -- \
  --token <BOTTOKEN> --owner <你的TG数字ID> --base https://你的magpie域名/v1 --key <gateway key>
```

不带任何参数则为**交互模式**（脚本从终端逐项询问，效果相同）。

脚本自动完成：下载项目到 `/opt/grammy-ai-bot` → Node 环境检查 → 依赖安装 → `.env` 生成 → token 校验 → systemd 服务（开机自启）→ 完成提示。

## Docker 部署

```bash
git clone https://github.com/qianhu111/grammy-ai-bot.git && cd grammy-ai-bot
cp .env.example .env && vi .env   # 四个必填项，每行上方有注释说明获取方式
docker compose up -d --build
docker compose logs -f
```

## 手动部署

```bash
git clone https://github.com/qianhu111/grammy-ai-bot.git && cd grammy-ai-bot
npm install
cp .env.example .env
vi .env   # 每一行上方都有注释说明该值去哪里获取；把值填在等号（=）后面即可
node bot.mjs
```

四个必填项：`BOT_TOKEN`（@BotFather）、`OWNER_ID`（你的 TG 数字 ID）、`MAGPIE_BASE`（网关地址）、`MAGPIE_KEY`（gateway key）。

### BotFather 三步（手机可完成）

1. `/newbot` — 创建 bot，拿到 **token**
2. `/setinline` — 选你的 bot，启用 **inline 模式**（任意聊天 `@bot 提示词` 调用）
3. `/setinlinefeedback` — 选你的 bot，选 **100%**（bot 必须收到 chosen_inline_result 才能编辑占位消息）

### 服务化（systemd 示例）

```ini
[Unit]
Description=Telegram AI bot (grammY)
After=network-online.target

[Service]
WorkingDirectory=/opt/grammy-ai-bot
ExecStart=/usr/bin/node bot.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

## Inline 模式说明

- 一次查询返回多个结果：💬 AI 对话 / 🖼 生图（三档画幅）/ 🎬 生视频（两种时长）/ 🌐 联网问答
- 选择结果 → 消息先显示占位 → 上游生成完成 → **原地替换为成品**（对话为文字、图片为 photo、视频为 video）
- 生成期间每 10 秒原地更新「⏳ 已运行 x 秒…」
- inline 对话是单轮（每次查询独立），连续对话请进私聊

## 已知坑（部署前必读）

这些坑都实际踩过，见代码注释：

1. **grammY CJS 具名导入**：grammY 以 CJS 安装，ESM 下 `import { Bot } from "grammy"` 对部分导出不可靠 → 用默认导入解构
2. **`chosenInlineResult.result_id`**：字段名是 `result_id` 不是 `id`——写错永远拿不到所选结果
3. **`ctx.conversation`（单数）**：新版 @grammyjs/conversations 的访问器是单数，且必须先 `bot.use(conversations())` 装基础插件，顺序：conversations 基础 → session → createConversation
4. **session 不参与对话 replay**：对话内写 session 必须走 `conversation.external()`
5. **API 是位置参数**：这个版本的 grammY `editMessageText(chat_id, message_id, text)`、`editMessageTextInline(inline_message_id, text)`、`deleteMessage(chat_id, message_id)` 都是位置参数，且**不兼容** @grammyjs/auto-retry v2 的 transformer 签名（勿混用）
6. **inline_message_id 需要 inline keyboard**：结果不挂键盘的话，chosen 事件里拿不到 inline_message_id，无法编辑占位消息

## License

MIT
