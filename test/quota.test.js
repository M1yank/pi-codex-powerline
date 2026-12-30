import assert from "node:assert/strict"
import test from "node:test"
import { countdown, entitlementDetails, parseUsageSnapshot, snapshotIsStale, windowTiming } from "../quota.js"

const now = Date.parse("2026-12-30T18:00:00Z")
const seconds = now / 1000
const hour = 3600
const week = 7 * 24 * hour

function fixture() {
  return {
    rate_limit: {
      allowed: true,
      primary_window: { used_percent: 60, limit_window_seconds: week, reset_at: seconds + week / 2 },
      secondary_window: { used_percent: 35, limit_window_seconds: 5 * hour, reset_after_seconds: hour + 43 * 60 },
    },
    credits: { balance: "20", approx_local_messages: [2, 4] },
    rate_limit_reset_credits: { available_count: 1, applicable_available_count: 0 },
    model_usage: { example: { available: false, credits_would_enable: true } },
  }
}

test("maps windows by duration and prefers an absolute reset", () => {
  const payload = fixture()
  payload.rate_limit.primary_window.reset_after_seconds = 5
  const snapshot = parseUsageSnapshot(payload, now)
  assert.equal(snapshot.fiveHour.resetAt, seconds + hour + 43 * 60)
  assert.equal(snapshot.weekly.resetAt, seconds + week / 2)
  assert.equal(parseUsageSnapshot({ rate_limit: { primary_window: { used_percent: Infinity, limit_window_seconds: week } } }, now), undefined)
  assert.equal(parseUsageSnapshot({}), undefined)
})

test("computes the nominal start, elapsed fraction and weekly pace only during the window", () => {
  const { weekly } = parseUsageSnapshot(fixture(), now)
  assert.deepEqual(windowTiming(weekly, now), {
    startsAt: now - week * 500, endsAt: now + week * 500, elapsedPercent: 50, active: true, pace: 10,
  })
  assert.equal(windowTiming(weekly, now + week * 500).pace, undefined)
  assert.equal(windowTiming(weekly, now - week * 500 - 1).pace, undefined)
})

test("renders short countdowns and detects stale data without network calls", () => {
  const snapshot = parseUsageSnapshot(fixture(), now)
  assert.equal(countdown(snapshot.fiveHour.resetAt, now), "1h43m")
  assert.equal(countdown(snapshot.weekly.resetAt, now), "3d")
  assert.equal(countdown(snapshot.weekly.resetAt, now, true), "3d 12h")
  assert.equal(countdown(seconds + 20, now), "<1m")
  assert.equal(countdown(seconds, now), "due")
  assert.equal(countdown(undefined, now), undefined)
  assert.equal(snapshotIsStale(snapshot, now), false)
  assert.equal(snapshotIsStale(snapshot, snapshot.fiveHour.resetAt * 1000), true)
  assert.equal(snapshotIsStale({ ...snapshot, staleSince: now }, now), true)
})

test("reports credit and model metadata without implying message or reset availability", () => {
  const snapshot = parseUsageSnapshot(fixture(), now)
  assert.deepEqual(entitlementDetails(snapshot), [
    "Quota status: allowed", "Credit balance: 20", "Approx. messages from credits (local): 2–4",
    "Quota reset credits: 1 available, 0 applicable", "example: unavailable (credits could enable)",
  ])
})
