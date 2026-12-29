import { execFile } from 'node:child_process'
import { isAccountBlockingError, isTosDisabled } from './tos-disabled.mjs'

export const DEFAULT_GLOBAL_RESET_FEED_URL = 'https://resetgemini.com/rss.xml'
export const DEFAULT_GEMINI_RESET_STATUS_URL = 'https://www.geminireset.net/api/v1/status.json'
export const DEFAULT_GEMINI_RESET_FORECAST_URL = 'https://www.geminireset.net/api/v1/forecast.json'
export const DEFAULT_ANTIGRAVITY_RESETS_URL = 'https://antigravity-resets.com/api/v1/status'
export const AUTO_SWITCH_MODES = Object.freeze(['normal', 'burst'])
export const DEFAULT_AUTO_SWITCH_MODE = 'normal'
export const DEFAULT_BURST_POLL_INTERVAL_MINUTES = 2
export const DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT = 90
export const DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT = 95
export const DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT = 98
export const AUTO_SWITCH_STRATEGIES = Object.freeze(['gemini', 'opus', 'either'])
export const DEFAULT_AUTO_SWITCH_STRATEGY = 'gemini'
export const DEFAULT_AUTO_SWITCH_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_RESET_FEED_POLL_MS = 15 * 60_000
export const DEFAULT_RESET_FORECAST_URGENT_POLL_MS = 5 * 60_000
export const DEFAULT_PRIMARY_RESET_POLL_MS = 60_000
export const DEFAULT_SLOW_RESET_POLL_MS = 60 * 60_000
export const DEFAULT_SLOW_RESET_DEGRADED_POLL_MS = 15 * 60_000
export const DEFAULT_FORECAST_POLL_MS = 60 * 60_000
export const PRIMARY_RESET_BACKOFF_SCHEDULE_MS = Object.freeze([60_000, 120_000, 240_000, 480_000, 600_000])
export const SUDDEN_RESET_MIN_PREV_USED_PCT = 15
export const SUDDEN_RESET_MAX_CURR_USED_PCT = 5
export const SUDDEN_RESET_MIN_DROP_PCT = 10
export const SUDDEN_RESET_MIN_EARLY_MS = 30 * 60_000
export const SUDDEN_RESET_RESET_AT_DRIFT_MS = 2 * 60_000
export const SUDDEN_RESET_ACTIVE_BASELINE_MAX_AGE_MS = 30 * 60_000
export const SUDDEN_RESET_BACKUP_BASELINE_MAX_AGE_MS = 24 * 3600_000
export const SUDDEN_RESET_NEGATIVE_RETRY_MS = 5 * 60_000
export const SUDDEN_RESET_CANDIDATE_COOLDOWN_MS = 20 * 60_000
export const GLOBAL_RESET_PROPAGATION_GRACE_MS = 5 * 60_000
export const GLOBAL_RESET_PROPAGATION_RECHECK_DELAYS_MS = Object.freeze([5 * 60_000, 15 * 60_000])
export const GLOBAL_RESET_BIDIRECTIONAL_MATCH_WINDOW_MS = 15 * 60_000
export const GLOBAL_RESET_MAX_STALE_EVENT_AGE_MS = 24 * 3600_000
const GLOBAL_RESET_MAX_RECENT_EPOCHS = 8
const GLOBAL_RESET_DEDUP_WINDOW_MS = 10 * 60_000
/** Default hold window (minutes) after a manual account switch during which proactive EDF preemption pauses (0 = off). */
export const DEFAULT_MANUAL_SWITCH_HOLD_MINUTES = 120
export const MAX_MANUAL_SWITCH_HOLD_MINUTES = 24 * 60
/** Non-auto-renewing plans stay in a 48h post-expiry probe window (2 days) after nominal end of day. */
export const EXPIRY_GRACE_DAYS = 2
export const EXPIRY_PROBE_GRACE_HOURS = EXPIRY_GRACE_DAYS * 24
export const EXPIRY_PROBE_GRACE_MS = EXPIRY_PROBE_GRACE_HOURS * 60 * 60 * 1000
/** Re-probe interval for alive backups inside the 48h post-expiry probe window. */
export const EXPIRY_PROBE_RECHECK_MS = 2 * 60 * 60 * 1000
/** Proactive EDF switch requires the candidate deadline to be at least 2 hours earlier (absorbs 1-60m wakeup jitter). */
export const PROACTIVE_DUE_MARGIN_MS = 2 * 60 * 60 * 1000
/** Proactive EDF switch requires candidate usage <= threshold - 8% (e.g. <= 90% at 98% threshold, >= 10% headroom). */
export const PROACTIVE_HEADROOM_BUFFER_PCT = 8
/** A weekly 0% older than this is unknown, not a full window. */
export const SWITCH_READING_MAX_AGE_MS = 6 * 60 * 60 * 1000
/** Rate-cap (5h) usage past this is held back behind accounts with room (Tier 1). */
export const GEMINI_RATE_CAP_LOW_SHARE = 90
const WEEK_WINDOW_SPAN_MS = 7 * 24 * 60 * 60 * 1000
const MIN_PACE_WINDOW_HOURS = 1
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

export function normalizeAutoSwitchMode(value) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (
      normalized === 'burst' ||
      normalized === 'concurrent' ||
      normalized === 'concurrency' ||
      normalized === 'full_burst'
    ) {
      return 'burst'
    }
  }
  return DEFAULT_AUTO_SWITCH_MODE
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

export function normalizeManualSwitchHoldMinutes(value, fallback = DEFAULT_MANUAL_SWITCH_HOLD_MINUTES) {
  const num = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  if (!Number.isFinite(num)) {
    return fallback
  }
  return Math.min(MAX_MANUAL_SWITCH_HOLD_MINUTES, Math.max(0, Math.round(num)))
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

function parseJsonObjectSafe(input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input
  }
  if (typeof input !== 'string' || input.trim().length === 0) {
    return null
  }
  try {
    const parsed = JSON.parse(input)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function normalizeIsoDateOnly(value) {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null
}

function normalizePositiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function extractTweetId(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return null
  }
  const statusMatch = /\/status\/(\d{10,25})/.exec(value)
  if (statusMatch) {
    return statusMatch[1]
  }
  const guidMatch = /(?:resetgemini|geminireset|antigravity-resets|x)-(\d{10,25})/.exec(value)
  if (guidMatch) {
    return guidMatch[1]
  }
  const digitsMatch = /^(\d{10,25})$/.exec(value.trim())
  return digitsMatch ? digitsMatch[1] : null
}

/**
 * Determine whether two global reset events represent the same announcement across mirror feeds
 * (matching guid, matching tweet ID, or timestamps within 10 minutes when either lacks a tweet ID).
 * Two distinct known tweet IDs are never merged solely by proximity.
 */
export function isSameGlobalResetEvent(existing, candidate) {
  if (!existing || typeof existing !== 'object' || !candidate || typeof candidate !== 'object') {
    return false
  }
  const existingTweet =
    extractTweetId(existing.tweetId) ??
    extractTweetId(existing.guid) ??
    extractTweetId(existing.link) ??
    extractTweetId(existing.sourceUrl)
  const candidateTweet =
    extractTweetId(candidate.tweetId) ??
    extractTweetId(candidate.guid) ??
    extractTweetId(candidate.link) ??
    extractTweetId(candidate.sourceUrl)
  if (existingTweet && candidateTweet) {
    return existingTweet === candidateTweet
  }
  if (existing.guid && candidate.guid && existing.guid === candidate.guid) {
    return true
  }
  const existingMs =
    typeof existing.resetAtMs === 'number' && Number.isFinite(existing.resetAtMs)
      ? existing.resetAtMs
      : Date.parse(existing.pubDate ?? existing.iso ?? '')
  const candidateMs =
    typeof candidate.resetAtMs === 'number' && Number.isFinite(candidate.resetAtMs)
      ? candidate.resetAtMs
      : Date.parse(candidate.pubDate ?? candidate.iso ?? '')
  if (
    Number.isFinite(existingMs) &&
    Number.isFinite(candidateMs) &&
    existingMs >= EARLIEST_VALID_RESET_MS &&
    candidateMs >= EARLIEST_VALID_RESET_MS &&
    Math.abs(existingMs - candidateMs) <= GLOBAL_RESET_DEDUP_WINDOW_MS
  ) {
    return true
  }
  return false
}

export function parseGeminiResetStatusJson(input) {
  const root = parseJsonObjectSafe(input)
  if (!root) {
    return { lastReset: null, stale48h: null }
  }
  const rawLast = root.last_reset && typeof root.last_reset === 'object' ? root.last_reset : null
  let lastReset = null
  if (rawLast) {
    const isoRaw = typeof rawLast.iso === 'string' ? rawLast.iso : typeof rawLast.date === 'string' ? `${rawLast.date}T00:00:00Z` : ''
    const resetAtMs = Date.parse(isoRaw)
    if (Number.isFinite(resetAtMs) && resetAtMs >= EARLIEST_VALID_RESET_MS) {
      const title = typeof rawLast.title === 'string' && rawLast.title.trim() ? rawLast.title.trim().slice(0, 160) : 'Gemini quota reset'
      const scopeRaw = typeof rawLast.scope === 'string' ? rawLast.scope : ''
      const link = typeof rawLast.source === 'string' && isSafeResetFeedUrl(rawLast.source) ? rawLast.source.trim() : null
      const tweetId = extractTweetId(link)
      const author = typeof rawLast.author === 'string' && rawLast.author.trim() ? rawLast.author.trim().slice(0, 60) : null
      lastReset = {
        guid: `geminireset-${tweetId || Math.round(resetAtMs / 1000)}`,
        title,
        link,
        pubDate: new Date(resetAtMs).toISOString(),
        resetAtMs,
        scope: parseResetScope(title, scopeRaw),
        author,
        source: 'geminireset.net'
      }
    }
  }
  const stale48h =
    root.freshness && typeof root.freshness === 'object' && typeof root.freshness.stale_48h === 'boolean'
      ? root.freshness.stale_48h
      : null
  return { lastReset, stale48h }
}

export function parseGeminiResetForecastJson(input) {
  const root = parseJsonObjectSafe(input)
  if (!root) {
    return null
  }
  const sample = root.sample && typeof root.sample === 'object' ? root.sample : {}
  const intervals = root.interval_estimate_days && typeof root.interval_estimate_days === 'object' ? root.interval_estimate_days : {}
  const windowUtc = root.estimate_window_utc && typeof root.estimate_window_utc === 'object' ? root.estimate_window_utc : {}
  const anchor = root.anchor && typeof root.anchor === 'object' ? root.anchor : {}
  const p25Date = normalizeIsoDateOnly(windowUtc.p25_date)
  const p50Date = normalizeIsoDateOnly(windowUtc.p50_date)
  const p75Date = normalizeIsoDateOnly(windowUtc.p75_date)
  const medianDays = normalizePositiveNumber(sample.median_days ?? intervals.p50)
  const meanDays = normalizePositiveNumber(sample.mean_days)
  const verifiedGaps = normalizePositiveNumber(sample.verified_gaps)
  const p25Days = normalizePositiveNumber(intervals.p25)
  const p50Days = normalizePositiveNumber(intervals.p50)
  const p75Days = normalizePositiveNumber(intervals.p75)
  const anchorIso = typeof anchor.last_reset_iso === 'string' && Number.isFinite(Date.parse(anchor.last_reset_iso))
    ? new Date(Date.parse(anchor.last_reset_iso)).toISOString()
    : null
  if (!p25Date && !p50Date && !p75Date && medianDays === null) {
    return null
  }
  return {
    verifiedGaps: verifiedGaps === null ? null : Math.round(verifiedGaps),
    medianDays,
    meanDays,
    p25Days,
    p50Days,
    p75Days,
    p25Date,
    p50Date,
    p75Date,
    anchorIso,
    anchorDate: normalizeIsoDateOnly(anchor.last_reset_date)
  }
}

export function parseAntigravityResetsStatusJson(input) {
  const root = parseJsonObjectSafe(input)
  if (!root) {
    return { lastReset: null, upcomingReset: null }
  }
  const latest = root.latest && typeof root.latest === 'object' ? root.latest : null
  let lastReset = null
  if (latest) {
    const models = Array.isArray(latest.models) ? latest.models.map((m) => String(m ?? '').toLowerCase()) : []
    const isGeminiReset = models.length === 0 || models.some((m) => m.includes('gemini'))
    const resetAtMs = Date.parse(typeof latest.timestamp === 'string' ? latest.timestamp : '')
    if (isGeminiReset && Number.isFinite(resetAtMs) && resetAtMs >= EARLIEST_VALID_RESET_MS) {
      const tweetId =
        extractTweetId(typeof latest.tweetId === 'string' ? latest.tweetId : '') ??
        extractTweetId(typeof latest.id === 'string' ? latest.id : '') ??
        extractTweetId(typeof latest.url === 'string' ? latest.url : '')
      const titleRaw =
        (latest.textI18n && typeof latest.textI18n === 'object' && typeof latest.textI18n['zh-CN'] === 'string'
          ? latest.textI18n['zh-CN']
          : '') ||
        (typeof latest.quoteText === 'string' ? latest.quoteText : '') ||
        'Gemini quota reset'
      const title = titleRaw.split(/\r?\n/)[0].trim().slice(0, 160) || 'Gemini quota reset'
      const link = typeof latest.url === 'string' && isSafeResetFeedUrl(latest.url) ? latest.url.trim() : null
      const author =
        typeof latest.authorHandle === 'string' && latest.authorHandle.trim()
          ? latest.authorHandle.trim().slice(0, 60)
          : null
      lastReset = {
        guid: `antigravity-resets-${tweetId || Math.round(resetAtMs / 1000)}`,
        title,
        link,
        pubDate: new Date(resetAtMs).toISOString(),
        resetAtMs,
        scope: 'all',
        author,
        source: 'antigravity-resets.com'
      }
    }
  }
  let upcomingReset = null
  if (root.upcomingReset && typeof root.upcomingReset === 'object' && !Array.isArray(root.upcomingReset)) {
    const raw = root.upcomingReset
    const targetRaw = raw.targetAt ?? raw.target_at ?? raw.timestamp ?? raw.eta ?? raw.date ?? null
    const targetMs = typeof targetRaw === 'string' || typeof targetRaw === 'number' ? Date.parse(String(targetRaw)) : Number.NaN
    const targetAt = Number.isFinite(targetMs) && targetMs >= EARLIEST_VALID_RESET_MS ? new Date(targetMs).toISOString() : null
    const titleRaw =
      (typeof raw.title === 'string' && raw.title.trim()) ||
      (typeof raw.summary === 'string' && raw.summary.trim()) ||
      (typeof raw.quoteText === 'string' && raw.quoteText.trim()) ||
      'Upcoming Gemini reset announced'
    const linkRaw = typeof raw.url === 'string' ? raw.url : typeof raw.link === 'string' ? raw.link : null
    upcomingReset = {
      title: titleRaw.split(/\r?\n/)[0].trim().slice(0, 160),
      targetAt,
      link: linkRaw && isSafeResetFeedUrl(linkRaw) ? linkRaw.trim() : null,
      author:
        typeof raw.authorHandle === 'string' && raw.authorHandle.trim()
          ? raw.authorHandle.trim().slice(0, 60)
          : typeof raw.author === 'string' && raw.author.trim()
            ? raw.author.trim().slice(0, 60)
            : null
    }
  } else if (typeof root.upcomingReset === 'string' && root.upcomingReset.trim()) {
    upcomingReset = {
      title: root.upcomingReset.trim().slice(0, 160),
      targetAt: null,
      link: null,
      author: null
    }
  }
  return { lastReset, upcomingReset }
}

export function pickNewestGlobalResetEvent(events) {
  let newest = null
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') {
      continue
    }
    const resetAtMs =
      typeof event.resetAtMs === 'number' && Number.isFinite(event.resetAtMs)
        ? event.resetAtMs
        : Date.parse(event.pubDate ?? '')
    if (!Number.isFinite(resetAtMs) || resetAtMs < EARLIEST_VALID_RESET_MS || !event.guid) {
      continue
    }
    if (!newest || resetAtMs > newest.resetAtMs) {
      newest = { ...event, resetAtMs, pubDate: new Date(resetAtMs).toISOString() }
    }
  }
  return newest
}

