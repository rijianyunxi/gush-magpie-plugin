// Gush Studio (api.gush.cc) for OpenCode and magpie.
//
// Gush serves an OpenAI-compatible inference API at https://api.gush.cc/v1:
// chat completions, the Responses API and Anthropic Messages all answer, and
// GET /v1/models lists the models the account can use.
//
// Two ways in:
//   - a browser device-code sign-in (the same flow Gush Studio's own desktop
//     app runs: POST /api/v1/cli/device/start → the authorize page →
//     POST /api/v1/cli/device/poll) that ends in a gapp_<64 hex> desktop
//     token. Those accounts bill against the subscription's windows, and the
//     plugin sends X-Gush-Billing-Mode: subscription on every request (the
//     gateway reads it; switch an account to wallet billing from its usage
//     card, or set metadata.billing to "balance" on the saved sign-in).
//   - an sk-… API key from the Gush portal's Keys page, billed by the key's
//     own binding (its routing group / pay-as-you-go), no billing header.
//
// The usage card reads GET /v1/usage (wallet balance + today's counters, both
// token kinds answer) and, for a desktop token, GET /api/v1/cli/billing (the
// subscription's daily/weekly/monthly windows and its consumption groups —
// the "Gush managed routing" groups the portal shows). The card's buttons
// open the portal's pages and flip an account between subscription and
// wallet billing; nothing else here writes.

import os from "node:os"
import { readFileSync } from "node:fs"

const PROVIDER = "gush"
const OFFICIAL_API = "https://api.gush.cc"
const KEYS_URL = "https://gush.cc/keys"
const PORTAL_SUBSCRIPTIONS = "https://gush.cc/portal/subscriptions"

const TIMEOUT = 30_000
const MODELS_TTL = 60_000
const USAGE_TTL = 5 * 60 * 1000
const POLL_DEADLINE = 10 * 60 * 1000

const VERSION = (() => {
  try {
    const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
    return typeof version === "string" ? version : "0.0.0"
  } catch {
    return "0.0.0"
  }
})()
const UA = `opencode-gush-auth/${VERSION}`

// DeepSeek V4.1 Flash's pricing on the Gush gateway (US$ per million tokens),
// as its usage reports list_cost against. A model the catalog adds later
// keeps these numbers until pricing is read per model (the gateway's
// chat.completions usage.opencode echoes list_cost per request).
const COST = { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0 }
const LIMITS = { context: 131_072, output: 131_072 }
// The reasoning efforts the gateway's chat-completions face accepts (the
// Studio offers the same three for this protocol).
const EFFORTS = ["low", "high", "max"]

const isDesktop = (key) => /^gapp_[0-9a-f]{64}$/.test(key ?? "")
const isApiKey = (key) => /^sk-[A-Za-z0-9_-]{8,}$/.test(key ?? "")

// An optional mirror gateway (magpie plugin options opencode-gush-auth
// '{"apiBase":"https://mirror.example"}'): an https origin, no path.
const normalizeBase = (value) => {
  if (typeof value !== "string") return ""
  const text = value.trim().replace(/\/+$/, "")
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(text) ? text : ""
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(new DOMException("aborted", "AbortError"))
      },
      { once: true },
    )
  })

const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n >= 0 && n <= 1e12 ? n : null
}
const money = (v) => `$${(Math.round((num(v) ?? 0) * 1000) / 1000).toFixed(2)}`
const share = (used, limit) => {
  const u = num(used)
  const l = num(limit)
  if (u === null || !l) return null
  return Math.round((u / l) * 1000) / 10
}
const messageOf = (body) => {
  const m = body?.message ?? body?.error?.message ?? body?.error
  return typeof m === "string" && m.trim() ? m.trim().slice(0, 300) : ""
}

// Reasoning variants for a model id: an effort fixed in the id (gemini-…-high)
// offers that level alone; everything else gets the face's full set.
const variantsOf = (id) => {
  const suffix = /-([a-z]+)$/i.exec(String(id))?.[1]?.toLowerCase()
  if (suffix && EFFORTS.includes(suffix)) return { [suffix]: {} }
  return Object.fromEntries(EFFORTS.map((effort) => [effort, {}]))
}

// The gateway rejects image content on GLM-5.3 (the Studio filters it the
// same way); every other model takes text and image.
const modalitiesOf = (id) => ({ input: /^glm-5\.3$/i.test(id) ? ["text"] : ["text", "image"] })

async function gushJSON(url, key, { method = "GET", body, signal } = {}) {
  const headers = { accept: "application/json", "user-agent": UA }
  if (key) headers.authorization = `Bearer ${key}`
  if (body !== undefined) headers["content-type"] = "application/json"
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(TIMEOUT),
  })
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = { raw: text.slice(0, 500) }
  }
  if (!res.ok) {
    const error = new Error(`Gush ${new URL(url).pathname} → HTTP ${res.status}${messageOf(parsed) ? `：${messageOf(parsed)}` : ""}`)
    error.status = res.status
    error.body = parsed
    throw error
  }
  return parsed
}

