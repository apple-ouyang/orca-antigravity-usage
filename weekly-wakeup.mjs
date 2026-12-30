import { isGeminiWindow, isThirdPartyWindow, isCachedLoginDead, isCachedSwitchBlocked } from './global-reset.mjs'

export const DEFAULT_WEEKLY_WAKEUP_DELAY_MIN_MINUTES = 1
export const DEFAULT_WEEKLY_WAKEUP_DELAY_MAX_MINUTES = 3
export const WEEKLY_WAKEUP_PROMPT = 'ping'
export const WEEKLY_WAKEUP_SAFETY_MARGIN_MS = 60_000
export const WEEKLY_WAKEUP_OVERDUE_IMMEDIATE_MS = 5 * 60_000
export const WEEKLY_WAKEUP_COOLDOWN_MS = 10 * 60_000
export const WEEKLY_WAKEUP_POLL_MS = 60_000
export const WEEKLY_WAKEUP_SCOPES = Object.freeze(['gemini', 'both'])
export const DEFAULT_WEEKLY_WAKEUP_SCOPE = 'gemini'
export const WEEKLY_WAKEUP_MODELS = Object.freeze({
  gemini: 'gemini-helium-low',
  claude: 'claude-sonnet-5-5-low'
})

const EARLIEST_RESET_MS = Date.UTC(2000, 0, 1)
const MAX_STORED_ENTRIES = 64

function parseResetMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= EARLIEST_RESET_MS ? value : null
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed >= EARLIEST_RESET_MS ? parsed : null
  }
  return null
}

function isoDateUtc(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

export function normalizeWeeklyWakeupScope(value) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'both' || normalized === 'all') {
      return 'both'
    }
  }
  return DEFAULT_WEEKLY_WAKEUP_SCOPE
}

export function weeklyWakeupKey(accountId, bucket) {
  return `${accountId}::${bucket}`
}

export function weeklyWakeupModelForBucket(bucket) {
  return bucket === 'claude' ? WEEKLY_WAKEUP_MODELS.claude : WEEKLY_WAKEUP_MODELS.gemini
}

export function buildWeeklyWakeupArgs(bucket) {
  return [
    '-p',
    WEEKLY_WAKEUP_PROMPT,
    '--model',
    weeklyWakeupModelForBucket(bucket),
    '--effort',
    'low',
    '--disable-slash-commands',
    '--no-server',
    '--output-format',
    'json',
    '--print-timeout',
    '30s'
  ]
}

export function pickRandomWakeupDelayMs(
  randomFn = Math.random,
  minMinutes = DEFAULT_WEEKLY_WAKEUP_DELAY_MIN_MINUTES,
  maxMinutes = DEFAULT_WEEKLY_WAKEUP_DELAY_MAX_MINUTES
) {
  const minMs = Math.max(0, Math.round(minMinutes * 60_000))
  const maxMs = Math.max(minMs, Math.round(maxMinutes * 60_000))
  const raw = Number(randomFn())
  const ratio = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5
  return Math.round(minMs + ratio * (maxMs - minMs))
}

export function sanitizeWeeklyWakeupState(raw) {
  const empty = { pendingByKey: {}, historyByKey: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return empty
  }
  const pendingByKey = {}
  if (raw.pendingByKey && typeof raw.pendingByKey === 'object' && !Array.isArray(raw.pendingByKey)) {
    for (const [key, entry] of Object.entries(raw.pendingByKey).slice(0, MAX_STORED_ENTRIES)) {
      if (!key || !entry || typeof entry !== 'object') continue
      const accountId = typeof entry.accountId === 'string' && entry.accountId.trim() ? entry.accountId.trim().slice(0, 80) : null
      const bucket = entry.bucket === 'claude' ? 'claude' : entry.bucket === 'gemini' ? 'gemini' : null
      const cycleKey = typeof entry.cycleKey === 'string' && entry.cycleKey.trim() ? entry.cycleKey.trim().slice(0, 80) : null
      const scheduledAt =
        typeof entry.scheduledAt === 'string' && Number.isFinite(Date.parse(entry.scheduledAt)) ? entry.scheduledAt : null
      const plannedRunAt =
        typeof entry.plannedRunAt === 'string' && Number.isFinite(Date.parse(entry.plannedRunAt)) ? entry.plannedRunAt : null
      if (!accountId || !bucket || !cycleKey || !scheduledAt || !plannedRunAt) continue
      pendingByKey[weeklyWakeupKey(accountId, bucket)] = {
        accountId,
        bucket,
        cycleKey,
        scheduledAt,
        plannedRunAt,
        reason: typeof entry.reason === 'string' ? entry.reason.slice(0, 40) : 'reset_passed'
      }
    }
  }
  const historyByKey = {}
  if (raw.historyByKey && typeof raw.historyByKey === 'object' && !Array.isArray(raw.historyByKey)) {
    for (const [key, entry] of Object.entries(raw.historyByKey).slice(0, MAX_STORED_ENTRIES)) {
      if (!key || !entry || typeof entry !== 'object') continue
      const cycleKey = typeof entry.cycleKey === 'string' && entry.cycleKey.trim() ? entry.cycleKey.trim().slice(0, 80) : null
      const lastTriggeredAt =
        typeof entry.lastTriggeredAt === 'string' && Number.isFinite(Date.parse(entry.lastTriggeredAt))
          ? entry.lastTriggeredAt
          : null
      if (!cycleKey || !lastTriggeredAt) continue
      historyByKey[key.slice(0, 100)] = {
        cycleKey,
        lastTriggeredAt,
        lastStatus: typeof entry.lastStatus === 'string' ? entry.lastStatus.slice(0, 40) : 'ok',
        lastModel: typeof entry.lastModel === 'string' ? entry.lastModel.slice(0, 60) : null,
        lastError: typeof entry.lastError === 'string' ? entry.lastError.slice(0, 180) : null
      }
    }
  }
  return { pendingByKey, historyByKey }
}