export function buildResetForecastSummary({
  statusData = null,
  forecastData = null,
  agyStatusData = null,
  lastGlobalReset = null,
  nowMs = Date.now(),
  checkedAt = null,
  normalPollMs = DEFAULT_RESET_FEED_POLL_MS,
  urgentPollMs = DEFAULT_RESET_FORECAST_URGENT_POLL_MS
} = {}) {
  const statusParsed = parseGeminiResetStatusJson(statusData)
  const forecastParsed = parseGeminiResetForecastJson(forecastData)
  const agyParsed = parseAntigravityResetsStatusJson(agyStatusData)
  const newestEvent = pickNewestGlobalResetEvent([statusParsed.lastReset, agyParsed.lastReset, lastGlobalReset])
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10)
  const p25Date = forecastParsed?.p25Date ?? null
  const p50Date = forecastParsed?.p50Date ?? null
  const p75Date = forecastParsed?.p75Date ?? null
  const p25Reached = Boolean(p25Date && todayUtc >= p25Date)
  const p50Passed = Boolean(p50Date && todayUtc > p50Date)
  const upcomingReset = agyParsed.upcomingReset
  let windowState = 'unknown'
  if (upcomingReset) {
    windowState = 'upcoming_announced'
  } else if (p50Passed) {
    windowState = 'past_p50'
  } else if (p25Reached) {
    windowState = 'in_window'
  } else if (p25Date || p50Date) {
    windowState = 'before_window'
  }
  const urgent = windowState === 'upcoming_announced' || windowState === 'in_window' || windowState === 'past_p50'
  const sources = []
  if (statusParsed.lastReset || statusParsed.stale48h !== null || forecastParsed) sources.push('geminireset.net')
  if (agyParsed.lastReset || upcomingReset) sources.push('antigravity-resets.com')
  return {
    checkedAt:
      typeof checkedAt === 'string' && Number.isFinite(Date.parse(checkedAt))
        ? checkedAt
        : new Date(nowMs).toISOString(),
    lastReset: newestEvent
      ? {
          iso: newestEvent.pubDate,
          date: newestEvent.pubDate.slice(0, 10),
          title: newestEvent.title ?? 'Gemini quota reset',
          link: newestEvent.link && isSafeResetFeedUrl(newestEvent.link) ? newestEvent.link : null,
          author: newestEvent.author ?? null,
          source: newestEvent.source ?? null
        }
      : null,
    upcomingReset,
    stale48h: statusParsed.stale48h,
    intervalStats: forecastParsed
      ? {
          verifiedGaps: forecastParsed.verifiedGaps,
          medianDays: forecastParsed.medianDays,
          meanDays: forecastParsed.meanDays,
          p25Days: forecastParsed.p25Days,
          p50Days: forecastParsed.p50Days,
          p75Days: forecastParsed.p75Days,
          p25Date,
          p50Date,
          p75Date,
          p25Reached,
          p50Passed,
          windowState
        }
      : {
          verifiedGaps: null,
          medianDays: null,
          meanDays: null,
          p25Days: null,
          p50Days: null,
          p75Days: null,
          p25Date: null,
          p50Date: null,
          p75Date: null,
          p25Reached: false,
          p50Passed: false,
          windowState
        },
    windowState,
    recommendedPollMs: urgent ? urgentPollMs : normalPollMs,
    sources
  }
}

export function sanitizeResetForecast(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const checkedAt = typeof raw.checkedAt === 'string' && Number.isFinite(Date.parse(raw.checkedAt)) ? raw.checkedAt : null
  const rawLast = raw.lastReset && typeof raw.lastReset === 'object' ? raw.lastReset : null
  const lastIso = rawLast && typeof rawLast.iso === 'string' && Number.isFinite(Date.parse(rawLast.iso))
    ? new Date(Date.parse(rawLast.iso)).toISOString()
    : null
  const lastReset = lastIso
    ? {
        iso: lastIso,
        date: normalizeIsoDateOnly(rawLast.date) ?? lastIso.slice(0, 10),
        title: typeof rawLast.title === 'string' && rawLast.title.trim() ? rawLast.title.trim().slice(0, 160) : 'Gemini quota reset',
        link: typeof rawLast.link === 'string' && isSafeResetFeedUrl(rawLast.link) ? rawLast.link.trim() : null,
        author: typeof rawLast.author === 'string' && rawLast.author.trim() ? rawLast.author.trim().slice(0, 60) : null,
        source: typeof rawLast.source === 'string' && rawLast.source.trim() ? rawLast.source.trim().slice(0, 60) : null
      }
    : null
  const rawUpcoming = raw.upcomingReset && typeof raw.upcomingReset === 'object' ? raw.upcomingReset : null
  const upcomingReset = rawUpcoming
    ? {
        title:
          typeof rawUpcoming.title === 'string' && rawUpcoming.title.trim()
            ? rawUpcoming.title.trim().slice(0, 160)
            : 'Upcoming Gemini reset announced',
        targetAt:
          typeof rawUpcoming.targetAt === 'string' && Number.isFinite(Date.parse(rawUpcoming.targetAt))
            ? new Date(Date.parse(rawUpcoming.targetAt)).toISOString()
            : null,
        link:
          typeof rawUpcoming.link === 'string' && isSafeResetFeedUrl(rawUpcoming.link)
            ? rawUpcoming.link.trim()
            : null,
        author:
          typeof rawUpcoming.author === 'string' && rawUpcoming.author.trim()
            ? rawUpcoming.author.trim().slice(0, 60)
            : null
      }
    : null
  const rawStats = raw.intervalStats && typeof raw.intervalStats === 'object' ? raw.intervalStats : {}
  const allowedStates = ['before_window', 'in_window', 'past_p50', 'upcoming_announced', 'unknown']
  const windowState = allowedStates.includes(raw.windowState)
    ? raw.windowState
    : allowedStates.includes(rawStats.windowState)
      ? rawStats.windowState
      : 'unknown'
  const sources = Array.isArray(raw.sources)
    ? [...new Set(raw.sources.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().slice(0, 40)))]
    : []
  const recommendedPollMs =
    typeof raw.recommendedPollMs === 'number' && Number.isFinite(raw.recommendedPollMs) && raw.recommendedPollMs >= 60_000
      ? Math.round(raw.recommendedPollMs)
      : windowState === 'upcoming_announced' || windowState === 'in_window' || windowState === 'past_p50'
        ? DEFAULT_RESET_FORECAST_URGENT_POLL_MS
        : DEFAULT_RESET_FEED_POLL_MS
  return {
    checkedAt,
    lastReset,
    upcomingReset,
    stale48h: typeof raw.stale48h === 'boolean' ? raw.stale48h : null,
    intervalStats: {
      verifiedGaps: normalizePositiveNumber(rawStats.verifiedGaps),
      medianDays: normalizePositiveNumber(rawStats.medianDays),
      meanDays: normalizePositiveNumber(rawStats.meanDays),
      p25Days: normalizePositiveNumber(rawStats.p25Days),
      p50Days: normalizePositiveNumber(rawStats.p50Days),
      p75Days: normalizePositiveNumber(rawStats.p75Days),
      p25Date: normalizeIsoDateOnly(rawStats.p25Date),
      p50Date: normalizeIsoDateOnly(rawStats.p50Date),
      p75Date: normalizeIsoDateOnly(rawStats.p75Date),
      p25Reached: rawStats.p25Reached === true,
      p50Passed: rawStats.p50Passed === true,
      windowState
    },
    windowState,
    recommendedPollMs,
    sources
  }
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value.trim())
    return Number.isFinite(parsed) ? parsed : Number.NaN
  }
  return Number.NaN
}

function normalizeIdentityToken(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().toLowerCase() : null
}

function normalizeIsoString(value) {
  const ms = parseTimestampMs(value)
  return Number.isFinite(ms) && ms >= EARLIEST_VALID_RESET_MS ? new Date(ms).toISOString() : null
}

function sanitizeStringArray(raw, maxItems = 32, maxLen = 160) {
  if (!Array.isArray(raw)) {
    return []
  }
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') {
      continue
    }
    const trimmed = item.trim().slice(0, maxLen)
    if (!trimmed || seen.has(trimmed)) {
      continue
    }
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= maxItems) {
      break
    }
  }
  return out
}

