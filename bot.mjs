import fs from "node:fs";
import grammY from "grammy";
import { run } from "@grammyjs/runner";
import { CommandGroup } from "@grammyjs/commands";
import { createConversation, conversations } from "@grammyjs/conversations";

// grammY 以 CJS 形式安装，具名导入在 ESM 下不可靠，统一从默认导出解构
// 注意：@grammyjs/auto-retry v2.0.2 与本版 grammY 的 transformer 签名不兼容（prev is not a function），不要接回
const { Bot, InlineQueryResultBuilder, InlineKeyboard, session, InputFile } = grammY;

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
const MODEL_CHAT = env.MODEL_CHAT || "";
// 生图/生视频模型：可选。配置了走 HTTP（显式模型）；不配置则走 MCP（magpie 设置里的默认生图/生视频模型）
const MODEL_IMAGE = env.MODEL_IMAGE || "";
const MODEL_VIDEO = env.MODEL_VIDEO || "";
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
if (!MODEL_CHAT) missing.push("MODEL_CHAT（对话模型/路由组名，必填——对话没有 MCP 通道，只能 HTTP 显式指定）");
if (missing.length) {
  console.error("缺少必填配置：\n  - " + missing.join("\n  - ") + "\n请编辑 .env 后重启");
  process.exit(1);
}

const bot = new Bot(env.BOT_TOKEN);

// ---- 访问控制：仅 OWNER_ID 可用 ----
const DENY = "⛔ 私人助手，不对公众开放。";
const isOwner = (ctx) => ctx.from?.id === OWNER_ID;

// 兜底回复：发送失败（如 bot 被踢出群 403）只记日志，绝不二次抛错
const safeReply = (ctx, text, extra) =>
  ctx.reply(text, extra).catch(e => console.error("[reply fail]", e?.description || e?.message || e));

// 错误信息脱敏：对外消息不暴露部署者的上游域名/URL
function sanitizeUpstream(t) {
  return String(t)
    .replace(/https?:\/\/[^\s"'）)]+/gi, "[上游URL]")
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|cc|cd|me|dev|app|xyz|top|cn|co)\b/gi, "[上游域名]");
}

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

// ---- 生图（配置了 MODEL_IMAGE 走 HTTP；未配置走 MCP，用 magpie 设置里的默认生图模型）----
async function genImage(prompt, size = "1024x1024") {
  if (MODEL_IMAGE) {
    const r = await fetch(`${MAGPIE_BASE}/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${MAGPIE_KEY}` },
      body: JSON.stringify({ model: MODEL_IMAGE, prompt, size }),
      signal: AbortSignal.timeout(320_000),
    });
    if (!r.ok) throw new Error(`magpie image HTTP ${r.status}: ${sanitizeUpstream((await r.text()).slice(0, 120))}`);
    const j = await r.json();
    const url = j.data?.[0]?.url;
    if (!url) throw new Error("上游未返回图片 URL");
    return url;
  }
  // MCP：pending 机制由 mcpTool 统一处理；结果 _meta 里带成品 URL
  const result = await mcpTool("magpie-image__generate_image", { prompt, size }, 330_000);
  const files = result?._meta?.["usemagpie.ai/files"] || [];
  if (files[0]?.url) return files[0].url;
  const m = mcpText(result).match(/https?:\/\/\S+?\.(?:png|webp|jpe?g)/i);
  if (m) return m[0];
  throw new Error("MCP 生图未返回图片 URL，上游实际返回：" + sanitizeUpstream(mcpText(result).slice(0, 200)));
}

