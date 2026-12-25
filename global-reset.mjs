import { execFile } from 'node:child_process'
import { isAccountBlockingError, isTosDisabled } from './tos-disabled.mjs'

export const DEFAULT_GLOBAL_RESET_FEED_URL = 'https://resetgemini.com/rss.xml'
export const DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT = 98
export const AUTO_SWITCH_STRATEGIES = Object.freeze(['gemini', 'opus', 'either'])
export const DEFAULT_AUTO_SWITCH_STRATEGY = 'gemini'
export const DEFAULT_AUTO_SWITCH_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_RESET_FEED_POLL_MS = 15 * 60_000
/** A weekly 0% older than this is unknown, not a full window. */
export const SWITCH_READING_MAX_AGE_MS = 6 * 60 * 60 * 1000
/** Rate-cap (5h) usage past this is held back behind accounts with room (Magpie LowShare). */
export const GEMINI_RATE_CAP_LOW_SHARE = 90
const WEEK_WINDOW_SPAN_MS = 7 * 24 * 60 * 60 * 1000
const FIVE_HOUR_WINDOW_SPAN_MS = 5 * 60 * 60 * 1000
const MIN_PACE_WINDOW_HOURS = 1
const PACE_BAND_RATIO = 0.9
const HOUR_MS = 60 * 60 * 1000
const EARLIEST_VALID_RESET_MS = Date.UTC(2020, 0, 1)
const RESET_FEED_TIMEOUT_MS = 12_000
const RESET_FEED_MAX_BYTES = 256 * 1024

export function isSafeResetFeedUrl(url) {
  if (typeof url !== 'string' || url.trim().length === 0 || url.length > 2048) {
    return false
  }
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'https:') {
      return false
    }
    const host = parsed.hostname.toLowerCase()
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
      return false
    }
    return true
  } catch {
    return false
  }
}

export function normalizeAutoSwitchStrategy(value) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'opus' || normalized === 'claude' || normalized === '3p') {
      return 'opus'
    }
    if (normalized === 'either' || normalized === 'any' || normalized === 'both') {
      return 'either'
    }
  }
  return DEFAULT_AUTO_SWITCH_STRATEGY
}

export function isThirdPartyWindow(window) {
  if (!window || typeof window !== 'object') {
    return false
  }
  const id = typeof window.id === 'string' ? window.id.toLowerCase() : ''
  const group = typeof window.group === 'string' ? window.group.toLowerCase() : ''
  return id.startsWith('3p-') || group.includes('claude') || group.includes('gpt') || group.includes('opus')
}

export function isGeminiWindow(window) {
  if (!window || typeof window !== 'object') {
    return false
  }
  if (isThirdPartyWindow(window)) {
    return false
  }
  const id = typeof window.id === 'string' ? window.id.toLowerCase() : ''
  const group = typeof window.group === 'string' ? window.group.toLowerCase() : ''
  return id.startsWith('gemini-') || group.includes('gemini')
}

function decodeXmlEntities(text) {
  if (typeof text !== 'string') {
    return ''
  }
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/g, '&')
    .trim()
}

function extractXmlTag(block, tagName) {
  const match = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i').exec(block)
  return match ? decodeXmlEntities(match[1]) : ''
}

function extractXmlTags(block, tagName) {
  const results = []
  const pattern = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'gi')
  let match
  while ((match = pattern.exec(block)) !== null) {
    const text = decodeXmlEntities(match[1])
    if (text) {
      results.push(text)
    }
  }
  return results
}

function parseResetScope(title, description) {
  const combined = `${title} ${description}`
  if (/\bpaid\s+plans?\b/i.test(title) || /\bpro\s*(?:&|and|\/)\s*ultra\b/i.test(title)) {
    return 'paid'
  }
  if (/\ball\s+plans?\b|\ball\s+users?\b/i.test(combined)) {
    return 'all'
  }
  return 'all'
}

/**
 * Parse ResetGemini (or compatible RSS 2.0) XML feed and return global Gemini reset events
 * sorted newest-first. Non-reset items (e.g. `<category>policy</category>`) are ignored.
 */
