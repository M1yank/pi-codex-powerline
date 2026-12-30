import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { registerHooks } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "@earendil-works/pi-tui") return nextResolve(specifier, context)
    return { shortCircuit: true, url: "data:text/javascript,export const Key={},matchesKey=()=>false,truncateToWidth=x=>x" }
  },
})
const { default: extension } = await import("../index.js")
hook.deregister()

test("publishes both windows, retains stale data only for the same account, and reports detail timestamps", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "codex-meter-test-"))
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = directory
  t.after(async () => {
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir
    await rm(directory, { recursive: true, force: true })
  })
  await writeFile(join(directory, "chatgpt-limit.json"), JSON.stringify({ quotaWindow: "both", displayMode: "remainingCompact" }))

  const events = new Map()
  const commands = new Map()
  let status
  let details
  let account = "same-account"
  let ok = true
  const epoch = Math.floor(Date.now() / 1000)
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(ok ? JSON.stringify({
    rate_limit: {
      allowed: true,
      primary_window: { used_percent: 35, limit_window_seconds: 18000, reset_at: epoch + 2640 },
      secondary_window: { used_percent: 65, limit_window_seconds: 604800, reset_at: epoch + 518400 },
    },
  }) : "unavailable", { status: ok ? 200 : 503 }))
  extension({ on: (key, handler) => events.set(key, handler), registerCommand: (key, command) => commands.set(key, command) })
  t.after(() => events.get("session_shutdown")())

  const ctx = {
    model: { provider: "openai-codex" },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: `fake.${Buffer.from(JSON.stringify({
        sub: "test-user", "https://api.openai.com/auth": { chatgpt_account_id: account },
      })).toString("base64url")}.fake` }),
    },
    ui: {
      theme: { fg: (_color, text) => text, bold: (text) => text },
      setStatus: (_key, value) => { status = value },
      select: async (_title, items) => {
        if (items[0] === "Show current usage details") return items[0]
        details = items
      },
      notify() {},
    },
  }
  const showDetails = () => commands.get("chatgpt-limit").handler("", ctx)
  await events.get("session_start")({}, ctx)
  await showDetails()
  assert.match(status, /^5h 65% ↻\d+m │ Week 35% ↻\w+ fast \+\d+pp$/)
  assert.ok(details.some((line) => line.startsWith("5-hour estimated start:")))
  assert.ok(details.some((line) => line.startsWith("Weekly reset:")))
  assert.ok(details.some((line) => line.startsWith("Weekly pace:")))

  ok = false
  await showDetails()
  assert.match(status, /│ stale$/)
  assert.doesNotMatch(status, /fast/)
  assert.ok(details.some((line) => line.startsWith("Stale:")))

  account = "different-account"
  await showDetails()
  assert.equal(status, undefined)
  assert.equal(fetch.mock.callCount(), 4)
})