// ---- device-code sign-in (the desktop app's own flow) -----------------------

async function deviceSignIn({ api, deviceName } = {}) {
  const host = (deviceName || (() => {
    try { return os.hostname().slice(0, 100) } catch { return "magpie" }
  })()).slice(0, 100)
  const start = await gushJSON(`${api}/api/v1/cli/device/start`, undefined, {
    method: "POST",
    body: { device_name: host, client_type: "desktop" },
  })
  const d = start?.data ?? {}
  const deviceCode = typeof d.device_code === "string" ? d.device_code : ""
  const userCode = typeof d.user_code === "string" ? d.user_code : ""
  if (!/^[a-f0-9]{64}$/.test(deviceCode) || !/^[A-F0-9]{12}$/.test(userCode)) {
    throw new Error("Gush 设备授权接口返回了意外格式，请稍后重试")
  }
  const intervalMs = Math.max(2_000, Math.min(15_000, (num(d.interval) ?? 5) * 1000))
  return {
    url: `${api}/cli/authorize?code=${userCode}`,
    instructions: `在打开的页面登录 Gush，确认授权码 ${userCode}；确认后本插件自动完成登录（10 分钟内有效）。`,
    method: "auto",
    async callback(_code, { signal } = {}) {
      const deadline = Date.now() + POLL_DEADLINE
      while (Date.now() < deadline) {
        if (signal?.aborted) return { type: "failed", error: "登录已取消" }
        try {
          await sleep(intervalMs, signal)
        } catch {
          return { type: "failed", error: "登录已取消" }
        }
        let poll
        try {
          poll = await gushJSON(`${api}/api/v1/cli/device/poll`, undefined, {
            method: "POST",
            body: { device_code: deviceCode },
            signal,
          })
        } catch (error) {
          if (signal?.aborted) return { type: "failed", error: "登录已取消" }
          if (error?.status === 400) return { type: "failed", error: `Gush 设备授权已失效（${messageOf(error.body) || "expired"}），请重新登录` }
          continue // a network hiccup is not the end of the flow: keep polling
        }
        const p = poll?.data ?? {}
        if (p.status === "authorized" && isDesktop(p.access_token)) {
          const token = p.access_token
          return {
            type: "success",
            key: token,
            accountId: `gapp·${token.slice(-4)}`,
            metadata: { kind: "desktop", billing: "subscription" },
          }
        }
        if (p.status && p.status !== "pending") {
          return { type: "failed", error: `Gush 授权未完成（${p.status}），请重新登录` }
        }
      }
      return { type: "failed", error: "Gush 授权已超时（10 分钟），请重新登录" }
    },
  }
}

// ---- the plugin -------------------------------------------------------------.