export function parseResetGeminiRss(xmlText) {
  if (typeof xmlText !== 'string' || xmlText.trim().length === 0) {
    return []
  }
  const events = []
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let match
  while ((match = itemPattern.exec(xmlText)) !== null) {
    const block = match[1]
    const categories = extractXmlTags(block, 'category').map((c) => c.toLowerCase())
    const title = extractXmlTag(block, 'title')
    const description = extractXmlTag(block, 'description')
    const isResetCategory = categories.includes('reset')
    const looksLikeResetTitle = categories.length === 0 && /\bgemini\b[\s\S]*\bquota\s+reset\b/i.test(title)
    if (!isResetCategory && !looksLikeResetTitle) {
      continue
    }
    // Guard against Claude/GPT-only resets if a feed ever adds them.
    if (!/\bgemini\b/i.test(title) && !/\bgemini\b/i.test(description)) {
      continue
    }
    const pubDateRaw = extractXmlTag(block, 'pubDate')
    const resetAtMs = Date.parse(pubDateRaw)
    if (!Number.isFinite(resetAtMs) || resetAtMs < EARLIEST_VALID_RESET_MS) {
      continue
    }
    const guid = extractXmlTag(block, 'guid') || `${resetAtMs}:${title.slice(0, 64)}`
    const link = extractXmlTag(block, 'link') || null
    const scope = parseResetScope(title, description)
    events.push({
      guid,
      title: title || 'Gemini quota reset',
      link: link && isSafeResetFeedUrl(link) ? link : null,
      pubDate: new Date(resetAtMs).toISOString(),
      resetAtMs,
      scope
    })
  }
  events.sort((a, b) => b.resetAtMs - a.resetAtMs)
  return events
}

export function latestResetEventFromRss(xmlText) {
  const events = parseResetGeminiRss(xmlText)
  return events.length > 0 ? events[0] : null
}

/**
 * Fetch the RSS feed text, respecting HTTP_PROXY / HTTPS_PROXY via curl when available,
 * with a clean fallback to Node's built-in fetch.
 */
