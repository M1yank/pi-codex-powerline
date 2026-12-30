const FIVE_HOURS = 5 * 60 * 60
const ONE_WEEK = 7 * 24 * 60 * 60
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
}

function positiveTimestamp(value) {
  if (!Number.isFinite(value) || value <= 0) return undefined
  return Number.isFinite(new Date(value * 1000).getTime()) ? value : undefined
}

function normalizeWindow(value, fetchedAt) {
  const raw = record(value)
  if (!raw || !Number.isFinite(raw.used_percent) ||
      !Number.isFinite(raw.limit_window_seconds) || raw.limit_window_seconds <= 0) return undefined
  const relativeReset = Number.isFinite(raw.reset_after_seconds) && raw.reset_after_seconds >= 0
    ? fetchedAt / 1000 + raw.reset_after_seconds
    : undefined
  return {
    usedPercent: Math.min(100, Math.max(0, raw.used_percent)),
    windowSeconds: raw.limit_window_seconds,
    resetAt: positiveTimestamp(raw.reset_at) ?? positiveTimestamp(relativeReset),
  }
}

export function parseUsageSnapshot(value, fetchedAt = Date.now()) {
  const raw = record(value)
  const rate = record(raw?.rate_limit)
  if (!rate) return undefined
  const windows = [rate.primary_window, rate.secondary_window]
    .map((window) => normalizeWindow(window, fetchedAt)).filter(Boolean)
  const findWindow = (seconds) => windows.find((window) => Math.abs(window.windowSeconds - seconds) <= 120)
  const fiveHour = findWindow(FIVE_HOURS)
  const weekly = findWindow(ONE_WEEK)
  if (!fiveHour && !weekly) return undefined
  return {
    planType: typeof raw.plan_type === "string" ? raw.plan_type : undefined,
    email: typeof raw.email === "string" ? raw.email : undefined,
    fiveHour,
    weekly,
    fetchedAt,
    allowed: rate.allowed,
    limitReached: rate.limit_reached,
    limitType: raw.rate_limit_reached_type,
    models: record(raw.model_usage),
    credits: record(raw.credits),
    resetCredits: record(raw.rate_limit_reset_credits),
    spendControl: record(raw.spend_control),
  }
}

export function countdown(resetAt, now = Date.now(), detailed = false) {
  if (resetAt === undefined) return undefined
  const ms = resetAt * 1000 - now
  if (ms <= 0) return "due"
  if (ms < MINUTE) return "<1m"
  const days = Math.floor(ms / DAY)
  const hours = Math.floor(ms % DAY / HOUR)
  const minutes = Math.floor(ms % HOUR / MINUTE)
  if (detailed) return [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`].filter(Boolean).join(" ")
  if (days) return `${days}d`
  return `${hours ? `${hours}h` : ""}${minutes ? `${minutes}m` : ""}`
}

const localDateTime = new Intl.DateTimeFormat(undefined, {
  weekday: "short", year: "numeric", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
})

export function localTime(milliseconds) {
  return localDateTime.format(milliseconds)
}

export function windowTiming(window, now = Date.now()) {
  if (!window || window.resetAt === undefined) return undefined
  const endsAt = window.resetAt * 1000
  const startsAt = endsAt - window.windowSeconds * 1000
  const elapsedPercent = Math.max(0, Math.min(100, (now - startsAt) / (endsAt - startsAt) * 100))
  const active = now >= startsAt && now < endsAt
  return { startsAt, endsAt, elapsedPercent, active, pace: active ? window.usedPercent - elapsedPercent : undefined }
}

export function snapshotIsStale(snapshot, now = Date.now()) {
  return Boolean(snapshot && (snapshot.staleSince !== undefined ||
    [snapshot.fiveHour, snapshot.weekly].some((window) => window?.resetAt !== undefined && window.resetAt * 1000 <= now)))
}

function plainLabel(value) {
  return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 72) : undefined
}

function messageRange(values) {
  if (!Array.isArray(values) || values.length !== 2 || !values.every((x) => Number.isFinite(x) && x >= 0)) return undefined
  if (values[0] === 0 && values[1] === 0) return undefined
  return values[0] === values[1] ? `${values[0]}` : `${values[0]}–${values[1]}`
}

export function entitlementDetails(snapshot) {
  const lines = []
  const type = plainLabel(snapshot.limitType)
  if (snapshot.limitReached === true || snapshot.allowed === false) {
    lines.push(`Quota status: limited${type ? ` (${type})` : ""}`)
  } else if (snapshot.allowed === true) {
    lines.push("Quota status: allowed")
  }
  const credits = snapshot.credits
  if (credits) {
    const balance = typeof credits.balance === "number" || typeof credits.balance === "string"
      ? plainLabel(String(credits.balance)) : undefined
    if (credits.unlimited === true) lines.push("Credits: unlimited")
    else if (balance !== undefined && balance !== "") lines.push(`Credit balance: ${balance}`)
    else if (credits.has_credits === false) lines.push("Credits: none available")
    if (credits.overage_limit_reached === true) lines.push("Credit overage limit reached")
    const local = messageRange(credits.approx_local_messages)
    const cloud = messageRange(credits.approx_cloud_messages)
    if (local) lines.push(`Approx. messages from credits (local): ${local}`)
    if (cloud) lines.push(`Approx. messages from credits (cloud): ${cloud}`)
  }
  const resetCredits = snapshot.resetCredits
  if (Number.isSafeInteger(resetCredits?.available_count) && resetCredits.available_count >= 0) {
    const applicable = resetCredits.applicable_available_count
    lines.push(`Quota reset credits: ${resetCredits.available_count} available${Number.isSafeInteger(applicable) && applicable >= 0 ? `, ${applicable} applicable` : ""}`)
  }
  if (snapshot.spendControl?.reached === true) lines.push("Spend control: limit reached")
  for (const [id, model] of Object.entries(snapshot.models ?? {}).slice(0, 5)) {
    if (typeof model?.available !== "boolean") continue
    const time = model.available_at
    const timestamp = typeof time === "number" ? positiveTimestamp(time) : undefined
    lines.push(`${plainLabel(id)}: ${model.available ? "available" : "unavailable"}${!model.available && timestamp ? ` until ${localTime(timestamp * 1000)}` : ""}${!model.available && model.credits_would_enable === true ? " (credits could enable)" : ""}`)
  }
  return lines
}