const VALID_EPOCH_ACCOUNT_STATES = new Set([
  'pending',
  'reconciled',
  'propagation_recheck',
  'unverified_no_cred',
  'skipped_paused',
  'skipped_free',
  'skipped_deleted',
  'failed'
])

function sanitizeEpochRecord(raw, includeAccounts = true) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const epochId = typeof raw.epochId === 'string' && raw.epochId.trim() ? raw.epochId.trim().slice(0, 128) : null
  if (!epochId) {
    return null
  }
  const source = raw.source === 'local-confirm' ? 'local-confirm' : 'external'
  const detectedAt = normalizeIsoString(raw.detectedAt) ?? normalizeIsoString(raw.eventAt)
  const eventAt = normalizeIsoString(raw.eventAt) ?? detectedAt
  if (!detectedAt || !eventAt) {
    return null
  }
  const tweetId =
    extractTweetId(raw.tweetId) ??
    extractTweetId(raw.guid) ??
    extractTweetId(raw.link) ??
    null
  const guid = typeof raw.guid === 'string' && raw.guid.trim() ? raw.guid.trim().slice(0, 160) : epochId
  const scope = raw.scope === 'paid' ? 'paid' : 'all'
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : 'Gemini quota reset'
  const link = typeof raw.link === 'string' && isSafeResetFeedUrl(raw.link) ? raw.link.trim() : null
  const accounts = {}
  if (includeAccounts && raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
    for (const [accountId, entry] of Object.entries(raw.accounts)) {
      if (!accountId || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue
      }
      const state = VALID_EPOCH_ACCOUNT_STATES.has(entry.state) ? entry.state : 'pending'
      const attempts =
        typeof entry.attempts === 'number' && Number.isFinite(entry.attempts) && entry.attempts >= 0
          ? Math.floor(entry.attempts)
          : 0
      const observedUsedPct =
        typeof entry.observedUsedPct === 'number' && Number.isFinite(entry.observedUsedPct)
          ? Math.min(100, Math.max(0, Math.round(entry.observedUsedPct)))
          : null
      accounts[accountId] = {
        state,
        attempts,
        nextRetryAt: normalizeIsoString(entry.nextRetryAt),
        lastCheckedAt: normalizeIsoString(entry.lastCheckedAt),
        observedUsedPct,
        note: typeof entry.note === 'string' && entry.note.trim() ? entry.note.trim().slice(0, 200) : null
      }
    }
  }
  return {
    epochId,
    source,
    detectedAt,
    eventAt,
    obsWindowStartAt: normalizeIsoString(raw.obsWindowStartAt) ?? eventAt,
    obsWindowEndAt: normalizeIsoString(raw.obsWindowEndAt) ?? detectedAt,
    scope,
    guid,
    tweetId,
    title,
    link,
    externalAliases: sanitizeStringArray(raw.externalAliases, 32, 160),
    confirmedByAccountIds: sanitizeStringArray(raw.confirmedByAccountIds, 32, 160),
    notifiedAt: normalizeIsoString(raw.notifiedAt),
    notificationClaimed: raw.notificationClaimed === true,
    firstPassDoneAt: normalizeIsoString(raw.firstPassDoneAt),
    accounts
  }
}

export function sanitizeResetCoordinator(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const activeEpoch = sanitizeEpochRecord(input.activeEpoch, true)
  const recentEpochs = []
  if (Array.isArray(input.recentEpochs)) {
    for (const item of input.recentEpochs) {
      const cleaned = sanitizeEpochRecord(item, false)
      if (cleaned) {
        recentEpochs.push(cleaned)
      }
      if (recentEpochs.length >= GLOBAL_RESET_MAX_RECENT_EPOCHS) {
        break
      }
    }
  }
  const negativeRetryByAccountId = {}
  const rawNeg = input.confirmState?.negativeRetryByAccountId
  if (rawNeg && typeof rawNeg === 'object' && !Array.isArray(rawNeg)) {
    for (const [accountId, entry] of Object.entries(rawNeg)) {
      if (!accountId || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
        continue
      }
      const firstFailedAt = normalizeIsoString(entry.firstFailedAt)
      if (!firstFailedAt) {
        continue
      }
      negativeRetryByAccountId[accountId] = {
        firstFailedAt,
        retried: entry.retried === true,
        retryAfterAt: normalizeIsoString(entry.retryAfterAt),
        cooldownUntil: normalizeIsoString(entry.cooldownUntil)
      }
    }
  }
  const feedStates = {}
  if (input.feedStates && typeof input.feedStates === 'object' && !Array.isArray(input.feedStates)) {
    for (const [url, state] of Object.entries(input.feedStates)) {
      if (!isSafeResetFeedUrl(url) || !state || typeof state !== 'object' || Array.isArray(state)) {
        continue
      }
      const consecutiveFailures =
        typeof state.consecutiveFailures === 'number' && Number.isFinite(state.consecutiveFailures) && state.consecutiveFailures >= 0
          ? Math.floor(state.consecutiveFailures)
          : 0
      feedStates[url.trim()] = {
        etag: typeof state.etag === 'string' && state.etag.trim() ? state.etag.trim().slice(0, 512) : null,
        lastModified:
          typeof state.lastModified === 'string' && state.lastModified.trim()
            ? state.lastModified.trim().slice(0, 256)
            : null,
        lastCheckedAt: normalizeIsoString(state.lastCheckedAt),
        nextDueAt: normalizeIsoString(state.nextDueAt),
        consecutiveFailures,
        lastParsed:
          state.lastParsed && typeof state.lastParsed === 'object' && !Array.isArray(state.lastParsed)
            ? state.lastParsed
            : null
      }
    }
  }
  return {
    activeEpoch,
    recentEpochs,
    confirmState: {
      negativeRetryByAccountId
    },
    feedStates
  }
}

export function isExternalResetEventTooOld(
  event,
  nowMs = Date.now(),
  maxAgeMs = GLOBAL_RESET_MAX_STALE_EVENT_AGE_MS
) {
  if (!event || typeof event !== 'object') {
    return true
  }
  const resetAtMs =
    typeof event.resetAtMs === 'number' && Number.isFinite(event.resetAtMs)
      ? event.resetAtMs
      : parseTimestampMs(event.pubDate ?? event.iso ?? event.timestamp)
  if (!Number.isFinite(resetAtMs) || resetAtMs < EARLIEST_VALID_RESET_MS) {
    return true
  }
  return nowMs - resetAtMs > maxAgeMs
}

function findGeminiWeeklyWindow(windows) {
  if (!Array.isArray(windows) || windows.length === 0) {
    return null
  }
  let best = null
  let bestUsed = -1
  for (const window of windows) {
    if (!isGeminiWindow(window) || window.window !== 'weekly') {
      continue
    }
    const used = typeof window.usedPct === 'number' && Number.isFinite(window.usedPct) ? window.usedPct : -1
    if (best === null || used > bestUsed) {
      best = window
      bestUsed = used
    }
  }
  return best
}

/**
 * Detect a sudden (bonus/global) reset on the Gemini weekly bucket for a single account.
 * Requires prev >= 15%, curr <= 5%, drop >= 10pp, same resetsAt (±2m), >= 30m before natural expiry,
 * and baseline updatedAt within `maxBaselineAgeMs`.
 */
export function detectSuddenGeminiWeeklyReset({
  prevWindows,
  prevUpdatedAt,
  currWindows,
  nowMs = Date.now(),
  maxBaselineAgeMs = SUDDEN_RESET_ACTIVE_BASELINE_MAX_AGE_MS
} = {}) {
  const prevUpdatedAtMs = parseTimestampMs(prevUpdatedAt)
  if (!Number.isFinite(prevUpdatedAtMs)) {
    return { detected: false, reason: 'missing_prev_updated_at' }
  }
  if (prevUpdatedAtMs > nowMs) {
    return { detected: false, reason: 'future_prev_updated_at' }
  }
  if (nowMs - prevUpdatedAtMs > maxBaselineAgeMs) {
    return { detected: false, reason: 'stale_baseline' }
  }
  const prevWeekly = findGeminiWeeklyWindow(prevWindows)
  if (!prevWeekly) {
    return { detected: false, reason: 'missing_prev_weekly' }
  }
  const prevUsedPct = effectiveWindowUsedPct(prevWeekly, nowMs, false)
  if (prevUsedPct === null) {
    return { detected: false, reason: 'invalid_prev_usage' }
  }
  if (prevUsedPct < SUDDEN_RESET_MIN_PREV_USED_PCT) {
    return { detected: false, reason: 'prev_usage_too_low' }
  }
  const prevResetMs = parseTimestampMs(prevWeekly.resetsAt)
  if (!Number.isFinite(prevResetMs) || prevResetMs < EARLIEST_VALID_RESET_MS) {
    return { detected: false, reason: 'missing_prev_reset_at' }
  }
  const earlyByMs = prevResetMs - nowMs
  if (earlyByMs < SUDDEN_RESET_MIN_EARLY_MS) {
    return { detected: false, reason: 'too_close_to_natural_reset' }
  }
  const currWeekly = findGeminiWeeklyWindow(currWindows)
  if (!currWeekly) {
    return { detected: false, reason: 'missing_curr_weekly' }
  }
  const currUsedPct = effectiveWindowUsedPct(currWeekly, nowMs, false)
  if (currUsedPct === null) {
    return { detected: false, reason: 'invalid_curr_usage' }
  }
  if (currUsedPct > SUDDEN_RESET_MAX_CURR_USED_PCT) {
    return { detected: false, reason: 'curr_usage_too_high' }
  }
  const dropPct = prevUsedPct - currUsedPct
  if (dropPct < SUDDEN_RESET_MIN_DROP_PCT) {
    return { detected: false, reason: 'drop_too_small' }
  }
  const currResetMs = parseTimestampMs(currWeekly.resetsAt)
  if (!Number.isFinite(currResetMs) || currResetMs < EARLIEST_VALID_RESET_MS) {
    return { detected: false, reason: 'missing_curr_reset_at' }
  }
  const resetAtDriftMs = Math.abs(currResetMs - prevResetMs)
  if (resetAtDriftMs > SUDDEN_RESET_RESET_AT_DRIFT_MS) {
    return { detected: false, reason: 'reset_at_shifted' }
  }
  return {
    detected: true,
    prevUsedPct,
    currUsedPct,
    dropPct,
    prevResetsAt: prevWeekly.resetsAt,
    currResetsAt: currWeekly.resetsAt,
    earlyByMs,
    resetAtDriftMs
  }
}

function isCandidateInConfirmCooldown(cooldownEntry, nowMs) {
  if (!cooldownEntry) {
    return false
  }
  if (typeof cooldownEntry === 'number' || typeof cooldownEntry === 'string') {
    const untilMs = parseTimestampMs(cooldownEntry)
    return Number.isFinite(untilMs) && nowMs < untilMs
  }
  if (typeof cooldownEntry !== 'object') {
    return false
  }
  const cooldownUntilMs = parseTimestampMs(cooldownEntry.cooldownUntil)
  const retryAfterMs = parseTimestampMs(cooldownEntry.retryAfterAt)
  if (cooldownEntry.retried === true) {
    return Number.isFinite(cooldownUntilMs) && nowMs < cooldownUntilMs
  }
  if (Number.isFinite(retryAfterMs)) {
    return nowMs < retryAfterMs
  }
  return Number.isFinite(cooldownUntilMs) && nowMs < cooldownUntilMs
}

/**
 * Select ordered backup candidates (B, C, ...) to confirm a sudden Gemini weekly reset observed on active account A.
 * Excludes same Google identity (normalized subject or email), no-credential, paused, blocked, expired,
 * stale (>24h), low-usage (<15%), or near-natural-reset (<30m) accounts.
 * Sorted by prevUsedPct desc -> farthest resetsAt desc -> newest updatedAt desc.
 */