export async function fetchResetFeedText(url, options = {}) {
  const trimmed = typeof url === 'string' ? url.trim() : ''
  if (!isSafeResetFeedUrl(trimmed)) {
    const error = new Error('Reset feed URL must be a valid public HTTPS URL.')
    error.kind = 'invalid_feed_url'
    throw error
  }
  const env = options.env ?? process.env
  const exec = options.exec ?? execFile
  const fetchImpl = options.fetch ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)

  try {
    const xml = await new Promise((resolve, reject) => {
      exec(
        'curl',
        [
          '-sS',
          '-f',
          '-L',
          '--max-time',
          String(Math.ceil(RESET_FEED_TIMEOUT_MS / 1000)),
          '--max-filesize',
          String(RESET_FEED_MAX_BYTES),
          '-A',
          'orca-antigravity-usage/1.2',
          trimmed
        ],
        {
          timeout: RESET_FEED_TIMEOUT_MS + 2_000,
          maxBuffer: RESET_FEED_MAX_BYTES + 8192,
          env,
          windowsHide: true
        },
        (error, stdout) => {
          if (error) {
            reject(error)
            return
          }
          resolve(typeof stdout === 'string' ? stdout : '')
        }
      )
    })
    return xml
  } catch (error) {
    if (error && error.code === 'ENOENT' && fetchImpl) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), RESET_FEED_TIMEOUT_MS)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
      try {
        const res = await fetchImpl(trimmed, {
          headers: { 'User-Agent': 'orca-antigravity-usage/1.2' },
          signal: controller.signal
        })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`)
        }
        return await res.text()
      } finally {
        clearTimeout(timer)
      }
    }
    const wrapped = new Error(`Failed to fetch global reset feed: ${error instanceof Error ? error.message : 'network error'}`)
    wrapped.kind = 'reset_feed_error'
    throw wrapped
  }
}

function isFreePlan(plan) {
  return typeof plan === 'string' && /^\s*free\b/i.test(plan)
}

function preservedFutureResetAt(resetsAt, resetAtMs) {
  if (typeof resetsAt !== 'string' || resetsAt.length === 0) {
    return null
  }
  const existingMs = Date.parse(resetsAt)
  if (!Number.isFinite(existingMs) || existingMs < EARLIEST_VALID_RESET_MS) {
    return null
  }
  return Number.isFinite(resetAtMs) && existingMs > resetAtMs ? resetsAt : null
}

/**
 * Clear Gemini windows (leaving Claude/GPT windows untouched) in cached accounts whose snapshot
 * predates the global reset event. Official bonus/global resets clear usage to 0% without shifting
 * future reset timestamps, so any `resetsAt` strictly after `resetEvent.resetAtMs` is preserved.
 * Idempotent by `resetEvent.guid`.
 */
export function applyGlobalGeminiResetToCache(cache, resetEvent, accounts = [], options = {}) {
  if (!cache || typeof cache !== 'object' || !resetEvent || typeof resetEvent !== 'object') {
    return { applied: false, alreadyApplied: false, affectedAccountIds: [], event: null }
  }
  const resetAtMs =
    typeof resetEvent.resetAtMs === 'number' && Number.isFinite(resetEvent.resetAtMs)
      ? resetEvent.resetAtMs
      : Date.parse(resetEvent.pubDate)
  if (!Number.isFinite(resetAtMs) || resetAtMs < EARLIEST_VALID_RESET_MS || !resetEvent.guid) {
    return { applied: false, alreadyApplied: false, affectedAccountIds: [], event: null }
  }
  const force = options.force === true
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  if (!force && cache.lastGlobalReset?.guid === resetEvent.guid) {
    return { applied: false, alreadyApplied: true, affectedAccountIds: [], event: cache.lastGlobalReset }
  }

  const resetIso = new Date(resetAtMs).toISOString()
  const planById = new Map()
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (account && typeof account.id === 'string') {
      planById.set(account.id, account.plan ?? null)
    }
  }

  const affectedAccountIds = []
  const cachedAccounts = cache.accounts && typeof cache.accounts === 'object' ? cache.accounts : {}
  for (const [accountId, entry] of Object.entries(cachedAccounts)) {
    if (!entry || !Array.isArray(entry.windows) || entry.windows.length === 0) {
      continue
    }
    const plan = planById.get(accountId) ?? null
    if (resetEvent.scope === 'paid' && isFreePlan(plan)) {
      continue
    }
    const updatedTs = entry.updatedAt ? Date.parse(entry.updatedAt) : Number.NaN
    if (Number.isFinite(updatedTs) && updatedTs >= resetAtMs) {
      continue
    }
    let changed = false
    entry.windows = entry.windows.map((window) => {
      if (!isGeminiWindow(window)) {
        return window
      }
      changed = true
      return {
        ...window,
        usedPct: 0,
        resetsAt: preservedFutureResetAt(window.resetsAt, resetAtMs),
        globalResetAt: resetIso
      }
    })
    if (changed) {
      affectedAccountIds.push(accountId)
    }
  }

  const record = {
    guid: String(resetEvent.guid),
    pubDate: resetIso,
    title: typeof resetEvent.title === 'string' && resetEvent.title.trim() ? resetEvent.title.trim().slice(0, 160) : 'Gemini quota reset',
    link: typeof resetEvent.link === 'string' && isSafeResetFeedUrl(resetEvent.link) ? resetEvent.link : null,
    scope: resetEvent.scope === 'paid' ? 'paid' : 'all',
    appliedAt: new Date(nowMs).toISOString(),
    affectedCount: affectedAccountIds.length
  }
  cache.lastGlobalReset = record
  return { applied: true, alreadyApplied: false, affectedAccountIds, event: record }
}

/**
 * Clear Gemini windows on an in-memory active window array without touching Claude/GPT windows.
 * Preserves any future `resetsAt` timestamp strictly after `resetIso` (official bonus resets only clear usage).
 */
export function clearGeminiWindowsForGlobalReset(windows, resetIso) {
  if (!Array.isArray(windows)) {
    return null
  }
  const resetAtMs = typeof resetIso === 'string' ? Date.parse(resetIso) : Number.NaN
  return windows.map((window) => {
    if (!isGeminiWindow(window)) {
      return { ...window }
    }
    return {
      ...window,
      usedPct: 0,
      resetsAt: preservedFutureResetAt(window.resetsAt, resetAtMs),
      globalResetAt: resetIso
    }
  })
}

export function isAccountExpired(account, nowMs = Date.now()) {
  const expiresAt = typeof account?.expiresAt === 'string' ? account.expiresAt.trim() : ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt)
  if (!match) {
    return false
  }
  const targetDay = Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86_400_000)
  const nowDate = new Date(nowMs)
  const todayDay = Math.floor(Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()) / 86_400_000)
  return targetDay < todayDay
}

export function effectiveWindowUsedPct(window, nowMs = Date.now(), isCached = true) {
  if (!window || typeof window.usedPct !== 'number' || !Number.isFinite(window.usedPct)) {
    return null
  }
  if (isCached && window.resetsAt) {
    const resetTs = Date.parse(window.resetsAt)
    if (Number.isFinite(resetTs) && resetTs >= Date.UTC(2000, 0, 1) && resetTs <= nowMs) {
      return 0
    }
  }
  return Math.min(100, Math.max(0, Math.round(window.usedPct)))
}

export function computeGeminiUsageSummary(windows, nowMs = Date.now(), isCached = false) {
  if (!Array.isArray(windows) || windows.length === 0) {
    return { hasGemini: false, maxUsedPct: null, fiveHourUsedPct: null, weeklyUsedPct: null, thirdPartyMaxUsedPct: null }
  }
  let maxGemini = null
  let fiveHour = null
  let weekly = null
  let maxThirdParty = null
  for (const window of windows) {
    const eff = effectiveWindowUsedPct(window, nowMs, isCached)
    if (eff === null) {
      continue
    }
    if (isGeminiWindow(window)) {
      maxGemini = maxGemini === null ? eff : Math.max(maxGemini, eff)
      if (window.window === '5h') {
        fiveHour = fiveHour === null ? eff : Math.max(fiveHour, eff)
      } else if (window.window === 'weekly') {
        weekly = weekly === null ? eff : Math.max(weekly, eff)
      }
    } else {
      maxThirdParty = maxThirdParty === null ? eff : Math.max(maxThirdParty, eff)
    }
  }
  return {
    hasGemini: maxGemini !== null,
    maxUsedPct: maxGemini,
    fiveHourUsedPct: fiveHour,
    weeklyUsedPct: weekly,
    thirdPartyMaxUsedPct: maxThirdParty
  }
}

export function computeStrategyUsageSummary(
  windows,
  strategy = DEFAULT_AUTO_SWITCH_STRATEGY,
  nowMs = Date.now(),
  isCached = false
) {
  const mode = normalizeAutoSwitchStrategy(strategy)
  if (!Array.isArray(windows) || windows.length === 0) {
    return {
      strategy: mode,
      hasQuota: false,
      maxUsedPct: null,
      geminiMaxUsedPct: null,
      opusMaxUsedPct: null,
      triggerBucket: mode === 'opus' ? 'opus' : 'gemini'
    }
  }
  let geminiMax = null
  let opusMax = null
  for (const window of windows) {
    const eff = effectiveWindowUsedPct(window, nowMs, isCached)
    if (eff === null) {
      continue
    }
    if (isGeminiWindow(window)) {
      geminiMax = geminiMax === null ? eff : Math.max(geminiMax, eff)
    } else if (isThirdPartyWindow(window)) {
      opusMax = opusMax === null ? eff : Math.max(opusMax, eff)
    }
  }
  if (mode === 'opus') {
    return {
      strategy: mode,
      hasQuota: opusMax !== null,
      maxUsedPct: opusMax,
      geminiMaxUsedPct: geminiMax,
      opusMaxUsedPct: opusMax,
      triggerBucket: 'opus'
    }
  }
  if (mode === 'either') {
    const hasQuota = geminiMax !== null || opusMax !== null
    const maxUsedPct =
      geminiMax !== null && opusMax !== null
        ? Math.max(geminiMax, opusMax)
        : geminiMax !== null
          ? geminiMax
          : opusMax
    const triggerBucket =
      opusMax !== null && (geminiMax === null || opusMax > geminiMax) ? 'opus' : 'gemini'
    return {
      strategy: mode,
      hasQuota,
      maxUsedPct,
      geminiMaxUsedPct: geminiMax,
      opusMaxUsedPct: opusMax,
      triggerBucket
    }
  }
  return {
    strategy: 'gemini',
    hasQuota: geminiMax !== null,
    maxUsedPct: geminiMax,
    geminiMaxUsedPct: geminiMax,
    opusMaxUsedPct: opusMax,
    triggerBucket: 'gemini'
  }
}

export function planPriorityScore(plan) {
  if (typeof plan !== 'string' || !plan.trim()) {
    return 15
  }
  const normalized = plan.toLowerCase()
  const isFamily = /family|家庭/.test(normalized)
  if (/ultra/.test(normalized) && /20x/.test(normalized)) {
    return isFamily ? 35 : 40
  }
  if (/ultra/.test(normalized) && /5x/.test(normalized)) {
    return isFamily ? 28 : 30
  }
  if (/ultra/.test(normalized)) {
    return isFamily ? 25 : 28
  }
  if (/\bpro\b/.test(normalized)) {
    return 20
  }
  if (/\bfree\b/.test(normalized)) {
    return 10
  }
  return 15
}

function readingIsFresh(updatedAtMs, nowMs) {
  return Number.isFinite(updatedAtMs) && updatedAtMs <= nowMs && nowMs - updatedAtMs <= SWITCH_READING_MAX_AGE_MS
}

function accountExpiryAtMs(account, nowMs) {
  const expiresAt = typeof account?.expiresAt === 'string' ? account.expiresAt.trim() : ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt)
  if (!match) {
    return null
  }
  const endOfDay = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59)
  return Number.isFinite(endOfDay) && endOfDay > nowMs ? endOfDay : null
}

/**
 * Evaluate a cached account's usable Gemini headroom and Magpie-style Smart/Pace urgency.
 * Only Gemini windows (5h and weekly) count; Claude/GPT (3p) windows are ignored.
 * Usable remaining is the bottleneck across active Gemini windows: `100 - max(usedPct)`.
 * `pacePerHour` is `budgetRemaining / max(hoursUntilDue, 1)` (following Magpie's `Allowance.Pace`),
 * where `dueAtMs` is the earlier of the window reset (or full 7d/5h span when unstarted) and account expiry.
 * A weekly 0% older than 6 hours without a `globalResetAt` mark is treated as unknown.
 */
function windowGroupSwitchHeadroom(windows, predicate, nowMs = Date.now(), updatedAt = null, account = null) {
  const updatedAtMs =
    typeof updatedAt === 'number' ? updatedAt : typeof updatedAt === 'string' ? Date.parse(updatedAt) : Number.NaN
  const fresh = readingIsFresh(updatedAtMs, nowMs)
  const matchingWindows = (Array.isArray(windows) ? windows : []).filter((window) => predicate(window))
  if (matchingWindows.length === 0) {
    return {
      hasGroup: false,
      known: false,
      maxUsedPct: null,
      remainingPct: 0,
      weeklyRemainingPct: null,
      fiveHourRemainingPct: null,
      fiveHourUsedPct: null,
      weeklyResetAtMs: null,
      fiveHourResetAtMs: null,
      expiryAtMs: null,
      dueAtMs: null,
      pacePerHour: 0,
      rateCapLow: false
    }
  }

  let maxUsedPct = null
  let weeklyUsedPct = null
  let fiveHourUsedPct = null
  let weeklyResetAtMs = null
  let fiveHourResetAtMs = null
  let hasUnknownWeekly = false

  for (const window of matchingWindows) {
    const eff = effectiveWindowUsedPct(window, nowMs, true)
    if (eff === null) {
      continue
    }
    const hasGlobalReset = typeof window?.globalResetAt === 'string' && window.globalResetAt.length > 0
    const resetTs = window?.resetsAt ? Date.parse(window.resetsAt) : Number.NaN
    const hasValidReset = Number.isFinite(resetTs) && resetTs >= Date.UTC(2000, 0, 1)
    const resetPassed = hasValidReset && resetTs <= nowMs
    const futureReset = hasValidReset && resetTs > nowMs ? resetTs : null

    if (window.window === 'weekly') {
      if (!fresh && !hasGlobalReset && eff === 0) {
        hasUnknownWeekly = true
        continue
      }
      weeklyUsedPct = weeklyUsedPct === null ? eff : Math.max(weeklyUsedPct, eff)
      maxUsedPct = maxUsedPct === null ? eff : Math.max(maxUsedPct, eff)
      if (futureReset !== null && (weeklyResetAtMs === null || futureReset < weeklyResetAtMs)) {
        weeklyResetAtMs = futureReset
      }
      continue
    }

    if (fresh || hasGlobalReset || resetPassed || eff > 0) {
      if (window.window === '5h') {
        fiveHourUsedPct = fiveHourUsedPct === null ? eff : Math.max(fiveHourUsedPct, eff)
        if (futureReset !== null && (fiveHourResetAtMs === null || futureReset < fiveHourResetAtMs)) {
          fiveHourResetAtMs = futureReset
        }
      }
      maxUsedPct = maxUsedPct === null ? eff : Math.max(maxUsedPct, eff)
    }
  }

  if (hasUnknownWeekly || maxUsedPct === null) {
    return {
      hasGroup: true,
      known: false,
      maxUsedPct: null,
      remainingPct: 0,
      weeklyRemainingPct: null,
      fiveHourRemainingPct: null,
      fiveHourUsedPct: null,
      weeklyResetAtMs: null,
      fiveHourResetAtMs: null,
      expiryAtMs: null,
      dueAtMs: null,
      pacePerHour: 0,
      rateCapLow: false
    }
  }

  const remainingPct = Math.min(100, Math.max(0, 100 - maxUsedPct))
  const weeklyRemainingPct = weeklyUsedPct === null ? null : Math.min(100, Math.max(0, 100 - weeklyUsedPct))
  const fiveHourRemainingPct = fiveHourUsedPct === null ? null : Math.min(100, Math.max(0, 100 - fiveHourUsedPct))
  const expiryAtMs = accountExpiryAtMs(account, nowMs)

  // Magpie Allowance.Pace: budget window (weekly) drives urgency; an unstarted window counts as a full 7d span,
  // and an earlier subscription expiry cuts it short. Accounts with only a 5h window pace over 5h.
  let dueAtMs
  let budgetRemaining
  if (weeklyRemainingPct !== null) {
    budgetRemaining = weeklyRemainingPct
    dueAtMs = weeklyResetAtMs ?? nowMs + WEEK_WINDOW_SPAN_MS
  } else {
    budgetRemaining = fiveHourRemainingPct ?? remainingPct
    dueAtMs = fiveHourResetAtMs ?? nowMs + FIVE_HOUR_WINDOW_SPAN_MS
  }
  if (expiryAtMs !== null && expiryAtMs < dueAtMs) {
    dueAtMs = expiryAtMs
  }
  const hoursUntilDue = Math.max(MIN_PACE_WINDOW_HOURS, (dueAtMs - nowMs) / HOUR_MS)
  const pacePerHour = budgetRemaining / hoursUntilDue

  return {
    hasGroup: true,
    known: true,
    maxUsedPct,
    remainingPct,
    weeklyRemainingPct,
    fiveHourRemainingPct,
    fiveHourUsedPct,
    weeklyResetAtMs,
    fiveHourResetAtMs,
    expiryAtMs,
    dueAtMs,
    pacePerHour,
    rateCapLow: fiveHourUsedPct !== null && fiveHourUsedPct >= GEMINI_RATE_CAP_LOW_SHARE
  }
}

export function geminiSwitchHeadroom(windows, nowMs = Date.now(), updatedAt = null, account = null) {
  const result = windowGroupSwitchHeadroom(windows, isGeminiWindow, nowMs, updatedAt, account)
  return { ...result, hasGemini: result.hasGroup }
}

export function opusSwitchHeadroom(windows, nowMs = Date.now(), updatedAt = null, account = null) {
  const result = windowGroupSwitchHeadroom(windows, isThirdPartyWindow, nowMs, updatedAt, account)
  return { ...result, hasOpus: result.hasGroup }
}

export function strategySwitchHeadroom(
  windows,
  strategy = DEFAULT_AUTO_SWITCH_STRATEGY,
  nowMs = Date.now(),
  updatedAt = null,
  account = null
) {
  const mode = normalizeAutoSwitchStrategy(strategy)
  if (mode === 'opus') {
    return opusSwitchHeadroom(windows, nowMs, updatedAt, account)
  }
  if (mode === 'either') {
    const gemini = geminiSwitchHeadroom(windows, nowMs, updatedAt, account)
    const opus = opusSwitchHeadroom(windows, nowMs, updatedAt, account)
    const hasGroup = gemini.hasGroup || opus.hasGroup
    if (!hasGroup) {
      return gemini
    }
    if (gemini.hasGroup && opus.hasGroup) {
      if (!gemini.known || !opus.known) {
        return { ...gemini, hasGroup: true, known: false, maxUsedPct: null, remainingPct: 0 }
      }
      const tighter = opus.remainingPct < gemini.remainingPct ? opus : gemini
      const maxUsedPct = Math.max(gemini.maxUsedPct, opus.maxUsedPct)
      const remainingPct = Math.min(gemini.remainingPct, opus.remainingPct)
      const weeklyRemainingPct =
        gemini.weeklyRemainingPct !== null && opus.weeklyRemainingPct !== null
          ? Math.min(gemini.weeklyRemainingPct, opus.weeklyRemainingPct)
          : gemini.weeklyRemainingPct ?? opus.weeklyRemainingPct
      const fiveHourRemainingPct =
        gemini.fiveHourRemainingPct !== null && opus.fiveHourRemainingPct !== null
          ? Math.min(gemini.fiveHourRemainingPct, opus.fiveHourRemainingPct)
          : gemini.fiveHourRemainingPct ?? opus.fiveHourRemainingPct
      return {
        hasGroup: true,
        known: true,
        maxUsedPct,
        remainingPct,
        weeklyRemainingPct,
        fiveHourRemainingPct,
        fiveHourUsedPct:
          gemini.fiveHourUsedPct !== null && opus.fiveHourUsedPct !== null
            ? Math.max(gemini.fiveHourUsedPct, opus.fiveHourUsedPct)
            : gemini.fiveHourUsedPct ?? opus.fiveHourUsedPct,
        weeklyResetAtMs: tighter.weeklyResetAtMs,
        fiveHourResetAtMs: tighter.fiveHourResetAtMs,
        expiryAtMs: tighter.expiryAtMs,
        dueAtMs: tighter.dueAtMs,
        pacePerHour: Math.min(gemini.pacePerHour, opus.pacePerHour),
        rateCapLow: gemini.rateCapLow || opus.rateCapLow
      }
    }
    return gemini.hasGroup ? gemini : opus
  }
  return geminiSwitchHeadroom(windows, nowMs, updatedAt, account)
}

/** Sign-in failure, an empty quota read, a Terms-of-Service block, region block, verification requirement, or official account error. Visible, but not a switch target. */
export function isCachedSwitchBlocked(account) {
  return (
    isCachedLoginDead(account) ||
    account?.lastError?.kind === 'no_quota' ||
    isTosDisabled(account?.lastError) ||
    isAccountBlockingError(account?.lastError)
  )
}

/** Saved sign-in failure. These accounts stay visible but are not switch targets until a later refresh clears the error. */
export function isCachedLoginDead(account) {
  const error = account?.lastError
  if (!error || typeof error !== 'object') return false
  if (error.kind === 'signed_out') return true
  const message = typeof error.message === 'string' ? error.message : ''
  return /invalid_grant|登录失效|无法登录|not logged into antigravity|not logged in|not signed in|not authenticated|run agy login|authentication required/i.test(
    message
  )
}

function compareOptionalHourBucket(aMs, bMs) {
  const aKnown = typeof aMs === 'number' && Number.isFinite(aMs)
  const bKnown = typeof bMs === 'number' && Number.isFinite(bMs)
  if (!aKnown && !bKnown) return 0
  if (aKnown !== bKnown) return aKnown ? -1 : 1
  const aHour = Math.floor(aMs / HOUR_MS)
  const bHour = Math.floor(bMs / HOUR_MS)
  return aHour - bHour
}

/**
 * Select the best eligible Orca Antigravity account from the switch pool using Magpie's Smart/Pace model
 * applied strictly to Gemini windows (Claude/GPT usage is ignored):
 * 1. Exclude accounts at/above `maxUsedPct` (default 98%), 0% remaining, excluded, expired, or blocked.
 * 2. Tier 0 (5h rate cap < 90%; weekly 90-97% stays Tier 0 per Magpie's WeekLow so expiring weekly budget is spent)
 *    goes ahead of Tier 1 (5h rate cap 90-97%).
 * 3. Inside Tier 0, group by Magpie's 10% pace bands (`remaining / max(hoursUntilDue, 1h)`): accounts with the most
 *    Gemini quota at risk of expiring soonest go first. Within the same pace band (e.g. equal usage right after a reset),
 *    prefer earliest weekly reset (truncated to the hour), then earliest 5h reset, then earliest plan expiry, then more
 *    Gemini remaining, then newest reading.
 * 4. Inside Tier 1, prefer highest usable Gemini remaining.
 */
export function selectBestSwitchCandidate(accounts = [], options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const strategy = normalizeAutoSwitchStrategy(options.strategy)
  const maxUsedPct =
    typeof options.maxUsedPct === 'number' && Number.isFinite(options.maxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.maxUsedPct)))
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const allowUnread = options.allowUnread === true
  const currentAccountId = typeof options.currentAccountId === 'string' ? options.currentAccountId : null
  const excluded = new Set(Array.isArray(options.excludeAccountIds) ? options.excludeAccountIds : [])

  const scored = []
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account.id !== 'string') {
      continue
    }
    if (account.origin === 'local' || account.active === true || account.id === currentAccountId) {
      continue
    }
    if (account.inSwitchPool === false) {
      continue
    }
    if (excluded.has(account.id)) {
      continue
    }
    if (isAccountExpired(account, nowMs) || isCachedSwitchBlocked(account)) {
      continue
    }
    const headroom = strategySwitchHeadroom(account.windows, strategy, nowMs, account.updatedAt, account)
    if (headroom.known) {
      if (headroom.remainingPct > 0 && headroom.maxUsedPct < maxUsedPct) {
        scored.push({
          account,
          hasQuota: true,
          tier: headroom.rateCapLow ? 1 : 0,
          pacePerHour: headroom.pacePerHour,
          paceBand: 0,
          weeklyResetAtMs: headroom.weeklyResetAtMs,
          fiveHourResetAtMs: headroom.fiveHourResetAtMs,
          expiryAtMs: headroom.expiryAtMs,
          dueAtMs: headroom.dueAtMs,
          geminiRemaining: headroom.remainingPct,
          weeklyRemaining: headroom.weeklyRemainingPct ?? headroom.remainingPct,
          geminiUsedPct: headroom.maxUsedPct,
          updatedTs: account.updatedAt ? Date.parse(account.updatedAt) || 0 : 0
        })
      }
    } else if (allowUnread && !headroom.hasGroup) {
      scored.push({
        account,
        hasQuota: false,
        tier: 2,
        pacePerHour: -1,
        paceBand: Number.MAX_SAFE_INTEGER,
        weeklyResetAtMs: null,
        fiveHourResetAtMs: null,
        expiryAtMs: null,
        dueAtMs: null,
        geminiRemaining: -1,
        weeklyRemaining: -1,
        geminiUsedPct: null,
        updatedTs: account.updatedAt ? Date.parse(account.updatedAt) || 0 : 0
      })
    }
  }

  // Assign Magpie's 10% pace bands over Tier 0 candidates from highest pace down (consistent strict weak order).
  const tier0 = scored.filter((item) => item.hasQuota && item.tier === 0)
  tier0.sort((a, b) => b.pacePerHour - a.pacePerHour)
  let bandTop = 0
  let currentBand = 0
  for (let i = 0; i < tier0.length; i += 1) {
    const p = tier0[i].pacePerHour
    if (i === 0) {
      bandTop = p
      currentBand = 0
    } else if (p < PACE_BAND_RATIO * bandTop) {
      bandTop = p
      currentBand += 1
    }
    tier0[i].paceBand = currentBand
  }

  scored.sort((a, b) => {
    if (a.hasQuota !== b.hasQuota) return Number(b.hasQuota) - Number(a.hasQuota)
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.tier === 0) {
      if (a.paceBand !== b.paceBand) return a.paceBand - b.paceBand
      const weeklyCmp = compareOptionalHourBucket(a.weeklyResetAtMs, b.weeklyResetAtMs)
      if (weeklyCmp !== 0) return weeklyCmp
      const fiveHourCmp = compareOptionalHourBucket(a.fiveHourResetAtMs, b.fiveHourResetAtMs)
      if (fiveHourCmp !== 0) return fiveHourCmp
      const expiryCmp = compareOptionalHourBucket(a.expiryAtMs, b.expiryAtMs)
      if (expiryCmp !== 0) return expiryCmp
      if (a.geminiRemaining !== b.geminiRemaining) return b.geminiRemaining - a.geminiRemaining
      if (a.weeklyRemaining !== b.weeklyRemaining) return b.weeklyRemaining - a.weeklyRemaining
      return b.updatedTs - a.updatedTs
    }
    if (a.geminiRemaining !== b.geminiRemaining) return b.geminiRemaining - a.geminiRemaining
    if (a.weeklyRemaining !== b.weeklyRemaining) return b.weeklyRemaining - a.weeklyRemaining
    return b.updatedTs - a.updatedTs
  })

  if (scored.length === 0) {
    return {
      candidate: null,
      eligibleCount: 0,
      strategy,
      usedPct: null,
      remainingPct: null,
      geminiUsedPct: null,
      geminiRemainingPct: null,
      balancePct: null,
      pacePerHour: null,
      dueAt: null
    }
  }
  const top = scored[0]
  const remaining = top.hasQuota ? top.geminiRemaining : null
  return {
    candidate: top.account,
    eligibleCount: scored.length,
    strategy,
    usedPct: top.geminiUsedPct,
    remainingPct: remaining,
    geminiUsedPct: top.geminiUsedPct,
    geminiRemainingPct: remaining,
    balancePct: remaining,
    pacePerHour: top.hasQuota ? Number(top.pacePerHour.toFixed(3)) : null,
    dueAt: top.hasQuota && Number.isFinite(top.dueAtMs) ? new Date(top.dueAtMs).toISOString() : null
  }
}
