// The billing / usage / reset-card / switch flows, against recorded Gush
// answers (fetch stubbed): magpie's hooks run for real, the network doesn't.
import test from "node:test"
import assert from "node:assert/strict"

import { GushPlugin } from "./index.mjs"

const DESKTOP = `gapp_${"a".repeat(64)}`
const API_KEY = "sk-1ee03370ca5923809286bdd63425d358d7a657dcab5a9bfbc44dcfe3c4d84c55"
const TOKEN_64 = "c".repeat(64)

// stubFetch answers the routes it knows and records every call; tests read
// `calls` to assert what the plugin sent.
function stubFetch(routes) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    const method = (init.method ?? "GET").toUpperCase()
    let body = null
    try {
      body = init.body ? JSON.parse(init.body) : null
    } catch {
      body = init.body ?? null
    }
    calls.push({ url, method, body })
    const route = routes.find((r) => url.includes(r.match) && (r.method ? r.method === method : true))
    if (!route) return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify(route.reply), {
      status: route.status ?? 200,
      headers: { "content-type": "application/json" },
    })
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const makePlugin = (magpie = { cardActions: true }) =>
  GushPlugin({ client: { auth: { set: async () => ({ data: true }) }, app: { log: async () => {} } }, magpie })

const BILLING = {
  code: 0,
  data: {
    mode: "subscription",
    selected_subscription_id: 7,
    can_use_balance: true,
    balance: 5,
    subscriptions: [{
      id: 7,
      name: "Gush Pro",
      daily: { used: 2.7, limit: 27, resets_at: "2026-12-21T00:00:00Z" },
      weekly: { used: 5, limit: 100, resets_at: "2026-12-22T00:00:00Z" },
      monthly: { used: 0, limit: 0 },
      groups: [
        { id: 1, group_id: 111, name: "111", daily: { used: 1, limit: 4 } },
        { id: 2, group_id: 222, name: "备用", daily: { used: 0, limit: 0 } },
      ],
    }],
  },
}

const USAGE = {
  balance: 0.97,
  remaining: 0.97,
  planName: "钱包余额",
  usage: { today: { input_tokens: 10, output_tokens: 5, requests: 2, cost: 0.001, actual_cost: 0.002 } },
}

test("a desktop account maps the plan windows, groups, wallet and actions", async () => {
  const stub = stubFetch([
    { match: "/api/v1/cli/billing", method: "GET", reply: BILLING },
    { match: "/api/v1/cli/reset-cards", method: "GET", reply: { code: 0, data: { enabled: true, cards: [{ id: 1, expires_at: "2027-01-01T00:00:00Z" }], subscriptions: [{ id: 7, name: "Gush Pro" }] } } },
    { match: "/v1/usage", method: "GET", reply: USAGE },
  ])
  try {
    const hooks = await makePlugin()
    const reading = await hooks.auth.usage(async () => ({ key: DESKTOP, metadata: {} }))
    const names = reading.windows.map((w) => w.name)
    assert.ok(names.includes("Gush Pro · 今日"))
    assert.ok(names.includes("Gush Pro · 本周"))
    assert.ok(!names.some((n) => n.startsWith("Gush Pro · 本月"))) // limit 0: no window
    const group = reading.windows.find((w) => w.name === "分组 111 · 今日")
    assert.equal(group.used, 25)
    assert.equal(group.limit, 4)
    assert.ok(!reading.windows.some((w) => w.name === "分组 备用 · 今日")) // limit 0
    assert.ok(names.includes("钱包余额"))
    assert.equal(reading.windows.find((w) => w.name === "钱包余额").balance, 0.97)
    assert.equal(reading.plan, "Gush Pro")
    const labels = reading.actions.map((a) => a.label)
    assert.ok(labels.some((l) => l.startsWith("使用重置卡（剩 1 张）")))
    assert.ok(labels.includes("切换为余额计费"))
    assert.ok(labels.includes("密钥页"))
    assert.ok(labels.includes("充值 / 订阅"))
    assert.equal(reading.actions.length, 4) // magpie keeps the first four
    // today's usage is display-only: routing never reads it
    assert.equal(reading.windows.find((w) => w.name === "今日用量").aside, true)
  } finally {
    stub.restore()
  }
})

test("an sk- key reads the wallet only and never touches the CLI endpoints", async () => {
  const stub = stubFetch([{ match: "/v1/usage", method: "GET", reply: USAGE }])
  try {
    const hooks = await makePlugin()
    const reading = await hooks.auth.usage(async () => ({ key: API_KEY }))
    assert.equal(reading.plan, "钱包余额")
    assert.ok(reading.windows.some((w) => w.name === "钱包余额（按量）"))
    assert.equal(stub.calls.filter((c) => c.url.includes("/api/v1/cli/")).length, 0)
  } finally {
    stub.restore()
  }
})