// ---- 生视频：配置了 MODEL_VIDEO 走 HTTP；未配置走 MCP ----
// 返回 { url }（公网直链）或 { buffer }（需鉴权下载的内容，由调用方上传）
async function genVideo(prompt, duration = 5) {
  if (MODEL_VIDEO) {
    const auth = { Authorization: `Bearer ${MAGPIE_KEY}` };
    const r0 = await fetch(`${MAGPIE_BASE}/videos`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ model: MODEL_VIDEO, prompt, duration }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r0.ok) throw new Error(`magpie video create HTTP ${r0.status}: ${sanitizeUpstream((await r0.text()).slice(0, 120))}`);
    const j0 = await r0.json();
    const tid = j0.id || j0.task_id;
    if (j0.url || j0.video?.url) return { url: j0.url || j0.video.url };
    if (!tid) throw new Error("未返回视频任务 id");
    const deadline = Date.now() + 330_000;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5000));
      const rr = await fetch(`${MAGPIE_BASE}/videos/${tid}`, { headers: auth, signal: AbortSignal.timeout(30_000) });
      if (!rr.ok) continue;
      const jj = await rr.json();
      const vurl = jj.url || jj.video?.url || jj.result?.url;
      const status = String(jj.status || "");
      if (vurl && (status === "completed" || status === "succeeded" || status === "success" || status === "done")) return { url: vurl };
      if (status === "failed") throw new Error(jj.error || "视频生成失败");
    }
    throw new Error("视频轮询超时（330s）");
  }
  // MCP：pending 机制由 mcpTool 统一处理；成品 URL 需带鉴权下载 → 返回 buffer，由调用方上传
  const result = await mcpTool("magpie-image__generate_video", { prompt, duration }, 330_000);
  const t = mcpText(result);
  const m = t.match(/https?:\/\/[^\s")]+\.mp4/i) || t.match(/https?:\/\/[^\s")]+/i);
  if (!m) throw new Error("MCP 生视频未返回 URL，上游实际返回：" + sanitizeUpstream(t.slice(0, 200)));
  const bin = Buffer.from(await (await fetch(m[0], { headers: { Authorization: `Bearer ${MAGPIE_KEY}` } })).arrayBuffer());
  return { buffer: bin };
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
• <b>回复引用</b>：回复一张图片并输入问题 → 识图；回复一条文字并输入问题 → 结合那条消息回答
  <i>（注意：inline 模式受 Telegram API 限制，无法感知你正在回复哪条消息，引用功能请在和 bot 的对话里用）</i>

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
    const url = await genImage(prompt, size);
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
    const out = await genVideo(prompt);
    if (out.url) await ctx.replyWithVideo(out.url, { caption: prompt.slice(0, 900) });
    else await ctx.replyWithVideo(new InputFile(out.buffer), { caption: prompt.slice(0, 900) });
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
    const answer = await webAnswer(q);
    await ctx.reply(answer.slice(0, 4000));
  } catch (e) {
    console.error("[web]", e);
    safeReply(ctx, `搜索失败：${String(e).slice(0, 300)}`);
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
    safeReply(ctx, `读取失败：${String(e).slice(0, 300)}`);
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
    safeReply(ctx, `执行失败：${String(e).slice(0, 300)}`);
  }
});
commands.command("browser", "操作 magpie 的浏览器", async (ctx) => {
  if (!isOwner(ctx)) return ctx.reply(DENY);
  const action = (ctx.match || "").trim();
  if (!action) return ctx.reply("用法：/browser <action>，如 navigate https://example.com 或 tabs");
  try {
    const result = await mcpTool("magpie-browser__browser", { action });
    await ctx.reply(mcpText(result).slice(0, 4000) || "（无输出）");
  } catch (e) {
    console.error("[browser]", e);
    safeReply(ctx, `失败：${String(e).slice(0, 300)}`);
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
    safeReply(ctx, `调用失败：${String(e).slice(0, 300)}`);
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
  if (p.error) throw new Error(`MCP ${name}: ${sanitizeUpstream(JSON.stringify(p.error).slice(0, 200))}`);
  let result = p.result;
  // magpie 的 20 秒 pending 机制：未完成时返回 pending id，用 generation_result 轮询
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pend = result?._meta?.["usemagpie.ai/pending"];
    if (!pend) break;
    await new Promise(r => setTimeout(r, 5000));
    const pr = await mcpRpc("tools/call", { name: "magpie-image__generation_result", arguments: { id: pend } }, 90_000);
    if (pr.error) throw new Error(`MCP generation_result: ${sanitizeUpstream(JSON.stringify(pr.error).slice(0, 200))}`);
    result = pr.result;
  }
  return result;
}

function mcpText(result) {
  const parts = (result?.content || []).filter(c => c.type === "text").map(c => c.text);
  return parts.join("\n").trim() || JSON.stringify(result).slice(0, 500);
}

// ---- 北京时间串（注入搜索类提示词：网页快照有缓存滞后，模型的「今天」必须以这里为准）----
function cnNow() {
  const s = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "long", day: "numeric", weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  return s + "（北京时间）";
}

// ---- 联网问答：搜索 + 带当前时间的总结（/web 命令与 inline 🌐 共用）----
async function webAnswer(q) {
  const search = await mcpTool("magpie-web-search__web_search", { query: q, count: 5 }, 120_000);
  const searchText = mcpText(search).slice(0, 3000);
  return magpieChat(
    `当前时间：${cnNow()}。\n` +
    `请根据以下搜索结果回答问题，并注明引用了哪条来源。` +
    `注意：搜索结果是网页快照，日期类信息可能滞后一两天；` +
    `涉及「今天/现在/最新」的天气、日期、新闻、比分时，以上面的当前时间为准挑选与今天一致或最新的信息，不要照抄快照里的旧日期。` +
    `\n\n问题：${q}\n\n搜索结果：\n${searchText}`,
  );
}

// ---- 识图：按 file_id 下载并交给 magpie-vision（发图带配文 & 回复图片提问 共用）----
async function analyzePhotoFileId(ctx, fileId, question) {
  const file = await ctx.api.getFile(fileId);
  const bin = await (await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`)).arrayBuffer();
  const dataUrl = "data:image/jpeg;base64," + Buffer.from(bin).toString("base64");
  const result = await mcpTool("magpie-vision__analyze_image", { image: dataUrl, prompt: question }, 180_000);
  return mcpText(result);
}

// ---- 照片 → 识图（走 magpie-vision 的识别模型，不消耗上游生成额度）----
bot.on("message:photo", async (ctx) => {
  if (!isOwner(ctx)) return;
  await ctx.replyWithChatAction("typing");
  try {
    const photo = ctx.message.photo.slice(-1)[0];
    const question = ctx.message.caption?.trim() || "详细描述这张图片的内容。";
    const text = await analyzePhotoFileId(ctx, photo.file_id, question);
    await ctx.reply(text.slice(0, 4000) || "（识图无结果）");
  } catch (e) {
    console.error("[photo]", e);
    safeReply(ctx, `识图失败：${String(e).slice(0, 300)}`);
  }
});

// ---- inline 模式：@<bot用户名> 提示词（任意聊天可用）----
// 结果列表：💬 对话 / 🖼 生图三档（★=当前默认画幅）/ 🎬 生视频两档 / 🌐 联网问答（http 开头另加 📄 读网页）
// 选了之后 chosen_inline_result 才真正调用上游；生成期间每 10 秒原地更新已运行秒数
bot.on("inline_query", async (ctx) => {
  if (!isOwner(ctx)) {
    return ctx.answerInlineQuery(
      [InlineQueryResultBuilder.article("private", "⛔ 私人 bot").text(DENY)],
      { cache_time: 0 },
    );
  }
  console.log("[inline_query]", JSON.stringify(ctx.inlineQuery.query));
  const q = ctx.inlineQuery.query.trim();
  if (!q) return ctx.answerInlineQuery([]);
  const sess = await ctx.session;
  const savedAspect = sess?.aspect || "1:1";
  const star = (k) => (savedAspect === k ? " ★" : "");
  const kb = () => new InlineKeyboard().text("⏳ 生成中", "ignore");
  const results = [
    InlineQueryResultBuilder.article("chat-" + Date.now(), "💬 AI 对话：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
    InlineQueryResultBuilder.article("img1-" + Date.now(), "🖼 生图 1:1" + star("1:1") + "：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
    InlineQueryResultBuilder.article("img16-" + Date.now(), "🖼 生图 16:9" + star("16:9") + "：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
    InlineQueryResultBuilder.article("img9-" + Date.now(), "🖼 生图 9:16" + star("9:16") + "：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
    InlineQueryResultBuilder.article("vid5-" + Date.now(), "🎬 生视频 5秒：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
    InlineQueryResultBuilder.article("vid10-" + Date.now(), "🎬 生视频 10秒：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
    InlineQueryResultBuilder.article("web-" + Date.now(), "🌐 联网问答：" + q.slice(0, 40), { reply_markup: kb() }).text(q),
  ];
  if (/^https?:\/\//i.test(q)) {
    results.push(InlineQueryResultBuilder.article("url-" + Date.now(), "📄 读网页：" + q.slice(0, 40), { reply_markup: kb() }).text(q));
  }
  await ctx.answerInlineQuery(results, { cache_time: 0 });
});

bot.on("chosen_inline_result", async (ctx) => {
  if (!isOwner(ctx)) return;
  console.log("[chosen-raw]", JSON.stringify(ctx.update.chosen_inline_result ?? ctx.chosenInlineResult));
  // 注意：字段名是 result_id（与 Bot API 一致），不是 id！
  const id = ctx.chosenInlineResult.result_id || "";
  const imid = ctx.chosenInlineResult.inline_message_id;
  const q = (ctx.chosenInlineResult.query || "").trim();
  if (!q || !imid) return;

  // 分流
  let branch = "other";
  if (id.startsWith("chat-")) branch = "chat";
  else if (id.startsWith("img1-")) branch = "img1";
  else if (id.startsWith("img16-")) branch = "img16";
  else if (id.startsWith("img9-")) branch = "img9";
  else if (id.startsWith("vid5-")) branch = "vid5";
  else if (id.startsWith("vid10-")) branch = "vid10";
  else if (id.startsWith("web-")) branch = "web";
  else if (id.startsWith("url-")) branch = "url";
  console.log("[branch]", branch);

  // 进度：每 10 秒原地更新已运行秒数
  const t0 = Date.now();
  let done = false;
  const timer = setInterval(() => {
    if (done) return;
    const s = Math.round((Date.now() - t0) / 1000);
    ctx.api.editMessageTextInline(imid, `⏳ 已运行 ${s} 秒…`).catch(() => {});
  }, 10000);

  try {
    if (branch === "chat") {
      const answer = await magpieChat(q);
      done = true;
      await ctx.api.editMessageTextInline(imid, answer.slice(0, 4000), { reply_markup: { inline_keyboard: [] } });
    } else if (branch === "img1" || branch === "img16" || branch === "img9") {
      const aspect = branch === "img1" ? "1:1" : branch === "img16" ? "16:9" : "9:16";
      const url = await genImage(q, ASPECTS[aspect]);
      done = true;
      await ctx.api.editMessageMediaInline(imid, { type: "photo", media: url, caption: q.slice(0, 900) }, { reply_markup: { inline_keyboard: [] } });
      // 画幅记忆：选过的画幅成为默认
      const sess = await ctx.session;
      sess.aspect = aspect;
    } else if (branch === "vid5" || branch === "vid10") {
      const out = await genVideo(q, branch === "vid10" ? 10 : 5);
      done = true;
      if (out.url) {
        await ctx.api.editMessageMediaInline(imid, { type: "video", media: out.url, caption: q.slice(0, 900) }, { reply_markup: { inline_keyboard: [] } });
      } else {
        // MCP 路径：成品需鉴权下载 → 先发到所有者私聊拿 file_id，再编辑 inline 消息
        const sent = await ctx.api.sendVideo(OWNER_ID, new InputFile(out.buffer), { caption: q.slice(0, 900) });
        await ctx.api.editMessageMediaInline(imid, { type: "video", media: sent.video.file_id, caption: q.slice(0, 900) }, { reply_markup: { inline_keyboard: [] } });
      }
    } else if (branch === "web") {
      const answer = await webAnswer(q);
      done = true;
      await ctx.api.editMessageTextInline(imid, answer.slice(0, 4000), { reply_markup: { inline_keyboard: [] } });
    } else if (branch === "url") {
      const fetched = await mcpTool("magpie-web-search__web_fetch", { url: q, max_chars: 12000 }, 120_000);
      const text = mcpText(fetched);
      const summary = await magpieChat(`请用中文总结以下网页内容的要点：\n\n${text.slice(0, 12000)}`);
      done = true;
      await ctx.api.editMessageTextInline(imid, (summary + "\n\n— 原文节选 —\n" + text.slice(0, 1200)).slice(0, 4000), { reply_markup: { inline_keyboard: [] } });
    } else {
      done = true;
      await ctx.api.editMessageTextInline(imid, "未知功能分支");
    }
  } catch (e) {
    done = true;
    console.error("[chosen]", e);
    await ctx.api.editMessageTextInline(imid, `失败：${String(e).slice(0, 300)}`).catch(() => {});
  } finally {
    clearInterval(timer);
  }
});

// ---- 占位按钮回调：inline 结果里的「⏳ 生成中」只是状态展示，点一下立即应答，避免转圈到超时 ----
bot.on("callback_query:data", async (ctx) => {
  await ctx.answerCallbackQuery({
    text: ctx.callbackQuery.data === "ignore" ? "这是状态展示，不能点哦" : "已收到",
  });
});

// ---- 普通文本 → 对话（放最后，命令已被上面的 handler 处理）----
// 支持回复引用：回复图片+提问 → 识图；回复文字+提问 → 引用内容作为上下文
bot.on("message:text", async (ctx) => {
  if (!isOwner(ctx)) return;
  if (ctx.message.text.startsWith("/")) return;
  // inline 结果落地的消息（via_bot 是本 bot）已由 chosen_inline_result 原地编辑出答案，
  // 这里再答一遍群里就会出现两条回复 → 跳过
  if (ctx.message.via_bot) return;
  await ctx.replyWithChatAction("typing");
  try {
    const r = ctx.message.reply_to_message;
    const q = ctx.message.text.trim();
    if (r?.photo) {
      const photo = r.photo.slice(-1)[0];
      const text = await analyzePhotoFileId(ctx, photo.file_id, q || "详细描述这张图片的内容。");
      await ctx.reply(text.slice(0, 4000) || "（识图无结果）"); return;
    }
    if (r?.text) {
      const answer = await magpieChat(
        `我引用了一条消息，请结合它回答我的问题。\n\n【引用的消息】\n${r.text.slice(0, 6000)}\n\n【我的问题】\n${q}`,
      );
      await ctx.reply(answer.slice(0, 4000)); return;
    }
    const answer = await magpieChat(q);
    await ctx.reply(answer.slice(0, 4000));
  } catch (e) {
    safeReply(ctx, `出错了：${String(e).slice(0, 300)}`);
  }
});

bot.catch((err) => console.error("[bot error]", err.error ?? err));

// ---- 进程级保险丝：handler 之外逃逸的异常只记日志，绝不退出进程 ----
// 否则群被踢 403 之类会让进程崩溃 → 更新不确认 → Telegram 重投 → 无限崩溃循环
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e));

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