export function selectSuddenResetConfirmCandidates(
  accounts = [],
  { activeAccount = null, nowMs = Date.now(), excludeAccountIds = [], cooldownById = {} } = {}
) {
  const excluded = new Set(Array.isArray(excludeAccountIds) ? excludeAccountIds : [])
  const activeSubject = normalizeIdentityToken(activeAccount?.subject)
  const activeEmail = normalizeIdentityToken(activeAccount?.email)
  const candidates = []

  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account.id !== 'string') {
      continue
    }
    if (account.origin !== 'orca' || account.active === true || (activeAccount?.id && account.id === activeAccount.id)) {
      continue
    }
    const candSubject = normalizeIdentityToken(account.subject)
    const candEmail = normalizeIdentityToken(account.email)
    if (activeSubject && candSubject && candSubject === activeSubject) {
      continue
    }
    if (activeEmail && candEmail && candEmail === activeEmail) {
      continue
    }
    if (account.hasCredential !== true || account.paused === true) {
      continue
    }
    if (isCachedSwitchBlocked(account) || isAccountExpired(account, nowMs)) {
      continue
    }
    if (excluded.has(account.id)) {
      continue
    }
    if (cooldownById && typeof cooldownById === 'object' && isCandidateInConfirmCooldown(cooldownById[account.id], nowMs)) {
      continue
    }
    const updatedAtMs = parseTimestampMs(account.updatedAt)
    if (
      !Number.isFinite(updatedAtMs) ||
      updatedAtMs > nowMs ||
      nowMs - updatedAtMs > SUDDEN_RESET_BACKUP_BASELINE_MAX_AGE_MS
    ) {
      continue
    }
    const weekly = findGeminiWeeklyWindow(account.windows)
    if (!weekly) {
      continue
    }
    const usedPct = effectiveWindowUsedPct(weekly, nowMs, false)
    if (usedPct === null || usedPct < SUDDEN_RESET_MIN_PREV_USED_PCT) {
      continue
    }
    const resetMs = parseTimestampMs(weekly.resetsAt)
    if (!Number.isFinite(resetMs) || resetMs < EARLIEST_VALID_RESET_MS || resetMs - nowMs < SUDDEN_RESET_MIN_EARLY_MS) {
      continue
    }
    candidates.push({ account, usedPct, resetMs, updatedAtMs })
  }

  candidates.sort((a, b) => {
    if (a.usedPct !== b.usedPct) return b.usedPct - a.usedPct
    if (a.resetMs !== b.resetMs) return b.resetMs - a.resetMs
    return b.updatedAtMs - a.updatedAtMs
  })
  return candidates.map((entry) => entry.account)
}

export function createGlobalResetEpoch({
  source = 'external',
  event = null,
  accounts = [],
  nowMs = Date.now(),
  eventAtMs = null,
  obsWindowStartAt = null,
  obsWindowEndAt = null,
  confirmedByAccountIds = [],
  pausedAccountIds = []
} = {}) {
  const safeSource = source === 'local-confirm' ? 'local-confirm' : 'external'
  const rawEventMs =
    typeof eventAtMs === 'number' && Number.isFinite(eventAtMs)
      ? eventAtMs
      : typeof event?.resetAtMs === 'number' && Number.isFinite(event.resetAtMs)
        ? event.resetAtMs
        : parseTimestampMs(event?.pubDate ?? event?.iso ?? event?.timestamp)
  const resolvedEventAtMs =
    Number.isFinite(rawEventMs) && rawEventMs >= EARLIEST_VALID_RESET_MS ? rawEventMs : nowMs
  const tweetId =
    extractTweetId(event?.tweetId) ??
    extractTweetId(event?.guid) ??
    extractTweetId(event?.link) ??
    null
  const epochId =
    typeof event?.epochId === 'string' && event.epochId.trim()
      ? event.epochId.trim().slice(0, 128)
      : `gr-${tweetId || `${safeSource === 'local-confirm' ? 'local' : 'ext'}-${Math.round(resolvedEventAtMs / 1000)}`}`
  const guid =
    typeof event?.guid === 'string' && event.guid.trim()
      ? event.guid.trim().slice(0, 160)
      : `${safeSource === 'local-confirm' ? 'local-confirm' : 'ext'}-${Math.round(resolvedEventAtMs / 1000)}`
  const scope = event?.scope === 'paid' ? 'paid' : 'all'
  const title =
    typeof event?.title === 'string' && event.title.trim()
      ? event.title.trim().slice(0, 160)
      : safeSource === 'local-confirm'
        ? 'Gemini quota reset (local confirm)'
        : 'Gemini quota reset'
  const link = typeof event?.link === 'string' && isSafeResetFeedUrl(event.link) ? event.link.trim() : null
  const confirmedSet = new Set(Array.isArray(confirmedByAccountIds) ? confirmedByAccountIds : [])
  const pausedSet = new Set(Array.isArray(pausedAccountIds) ? pausedAccountIds : [])
  const aliases = sanitizeStringArray([guid, tweetId, ...(Array.isArray(event?.externalAliases) ? event.externalAliases : [])])
  const epochAccounts = {}
  const eventIso = new Date(resolvedEventAtMs).toISOString()
  const detectedIso = new Date(nowMs).toISOString()

  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account.id !== 'string') {
      continue
    }
    const id = account.id
    if (account.paused === true || pausedSet.has(id)) {
      epochAccounts[id] = { state: 'skipped_paused', attempts: 0, nextRetryAt: null, lastCheckedAt: null, observedUsedPct: null, note: null }
      continue
    }
    if (scope === 'paid' && isFreePlan(account.plan)) {
      epochAccounts[id] = { state: 'skipped_free', attempts: 0, nextRetryAt: null, lastCheckedAt: null, observedUsedPct: null, note: null }
      continue
    }
    if (confirmedSet.has(id)) {
      const weekly = findGeminiWeeklyWindow(account.windows)
      const observedUsedPct = weekly ? effectiveWindowUsedPct(weekly, nowMs, false) : null
      epochAccounts[id] = {
        state: 'reconciled',
        attempts: 1,
        nextRetryAt: null,
        lastCheckedAt: detectedIso,
        observedUsedPct,
        note: 'confirmed_source'
      }
      continue
    }
    if (account.hasCredential !== true && account.active !== true) {
      epochAccounts[id] = { state: 'unverified_no_cred', attempts: 0, nextRetryAt: null, lastCheckedAt: null, observedUsedPct: null, note: null }
      continue
    }
    const updatedAtMs = parseTimestampMs(account.updatedAt)
    const weekly = findGeminiWeeklyWindow(account.windows)
    const currUsedPct = weekly ? effectiveWindowUsedPct(weekly, nowMs, false) : null
    if (
      Number.isFinite(updatedAtMs) &&
      updatedAtMs >= resolvedEventAtMs + GLOBAL_RESET_PROPAGATION_GRACE_MS &&
      currUsedPct !== null &&
      currUsedPct <= SUDDEN_RESET_MAX_CURR_USED_PCT
    ) {
      epochAccounts[id] = {
        state: 'reconciled',
        attempts: 1,
        nextRetryAt: null,
        lastCheckedAt: new Date(updatedAtMs).toISOString(),
        observedUsedPct: currUsedPct,
        note: 'post_grace_low'
      }
      continue
    }
    epochAccounts[id] = { state: 'pending', attempts: 0, nextRetryAt: null, lastCheckedAt: null, observedUsedPct: null, note: null }
  }

  return {
    epochId,
    source: safeSource,
    detectedAt: detectedIso,
    eventAt: eventIso,
    obsWindowStartAt: normalizeIsoString(obsWindowStartAt) ?? eventIso,
    obsWindowEndAt: normalizeIsoString(obsWindowEndAt) ?? detectedIso,
    scope,
    guid,
    tweetId,
    title,
    link,
    externalAliases: aliases,
    confirmedByAccountIds: sanitizeStringArray(confirmedByAccountIds),
    notifiedAt: null,
    notificationClaimed: false,
    firstPassDoneAt: null,
    accounts: epochAccounts
  }
}

function matchesSingleEpoch(epoch, externalEvent, windowMs) {
  if (!epoch || typeof epoch !== 'object' || !externalEvent || typeof externalEvent !== 'object') {
    return false
  }
  const extGuid = typeof externalEvent.guid === 'string' && externalEvent.guid.trim() ? externalEvent.guid.trim() : null
  const extTweetId =
    extractTweetId(externalEvent.tweetId) ??
    extractTweetId(externalEvent.guid) ??
    extractTweetId(externalEvent.link) ??
    extractTweetId(externalEvent.sourceUrl) ??
    null
  const aliases = new Set(
    [epoch.guid, epoch.tweetId, ...(Array.isArray(epoch.externalAliases) ? epoch.externalAliases : [])].filter(Boolean)
  )
  if (extGuid && aliases.has(extGuid)) {
    return true
  }
  if (extTweetId && aliases.has(extTweetId)) {
    return true
  }
  if (epoch.tweetId && extTweetId && epoch.tweetId !== extTweetId) {
    return false
  }
  const extMs =
    typeof externalEvent.resetAtMs === 'number' && Number.isFinite(externalEvent.resetAtMs)
      ? externalEvent.resetAtMs
      : parseTimestampMs(externalEvent.pubDate ?? externalEvent.iso ?? externalEvent.timestamp)
  if (!Number.isFinite(extMs) || extMs < EARLIEST_VALID_RESET_MS) {
    return false
  }
  if (epoch.source !== 'local-confirm' && externalEvent.scope && epoch.scope && externalEvent.scope !== epoch.scope) {
    return false
  }
  const points = [
    parseTimestampMs(epoch.obsWindowStartAt),
    parseTimestampMs(epoch.obsWindowEndAt),
    parseTimestampMs(epoch.eventAt),
    parseTimestampMs(epoch.detectedAt)
  ].filter((ms) => Number.isFinite(ms) && ms >= EARLIEST_VALID_RESET_MS)
  if (points.length === 0) {
    return false
  }
  const startMs = Math.min(...points)
  const endMs = Math.max(...points)
  return extMs >= startMs - windowMs && extMs <= endMs + windowMs
}

/**
 * Match an incoming external global reset event against a single epoch or an array of epochs
 * (active + recent), using alias/tweetId matching or ±15m bidirectional observation window matching.
 * Never merges two distinct known tweet IDs. Returns the matched epoch object or null.
 */
export function matchExternalResetToEpoch(
  epochOrRecent,
  externalEvent,
  windowMs = GLOBAL_RESET_BIDIRECTIONAL_MATCH_WINDOW_MS
) {
  if (Array.isArray(epochOrRecent)) {
    for (const epoch of epochOrRecent) {
      if (matchesSingleEpoch(epoch, externalEvent, windowMs)) {
        return epoch
      }
    }
    return null
  }
  return matchesSingleEpoch(epochOrRecent, externalEvent, windowMs) ? epochOrRecent : null
}

/**
 * Merge metadata from a matching late external announcement into an existing epoch without
 * resetting notificationClaimed, firstPassDoneAt, or account reconciliation progress.
 */
export function mergeExternalMetadataIntoEpoch(epoch, externalEvent) {
  if (!epoch || typeof epoch !== 'object') {
    return epoch
  }
  if (!externalEvent || typeof externalEvent !== 'object') {
    return { ...epoch }
  }
  const extGuid = typeof externalEvent.guid === 'string' && externalEvent.guid.trim() ? externalEvent.guid.trim() : null
  const extTweetId =
    extractTweetId(externalEvent.tweetId) ??
    extractTweetId(externalEvent.guid) ??
    extractTweetId(externalEvent.link) ??
    extractTweetId(externalEvent.sourceUrl) ??
    null
  const extLink =
    typeof externalEvent.link === 'string' && isSafeResetFeedUrl(externalEvent.link)
      ? externalEvent.link.trim()
      : null
  const extTitle =
    typeof externalEvent.title === 'string' && externalEvent.title.trim()
      ? externalEvent.title.trim().slice(0, 160)
      : null
  const existingAliases = Array.isArray(epoch.externalAliases) ? epoch.externalAliases : []
  const externalAliases = sanitizeStringArray([epoch.guid, epoch.tweetId, ...existingAliases, extGuid, extTweetId])
  const shouldReplaceTitle =
    Boolean(extTitle) &&
    (!epoch.title || /^Gemini quota reset(?:\s*\(local confirm\))?$/i.test(epoch.title))
  return {
    ...epoch,
    tweetId: epoch.tweetId || extTweetId || null,
    link: epoch.link || extLink || null,
    title: shouldReplaceTitle ? extTitle : epoch.title,
    externalAliases
  }
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) {
    return null
  }
  const raw = typeof headerValue === 'number' ? String(headerValue) : typeof headerValue === 'string' ? headerValue.trim() : ''
  if (!raw) {
    return null
  }
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(24 * HOUR_MS, Math.round(seconds * 1000))
    }
    return null
  }
  const targetMs = Date.parse(raw)
  if (!Number.isFinite(targetMs)) {
    return null
  }
  return Math.min(24 * HOUR_MS, Math.max(0, Math.round(targetMs - nowMs)))
}

