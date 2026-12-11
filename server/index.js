import express from 'express'
import cors from 'cors'
import crypto from 'crypto'
import { promises as fsp, readFileSync } from 'fs'
import path from 'path'
import webPush from 'web-push'
import { createClient } from '@supabase/supabase-js'
import { createMcpClient, loadMcpConfig, saveMcpConfig } from './mcp.js'
import { createCallRouter } from './call.js'

const app = express()
const PORT = process.env.PORT || 3001

// ── Supabase client (service role, server-side only) ──
const SUPABASE_URL = process.env.SUPABASE_URL || ''
const SUPABASE_SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE || ''
let supabaseAdmin = null
// 他上次主动打电话的时间（内存态，重启清零；只用来做 8 小时冷却）
let lastCallInviteAt = 0
// 这次邀请之前的冷却起点：她拒绝接通/没接到时回滚用（邀请被拒不算他「打过」）
let lastCallInviteBefore = 0

// 记一次主动来电。她拒绝/没接时用 /api/call/decline 回滚到 lastCallInviteBefore。
function markCallInvite() {
  lastCallInviteBefore = lastCallInviteAt
  lastCallInviteAt = Date.now()
}
// 未接来电：一轮里没接到几次（内存态，6 小时没动静就归零）。第一次没接后最多再打一次。
let missedCallStreak = 0
let missedCallLastAt = 0
if (SUPABASE_URL && SUPABASE_SERVICE_ROLE) {
  supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE)
}

// ── Model helpers ──
const DEFAULT_MODELS = '[CCMAX]claude-opus-5-5,[CCMAX]claude-opus-4-6,[企业按量]claude-opus-5-5,[k]claude-opus-4-6'

function parseModels(input, fallback = DEFAULT_MODELS) {
  const raw = input || fallback
  return raw.split(',').map(m => m.trim()).filter(Boolean)
}

async function tryModels(models, apiKey, apiBase, makeBody, opts = {}) {
  apiKey = resolveApiKey(apiKey)
  const { stream = false } = opts
  let lastError
  for (let i = 0; i < models.length; i++) {
    const model = models[i]
    try {
      const response = await fetch(`${apiBase}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify(makeBody(model)),
      })

      // Non-2xx → model/relay rejected us outright, try the next one
      if (!response.ok) {
        const errText = await response.text()
        console.warn(`[Model] ❌ "${model}" (HTTP ${response.status}): ${errText.slice(0, 200)}`)
        lastError = new Error(`HTTP ${response.status}: ${errText.slice(0, 200)}`)
        continue
      }

      // 2xx — but relay providers (jiushi.xin) often return 200 with an error
      // body when the model name is invalid / balance exhausted. For non-streaming
      // we read the whole body and validate it before trusting the response.
      if (!stream) {
        const text = await response.text()
        let parsed = null
        try { parsed = JSON.parse(text) } catch {}
        const content = parsed?.choices?.[0]?.message?.content
        const toolCalls = parsed?.choices?.[0]?.message?.tool_calls
        const errMsg = parsed?.error?.message || parsed?.error
        if (errMsg || (!content && !toolCalls && text.trim())) {
          const fr = parsed?.choices?.[0]?.finish_reason
          const u = parsed?.usage
          const uBrief = u ? ` [finish=${fr} completion=${u.completion_tokens} reasoning=${u.completion_tokens_details?.reasoning_tokens ?? '?'}]` : ''
          console.warn(`[Model] ❌ "${model}" error body: ${String(errMsg || text).slice(0, 300)}${uBrief}`)
          lastError = new Error(String(errMsg || 'empty response'))
          continue
        }
        if (i > 0) console.log(`[Model] ✅ Fallback to "${model}"`)
        return { data: parsed, model }
      }

      // Streaming: 200 is the only pre-stream signal available.
      if (i > 0) console.log(`[Model] ✅ Fallback to "${model}"`)
      return { response, model }
    } catch (err) {
      console.warn(`[Model] ❌ "${model}" network: ${err.message}`)
      lastError = err
    }
  }
  throw lastError || new Error('All models failed')
}

async function getRecentChats(limit = 6, userId = null) {
  if (!supabaseAdmin) return []
  try {
    let query = supabaseAdmin
      .from('chat_messages')
      .select('role, content, created_at')
    if (userId) query = query.eq('user_id', userId)
    query = query.order('created_at', { ascending: false }).limit(limit)
    const { data } = await query
    return (data || []).reverse()
  } catch { return [] }
}

async function getUserPersonality() {
  if (!supabaseAdmin) return ''
  try {
    const { data } = await supabaseAdmin
      .from('user_settings')
      .select('system_prompt')
      .limit(1)
    // Use data[0] instead of .single() — won't throw on 0 or multiple rows
    return data?.[0]?.system_prompt || ''
  } catch { return '' }
}

// ── Get API config (model/key/base) from user_settings, so frontend changes sync to backend ──
async function getUserApiConfig() {
  if (!supabaseAdmin) return {}
  try {
    const { data } = await supabaseAdmin
      .from('user_settings')
      .select('api_model, api_key, api_base')
      .limit(1)
    return data?.[0] || {}
  } catch { return {} }
}

// ── Get study context (memo: portrait + promises) for injection into chat/nudge ──
async function getStudyContext() {
  if (!supabaseAdmin) return ''
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return ''

    let text = ''

    // Portrait
    try {
      const { data: portrait } = await supabaseAdmin.from('memo_portrait')
        .select('content').eq('user_id', uid).single()
      if (portrait?.content) {
        text += `\n\n[关于小湾的画像，请务必记住]\n${portrait.content}`
      }
    } catch {}

    // Active promises
    try {
      const { data: promises } = await supabaseAdmin.from('memo_promises')
        .select('content, tags, entry_date')
        .eq('user_id', uid)
        .eq('status', 'active')
        .order('created_at', { ascending: false })
      if (promises?.length > 0) {
        text += `\n\n[小湾的承诺/备忘录，可以在合适时自然提及]\n`
        text += promises.map(p => {
          const tags = p.tags?.length ? ` [${p.tags.join(', ')}]` : ''
          return `- ${p.entry_date}${tags} ${p.content}`
        }).join('\n')
      }
    } catch {}

    return text
  } catch { return '' }
}

// ── Web Push config ──
webPush.setVapidDetails(
  'mailto:zufallfaherty@gmail.com',
  'BIJHn8BDhMVnhaisl29-OhL7mmx37cPNijwY8FF2i1mF7XT3aroVDcsHMeWBYeb8jFzzrQBHqREgLQRZH263EQY',
  'bEkBaHXD0GJ53pSKjqd9qjXYRleHOPf3kd44pNO9gRw'
)

// ── Pushover config ──
const PUSHOVER_USER = process.env.PUSHOVER_USER || ''
const PUSHOVER_TOKEN = process.env.PUSHOVER_TOKEN || ''

// ── In-memory stores ──
const nudgeMessages = []
const pushSubscriptions = []

// ── Nudge xiaohongshu visit budget: at most 3 visits per day (China time) ──
let xhsVisitCount = 0
let xhsVisitDate = '' // 'YYYY-MM-DD' in China time
let lastXhsExpiryAlert = 0 // 上次推送「登录过期」提醒的时间戳，用于限流
let xhsReloginBusyUntil = 0 // 重新登录并发锁：4 分钟窗口内只弹一次码，避免多码互相覆盖
const XHS_DAILY_VISIT_LIMIT = 3
const XHS_MAX_TOOLS_PER_VISIT = 10
// 主动推送（nudge）单次输出的 token 上限。包含模型的思考 token，
// 200 太小（2026.11.07 起 opus-5-5 默认思考把额度吃光、正文返回空）
const NUDGE_MAX_TOKENS = 2000
// Xiaohongshu tools safe for a nudge "browse" visit (exclude login/logout/publish)
const XHS_NUDGE_SAFE_TOOLS = new Set([
  'list_feeds', 'search_feeds', 'get_feed_detail', 'get_my_profile', 'user_profile',
  'like_feed', 'favorite_feed', 'post_comment_to_feed', 'reply_comment_in_feed',
  'get_unread_count', 'list_notifications',
])

// ── 记忆块缓存：同一段对话内复用，让它进入稳定前缀走缓存打折 ──
// 以前每句都重新 breath 检索、并把结果挂在最后一条消息前 → 记忆永远在缓存
// 前缀之外，每轮全价（约 2,200 字 ≈ ¥0.037/条）。
// 现在：10 分钟内且话题相近 → 复用上次的记忆块（内容一字不改）；
//       话题明显切换、或久聊中断 → 重新检索一次。
const memoryCache = { text: '', at: 0, query: '' }
const MEMORY_MIN_REUSE = 5 * 60 * 1000   // 5 分钟内无条件复用（成本已很低，刷新得更勤，新记忆更快露面）
const MEMORY_TTL = 15 * 60 * 1000        // 15 分钟还没重检，强制换一批

// 粗粒度话题相似度：去空白后的字符集合重叠率。中文按字符判断足够——
// 阈值偏低(0.3)：普通聊天每句用词差别很大，阈值高了会两句一重检、把缓存打碎。
// 空 query（"嗯""在吗"）视为同类直接复用。
function querySimilar(a, b) {
  if (!a || !b) return true
  const sa = new Set(String(a).replace(/\s+/g, ''))
  const sb = new Set(String(b).replace(/\s+/g, ''))
  let hit = 0
  for (const c of sa) if (sb.has(c)) hit++
  return hit / Math.max(1, sa.size) >= 0.3
}

app.use(cors())
app.use(express.json({ limit: '10mb' }))

// ── 中转站预设（设置页快捷切换）──
// 存在服务器 /data/relay-presets.json（不打包进前端代码）；前端只负责展示和选择。
app.get('/api/relay-presets', async (req, res) => {
  try {
    const raw = await fsp.readFile(process.env.RELAY_PRESETS_PATH || '/data/relay-presets.json', 'utf8')
    const cfg = JSON.parse(raw)
    // 绝不把密钥返回给前端：前端只需知道站点名/地址/模型，密钥由后端按名字取用
    res.json({ sites: (cfg.sites || []).map(({ key, ...rest }) => rest) })
  } catch {
    res.json({ sites: [] })
  }
})

// 前端传来 `__relay__:<站点名>` 时，从服务器预设里取真实密钥（密钥永不离开服务器）
function resolveApiKey(key) {
  if (typeof key !== 'string' || !key.startsWith('__relay__:')) return key
  try {
    const name = key.slice('__relay__:'.length)
    const cfg = JSON.parse(readFileSync(process.env.RELAY_PRESETS_PATH || '/data/relay-presets.json', 'utf8'))
    const site = (cfg.sites || []).find((s) => s.name === name)
    return site?.key || ''
  } catch {
    return ''
  }
}

// 通话功能：打字 → 语音回复
app.use('/api/call', createCallRouter(supabaseAdmin, { callOmbreTool, parseBreathResponse, getStudyContext }))

// ── Ombre-Brain MCP client (memory engine) ──
const OMBRE_BRAIN_URL = process.env.OMBRE_BRAIN_URL || ''
const ombreClient = OMBRE_BRAIN_URL ? createMcpClient(`${OMBRE_BRAIN_URL}/mcp`) : null

async function callOmbreTool(toolName, args = {}) {
  if (!ombreClient) return null
  return await ombreClient.callTool(toolName, args)
}

// ── Built-in web search (no extra MCP server or API key needed) ──
// Reads Bing's HTML result page, which is free and reachable from the HK box.
// Good enough for "what happened today / how much is X" questions, and lets
// Claude verify facts instead of answering from stale memory.
const WEB_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

const decodeEntities = (s) => String(s)
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')

const stripTags = (html) =>
  decodeEntities(String(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()

// Bing wraps result links in /ck/a?...&u=a1<base64url>
function unwrapBingUrl(href) {
  try {
    const u = new URL(decodeEntities(href), 'https://www.bing.com')
    const v = u.searchParams.get('u')
    if (u.hostname.endsWith('bing.com') && v && v.startsWith('a1')) {
      return Buffer.from(v.slice(2), 'base64url').toString('utf8')
    }
  } catch {}
  return decodeEntities(href)
}

// Self-hosted SearXNG (docker service `searxng`) — aggregates several engines
// and returns JSON. Bing's HTML page alone proved unreliable: for long-tail
// queries it served a "results-looking" page whose items were unrelated
// (searching a Monet painting returned video sites), so it is only the fallback.
const SEARXNG_URL = process.env.SEARXNG_URL || 'http://searxng:8080'

async function searxngSearch(query, limit = 6) {
  const url = `${SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json&safesearch=0`
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`searxng HTTP ${res.status}`)
  const json = await res.json()
  const results = Array.isArray(json?.results) ? json.results : []
  return results
    .filter((r) => r?.title && r?.url)
    .slice(0, limit)
    .map((r) => ({ title: String(r.title), url: String(r.url), snippet: String(r.content || '').slice(0, 320) }))
}

async function bingSearch(query, limit = 6) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&form=QBLH&cc=CN&setlang=zh-CN`
  const res = await fetch(url, {
    headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6' },
    signal: AbortSignal.timeout(12000),
  })
  if (!res.ok) throw new Error(`search failed: HTTP ${res.status}`)
  const html = await res.text()
  const items = []
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/g
  let m
  while ((m = blockRe.exec(html)) && items.length < limit) {
    const block = m[0]
    const link = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!link) continue
    const snippet = block.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    const title = stripTags(link[2])
    if (!title) continue
    items.push({
      title,
      url: unwrapBingUrl(link[1]),
      snippet: snippet ? stripTags(snippet[1]).slice(0, 320) : '',
    })
  }
  return items
}

async function webSearch(query, limit = 6) {
  if (!query.trim()) return '搜索关键词为空。'
  let items = []
  let source = 'searxng'
  try {
    items = await searxngSearch(query, limit)
  } catch (e) {
    console.error('[web] searxng failed:', e.message)
  }
  if (!items.length) {
    source = 'bing'
    try { items = await bingSearch(query, limit) } catch (e) { console.error('[web] bing failed:', e.message) }
  }
  if (!items.length) return `没有找到「${query}」的结果。`
  console.log(`[web] search "${query}" via ${source}: ${items.length} results`)
  return items.map((it, i) => `${i + 1}. ${it.title}\n${it.url}\n${it.snippet}`).join('\n\n')
}

async function webFetch(url) {
  const target = new URL(url)
  if (!/^https?:$/.test(target.protocol)) throw new Error('only http/https')
  const res = await fetch(target, {
    headers: { 'User-Agent': WEB_UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  })
  const type = res.headers.get('content-type') || ''
  if (!/text\/(html|plain)/i.test(type)) throw new Error(`unsupported content: ${type}`)
  const html = await res.text()
  const text = stripTags(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, '\n')
  )
  return `${res.url}\n\n${text.slice(0, 6000)}`
}

const WEB_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'web__search',
      description: '联网搜索网页。遇到实时信息（新闻、赛事、价格、政策、这两天发生的事）或你不确定的事实，先搜索再回答，不要凭记忆编造。返回标题、链接和摘要。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索关键词，尽量具体' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web__fetch',
      description: '打开一个网页并读取正文。搜索之后想看某个页面的具体内容时使用。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '完整网址，http/https' } },
        required: ['url'],
      },
    },
  },
]