test("a refused desktop token is marked, not faked as zero", async () => {
  const stub = stubFetch([
    { match: "/api/v1/cli/billing", method: "GET", status: 401, reply: { code: 401, message: "Please log in to Gush again" } },
  ])
  try {
    const hooks = await makePlugin()
    const reading = await hooks.auth.usage(async () => ({ key: DESKTOP, metadata: {} }))
    assert.equal(reading.windows.length, 0)
    assert.match(reading.error, /登录态已失效/)
  } finally {
    stub.restore()
  }
})

test("switch-billing PUTs the portal's own switch and saves the mode", async () => {
  const sets = []
  const stub = stubFetch([
    { match: "/api/v1/cli/billing", method: "GET", reply: BILLING },
    { match: "/api/v1/cli/billing", method: "PUT", reply: { code: 0, data: { mode: "balance", selected_subscription_id: 7 } } },
  ])
  const client = { auth: { set: async (arg) => { sets.push(arg) }, }, app: { log: async () => {} } }
  try {
    const hooks = await GushPlugin({ client, magpie: { cardActions: true } })
    const result = await hooks.auth.action(async () => ({ key: DESKTOP, metadata: {} }), "gush", { id: "switch-billing" })
    assert.match(result.message, /余额（按量）/)
    const put = stub.calls.find((c) => c.method === "PUT")
    assert.deepEqual(put.body, { mode: "balance" })
    assert.equal(sets.length, 1)
    assert.equal(sets[0].path.id, "gush")
    assert.equal(sets[0].body.metadata.billing, "balance")
  } finally {
    stub.restore()
  }
})

test("switching back PUTs the subscription the account had selected", async () => {
  const stub = stubFetch([
    { match: "/api/v1/cli/billing", method: "GET", reply: { code: 0, data: { mode: "balance", selected_subscription_id: 7, subscriptions: [{ id: 7, name: "Gush Pro" }] } } },
    { match: "/api/v1/cli/billing", method: "PUT", reply: { code: 0, data: { mode: "subscription", selected_subscription_id: 7 } } },
  ])
  try {
    const hooks = await makePlugin()
    const result = await hooks.auth.action(async () => ({ key: DESKTOP, metadata: { billing: "balance" } }), "gush", { id: "switch-billing" })
    assert.match(result.message, /订阅计费/)
    const put = stub.calls.find((c) => c.method === "PUT")
    assert.deepEqual(put.body, { mode: "subscription", subscription_id: 7 })
  } finally {
    stub.restore()
  }
})

test("use-reset-card runs prepare then confirm and reports success", async () => {
  const stub = stubFetch([
    { match: "/api/v1/cli/billing", method: "GET", reply: BILLING },
    { match: "/api/v1/cli/reset-cards/prepare", method: "POST", reply: { code: 0, data: { confirmation_token: TOKEN_64 } } },
    { match: "/api/v1/cli/reset-cards/confirm", method: "POST", reply: { code: 0, data: {} } },
  ])
  try {
    const hooks = await makePlugin()
    const result = await hooks.auth.action(async () => ({ key: DESKTOP, metadata: {} }), "gush", { id: "use-reset-card" })
    assert.match(result.message, /重置成功/)
    const prepare = stub.calls.find((c) => c.url.includes("/reset-cards/prepare"))
    assert.deepEqual(prepare.body, { subscription_id: 7 })
    const confirm = stub.calls.find((c) => c.url.includes("/reset-cards/confirm"))
    assert.deepEqual(confirm.body, { confirmation_token: TOKEN_64 })
  } finally {
    stub.restore()
  }
})

test("a spent-out reset card answers the portal's words, not a crash", async () => {
  const stub = stubFetch([
    { match: "/api/v1/cli/billing", method: "GET", reply: BILLING },
    { match: "/api/v1/cli/reset-cards/prepare", method: "POST", status: 403, reply: { code: 403, message: "no valid card" } },
  ])
  try {
    const hooks = await makePlugin()
    await assert.rejects(
      hooks.auth.action(async () => ({ key: DESKTOP, metadata: {} }), "gush", { id: "use-reset-card" }),
      /没有有效重置卡/,
    )
  } finally {
    stub.restore()
  }
})

test("a refused sk- key is marked with the portal's words", async () => {
  const stub = stubFetch([
    { match: "/v1/usage", method: "GET", status: 401, reply: { code: 401, message: "Please log in to Gush again" } },
  ])
  try {
    const hooks = await makePlugin()
    const reading = await hooks.auth.usage(async () => ({ key: API_KEY }))
    assert.match(reading.error, /API Key 已失效/)
  } finally {
    stub.restore()
  }
})