export function computePrimaryResetNextDelayMs({ consecutiveFailures = 0, retryAfterMs = null } = {}) {
  const failures =
    typeof consecutiveFailures === 'number' && Number.isFinite(consecutiveFailures) && consecutiveFailures > 0
      ? Math.floor(consecutiveFailures)
      : 0
  const baseMs =
    failures === 0
      ? DEFAULT_PRIMARY_RESET_POLL_MS
      : PRIMARY_RESET_BACKOFF_SCHEDULE_MS[Math.min(failures - 1, PRIMARY_RESET_BACKOFF_SCHEDULE_MS.length - 1)]
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(baseMs, Math.round(retryAfterMs))
  }
  return baseMs
}

export function computeSlowMirrorPollMs(primaryConsecutiveFailures = 0) {
  return Number(primaryConsecutiveFailures) >= 2
    ? DEFAULT_SLOW_RESET_DEGRADED_POLL_MS
    : DEFAULT_SLOW_RESET_POLL_MS
}

function parseCurlHeaderDump(rawOutput) {
  const text = typeof rawOutput === 'string' ? rawOutput : ''
  let offset = 0
  let lastStatus = 0
  let lastHeaders = {}
  while (offset < text.length) {
    const sepIndex = text.indexOf('\r\n\r\n', offset)
    const lfSepIndex = text.indexOf('\n\n', offset)
    let endIdx = -1
    let sepLen = 0
    if (sepIndex !== -1 && (lfSepIndex === -1 || sepIndex <= lfSepIndex)) {
      endIdx = sepIndex
      sepLen = 4
    } else if (lfSepIndex !== -1) {
      endIdx = lfSepIndex
      sepLen = 2
    } else {
      break
    }
    const block = text.slice(offset, endIdx)
    if (!/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(block)) {
      break
    }
    const lines = block.split(/\r?\n/)
    const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(lines[0] ?? '')
    const status = statusMatch ? Number(statusMatch[1]) : 0
    const headers = {}
    for (let i = 1; i < lines.length; i += 1) {
      const colonIdx = lines[i].indexOf(':')
      if (colonIdx <= 0) {
        continue
      }
      const key = lines[i].slice(0, colonIdx).trim().toLowerCase()
      const val = lines[i].slice(colonIdx + 1).trim()
      if (key) {
        headers[key] = val
      }
    }
    lastStatus = status
    lastHeaders = headers
    offset = endIdx + sepLen
    const isProxyTunnelHeader = /^HTTP\/\d(?:\.\d)?\s+200\s+connection\s+established\b/i.test(lines[0] ?? '')
    const hasNextHeaderBlock = /^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(text.slice(offset))
    // Continue consuming subsequent response header blocks (1xx, proxy tunnel 200, 3xx redirects, or chained HTTP status blocks).
    if (
      !isProxyTunnelHeader &&
      !(status >= 100 && status < 200) &&
      !(status >= 300 && status < 400 && headers.location) &&
      !hasNextHeaderBlock
    ) {
      break
    }
  }
  return { status: lastStatus, headers: lastHeaders, body: text.slice(offset) }
}

/**
 * Fetch a reset feed URL with conditional HTTP headers (If-None-Match / If-Modified-Since).
 * Returns `{ status, notModified, etag, lastModified, retryAfterMs, body }`.
 * Uses an explicitly injected `fetch` directly; otherwise uses curl (respecting proxy env) with fetch fallback.
 */