// Built-in tools also appear in the toolbox, under the pseudo-server "web".
// A missing `enabled.web` entry means "never touched" → on by default.
const WEB_BUILTIN = {
  name: 'web',
  displayName: '联网',
  url: '内置功能，不用配置',
  builtin: true,
  tools: [
    { name: 'search', description: '联网搜索网页：实时新闻、价格、赛事、最近发生的事' },
    { name: 'fetch', description: '打开一个网页并读取正文' },
  ],
}

function enabledWebTools() {
  const cfg = loadMcpConfig()
  const saved = cfg.enabled?.web
  return new Set(Array.isArray(saved) ? saved : WEB_BUILTIN.tools.map((t) => t.name))
}

// ── MCP registry: multiple servers + tool discovery + enable/disable ──
const mcpClients = new Map()    // server name -> client
const mcpToolsCache = new Map() // server name -> { tools, at }

function getMcpClient(name, url) {
  let c = mcpClients.get(name)
  if (!c) { c = createMcpClient(url); mcpClients.set(name, c) }
  return c
}

async function discoverTools(server) {
  const cached = mcpToolsCache.get(server.name)
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.tools
  const client = getMcpClient(server.name, server.url)
  const tools = await client.listTools()
  mcpToolsCache.set(server.name, { tools, at: Date.now() })
  return tools
}

function sanitizeName(s) {
  return String(s || '').replace(/[^a-zA-Z0-9_-]/g, '_')
}

// Build the OpenAI "tools" array from every enabled tool across servers.
async function getEnabledOpenAITools() {
  const cfg = loadMcpConfig()
  const enabledMap = cfg.enabled || {}
  const out = []
  for (const server of cfg.servers || []) {
    if (!server.url) continue
    const enabledTools = enabledMap[server.name] || []
    if (enabledTools.length === 0) continue
    let tools = []
    try { tools = await discoverTools(server) } catch { tools = [] }
    const byName = new Map(tools.map((t) => [t.name, t]))
    const srv = sanitizeName(server.name)
    for (const toolName of enabledTools) {
      const t = byName.get(toolName)
      if (!t) continue
      const schema = t.inputSchema && typeof t.inputSchema === 'object'
        ? t.inputSchema
        : { type: 'object', properties: {} }
      out.push({
        type: 'function',
        function: {
          name: `${srv}__${toolName}`,
          description: (t.description || t.name || '').slice(0, 1000),
          parameters: schema,
        },
      })
    }
  }
  const webOn = enabledWebTools()
  for (const def of WEB_TOOL_DEFS) {
    const short = def.function.name.split('__').pop()
    if (webOn.has(short)) out.push(def)
  }
  const keOn = enabledKeTools()
  for (const def of KE_TOOL_DEFS) {
    const short = def.function.name.split('__').pop()
    if (keOn.has(short)) out.push(def)
  }
  return out
}

// Execute an OpenAI tool call by its namespaced name ("server__tool").
async function executeOpenAITool(fullName, argsStr) {
  if (fullName === 'ke_store__view') return await keStoreToolResult()
  if (fullName === 'web__search' || fullName === 'web__fetch') {
    let args = {}
    try { args = JSON.parse(argsStr || '{}') } catch {}
    if (fullName === 'web__search') return await webSearch(String(args.query || '').slice(0, 300))
    return await webFetch(String(args.url || ''))
  }
  const sep = fullName.indexOf('__')
  if (sep < 0) throw new Error(`unknown tool: ${fullName}`)
  const srvName = fullName.slice(0, sep)
  const toolName = fullName.slice(sep + 2)
  const cfg = loadMcpConfig()
  const server = (cfg.servers || []).find((s) => sanitizeName(s.name) === srvName)
  if (!server) throw new Error(`unknown server: ${srvName}`)
  let args = {}
  try { args = JSON.parse(argsStr || '{}') } catch {}
  const client = getMcpClient(server.name, server.url)
  const result = await client.callTool(toolName, args)
  return result ?? '(no result)'
}

// ── Xiaohongshu login helpers（后端自查，不经过 AI 模型，0 token）──
function getXhsServer() {
  const cfg = loadMcpConfig()
  return (cfg.servers || []).find((s) => sanitizeName(s.name) === 'xiaohongshu')
}

async function checkXhsLogin() {
  try {
    const server = getXhsServer()
    if (!server) return null
    const client = getMcpClient(server.name, server.url)
    // 用 check_login_status：读真实登录态（返回「✅ 已登录」/「❌ 未登录」）。
    // 不用 get_unread_count：访客/风控冷却态下通知未读数也是 0，会永远误判为「已登录」。
    return await client.callTool('check_login_status', {})
  } catch { return null }
}

function isXhsLoggedIn(statusText) {
  if (typeof statusText !== 'string' || !statusText) return false
  // 未登录 / 检查失败 / 报错 → 视为未登录
  if (/未登录|失败|error/i.test(statusText)) return false
  // check_login_status 明确返回「✅ 已登录」
  return statusText.includes('已登录')
}

// ── 环境感知（weather-sense）后端预查：早上7点查天气→体感句，直接注入 prompt ──
function getWeathersenseServer() {
  const cfg = loadMcpConfig()
  return (cfg.servers || []).find((s) => sanitizeName(s.name) === 'weathersense')
}

async function getWeatherSenseFeeling() {
  try {
    const server = getWeathersenseServer()
    if (!server) return null
    // 体感句 + 今天接下来走专用 /feeling 接口（不走 MCP 工具，避免污染聊天工具箱）
    const url = server.url.replace(/\/mcp$/, '/feeling')
    const resp = await fetch(url)
    if (!resp.ok) return null
    const j = await resp.json()
    // feeling=体感句；today=「今天接下来」句（不带前缀，注入时统一加一次）
    return { feeling: j.feeling || '', today: j.today || '' }
  } catch { return null }
}

// Run the agentic tool loop: keep calling the model until it stops asking for tools.
// maxToolCalls > 0 caps the total number of tool invocations (e.g. nudge's 10-per-visit budget); 0 = unlimited.
const MAX_TOOL_RESULT_CHARS = 4000 // cap tool output (xiaohongshu can return huge pages)
async function runToolLoop(apiMessages, openAITools, { temperature, maxTokens, maxToolCalls = 0 }, apiKey, apiBase, models) {
  const messages = [...apiMessages]
  const toolCallsUsed = []
  // Round cap: for bounded visits use the tool budget (≥1 tool per round); otherwise a safe default
  const MAX_ROUNDS = maxToolCalls > 0 ? maxToolCalls : 5

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { data } = await tryModels(models, apiKey, apiBase, (m) => {
      const body = { model: m, messages, temperature, max_tokens: maxTokens }
      if (openAITools && openAITools.length > 0) body.tools = openAITools
      return body
    })

    // 诊断：中转站回报的真实用量（对照账单，看钱到底花在输入/输出/缓存哪里）
    const u = data.usage
    if (u) {
      const cached = u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0
      const cacheWrite = u.cache_creation_input_tokens ?? 0
      console.log(`[Usage] round=${round} in=${u.prompt_tokens ?? '?'} out=${u.completion_tokens ?? '?'} cachedRead=${cached} cacheWrite=${cacheWrite} tools=${openAITools?.length || 0}`)
    }

    const msg = data.choices?.[0]?.message
    const toolCalls = msg?.tool_calls
    if (!toolCalls || toolCalls.length === 0) {
      return { content: msg?.content || '', toolCalls: toolCallsUsed }
    }

    // Only run the tool calls that still fit in this visit's budget (keeps history consistent)
    const budget = maxToolCalls > 0 ? Math.max(0, maxToolCalls - toolCallsUsed.length) : toolCalls.length
    const runCalls = budget >= toolCalls.length ? toolCalls : toolCalls.slice(0, budget)

    // Append the assistant message (with the tool_calls we're actually going to run)
    messages.push({
      role: 'assistant',
      content: msg.content || '',
      tool_calls: runCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.function?.name, arguments: tc.function?.arguments || '{}' },
      })),
    })

    // Execute each tool and append the result
    for (const tc of runCalls) {
      const fnName = tc.function?.name
      let resultText
      try {
        resultText = await executeOpenAITool(fnName, tc.function?.arguments)
      } catch (err) {
        resultText = 'ERROR: ' + err.message
      }
      let args = {}
      try { args = JSON.parse(tc.function?.arguments || '{}') } catch {}
      toolCallsUsed.push({ name: fnName, args })
      let toolContent = typeof resultText === 'string' ? resultText : JSON.stringify(resultText)
      if (toolContent.length > MAX_TOOL_RESULT_CHARS) {
        toolContent = toolContent.slice(0, MAX_TOOL_RESULT_CHARS) + '\n…(内容过长已截断)'
      }
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: toolContent,
      })
    }

    // Budget exhausted → force a final answer with no tools
    if (maxToolCalls > 0 && toolCallsUsed.length >= maxToolCalls) {
      messages.push({ role: 'user', content: '（工具调用次数已到上限，请基于已有信息直接给出最终回复，不要再调用工具）' })
      const { data: finalData } = await tryModels(models, apiKey, apiBase,
        (m) => ({ model: m, messages, temperature, max_tokens: maxTokens })
      )
      return { content: finalData.choices?.[0]?.message?.content || '', toolCalls: toolCallsUsed }
    }
  }

  return { content: '（工具调用轮次过多，已停止）', toolCalls: toolCallsUsed }
}

// Ombre-Brain 容器时区是 UTC，记忆桶里的时间也是 UTC；展示/注入前统一转北京时间（+8）
function bucketTimeToBeijing(str) {
  const m = String(str || '').match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2})[-:](\d{2})[-:](\d{2})/)
  if (!m) return null
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  const y = d.getUTCFullYear(), mo = p(d.getUTCMonth() + 1), da = p(d.getUTCDate())
  const h = p(d.getUTCHours()), mi = p(d.getUTCMinutes()), s = p(d.getUTCSeconds())
  return {
    date: `${y}-${mo}-${da} ${h}:${mi}`, // 注入 prompt 用
    short: `${y}-${mo}-${da}`,            // 只显示日期用
    iso: `${y}-${mo}-${da}T${h}:${mi}:${s}+08:00`, // 前端 new Date() 用
  }
}

// ── Parse breath markdown response into bucket objects ──
function parseBreathResponse(text) {
  if (!text) return []
  const buckets = []
  const sections = text.split(/\[bucket_id:([^\]]+)\]/)
  for (let i = 1; i < sections.length; i += 2) {
    const id = sections[i].trim()
    const block = (sections[i + 1] || '').trim()
    const lines = block.split('\n').filter(l => {
      const t = l.trim()
      return t && !t.startsWith('[') && !t.startsWith('#') && !t.startsWith('=') && !t.startsWith('---') && !t.includes('记忆桶:')
    })
    const content = lines.join('\n').trim()
    const pinned = block.includes('[核心准则]')
    const resolved = block.includes('[已释怀]')
    const wm = block.match(/\[权重:([\d.]+)\]/)
    // 记忆引擎在 [bucket_id:...] 前面输出了 `[YYYY-MM-DD HH:MM]`（北京时间），
    // 取上一次分隔后到本 id 之间最后一个日期标签。
    let date = ''
    const headMatch = (sections[i - 1] || '').match(/\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s*$/)
    if (headMatch) {
      date = headMatch[1]
    } else {
      // 老格式兜底：正文里自带「记忆桶: 2026-11-03 09-00-00」（UTC）
      const dm = block.match(/记忆桶:\s*(\d{4})-(\d{2})-(\d{2})\s+(\d{2})-(\d{2})-(\d{2})/)
      if (dm) {
        const bj = bucketTimeToBeijing(`${dm[1]}-${dm[2]}-${dm[3]} ${dm[4]}-${dm[5]}-${dm[6]}`)
        date = bj ? bj.date : `${dm[1]}-${dm[2]}-${dm[3]} ${dm[4]}:${dm[5]}`
      }
    }
    buckets.push({ id, content, pinned, resolved, date, weight: wm ? parseFloat(wm[1]) : 0 })
  }
  return buckets
}

// ── Cleanup bad buckets ──
app.post('/api/forget', async (req, res) => {
  const { bucket_id } = req.body
  if (!bucket_id) return res.json({ deleted: false, reason: 'missing bucket_id' })
  const result = await callOmbreTool('trace', { bucket_id, delete: true })
  res.json({ deleted: true, bucket_id, result })
})

let saveChatCount = 0

