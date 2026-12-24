import fs from "node:fs";
import grammY from "grammy";
import { run } from "@grammyjs/runner";
import { CommandGroup } from "@grammyjs/commands";
import { createConversation, conversations } from "@grammyjs/conversations";

// grammY 以 CJS 形式安装，具名导入在 ESM 下不可靠，统一从默认导出解构
// 注意：@grammyjs/auto-retry v2 与本版 grammY 的 transformer 签名不兼容（prev is not a function），不要接回
const { Bot, InlineQueryResultBuilder, InlineKeyboard, session } = grammY;

// ---- 配置（来自 .env）----
let env = {};
try {
  env = Object.fromEntries(
    fs.readFileSync(new URL("./.env", import.meta.url), "utf8")
      .split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"))
      .map(l => { const i = l.indexOf("="); return [l.slice(0, i), l.slice(i + 1)]; })
  );
} catch {
  console.error("找不到 .env：请先 cp .env.example .env 并按注释填写");
  process.exit(1);
}
const MAGPIE_BASE = (env.MAGPIE_BASE || "").replace(/\/+$/, "");
const MAGPIE_KEY = env.MAGPIE_KEY || "";
const MODEL_CHAT = env.MODEL_CHAT || "auto/glm-5-3-flash";
const MODEL_IMAGE = env.MODEL_IMAGE || "muse-image";
const MODEL_VIDEO = env.MODEL_VIDEO || "muse-video";
// 私人 bot：只放行 OWNER_ID 对应的 Telegram 账号（在 .env 填你自己的数字 ID）
const OWNER_ID = Number(env.OWNER_ID || 0);
// MCP hub 地址由 MAGPIE_BASE 推导（magpie 网关约定：/v1 → /mcp/magpie/hub）
const MCP_URL = MAGPIE_BASE.replace(/\/v1$/, "") + "/mcp/magpie/hub";
// 会话持久化目录（相对项目根）
const SESSIONS_DIR = new URL("./sessions/", import.meta.url).pathname;

const missing = [];
if (!env.BOT_TOKEN) missing.push("BOT_TOKEN（@BotFather 创建 bot 后获取）");
if (!OWNER_ID) missing.push("OWNER_ID（你自己的 Telegram 数字 ID，防陌生人滥用）");
if (!MAGPIE_BASE) missing.push("MAGPIE_BASE（你的 magpie 网关地址）");
if (!MAGPIE_KEY) missing.push("MAGPIE_KEY（magpie gateway key）");
if (missing.length) {
  console.error("缺少必填配置：\n  - " + missing.join("\n  - ") + "\n请编辑 .env 后重启");
  process.exit(1);
}

const bot = new Bot(env.BOT_TOKEN);

// ---- 访问控制：仅 OWNER_ID 可用 ----
const DENY = "⛔ 私人助手，不对公众开放。";
const isOwner = (ctx) => ctx.from?.id === OWNER_ID;

// ---- magpie 网关 ----
async function magpieChat(text) {
  const r = await fetch(`${MAGPIE_BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${MAGPIE_KEY}` },
    body: JSON.stringify({ model: MODEL_CHAT, messages: [{ role: "user", content: text }], stream: false }),
    signal: AbortSignal.timeout(280_000),
  });
  if (!r.ok) throw new Error(`magpie chat HTTP ${r.status}`);
  const j = await r.json();
  const m = j.choices?.[0]?.message;
  return (m?.content || m?.reasoning_content || "").trim() || "(空回复)";
}

