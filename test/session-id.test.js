import assert from "node:assert/strict"
import test from "node:test"
import extension from "../session-id.js"

test("publishes the full current session ID when Pi starts or switches sessions", () => {
  const hooks = new Map()
  const statuses = new Map()
  extension({ on: (event, handler) => hooks.set(event, handler) })
  for (const [reason, id] of [
    ["startup", "d263acf4-1bf9-4e78-9abd-73bd4f9088aa"],
    ["resume", "99c1464c-1ed9-48d1-b5b3-77304c32ed1f"],
  ]) {
    hooks.get("session_start")({ reason }, {
      sessionManager: { getSessionId: () => id },
      ui: { setStatus: (key, value) => statuses.set(key, value) },
    })
    assert.equal(statuses.get("session-id"), id)
  }
})