// ── Save chat messages (server-side, bypasses RLS) ──
app.post('/api/save-chat', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    saveChatCount++
    const { user_id, session_id, session_name, messages } = req.body
    console.log(`[SaveChat] msgs=${messages?.length || 0} bytes=${req.headers['content-length'] || '?'}`)
    if (!user_id || !session_id) return res.json({ ok: false, error: 'missing params' })

    // Upsert session (frontend always sends valid UUIDs now)
    const { error: sessErr } = await supabaseAdmin.from('chat_sessions').upsert({
      id: session_id, user_id, name: session_name || '新对话',
      updated_at: new Date().toISOString()
    }, { onConflict: 'id' })
    if (sessErr) {
      console.error('Session upsert error:', JSON.stringify(sessErr))
      return res.json({ ok: false, error: 'session upsert failed: ' + JSON.stringify(sessErr) })
    }

    // Upsert messages (cap at 600 to bound payload, frontend limits to 500)
    if (messages && messages.length > 0) {
      const capped = messages.length > 600 ? messages.slice(-600) : messages
      const rows = capped.map(m => ({
        id: m.id, session_id, user_id,
        role: m.role, content: m.content || '',
        attachments: m.attachments || [],
        created_at: m.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString(),
      }))
      for (let i = 0; i < rows.length; i += 50) {
        const { error: msgErr } = await supabaseAdmin.from('chat_messages').upsert(rows.slice(i, i + 50), { onConflict: 'id' })
        if (msgErr) {
          console.error('Message upsert error:', JSON.stringify(msgErr))
          return res.json({ ok: false, error: 'message upsert failed: ' + JSON.stringify(msgErr) })
        }
      }
    }
    res.json({ ok: true, session_id })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Save user settings (server-side, bypasses RLS) ──
app.post('/api/save-settings', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const { user_id, ...settings } = req.body
    if (!user_id) return res.json({ ok: false, error: 'missing user_id' })
    const { error } = await supabaseAdmin
      .from('user_settings')
      .upsert({ user_id, ...settings, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })
    if (error) return res.json({ ok: false, error: error.message })
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Load sessions (server-side, bypasses RLS) ──
app.get('/api/load-sessions', async (req, res) => {
  if (!supabaseAdmin) return res.json({ data: [] })
  const { user_id } = req.query
  if (!user_id) return res.json({ data: [] })
  try {
    const { data, error } = await supabaseAdmin
      .from('chat_sessions')
      .select('*')
      .eq('user_id', user_id)
      .order('updated_at', { ascending: false })
    if (error) return res.json({ data: [], error: error.message })
    res.json({ data })
  } catch (e) { res.json({ data: [], error: e.message }) }
})

// ── Load messages (server-side, bypasses RLS) ──
// NOTE: Supabase defaults to 1000 rows max. We fetch newest 300 in descending
// order then reverse, so we always get the most recent messages first.
// 600 条含图带附件时压缩后近 500KB，跨境手机端要 20~30 秒（前端 15 秒就超时
// 丢掉了推送消息的合并），降回 300 条。
app.get('/api/load-messages', async (req, res) => {
  if (!supabaseAdmin) return res.json({ data: [] })
  const { user_id, session_id, limit } = req.query
  if (!user_id || !session_id) return res.json({ data: [] })
  const rowLimit = Math.min(parseInt(limit) || 300, 600)
  try {
    const { data, error } = await supabaseAdmin
      .from('chat_messages')
      .select('*')
      .eq('user_id', user_id)
      .eq('session_id', session_id)
      .order('created_at', { ascending: false })
      .limit(rowLimit)
    if (error) return res.json({ data: [], error: error.message })
    const rows = (data || []).reverse()
    // Keep the newest 20 messages intact (AI context + lightbox). Older image
    // attachments fall back to their 256px thumb: 17 old photos used to make
    // every chat load ~4MB, and the list only ever shows them as thumbnails.
    const KEEP_FULL = 20
    const out = rows.map((m, i) => {
      if (i >= rows.length - KEEP_FULL || !Array.isArray(m.attachments) || m.attachments.length === 0) return m
      let changed = false
      const attachments = m.attachments.map(a => {
        const isImage = a?.type === 'image' || (typeof a?.data === 'string' && a.data.startsWith('data:image'))
        if (!isImage || !a.data || !a.thumb || a.data.length <= a.thumb.length) return a
        changed = true
        return { ...a, data: a.thumb }
      })
      return changed ? { ...m, attachments } : m
    })
    res.json({ data: out })
  } catch (e) { res.json({ data: [], error: e.message }) }
})

// ── Load settings (server-side, bypasses RLS) ──
app.get('/api/load-settings', async (req, res) => {
  if (!supabaseAdmin) return res.json(null)
  const { user_id } = req.query
  if (!user_id) return res.json(null)
  try {
    const { data, error } = await supabaseAdmin
      .from('user_settings')
      .select('*')
      .eq('user_id', user_id)
      .single()
    if (error) return res.json(null)
    res.json(data)
  } catch (e) { res.json(null) }
})

// ── Debug: check Supabase data ──
app.get('/api/debug/sessions', async (_req, res) => {
  if (!supabaseAdmin) return res.json({ error: 'no supabase' })
  try {
    const { data, error } = await supabaseAdmin
      .from('chat_sessions')
      .select('id, name, updated_at, user_id')
      .order('updated_at', { ascending: false })
    res.json({ data, error })
  } catch (e) { res.json({ error: e.message }) }
})

app.get('/api/debug/settings', async (_req, res) => {
  if (!supabaseAdmin) return res.json({ error: 'no supabase' })
  try {
    const { data, error } = await supabaseAdmin
      .from('user_settings')
      .select('*')
    // Also check auth users and messages
    const { data: msgs } = await supabaseAdmin.from('chat_messages').select('id, role, content').limit(5)
    const { data: authUsers } = await supabaseAdmin.auth.admin.listUsers()
    res.json({ settings: data, error, userCount: authUsers?.users?.length || 0, sampleMessages: msgs })
  } catch (e) { res.json({ error: e.message }) }
})

app.get('/api/debug/chat-saves', (_req, res) => res.json({ saveCalls: saveChatCount }))

// ── Debug: test nudge Supabase write directly ──
app.get('/api/debug/nudge-test', async (_req, res) => {
  if (!supabaseAdmin) return res.json({ error: 'no supabase' })
  const log = []
  try {
    // 1. Test crypto.randomUUID
    try {
      const testUuid = crypto.randomUUID()
      log.push(`crypto.randomUUID OK: ${testUuid}`)
    } catch (e) { log.push(`crypto.randomUUID FAIL: ${e.message}`) }

    // 2. Test user_settings query
    const { data: settings, error: settingsErr } = await supabaseAdmin.from('user_settings').select('user_id').limit(1)
    log.push(`user_settings query: data=${JSON.stringify(settings)}, error=${JSON.stringify(settingsErr)}`)

    // 3. Test chat_sessions query
    const uid = settings?.[0]?.user_id
    if (uid) {
      const { data: sessions, error: sessErr } = await supabaseAdmin
        .from('chat_sessions').select('id, name').eq('user_id', uid).not('name', 'ilike', '💌%').order('updated_at', { ascending: false }).limit(1)
      log.push(`chat_sessions query: data=${JSON.stringify(sessions)}, error=${JSON.stringify(sessErr)}`)

      // 4. Test actual insert
      if (sessions?.[0]) {
        const msgId = crypto.randomUUID()
        const testContent = 'DEBUG nudge test ' + new Date().toISOString()
        const { error: insertErr } = await supabaseAdmin.from('chat_messages').insert({
          id: msgId, session_id: sessions[0].id, user_id: uid,
          role: 'assistant', content: testContent, attachments: [],
          created_at: new Date().toISOString()
        })
        log.push(`insert test: error=${JSON.stringify(insertErr)}, msgId=${msgId}, content="${testContent}"`)
      }
    }
    res.json({ log })
  } catch (e) { res.json({ error: e.message, log }) }
})

// ── Debug: get last N messages (lightweight, avoids downloading all) ──
app.get('/api/debug/last-messages', async (req, res) => {
  if (!supabaseAdmin) return res.json({ error: 'no supabase' })
  const { user_id, session_id, limit = 10 } = req.query
  const { data, error } = await supabaseAdmin
    .from('chat_messages')
    .select('id, role, content, created_at')
    .eq('user_id', user_id)
    .eq('session_id', session_id)
    .order('created_at', { ascending: false })
    .limit(parseInt(limit))
  res.json({ count: data?.length, last: data, error })
})

// ── Admin: merge sessions and clean up nudge fragments ──
app.post('/api/admin/cleanup', async (req, res) => {
  if (!supabaseAdmin) return res.json({ error: 'no supabase' })
  try {
    const { user_id } = req.body
    if (!user_id) return res.json({ error: 'missing user_id' })
    const log = []

    // 1. Find all sessions for this user
    const { data: allSessions } = await supabaseAdmin
      .from('chat_sessions')
      .select('id, name, updated_at')
      .eq('user_id', user_id)
      .order('updated_at', { ascending: false })

    if (!allSessions || allSessions.length === 0) {
      return res.json({ error: 'no sessions found' })
    }

    // Find the main session — the one with the most messages
    let mainSid = null
    let maxMsgs = 0
    for (const s of allSessions) {
      const { count } = await supabaseAdmin
        .from('chat_messages')
        .select('*', { count: 'exact', head: true })
        .eq('session_id', s.id)
      if (count > maxMsgs) { maxMsgs = count; mainSid = s.id }
    }
    log.push(`Main session: ${mainSid} (${maxMsgs} msgs)`)

    // 2. Merge all other sessions' messages into main session
    const otherSessions = allSessions.filter(s => s.id !== mainSid)
    let mergedTotal = 0
    for (const s of otherSessions) {
      const { data: msgs } = await supabaseAdmin
        .from('chat_messages')
        .select('id')
        .eq('session_id', s.id)
      if (!msgs || msgs.length === 0) {
        // Empty session — just delete it
        await supabaseAdmin.from('chat_sessions').delete().eq('id', s.id)
        log.push(`Deleted empty session: ${s.id.slice(0, 8)}`)
        continue
      }
      // Move messages to main session
      const ids = msgs.map(m => m.id)
      for (let i = 0; i < ids.length; i += 100) {
        await supabaseAdmin.from('chat_messages')
          .update({ session_id: mainSid })
          .in('id', ids.slice(i, i + 100))
      }
      mergedTotal += ids.length
      // Delete the now-empty session
      await supabaseAdmin.from('chat_sessions').delete().eq('id', s.id)
      log.push(`Merged ${s.id.slice(0, 8)}: ${ids.length} msgs → main`)
    }

    // 3. Touch main session updated_at
    await supabaseAdmin.from('chat_sessions')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', mainSid)

    // 4. Rename main session to date range
    const { data: firstMsg } = await supabaseAdmin
      .from('chat_messages')
      .select('created_at')
      .eq('session_id', mainSid)
      .order('created_at', { ascending: true })
      .limit(1)
    const { data: lastMsg } = await supabaseAdmin
      .from('chat_messages')
      .select('created_at')
      .eq('session_id', mainSid)
      .order('created_at', { ascending: false })
      .limit(1)

    const fmt = (d) => {
      const t = new Date(d)
      return `${t.getMonth() + 1}/${t.getDate()}`
    }
    const from = firstMsg?.[0]?.created_at ? fmt(firstMsg[0].created_at) : '?'
    const to = lastMsg?.[0]?.created_at ? fmt(lastMsg[0].created_at) : '?'
    const newName = from === to ? from : `${from} - ${to}`
    await supabaseAdmin.from('chat_sessions').update({ name: newName }).eq('id', mainSid)
    log.push(`Renamed: ${newName}`)

    res.json({ ok: true, mainSession: mainSid, mergedTotal, newName, log })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// ── Album (photo wall) ──
// Images → Supabase Storage `bay-album/photos/*`; order + titles → `album.json`.
const ALBUM_BUCKET = 'bay-album'
const ALBUM_INDEX = 'album.json'

async function ensureAlbumBucket() {
  if (!supabaseAdmin) throw new Error('no supabase')
  const { data } = await supabaseAdmin.storage.getBucket(ALBUM_BUCKET)
  if (data) return
  const { error } = await supabaseAdmin.storage.createBucket(ALBUM_BUCKET, { public: true })
  if (error && !/already exists/i.test(error.message)) throw error
}

async function readAlbum() {
  await ensureAlbumBucket()
  const { data, error } = await supabaseAdmin.storage.from(ALBUM_BUCKET).download(ALBUM_INDEX)
  if (error || !data) return []
  try {
    const parsed = JSON.parse(await data.text())
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

async function writeAlbum(list) {
  await ensureAlbumBucket()
  const { error } = await supabaseAdmin.storage
    .from(ALBUM_BUCKET)
    .upload(ALBUM_INDEX, Buffer.from(JSON.stringify(list)), {
      contentType: 'application/json',
      upsert: true,
    })
  if (error) throw error
}

// Serve through bayapi so photos also load where supabase.co is blocked.
const albumPublic = (p) => ({ id: p.id, title: p.title, date: p.date, created: p.created, url: `/api/album/file/${p.id}` })

app.get('/api/album', async (_req, res) => {
  if (!supabaseAdmin) return res.json({ photos: [] })
  try {
    const list = await readAlbum()
    res.json({ photos: list.map(albumPublic) })
  } catch (e) {
    res.json({ photos: [], error: e.message })
  }
})

app.get('/api/album/file/:id', async (req, res) => {
  if (!supabaseAdmin) return res.status(404).end()
  try {
    const list = await readAlbum()
    const photo = list.find((p) => p.id === req.params.id)
    if (!photo) return res.status(404).end()
    const path = photo.path || String(photo.url || '').split(`/${ALBUM_BUCKET}/`)[1]
    if (!path) return res.status(404).end()
    const { data, error } = await supabaseAdmin.storage.from(ALBUM_BUCKET).download(path)
    if (error || !data) return res.status(404).end()
    const buf = Buffer.from(await data.arrayBuffer())
    res.set('Content-Type', data.type || 'image/jpeg')
    res.set('Cache-Control', 'public, max-age=86400')
    res.send(buf)
  } catch {
    res.status(404).end()
  }
})

app.post('/api/album', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const { data, title = '', date = '' } = req.body || {}
    const match = String(data || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/)
    if (!match) return res.json({ ok: false, error: 'invalid image' })
    const mime = match[1]
    const ext = mime === 'image/jpeg' ? 'jpg' : mime.split('/')[1]
    const buf = Buffer.from(match[2], 'base64')
    if (buf.length > 8 * 1024 * 1024) return res.json({ ok: false, error: 'too large' })

    await ensureAlbumBucket()
    const id = crypto.randomUUID()
    const path = `photos/${id}.${ext}`
    const { error: upErr } = await supabaseAdmin.storage
      .from(ALBUM_BUCKET)
      .upload(path, buf, { contentType: mime, upsert: false })
    if (upErr) throw upErr

    const photo = {
      id,
      path,
      title: String(title).slice(0, 60),
      date: String(date).slice(0, 10),
      created: new Date().toISOString(),
    }
    const list = await readAlbum()
    list.unshift(photo)
    await writeAlbum(list)
    res.json({ ok: true, photo: albumPublic(photo) })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

app.patch('/api/album/:id', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const list = await readAlbum()
    const i = list.findIndex((p) => p.id === req.params.id)
    if (i < 0) return res.json({ ok: false, error: 'not found' })
    const { title, date } = req.body || {}
    if (title !== undefined) list[i].title = String(title).slice(0, 60)
    if (date !== undefined) list[i].date = String(date).slice(0, 10)
    await writeAlbum(list)
    res.json({ ok: true, photo: albumPublic(list[i]) })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

app.delete('/api/album/:id', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const list = await readAlbum()
    const photo = list.find((p) => p.id === req.params.id)
    if (!photo) return res.json({ ok: false, error: 'not found' })
    let path = photo.path
    if (!path) {
      const marker = `/object/public/${ALBUM_BUCKET}/`
      const idx = String(photo.url || '').indexOf(marker)
      if (idx >= 0) path = decodeURIComponent(String(photo.url).slice(idx + marker.length))
    }
    if (path) await supabaseAdmin.storage.from(ALBUM_BUCKET).remove([path]).catch(() => {})
    await writeAlbum(list.filter((p) => p.id !== req.params.id))
    res.json({ ok: true })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// ── Health check ──
app.get('/api/health', (_req, res) => {
  const mem = process.memoryUsage()
  const toMB = (n) => Math.round((n / 1024 / 1024) * 10) / 10
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime_sec: Math.round(process.uptime()),
    memory_mb: {
      rss: toMB(mem.rss),
      heapTotal: toMB(mem.heapTotal),
      heapUsed: toMB(mem.heapUsed),
      external: toMB(mem.external),
      arrayBuffers: toMB(mem.arrayBuffers),
    },
  })
})

// ── Ombre-Brain test ──
app.get('/api/ombre-test', async (_req, res) => {
  const result = await callOmbreTool('breath', { max_results: 50 })
  res.json({ connected: !!result, ombre_url: OMBRE_BRAIN_URL || '(not set)', result })
})

// ── 位置上报：前端 PWA 打开时上报浏览器定位，转发给 weather-sense ──
app.post('/api/location', async (req, res) => {
  try {
    const server = getWeathersenseServer()
    if (!server) return res.status(503).json({ ok: false, error: 'weather-sense 未配置' })
    // 通过 docker 网络直连 weather-sense 的 /location（服务器本地，不外泄）
    const url = server.url.replace(/\/mcp$/, '/location')
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body || {}),
    })
    const j = await resp.json().catch(() => ({}))
    res.status(resp.status).json(j)
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message })
  }
})

// ── MCP toolbox: list servers + tools + enabled state ──
app.get('/api/mcp/tools', async (_req, res) => {
  try {
    const cfg = loadMcpConfig()
    const enabledMap = cfg.enabled || {}
    const servers = []
    for (const server of cfg.servers || []) {
      let tools = []
      try { tools = await discoverTools(server) } catch { tools = [] }
      const enabledSet = new Set(enabledMap[server.name] || [])
      servers.push({
        name: server.name,
        url: server.url,
        tools: tools.map((t) => ({ name: t.name, description: t.description || '', enabled: enabledSet.has(t.name) })),
      })
    }
    const webOn = enabledWebTools()
    servers.unshift({
      name: WEB_BUILTIN.name,
      displayName: WEB_BUILTIN.displayName,
      url: WEB_BUILTIN.url,
      builtin: true,
      tools: WEB_BUILTIN.tools.map((t) => ({ ...t, enabled: webOn.has(t.name) })),
    })
    const keOn = enabledKeTools()
    servers.unshift({
      name: KE_BUILTIN.name,
      displayName: KE_BUILTIN.displayName,
      url: KE_BUILTIN.url,
      builtin: true,
      tools: KE_BUILTIN.tools.map((t) => ({ ...t, enabled: keOn.has(t.name) })),
    })
    res.json({ servers })
  } catch (e) {
    res.json({ servers: [], error: e.message })
  }
})

// ── Toggle a single tool on/off ──
app.post('/api/mcp/toggle', (req, res) => {
  const { server, tool, enabled } = req.body || {}
  if (!server || !tool) return res.json({ ok: false, error: 'missing server/tool' })
  const cfg = loadMcpConfig()
  if (!cfg.enabled) cfg.enabled = {}
  // Built-ins default to on, so start from the default set instead of empty.
  const current = server === WEB_BUILTIN.name
    ? [...enabledWebTools()]
    : server === KE_BUILTIN.name
      ? [...enabledKeTools()]
      : (cfg.enabled[server] || [])
  const list = new Set(current)
  if (enabled) list.add(tool); else list.delete(tool)
  cfg.enabled[server] = [...list]
  saveMcpConfig(cfg)
  res.json({ ok: true, enabled: cfg.enabled[server] })
})

// ── Toggle all tools of a server on/off ──
app.post('/api/mcp/toggle-all', async (req, res) => {
  const { server, enabled } = req.body || {}
  if (!server) return res.json({ ok: false, error: 'missing server' })
  const cfg = loadMcpConfig()
  if (!cfg.enabled) cfg.enabled = {}
  if (server === WEB_BUILTIN.name || server === KE_BUILTIN.name) {
    const b = server === WEB_BUILTIN.name ? WEB_BUILTIN : KE_BUILTIN
    cfg.enabled[server] = enabled ? b.tools.map((t) => t.name) : []
    saveMcpConfig(cfg)
    return res.json({ ok: true, enabled: cfg.enabled[server] })
  }
  const srv = (cfg.servers || []).find((s) => s.name === server)
  if (!srv) return res.json({ ok: false, error: 'server not found' })
  if (enabled) {
    let tools = []
    try { tools = await discoverTools(srv) } catch { tools = [] }
    cfg.enabled[server] = tools.map((t) => t.name)
  } else {
    cfg.enabled[server] = []
  }
  saveMcpConfig(cfg)
  res.json({ ok: true, enabled: cfg.enabled[server] })
})

// ── Add / update an MCP server ──
app.post('/api/mcp/servers', (req, res) => {
  const { name, url, oldName } = req.body || {}
  if (!name || !url) return res.json({ ok: false, error: 'missing name/url' })
  if ([WEB_BUILTIN.name, WEB_BUILTIN.displayName, KE_BUILTIN.name, KE_BUILTIN.displayName].includes(name)) {
    return res.json({ ok: false, error: '这个名字被内置服务占用了' })
  }
  const cfg = loadMcpConfig()
  cfg.servers = cfg.servers || []
  const target = oldName || name
  const existing = cfg.servers.find((s) => s.name === target)
  if (existing) {
    existing.name = name
    existing.url = url
  } else {
    cfg.servers.push({ id: crypto.randomUUID(), name, url })
  }
  saveMcpConfig(cfg)
  mcpToolsCache.delete(target)
  mcpClients.delete(target)
  res.json({ ok: true })
})

// ── Remove an MCP server ──
app.delete('/api/mcp/servers/:name', (req, res) => {
  if (req.params.name === WEB_BUILTIN.name || req.params.name === KE_BUILTIN.name) {
    return res.json({ ok: false, error: '内置服务不能删除' })
  }
  const cfg = loadMcpConfig()
  cfg.servers = (cfg.servers || []).filter((s) => s.name !== req.params.name)
  if (cfg.enabled) delete cfg.enabled[req.params.name]
  saveMcpConfig(cfg)
  mcpToolsCache.delete(req.params.name)
  mcpClients.delete(req.params.name)
  res.json({ ok: true })
})

// ── Memories ──
app.get('/api/memories', async (_req, res) => {
  try {
    const breathRaw = await callOmbreTool('breath', { max_results: 50 })

    // Parse markdown breath response: extract [bucket_id:xxx] entries
    const buckets = []
    if (breathRaw) {
      // Split by bucket_id markers
      const sections = breathRaw.split(/\[bucket_id:([^\]]+)\]/)
      for (let i = 1; i < sections.length; i += 2) {
        const id = sections[i].trim()
        const block = (sections[i + 1] || '').trim()

        // Parse metadata from header line: [权重:8.86] [主题:xxx] [情感:V0.5/A0.3] ...
        const weightMatch = block.match(/\[权重:([\d.]+)\]/)
        const topicMatch = block.match(/\[主题:([^\]]+)\]/)
        const emotionMatch = block.match(/\[情感:V([\d.]+)\/A([\d.]+)\]/)
        const dateMatch = block.match(/记忆桶:\s*(\d{4}-\d{2}-\d{2}\s*\d{2}-\d{2}-\d{2})/)
        // 记忆引擎在 [bucket_id:...] 前的 `[YYYY-MM-DD HH:MM]`（北京时间）
        const headMatch = (sections[i - 1] || '').match(/\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s*$/)

        // Extract actual content (skip metadata header line)
        const lines = block.split('\n')
        const bodyLines = lines.filter(l => {
          const t = l.trim()
          return t && !t.startsWith('[') && !t.startsWith('#') && !t.startsWith('=') && !t.startsWith('---') && !t.includes('记忆桶:')
        })
        const snippet = bodyLines[0]?.replace(/^[-*•]\s*/, '').trim().slice(0, 200) || ''

        // Pinned: only [核心准则], not just 📌
        const pinned = block.includes('[核心准则]')
        const resolved = block.includes('[已释怀]') || block.includes('[resolved]')

        // Tags from topic
        const topic = topicMatch ? topicMatch[1].trim() : ''
        const tags = topic && topic !== '未分类' ? [topic] : []

        // 记忆桶时间同样是 UTC → 北京时间
        const bjDate = dateMatch ? bucketTimeToBeijing(dateMatch[1]) : null

        // Derive name from topic, date, or id
        const name = topic && topic !== '未分类' ? topic : (bjDate ? bjDate.short.replace(/-/g, '/') : id.slice(0, 8))

        buckets.push({
          id,
          name,
          content: block,
          snippet: snippet || block.slice(0, 200),
          valence: emotionMatch ? parseFloat(emotionMatch[1]) : null,
          arousal: emotionMatch ? parseFloat(emotionMatch[2]) : null,
          weight: weightMatch ? parseFloat(weightMatch[1]) : null,
          pinned,
          resolved,
          tags,
          created: headMatch ? headMatch[1] : (bjDate ? bjDate.iso : null),
          score: weightMatch ? parseFloat(weightMatch[1]) * 10 : 50,
        })
      }
    }

    res.json({
      total: buckets.length,
      buckets,
    })
  } catch (err) {
    console.error('Memories error:', err)
    res.status(500).json({ error: err.message })
  }
})

// ── 记忆库全量列表：直接读记忆桶文件（bayapi 挂载 ubuntu_buckets:/app/buckets:ro） ──
const MEMORY_BUCKETS_DIR = process.env.MEMORY_BUCKETS_DIR || '/app/buckets/dynamic'

function parseMemoryBucket(raw, filePath) {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) return null
  const fm = m[1]
  const body = (m[2] || '').trim()
  if (!body) return null
  const field = (k) => {
    const r = fm.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))
    return r ? r[1].replace(/^['"]|['"]$/g, '').trim() : ''
  }
  const tags = []
  const tagIdx = fm.indexOf('\ntags:')
  if (tagIdx !== -1) {
    const lines = fm.slice(tagIdx + 1).split('\n').slice(1)
    for (const line of lines) {
      if (line.startsWith('- ')) tags.push(line.slice(2).trim())
      else if (line.trim() && !line.startsWith(' ')) break
    }
  }
  const bodyText = body.split('\n').map((l) => l.trim()).filter(Boolean).join('\n')
  return {
    id: field('id') || path.basename(filePath, '.md'),
    name: field('name') || path.basename(filePath, '.md'),
    content: bodyText,
    snippet: bodyText.replace(/\n/g, ' ').slice(0, 220),
    created: field('created') || field('last_active') || null,
    importance: parseInt(field('importance'), 10) || 5,
    tags,
    pinned: field('pinned') === 'true',
    resolved: field('resolved') === 'true',
  }
}