export async function fetchResetFeedConditional(url, options = {}) {
  const trimmed = typeof url === 'string' ? url.trim() : ''
  if (!isSafeResetFeedUrl(trimmed)) {
    const error = new Error('Reset feed URL must be a valid public HTTPS URL.')
    error.kind = 'invalid_feed_url'
    throw error
  }
  const etag = typeof options.etag === 'string' && options.etag.trim() ? options.etag.trim() : null
  const lastModified =
    typeof options.lastModified === 'string' && options.lastModified.trim() ? options.lastModified.trim() : null
  const env = options.env ?? process.env
  const exec = options.exec ?? execFile
  const hasInjectedFetch = typeof options.fetch === 'function'
  const fetchImpl = hasInjectedFetch
    ? options.fetch
    : typeof globalThis.fetch === 'function'
      ? globalThis.fetch
      : null
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : RESET_FEED_TIMEOUT_MS
  const headers = { 'User-Agent': 'orca-antigravity-usage/1.8' }
  if (etag) {
    headers['If-None-Match'] = etag
  }
  if (lastModified) {
    headers['If-Modified-Since'] = lastModified
  }

  const doFetch = async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    try {
      const res = await fetchImpl(trimmed, { headers, signal: controller.signal })
      const getHeader = (name) => {
        if (!res?.headers) return null
        if (typeof res.headers.get === 'function') {
          return res.headers.get(name)
        }
        const target = name.toLowerCase()
        for (const [k, v] of Object.entries(res.headers)) {
          if (k.toLowerCase() === target) return v
        }
        return null
      }
      const status = typeof res.status === 'number' ? res.status : res.ok ? 200 : 500
      const respEtag = getHeader('etag') || etag
      const respLastModified = getHeader('last-modified') || lastModified
      const retryAfterMs = parseRetryAfterMs(getHeader('retry-after'), nowMs)
      if (status === 304) {
        return {
          status: 304,
          notModified: true,
          etag: respEtag,
          lastModified: respLastModified,
          retryAfterMs: null,
          body: ''
        }
      }
      if (status < 200 || status >= 400) {
        const error = new Error(`HTTP ${status}`)
        error.kind = 'reset_feed_error'
        error.status = status
        error.retryAfterMs = retryAfterMs
        throw error
      }
      const body = typeof res.text === 'function' ? await res.text() : ''
      return {
        status,
        notModified: false,
        etag: respEtag,
        lastModified: respLastModified,
        retryAfterMs,
        body
      }
    } finally {
      clearTimeout(timer)
    }
  }

  if (hasInjectedFetch) {
    return doFetch()
  }

  const curlArgs = [
    '-sS',
    '-L',
    '-D',
    '-',
    '--max-time',
    String(Math.ceil(timeoutMs / 1000)),
    '--max-filesize',
    String(RESET_FEED_MAX_BYTES),
    '-A',
    headers['User-Agent']
  ]
  if (etag) {
    curlArgs.push('-H', `If-None-Match: ${etag}`)
  }
  if (lastModified) {
    curlArgs.push('-H', `If-Modified-Since: ${lastModified}`)
  }
  curlArgs.push(trimmed)

  try {
    const rawOut = await new Promise((resolve, reject) => {
      exec(
        'curl',
        curlArgs,
        {
          timeout: timeoutMs + 2_000,
          maxBuffer: RESET_FEED_MAX_BYTES + 32 * 1024,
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
    const parsed = parseCurlHeaderDump(rawOut)
    const status = parsed.status || 200
    const respEtag = parsed.headers.etag || etag
    const respLastModified = parsed.headers['last-modified'] || lastModified
    const retryAfterMs = parseRetryAfterMs(parsed.headers['retry-after'], nowMs)
    if (status === 304) {
      return {
        status: 304,
        notModified: true,
        etag: respEtag,
        lastModified: respLastModified,
        retryAfterMs: null,
        body: ''
      }
    }
    if (status < 200 || status >= 400) {
      const error = new Error(`HTTP ${status}`)
      error.kind = 'reset_feed_error'
      error.status = status
      error.retryAfterMs = retryAfterMs
      throw error
    }
    return {
      status,
      notModified: false,
      etag: respEtag,
      lastModified: respLastModified,
      retryAfterMs,
      body: parsed.body
    }
  } catch (error) {
    if (error && error.kind === 'reset_feed_error') {
      throw error
    }
    if (error && error.code === 'ENOENT' && fetchImpl) {
      return doFetch()
    }
    const wrapped = new Error(`Failed to fetch global reset feed: ${error instanceof Error ? error.message : 'network error'}`)
    wrapped.kind = 'reset_feed_error'
    throw wrapped
  }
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
  if (!force && isSameGlobalResetEvent(cache.lastGlobalReset, resetEvent)) {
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

/**
 * Compute local end-of-day expiry bounds for non-auto-renewing accounts.
 * Auto-renewing accounts (`autoRenew === true`) ignore `expiresAt` because billing dates do not reset
 * weekly quota or terminate access (and ledger dates may lag auto-renewal).
 * Non-auto-renewing accounts reach nominal expiry at end of day on `expiresAt` (`nominalEndMs`), then
 * enter a 48-hour post-expiry probe window until `hardDeathMs = nominalEndMs + graceDays * 24h`.
 */
export function accountExpiryBounds(account, graceDays = EXPIRY_GRACE_DAYS) {
  if (account?.autoRenew === true) {
    return { nominalEndMs: null, hardDeathMs: null }
  }
  const expiresAt = typeof account?.expiresAt === 'string' ? account.expiresAt.trim() : ''
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiresAt)
  if (!match) {
    return { nominalEndMs: null, hardDeathMs: null }
  }
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  const day = Number(match[3])
  const nominalEndMs = new Date(year, monthIndex, day, 23, 59, 59, 999).getTime()
  const safeGraceDays = typeof graceDays === 'number' && Number.isFinite(graceDays) && graceDays >= 0 ? graceDays : EXPIRY_GRACE_DAYS
  const hardDeathMs = nominalEndMs + safeGraceDays * 24 * HOUR_MS
  if (!Number.isFinite(nominalEndMs) || !Number.isFinite(hardDeathMs)) {
    return { nominalEndMs: null, hardDeathMs: null }
  }
  return { nominalEndMs, hardDeathMs }
}

export function sanitizeExpiryProbe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const status = raw.status === 'alive' || raw.status === 'blocked' ? raw.status : null
  if (!status) {
    return null
  }
  const probedAt = normalizeIsoString(raw.probedAt)
  if (!probedAt) {
    return null
  }
  const nominalEndMs =
    typeof raw.nominalEndMs === 'number' && Number.isFinite(raw.nominalEndMs) && raw.nominalEndMs > 0
      ? raw.nominalEndMs
      : null
  const identity =
    typeof raw.identity === 'string' && raw.identity.trim()
      ? raw.identity.trim().slice(0, 320)
      : null
  const errorKind =
    typeof raw.errorKind === 'string' && raw.errorKind.trim()
      ? raw.errorKind.trim().slice(0, 64)
      : null
  return { probedAt, nominalEndMs, status, identity, errorKind }
}

export function isAccountInExpiryProbeWindow(account, nowMs = Date.now()) {
  const { nominalEndMs, hardDeathMs } = accountExpiryBounds(account)
  return nominalEndMs !== null && hardDeathMs !== null && nowMs > nominalEndMs && nowMs <= hardDeathMs
}

export function isAccountExpiryProbeVerified(account, nowMs = Date.now()) {
  if (!isAccountInExpiryProbeWindow(account, nowMs)) {
    return false
  }
  if (isCachedSwitchBlocked(account)) {
    return false
  }
  if (!Array.isArray(account?.windows) || account.windows.length === 0) {
    return false
  }
  const probe = account?.expiryProbe
  if (!probe || typeof probe !== 'object' || probe.status !== 'alive') {
    return false
  }
  const { nominalEndMs } = accountExpiryBounds(account)
  if (nominalEndMs === null) {
    return false
  }
  const probedAtMs = parseTimestampMs(probe.probedAt)
  if (!Number.isFinite(probedAtMs) || probedAtMs <= nominalEndMs) {
    return false
  }
  if (probe.nominalEndMs !== null && probe.nominalEndMs !== undefined) {
    if (typeof probe.nominalEndMs !== 'number' || !Number.isFinite(probe.nominalEndMs) || probe.nominalEndMs !== nominalEndMs) {
      return false
    }
  }
  const probeIdentity = normalizeIdentityToken(probe.identity)
  if (probeIdentity) {
    const accountEmail = normalizeIdentityToken(account?.email)
    const accountSubject = normalizeIdentityToken(account?.subject)
    if (accountEmail || accountSubject) {
      if (probeIdentity !== accountEmail && probeIdentity !== accountSubject) {
        return false
      }
    }
  }
  return true
}

export function isAccountExpired(account, nowMs = Date.now()) {
  const { hardDeathMs } = accountExpiryBounds(account)
  return hardDeathMs !== null && nowMs > hardDeathMs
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

function summarizeBucketWindows(windows, predicate, nowMs, isCached) {
  let fiveHourUsedPct = null
  let weeklyUsedPct = null
  let maxUsedPct = null
  for (const window of Array.isArray(windows) ? windows : []) {
    if (!predicate(window)) {
      continue
    }
    const eff = effectiveWindowUsedPct(window, nowMs, isCached)
    if (eff === null) {
      continue
    }
    maxUsedPct = maxUsedPct === null ? eff : Math.max(maxUsedPct, eff)
    if (window.window === '5h') {
      fiveHourUsedPct = fiveHourUsedPct === null ? eff : Math.max(fiveHourUsedPct, eff)
    } else if (window.window === 'weekly') {
      weeklyUsedPct = weeklyUsedPct === null ? eff : Math.max(weeklyUsedPct, eff)
    }
  }
  return { fiveHourUsedPct, weeklyUsedPct, maxUsedPct }
}

/**
 * Evaluate whether windows breach separate 5-hour and weekly thresholds under the chosen strategy.
 * In normal mode both thresholds equal `autoSwitchThresholdPercent` (default 98%).
 * In burst mode defaults are `fiveHourThresholdPct = 90`, `weeklyThresholdPct = 95`.
 */
export function evaluateWindowThresholds(windows, strategy = DEFAULT_AUTO_SWITCH_STRATEGY, options = {}) {
  const mode = normalizeAutoSwitchStrategy(strategy)
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const isCached = options.isCached === true
  const fiveHourThresholdPct =
    typeof options.fiveHourThresholdPct === 'number' && Number.isFinite(options.fiveHourThresholdPct)
      ? Math.min(100, Math.max(1, Math.round(options.fiveHourThresholdPct)))
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const weeklyThresholdPct =
    typeof options.weeklyThresholdPct === 'number' && Number.isFinite(options.weeklyThresholdPct)
      ? Math.min(100, Math.max(1, Math.round(options.weeklyThresholdPct)))
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT

  const gemini = summarizeBucketWindows(windows, isGeminiWindow, nowMs, isCached)
  const opus = summarizeBucketWindows(windows, isThirdPartyWindow, nowMs, isCached)

  const candidates = []
  const pushBucket = (bucketName, summary) => {
    if (summary.fiveHourUsedPct !== null && summary.fiveHourUsedPct >= fiveHourThresholdPct) {
      candidates.push({
        bucket: bucketName,
        window: '5h',
        usedPct: summary.fiveHourUsedPct,
        thresholdPct: fiveHourThresholdPct,
        excessPct: summary.fiveHourUsedPct - fiveHourThresholdPct
      })
    }
    if (summary.weeklyUsedPct !== null && summary.weeklyUsedPct >= weeklyThresholdPct) {
      candidates.push({
        bucket: bucketName,
        window: 'weekly',
        usedPct: summary.weeklyUsedPct,
        thresholdPct: weeklyThresholdPct,
        excessPct: summary.weeklyUsedPct - weeklyThresholdPct
      })
    }
    if (
      summary.fiveHourUsedPct === null &&
      summary.weeklyUsedPct === null &&
      summary.maxUsedPct !== null &&
      summary.maxUsedPct >= weeklyThresholdPct
    ) {
      candidates.push({
        bucket: bucketName,
        window: 'weekly',
        usedPct: summary.maxUsedPct,
        thresholdPct: weeklyThresholdPct,
        excessPct: summary.maxUsedPct - weeklyThresholdPct
      })
    }
  }

  if (mode === 'gemini' || mode === 'either') {
    pushBucket('gemini', gemini)
  }
  if (mode === 'opus' || mode === 'either') {
    pushBucket('opus', opus)
  }
  candidates.sort((a, b) => {
    if (a.excessPct !== b.excessPct) return b.excessPct - a.excessPct
    if (a.window !== b.window) return a.window === '5h' ? -1 : 1
    return a.bucket === 'gemini' ? -1 : 1
  })

  const hasQuota =
    mode === 'opus'
      ? opus.maxUsedPct !== null
      : mode === 'either'
        ? gemini.maxUsedPct !== null || opus.maxUsedPct !== null
        : gemini.maxUsedPct !== null
  const top = candidates[0] ?? null
  return {
    strategy: mode,
    hasQuota,
    triggered: top !== null,
    triggerBucket: top?.bucket ?? (mode === 'opus' ? 'opus' : 'gemini'),
    triggerWindow: top?.window ?? null,
    triggerUsedPct: top?.usedPct ?? null,
    triggerThresholdPct: top?.thresholdPct ?? null,
    fiveHourThresholdPct,
    weeklyThresholdPct,
    gemini,
    opus
  }
}

function headroomBelowThresholds(headroom, { maxUsedPct, fiveHourMaxUsedPct, weeklyMaxUsedPct }) {
  if (!headroom?.known || headroom.remainingPct <= 0) {
    return false
  }
  const hasFiveHourCap = typeof fiveHourMaxUsedPct === 'number' && Number.isFinite(fiveHourMaxUsedPct)
  const hasWeeklyCap = typeof weeklyMaxUsedPct === 'number' && Number.isFinite(weeklyMaxUsedPct)
  if (hasFiveHourCap && headroom.fiveHourUsedPct !== null && headroom.fiveHourUsedPct >= fiveHourMaxUsedPct) {
    return false
  }
  if (
    hasWeeklyCap &&
    headroom.weeklyRemainingPct !== null &&
    100 - headroom.weeklyRemainingPct >= weeklyMaxUsedPct
  ) {
    return false
  }
  if (!hasFiveHourCap && !hasWeeklyCap) {
    return headroom.maxUsedPct < maxUsedPct
  }
  if (headroom.fiveHourUsedPct === null && headroom.weeklyRemainingPct === null) {
    return headroom.maxUsedPct < maxUsedPct
  }
  return headroom.maxUsedPct < maxUsedPct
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
  const { nominalEndMs, hardDeathMs } = accountExpiryBounds(account)
  if (nominalEndMs === null || hardDeathMs === null || nowMs > hardDeathMs) {
    return null
  }
  // Use nominal end-of-day as the EDF deadline so accounts drain before nominal expiry,
  // and verified-alive accounts inside the 48h post-expiry probe window (nominalEndMs < nowMs)
  // naturally sort ahead of every non-expired account.
  return nominalEndMs
}

/**
 * Evaluate a cached account's usable headroom and EDF (Earliest Deadline First) schedule.
 * Usable remaining is the bottleneck across active windows in the group: `100 - max(usedPct)`.
 * `dueAtMs` is `min(weeklyResetAtMs ?? now + 7d, nominalEndMs)` while `nowMs <= hardDeathMs`
 * (`hardDeathMs = nominalEndMs + 48h`, ignored when `autoRenew === true`). 5h-only accounts without a weekly window use `now + 7d` so
 * they never preempt weekly accounts every 5 hours.
 * Cached weekly 0% readings with a valid `updatedAt` (or passed/global reset) remain EDF-eligible so idle backups
 * and post-reset accounts are not skipped behind later-deadline accounts; `staleZero` only breaks ties within the
 * same deadline hour bucket in favor of fresher readings.
 */
function windowGroupSwitchHeadroom(windows, predicate, nowMs = Date.now(), updatedAt = null, account = null) {
  const updatedAtMs =
    typeof updatedAt === 'number' ? updatedAt : typeof updatedAt === 'string' ? Date.parse(updatedAt) : Number.NaN
  const hasKnownUpdatedAt = Number.isFinite(updatedAtMs)
  const fresh = readingIsFresh(updatedAtMs, nowMs)
  const matchingWindows = (Array.isArray(windows) ? windows : []).filter((window) => predicate(window))
  if (matchingWindows.length === 0) {
    return {
      hasGroup: false,
      known: false,
      staleZero: false,
      maxUsedPct: null,
      remainingPct: 0,
      weeklyRemainingPct: null,
      fiveHourRemainingPct: null,
      fiveHourUsedPct: null,
      weeklyResetAtMs: null,
      fiveHourResetAtMs: null,
      expiryAtMs: null,
      dueAtMs: null,
      isExpiryDriven: false,
      inExpiryProbeWindow: false,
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
  let staleWeeklyZero = false
  let staleFiveHourZero = false

  for (const window of matchingWindows) {
    const eff = effectiveWindowUsedPct(window, nowMs, true)
    if (eff === null) {
      continue
    }
    const hasGlobalReset = typeof window?.globalResetAt === 'string' && window.globalResetAt.length > 0
    const resetTs = window?.resetsAt ? Date.parse(window.resetsAt) : Number.NaN
    const hasValidReset = Number.isFinite(resetTs) && resetTs >= Date.UTC(2000, 0, 1)
    const resetPassed = hasValidReset && resetTs <= nowMs
    const resetFresh = resetPassed && readingIsFresh(resetTs, nowMs)
    const futureReset = hasValidReset && resetTs > nowMs ? resetTs : null

    if (window.window === 'weekly') {
      if (!hasKnownUpdatedAt && !hasGlobalReset && !resetPassed && eff === 0) {
        hasUnknownWeekly = true
        continue
      }
      if (!fresh && !hasGlobalReset && !resetFresh && eff === 0) {
        staleWeeklyZero = true
      }
      weeklyUsedPct = weeklyUsedPct === null ? eff : Math.max(weeklyUsedPct, eff)
      maxUsedPct = maxUsedPct === null ? eff : Math.max(maxUsedPct, eff)
      if (futureReset !== null && (weeklyResetAtMs === null || futureReset < weeklyResetAtMs)) {
        weeklyResetAtMs = futureReset
      }
      continue
    }

    if (fresh || hasGlobalReset || resetPassed || eff > 0 || hasKnownUpdatedAt) {
      if (window.window === '5h') {
        if (!fresh && !hasGlobalReset && !resetPassed && eff === 0) {
          staleFiveHourZero = true
        }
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
      staleZero: false,
      maxUsedPct: null,
      remainingPct: 0,
      weeklyRemainingPct: null,
      fiveHourRemainingPct: null,
      fiveHourUsedPct: null,
      weeklyResetAtMs: null,
      fiveHourResetAtMs: null,
      expiryAtMs: null,
      dueAtMs: null,
      isExpiryDriven: false,
      inExpiryProbeWindow: false,
      pacePerHour: 0,
      rateCapLow: false
    }
  }

  const remainingPct = Math.min(100, Math.max(0, 100 - maxUsedPct))
  const weeklyRemainingPct = weeklyUsedPct === null ? null : Math.min(100, Math.max(0, 100 - weeklyUsedPct))
  const fiveHourRemainingPct = fiveHourUsedPct === null ? null : Math.min(100, Math.max(0, 100 - fiveHourUsedPct))
  const expiryAtMs = accountExpiryAtMs(account, nowMs)

  // Pure EDF deadline: min(weeklyResetAtMs ?? now + 7d, hardDeathMs).
  // 5h-only accounts have no weekly expiry pressure, so they also default to now + 7d (bounded by expiryAtMs).
  const weeklyDueAtMs = weeklyResetAtMs ?? nowMs + WEEK_WINDOW_SPAN_MS
  const dueAtMs = expiryAtMs !== null && expiryAtMs < weeklyDueAtMs ? expiryAtMs : weeklyDueAtMs
  const isExpiryDriven = expiryAtMs !== null && expiryAtMs <= weeklyDueAtMs
  const budgetRemaining = weeklyRemainingPct ?? fiveHourRemainingPct ?? remainingPct
  const hoursUntilDue = Math.max(MIN_PACE_WINDOW_HOURS, (dueAtMs - nowMs) / HOUR_MS)
  const pacePerHour = budgetRemaining / hoursUntilDue

  return {
    hasGroup: true,
    known: true,
    staleZero: staleWeeklyZero || (weeklyUsedPct === null && staleFiveHourZero),
    maxUsedPct,
    remainingPct,
    weeklyRemainingPct,
    fiveHourRemainingPct,
    fiveHourUsedPct,
    weeklyResetAtMs,
    fiveHourResetAtMs,
    expiryAtMs,
    dueAtMs,
    isExpiryDriven,
    inExpiryProbeWindow: isAccountInExpiryProbeWindow(account, nowMs),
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
      const earliestDue = gemini.dueAtMs <= opus.dueAtMs ? gemini : opus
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
      const weeklyResetAtMs =
        gemini.weeklyResetAtMs !== null && opus.weeklyResetAtMs !== null
          ? Math.min(gemini.weeklyResetAtMs, opus.weeklyResetAtMs)
          : gemini.weeklyResetAtMs ?? opus.weeklyResetAtMs
      const fiveHourResetAtMs =
        gemini.fiveHourResetAtMs !== null && opus.fiveHourResetAtMs !== null
          ? Math.min(gemini.fiveHourResetAtMs, opus.fiveHourResetAtMs)
          : gemini.fiveHourResetAtMs ?? opus.fiveHourResetAtMs
      return {
        hasGroup: true,
        known: true,
        staleZero: gemini.staleZero === true || opus.staleZero === true,
        maxUsedPct,
        remainingPct,
        weeklyRemainingPct,
        fiveHourRemainingPct,
        fiveHourUsedPct:
          gemini.fiveHourUsedPct !== null && opus.fiveHourUsedPct !== null
            ? Math.max(gemini.fiveHourUsedPct, opus.fiveHourUsedPct)
            : gemini.fiveHourUsedPct ?? opus.fiveHourUsedPct,
        weeklyResetAtMs,
        fiveHourResetAtMs,
        expiryAtMs: gemini.expiryAtMs ?? opus.expiryAtMs,
        dueAtMs: earliestDue.dueAtMs,
        isExpiryDriven: earliestDue.isExpiryDriven,
        inExpiryProbeWindow: gemini.inExpiryProbeWindow === true || opus.inExpiryProbeWindow === true,
        pacePerHour: Math.max(gemini.pacePerHour, opus.pacePerHour),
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

function buildSwitchScore(account, headroom, { hasQuota, tier }) {
  const updatedTs = account?.updatedAt ? Date.parse(account.updatedAt) || 0 : 0
  if (!hasQuota || !headroom?.known) {
    return {
      account,
      hasQuota: false,
      tier,
      staleZero: false,
      pacePerHour: -1,
      weeklyResetAtMs: null,
      fiveHourResetAtMs: null,
      expiryAtMs: null,
      dueAtMs: null,
      isExpiryDriven: false,
      inExpiryProbeWindow: false,
      geminiRemaining: -1,
      weeklyRemaining: -1,
      geminiUsedPct: null,
      updatedTs
    }
  }
  return {
    account,
    hasQuota: true,
    tier,
    staleZero: headroom.staleZero === true,
    pacePerHour: headroom.pacePerHour,
    weeklyResetAtMs: headroom.weeklyResetAtMs,
    fiveHourResetAtMs: headroom.fiveHourResetAtMs,
    expiryAtMs: headroom.expiryAtMs,
    dueAtMs: headroom.dueAtMs,
    isExpiryDriven: headroom.isExpiryDriven === true,
    inExpiryProbeWindow: headroom.inExpiryProbeWindow === true,
    geminiRemaining: headroom.remainingPct,
    weeklyRemaining: headroom.weeklyRemainingPct ?? headroom.remainingPct,
    geminiUsedPct: headroom.maxUsedPct,
    updatedTs
  }
}

export function compareSwitchScores(a, b) {
  if (a.hasQuota !== b.hasQuota) return Number(b.hasQuota) - Number(a.hasQuota)
  if (a.tier !== b.tier) return a.tier - b.tier
  if (a.tier === 0) {
    const dueCmp = compareOptionalHourBucket(a.dueAtMs, b.dueAtMs)
    if (dueCmp !== 0) return dueCmp
    if (a.isExpiryDriven !== b.isExpiryDriven) return Number(b.isExpiryDriven) - Number(a.isExpiryDriven)
    const expiryCmp = compareOptionalHourBucket(a.expiryAtMs, b.expiryAtMs)
    if (expiryCmp !== 0) return expiryCmp
    if (a.staleZero !== b.staleZero) return Number(a.staleZero) - Number(b.staleZero)
    if (a.geminiRemaining !== b.geminiRemaining) return b.geminiRemaining - a.geminiRemaining
    if (a.weeklyRemaining !== b.weeklyRemaining) return b.weeklyRemaining - a.weeklyRemaining
    const fiveHourCmp = compareOptionalHourBucket(a.fiveHourResetAtMs, b.fiveHourResetAtMs)
    if (fiveHourCmp !== 0) return fiveHourCmp
    return b.updatedTs - a.updatedTs
  }
  if (a.geminiRemaining !== b.geminiRemaining) return b.geminiRemaining - a.geminiRemaining
  if (a.weeklyRemaining !== b.weeklyRemaining) return b.weeklyRemaining - a.weeklyRemaining
  return b.updatedTs - a.updatedTs
}

/**
 * Select the best eligible Orca Antigravity account from the switch pool using pure EDF
 * (Earliest Deadline First) with 5h rate-cap tier protection:
 * 1. Exclude accounts at/above `maxUsedPct` (default 98%), 0% remaining, excluded, past the 48h post-expiry
 *    probe window (`autoRenew` ignored), unverified inside the 48h probe window (must be probed after
 *    `nominalEndMs` first), or blocked.
 * 2. Tier 0 (5h rate cap < 90%; weekly 90-97% stays Tier 0 so expiring weekly budget is drained)
 *    goes ahead of Tier 1 (5h rate cap 90-97%).
 * 3. Inside Tier 0, sort strictly by earliest effective deadline `dueAtMs = min(weeklyReset ?? now+7d, nominalEndMs)`
 *    bucketed to the hour (verified-alive 48h post-expiry accounts have `nominalEndMs < now`, so they win immediately).
 *    Ties break by expiry-driven deadline first, then earliest plan expiry, then highest usable remaining,
 *    then highest weekly remaining, then earliest 5h reset, then newest reading.
 * 4. Inside Tier 1, prefer highest usable remaining.
 */
export function selectBestSwitchCandidate(accounts = [], options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const strategy = normalizeAutoSwitchStrategy(options.strategy)
  const maxUsedPct =
    typeof options.maxUsedPct === 'number' && Number.isFinite(options.maxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.maxUsedPct)))
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const fiveHourMaxUsedPct =
    typeof options.fiveHourMaxUsedPct === 'number' && Number.isFinite(options.fiveHourMaxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.fiveHourMaxUsedPct)))
      : null
  const weeklyMaxUsedPct =
    typeof options.weeklyMaxUsedPct === 'number' && Number.isFinite(options.weeklyMaxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.weeklyMaxUsedPct)))
      : null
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
    if (isAccountInExpiryProbeWindow(account, nowMs) && !isAccountExpiryProbeVerified(account, nowMs)) {
      continue
    }
    if (account.pendingVerify === true || (Array.isArray(account.windows) && account.windows.some((w) => w?.pendingVerify === true))) {
      continue
    }
    const headroom = strategySwitchHeadroom(account.windows, strategy, nowMs, account.updatedAt, account)
    if (headroom.known) {
      if (headroomBelowThresholds(headroom, { maxUsedPct, fiveHourMaxUsedPct, weeklyMaxUsedPct })) {
        scored.push(buildSwitchScore(account, headroom, { hasQuota: true, tier: headroom.rateCapLow ? 1 : 0 }))
      }
    } else if (allowUnread && !headroom.hasGroup) {
      scored.push(buildSwitchScore(account, headroom, { hasQuota: false, tier: 2 }))
    }
  }

  scored.sort(compareSwitchScores)

  if (scored.length === 0) {
    return {
      candidate: null,
      eligibleCount: 0,
      strategy,
      tier: null,
      usedPct: null,
      remainingPct: null,
      geminiUsedPct: null,
      geminiRemainingPct: null,
      balancePct: null,
      pacePerHour: null,
      dueAt: null,
      dueAtMs: null,
      isExpiryDriven: false,
      inExpiryProbeWindow: false
    }
  }
  const top = scored[0]
  const remaining = top.hasQuota ? top.geminiRemaining : null
  return {
    candidate: top.account,
    eligibleCount: scored.length,
    strategy,
    tier: top.tier,
    usedPct: top.geminiUsedPct,
    remainingPct: remaining,
    geminiUsedPct: top.geminiUsedPct,
    geminiRemainingPct: remaining,
    balancePct: remaining,
    pacePerHour: top.hasQuota ? Number(top.pacePerHour.toFixed(3)) : null,
    dueAt: top.hasQuota && Number.isFinite(top.dueAtMs) ? new Date(top.dueAtMs).toISOString() : null,
    dueAtMs: top.hasQuota && Number.isFinite(top.dueAtMs) ? top.dueAtMs : null,
    isExpiryDriven: top.isExpiryDriven === true,
    inExpiryProbeWindow: top.inExpiryProbeWindow === true
  }
}

function classifyDisplayAccount(account, { nowMs, strategy, maxUsedPct, fiveHourMaxUsedPct, weeklyMaxUsedPct }) {
  const hasData = Boolean(Array.isArray(account?.windows) && account.windows.length > 0)
  const hasCredential = account?.hasCredential === true
  if (account?.active === true) {
    return { group: 0, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, null, { hasQuota: false, tier: 0 }) }
  }
  if (isCachedSwitchBlocked(account)) {
    return { group: 8, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, null, { hasQuota: false, tier: 9 }) }
  }
  if (isAccountExpired(account, nowMs)) {
    return { group: 7, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, null, { hasQuota: false, tier: 8 }) }
  }
  if (isAccountInExpiryProbeWindow(account, nowMs) && !isAccountExpiryProbeVerified(account, nowMs)) {
    if (account?.origin === 'local' || account?.inSwitchPool === false) {
      return { group: 7, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, null, { hasQuota: false, tier: 8 }) }
    }
    return { group: 4, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, null, { hasQuota: false, tier: 2 }) }
  }
  const headroom = strategySwitchHeadroom(account?.windows, strategy, nowMs, account?.updatedAt, account)
  if (account?.origin === 'local' || account?.inSwitchPool === false) {
    const poolSubRank = account?.origin === 'local' ? 2 : account?.paused === true ? 1 : 0
    const score = headroom.known
      ? buildSwitchScore(account, headroom, { hasQuota: true, tier: headroom.rateCapLow ? 1 : 0 })
      : buildSwitchScore(account, headroom, { hasQuota: false, tier: 2 })
    return { group: 6, poolSubRank, hasData, hasCredential, score }
  }
  if (headroom.known) {
    if (headroomBelowThresholds(headroom, { maxUsedPct, fiveHourMaxUsedPct, weeklyMaxUsedPct })) {
      const tier = headroom.rateCapLow ? 1 : 0
      return {
        group: tier === 0 ? 1 : 2,
        poolSubRank: 0,
        hasData,
        hasCredential,
        score: buildSwitchScore(account, headroom, { hasQuota: true, tier })
      }
    }
    return {
      group: 5,
      poolSubRank: 0,
      hasData,
      hasCredential,
      score: buildSwitchScore(account, headroom, { hasQuota: true, tier: 3 })
    }
  }
  if (!headroom.hasGroup) {
    return { group: 3, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, headroom, { hasQuota: false, tier: 2 }) }
  }
  return { group: 4, poolSubRank: 0, hasData, hasCredential, score: buildSwitchScore(account, headroom, { hasQuota: false, tier: 2 }) }
}