async function magpieImage(prompt, size = "1024x1024") {
  const r = await fetch(`${MAGPIE_BASE}/images/generations`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${MAGPIE_KEY}` },
    body: JSON.stringify({ model: MODEL_IMAGE, prompt, size }),
    signal: AbortSignal.timeout(320_000),
  });
  if (!r.ok) throw new Error(`magpie image HTTP ${r.status}: ${(await r.text()).slice(0, 120)}`);
  const j = await r.json();
  const url = j.data?.[0]?.url;
  if (!url) throw new Error("上游未返回图片 URL");
  return url;
}

async function magpieVideo(prompt, duration = 5) {
  const auth = { Authorization: `Bearer ${MAGPIE_KEY}` };
  const r0 = await fetch(`${MAGPIE_BASE}/videos`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ model: MODEL_VIDEO, prompt, duration }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!r0.ok) throw new Error(`magpie video create HTTP ${r0.status}: ${(await r0.text()).slice(0, 120)}`);
  const j0 = await r0.json();
  const tid = j0.id || j0.task_id;
  if (j0.url || j0.video?.url) return j0.url || j0.video.url;
  if (!tid) throw new Error("未返回视频任务 id");
  // 轮询任务状态（上游: processing → completed/failed）
  const deadline = Date.now() + 330_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    const rr = await fetch(`${MAGPIE_BASE}/videos/${tid}`, { headers: auth, signal: AbortSignal.timeout(30_000) });
    if (!rr.ok) continue;
    const jj = await rr.json();
    const vurl = jj.url || jj.video?.url || jj.result?.url;
    const status = String(jj.status || "");
    if (vurl && (status === "completed" || status === "succeeded" || status === "success" || status === "done")) return vurl;
    if (status === "failed") throw new Error(jj.error || "视频生成失败");
  }
  throw new Error("视频轮询超时（330s）");
}

// ---- 插件：conversations 基础（必须先于 session/createConversation 安装）----
bot.use(conversations());

// ---- 插件：session（本地文件存储）----
function fileStorageAdapter(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    async read(key) {
      try { return JSON.parse(fs.readFileSync(`${dir}/${key}.json`, "utf8")); }
      catch { return undefined; }
    },
    async write(key, value) {
      fs.writeFileSync(`${dir}/${key}.json`, JSON.stringify(value));
    },
  };
}
bot.use(session({
  initial: () => ({}),
  // 默认 key 是 chat.id，但 inline_query 等 update 没有 chat → 会炸；
  // 统一改用 from.id（单用户等价，私聊下与 chat.id 相同）
  getSessionKey: (ctx) => String(ctx.from?.id ?? ctx.chat?.id ?? "unknown"),
  storage: fileStorageAdapter(SESSIONS_DIR),
}));

// ---- 插件：conversations（/cfg 设置画幅比例的引导式流程）----
const ASPECTS = { "1:1": "1024x1024", "16:9": "1792x1024", "9:16": "1024x1792" };

async function cfgConversation(conversation, ctx) {
  if (!isOwner(ctx)) return;
  // 注意：v2 的上下文是第二个参数 ctx（可 replay），不再是 conversation.ctx
  await ctx.reply("选画幅比例，直接回复：1:1 / 16:9 / 9:16（回复 /cancel 取消）");
  const ctx2 = await conversation.waitFor("message:text");
  const v = (ctx2.message?.text || "").trim().toLowerCase();
  if (v.startsWith("/")) return ctx.reply("已取消");
  if (!ASPECTS[v]) return ctx.reply("未识别，保持当前设置");
  // session 不参与对话 replay，写入必须走 external（在外部上下文执行）
  await conversation.external((ctx) => {
    ctx.session.aspect = v;
  });
  await ctx.reply(`已设置画幅：${v}`);
}
bot.use(createConversation(cfgConversation));

// ---- 命令组（注意：command() 返回 Command 对象，不能链式，逐条注册）----
const commands = new CommandGroup();
commands.command("start", "使用说明", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  await ctx.reply(
`🤖 <b>AI 图站助手 · 使用指南</b>

<b>💬 对话</b>
• 直接发文字 — 与 AI 对话
• 发送照片 — 识图（配文可附问题，如「这张图是什么风格」）

<b>🎨 创作（消耗上游模型额度）</b>
• <code>/img 提示词</code> — 生图（画幅由 <code>/cfg</code> 设置）
• <code>/vid 提示词</code> — 生视频（5 秒）
• <b>Inline 模式</b>：在任意聊天的输入框输入 <code>@${ctx.me.username} 提示词</code>，会出现：
  ├ 💬 AI 对话
  ├ 🖼 生图 1:1 / 16:9 / 9:16
  ├ 🎬 生视频 5 秒 / 10 秒
  └ 🌐 联网问答（先搜网再回答）

<b>🌐 信息（免费）</b>
• <code>/web 问题</code> — 联网搜索
• <code>/url 链接</code> — 读网页 + AI 总结要点

<b>⚙️ 设置与高级</b>
• <code>/cfg</code> — 设置默认画幅（1:1 / 16:9 / 9:16）
• <code>/code js代码</code> — 在 magpie 机器上远程执行 JS
• <code>/mcp 工具名 {"参数":"值"}</code> — 直调任意 MCP 工具

<i>🎨 类功能消耗上游模型周额度；其余功能免费不限。</i>`,
    { parse_mode: "HTML" },
  );
});
commands.command("img", "生成图片（消耗上游额度）", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const prompt = (ctx.match || "").trim();
  if (!prompt) return ctx.reply("用法：/img 提示词");
  const msg = await ctx.reply("生成中…（最长约 5 分钟）");
  try {
    const sess = await ctx.session;
    const size = ASPECTS[sess?.aspect] || "1024x1024";
    const url = await magpieImage(prompt, size);
    await ctx.replyWithPhoto(url, { caption: prompt.slice(0, 900) });
    await ctx.api.deleteMessage(ctx.chat.id, msg.message_id);
  } catch (e) {
    console.error("[img]", e);
    await ctx.api.editMessageText(ctx.chat.id, msg.message_id, `生成失败：${String(e).slice(0, 300)}`).catch(() => {});
  }
});
commands.command("vid", "生成视频（消耗上游额度）", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const prompt = (ctx.match || "").trim();
  if (!prompt) return ctx.reply("用法：/vid 提示词");
  const msg = await ctx.reply("视频生成中…（最长约 5 分钟）");
  try {
    const vurl = await magpieVideo(prompt);
    await ctx.replyWithVideo(vurl, { caption: prompt.slice(0, 900) });
    await ctx.api.deleteMessage(ctx.chat.id, msg.message_id);
  } catch (e) {
    console.error("[vid]", e);
    await ctx.api.editMessageText(ctx.chat.id, msg.message_id, `生成失败：${String(e).slice(0, 300)}`).catch(() => {});
  }
});
commands.command("cfg", "设置画幅比例", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  // 注意：新版 @grammyjs/conversations 的访问器是 ctx.conversation（单数），不是 ctx.conversations
  await ctx.conversation.enter("cfgConversation");
});
commands.command("web", "联网搜索（不消耗上游额度）", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const q = (ctx.match || "").trim();
  if (!q) return ctx.reply("用法：/web 问题");
  await ctx.replyWithChatAction("typing");
  try {
    const result = await mcpTool("magpie-web-search__web_search", { query: q, count: 5 });
    await ctx.reply(mcpText(result).slice(0, 4000) || "（无结果）");
  } catch (e) {
    console.error("[web]", e);
    await ctx.reply(`搜索失败：${String(e).slice(0, 300)}`);
  }
});
commands.command("url", "读取网页内容", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const link = (ctx.match || "").trim();
  if (!link) return ctx.reply("用法：/url 网页链接");
  await ctx.replyWithChatAction("typing");
  try {
    const result = await mcpTool("magpie-web-search__web_fetch", { url: link, max_chars: 12000 });
    const text = mcpText(result);
    if (!text) return ctx.reply("（网页无文本内容）");
    const summary = await magpieChat(`请用中文总结以下网页内容的要点：\n\n${text.slice(0, 12000)}`);
    await ctx.reply((summary + "\n\n— 原文节选 —\n" + text.slice(0, 1200)).slice(0, 4000));
  } catch (e) {
    console.error("[url]", e);
    await ctx.reply(`读取失败：${String(e).slice(0, 300)}`);
  }
});
commands.command("code", "在 magpie 机器上执行 JS", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const code = (ctx.match || "").trim();
  if (!code) return ctx.reply("用法：/code <js 代码>（可调用 magpie 的工具）");
  try {
    const result = await mcpTool("run_code", { code });
    await ctx.reply(mcpText(result).slice(0, 4000) || "（无输出）");
  } catch (e) {
    console.error("[code]", e);
    await ctx.reply(`执行失败：${String(e).slice(0, 300)}`);
  }
});
commands.command("mcp", "直调任意 MCP 工具", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const m = (ctx.match || "").trim();
  const sp = m.indexOf(" ");
  if (sp < 0) return ctx.reply("用法：/mcp 工具名 {\"参数\":\"JSON\"}");
  const tool = m.slice(0, sp);
  let args = {};
  try { args = JSON.parse(m.slice(sp + 1)); } catch { return ctx.reply("参数必须是合法 JSON"); }
  try {
    const result = await mcpTool(tool, args);
    await ctx.reply(mcpText(result).slice(0, 4000) || "（无输出）");
  } catch (e) {
    await ctx.reply(`调用失败：${String(e).slice(0, 300)}`);
  }
});
bot.use(commands.middleware());
await commands.setCommands({ api: bot.api });

// ---- MCP 客户端（零依赖裸 JSON-RPC，直连 magpie hub）----
const mcpUrl = MCP_URL;
let mcpSid = null, mcpId = 0;

async function mcpRpc(method, params, timeoutMs = 60_000) {
  const headers = { "Content-Type": "application/json", "Accept": "application/json, text/event-stream", Authorization: `Bearer ${MAGPIE_KEY}` };
  if (mcpSid) headers["Mcp-Session-Id"] = mcpSid;
  const r = await fetch(mcpUrl, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++mcpId, method, params: params ?? {} }), signal: AbortSignal.timeout(timeoutMs) });
  const sid = r.headers.get("Mcp-Session-Id");
  if (sid) mcpSid = sid;
  const text = await r.text();
  const dataLine = text.split("\n").find(l => l.startsWith("data: "));
  return dataLine ? JSON.parse(dataLine.slice(6)) : JSON.parse(text);
}

async function mcpTool(name, args, timeoutMs = 330_000) {
  let p;
  try {
    p = await mcpRpc("tools/call", { name, arguments: args ?? {} }, 90_000);
  } catch (e) {
    mcpSid = null; // 会话失效（magpie 重启等）→ 重连重试一次
    p = await mcpRpc("tools/call", { name, arguments: args ?? {} }, 90_000);
  }
  if (p.error) throw new Error(`MCP ${name}: ${JSON.stringify(p.error).slice(0, 200)}`);
  let result = p.result;
  // magpie 的 20 秒 pending 机制：未完成时返回 pending id，用 generation_result 轮询
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pend = result?._meta?.["usemagpie.ai/pending"];
    if (!pend) break;
    await new Promise(r => setTimeout(r, 5000));
    const pr = await mcpRpc("tools/call", { name: "magpie-image__generation_result", arguments: { id: pend } }, 90_000);
    if (pr.error) throw new Error(`MCP generation_result: ${JSON.stringify(pr.error).slice(0, 200)}`);
    result = pr.result;
  }
  return result;
}

// ---- 照片 → 识图（不消耗 muse；走 magpie-vision 的识别模型）----
bot.on("message:photo", async (ctx) => {
  if (!isOwner(ctx)) return;
  await ctx.replyWithChatAction("typing");
  try {
    const photo = ctx.message.photo.slice(-1)[0];
    const file = await ctx.api.getFile(photo.file_id);
    const bin = await (await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`)).arrayBuffer();
    const dataUrl = "data:image/jpeg;base64," + Buffer.from(bin).toString("base64");
    const question = ctx.message.caption?.trim() || "详细描述这张图片的内容。";
    const result = await mcpTool("magpie-vision__analyze_image", { image: dataUrl, prompt: question }, 180_000);
    await ctx.reply(mcpText(result).slice(0, 4000) || "（识图无结果）");
  } catch (e) {
    console.error("[photo]", e);
    await ctx.reply(`识图失败：${String(e).slice(0, 300)}`);
  }
});

// ---- 普通文本 → 对话（放最后，命令已被上面的 handler 处理）----
bot.on("message:text", async (ctx) => {
  if (!isOwner(ctx)) return;
  if (ctx.message.text.startsWith("/")) return;
  await ctx.replyWithChatAction("typing");
  try {
    const answer = await magpieChat(ctx.message.text);
    await ctx.reply(answer.slice(0, 4000));
  } catch (e) {
    await ctx.reply(`出错了：${String(e).slice(0, 300)}`);
  }
});

bot.catch((err) => console.error("[bot error]", err.error ?? err));

// ---- Runner：并发处理 updates，长生成不阻塞其他消息 ----
const runner = run(bot);
const shutdown = async () => {
  try {
    if (runner.isRunning()) await runner.stop();
  } finally {
    process.exit(0);
  }
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
console.log(new Date().toISOString(), "bot started (runner)");
