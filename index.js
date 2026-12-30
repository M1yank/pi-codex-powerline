/**
 * Local Powerline integration of pi-chatgpt-limit: publish usage as a Pi
 * extension status rather than replacing the footer.
 *
 * Uses ChatGPT's usage endpoint:
 *   GET https://chatgpt.com/backend-api/wham/usage
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui"
import { countdown, entitlementDetails, localTime, parseUsageSnapshot, snapshotIsStale, windowTiming } from "./quota.js"

const CHATGPT_BASE_URL = (
  process.env.CHATGPT_BASE_URL || "https://chatgpt.com/backend-api"
).replace(/\/+$/, "")
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth"
const OPENAI_PROFILE_CLAIM = "https://api.openai.com/profile"
const CONFIG_ENTRY_TYPE = "chatgpt-limit-config"
const CONFIG_FILE_NAME = "chatgpt-limit.json"
const STATUS_KEY = "chatgpt-limit"

const DEFAULT_FOOTER_CONFIG = {
  quotaWindow: "weekly",
  displayMode: "used",
}

const QUOTA_WINDOW_OPTIONS = [
  { label: "Weekly usage (default)", value: "weekly" },
  { label: "5-hour usage", value: "fiveHour" },
  { label: "Both 5-hour and weekly", value: "both" },
  { label: "Hide usage from footer", value: "hidden" },
]

const DISPLAY_MODE_OPTIONS = [
  { label: "Used percent, e.g. W 42%", value: "used" },
  { label: "Used percent with reset, e.g. Week 42% used ↻2d", value: "compact" },
  { label: "Weekly pace with state, e.g. Week pace -13pp (under)", value: "pace" },
  { label: "Weekly pace, e.g. Week pace -13pp", value: "paceCompact" },
  { label: "Weekly pace with reset, e.g. Week pace -13pp ↻2d", value: "paceResetCompact" },
  { label: "Remaining percent, e.g. Week 58%", value: "remaining" },
  { label: "Remaining percent with reset, e.g. Week 58% ↻2d", value: "remainingCompact" },
]

let usageSnapshot
let snapshotProvider
let snapshotScope
let footerConfig = { ...DEFAULT_FOOTER_CONFIG }
let requestRender = () => {}

/** @param {string | undefined} provider */
function isOpenAICodexProvider(provider) {
  return (
    provider === "openai-codex" || /^openai-codex-\d+$/.test(provider || "")
  )
}

/** @param {string} token */
function decodeJwtPayload(token) {
  const parts = token.split(".")
  if (parts.length < 2) return {}

  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
  } catch {
    return {}
  }
}

/** @param {string} token */
function getTokenMetadata(token) {
  const payload = decodeJwtPayload(token)
  const auth =
    payload && typeof payload === "object"
      ? payload[OPENAI_AUTH_CLAIM]
      : undefined
  const profile =
    payload && typeof payload === "object"
      ? payload[OPENAI_PROFILE_CLAIM]
      : undefined

  return {
    accountId:
      auth && typeof auth.chatgpt_account_id === "string"
        ? auth.chatgpt_account_id
        : undefined,
    userId: [auth?.chatgpt_user_id, auth?.user_id, payload?.sub]
      .find((value) => typeof value === "string" && value.length > 0),
    planType:
      auth && typeof auth.chatgpt_plan_type === "string"
        ? auth.chatgpt_plan_type
        : undefined,
    email:
      profile && typeof profile.email === "string" ? profile.email : undefined,
  }
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | undefined}
 */
function asRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined
  }

  return Object.fromEntries(Object.entries(value))
}

/** @param {{ usedPercent: number } | undefined} window */
function formatUsedPercent(window) {
  if (!window) return "?%"
  return `${Math.round(Math.max(0, Math.min(100, window.usedPercent)))}%`
}

/** @param {{ usedPercent: number } | undefined} window */
function formatRemainingPercent(window) {
  if (!window) return "?%"
  return `${Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)))}%`
}