/**
 * Sort accounts for sidebar and CLI display:
 * 0. Active account first
 * 1. Eligible switch-pool Tier 0 (5h < 90%, quota < threshold) in exact auto-switch EDF order
 * 2. Eligible switch-pool Tier 1 (5h 90-97%, quota < threshold) in exact Tier 1 order
 * 3. Eligible unread switch-pool accounts (no quota group yet)
 * 4. Unknown/stale-quota switch-pool accounts (needing refresh)
 * 5. Exhausted switch-pool accounts (soonest due/reset first)
 * 6. Out-of-pool healthy accounts (manually excluded → paused → local-only)
 * 7. Expired non-auto-renewing accounts (past the 48h post-expiry probe window)
 * 8. Blocked / unavailable accounts (signed_out, tos_disabled, no_quota, region/verification/ineligible)
 */
export function sortAccountsForDisplay(accounts = [], options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const strategy = normalizeAutoSwitchStrategy(options.strategy)
  const maxUsedPct =
    typeof options.maxUsedPct === 'number' && Number.isFinite(options.maxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.maxUsedPct)))
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const fiveHourMaxUsedPct =
    typeof options.fiveHourMaxUsedPct === 'number' && Number.isFinite(options.fiveHourMaxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.fiveHourMaxUsedPct)))
      : null
  const weeklyMaxUsedPct =
    typeof options.weeklyMaxUsedPct === 'number' && Number.isFinite(options.weeklyMaxUsedPct)
      ? Math.min(100, Math.max(1, Math.round(options.weeklyMaxUsedPct)))
      : null

  const classified = (Array.isArray(accounts) ? accounts : []).map((account) => ({
    account,
    ...classifyDisplayAccount(account, { nowMs, strategy, maxUsedPct, fiveHourMaxUsedPct, weeklyMaxUsedPct })
  }))

  classified.sort((a, b) => {
    if (a.group !== b.group) return a.group - b.group
    if (a.group === 1 || a.group === 2) {
      return compareSwitchScores(a.score, b.score)
    }
    if (a.group === 3 || a.group === 4) {
      if (a.hasCredential !== b.hasCredential) return Number(b.hasCredential) - Number(a.hasCredential)
      return b.score.updatedTs - a.score.updatedTs
    }
    if (a.group === 5) {
      const dueCmp = compareOptionalHourBucket(a.score.dueAtMs, b.score.dueAtMs)
      if (dueCmp !== 0) return dueCmp
      if (a.score.geminiRemaining !== b.score.geminiRemaining) return b.score.geminiRemaining - a.score.geminiRemaining
      const fiveHourCmp = compareOptionalHourBucket(a.score.fiveHourResetAtMs, b.score.fiveHourResetAtMs)
      if (fiveHourCmp !== 0) return fiveHourCmp
      return b.score.updatedTs - a.score.updatedTs
    }
    if (a.group === 6) {
      if (a.poolSubRank !== b.poolSubRank) return a.poolSubRank - b.poolSubRank
      if (a.hasData !== b.hasData) return Number(b.hasData) - Number(a.hasData)
      if (a.score.hasQuota && b.score.hasQuota) {
        const cmp = compareSwitchScores(a.score, b.score)
        if (cmp !== 0) return cmp
      }
      if (a.hasCredential !== b.hasCredential) return Number(b.hasCredential) - Number(a.hasCredential)
      return b.score.updatedTs - a.score.updatedTs
    }
    if (a.hasData !== b.hasData) return Number(b.hasData) - Number(a.hasData)
    if (a.hasCredential !== b.hasCredential) return Number(b.hasCredential) - Number(a.hasCredential)
    return b.score.updatedTs - a.score.updatedTs
  })

  return classified.map((entry) => entry.account)
}

