import test from "node:test"
import assert from "node:assert/strict"

import { _internal } from "./index.mjs"

const { isDesktop, isApiKey, money, share, normalizeBase, variantsOf, modalitiesOf, PROVIDER, OFFICIAL_API } = _internal

test("provider constants", () => {
  assert.equal(PROVIDER, "gush")
  assert.equal(OFFICIAL_API, "https://api.gush.cc")
})

test("normalizeBase accepts an https origin only", () => {
  assert.equal(normalizeBase("https://mirror.example.com"), "https://mirror.example.com")
  assert.equal(normalizeBase("https://mirror.example.com/"), "https://mirror.example.com")
  assert.equal(normalizeBase("https://mirror.example.com:8443/"), "https://mirror.example.com:8443")
  assert.equal(normalizeBase("http://mirror.example.com"), "") // no http
  assert.equal(normalizeBase("https://mirror.example.com/v1"), "") // no path
  assert.equal(normalizeBase("  https://api.gush.cc  "), "https://api.gush.cc")
  assert.equal(normalizeBase(undefined), "")
})

test("variantsOf fixes an effort named in the model id", () => {
  assert.deepEqual(Object.keys(variantsOf("deepseek-v4.1-flash")), ["low", "high", "max"])
  assert.deepEqual(Object.keys(variantsOf("gemini-3.1-flash-high")), ["high"])
  assert.deepEqual(Object.keys(variantsOf("glm-5.3")), ["low", "high", "max"]) // not an effort
  assert.deepEqual(Object.keys(variantsOf("model-maxx")), ["low", "high", "max"]) // not an effort
})

test("modalitiesOf limits GLM-5.3 to text", () => {
  assert.deepEqual(modalitiesOf("glm-5.3").input, ["text"])
  assert.deepEqual(modalitiesOf("GLM-5.3").input, ["text"])
  assert.deepEqual(modalitiesOf("deepseek-v4.1-flash").input, ["text", "image"])
  assert.deepEqual(modalitiesOf("gemini-3.8-flash").input, ["text", "image"])
})

test("isDesktop accepts the device flow's gapp_ token shape", () => {
  assert.ok(isDesktop(`gapp_${"a".repeat(64)}`))
  assert.ok(!isDesktop(`gapp_${"g".repeat(64)}`)) // not hex
  assert.ok(!isDesktop(`gapp_${"a".repeat(63)}`)) // short
  assert.ok(!isDesktop("sk-abc123"))
  assert.ok(!isDesktop(undefined))
})

test("isApiKey accepts the portal's sk- keys", () => {
  assert.ok(isApiKey("sk-1ee03370ca5923809286bdd63425d358d7a657dcab5a9bfbc44dcfe3c4d84c55"))
  assert.ok(!isApiKey("gapp_abc"))
  assert.ok(!isApiKey("sk-"))
})

test("money formats the wallet window's balanceText", () => {
  assert.equal(money(0.97225082), "$0.97")
  assert.equal(money(0), "$0.00")
  assert.equal(money(null), "$0.00")
})

test("share reads a subscription window's used percent", () => {
  assert.equal(share(2.7, 27), 10)
  assert.equal(share(0, 27), 0)
  assert.equal(share("1.35", "27"), 5)
  assert.equal(share(1, 0), null) // no limit: no share
  assert.equal(share(undefined, 27), null)
})