function formatPace(pace) {
  if (!Number.isFinite(pace)) return undefined
  const rounded = Math.round(pace)
  return `${rounded > 0 ? "+" : ""}${rounded}pp`
}

function normalizeFooterConfig(value) {
  const record = asRecord(value)
  const rawQuotaWindow = record?.quotaWindow
  const quotaWindow =
    typeof rawQuotaWindow === "string" &&
    QUOTA_WINDOW_OPTIONS.some((option) => option.value === rawQuotaWindow)
      ? rawQuotaWindow
      : DEFAULT_FOOTER_CONFIG.quotaWindow

  const rawDisplayMode = record?.displayMode
  const displayMode =
    typeof rawDisplayMode === "string" &&
    DISPLAY_MODE_OPTIONS.some((option) => option.value === rawDisplayMode)
      ? rawDisplayMode
      : DEFAULT_FOOTER_CONFIG.displayMode

  return { quotaWindow, displayMode }
}

function getConfigPath() {
  const agentDir =
    process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")
  return join(agentDir, CONFIG_FILE_NAME)
}

async function readGlobalFooterConfig() {
  try {
    return normalizeFooterConfig(
      JSON.parse(await readFile(getConfigPath(), "utf8")),
    )
  } catch {
    return undefined
  }
}

async function writeGlobalFooterConfig(config) {
  const configPath = getConfigPath()
  const tempPath = `${configPath}.${process.pid}.tmp`
  await mkdir(dirname(configPath), { recursive: true })
  await writeFile(tempPath, `${JSON.stringify(config, null, 2)}\n`)
  await rename(tempPath, configPath)
}

async function restoreFooterConfig(ctx) {
  footerConfig =
    (await readGlobalFooterConfig()) || restoreLegacySessionFooterConfig(ctx)
}

function restoreLegacySessionFooterConfig(ctx) {
  let config = { ...DEFAULT_FOOTER_CONFIG }
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "custom" && entry.customType === CONFIG_ENTRY_TYPE) {
      config = normalizeFooterConfig(entry.data)
    }
  }
  return config
}

function describeFooterConfig() {
  const quotaWindow = QUOTA_WINDOW_OPTIONS.find(
    (option) => option.value === footerConfig.quotaWindow,
  )
  const displayMode = DISPLAY_MODE_OPTIONS.find(
    (option) => option.value === footerConfig.displayMode,
  )
  return `${quotaWindow?.label || "Weekly usage"}; ${displayMode?.label || "Used percent"}`
}

async function saveFooterConfig(nextConfig) {
  footerConfig = normalizeFooterConfig(nextConfig)
  requestRender()
  await writeGlobalFooterConfig(footerConfig)
}

function getUsageColor(window) {
  if (window.usedPercent >= 90) return "error"
  if (window.usedPercent >= 75) return "warning"
  if (window.usedPercent > 50) return "accent"
  return "success"
}

function formatFooterUsagePart(label, window, theme, now, stale) {
  if (!window) return undefined
  const mode = footerConfig.displayMode
  const reset = countdown(window.resetAt, now)
  const pace = label === "Week" && !stale ? windowTiming(window, now)?.pace : undefined
  const paceText = formatPace(pace)
  const resetText = reset ? ` ${theme.fg(reset === "due" ? "warning" : "dim", `↻${reset}`)}` : ""

  if (label === "Week" && mode.startsWith("pace")) {
    const state = pace > 0.5 ? "over" : pace < -0.5 ? "under" : "on pace"
    const color = stale || paceText === undefined ? "dim" : pace > 0.5 ? "warning" : "success"
    return `Week pace ${theme.fg(color, paceText ?? "—")}${mode === "pace" && paceText ? ` (${state})` : ""}${mode === "paceResetCompact" ? resetText : ""}`
  }

  const remaining = mode.startsWith("remaining")
  const percent = remaining ? formatRemainingPercent(window) : formatUsedPercent(window)
  const meter = theme.fg(stale ? "dim" : getUsageColor(window), theme.bold(percent))
  const showReset = mode === "remainingCompact" || mode === "compact" || mode === "paceResetCompact"
  const hint = pace >= 5 ? ` ${theme.fg("warning", `fast ${paceText}`)}` : ""
  return `${label} ${meter}${remaining ? "" : theme.fg("dim", " used")}${showReset ? resetText : ""}${hint}`
}