/** Return weekly windows mapped to their bucket name (`gemini` or `claude`) for the chosen scope. */
export function findWeeklyWakeupWindows(windows, scope = DEFAULT_WEEKLY_WAKEUP_SCOPE) {
  if (!Array.isArray(windows)) {
    return []
  }
  const normalizedScope = normalizeWeeklyWakeupScope(scope)
  const results = []
  for (const win of windows) {
    if (!win || typeof win !== 'object' || win.window !== 'weekly') {
      continue
    }
    if (isGeminiWindow(win)) {
      results.push({ bucket: 'gemini', window: win })
    } else if (normalizedScope === 'both' && isThirdPartyWindow(win)) {
      results.push({ bucket: 'claude', window: win })
    }
  }
  return results
}

/**
 * Decide whether a weekly window is eligible to schedule/trigger a wake-up ping.
 * Never fires while a future reset countdown is active, or when `usedPct > 0` before its reset passes.
 */
export function evaluateWeeklyWindowForWakeup(win, nowMs) {
  if (!win || typeof win !== 'object' || win.window !== 'weekly') {
    return { eligible: false, reason: 'not_weekly', cycleKey: null, immediate: false }
  }
  const resetMs = parseResetMs(win.resetsAt)
  if (resetMs !== null && nowMs < resetMs + WEEKLY_WAKEUP_SAFETY_MARGIN_MS) {
    return { eligible: false, reason: 'active_countdown', cycleKey: null, immediate: false }
  }
  if (resetMs !== null && nowMs >= resetMs + WEEKLY_WAKEUP_SAFETY_MARGIN_MS) {
    return {
      eligible: true,
      reason: 'reset_passed',
      cycleKey: `reset:${new Date(resetMs).toISOString()}`,
      immediate: nowMs - resetMs >= WEEKLY_WAKEUP_OVERDUE_IMMEDIATE_MS
    }
  }
  // resetMs === null: no upcoming reset timestamp. Even after a global/bonus reset mark, treat as
  // eligible so the worker runs a live quota pre-check first: if live /usage returns a future resetsAt
  // it records skipped_active without pinging; if live /usage still has no resetsAt it sends one ping.
  if (win.usedPct === 0) {
    const globalResetMs = parseResetMs(win.globalResetAt)
    if (globalResetMs !== null) {
      return {
        eligible: true,
        reason: 'global_reset',
        cycleKey: `global:${new Date(globalResetMs).toISOString()}`,
        immediate: nowMs - globalResetMs >= WEEKLY_WAKEUP_OVERDUE_IMMEDIATE_MS
      }
    }
    return {
      eligible: true,
      reason: 'unstarted',
      cycleKey: `unstarted:${isoDateUtc(nowMs)}`,
      immediate: true
    }
  }
  return { eligible: false, reason: 'in_use_unknown_reset', cycleKey: null, immediate: false }
}

/** Eligible pooled account for wake-up: in switch pool, not paused, not dead, and not blocked.
 * Tokenless Orca accounts remain eligible so the worker can briefly switch to capture their token before pinging. */
export function isAccountEligibleForWakeup(account) {
  if (!account || typeof account !== 'object' || typeof account.id !== 'string' || !account.id) {
    return false
  }
  if (account.origin === 'local') {
    return false
  }
  if (account.orcaPaused === true || account.inSwitchPool === false) {
    return false
  }
  if (isCachedLoginDead(account) || isCachedSwitchBlocked(account)) {
    return false
  }
  return true
}

/**
 * Reconcile persisted pending wake-ups against the latest account snapshots.
 * Returns `{ state, changed, due }` where `due` lists pending tasks ready to execute now.
 */