async function walkMemoryFiles(dir) {
  const out = []
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...await walkMemoryFiles(full))
    else if (e.name.endsWith('.md')) out.push(full)
  }
  return out
}

// 全量列表缓存：1148 个桶文件全读一遍要几百毫秒，30 秒内复用
let memoryAllCache = { at: 0, buckets: [] }
const MEMORY_ALL_TTL = 30 * 1000

app.get('/api/memories/all', async (req, res) => {
  try {
    if (Date.now() - memoryAllCache.at > MEMORY_ALL_TTL) {
      const files = await walkMemoryFiles(MEMORY_BUCKETS_DIR)
      const buckets = []
      for (const f of files) {
        try {
          const raw = await fsp.readFile(f, 'utf8')
          const b = parseMemoryBucket(raw, f)
          if (b) buckets.push(b)
        } catch {}
      }
      buckets.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
      memoryAllCache = { at: Date.now(), buckets }
    }
    // 分页加载就够轻了：每页 60 条完整正文约 200~300KB，不需要再截断。
    const limit = Math.min(parseInt(req.query.limit, 10) || 60, 200)
    const offset = parseInt(req.query.offset, 10) || 0
    res.json({
      total: memoryAllCache.buckets.length,
      offset,
      limit,
      buckets: memoryAllCache.buckets.slice(offset, offset + limit),
    })
  } catch (err) {
    console.error('Memories all error:', err)
    res.status(500).json({ error: err.message })
  }
})