function formatFooterUsage(theme) {
  if (footerConfig.quotaWindow === "hidden" || !usageSnapshot) return undefined
  const now = Date.now()
  const stale = snapshotIsStale(usageSnapshot, now)
  const windows = [
    ["5h", "fiveHour", usageSnapshot.fiveHour],
    ["Week", "weekly", usageSnapshot.weekly],
  ]
  const parts = windows
    .filter(([, key]) => footerConfig.quotaWindow === "both" || footerConfig.quotaWindow === key)
    .map(([label, , window]) => formatFooterUsagePart(label, window, theme, now, stale))
    .filter(Boolean)
  if (parts.length === 0) return undefined
  if (stale) parts.push(theme.fg("warning", "stale"))
  return parts.join(theme.fg("dim", " │ "))
}

/** @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx */
function installStatus(ctx) {
  let previous = Symbol()
  requestRender = () => {
    const usage = snapshotProvider === ctx.model?.provider ? formatFooterUsage(ctx.ui.theme) : undefined
    if (usage !== previous) {
      ctx.ui.setStatus(STATUS_KEY, usage)
      previous = usage
    }
  }
}

function clearSnapshot() {
  usageSnapshot = snapshotProvider = snapshotScope = undefined
  requestRender()
}

function retainStaleSnapshot(scope) {
  if (!scope || scope !== snapshotScope || !usageSnapshot) {
    clearSnapshot()
    return undefined
  }
  usageSnapshot.staleSince ??= Date.now()
  requestRender()
  return usageSnapshot
}

/** @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx */
async function updateUsage(ctx, signal) {
  const model = ctx.model
  if (signal.aborted) return undefined
  if (!isOpenAICodexProvider(model?.provider)) {
    clearSnapshot()
    return undefined
  }

  const stillCurrent = () => !signal.aborted && ctx.model?.provider === model.provider
  let scope
  try {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model)
    if (!stillCurrent()) return undefined
    if (!auth?.ok || !auth.apiKey) return retainStaleSnapshot(undefined)

    const tokenMetadata = getTokenMetadata(auth.apiKey)
    const { accountId, userId } = tokenMetadata
    scope = accountId && userId ? JSON.stringify([model.provider, accountId, userId]) : undefined
    if (!scope || scope !== snapshotScope) clearSnapshot()
    const headers = {
      Authorization: `Bearer ${auth.apiKey}`,
      Accept: "application/json",
      "User-Agent": "pi-chatgpt-weekly-limit",
      ...(accountId ? { "chatgpt-account-id": accountId } : {}),
    }
    const response = await fetch(`${CHATGPT_BASE_URL}/wham/usage`, {
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    })
    const snapshot = response.ok ? parseUsageSnapshot(await response.json()) : undefined
    if (!stillCurrent()) return undefined
    if (!snapshot) return retainStaleSnapshot(scope)

    snapshot.email ||= tokenMetadata.email
    snapshot.planType ||= tokenMetadata.planType
    usageSnapshot = snapshot
    snapshotScope = scope
    snapshotProvider = model.provider
    requestRender()
    return snapshot
  } catch {
    return stillCurrent() ? retainStaleSnapshot(scope) : undefined
  }
}