export async function GushPlugin({ client, magpie } = {}, options = {}) {
  const o = { ...(magpie?.options ?? {}), ...(options ?? {}) }
  const apiBase = normalizeBase(o.apiBase) || OFFICIAL_API
  const v1 = `${apiBase}/v1`
  const defaultBilling = o.billing === "balance" ? "balance" : "subscription"
  const deviceName = typeof o.deviceName === "string" && o.deviceName.trim() ? o.deviceName.trim() : undefined

  const log = (message) => {
    try {
      client?.app?.log?.({ body: { service: PROVIDER, level: "info", message } })
    } catch {}
  }

  const usageCache = new Map()
  const modelsCache = new Map()

  const auth = {
    provider: PROVIDER,
    keysUrl: KEYS_URL,
    methods: [
      {
        type: "oauth",
        label: "Gush 网页授权（设备码，拿桌面订阅 gapp_…）",
        authorize: () => deviceSignIn({ api: apiBase, deviceName }),
      },
      {
        type: "api",
        label: "gapp_ 桌面登录态（订阅 / 余额计费）",
        placeholder: "gapp_…（Gush Studio 授权后的 64 位桌面令牌）",
      },
      {
        type: "api",
        label: "sk- API Key（按 key 绑定的分组 / 按量计费）",
        placeholder: "sk-…（gush.cc → 密钥页）",
      },
    ],
    async loader(getAuth) {
      const saved = await getAuth()
      const key = saved?.key
      if (!key || !(isDesktop(key) || isApiKey(key))) return {}
      const headers = { "user-agent": UA, accept: "application/json" }
      if (isDesktop(key)) {
        // The gateway reads this to pick the desktop account's billing mode:
        // the sign-in's explicit choice wins, else the plugin option, else
        // the subscription.
        const savedBilling = saved?.metadata?.billing
        headers["x-gush-billing-mode"] =
          savedBilling === "balance" || savedBilling === "subscription" ? savedBilling : defaultBilling
      }
      return {
        baseURL: v1,
        apiKey: key,
        headers,
        async fetch(input, init) {
          const h = new Headers(init?.headers)
          h.set("authorization", `Bearer ${key}`)
          for (const [name, value] of Object.entries(headers)) if (!h.has(name)) h.set(name, value)
          return fetch(input, { ...init, headers: h })
        },
      }
    },
    async usage(getAuth) {
      const saved = await getAuth()
      const key = saved?.key
      if (!key || !(isDesktop(key) || isApiKey(key))) return null
      const savedBilling = saved?.metadata?.billing === "balance" || saved?.metadata?.billing === "subscription"
        ? saved.metadata.billing
        : defaultBilling
      const scope = `${key.slice(0, 10)}…${key.slice(-4)}`
      const hit = usageCache.get(scope)
      if (hit && Date.now() - hit.at < USAGE_TTL) return hit.value

      const windows = []
      let plan
      let failed = ""
      const expired = (why) => {
        const value = { plan, error: why, windows: [] }
        usageCache.set(scope, { at: Date.now(), value })
        return value
      }

      if (isDesktop(key)) {
        // The billing read is authoritative for a desktop token: it drives the
        // subscription windows and marks a dead sign-in.
        try {
          const b = await gushJSON(`${apiBase}/api/v1/cli/billing`, key)
          const data = b?.data ?? {}
          const subs = Array.isArray(data.subscriptions) ? data.subscriptions : []
          const selected = subs.find((s) => s?.id === data.selected_subscription_id) ?? subs[0]
          if (selected) {
            plan = typeof selected.name === "string" && selected.name.trim() ? selected.name.trim() : plan
            for (const [field, label] of [
              ["daily", "今日"],
              ["weekly", "本周"],
              ["monthly", "本月"],
            ]) {
              const q = selected[field]
              const limit = num(q?.limit)
              if (!limit) continue
              windows.push({
                name: `${selected.name ?? "订阅"} · ${label}`,
                used: share(q.used, limit) ?? undefined,
                amount: num(q.used) ?? undefined,
                limit,
                unit: "USD",
                resetsAt: typeof q.resets_at === "string" && q.resets_at ? q.resets_at : undefined,
              })
            }
            // "Gush managed routing" groups: the per-group quotas the portal
            // shows beside the plan. Routing reads them like any window.
            for (const group of (Array.isArray(selected.groups) ? selected.groups : []).slice(0, 8)) {
              const q = group?.daily
              const limit = num(q?.limit)
              if (!limit || !group?.name) continue
              windows.push({
                name: `分组 ${group.name} · 今日`,
                used: share(q.used, limit) ?? undefined,
                amount: num(q.used) ?? undefined,
                limit,
                unit: "USD",
                resetsAt: typeof q.resets_at === "string" && q.resets_at ? q.resets_at : undefined,
              })
            }
          }
        } catch (error) {
          if (error?.status === 401) return expired("Gush 桌面登录态已失效：请重新做一次网页授权")
          failed = error?.message ?? String(error)
        }
        // The wallet and today's counters ride along best-effort: a 401 here
        // (the gateway meters some desktop tokens by key only) must not undo
        // the billing windows above.
        try {
          const u = await gushJSON(`${v1}/usage`, key)
          const remaining = num(u?.remaining ?? u?.balance)
          if (remaining !== null) {
            windows.push({ name: "钱包余额", balance: remaining, balanceText: money(remaining) })
          }
          const t = u?.usage?.today
          if (t) {
            const tokens = (num(t.input_tokens) ?? 0) + (num(t.output_tokens) ?? 0)
            windows.push({
              name: "今日用量",
              display: `${Math.round(tokens).toLocaleString("en-US")} tokens · ${money(t.actual_cost ?? t.cost)} · ${Math.round(num(t.requests) ?? 0)} 次`,
              aside: true,
            })
          }
          if (!plan && typeof u?.planName === "string" && u.planName.trim()) plan = u.planName.trim()
        } catch {}
      } else {
        // An sk- key's wallet read is the whole card, and a refused key is a
        // dead sign-in.
        try {
          const u = await gushJSON(`${v1}/usage`, key)
          const remaining = num(u?.remaining ?? u?.balance)
          if (remaining !== null) {
            windows.push({ name: "钱包余额（按量）", balance: remaining, balanceText: money(remaining) })
          }
          const t = u?.usage?.today
          if (t) {
            const tokens = (num(t.input_tokens) ?? 0) + (num(t.output_tokens) ?? 0)
            windows.push({
              name: "今日用量",
              display: `${Math.round(tokens).toLocaleString("en-US")} tokens · ${money(t.actual_cost ?? t.cost)} · ${Math.round(num(t.requests) ?? 0)} 次`,
              aside: true,
            })
          }
          if (typeof u?.planName === "string" && u.planName.trim()) plan = u.planName.trim()
        } catch (error) {
          if (error?.status === 401) return expired("Gush API Key 已失效或被删除：请到密钥页重新获取")
          failed = error?.message ?? String(error)
        }
      }

      const value = {
        ...(plan ? { plan } : {}),
        windows,
        ...(failed && !windows.length ? { error: failed } : {}),
        // The card's buttons, where this magpie shows them (OpenCode and older
        // magpies read the rest of the reading and ignore the field).
        ...(magpie?.cardActions
          ? {
              actions: [
                ...(isDesktop(key)
                  ? [{
                      id: "switch-billing",
                      label: savedBilling === "balance" ? "切回订阅计费" : "切换为余额计费",
                      confirm: "切换后从下一次请求开始按新的方式计费。",
                    }]
                  : []),
                { id: "open-keys", label: "密钥页" },
                { id: "portal", label: "充值 / 订阅" },
              ],
            }
          : {}),
      }
      usageCache.set(scope, { at: Date.now(), value })
      log(`Gush: usage — ${windows.length} window(s)`)
      return value
    },
    async action(getAuth, provider, { id } = {}) {
      if (id === "open-keys") return { url: KEYS_URL }
      if (id === "portal") return { url: PORTAL_SUBSCRIPTIONS }
      if (id === "switch-billing") {
        const saved = await getAuth()
        if (!saved?.key || !isDesktop(saved.key)) {
          throw new Error("只有 gapp_ 桌面登录态的账号能切换计费方式")
        }
        const next = saved?.metadata?.billing === "balance" ? "subscription" : "balance"
        try {
          await client?.auth?.set?.({
            path: { id: PROVIDER },
            body: { ...saved, metadata: { ...(saved.metadata ?? {}), billing: next } },
          })
        } catch (error) {
          throw new Error(`没能保存切换结果：${error?.message ?? error}`)
        }
        usageCache.clear()
        return {
          message: next === "balance"
            ? "已切换为余额（按量）计费，下一次请求生效"
            : "已切换为订阅计费，下一次请求生效",
        }
      }
      throw new Error(`未知操作：${id}`)
    },
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "Gush Studio",
        npm: "@ai-sdk/openai-compatible", // chat completions; the gateway also speaks Responses and Messages
        api: `${OFFICIAL_API}/v1`, // the loader's baseURL (the mirror, when set) wins per request
        models: {
          "deepseek-v4.1-flash": {
            name: "DeepSeek V4.1 Flash",
            limit: { ...LIMITS },
            reasoning: true,
            tool_call: true,
            cost: { ...COST },
            modalities: { input: ["text", "image"] },
            variants: variantsOf("deepseek-v4.1-flash"),
          },
        },
      }
    },
    auth,
    provider: {
      id: PROVIDER,
      async models(provider, { auth: saved } = {}) {
        const key = saved?.key
        const have = provider?.models ?? {}
        if (!key) return have
        const cacheKey = `${key.slice(0, 10)}…${key.slice(-4)}`
        const hit = modelsCache.get(cacheKey)
        if (hit && Date.now() - hit.at < MODELS_TTL) return hit.value
        try {
          const body = await gushJSON(`${v1}/models`, key)
          const list = Array.isArray(body?.data) ? body.data : []
          if (!list.length) return have
          const base = have[Object.keys(have)[0]] ?? {
            name: "Gush model",
            limit: { ...LIMITS },
            reasoning: true,
            tool_call: true,
            cost: { ...COST },
          }
          const value = Object.fromEntries(
            list.map((m) => [
              m.id,
              {
                ...base,
                id: m.id,
                name: (m.display_name ?? m.name ?? m.id).trim() || m.id,
                variants: variantsOf(m.id),
                modalities: modalitiesOf(m.id),
              },
            ]),
          )
          modelsCache.set(cacheKey, { at: Date.now(), value })
          return value
        } catch {
          // a list Gush couldn't give is a failure, not the static one:
          // magpie keeps the list it had
          return have
        }
      },
    },
    // The gateway routes session-id / thread-id on the account that wrote the
    // prompt cache; sending the conversation id turns multi-turn chats into
    // cache hits instead of full-price replays.
    "chat.headers": async (input, output) => {
      if (input.model?.providerID === PROVIDER && input.sessionID) {
        output.headers["session-id"] = input.sessionID
      }
    },
  }
}

// for tests — never a plugin (not a function, no server)
export const _internal = {
  PROVIDER,
  OFFICIAL_API,
  KEYS_URL,
  COST,
  LIMITS,
  EFFORTS,
  isDesktop,
  isApiKey,
  normalizeBase,
  money,
  share,
  variantsOf,
  modalitiesOf,
  deviceSignIn,
}
