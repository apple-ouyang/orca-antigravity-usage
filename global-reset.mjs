import { execFile } from 'node:child_process'
import { isTosDisabled } from './tos-disabled.mjs'

export const DEFAULT_GLOBAL_RESET_FEED_URL = 'https://resetgemini.com/rss.xml'
export const DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT = 98
export const DEFAULT_AUTO_SWITCH_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_RESET_FEED_POLL_MS = 15 * 60_000
/** A weekly 0% older than this is unknown, not a full window. */
export const SWITCH_READING_MAX_AGE_MS = 6 * 60 * 60 * 1000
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

export function isGeminiWindow(window) {
  if (!window || typeof window !== 'object') {
    return false
  }
  const id = typeof window.id === 'string' ? window.id.toLowerCase() : ''
  const group = typeof window.group === 'string' ? window.group.toLowerCase() : ''
  if (id.startsWith('3p-') || group.includes('claude') || group.includes('gpt')) {
    return false
  }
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

/**
 * Clear Gemini windows (leaving Claude/GPT windows untouched) in cached accounts whose snapshot
 * predates the global reset event. Idempotent by `resetEvent.guid`.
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
        resetsAt: null,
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

/** Clear Gemini windows on an in-memory active window array without touching Claude/GPT windows. */
export function clearGeminiWindowsForGlobalReset(windows, resetIso) {
  if (!Array.isArray(windows)) {
    return null
  }
  return windows.map((window) => {
    if (!isGeminiWindow(window)) {
      return { ...window }
    }
    return {
      ...window,
      usedPct: 0,
      resetsAt: null,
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

function isWeeklyOpusWindow(window) {
  if (!window || window.window !== 'weekly' || isGeminiWindow(window)) {
    return false
  }
  const id = typeof window.id === 'string' ? window.id.toLowerCase() : ''
  const group = typeof window.group === 'string' ? window.group.toLowerCase() : ''
  return id.startsWith('3p-') || group.includes('claude') || group.includes('gpt')
}

function readingIsFresh(updatedAtMs, nowMs) {
  return Number.isFinite(updatedAtMs) && updatedAtMs <= nowMs && nowMs - updatedAtMs <= SWITCH_READING_MAX_AGE_MS
}

/**
 * Used percent for switch scoring.
 * A fresh reading is trusted. A stale non-zero reading still counts, because it cannot look empty.
 * A stale 0% is unknown, unless this window was cleared by a global reset (`globalResetAt`).
 */
function switchWindowUsedPct(window, nowMs, updatedAtMs) {
  const used = effectiveWindowUsedPct(window, nowMs, true)
  if (used === null) {
    return null
  }
  if (readingIsFresh(updatedAtMs, nowMs)) {
    return used
  }
  if (typeof window?.globalResetAt === 'string' && window.globalResetAt.length > 0) {
    return used
  }
  if (used === 0) {
    return null
  }
  return used
}

function weeklyRemainingPct(windows, kind, nowMs, updatedAtMs) {
  const matches = (Array.isArray(windows) ? windows : []).filter((window) =>
    kind === 'gemini' ? window?.window === 'weekly' && isGeminiWindow(window) : isWeeklyOpusWindow(window)
  )
  let remaining = null
  for (const window of matches) {
    const used = switchWindowUsedPct(window, nowMs, updatedAtMs)
    if (used === null) {
      continue
    }
    const left = Math.min(100, Math.max(0, 100 - used))
    remaining = remaining === null ? left : Math.min(remaining, left)
  }
  return remaining === null ? 0 : remaining
}

/** Weekly Gemini and Opus (Claude/GPT) remaining. Five-hour windows are ignored. Missing side is 0. */
export function weeklySwitchBalance(windows, nowMs = Date.now(), updatedAt = null) {
  const updatedAtMs =
    typeof updatedAt === 'number' ? updatedAt : typeof updatedAt === 'string' ? Date.parse(updatedAt) : Number.NaN
  const geminiRemaining = weeklyRemainingPct(windows, 'gemini', nowMs, updatedAtMs)
  const opusRemaining = weeklyRemainingPct(windows, 'opus', nowMs, updatedAtMs)
  return {
    geminiRemaining,
    opusRemaining,
    score: Math.min(geminiRemaining, opusRemaining)
  }
}

/** Sign-in failure, an empty quota read, or a Terms-of-Service block. Visible, but not a switch target. */
export function isCachedSwitchBlocked(account) {
  return isCachedLoginDead(account) || account?.lastError?.kind === 'no_quota' || isTosDisabled(account?.lastError)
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

/**
 * Select the best eligible Orca Antigravity account from the switch pool.
 * Score is the smaller of weekly Gemini remaining and weekly Opus remaining.
 * Ties go to more Opus remaining, then more Gemini remaining.
 * A score of 0 is not a candidate. Five-hour windows do not affect the score.
 * A weekly 0% older than 6 hours is unknown and does not count as a full window. A `globalResetAt` mark still counts.
 * Excluded (`inSwitchPool === false`), local-only, active, expired, signed-out, and Terms-of-Service disabled accounts are never selected.
 * `options.maxUsedPct` is the auto-switch trigger on the active account and does not filter destinations.
 */
export function selectBestSwitchCandidate(accounts = [], options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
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
    const balance = weeklySwitchBalance(account.windows, nowMs, account.updatedAt)
    const knownWeekly = (Array.isArray(account.windows) ? account.windows : []).some(
      (window) => (window?.window === 'weekly' && isGeminiWindow(window)) || isWeeklyOpusWindow(window)
    )
    if (balance.score > 0) {
      scored.push({
        account,
        hasQuota: true,
        balance: balance.score,
        opusRemaining: balance.opusRemaining,
        geminiRemaining: balance.geminiRemaining,
        geminiUsedPct: 100 - balance.geminiRemaining,
        updatedTs: account.updatedAt ? Date.parse(account.updatedAt) || 0 : 0
      })
    } else if (allowUnread && !knownWeekly) {
      scored.push({
        account,
        hasQuota: false,
        balance: -1,
        opusRemaining: -1,
        geminiRemaining: -1,
        geminiUsedPct: null,
        updatedTs: account.updatedAt ? Date.parse(account.updatedAt) || 0 : 0
      })
    }
  }

  scored.sort((a, b) => {
    if (a.hasQuota !== b.hasQuota) return Number(b.hasQuota) - Number(a.hasQuota)
    if (a.balance !== b.balance) return b.balance - a.balance
    if (a.opusRemaining !== b.opusRemaining) return b.opusRemaining - a.opusRemaining
    if (a.geminiRemaining !== b.geminiRemaining) return b.geminiRemaining - a.geminiRemaining
    return b.updatedTs - a.updatedTs
  })

  if (scored.length === 0) {
    return { candidate: null, eligibleCount: 0, geminiUsedPct: null, balancePct: null }
  }
  return {
    candidate: scored[0].account,
    eligibleCount: scored.length,
    geminiUsedPct: scored[0].geminiUsedPct,
    balancePct: scored[0].hasQuota ? scored[0].balance : null
  }
}