function buildUsageDetails(snapshot, provider) {
  const lines = []
  lines.push(`provider: ${provider}`)
  lines.push(`plan: ${snapshot?.planType || "unknown"}`)
  if (snapshot?.email) lines.push(`email: ${snapshot.email}`)
  const now = Date.now()
  const stale = snapshotIsStale(snapshot, now)
  if (stale) lines.push("Stale: last refresh failed or a reported reset time passed.")
  for (const [name, window] of [["5-hour", snapshot.fiveHour], ["Weekly", snapshot.weekly]]) {
    if (!window) {
      lines.push(`${name}: not reported`)
      continue
    }
    lines.push(`${name}: ${formatUsedPercent(window)} used · ${formatRemainingPercent(window)} left`)
    const timing = windowTiming(window, now)
    if (!timing) {
      lines.push(`${name} reset: not reported`)
      continue
    }
    const timeLeft = countdown(window.resetAt, now, true)
    lines.push(`${name} estimated start: ${localTime(timing.startsAt)}`)
    lines.push(`${name} reset: ${localTime(timing.endsAt)} (${timeLeft === "due" ? "due; awaiting fresh usage" : `in ${timeLeft}`})`)
    if (name === "Weekly" && timing.active && !stale) {
      lines.push(`Weekly pace: ${formatUsedPercent(window)} used vs ${Math.round(timing.elapsedPercent)}% of the window elapsed (${formatPace(timing.pace)} vs even usage)`)
    }
  }
  if (snapshot.fiveHour?.resetAt !== undefined || snapshot.weekly?.resetAt !== undefined) {
    lines.push("Estimated start = reset time minus duration, not first-use time.")
  }
  lines.push(...entitlementDetails(snapshot))
  lines.push(`Last successful refresh: ${localTime(snapshot.fetchedAt)}`)
  lines.push(`Footer: ${describeFooterConfig()}`)
  return lines
}

async function selectFooterConfigOption(
  ctx,
  title,
  options,
  currentValue,
  preview,
) {
  const initialIndex = Math.max(
    0,
    options.findIndex((option) => option.value === currentValue),
  )
  const originalConfig = { ...footerConfig }

  const selected = await ctx.ui.custom((tui, theme, _keybindings, done) => {
    let selectedIndex = initialIndex

    function applyPreview() {
      preview(options[selectedIndex].value)
      requestRender()
    }

    applyPreview()

    return {
      invalidate() {},
      handleInput(data) {
        if (matchesKey(data, Key.up)) {
          selectedIndex = Math.max(0, selectedIndex - 1)
          applyPreview()
          tui.requestRender()
          return
        }
        if (matchesKey(data, Key.down)) {
          selectedIndex = Math.min(options.length - 1, selectedIndex + 1)
          applyPreview()
          tui.requestRender()
          return
        }
        if (matchesKey(data, Key.enter)) {
          done(options[selectedIndex])
          return
        }
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
          done(undefined)
        }
      },
      render(width) {
        const lines = [
          theme.fg("accent", theme.bold(title)),
          theme.fg("dim", "↑↓ preview in footer • enter save • esc cancel"),
          "",
        ]

        for (let index = 0; index < options.length; index++) {
          const option = options[index]
          const isSelected = index === selectedIndex
          const isCurrent = option.value === currentValue
          const prefix = isSelected ? "› " : "  "
          const suffix = isCurrent ? "  current" : ""
          const text = `${prefix}${option.label}${suffix}`
          lines.push(
            truncateToWidth(
              isSelected ? theme.fg("accent", text) : text,
              width,
              "…",
            ),
          )
        }

        return lines.map((line) => truncateToWidth(line, width, "…"))
      },
    }
  })

  if (!selected) {
    footerConfig = originalConfig
    requestRender()
  }

  return selected
}