export function reconcileWeeklyWakeups({
  accounts,
  wakeupState,
  scope = DEFAULT_WEEKLY_WAKEUP_SCOPE,
  nowMs = Date.now(),
  randomFn = Math.random,
  cooldownMs = WEEKLY_WAKEUP_COOLDOWN_MS,
  minDelayMinutes = DEFAULT_WEEKLY_WAKEUP_DELAY_MIN_MINUTES,
  maxDelayMinutes = DEFAULT_WEEKLY_WAKEUP_DELAY_MAX_MINUTES
}) {
  const prev = sanitizeWeeklyWakeupState(wakeupState)
  const pendingByKey = { ...prev.pendingByKey }
  const historyByKey = { ...prev.historyByKey }
  const accountById = new Map()
  let changed = false

  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (account?.id) {
      accountById.set(account.id, account)
    }
  }

  // Drop pending items for accounts/buckets that are no longer eligible or no longer need wake-up.
  for (const [key, entry] of Object.entries(pendingByKey)) {
    const account = accountById.get(entry.accountId)
    if (!isAccountEligibleForWakeup(account)) {
      delete pendingByKey[key]
      changed = true
      continue
    }
    const bucketMatch = findWeeklyWakeupWindows(account.windows, scope).find((item) => item.bucket === entry.bucket)
    if (!bucketMatch) {
      delete pendingByKey[key]
      changed = true
      continue
    }
    const evalResult = evaluateWeeklyWindowForWakeup(bucketMatch.window, nowMs)
    if (!evalResult.eligible) {
      delete pendingByKey[key]
      changed = true
    } else if (evalResult.cycleKey !== entry.cycleKey) {
      // Wait if history already finished the new cycleKey; otherwise keep the scheduled time for this fresh cycle.
      const prevHist = historyByKey[key]
      if (prevHist && prevHist.cycleKey === evalResult.cycleKey && prevHist.lastStatus === 'ok') {
        delete pendingByKey[key]
        changed = true
      } else {
        const nextPlannedRunAt =
          evalResult.immediate && Date.parse(entry.plannedRunAt) > nowMs
            ? new Date(nowMs).toISOString()
            : entry.plannedRunAt
        pendingByKey[key] = {
          ...entry,
          cycleKey: evalResult.cycleKey,
          reason: evalResult.reason,
          plannedRunAt: nextPlannedRunAt
        }
        changed = true
      }
    } else if (evalResult.immediate && Date.parse(entry.plannedRunAt) > nowMs) {
      // Pull overdue/unstarted pending entries forward immediately so we stop wasting 7-day cycle time.
      pendingByKey[key] = {
        ...entry,
        plannedRunAt: new Date(nowMs).toISOString()
      }
      changed = true
    }
  }

  // Schedule new pending wake-ups for eligible weekly windows.
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!isAccountEligibleForWakeup(account)) {
      continue
    }
    const matches = findWeeklyWakeupWindows(account.windows, scope)
    for (const { bucket, window: win } of matches) {
      const key = weeklyWakeupKey(account.id, bucket)
      if (pendingByKey[key]) {
        continue
      }
      const evalResult = evaluateWeeklyWindowForWakeup(win, nowMs)
      if (!evalResult.eligible) {
        continue
      }
      const hist = historyByKey[key]
      if (hist) {
        if (hist.cycleKey === evalResult.cycleKey && (hist.lastStatus === 'ok' || hist.lastStatus === 'skipped_active')) {
          continue
        }
        const lastMs = Date.parse(hist.lastTriggeredAt)
        if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
          continue
        }
      }
      const delayMs = evalResult.immediate
        ? 0
        : pickRandomWakeupDelayMs(randomFn, minDelayMinutes, maxDelayMinutes)
      pendingByKey[key] = {
        accountId: account.id,
        bucket,
        cycleKey: evalResult.cycleKey,
        scheduledAt: new Date(nowMs).toISOString(),
        plannedRunAt: new Date(nowMs + delayMs).toISOString(),
        reason: evalResult.reason
      }
      changed = true
    }
  }

  const due = []
  for (const entry of Object.values(pendingByKey)) {
    const plannedMs = Date.parse(entry.plannedRunAt)
    if (!Number.isFinite(plannedMs) || nowMs < plannedMs) {
      continue
    }
    const key = weeklyWakeupKey(entry.accountId, entry.bucket)
    const hist = historyByKey[key]
    if (hist) {
      const lastMs = Date.parse(hist.lastTriggeredAt)
      if (Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs) {
        continue
      }
    }
    due.push({ ...entry })
  }
  due.sort((a, b) => Date.parse(a.plannedRunAt) - Date.parse(b.plannedRunAt))

  return { state: { pendingByKey, historyByKey }, changed, due }
}

export function publicWeeklyWakeupSummary(wakeupState) {
  const clean = sanitizeWeeklyWakeupState(wakeupState)
  const pending = Object.values(clean.pendingByKey)
    .map((entry) => ({
      accountId: entry.accountId,
      bucket: entry.bucket,
      plannedRunAt: entry.plannedRunAt,
      reason: entry.reason
    }))
    .sort((a, b) => Date.parse(a.plannedRunAt) - Date.parse(b.plannedRunAt))
  const recent = Object.entries(clean.historyByKey)
    .map(([key, entry]) => {
      const [accountId = '', bucket = 'gemini'] = key.split('::')
      return {
        accountId,
        bucket,
        lastTriggeredAt: entry.lastTriggeredAt,
        lastStatus: entry.lastStatus,
        lastModel: entry.lastModel,
        lastError: entry.lastError
      }
    })
    .sort((a, b) => Date.parse(b.lastTriggeredAt) - Date.parse(a.lastTriggeredAt))
    .slice(0, 8)
  return { pending, recent }
}