/**
 * Evaluate whether a healthy active account should proactively switch to a pooled Tier-0 candidate:
 * - Immediately when a verified-alive account inside the 48h post-expiry probe window is available
 *   (and the active account is not itself inside the 48h post-expiry window), or
 * - Otherwise when a candidate's effective deadline (`min(weeklyReset, nominalEndMs)`) is strictly
 *   earlier by at least `PROACTIVE_DUE_MARGIN_MS` (default 2h) and has sufficient remaining headroom (`<= threshold - 8%`).
 */
export function evaluateProactiveSwitch({
  activeAccount,
  activeWindows,
  activeUpdatedAt,
  accounts = [],
  strategy = DEFAULT_AUTO_SWITCH_STRATEGY,
  maxUsedPct = DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT,
  fiveHourMaxUsedPct = null,
  weeklyMaxUsedPct = null,
  nowMs = Date.now(),
  excludeAccountIds = [],
  manualLockActive = false,
  dueMarginMs = PROACTIVE_DUE_MARGIN_MS,
  headroomBufferPct = PROACTIVE_HEADROOM_BUFFER_PCT
} = {}) {
  if (manualLockActive === true || !activeAccount || activeAccount.inSwitchPool === false) {
    return { shouldSwitch: false, reason: 'manual_locked_or_excluded', candidate: null }
  }
  const windows = Array.isArray(activeWindows) && activeWindows.length > 0 ? activeWindows : activeAccount.windows
  const updatedAt = activeUpdatedAt ?? activeAccount.updatedAt ?? nowMs
  const activeHeadroom = strategySwitchHeadroom(windows, strategy, nowMs, updatedAt, activeAccount)
  if (!activeHeadroom.known || !Number.isFinite(activeHeadroom.dueAtMs)) {
    return { shouldSwitch: false, reason: 'active_unknown', candidate: null, activeHeadroom }
  }
  const activeInGrace = isAccountInExpiryProbeWindow(activeAccount, nowMs)
  if (!activeInGrace) {
    const graceAccounts = (Array.isArray(accounts) ? accounts : []).filter(
      (account) => isAccountInExpiryProbeWindow(account, nowMs) && isAccountExpiryProbeVerified(account, nowMs)
    )
    if (graceAccounts.length > 0) {
      const graceBest = selectBestSwitchCandidate(graceAccounts, {
        nowMs,
        maxUsedPct,
        fiveHourMaxUsedPct,
        weeklyMaxUsedPct,
        strategy,
        excludeAccountIds,
        allowUnread: false,
        currentAccountId: activeAccount.id
      })
      if (graceBest.candidate && graceBest.tier === 0 && Number.isFinite(graceBest.dueAtMs)) {
        const leadMs = activeHeadroom.dueAtMs - graceBest.dueAtMs
        return {
          shouldSwitch: true,
          reason: 'expiry_grace_alive',
          candidate: graceBest.candidate,
          best: graceBest,
          activeHeadroom,
          activeDueAtMs: activeHeadroom.dueAtMs,
          candidateDueAtMs: graceBest.dueAtMs,
          leadMs,
          leadHours: Number((Math.max(0, leadMs) / HOUR_MS).toFixed(1))
        }
      }
    }
  }
  const proactiveMaxUsedExclusive = Math.max(1, Math.min(100, Math.round(maxUsedPct) - headroomBufferPct + 1))
  const best = selectBestSwitchCandidate(accounts, {
    nowMs,
    maxUsedPct: proactiveMaxUsedExclusive,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    strategy,
    excludeAccountIds,
    allowUnread: false,
    currentAccountId: activeAccount.id
  })
  if (!best.candidate || best.tier !== 0 || !Number.isFinite(best.dueAtMs)) {
    return { shouldSwitch: false, reason: 'no_earlier_candidate', candidate: null, activeHeadroom, best }
  }
  if (activeInGrace && best.inExpiryProbeWindow === true) {
    return { shouldSwitch: false, reason: 'dual_expiry_grace', candidate: null, activeHeadroom, best }
  }
  const leadMs = activeHeadroom.dueAtMs - best.dueAtMs
  const urgentExpiryGrace = best.inExpiryProbeWindow === true && !activeInGrace
  if (!urgentExpiryGrace && leadMs < dueMarginMs) {
    return { shouldSwitch: false, reason: 'within_margin', candidate: null, activeHeadroom, best, leadMs }
  }
  return {
    shouldSwitch: true,
    reason: urgentExpiryGrace ? 'expiry_grace_alive' : 'earlier_deadline',
    candidate: best.candidate,
    best,
    activeHeadroom,
    activeDueAtMs: activeHeadroom.dueAtMs,
    candidateDueAtMs: best.dueAtMs,
    leadMs,
    leadHours: Number((Math.max(0, leadMs) / HOUR_MS).toFixed(1))
  }
}

/**
 * Predict the next auto-switch target and when the switch is expected to happen, for sidebar transparency.
 */
export function buildAutoSwitchPlan({
  accounts = [],
  activeAccount = null,
  activeWindows = null,
  activeUpdatedAt = null,
  strategy = DEFAULT_AUTO_SWITCH_STRATEGY,
  maxUsedPct = DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT,
  fiveHourMaxUsedPct = null,
  weeklyMaxUsedPct = null,
  nowMs = Date.now(),
  manualHold = null,
  cooldownUntilMs = null,
  nextRefreshAt = null,
  excludeAccountIds = []
} = {}) {
  const mode = normalizeAutoSwitchStrategy(strategy)
  const proactive = evaluateProactiveSwitch({
    activeAccount,
    activeWindows,
    activeUpdatedAt,
    accounts,
    strategy: mode,
    maxUsedPct,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    nowMs,
    excludeAccountIds,
    manualLockActive: false
  })
  const holdActive = manualHold?.active === true
  const holdUntilMs =
    holdActive && typeof manualHold?.untilAt === 'string' && Number.isFinite(Date.parse(manualHold.untilAt))
      ? Date.parse(manualHold.untilAt)
      : null

  if (proactive.shouldSwitch && proactive.candidate) {
    const activeResetMs =
      Number.isFinite(proactive.activeHeadroom?.weeklyResetAtMs) && proactive.activeHeadroom.weeklyResetAtMs > nowMs
        ? proactive.activeHeadroom.weeklyResetAtMs
        : null
    let whenKind = 'next_poll'
    let plannedSwitchAt =
      typeof nextRefreshAt === 'string' && Number.isFinite(Date.parse(nextRefreshAt)) ? nextRefreshAt : null
    if (holdActive && holdUntilMs !== null && holdUntilMs > nowMs) {
      if (activeResetMs !== null && activeResetMs < holdUntilMs) {
        whenKind = 'after_active_reset'
        plannedSwitchAt = new Date(activeResetMs).toISOString()
      } else {
        whenKind = 'after_manual_hold'
        plannedSwitchAt = new Date(holdUntilMs).toISOString()
      }
    } else if (Number.isFinite(cooldownUntilMs) && cooldownUntilMs > nowMs) {
      whenKind = 'after_cooldown'
      plannedSwitchAt = new Date(cooldownUntilMs).toISOString()
    }
    return {
      strategy: mode,
      hasCandidate: true,
      proactiveReady: true,
      nextAccountId: proactive.candidate.id,
      nextAccountLabel: proactive.candidate.label || proactive.candidate.email || proactive.candidate.id,
      nextDueAt: proactive.best?.dueAt ?? null,
      leadHours: proactive.leadHours ?? null,
      whenKind,
      plannedSwitchAt
    }
  }

  const fallback = selectBestSwitchCandidate(accounts, {
    nowMs,
    maxUsedPct,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    strategy: mode,
    excludeAccountIds,
    allowUnread: true,
    currentAccountId: activeAccount?.id ?? null
  })
  if (!fallback.candidate) {
    return {
      strategy: mode,
      hasCandidate: false,
      proactiveReady: false,
      nextAccountId: null,
      nextAccountLabel: null,
      nextDueAt: null,
      leadHours: null,
      whenKind: 'no_candidate',
      plannedSwitchAt: null
    }
  }

  const activeHeadroom =
    proactive.activeHeadroom ??
    (activeAccount
      ? strategySwitchHeadroom(
          Array.isArray(activeWindows) && activeWindows.length > 0 ? activeWindows : activeAccount.windows,
          mode,
          nowMs,
          activeUpdatedAt ?? activeAccount.updatedAt ?? nowMs,
          activeAccount
        )
      : null)
  const activeResetMs =
    activeHeadroom?.known && Number.isFinite(activeHeadroom.weeklyResetAtMs) && activeHeadroom.weeklyResetAtMs > nowMs
      ? activeHeadroom.weeklyResetAtMs
      : null
  const activeNextCycleMs = activeResetMs !== null ? activeResetMs + WEEK_WINDOW_SPAN_MS : null
  const fallbackDueMs = fallback.dueAtMs
  const willRotateOnActiveReset =
    activeResetMs !== null &&
    fallback.tier === 0 &&
    Number.isFinite(fallbackDueMs) &&
    fallbackDueMs > activeResetMs &&
    fallbackDueMs <= activeNextCycleMs - PROACTIVE_DUE_MARGIN_MS &&
    typeof fallback.usedPct === 'number' &&
    fallback.usedPct <= maxUsedPct - PROACTIVE_HEADROOM_BUFFER_PCT

  return {
    strategy: mode,
    hasCandidate: true,
    proactiveReady: false,
    nextAccountId: fallback.candidate.id,
    nextAccountLabel: fallback.candidate.label || fallback.candidate.email || fallback.candidate.id,
    nextDueAt: fallback.dueAt ?? null,
    leadHours: null,
    whenKind: willRotateOnActiveReset ? 'after_active_reset' : 'on_exhaustion',
    plannedSwitchAt: willRotateOnActiveReset ? new Date(activeResetMs).toISOString() : null
  }
}