async function configureQuotaWindow(ctx) {
  const selected = await selectFooterConfigOption(
    ctx,
    "Display which ChatGPT limit in footer?",
    QUOTA_WINDOW_OPTIONS,
    footerConfig.quotaWindow,
    (quotaWindow) => {
      footerConfig = normalizeFooterConfig({ ...footerConfig, quotaWindow })
    },
  )
  if (!selected) return

  await saveFooterConfig({ ...footerConfig, quotaWindow: selected.value })
  ctx.ui.notify(
    selected.value === "hidden"
      ? "ChatGPT footer display: Hide usage from footer (usage hidden)."
      : `ChatGPT footer display: ${selected.label}`,
    "info",
  )
}

async function configureDisplayMode(ctx) {
  const selected = await selectFooterConfigOption(
    ctx,
    "How should the footer value be shown?",
    DISPLAY_MODE_OPTIONS,
    footerConfig.displayMode,
    (displayMode) => {
      footerConfig = normalizeFooterConfig({ ...footerConfig, displayMode })
    },
  )
  if (!selected) return

  await saveFooterConfig({ ...footerConfig, displayMode: selected.value })
  ctx.ui.notify(`ChatGPT footer mode: ${selected.label}`, "info")
}

async function resetFooterConfig(ctx) {
  const confirmed = await ctx.ui.confirm(
    "Reset ChatGPT footer settings?",
    "This restores the default footer display: weekly usage, used percent.",
  )
  if (!confirmed) return

  await saveFooterConfig(DEFAULT_FOOTER_CONFIG)
  ctx.ui.notify("ChatGPT footer settings reset to defaults.", "info")
}

export default function (pi) {
  /** @type {Promise<unknown>} */
  let inFlight = Promise.resolve()
  let lifetime = new AbortController()
  let countdownTimer

  function queueUpdate(ctx) {
    const { signal } = lifetime
    inFlight = inFlight.catch(() => undefined).then(() => updateUsage(ctx, signal))
    return inFlight
  }

  function queueUpdateInBackground(ctx) {
    void queueUpdate(ctx).catch(() => undefined)
  }

  pi.on("session_start", async (_event, ctx) => {
    lifetime.abort()
    lifetime = new AbortController()
    clearInterval(countdownTimer)
    await restoreFooterConfig(ctx)
    installStatus(ctx)
    clearSnapshot()
    countdownTimer = setInterval(() => requestRender(), 60_000)
    countdownTimer.unref()
    queueUpdateInBackground(ctx)
  })

  pi.on("model_select", (_event, ctx) => {
    if (snapshotProvider !== ctx.model?.provider) clearSnapshot()
    queueUpdateInBackground(ctx)
  })
  pi.on("agent_end", (_event, ctx) => queueUpdateInBackground(ctx))

  pi.on("session_shutdown", () => {
    lifetime.abort()
    clearInterval(countdownTimer)
    requestRender = () => {}
  })

  pi.registerCommand("chatgpt-limit", {
    description: "Show ChatGPT Codex 5-hour and weekly usage limits",
    handler: async (_args, ctx) => {
      const action = await ctx.ui.select("ChatGPT Codex usage limits", [
        "Show current usage details",
        `Configure footer limit (${describeFooterConfig()})`,
        "Configure footer display mode",
        "Reset footer settings to defaults",
      ])

      if (action === "Configure footer display mode") {
        await configureDisplayMode(ctx)
        return
      }

      if (action === "Reset footer settings to defaults") {
        await resetFooterConfig(ctx)
        return
      }

      if (action?.startsWith("Configure footer limit")) {
        await configureQuotaWindow(ctx)
        return
      }

      if (!action) return

      if (!isOpenAICodexProvider(ctx.model?.provider)) {
        ctx.ui.notify(
          "ChatGPT limits are only available for openai-codex models.",
          "info",
        )
        return
      }

      const snapshot = await queueUpdate(ctx)
      if (!snapshot) {
        ctx.ui.notify("Could not load ChatGPT usage limits.", "warning")
        return
      }

      await ctx.ui.select(
        "ChatGPT Codex usage limits",
        buildUsageDetails(snapshot, ctx.model?.provider),
      )
    },
  })
}