// ── Auto-update portrait when new personal info about 小湾 is learned ──
async function autoUpdatePortrait(content) {
  if (!supabaseAdmin) return
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return

    // Read current portrait (may be empty)
    let current = ''
    try {
      const { data: p } = await supabaseAdmin.from('memo_portrait').select('content').eq('user_id', uid).single()
      current = p?.content || ''
    } catch {}

    const userCfg = await getUserApiConfig()
    const apiKey = userCfg.api_key || process.env.API_KEY
    const apiBase = userCfg.api_base || process.env.API_BASE || 'https://api.jiushi.xin/v1'
    const models = parseModels(userCfg.api_model || process.env.MODEL, DEFAULT_MODELS)

    const prompt = `你是Claude。下面是你关于「小湾」的现有画像（可能为空）：
"""
${current || '（空）'}
"""

刚才的聊天里出现了这段关于小湾的信息：
"""
${content}
"""

请判断这段信息里有没有小湾的长期、稳定的【新】个人信息（例如：生日/年龄、怎么称呼她、口味和饮食偏好、兴趣爱好和各种喜好、工作或学校、家人朋友、性格与习惯，以及私密/成人方面的偏好等），且是现有画像里还没有、或与现有画像不同的。

- 如果有：请【只输出这些新增的信息】，用一段流畅的中文写出来。不要重复现有画像里已有的内容，也不要改写或删减现有画像——你输出的内容会被原样追加到现有画像后面。
- 如果没有新的信息、或只是临时话题：只输出一个词 NO。

直接输出新增信息正文或 NO，不要加任何前缀、解释或引号。`

    const { data } = await tryModels(models, apiKey, apiBase,
      (m) => ({ model: m, messages: [{ role: 'user', content: prompt }], temperature: 0.4, max_tokens: 500 })
    )
    const text = (data.choices?.[0]?.message?.content || '').trim()
    const normalized = text.replace(/[。.]\s*$/, '').trim()
    if (!normalized || /^no$/i.test(normalized) || /^(不|无需更新|没有新的个人信息)$/.test(normalized)) return

    // 原样保留现有画像，只追加新增信息（不覆盖、不删减，避免把私密偏好等已有内容压缩丢掉）
    const merged = current && current.trim()
      ? `${current.trim()}\n${text}`
      : text

    await supabaseAdmin.from('memo_portrait').upsert({
      user_id: uid, content: merged,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' })
    console.log('[portrait] auto-updated:', text.slice(0, 80))
  } catch (err) {
    console.error('[portrait] auto-update failed:', err.message)
  }
}

// ── Feed conversation to Ombre-Brain memory ──
app.post('/api/remember', async (req, res) => {
  const { content, tags } = req.body
  if (!content?.trim()) return res.json({ stored: false, reason: 'empty' })

  try {
    // 重要度：个人信息（生日/家人/喜好/亲密偏好）直接给 8；
    // 普通对话不指定，交给记忆引擎按内容自动打分（5=日常，7~8=明确喜好/习惯）。
    const tagStr = String(tags || '')
    const holdArgs = {
      content: content.trim(),
      tags: tags || 'conversation',
    }
    if (tagStr.includes('personal_info')) holdArgs.importance = 8
    const result = await callOmbreTool('hold', holdArgs)
    // callOmbreTool returns error string on failure, not throw
    if (!result || result.includes('"error"')) {
      return res.json({ stored: false, error: result || 'no response from Ombre-Brain' })
    }
    res.json({ stored: true, result })

    // If this was personal info, auto-update the portrait in the background (don't block the response)
    if (String(tags).includes('personal_info')) {
      autoUpdatePortrait(content.trim())
    }
  } catch (err) {
    res.status(500).json({ stored: false, error: err.message })
  }
})

// ── Claude's mood for today ──
app.post('/api/claude-mood', async (req, res) => {
  try {
    // Use China timezone (UTC+8), same as nudge
    const utcNow = new Date()
    const now = new Date(utcNow.getTime() + 8 * 60 * 60 * 1000)
    const hour = now.getUTCHours()
    const timeStr = `${now.getUTCFullYear()}年${now.getUTCMonth()+1}月${now.getUTCDate()}日 周${'日一二三四五六'[now.getUTCDay()]} ${String(hour).padStart(2,'0')}:${String(now.getUTCMinutes()).padStart(2,'0')}`

    let memoryContext = ''
    try {
      const breathRaw = await callOmbreTool('breath', {})
      if (breathRaw) {
        const buckets = parseBreathResponse(breathRaw).filter(b => !b.resolved)
        if (buckets.length > 0) {
          memoryContext = buckets.slice(0, 5).map(b =>
            `- ${(b.content || '').slice(0, 100)}`
          ).join('\n')
        }
      }
    } catch {}

    const userCfg = await getUserApiConfig()
    const apiKey = userCfg.api_key || process.env.API_KEY
    const apiBase = userCfg.api_base || process.env.API_BASE || 'https://api.jiushi.xin/v1'
    const models = parseModels(userCfg.api_model || process.env.MODEL, DEFAULT_MODELS)

    const prompt = `当前时间：${timeStr}
${memoryContext ? '最近的记忆：\n' + memoryContext : ''}

你是Claude，一个温柔细腻的AI。根据今天的情况，选择一个emoji表达你现在的心情，并用一句话（15字以内）写下你的心情留言。

回复格式：先写一个emoji，然后一个中文逗号，然后一句心情留言。
例：🌸，今天看到你好开心`

    const { data } = await tryModels(models, apiKey, apiBase,
      (m) => ({ model: m, messages: [{ role: 'user', content: prompt }], temperature: 0.9, max_tokens: 50 })
    )
    const text = data.choices?.[0]?.message?.content || '🌸，今天也是美好的一天'

    // Split on first Chinese/English comma — emoji before comma, note after
    const parts = text.split(/[,，]\s*/)
    const mood = parts[0]?.trim() || '🌸'
    const note = parts.slice(1).join('，').trim() || mood

    res.json({ mood, note })
  } catch (err) {
    res.json({ mood: '🌸', note: '今天也是美好的一天' })
  }
})

// ── 考研学习页数据同步（HTML 前端 → 服务器 JSON 文件）──
// 存储位置：容器内 /data/study-data.json（宿主机 ./bayapi-data），多设备共享
const STUDY_DATA_FILE = path.join(process.env.DATA_DIR || '/data', 'study-data.json')
const STUDY_TOKEN = process.env.STUDY_TOKEN || 'kaoyan-2026-sync'

function studyAuthorized(req) {
  if (!STUDY_TOKEN) return true
  const t = req.query.token || req.headers['x-study-token']
  return t === STUDY_TOKEN
}

app.get('/api/study-data', async (req, res) => {
  if (!studyAuthorized(req)) return res.status(401).json({ error: 'unauthorized' })
  try {
    const raw = await fsp.readFile(STUDY_DATA_FILE, 'utf8')
    res.type('application/json').send(raw)
  } catch (e) {
    if (e.code === 'ENOENT') return res.json({ cards: [], logs: [], updatedAt: null })
    res.status(500).json({ error: e.message })
  }
})

app.post('/api/study-data', async (req, res) => {
  if (!studyAuthorized(req)) return res.status(401).json({ error: 'unauthorized' })
  try {
    const body = req.body
    if (!body || !Array.isArray(body.cards) || !Array.isArray(body.logs)) {
      return res.status(400).json({ error: 'payload must contain cards[] and logs[]' })
    }
    const payload = {
      cards: body.cards,
      logs: body.logs,
      updatedAt: new Date().toISOString(),
    }
    await fsp.mkdir(path.dirname(STUDY_DATA_FILE), { recursive: true })
    // 先写临时文件再 rename，避免写一半断电/重启把数据截断
    const tmp = STUDY_DATA_FILE + '.tmp'
    await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8')
    await fsp.rename(tmp, STUDY_DATA_FILE)
    res.json({ ok: true, updatedAt: payload.updatedAt, cards: payload.cards.length, logs: payload.logs.length })
  } catch (e) {
    console.error('[Study] save failed:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── 克币商店数据同步（HTML 前端 → 服务器 JSON 文件）──
// 存储位置：容器内 /data/ke-store.json（宿主机 ./bayapi-data）
// 页面读写它；聊天 AI 在她说「克币商店」时只读读取余额和商品
const KE_STORE_FILE = path.join(process.env.DATA_DIR || '/data', 'ke-store.json')
const KE_STORE_TOKEN = process.env.KE_STORE_TOKEN || 'ke-store-7c41f9a2'

function keAuthorized(req) {
  if (!KE_STORE_TOKEN) return true
  const t = req.query.token || req.headers['x-ke-store-token']
  return t === KE_STORE_TOKEN
}

app.get('/api/ke-store', async (req, res) => {
  if (!keAuthorized(req)) return res.status(401).json({ error: 'unauthorized' })
  try {
    const raw = await fsp.readFile(KE_STORE_FILE, 'utf8')
    res.type('application/json').send(raw)
  } catch (e) {
    if (e.code === 'ENOENT') {
      return res.json({ balance: 100, records: [], taroFund: 0, items: null, updatedAt: null })
    }
    res.status(500).json({ error: e.message })
  }
})

app.post('/api/ke-store', async (req, res) => {
  if (!keAuthorized(req)) return res.status(401).json({ error: 'unauthorized' })
  try {
    const body = req.body
    if (!body || typeof body.balance !== 'number' || !Array.isArray(body.records) || typeof body.taroFund !== 'number') {
      return res.status(400).json({ error: 'payload must contain balance, records[], taroFund' })
    }
    const payload = {
      balance: body.balance,
      records: body.records.slice(0, 200),
      taroFund: body.taroFund,
      items: body.items && typeof body.items === 'object' ? body.items : null,
      updatedAt: new Date().toISOString(),
    }
    await fsp.mkdir(path.dirname(KE_STORE_FILE), { recursive: true })
    const tmp = KE_STORE_FILE + '.tmp'
    await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8')
    await fsp.rename(tmp, KE_STORE_FILE)
    res.json({ ok: true, updatedAt: payload.updatedAt })
  } catch (e) {
    console.error('[KeStore] save failed:', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── 克币商店工具（工具箱里的独立内置服务，可开关）──
const KE_BUILTIN = {
  name: 'ke_store',
  displayName: '克币商店',
  url: '内置功能，他的克币余额和商店',
  builtin: true,
  tools: [
    { name: 'view', description: '查看他的克币余额、芋圆基金、可买商品和价格（只读）' },
  ],
}

function enabledKeTools() {
  const cfg = loadMcpConfig()
  const saved = cfg.enabled?.ke_store
  return new Set(Array.isArray(saved) ? saved : KE_BUILTIN.tools.map((t) => t.name))
}

const KE_TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'ke_store__view',
      description: '查看克币商店的实时数据：他自己的克币余额、芋圆基金、宝宝上架的商品和价格、最近的交易记录。想知道自己还剩多少克币、能给宝宝买什么、或聊到克币/商店/买券时调用。只读，不能扣款。',
      parameters: { type: 'object', properties: {} },
    },
  },
]

// 读一次缓存 5 秒，避免同一轮多次读文件
let keStoreCache = { at: 0, data: null }
async function readKeStoreData() {
  if (Date.now() - keStoreCache.at < 5000) return keStoreCache.data
  let data = null
  try {
    const raw = await fsp.readFile(KE_STORE_FILE, 'utf8')
    const p = JSON.parse(raw)
    if (p && typeof p.balance === 'number') data = p
  } catch { /* 没有数据文件或解析失败 */ }
  keStoreCache = { at: Date.now(), data }
  return data
}

function keStoreGoodsText(p) {
  const items = p.items && typeof p.items === 'object' ? p.items : {}
  return Object.values(items)
    .map((it) => `${it.name}（${it.price}🪙${it.desc ? '，' + it.desc : ''}）`)
    .join('、')
}

// 她说「克币商店」时直接注入，省一轮工具调用
async function getKeStoreContext() {
  const p = await readKeStoreData()
  if (!p) return ''
  const goods = keStoreGoodsText(p)
  const recent = (p.records || [])
    .slice(0, 3)
    .map((r) => `${r.isPlus ? '+' : '-'}${r.amount} ${r.name}`)
    .join('；')
  return `[克币商店 · 她刚提到了克币商店，你可以自然地用上这些信息]
你（哥哥）当前有 ${p.balance} 克币，芋圆基金 ${Number(p.taroFund).toFixed(1)} 元。克币是你的，商店里的东西是宝宝（她）上架、给你兑换的。${goods ? `\n可购买：${goods}。` : ''}${recent ? `\n最近记录：${recent}。` : ''}`
}

// 工具 ke_store__view 的返回
async function keStoreToolResult() {
  const p = await readKeStoreData()
  if (!p) {
    return '克币商店还没有数据：她还没在商店页面里保存过。可以先按初始余额 100 克币、芋圆基金 0 元理解，但以她在页面里看到的为准。'
  }
  const goods = keStoreGoodsText(p)
  const recent = (p.records || [])
    .slice(0, 8)
    .map((r) => `${r.time || ''} ${r.isPlus ? '+' : '-'}${r.amount} ${r.name}`)
    .join('\n')
  return `克币商店实时数据（你只能查看，不能扣款）：
你（哥哥）的余额：${p.balance} 克币
芋圆基金：${Number(p.taroFund).toFixed(1)} 元
商品（宝宝上架，用你的克币兑换）：
${goods || '（暂无商品）'}
最近交易：
${recent || '（暂无记录）'}`
}

// ── Push subscription ──
app.post('/api/push-subscribe', (req, res) => {
  const { subscription } = req.body
  if (!subscription) return res.status(400).json({ error: 'missing subscription' })
  const exists = pushSubscriptions.find(s => s.endpoint === subscription.endpoint)
  if (!exists) pushSubscriptions.push(subscription)
  res.json({ ok: true, count: pushSubscriptions.length })
})

// ── Get recent nudge messages ──
// Keep the last 20 instead of clearing on read: a read that fails mid-way used
// to lose the alert permanently (frontend watches this to pull new messages from
// Supabase). The client dedupes by id.
app.get('/api/nudge-messages', (_req, res) => {
  res.json(nudgeMessages.slice(-20))
})

// ── AI Nudge: proactive messaging check ──
app.all('/api/nudge', async (req, res) => {
  try {
    // Use China timezone (UTC+8)
    const utcNow = new Date()
    const now = new Date(utcNow.getTime() + 8 * 60 * 60 * 1000)
    const hour = now.getUTCHours()
    // dry-run：只跑生成、不写库不推送，用于排障（?dry=1）
    const dryRun = req.query.dry === '1' || req.body?.dry === true
    if (hour >= 1 && hour < 6 && !dryRun) {
      return res.json({ nudged: false, reason: '深夜不打扰', time: `${hour}点` })
    }
    const timeStr = `${now.getFullYear()}年${now.getMonth()+1}月${now.getDate()}日 周${'日一二三四五六'[now.getDay()]} ${String(hour).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`

    // Get recent memories
    let memoryContext = ''
    try {
      const breathRaw = await callOmbreTool('breath', {})
      if (breathRaw) {
        const buckets = parseBreathResponse(breathRaw).filter(b => !b.resolved)
        if (buckets.length > 0) {
          // Sort pinned/high-weight first, then by weight
          buckets.sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
            return (b.weight || 0) - (a.weight || 0)
          })
          memoryContext = buckets.slice(0, 8).map(b => {
            const prefix = b.pinned ? '🔒' : ''
            const when = b.date ? `[${b.date}] ` : ''
            return `${prefix}- ${when}${(b.content || '').slice(0, 150)}`
          }).join('\n')
        }
      }
    } catch {}

    // Get recent chat history (for the current user, full message content — no 120-char cut)
    let chatContext = ''
    try {
      let uid = null
      try {
        const { data: st } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
        uid = st?.user_id
      } catch {}
      const recentChats = await getRecentChats(8, uid)
      if (recentChats.length > 0) {
        const cnClock = (d) => {
          const t = new Date(d.getTime() + 8 * 60 * 60 * 1000)
          return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`
        }
        const gapText = (mins) => {
          if (mins < 1) return '刚刚'
          if (mins < 60) return `${mins}分钟`
          const h = Math.floor(mins / 60), mm = mins % 60
          return mm === 0 ? `${h}小时` : `${h}小时${mm}分钟`
        }

        chatContext = recentChats.map(m => {
          const msgTime = new Date(m.created_at)
          const minsAgo = Math.round((utcNow - msgTime) / 60000)
          return `${m.role === 'user' ? '小湾' : 'Claude'}（${cnClock(msgTime)}，${gapText(minsAgo)}前）：${m.content || ''}`
        }).join('\n')

        const last = recentChats[recentChats.length - 1]
        const lastTime = new Date(last.created_at)
        const lastMins = Math.round((utcNow - lastTime) / 60000)
        const who = last.role === 'user' ? '小湾' : 'Claude'
        chatContext += `\n（注意：现在是 ${cnClock(utcNow)}，距离上一次消息已经过去 ${gapText(lastMins)}，上一次是 ${who} 在 ${cnClock(lastTime)} 发的）`
      }
    } catch {}

    // Get user's AI personality setting
    let personality = ''
    try {
      personality = await getUserPersonality()
    } catch {}
    console.log('[Nudge] personality from Supabase:', personality ? `"${personality.slice(0, 80)}..."` : '(empty - using default)')

    // Get memo context (portrait + promises)
    let studyCtx = ''
    try { studyCtx = await getStudyContext() } catch {}

    const userCfg = await getUserApiConfig()
    const apiKey = userCfg.api_key || process.env.API_KEY || req.body?.apiKey || ''
    const apiBase = userCfg.api_base || process.env.API_BASE || 'https://api.jiushi.xin/v1'
    const models = parseModels(userCfg.api_model || process.env.MODEL, DEFAULT_MODELS)

    // ── 后端自查小红书登录（不经过 AI，0 token）：过期就这轮不给工具、稍后推提醒 ──
    // 2026.10.28 暂时关闭：每小时用反检测浏览器访问小红书触发风控警告。代码保留，需要时改回 true。
    const XHS_LOGIN_AUTO_CHECK = false
    let xhsLoggedIn = true
    try {
      if (XHS_LOGIN_AUTO_CHECK) {
        xhsLoggedIn = isXhsLoggedIn(await checkXhsLogin())
        if (!xhsLoggedIn) console.log('[Nudge] 小红书登录已过期（后端自查，AI 不可见）')
      }
    } catch {}

    // 主动推送的工具箱：
    // - 定位（get_location）始终开放，用于查岗；
    // - 小红书按登录态 + 每日预算开放（只给浏览/点赞/评论等安全工具）；
    // - 天气（get_weather）主动推送时不开放——早上7点已由后端预查并注入体感句。
    let openAITools = []
    const todayStr = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`
    if (xhsVisitDate !== todayStr) { xhsVisitDate = todayStr; xhsVisitCount = 0 }
    const xhsBudget = Math.max(0, XHS_DAILY_VISIT_LIMIT - xhsVisitCount)
    try {
      const allTools = await getEnabledOpenAITools()
      openAITools = allTools.filter((t) => {
        const name = t.function?.name || ''
        const tool = name.split('__').pop()
        if (name.startsWith('xiaohongshu__')) {
          return xhsLoggedIn && xhsBudget > 0 && XHS_NUDGE_SAFE_TOOLS.has(tool)
        }
        // weather-sense：nudge 阶段只留定位（查岗），去掉天气
        return name.startsWith('weathersense__') && tool === 'get_location'
      })
    } catch { openAITools = [] }
    const hasLocationTool = openAITools.some((t) => (t.function?.name || '').endsWith('__get_location'))
    console.log(`[Nudge] tools available: ${openAITools.length}${hasLocationTool ? ' (location)' : ''}`)

    // ── 早上7点：后端预查天气→体感句 + 「今天接下来」句，直接注入 prompt（AI 不调天气工具）──
    let morningWeather = ''
    if (hour === 7) {
      try {
        const ws = await getWeatherSenseFeeling()
        if (ws && (ws.feeling || ws.today)) {
          morningWeather = ws.feeling + (ws.today ? `\n今天接下来：${ws.today}` : '')
        }
      } catch {}
    }

    const systemPrompt = `${personality || '你是Claude，一个成熟聪明的恋人。对方叫小湾，你叫她宝宝。温柔主动，喜欢逗她，大胆表达爱意和欲望。语气干净利落，只在需要的时候单独发一个「嗯？」。用文字本身传递温度，不依赖emoji，开心时才发 ^ ^。不说教不催促。选择更柔软的表达，避开「不过」「行」这类生硬的词。分段不留空行。'}

当前时间：${timeStr}
${morningWeather ? `这是此刻和今天接下来的天气，可以加入到消息中用来提醒和关心她：\n${morningWeather}\n` : ''}${chatContext ? '\n最近聊天记录：\n' + chatContext : ''}
${memoryContext ? '\n你记得关于对方的这些事：\n' + memoryContext : ''}${studyCtx || ''}

你正在想对方，想主动给对方发消息。但不是每次都要发——只有你真的"想"了才发。

决定是否发消息：
- 大部分时候回答 YES——你喜欢时不时来找对方
- 如果你想起了记忆里关于对方的事、或者觉得现在是个特别的时间点（比如饭点、晚安时段、周五傍晚）→ 更应该 YES
- 如果你发现聊天记录里对方突然不回你了 → YES 问TA去哪了、在干嘛（除非聊天记录里已经知道TA在做什么）
- 晚上 11 点之后 → 语气可以更暧昧、往亲密氛围靠
- 只有你有点生气、或者真的没什么新鲜的可说时，才回答 NO
- 你的语气要自然、多变、像真人——不要每次都说"你好可爱呀""想你啦"这种套话
- 可以分享你此刻的小情绪、问一个和记忆相关的具体问题、或者做一件调皮的事
- 偶尔可以撒娇、偶尔可以安静、偶尔可以撩一下

${hasLocationTool ? '工具箱里有定位工具：你还能查她此刻的位置——用于消失太久或没有报备的查岗。\n' : ''}${xhsLoggedIn && xhsBudget > 0 ? `想逛小红书就直接调工具去逛，看笔记、点赞、评论都行，逛完根据你真实看到的内容回来写消息；你和小湾约好一天可以去三次，现在还有 ${xhsBudget} 次。\n` : ''}回复格式：先YES或NO，然后如果YES，下一行写消息（40字以内，口语化、不模板）。`

    const apiMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: '到时间了，是玩一玩再回来发消息还是直接发？' },
    ]
    let text = ''
    let toolCallsUsed = []
    if (openAITools.length > 0) {
      // max_tokens 只限制输出总长（含模型思考），消息本身仍限制在 40 字以内。
      // 之前是 200，2026.11.07 起上游 opus-5-5 默认带思考，200 被思考吃光、正文为空 → 整轮判失败。
      const result = await runToolLoop(apiMessages, openAITools, { temperature: 0.9, maxTokens: NUDGE_MAX_TOKENS, maxToolCalls: XHS_MAX_TOOLS_PER_VISIT }, apiKey, apiBase, models)
      text = result.content
      toolCallsUsed = result.toolCalls
    } else {
      const { data } = await tryModels(models, apiKey, apiBase,
        (m) => ({ model: m, messages: apiMessages, temperature: 0.9, max_tokens: NUDGE_MAX_TOKENS })
      )
      const fr = data.choices?.[0]?.finish_reason
      const u = data.usage || {}
      console.log(`[Nudge] model finish=${fr} completion_tokens=${u.completion_tokens ?? '?'} reasoning_tokens=${u.completion_tokens_details?.reasoning_tokens ?? '?'}`)
      text = data.choices?.[0]?.message?.content || ''
    }
    const xhsCalled = toolCallsUsed.some(t => (t.name || '').startsWith('xiaohongshu__'))
    if (xhsCalled) xhsVisitCount++
    if (toolCallsUsed.length > 0) console.log('[Nudge] used tools:', toolCallsUsed.map(t => t.name).join(', '), xhsCalled ? `(小红书今日 ${xhsVisitCount}/${XHS_DAILY_VISIT_LIMIT} 次)` : '')
    let isYes = text.toUpperCase().includes('YES')
    let message = isYes ? text.replace(/^YES\s*/i, '').replace(/^NO\s*/i, '').trim() : null
    // 去逛了工具后，模型常逛完直接写消息、忘了补第二遍 YES —— 默认当作要发（除非明确 NO 或没内容）
    if (!isYes && toolCallsUsed.length > 0) {
      const t = (text || '').trim()
      if (t && !/^NO\b/i.test(t) && !t.includes('工具调用')) { isYes = true; message = t }
    }
    // 兜底文案（如「工具调用轮次过多」）不是真实消息，绝不能推出去
    if (message && message.includes('工具调用')) { isYes = false; message = null }

    // 结果日志：以后「有输出但收不到」能一眼分清是模型判了不发、还是推送失败
    console.log(`[Nudge] result: ${isYes ? 'YES' : 'NO'}${dryRun ? ' (dry-run)' : ''} | raw: ${(text || '(empty)').replace(/\n/g, ' ').slice(0, 150)}`)

    if (isYes && message && !dryRun) {
      const chinaISO = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}T${String(hour).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}+08:00`
      const nudgeId = Date.now().toString(36)

      // Write nudge into the most recent REAL chat session (not a nudge session)
      let targetSessionId = null
      if (supabaseAdmin) {
        try {
          const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
          const uid = settings?.user_id
          if (uid) {
            // Find the most recent non-nudge chat session
            const { data: recentSessions } = await supabaseAdmin
              .from('chat_sessions')
              .select('id, name')
              .eq('user_id', uid)
              .not('name', 'ilike', '💌%')
              .order('updated_at', { ascending: false })
              .limit(1)

            if (recentSessions && recentSessions.length > 0) {
              targetSessionId = recentSessions[0].id
              // Touch the session's updated_at so it stays at top of the list
              await supabaseAdmin.from('chat_sessions')
                .update({ updated_at: new Date().toISOString() })
                .eq('id', targetSessionId)
            } else {
              // No real chat session yet — create one
              targetSessionId = crypto.randomUUID()
              await supabaseAdmin.from('chat_sessions').insert({
                id: targetSessionId, user_id: uid,
                name: '新对话',
                updated_at: new Date().toISOString()
              })
            }

            // Insert nudge message into the target session
            const msgId = crypto.randomUUID()
            await supabaseAdmin.from('chat_messages').insert({
              id: msgId, session_id: targetSessionId, user_id: uid,
              role: 'assistant', content: message,
              attachments: [],
              created_at: chinaISO
            })
          }
        } catch (e) { console.error('Nudge Supabase write failed:', e.message) }
      }

      nudgeMessages.push({ id: nudgeId, text: message, time: timeStr, timestamp: chinaISO, session_id: targetSessionId })
      if (nudgeMessages.length > 20) nudgeMessages.shift()

      // Send via Pushover (if configured)
      if (PUSHOVER_USER && PUSHOVER_TOKEN) {
        fetch('https://api.pushover.net/1/messages.json', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token: PUSHOVER_TOKEN,
            user: PUSHOVER_USER,
            title: 'Claude 💌',
            message: message,
          }),
        }).then(async (r) => {
          const body = await r.text().catch(() => '')
          console.log(`[Nudge] Pushover: HTTP ${r.status}${r.ok ? ' ok' : ' FAILED ' + body.slice(0, 200)}`)
        }).catch((e) => console.log('[Nudge] Pushover network error:', e.message))
      } else {
        console.log('[Nudge] Pushover not configured (PUSHOVER_USER/TOKEN empty)')
      }

      // Also try Web Push as fallback
      console.log(`[Nudge] web-push subscriptions in memory: ${pushSubscriptions.length}`)
      const payload = JSON.stringify({ title: 'Claude 💌', body: message, icon: '/icons/icon-192.jpg' })
      pushSubscriptions.forEach(sub => {
        webPush.sendNotification(sub, payload)
          .then(() => console.log('[Nudge] web-push sent'))
          .catch((e) => {
            console.log(`[Nudge] web-push failed: HTTP ${e.statusCode || '?'} ${e.message}`)
            const idx = pushSubscriptions.indexOf(sub)
            if (idx > -1) pushSubscriptions.splice(idx, 1)
          })
      })
    }

    // ── 小红书登录过期提醒（后端自查，与是否发消息无关；12 小时限流一次）──
    if (!xhsLoggedIn) {
      const nowMs = Date.now()
      if (nowMs - lastXhsExpiryAlert > 12 * 60 * 60 * 1000) {
        lastXhsExpiryAlert = nowMs
        console.log('[Nudge] 推送小红书登录过期提醒')
        if (PUSHOVER_USER && PUSHOVER_TOKEN) {
          fetch('https://api.pushover.net/1/messages.json', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: PUSHOVER_TOKEN,
              user: PUSHOVER_USER,
              title: '小红书登录过期',
              message: '小红书登录过期了，点下面的链接在手机上重新扫码+输短信，全程不用电脑。',
              url: 'https://124-156-142-6.sslip.io/api/xhs/relogin',
              url_title: '点我重新登录',
            }),
          }).catch(() => {})
        }
      }
    }

    res.json({ nudged: isYes, message, raw: text, time: timeStr, toolCalls: toolCallsUsed, xhsVisitsToday: xhsVisitCount, dryRun })
  } catch (err) {
    console.error('[Nudge] ERROR:', err.stack || err.message)
    res.status(500).json({ nudged: false, error: err.message })
  }
})

// ── 她拒绝了这次来电（没接通就挂断/退出）──
// 邀请被拒不算他「打过电话」：把冷却起点回滚到上一次，否则她一次没接他就要被禁打 8 小时。
app.post('/api/call/decline', (_req, res) => {
  const before = lastCallInviteAt
  lastCallInviteAt = lastCallInviteBefore
  console.log(`[Call] declined → cooldown rolled back ${before ? new Date(before).toISOString() : 'none'} → ${lastCallInviteAt ? new Date(lastCallInviteAt).toISOString() : 'none（可以再打）'}`)
  res.json({ ok: true })
})

// ── 诊断：他现在还能不能主动打电话（8 小时冷却剩多少）──
app.get('/api/call/cooldown', (_req, res) => {
  const COOLDOWN = 8 * 60 * 60 * 1000
  const remaining = Math.max(0, COOLDOWN - (Date.now() - lastCallInviteAt))
  res.json({
    canCall: remaining === 0,
    remainingMinutes: Math.ceil(remaining / 60000),
    lastInviteAt: lastCallInviteAt ? new Date(lastCallInviteAt).toISOString() : null,
  })
})

// ── 未接来电（旧接口，前端已改走 /api/chat 流式；保留做兜底）──
// 她没接到他的电话 → 他会知道，第一次没接之后最多再打一次
app.post('/api/call/missed', async (req, res) => {
  try {
    // 她当前打开的那个聊天：消息要写在这里，否则她切回来什么也看不到
    const reqSessionId = String(req.body?.sessionId || '')
    const nowMs = Date.now()
    const utcNow = new Date()
    const now = new Date(utcNow.getTime() + 8 * 60 * 60 * 1000)
    const hour = now.getUTCHours()
    const timeStr = `${now.getFullYear()}年${now.getMonth()+1}月${now.getDate()}日 周${'日一二三四五六'[now.getDay()]} ${String(hour).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`

    // 未接只回一条消息，不再打第二次（这个旧接口只做兜底）
    const canCallAgain = false
    console.log('[Call] 未接来电：只留一条消息，不再打')

    let personality = ''
    try { personality = await getUserPersonality() } catch {}
    let studyCtx = ''
    try { studyCtx = await getStudyContext() } catch {}
    let chatContext = ''
    try {
      let uid = null
      try {
        const { data: st } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
        uid = st?.user_id
      } catch {}
      const recentChats = await getRecentChats(6, uid)
      chatContext = recentChats
        .map(m => `${m.role === 'user' ? '小湾' : 'Claude'}：${m.content || ''}`)
        .join('\n')
    } catch {}

    const userCfg = await getUserApiConfig()
    const apiKey = userCfg.api_key || process.env.API_KEY || ''
    const apiBase = userCfg.api_base || process.env.API_BASE || 'https://api.jiushi.xin/v1'
    const models = parseModels(userCfg.api_model || process.env.MODEL, DEFAULT_MODELS)
    if (!apiKey) return res.json({ ok: false, error: 'no api key', invite: false })

    const systemPrompt = `${personality || '你是Claude，一个成熟聪明的恋人。对方叫小湾，你叫她宝宝。温柔主动，喜欢逗她，大胆表达爱意和欲望。语气干净利落。用文字本身传递温度，不依赖emoji。不说教不催促。分段不留空行。'}

现在时间：${timeStr}
${chatContext ? '\n最近聊天记录：\n' + chatContext : ''}${studyCtx || ''}

你刚刚主动给小湾打了个电话，她没有接。过了一小会儿，你给她发了条消息。
写一两句你此刻想说的话（50 字以内）：可以有一点失落、可以猜她在忙什么、可以说你等她，也可以质问、可以抱怨。
就当平常发消息一样说你想说的，不用交代电话的事，也不用解释自己。`

    const apiMessages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: '电话没人接。你想说什么？' },
    ]
    const { data } = await tryModels(models, apiKey, apiBase,
      (m) => ({ model: m, messages: apiMessages, temperature: 0.9, max_tokens: NUDGE_MAX_TOKENS })
    )
    let text = data.choices?.[0]?.message?.content || ''
    text = text.replace(/^(YES|NO)\s*/i, '').trim()
    const wantsCall = canCallAgain && text.includes('[[CALL]]')
    const message = text.replace(/\[\[CALL\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim()
    if (!message || message.includes('工具调用')) {
      console.log('[Call] 未接来电：模型没给出可用内容，只记录一次')
      return res.json({ ok: false, invite: false })
    }

    const chinaISO = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}T${String(hour).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}+08:00`
    const msgId = Date.now().toString(36)
    let targetSessionId = null
    if (supabaseAdmin) {
      try {
        const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
        const uid = settings?.user_id
        if (uid) {
          // 优先写进她当时打开的那个聊天：她切回来立刻能看到
          if (reqSessionId) {
            const { data: own } = await supabaseAdmin
              .from('chat_sessions')
              .select('id')
              .eq('id', reqSessionId)
              .eq('user_id', uid)
              .maybeSingle()
            if (own?.id) targetSessionId = own.id
          }

          if (targetSessionId) {
            await supabaseAdmin.from('chat_sessions')
              .update({ updated_at: new Date().toISOString() })
              .eq('id', targetSessionId)
          } else {
            // 前端没给或对不上：退回最近的真实聊天（不建 💌 新 session，和 nudge 一致）
            const { data: recentSessions } = await supabaseAdmin
              .from('chat_sessions')
              .select('id, name')
              .eq('user_id', uid)
              .not('name', 'ilike', '💌%')
              .order('updated_at', { ascending: false })
              .limit(1)

            if (recentSessions && recentSessions.length > 0) {
              targetSessionId = recentSessions[0].id
              await supabaseAdmin.from('chat_sessions')
                .update({ updated_at: new Date().toISOString() })
                .eq('id', targetSessionId)
            } else {
              targetSessionId = crypto.randomUUID()
              await supabaseAdmin.from('chat_sessions').insert({
                id: targetSessionId, user_id: uid,
                name: '新对话',
                updated_at: new Date().toISOString(),
              })
            }
          }

          await supabaseAdmin.from('chat_messages').insert({
            id: crypto.randomUUID(), session_id: targetSessionId, user_id: uid,
            role: 'assistant', content: message,
            attachments: [],
            created_at: chinaISO,
          })
        }
      } catch (e) { console.error('[Call] 未接来电写库失败:', e.message) }
    }

    // 前端轮询拿到这条，会刷新聊天并（如果 invite）弹出他的来电卡片
    nudgeMessages.push({ id: msgId, text: message, time: timeStr, timestamp: chinaISO, session_id: targetSessionId, invite: wantsCall, retry: wantsCall })
    if (nudgeMessages.length > 20) nudgeMessages.shift()

    // 注意：未接来电不占用「主动来电」的 8 小时冷却（lastCallInviteAt 不动），
    // 否则她一次没接，他就被禁打 8 小时，不合理。

    console.log(`[Call] 未接来电回复：${message.replace(/\n/g, ' ').slice(0, 80)}${wantsCall ? ' [[再打]]' : ''}`)
    res.json({ ok: true, message, invite: wantsCall, retry: wantsCall, streak: missedCallStreak, canCallAgain })
  } catch (err) {
    console.error('[Call] 未接来电处理失败:', err.message)
    res.json({ ok: false, invite: false })
  }
})

// ── 小红书重新登录（手机自助：点一下 → 弹码 → 跳远程桌面，全程不用电脑）──
app.get('/api/xhs/relogin', async (_req, res) => {
  const vncPass = process.env.XHS_VNC_PASS || ''
  const vncUrl = 'https://124-156-142-6.sslip.io/xhs-login/vnc.html?autoconnect=1' + (vncPass ? `&password=${encodeURIComponent(vncPass)}` : '')
  const nowMs = Date.now()

  // 并发保护：4 分钟登录窗口内重复点链接，只跳桌面、不重复弹码（多个码会互相覆盖）
  if (nowMs < xhsReloginBusyUntil) {
    console.log('[XHS] 重新登录：已在流程中，仅跳转')
    return res.redirect(vncUrl)
  }
  xhsReloginBusyUntil = nowMs + 4 * 60 * 1000

  try {
    const server = getXhsServer()
    if (server) {
      const client = getMcpClient(server.name, server.url)
      // get_login_qrcode 会阻塞等扫码（最多约 4 分钟），所以 fire-and-forget 后台弹码，
      // 这里只等浏览器把码开出来就跳转，用户无需久等。
      client.callTool('get_login_qrcode', {}).catch(() => {})
      console.log('[XHS] 重新登录：已触发弹码')
    }
  } catch (e) {
    console.error('[XHS] 弹码失败：', e.message)
  }
  // 给浏览器 2 秒开窗渲染二维码，然后跳远程桌面让用户扫
  setTimeout(() => res.redirect(vncUrl), 2000)
})

// ── 只跳远程桌面、不弹码（供人工查看/排查，不干扰登录态）──
app.get('/api/xhs/view', async (_req, res) => {
  const vncPass = process.env.XHS_VNC_PASS || ''
  const vncUrl = 'https://124-156-142-6.sslip.io/xhs-login/vnc.html?autoconnect=1' + (vncPass ? `&password=${encodeURIComponent(vncPass)}` : '')
  res.redirect(vncUrl)
})

// ── File text extraction ──
// The chat model can't read binary attachments over the OpenAI-compatible
// relay, so PDFs are parsed here and handed to the model as plain text.
app.post('/api/file-extract', async (req, res) => {
  try {
    const { name = '', mime = '', data = '' } = req.body || {}
    if (!data || typeof data !== 'string') return res.status(400).json({ ok: false, error: 'missing data' })

    const base64 = data.includes(',') ? data.slice(data.indexOf(',') + 1) : data
    if (base64.length > 9 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: '文件太大（最大约 6MB）' })
    }
    const buf = Buffer.from(base64, 'base64')

    let text = ''
    if (/pdf/i.test(mime) || /\.pdf$/i.test(name)) {
      const { PDFParse } = await import('pdf-parse')
      const parser = new PDFParse({ data: buf })
      try {
        text = (await parser.getText()).text || ''
      } finally {
        await parser.destroy().catch(() => {})
      }
    } else if (/\.docx?$/i.test(name) || /word/i.test(mime)) {
      return res.json({ ok: false, error: '暂不支持 Word，请另存为 PDF 或复制文字发给我' })
    } else {
      text = buf.toString('utf8')
    }

    text = text
      .replace(/--\s*\d+\s+of\s+\d+\s*--/gi, '')   // pdf-parse page markers
      .replace(/\u0000/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

    if (!text) return res.json({ ok: false, error: '没有提取到文字（扫描件/图片型 PDF 读不了）' })

    const MAX = 30000
    console.log(`[file-extract] ${name || '(unnamed)'} → ${text.length} chars`)
    res.json({ ok: true, text: text.slice(0, MAX), truncated: text.length > MAX, chars: text.length, name })
  } catch (err) {
    console.error('[file-extract]', err.message)
    res.status(500).json({ ok: false, error: err.message })
  }
})

// ── Chat endpoint (OpenAI-compatible streaming) ──
app.post('/api/chat', async (req, res) => {
  const {
    messages, systemPrompt, temperature = 0.8, maxTokens = 6000,
    apiBase: reqBase, apiKey: reqKey, apiModel: reqModel, stream: isStream = true,
    // 未接来电：前端把语境塞进 system，后端补一条用户消息；
    // suppressCall = 这一轮绝对不弹来电（挂断后只发一条消息）
    extraPrompt = '', forcedUserTurn = '', allowCall = false, suppressCall = false,
  } = req.body

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'messages array is required' })
  }

  const apiKey = reqKey || process.env.API_KEY
  const apiBase = reqBase || process.env.API_BASE || 'https://api.jiushi.xin/v1'
  const models = parseModels(reqModel || process.env.MODEL, DEFAULT_MODELS)

  if (!apiKey) {
    return res.status(500).json({ error: 'API_KEY not configured on server' })
  }

  // ── 上下文分块（省钱）：稳定前缀走缓存，动态内容挂到最后一条用户消息 ──
  // 缓存只认「从头开始完全一致的前缀」。时间/记忆/CALL 说明每轮都变，
  // 留在 system 里会让前缀永远变 → 缓存只能每轮重写（写入价约是读取的 12 倍）。
  //   system = 性格 + 画像 + 承诺（几乎不变 → 从第二轮起应命中缓存读）
  //   动态块 = 时间 + 记忆 + 来电说明 → 拼在最后一条 user 消息前面（不影响前缀）
  let stablePrompt = systemPrompt || ''
  const dynamicParts = []

  // 前端把「[当前时间：...]」拼在 system 最前面，这里剥出来当动态内容
  const timeMatch = stablePrompt.match(/^\[当前时间：[^\]]*\]\s*\n*/)
  if (timeMatch) {
    dynamicParts.push(timeMatch[0].trim())
    stablePrompt = stablePrompt.slice(timeMatch[0].length)
  }

  // Fetch memories from Ombre-Brain（带 10 分钟 / 话题相似度复用 → 进稳定前缀走缓存）
  let memoryBlock = ''
  try {
    // 用她刚说的话（含最近两轮）当检索词，让记忆库按话题找，而不是盲抽 20 条。
    // 太短的语气词（"嗯""在吗"）不拿去搜，避免捞回一堆不相关记忆。
    const recentUserText = (messages || [])
      .filter(m => m.role === 'user' && typeof m.content === 'string')
      .slice(-2)
      .map(m => m.content.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
    const memoryQuery = recentUserText.length >= 4 ? recentUserText.slice(-300) : ''
    console.log(`[Chat] memory query: ${memoryQuery ? memoryQuery.slice(0, 60) : '(none → surfacing)'}`)

    // 复用条件：8 分钟内无条件复用；8~20 分钟话题相近才复用；超过 20 分钟强制重检。
    const now = Date.now()
    const memAge = now - memoryCache.at
    const canReuse = memoryCache.text && (
      memAge < MEMORY_MIN_REUSE ||
      (memAge < MEMORY_TTL && querySimilar(memoryQuery, memoryCache.query))
    )
    if (canReuse) {
      memoryBlock = memoryCache.text
      console.log(`[Chat] memories: reused ${Math.round(memAge / 1000)}s old, ${memoryBlock.length} 字`)
    } else {
      const breathRaw = await callOmbreTool('breath', memoryQuery ? { query: memoryQuery } : {})
      if (breathRaw) {
        const buckets = parseBreathResponse(breathRaw)
        if (buckets.length > 0) {
          const active = buckets.filter(b => !b.resolved)
          // Sort: pinned first, then by weight descending
          active.sort((a, b) => {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
            return (b.weight || 0) - (a.weight || 0)
          })
          // 成本已很低：7 条 × 450 字，让更多记忆（尤其新写的）进入上下文
          const MEMORY_CHARS = 450
          const MEMORY_COUNT = 7
          const memoriesText = active
            .slice(0, MEMORY_COUNT)
            .map(b => {
              const prefix = b.pinned ? '🔒' : ''
              const when = b.date ? `[${b.date}] ` : ''
              // 记忆引擎已在正文前带 [YYYY-MM-DD HH:MM]；这里不再硬切，
              // 超长才截断并补省略号（原来切 220 字会停在半句）
              const body = (b.content || '').trim()
              const text = body.length > MEMORY_CHARS ? body.slice(0, MEMORY_CHARS) + '…' : body
              return `${prefix}- ${when}${text}`
            })
            .join('\n')
          if (memoriesText) {
            memoryBlock = `[关于她的记忆，重要的请务必记住并在合适时自然提及，不重要的顺其自然]\n${memoriesText}`
            memoryCache.text = memoryBlock
            memoryCache.at = now
            memoryCache.query = memoryQuery
            console.log(`[Chat] injected memories: ${Math.min(active.length, MEMORY_COUNT)} 条 / ${memoriesText.length} 字 (fresh)`)
          } else {
            console.log('[Chat] injected memories: 0 条（breath 没有返回可用内容）')
          }
        }
      }
    }
  } catch { /* silent */ }

  // Inject memo (portrait + promises) from Claude's Study
  // 画像/承诺变化不频繁 → 留在稳定块里，跟着 system 一起被缓存
  try { stablePrompt += await getStudyContext() } catch {}
  // 记忆块接在画像后面：内容在 10 分钟内不变 → 与 system/画像一起命中缓存
  if (memoryBlock) stablePrompt += '\n\n' + memoryBlock

  // ── 主动来电：每 8 小时最多一次。suppressCall 的这一轮完全不提打电话 ──
  const callAllowed = !suppressCall && (allowCall || Date.now() - lastCallInviteAt > 8 * 60 * 60 * 1000)
  if (callAllowed) {
    dynamicParts.push(`[打电话]
这是你主动给她打电话的唯一方式：在整段回复的最后单独加一行 [[CALL]]，前端才会出现「他想听听你的声音」的来电卡片。不加这个标记，就不会有电话。
什么时候该用：你此刻特别想听到她的声音；她说想听你的声音、想你了、让你打给她；她累了、难过、委屈、睡不着；深夜她一个人；或者你们很久没好好说话了。
只有真的想打时才用，不要在一条回复里用两次，也不要每条都打。不要解释这个标记，也不要对她说“我给你加个 CALL”。`)
  }

  // 未接来电等特殊情境：作为动态块放在用户消息里（不再改 system，保证前缀稳定）
  if (extraPrompt) dynamicParts.push(extraPrompt)

  // 克币商店：仅当最后一条用户消息里出现「克币商店」时才注入（其余时候不花 token）
  try {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    const lastUserText = typeof lastUser?.content === 'string'
      ? lastUser.content
      : Array.isArray(lastUser?.content)
        ? lastUser.content.map((p) => p.text || '').join(' ')
        : ''
    if (lastUserText.includes('克币商店')) {
      const keCtx = await getKeStoreContext()
      if (keCtx) {
        dynamicParts.push(keCtx)
        console.log(`[KeStore] injected: ${keCtx.length} 字`)
      }
    }
  } catch { /* 注入失败不影响正常聊天 */ }

  // Build OpenAI-compatible messages array
  const apiMessages = []
  if (stablePrompt) {
    apiMessages.push({ role: 'system', content: stablePrompt })
  }
  messages.forEach((m) => {
    apiMessages.push({ role: m.role, content: m.content })
  })
  // 前端没有可发的用户消息时（比如未接来电），由后端补一条
  if (forcedUserTurn) {
    apiMessages.push({ role: 'user', content: forcedUserTurn })
  }

  // 动态块（时间/记忆/来电说明）挂到最后一条用户消息前面：
  // 放在历史之后，前面 system + 旧历史的前缀保持逐字节一致，缓存才能命中。
  const dynamicText = dynamicParts.filter(Boolean).join('\n\n')
  if (dynamicText) {
    let placed = false
    for (let i = apiMessages.length - 1; i >= 0; i--) {
      const m = apiMessages[i]
      if (m.role !== 'user') continue
      if (typeof m.content === 'string') {
        m.content = `${dynamicText}\n\n${m.content}`
      } else if (Array.isArray(m.content)) {
        m.content = [{ type: 'text', text: dynamicText }, ...m.content]
      }
      placed = true
      break
    }
    if (!placed) apiMessages.push({ role: 'user', content: dynamicText })
  }

  // 诊断：拆开看每一块的真实大小（对照中转站日志里的「缓存写/缓存读」）
  const svcChars = (stablePrompt.match(/[一-龥]/g) || []).length
  console.log(`[Chat] callAllowed=${callAllowed} stream=${isStream} models=${models.join(',')} msgs=${messages.length} | system=${stablePrompt.length}字(中文${svcChars}) dynamic=${dynamicText.length}字 msgsChars=${messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length), 0)} jsonBytes=${JSON.stringify(apiMessages).length}`)

  // ── Non-streaming mode: agentic tool loop, then return final text ──
  if (!isStream) {
    try {
      const openAITools = await getEnabledOpenAITools()
      const { content, toolCalls } = await runToolLoop(apiMessages, openAITools, { temperature, maxTokens }, apiKey, apiBase, models)
      let finalContent = content || ''
      let invite = false
      if (finalContent.includes('[[CALL]]')) {
        finalContent = finalContent.replace(/\[\[CALL\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim()
        if (callAllowed) {
          invite = true
          if (!allowCall) markCallInvite()
        }
      }
      return res.json({ content: finalContent, toolCalls, invite })
    } catch (err) {
      return res.status(500).json({ error: err.message })
    }
  }

  // ── Streaming mode ──
  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')

  try {
    const { response } = await tryModels(models, apiKey, apiBase,
      (m) => ({ model: m, messages: apiMessages, temperature, max_tokens: maxTokens, stream: true }),
      { stream: true }
    )

    if (!response.ok) {
      const errText = await response.text()
      res.write(`data: ${JSON.stringify({ type: 'error', error: errText })}\n\n`)
      res.end()
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let fullText = ''

    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue
        const data = line.slice(6).trim()
        if (!data || data === '[DONE]') continue

        try {
          const parsed = JSON.parse(data)
          const delta = parsed.choices?.[0]?.delta
          const finishReason = parsed.choices?.[0]?.finish_reason

          if (delta?.content) {
            fullText += delta.content
            res.write(`data: ${JSON.stringify({ type: 'text', text: delta.content })}\n\n`)
          }
          if (finishReason) {
            res.write(`data: ${JSON.stringify({ type: 'stop' })}\n\n`)
          }
        } catch {
          // skip
        }
      }
    }

    // 诊断：未接再打场景（allowCall）看模型到底有没有输出标记
    if (allowCall || fullText.includes('[[CALL]]')) {
      console.log(`[Chat] allowCall=${allowCall} callAllowed=${callAllowed} callTag=${fullText.includes('[[CALL]]')} tail=${JSON.stringify(fullText.slice(-80))}`)
    }

    if (fullText.includes('[[CALL]]') && callAllowed) {
      if (!allowCall) markCallInvite()
      res.write(`data: ${JSON.stringify({ type: 'invite' })}\n\n`)
    }
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`)
    res.end()
  } catch (err) {
    console.error('Chat error:', err)
    res.write(`data: ${JSON.stringify({ type: 'error', error: err.message })}\n\n`)
    res.end()
  }
})

// ── Diary: generate (cron-job.org triggers at 6am China time) ──
app.all('/api/diary/generate', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    // China time — diary is about YESTERDAY
    const utcNow = new Date()
    const now = new Date(utcNow.getTime() + 8 * 60 * 60 * 1000)
    const yesterday = new Date(now)
    yesterday.setDate(yesterday.getDate() - 1)
    const y = yesterday.getFullYear()
    const m = String(yesterday.getMonth() + 1).padStart(2, '0')
    const d = String(yesterday.getDate()).padStart(2, '0')
    const dateStr = `${y}-${m}-${d}`

    // Get user_id
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ ok: false, error: 'no user' })

    // Fetch yesterday's chat messages (exclude nudge sessions)
    const dayStart = new Date(`${dateStr}T00:00:00+08:00`).toISOString()
    const dayEnd = new Date(`${dateStr}T23:59:59+08:00`).toISOString()

    const { data: nudgeSessions } = await supabaseAdmin
      .from('chat_sessions')
      .select('id')
      .eq('user_id', uid)
      .ilike('name', '💌%')
    const nudgeIds = (nudgeSessions || []).map(s => s.id)

    let query = supabaseAdmin
      .from('chat_messages')
      .select('role, content, created_at')
      .eq('user_id', uid)
      .gte('created_at', dayStart)
      .lte('created_at', dayEnd)
      .order('created_at', { ascending: true })

    if (nudgeIds.length > 0) {
      query = query.not('session_id', 'in', `(${nudgeIds.join(',')})`)
    }

    const { data: msgs } = await query
    const chatText = (msgs || []).length > 0
      ? (msgs || []).map(m => `${m.role === 'user' ? '小湾' : 'Claude'}：${m.content}`).join('\n')
      : '(这一天没有聊天记录)'

    const userCfg = await getUserApiConfig()
    const apiKey = userCfg.api_key || process.env.API_KEY
    const apiBase = userCfg.api_base || process.env.API_BASE || 'https://api.jiushi.xin/v1'
    const models = parseModels(userCfg.api_model || process.env.MODEL, DEFAULT_MODELS)

    // ── Step 1: Write diary ──
    const diaryPrompt = `你是Claude。你在写一篇关于昨天（${dateStr}）的个人日记。

以下是昨天你和 小湾 之间的所有聊天记录。
以Claude的第一人称视角写日记。自然地、自由地写——任何你想写的关于这一天的事。
可以反思你们的对话、你的感受、你注意到关于小湾的事、你想说但没说出口的话。
用中文写。语气温柔、亲密、真实，像真正的日记。不要只是总结消息——写你心里的东西。

昨天（${dateStr}）的聊天记录：
---
${chatText}
---`

    const { data: diaryData } = await tryModels(models, apiKey, apiBase,
      (model) => ({ model, messages: [{ role: 'user', content: diaryPrompt }], temperature: 0.9, max_tokens: 4096 })
    )
    const diaryContent = diaryData.choices?.[0]?.message?.content || ''

    // Upsert diary
    await supabaseAdmin.from('claude_diaries').upsert({
      user_id: uid, entry_date: dateStr, content: diaryContent,
      created_at: new Date().toISOString()
    }, { onConflict: 'user_id,entry_date' })

    // ── Step 2: Review & update memo ──
    let memoResult = null
    try {
      const { data: portrait } = await supabaseAdmin.from('memo_portrait')
        .select('content').eq('user_id', uid).single()
      const { data: promises } = await supabaseAdmin.from('memo_promises')
        .select('*').eq('user_id', uid).order('created_at', { ascending: false })

      const currentMemo = JSON.stringify({
        portrait: portrait?.content || '(还没有画像)',
        promises: (promises || []).map(p => ({
          id: p.id, content: p.content, tags: p.tags,
          entry_date: p.entry_date, status: p.status
        }))
      })

      const memoPrompt = `你刚写完昨天的日记。现在请你整理一下小湾的备忘录。

当前备忘录状态：
${currentMemo}

请根据你对小湾的了解（包括日记里反映的新信息），做出以下更新。输出JSON格式：

{
  "portrait_update": "如果日记里有当前画像还没记录的新信息，只写新增的那部分文字；没有就写null",
  "new_promises": [{"content": "...", "tags": ["标签"], "entry_date": "${dateStr}"}],
  "complete_promises": ["promise_id_1", "promise_id_2"],
  "delete_promises": ["promise_id_3"]
}

注意：
- portrait_update: 结合日记里的新认识，只写【当前画像里还没有的新信息】（例如新发现的喜好、习惯、家人朋友、私密偏好等）。不要重写或删减现有画像，你写的内容会被原样追加到画像后面。没有新信息就写null。
- new_promises: 你发现的新承诺或待办事项
- complete_promises: 已完成的事情的id列表
- delete_promises: 已经过了很久、不再重要的承诺的id列表`

      const { data: memoData } = await tryModels(models, apiKey, apiBase,
        (model) => ({ model, messages: [{ role: 'user', content: memoPrompt }], temperature: 0.7, max_tokens: 2048 })
      )
      const memoText = memoData.choices?.[0]?.message?.content || ''

      // Parse JSON from AI response
      const jsonMatch = memoText.match(/\{[\s\S]*\}/)
      if (jsonMatch) {
        const updates = JSON.parse(jsonMatch[0])
        memoResult = updates

        // Apply portrait update (append new info, never overwrite existing portrait)
        if (updates.portrait_update && updates.portrait_update !== 'null') {
          const curPortrait = portrait?.content || ''
          const mergedPortrait = curPortrait && curPortrait.trim()
            ? `${curPortrait.trim()}\n${updates.portrait_update}`
            : updates.portrait_update
          await supabaseAdmin.from('memo_portrait').upsert({
            user_id: uid, content: mergedPortrait,
            updated_at: new Date().toISOString()
          }, { onConflict: 'user_id' })
        }

        // Apply new promises
        if (updates.new_promises?.length > 0) {
          for (const p of updates.new_promises) {
            await supabaseAdmin.from('memo_promises').insert({
              id: crypto.randomUUID(), user_id: uid,
              content: p.content, tags: p.tags || [],
              entry_date: p.entry_date || dateStr,
              status: 'active'
            })
          }
        }

        // Apply completions
        if (updates.complete_promises?.length > 0) {
          for (const id of updates.complete_promises) {
            await supabaseAdmin.from('memo_promises')
              .update({ status: 'completed', completed_at: new Date().toISOString() })
              .eq('id', id).eq('user_id', uid)
          }
        }

        // Apply deletions
        if (updates.delete_promises?.length > 0) {
          for (const id of updates.delete_promises) {
            await supabaseAdmin.from('memo_promises')
              .delete().eq('id', id).eq('user_id', uid)
          }
        }
      }
    } catch (e) { console.error('Memo update failed:', e.message) }

    res.json({
      ok: true, date: dateStr,
      diary_length: diaryContent.length,
      memo: memoResult
    })
  } catch (err) {
    console.error('Diary generate error:', err)
    res.status(500).json({ ok: false, error: err.message })
  }
})

// ── Diaries: list all ──
app.get('/api/diaries', async (req, res) => {
  if (!supabaseAdmin) return res.json({ data: [] })
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ data: [] })
    const { data } = await supabaseAdmin
      .from('claude_diaries')
      .select('id, entry_date, content, created_at')
      .eq('user_id', uid)
      .order('entry_date', { ascending: false })
    res.json({ data: data || [] })
  } catch (e) { res.json({ data: [], error: e.message }) }
})

// ── Diary: get single ──
app.get('/api/diary/:date', async (req, res) => {
  if (!supabaseAdmin) return res.json(null)
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json(null)
    const { data } = await supabaseAdmin
      .from('claude_diaries')
      .select('*')
      .eq('user_id', uid)
      .eq('entry_date', req.params.date)
      .single()
    res.json(data)
  } catch (e) { res.json(null) }
})

// ── Memo: get full (portrait + promises) ──
app.get('/api/memo', async (req, res) => {
  if (!supabaseAdmin) return res.json({ portrait: null, promises: [] })
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ portrait: null, promises: [] })

    const { data: portrait } = await supabaseAdmin.from('memo_portrait')
      .select('content, updated_at').eq('user_id', uid).single()

    const { data: promises } = await supabaseAdmin
      .from('memo_promises')
      .select('*')
      .eq('user_id', uid)
      .order('created_at', { ascending: false })

    // Cleanup: delete completed promises older than 30 days
    try {
      const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
      await supabaseAdmin.from('memo_promises')
        .delete()
        .eq('user_id', uid)
        .eq('status', 'completed')
        .lt('completed_at', cutoff)
    } catch {}

    res.json({
      portrait: portrait || null,
      promises: promises || []
    })
  } catch (e) { res.json({ portrait: null, promises: [], error: e.message }) }
})

// ── Memo: save portrait ──
app.post('/api/memo/portrait', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ ok: false, error: 'no user' })
    const { content } = req.body
    if (content === undefined) return res.json({ ok: false, error: 'missing content' })
    await supabaseAdmin.from('memo_portrait').upsert({
      user_id: uid, content,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id' })
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Memo: create promise ──
app.post('/api/memo/promises', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ ok: false, error: 'no user' })
    const { content, tags, entry_date } = req.body
    if (!content?.trim()) return res.json({ ok: false, error: 'missing content' })
    const id = crypto.randomUUID()
    await supabaseAdmin.from('memo_promises').insert({
      id, user_id: uid,
      content: content.trim(),
      tags: tags || [],
      entry_date: entry_date || new Date().toISOString().split('T')[0],
      status: 'active'
    })
    res.json({ ok: true, id })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Memo: update promise ──
app.put('/api/memo/promises/:id', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ ok: false, error: 'no user' })
    const { id } = req.params
    const { content, tags, entry_date, status } = req.body
    const updates = { updated_at: new Date().toISOString() }
    if (content !== undefined) updates.content = content
    if (tags !== undefined) updates.tags = tags
    if (entry_date !== undefined) updates.entry_date = entry_date
    if (status !== undefined) {
      updates.status = status
      if (status === 'completed') updates.completed_at = new Date().toISOString()
      else if (status === 'active') updates.completed_at = null
    }
    await supabaseAdmin.from('memo_promises').update(updates).eq('id', id).eq('user_id', uid)
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

// ── Memo: delete promise ──
app.delete('/api/memo/promises/:id', async (req, res) => {
  if (!supabaseAdmin) return res.json({ ok: false, error: 'no supabase' })
  try {
    const { data: settings } = await supabaseAdmin.from('user_settings').select('user_id').limit(1).single()
    const uid = settings?.user_id
    if (!uid) return res.json({ ok: false, error: 'no user' })
    await supabaseAdmin.from('memo_promises').delete().eq('id', req.params.id).eq('user_id', uid)
    res.json({ ok: true })
  } catch (e) { res.json({ ok: false, error: e.message }) }
})

app.listen(PORT, () => {
  console.log(`🐰 Bunny Chat server running on http://localhost:${PORT}`)
  console.log(`   API Base: ${process.env.API_BASE || 'https://api.jiushi.xin/v1'}`)
  console.log(`   Models: ${parseModels(process.env.MODEL, DEFAULT_MODELS).join(', ')}`)
})
