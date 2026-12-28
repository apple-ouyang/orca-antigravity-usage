import { execFile, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createInteractiveAuthManager,
  openAuthUrlInBrowser,
  parseNativeCredential,
  readNativeHostCredential,
  runAgyInSandbox,
  runAgyQuotaInSandbox,
  selectOrcaAntigravityAccount
} from './credentials.mjs'
import {
  OMP_PROVIDER,
  buildOmpSnapshot,
  readOmpStatus,
  sanitizeStoredOmpCache,
  writeOmpPinPolicy
} from './omp.mjs'
import { collectStalePluginAccountIds, readOrcaPausedAntigravityIds } from './orca-host-state.mjs'
import { isAmbiguousUltraPlan, loadSubscriptionLedger, sanitizeAccountMeta } from './subscriptions.mjs'
import { invokeRemoteAntigravityAction, listPairedOrcaServers, resolveTargetServer } from './remote-bridge.mjs'
import {
  DEFAULT_ANTIGRAVITY_RESETS_URL,
  DEFAULT_AUTO_SWITCH_COOLDOWN_MS,
  DEFAULT_AUTO_SWITCH_MODE,
  DEFAULT_AUTO_SWITCH_STRATEGY,
  DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT,
  DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT,
  DEFAULT_BURST_POLL_INTERVAL_MINUTES,
  DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT,
  DEFAULT_GEMINI_RESET_FORECAST_URL,
  DEFAULT_GEMINI_RESET_STATUS_URL,
  DEFAULT_GLOBAL_RESET_FEED_URL,
  DEFAULT_MANUAL_SWITCH_HOLD_MINUTES,
  DEFAULT_RESET_FEED_POLL_MS,
  DEFAULT_RESET_FORECAST_URGENT_POLL_MS,
  PROACTIVE_DUE_MARGIN_MS,
  SWITCH_READING_MAX_AGE_MS,
  applyGlobalGeminiResetToCache,
  buildAutoSwitchPlan,
  buildResetForecastSummary,
  clearGeminiWindowsForGlobalReset,
  computeGeminiUsageSummary,
  computeStrategyUsageSummary,
  evaluateProactiveSwitch,
  evaluateWindowThresholds,
  fetchResetFeedText,
  isAccountExpired,
  isGeminiWindow,
  isSafeResetFeedUrl,
  latestResetEventFromRss,
  parseAntigravityResetsStatusJson,
  parseGeminiResetStatusJson,
  pickNewestGlobalResetEvent,
  sanitizeResetForecast,
  isCachedLoginDead,
  isCachedSwitchBlocked,
  normalizeAutoSwitchMode,
  normalizeAutoSwitchStrategy,
  normalizeManualSwitchHoldMinutes,
  selectBestSwitchCandidate,
  sortAccountsForDisplay,
  strategySwitchHeadroom
} from './global-reset.mjs'
import {
  DEFAULT_WEEKLY_WAKEUP_DELAY_MAX_MINUTES,
  DEFAULT_WEEKLY_WAKEUP_DELAY_MIN_MINUTES,
  DEFAULT_WEEKLY_WAKEUP_SCOPE,
  WEEKLY_WAKEUP_COOLDOWN_MS,
  WEEKLY_WAKEUP_POLL_MS,
  buildWeeklyWakeupArgs,
  evaluateWeeklyWindowForWakeup,
  findWeeklyWakeupWindows,
  isAccountEligibleForWakeup,
  normalizeWeeklyWakeupScope,
  publicWeeklyWakeupSummary,
  reconcileWeeklyWakeups,
  sanitizeWeeklyWakeupState,
  weeklyWakeupKey,
  weeklyWakeupModelForBucket
} from './weekly-wakeup.mjs'
import {
  TOS_DISABLED_MESSAGE,
  agyCliLogDir,
  classifyOfficialAgyError,
  findOfficialErrorSince,
  findPersistentAccountBlocksSince,
  findTosDisabledSince,
  isAccountBlockingError,
  isPersistentAccountBlock,
  isTosDisabled,
  isTosDisabledText,
  isTransientAgyTransportError,
  requiresProbeToClearBlock
} from './tos-disabled.mjs'

export const STATUS_BAR_ITEM_ID = 'agy-quota'
export const DEFAULT_POLL_INTERVAL_MINUTES = 15
export const DEFAULT_WARN_THRESHOLD_PERCENT = 80
export const STORAGE_CACHE_KEY = 'quotaCacheV1'
export const STORAGE_REMOTE_PREF_KEY = 'remoteSourcePrefV1'
export const SECRET_CREDENTIAL_PREFIX = 'cred:'
const REMOTE_SYNC_POLL_MS = 60_000
const REMOTE_BUSY_POLL_MS = 2_500
const ROSTER_SYNC_INTERVAL_MS = 30_000
const FETCH_TIMEOUT_MS = 25_000
const MAX_OUTPUT_BYTES = 512 * 1024
const AGY_STDIO = ['ignore', 'pipe', 'pipe']
const DEFAULT_BATCH_STAGGER_MS = 1_200
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
const PROXY_PRESENT_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']

const SIGNED_OUT_PATTERN =
  /invalid_grant|not logged into antigravity|not logged in|not signed in|not authenticated|run agy login|sign in with `?agy`?|authentication required/i
const MAX_UNUSABLE_SWITCH_HOPS = 8
const EXPLICIT_TOKEN_REVOCATION_PATTERN =
  /invalid_grant|token\s+has\s+been\s+(?:expired\s+or\s+)?revoked|refresh\s+token.*(?:invalid|revoked|expired)/i

function isExplicitTokenRevocation(message) {
  return EXPLICIT_TOKEN_REVOCATION_PATTERN.test(String(message ?? ''))
}
const DEFAULT_AUTO_SWITCH_PINGPONG_MS = 30 * 60_000

/** Login is dead when agy reports signed out or Google rejects the refresh token. Quota exhaustion is not this. */
export function isAuthUnusable(error) {
  if (!error || typeof error !== 'object') {
    return false
  }
  const kind = typeof error.kind === 'string' ? error.kind : typeof error.code === 'string' ? error.code : ''
  if (kind === 'signed_out') {
    return true
  }
  const message = typeof error.message === 'string' ? error.message : ''
  return SIGNED_OUT_PATTERN.test(`${kind}\n${message}`)
}

export function secretKeyForAccount(accountId) {
  return `${SECRET_CREDENTIAL_PREFIX}${accountId}`
}

export function agyCandidates(env = process.env, home = homedir()) {
  const values = [env.AGY_BIN, join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy']
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim().length > 0))]
}

export async function findAgyBinary(options = {}) {
  const check = options.access ?? ((filePath) => access(filePath))
  for (const filePath of options.candidates ?? agyCandidates(options.env, options.home)) {
    try {
      await check(filePath)
      return filePath
    } catch {
      // Try the next install location.
    }
  }
  return null
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

function usedPercentFromRemainingFraction(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) {
    return null
  }
  return Math.min(100, Math.max(0, Math.round((1 - fraction) * 100)))
}

function usedPercentFromRemainingText(text) {
  const match = /(-?\d+(?:\.\d+)?)\s*%/.exec(text ?? '')
  if (!match) {
    return null
  }
  const remaining = Number(match[1])
  if (!Number.isFinite(remaining)) {
    return null
  }
  return Math.min(100, Math.max(0, Math.round(100 - remaining)))
}

const EARLIEST_RESET_MS = Date.UTC(2000, 0, 1)

/** A missing or epoch reset is not a real window boundary. agy sends 1970 when it has no reset. */
export function resetInstant(value) {
  let timestamp = Number.NaN
  if (typeof value === 'number' && Number.isFinite(value)) {
    timestamp = value
  } else if (typeof value === 'string' && value.length > 0) {
    timestamp = Date.parse(value)
  }
  if (!Number.isFinite(timestamp) || timestamp < EARLIEST_RESET_MS) {
    return null
  }
  return timestamp
}

function isoOrNull(value) {
  const timestamp = resetInstant(value)
  return timestamp === null ? null : new Date(timestamp).toISOString()
}

function identityFor(bucketId, groupName, windowName) {
  const id = typeof bucketId === 'string' ? bucketId : ''
  const groupText = typeof groupName === 'string' ? groupName : ''
  const windowText = `${id} ${windowName ?? ''}`
  let group = 'Quota'
  let groupShort = 'Q'
  if (id.startsWith('gemini-') || /gemini/i.test(groupText)) {
    group = 'Gemini'
    groupShort = 'Gm'
  } else if (id.startsWith('3p-') || (/claude/i.test(groupText) && /gpt/i.test(groupText))) {
    group = 'Claude/GPT'
    groupShort = '3p'
  } else if (groupText.trim()) {
    group = groupText.trim()
    groupShort = group.slice(0, 2)
  }
  const isWeekly = id.endsWith('-weekly') || windowName === 'weekly' || /week/i.test(windowText)
  const isFiveHour = id.endsWith('-5h') || windowName === '5h' || /five[ _-]?hour|5[ _-]?hour|\b5h\b/i.test(windowText)
  const window = isFiveHour ? '5h' : isWeekly ? 'weekly' : 'other'
  return {
    id: id || `${group}:${window}`,
    group,
    groupShort,
    window,
    windowLabel: window === '5h' ? '5 小时' : window === 'weekly' ? '每周' : '额度',
    summary: window === '5h'
  }
}

function windowFromParts({ id, group, groupShort, window, windowLabel, summary, usedPct, resetsAt }) {
  return {
    id,
    group,
    groupShort,
    window,
    windowLabel,
    summary,
    label: `${group} ${windowLabel}`,
    usedPct,
    resetsAt
  }
}

function parseEnvelope(value) {
  if (!value || typeof value !== 'object') {
    return null
  }
  if (value.status !== 'SUCCESS') {
    return null
  }
  const command = value.command
  if (!command || command.name !== 'usage' || !command.data || !Array.isArray(command.data.groups)) {
    if (typeof value.num_turns === 'number' && value.num_turns > 0) {
      return { kind: 'prompt' }
    }
    return null
  }
  const windows = []
  for (const group of command.data.groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : []
    for (const bucket of buckets) {
      if (!bucket || bucket.disabled === true) {
        continue
      }
      const usedPct = usedPercentFromRemainingFraction(bucket.remaining_fraction)
      if (usedPct === null) {
        continue
      }
      const identity = identityFor(bucket.id, group?.name, bucket.window)
      windows.push(windowFromParts({ ...identity, usedPct, resetsAt: isoOrNull(bucket.reset_time) }))
    }
  }
  return windows.length > 0 ? { kind: 'ok', windows } : { kind: 'empty' }
}

function parseTabText(text) {
  const windows = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const parts = raw.split('\t').map((part) => part.trim())
    if (parts.length < 3) {
      continue
    }
    const [group, label, percentText, resetText] = parts
    const usedPct = usedPercentFromRemainingText(percentText)
    if (!group || !label || usedPct === null) {
      continue
    }
    const identity = identityFor('', group, label)
    windows.push(windowFromParts({ ...identity, id: `${identity.group}:${identity.window}`, usedPct, resetsAt: isoOrNull(resetText) }))
  }
  return windows
}

function extractJson(text) {
  const start = text.indexOf('{')
  if (start < 0) {
    return null
  }
  try {
    return JSON.parse(text.slice(start))
  } catch {
    return null
  }
}

/** Parse `agy -p /usage --output-format json`, falling back to the tab-separated text. */
export function parseAgyUsageOutput(stdout, stderr = '') {
  const out = typeof stdout === 'string' ? stdout : ''
  const err = typeof stderr === 'string' ? stderr : ''
  if (isTosDisabledText(`${out}\n${err}`)) {
    return { kind: 'tos_disabled' }
  }
  const envelope = extractJson(out)
  if (envelope) {
    const parsed = parseEnvelope(envelope)
    if (parsed?.kind === 'ok' || parsed?.kind === 'prompt') {
      return parsed
    }
  }
  const tabs = parseTabText(out)
  if (tabs.length > 0) {
    return { kind: 'ok', windows: tabs }
  }
  if (SIGNED_OUT_PATTERN.test(`${out}\n${err}`)) {
    return { kind: 'signed_out' }
  }
  const classified = classifyOfficialAgyError(`${out}\n${err}`)
  if (
    classified &&
    (classified.kind === 'region_unsupported' ||
      classified.kind === 'verification_required' ||
      classified.kind === 'account_ineligible')
  ) {
    return { kind: classified.kind, message: classified.message }
  }
  if (envelope && typeof envelope.num_turns === 'number' && envelope.num_turns > 0) {
    return { kind: 'prompt' }
  }
  if (isTransientAgyTransportError(`${out}\n${err}`)) {
    return { kind: 'transient' }
  }
  const fallbackOfficial =
    classified ?? classifyOfficialAgyError(err.trim().length > 0 ? err : out, { allowFallbackText: err.trim().length > 0 })
  if (fallbackOfficial) {
    return { kind: fallbackOfficial.kind, message: fallbackOfficial.message }
  }
  return { kind: 'empty' }
}

function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim() : ''
  return email.includes('@') && email.length <= 120 ? email : null
}

function normalizeSubject(value) {
  const subject = typeof value === 'string' ? value.trim() : ''
  return subject.length > 0 && subject.length <= 160 ? subject : null
}

function accountLabel(row, index) {
  const email = normalizeEmail(row?.email)
  if (email) {
    return email
  }
  return `账号 ${index + 1}`
}

/** Orca account list JSON. Labels stay in the panel; callers must not log this object. */
export function parseAntigravityAccountList(payload) {
  const root = payload && typeof payload === 'object' && payload.result && typeof payload.result === 'object' ? payload.result : payload
  const rows = root && Array.isArray(root.accounts) ? root.accounts : []
  const hasNativeActiveField = Boolean(
    root && typeof root === 'object' && Object.prototype.hasOwnProperty.call(root, 'activeAccountId')
  )
  const nativeActiveAccountId =
    root && typeof root.activeAccountId === 'string' && root.activeAccountId.trim().length > 0
      ? root.activeAccountId.trim()
      : null
  const rawSelectedAccountId =
    root && typeof root.selectedAccountId === 'string' && root.selectedAccountId.trim().length > 0
      ? root.selectedAccountId.trim()
      : null
  const restoresSelectionAtLaunch = root?.restoresSelectionAtLaunch === true
  const currentAccount =
    root && root.currentAccount && typeof root.currentAccount === 'object'
      ? {
          email: normalizeEmail(root.currentAccount.email),
          subject: normalizeSubject(root.currentAccount.subject),
          identityKnown: root.currentAccount.identityKnown === true,
          unread: root.currentAccount.unread === true
        }
      : null
  const activeAccountId =
    restoresSelectionAtLaunch && rawSelectedAccountId
      ? rawSelectedAccountId
      : nativeActiveAccountId ?? rawSelectedAccountId
  const selectedAccountId = rawSelectedAccountId ?? activeAccountId
  const chatAgySignedOut = root?.chatAgySignedOut === true
  const nativeDrifted =
    currentAccount?.unread === true ||
    (rawSelectedAccountId !== null && hasNativeActiveField && nativeActiveAccountId !== rawSelectedAccountId)
  const accounts = []
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.id.length === 0) {
      continue
    }
    accounts.push({
      id: row.id,
      label: accountLabel(row, accounts.length),
      email: normalizeEmail(row.email),
      subject: normalizeSubject(row.subject),
      origin: 'orca',
      active: activeAccountId !== null && row.id === activeAccountId
    })
  }
  accounts.sort((left, right) => Number(right.active) - Number(left.active))
  return {
    accounts,
    activeAccountId,
    selectedAccountId,
    nativeActiveAccountId,
    hasNativeActiveField,
    restoresSelectionAtLaunch,
    nativeDrifted,
    chatAgySignedOut,
    currentAccount
  }
}

/** True only when Orca has verified that the live login is this account. An empty identity must not receive a quota reading. */
export function quotaReadingMatchesAccount(roster, accountId) {
  if (!roster || typeof accountId !== 'string' || accountId.length === 0) {
    return false
  }
  const drift = inspectRosterDrift(roster)
  if (drift.drifted || drift.nativeActiveAccountId !== accountId) {
    return false
  }
  const current = roster.currentAccount
  if (!current || current.identityKnown !== true || current.unread === true) {
    return false
  }
  return typeof current.email === 'string' && current.email.trim().length > 0
}

/**
 * Determine whether the native agy Keychain/file login is unverified or points to a different
 * account than Orca's selected account (e.g. an older long-running `agy acp` process refreshed
 * its OAuth token and overwrote macOS Keychain).
 */
export function inspectRosterDrift(roster) {
  if (!roster || typeof roster !== 'object') {
    return { drifted: false, nativeActiveAccountId: null, selectedAccountId: null, unread: false }
  }
  const hasExplicitNativeFlag = Object.prototype.hasOwnProperty.call(roster, 'hasNativeActiveField')
  const hasNativeField = hasExplicitNativeFlag
    ? roster.hasNativeActiveField === true
    : Object.prototype.hasOwnProperty.call(roster, 'activeAccountId')
  const nativeActiveAccountId = Object.prototype.hasOwnProperty.call(roster, 'nativeActiveAccountId')
    ? typeof roster.nativeActiveAccountId === 'string' && roster.nativeActiveAccountId.trim().length > 0
      ? roster.nativeActiveAccountId.trim()
      : null
    : typeof roster.activeAccountId === 'string' && roster.activeAccountId.trim().length > 0
      ? roster.activeAccountId.trim()
      : null
  const selectedAccountId =
    typeof roster.selectedAccountId === 'string' && roster.selectedAccountId.trim().length > 0
      ? roster.selectedAccountId.trim()
      : null
  const unread = roster.currentAccount?.unread === true
  const drifted =
    roster.nativeDrifted === true ||
    unread ||
    (selectedAccountId !== null && hasNativeField && nativeActiveAccountId !== selectedAccountId)
  return { drifted, nativeActiveAccountId, selectedAccountId, unread }
}

function credentialConflictsWithAccount(parsedCredential, account) {
  if (!parsedCredential || !account) {
    return false
  }
  const credSub = normalizeSubject(parsedCredential.subject)
  const accSub = normalizeSubject(account.subject)
  if (credSub && accSub && credSub !== accSub) {
    return true
  }
  const credEmail = normalizeEmail(parsedCredential.email)?.toLowerCase() ?? null
  const accEmail = normalizeEmail(account.email ?? account.label)?.toLowerCase() ?? null
  if (credEmail && accEmail && credEmail !== accEmail) {
    return true
  }
  return false
}

export function matchCredentialToAccount(credential, accounts = []) {
  const credSubject = normalizeSubject(credential?.subject)
  const credEmail = normalizeEmail(credential?.email)?.toLowerCase() ?? null
  if (credSubject) {
    const bySub = accounts.find((account) => normalizeSubject(account.subject) === credSubject)
    if (bySub) {
      return bySub
    }
  }
  if (credEmail) {
    const byEmail = accounts.find((account) => {
      const candidate = normalizeEmail(account.email ?? account.label)?.toLowerCase()
      return candidate === credEmail
    })
    if (byEmail) {
      return byEmail
    }
  }
  return null
}

function sanitizeWindow(raw) {
  if (!raw || typeof raw !== 'object') {
    return null
  }
  const usedPct = typeof raw.usedPct === 'number' && Number.isFinite(raw.usedPct) ? Math.min(100, Math.max(0, Math.round(raw.usedPct))) : null
  if (usedPct === null) {
    return null
  }
  const group = typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : 'Quota'
  const groupShort = typeof raw.groupShort === 'string' && raw.groupShort.trim() ? raw.groupShort.trim() : group.slice(0, 2)
  const window = raw.window === '5h' || raw.window === 'weekly' ? raw.window : 'other'
  const windowLabel = typeof raw.windowLabel === 'string' && raw.windowLabel.trim() ? raw.windowLabel.trim() : window === '5h' ? '5 小时' : window === 'weekly' ? '每周' : '额度'
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `${group}:${window}`,
    group,
    groupShort,
    window,
    windowLabel,
    summary: raw.summary === true || window === '5h',
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : `${group} ${windowLabel}`,
    usedPct,
    resetsAt: isoOrNull(raw.resetsAt),
    globalResetAt: isoOrNull(raw.globalResetAt)
  }
}

function sanitizeLastGlobalReset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const guid = typeof raw.guid === 'string' && raw.guid.trim() ? raw.guid.trim().slice(0, 160) : null
  const pubDate = isoOrNull(raw.pubDate)
  if (!guid || !pubDate) {
    return null
  }
  return {
    guid,
    pubDate,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : 'Gemini quota reset',
    link: typeof raw.link === 'string' && isSafeResetFeedUrl(raw.link) ? raw.link.trim() : null,
    scope: raw.scope === 'paid' ? 'paid' : 'all',
    appliedAt: isoOrNull(raw.appliedAt),
    affectedCount:
      typeof raw.affectedCount === 'number' && Number.isFinite(raw.affectedCount) && raw.affectedCount >= 0
        ? Math.round(raw.affectedCount)
        : 0
  }
}

function isTransientQuotaFailure(kind, message) {
  return kind === 'transient' || isTransientAgyTransportError(message ?? '')
}

export function sanitizeStoredCache(raw) {
  const empty = {
    version: 1,
    accounts: {},
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: null,
    autoSwitchPanelOverride: null,
    preBurstAutoSwitchPanelOverride: null,
    autoSwitchModeOverride: null,
    autoSwitchStrategyOverride: null,
    autoSwitchManualHoldMinutesOverride: null,
    autoWakeupPanelOverride: null,
    autoWakeupScopeOverride: null,
    manualSelectedAccountId: null,
    manualSelectedAt: null,
    manualSelectedBaselineDueAt: null,
    ompCache: null,
    lastGlobalReset: null,
    resetForecast: null,
    upcomingResetNotifiedKey: null,
    serviceWatchSince: null,
    tosNotifiedFor: null,
    quotaNotifiedAccountIds: [],
    blockClearedAtByAccountId: {},
    weeklyWakeupState: sanitizeWeeklyWakeupState(null)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return empty
  }
  const accounts = {}
  if (raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts)) {
    for (const [id, entry] of Object.entries(raw.accounts)) {
      if (!id || !entry || typeof entry !== 'object') {
        continue
      }
      const windows = Array.isArray(entry.windows) ? entry.windows.map(sanitizeWindow).filter(Boolean) : null
      const updatedAt = typeof entry.updatedAt === 'string' && Number.isFinite(Date.parse(entry.updatedAt)) ? entry.updatedAt : null
      const checkedAt =
        entry.lastError &&
        typeof entry.lastError === 'object' &&
        typeof entry.lastError.checkedAt === 'string' &&
        Number.isFinite(Date.parse(entry.lastError.checkedAt))
          ? entry.lastError.checkedAt
          : null
      const storedError =
        entry.lastError && typeof entry.lastError === 'object' && typeof entry.lastError.message === 'string'
          ? {
              kind: typeof entry.lastError.kind === 'string' ? entry.lastError.kind : 'fetch_error',
              message: entry.lastError.message.slice(0, 320),
              ...(checkedAt ? { checkedAt } : {})
            }
          : null
      const lastError =
        storedError && isTransientQuotaFailure(storedError.kind, storedError.message) ? null : storedError
      accounts[id] = {
        id,
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id,
        email: normalizeEmail(entry.email),
        subject: normalizeSubject(entry.subject),
        windows: windows && windows.length > 0 ? windows : null,
        updatedAt,
        lastError
      }
    }
  }
  const extraAccounts = []
  const seenExtra = new Set()
  if (Array.isArray(raw.extraAccounts)) {
    for (const item of raw.extraAccounts) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim() || seenExtra.has(item.id)) {
        continue
      }
      seenExtra.add(item.id)
      const email = normalizeEmail(item.email)
      extraAccounts.push({
        id: item.id.trim(),
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : email ?? item.id.trim(),
        email,
        subject: normalizeSubject(item.subject),
        origin: 'local'
      })
    }
  }
  const credentialAccountIds = Array.isArray(raw.credentialAccountIds)
    ? [...new Set(raw.credentialAccountIds.filter((id) => typeof id === 'string' && id.trim().length > 0))]
    : []
  const accountMeta = {}
  if (raw.accountMeta && typeof raw.accountMeta === 'object' && !Array.isArray(raw.accountMeta)) {
    for (const [id, entry] of Object.entries(raw.accountMeta)) {
      if (!id) continue
      const clean = sanitizeAccountMeta(entry)
      if (clean) {
        accountMeta[id] = clean
      }
    }
  }
  const switchPoolDisabledIds = Array.isArray(raw.switchPoolDisabledIds)
    ? [...new Set(raw.switchPoolDisabledIds.filter((id) => typeof id === 'string' && id.trim().length > 0))]
    : []
  // Persisted auto-switch is controlled by plugin settings (autoSwitchEnabled, default false)
  // or an explicit panel switch toggle (autoSwitchPanelOverride).
  // Ignore any legacy autoSwitchOverride saved by older versions so upgrades never stay stuck enabled.
  const autoSwitchOverride = null
  const autoSwitchPanelOverride = typeof raw.autoSwitchPanelOverride === 'boolean' ? raw.autoSwitchPanelOverride : null
  const preBurstAutoSwitchPanelOverride =
    typeof raw.preBurstAutoSwitchPanelOverride === 'boolean' ? raw.preBurstAutoSwitchPanelOverride : null
  const autoSwitchModeOverride =
    typeof raw.autoSwitchModeOverride === 'string' && raw.autoSwitchModeOverride.trim()
      ? normalizeAutoSwitchMode(raw.autoSwitchModeOverride)
      : null
  const autoSwitchStrategyOverride =
    typeof raw.autoSwitchStrategyOverride === 'string' && raw.autoSwitchStrategyOverride.trim()
      ? normalizeAutoSwitchStrategy(raw.autoSwitchStrategyOverride)
      : null
  const autoSwitchManualHoldMinutesOverride =
    typeof raw.autoSwitchManualHoldMinutesOverride === 'number' && Number.isFinite(raw.autoSwitchManualHoldMinutesOverride)
      ? normalizeManualSwitchHoldMinutes(raw.autoSwitchManualHoldMinutesOverride)
      : null
  const autoWakeupPanelOverride = typeof raw.autoWakeupPanelOverride === 'boolean' ? raw.autoWakeupPanelOverride : null
  const autoWakeupScopeOverride =
    typeof raw.autoWakeupScopeOverride === 'string' && raw.autoWakeupScopeOverride.trim()
      ? normalizeWeeklyWakeupScope(raw.autoWakeupScopeOverride)
      : null
  const manualSelectedAccountId =
    typeof raw.manualSelectedAccountId === 'string' && raw.manualSelectedAccountId.trim()
      ? raw.manualSelectedAccountId.trim().slice(0, 80)
      : null
  const manualSelectedAt =
    manualSelectedAccountId &&
    typeof raw.manualSelectedAt === 'string' &&
    Number.isFinite(Date.parse(raw.manualSelectedAt))
      ? raw.manualSelectedAt
      : null
  const manualSelectedBaselineDueAt =
    manualSelectedAccountId &&
    typeof raw.manualSelectedBaselineDueAt === 'string' &&
    Number.isFinite(Date.parse(raw.manualSelectedBaselineDueAt))
      ? raw.manualSelectedBaselineDueAt
      : null
  const ompCache = sanitizeStoredOmpCache(raw.ompCache)
  const lastGlobalReset = sanitizeLastGlobalReset(raw.lastGlobalReset)
  const resetForecast = sanitizeResetForecast(raw.resetForecast)
  const upcomingResetNotifiedKey =
    typeof raw.upcomingResetNotifiedKey === 'string' && raw.upcomingResetNotifiedKey.trim()
      ? raw.upcomingResetNotifiedKey.trim().slice(0, 200)
      : null
  const serviceWatchSince =
    typeof raw.serviceWatchSince === 'string' && Number.isFinite(Date.parse(raw.serviceWatchSince)) ? raw.serviceWatchSince : null
  const tosNotifiedFor =
    typeof raw.tosNotifiedFor === 'string' && raw.tosNotifiedFor.trim() ? raw.tosNotifiedFor.trim().slice(0, 80) : null
  const quotaNotifiedAccountIds = Array.isArray(raw.quotaNotifiedAccountIds)
    ? [...new Set(raw.quotaNotifiedAccountIds.filter((id) => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim().slice(0, 80)))]
    : []
  const blockClearedAtByAccountId = {}
  if (raw.blockClearedAtByAccountId && typeof raw.blockClearedAtByAccountId === 'object' && !Array.isArray(raw.blockClearedAtByAccountId)) {
    for (const [id, iso] of Object.entries(raw.blockClearedAtByAccountId)) {
      if (typeof id === 'string' && id.trim() && typeof iso === 'string' && Number.isFinite(Date.parse(iso))) {
        blockClearedAtByAccountId[id.trim().slice(0, 80)] = iso
      }
    }
  }
  const weeklyWakeupState = sanitizeWeeklyWakeupState(raw.weeklyWakeupState)
  return {
    version: 1,
    accounts,
    extraAccounts,
    credentialAccountIds,
    accountMeta,
    switchPoolDisabledIds,
    autoSwitchOverride,
    autoSwitchPanelOverride,
    preBurstAutoSwitchPanelOverride,
    autoSwitchModeOverride,
    autoSwitchStrategyOverride,
    autoSwitchManualHoldMinutesOverride,
    autoWakeupPanelOverride,
    autoWakeupScopeOverride,
    manualSelectedAccountId,
    manualSelectedAt,
    manualSelectedBaselineDueAt,
    ompCache,
    lastGlobalReset,
    resetForecast,
    upcomingResetNotifiedKey,
    serviceWatchSince,
    tosNotifiedFor,
    quotaNotifiedAccountIds,
    blockClearedAtByAccountId,
    weeklyWakeupState
  }
}

function resolveAccountMetaFields(account, cache, ledger) {
  const emailKey = normalizeEmail(account.email ?? account.label)?.toLowerCase() ?? null
  const fromCsv = emailKey && ledger instanceof Map ? ledger.get(emailKey) ?? null : null
  const manual = cache?.accountMeta?.[account.id] ?? null
  const plan = manual?.plan ?? fromCsv?.plan ?? null
  const expiresAt = manual?.expiresAt ?? fromCsv?.expiresAt ?? null
  const expiryNote = manual ? manual.expiryNote ?? null : fromCsv?.expiryNote ?? null
  const autoRenew = manual ? manual.autoRenew === true : fromCsv?.autoRenew === true
  const metaSource = manual ? 'manual' : fromCsv ? 'ledger' : null
  return { plan, expiresAt, expiryNote, autoRenew, metaSource }
}

function visibleAccountError(activeStatus, activeError, cachedError) {
  if (requiresProbeToClearBlock(activeError)) {
    return activeError
  }
  if (activeStatus === 'ok') {
    if (activeError && isPersistentAccountBlock(activeError)) {
      return activeError
    }
    if (requiresProbeToClearBlock(cachedError)) {
      return cachedError
    }
    return null
  }
  if (isPersistentAccountBlock(activeError)) {
    return activeError
  }
  if (isPersistentAccountBlock(cachedError)) {
    return cachedError
  }
  return activeError ?? cachedError ?? null
}

/** Merge saved Orca roster, extra plugin-authorized accounts, cached quotas, and credential flags. */
export function mergeAccountsWithCache(roster, activeWindows, options = {}) {
  const saved = Array.isArray(roster?.accounts) ? roster.accounts : []
  const reading = Array.isArray(activeWindows) ? activeWindows : []
  const cache = options.cache ?? { accounts: {}, extraAccounts: [], credentialAccountIds: [], accountMeta: {}, switchPoolDisabledIds: [] }
  const ledger = options.ledger ?? null
  const credentialIds = new Set(options.credentialIds ?? cache.credentialAccountIds ?? [])
  const switchPoolDisabledIds = new Set(options.switchPoolDisabledIds ?? cache.switchPoolDisabledIds ?? [])
  const pausedAccountIds = new Set(options.pausedAccountIds ?? [])
  const refreshingIds = new Set(options.refreshingIds ?? [])
  const activeUpdatedAt = options.activeUpdatedAt ?? null
  const activeStatus = options.activeStatus ?? 'ok'
  const activeError = options.activeError ?? null
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()

  const combined = []
  const usedIds = new Set()
  for (const row of saved) {
    usedIds.add(row.id)
    combined.push({ ...row, origin: row.origin ?? 'orca' })
  }
  for (const extra of cache.extraAccounts ?? []) {
    if (usedIds.has(extra.id)) {
      continue
    }
    const collided = matchCredentialToAccount(extra, combined)
    if (collided) {
      continue
    }
    usedIds.add(extra.id)
    combined.push({ ...extra, origin: 'local', active: false })
  }

  if (combined.length === 0) {
    const fallbackCached = cache.accounts?.current ?? null
    const windows = reading.length > 0 ? reading : fallbackCached?.windows ?? []
    const meta = resolveAccountMetaFields({ id: 'current', label: '当前登录', email: null }, cache, ledger)
    return [
      {
        id: 'current',
        label: '当前登录',
        email: null,
        subject: null,
        origin: 'orca',
        active: true,
        status: refreshingIds.has('current')
          ? 'refreshing'
          : windows.length > 0
            ? activeStatus === 'stale'
              ? 'stale'
              : 'ok'
            : activeError
              ? 'error'
              : 'empty',
        windows: windows.length > 0 ? windows : null,
        updatedAt: activeUpdatedAt ?? fallbackCached?.updatedAt ?? null,
        lastError: activeStatus === 'ok' ? null : activeError ?? fallbackCached?.lastError ?? null,
        hasCredential: credentialIds.has('current'),
        paused: pausedAccountIds.has('current'),
        inSwitchPool: !switchPoolDisabledIds.has('current') && !pausedAccountIds.has('current'),
        recommendedSwitch: false,
        refreshing: refreshingIds.has('current'),
        ...meta
      }
    ]
  }

  const active = combined.find((account) => account.active) ?? combined[0]
  const rows = combined.map((account) => {
    const isActive = account.id === active.id
    const cached = cache.accounts?.[account.id] ?? null
    const isRefreshing = refreshingIds.has(account.id)
    const hasCredential = credentialIds.has(account.id)
    const origin = account.origin ?? 'orca'
    const paused = origin !== 'local' && pausedAccountIds.has(account.id)
    const inSwitchPool = origin !== 'local' && !switchPoolDisabledIds.has(account.id) && !paused
    const meta = resolveAccountMetaFields(
      { ...account, email: account.email ?? cached?.email ?? null },
      cache,
      ledger
    )

    if (isActive) {
      const windows = reading.length > 0 ? reading : cached?.windows ?? null
      const updatedAt = reading.length > 0 ? activeUpdatedAt ?? cached?.updatedAt ?? null : cached?.updatedAt ?? null
      let status = 'unread'
      if (isRefreshing) {
        status = 'refreshing'
      } else if (windows && windows.length > 0) {
        status = activeStatus === 'stale' ? 'stale' : 'ok'
      } else if (activeError) {
        status = 'error'
      }
      return {
        id: account.id,
        label: account.label,
        email: account.email ?? cached?.email ?? null,
        subject: account.subject ?? cached?.subject ?? null,
        origin,
        active: true,
        status,
        windows,
        updatedAt,
        lastError: visibleAccountError(activeStatus, activeError, cached?.lastError),
        hasCredential,
        paused,
        inSwitchPool,
        recommendedSwitch: false,
        refreshing: isRefreshing,
        ...meta
      }
    }

    const windows = cached?.windows && cached.windows.length > 0 ? cached.windows : null
    let status = 'unread'
    if (isRefreshing) {
      status = 'refreshing'
    } else if (windows) {
      status = 'cached'
    } else if (cached?.lastError) {
      status = 'error'
    }
    return {
      id: account.id,
      label: account.label,
      email: account.email ?? cached?.email ?? null,
      subject: account.subject ?? cached?.subject ?? null,
      origin,
      active: false,
      status,
      windows,
      updatedAt: cached?.updatedAt ?? null,
      lastError: cached?.lastError ?? null,
      hasCredential,
      paused,
      inSwitchPool,
      recommendedSwitch: false,
      refreshing: isRefreshing,
      ...meta
    }
  })

  const maxUsedPct =
    typeof options.maxUsedPct === 'number' && Number.isFinite(options.maxUsedPct)
      ? options.maxUsedPct
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const fiveHourMaxUsedPct =
    typeof options.fiveHourMaxUsedPct === 'number' && Number.isFinite(options.fiveHourMaxUsedPct)
      ? options.fiveHourMaxUsedPct
      : null
  const weeklyMaxUsedPct =
    typeof options.weeklyMaxUsedPct === 'number' && Number.isFinite(options.weeklyMaxUsedPct)
      ? options.weeklyMaxUsedPct
      : null
  const strategy = normalizeAutoSwitchStrategy(options.strategy)
  const best = selectBestSwitchCandidate(rows, {
    nowMs,
    maxUsedPct,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    strategy,
    allowUnread: false
  })
  if (best.candidate) {
    for (const row of rows) {
      row.recommendedSwitch = row.id === best.candidate.id
    }
  }

  return sortAccountsForDisplay(rows, { nowMs, maxUsedPct, fiveHourMaxUsedPct, weeklyMaxUsedPct, strategy })
}

/** Back-compat helper: attaches the live active reading onto the roster while honoring any optional cache. */
export function attachQuotaToAccounts(roster, windows, options = {}) {
  return mergeAccountsWithCache(roster, windows, options)
}

function defaultRunOrca() {
  const prepared = envForAgy(process.env)
  return new Promise((resolve, reject) => {
    execFile(
      'orca',
      ['account', 'list', '--agent', 'antigravity', '--json'],
      {
        timeout: 8_000,
        maxBuffer: 256 * 1024,
        cwd: tmpdir(),
        env: prepared.env,
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(stdout ?? '')
      }
    )
  })
}

export async function listAntigravityAccounts(options = {}) {
  const run = options.runOrca ?? defaultRunOrca
  try {
    const payload = JSON.parse(await run())
    return parseAntigravityAccountList(payload)
  } catch {
    return { accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null }
  }
}

function unquoteAssignment(value) {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/** Read `export KEY=value` lines. Whole-value `$OTHER` references resolve to earlier keys. */
export function proxyAssignmentsFromText(text) {
  const assigned = {}
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const match = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!match || !PROXY_KEYS.includes(match[1])) {
      continue
    }
    let value = unquoteAssignment(match[2])
    const reference = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value)
    if (reference) {
      value = assigned[reference[1]] ?? ''
    }
    if (value) {
      assigned[match[1]] = value
    }
  }
  return assigned
}

export function proxyAssignmentsFromScutil(text) {
  const fields = {}
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9]+)\s*:\s*(\S+)\s*$/.exec(raw)
    if (match) {
      fields[match[1]] = match[2]
    }
  }
  const assigned = {}
  if (fields.HTTPEnable === '1' && fields.HTTPProxy && fields.HTTPPort) {
    const url = `http://${fields.HTTPProxy}:${fields.HTTPPort}`
    assigned.HTTP_PROXY = url
    assigned.http_proxy = url
  }
  if (fields.HTTPSEnable === '1' && fields.HTTPSProxy && fields.HTTPSPort) {
    const url = `http://${fields.HTTPSProxy}:${fields.HTTPSPort}`
    assigned.HTTPS_PROXY = url
    assigned.https_proxy = url
    assigned.ALL_PROXY = assigned.ALL_PROXY ?? url
    assigned.all_proxy = assigned.all_proxy ?? url
  }
  return assigned
}

function proxyFileHasEndpoint(assigned) {
  return PROXY_PRESENT_KEYS.some((key) => typeof assigned[key] === 'string' && assigned[key].length > 0)
}

export function loadProxyAssignments(options = {}) {
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
  const home = options.home ?? homedir()
  const filePath = options.proxyFilePath ?? join(home, '.config', 'shell', 'proxy.env')
  try {
    const fromFile = proxyAssignmentsFromText(readFile(filePath))
    if (proxyFileHasEndpoint(fromFile)) {
      return { source: 'shell-file', assignments: fromFile }
    }
  } catch {
    // The shell proxy file is optional. The system proxy is the fallback.
  }
  const runScutil = options.runScutil ?? (() => execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 }))
  try {
    const fromScutil = proxyAssignmentsFromScutil(runScutil())
    if (proxyFileHasEndpoint(fromScutil)) {
      return { source: 'scutil', assignments: fromScutil }
    }
  } catch {
    // scutil is macOS-only. A missing proxy is reported by the caller.
  }
  return { source: 'none', assignments: {} }
}

/** Orca's plugin host does not source the login shell, so agy would otherwise dial Google directly and hang. */
export function envForAgy(baseEnv = process.env, options = {}) {
  const env = { ...baseEnv }
  const home = options.home ?? (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir())
  if (!env.HOME) {
    env.HOME = home
  }
  const current = typeof env.PATH === 'string' ? env.PATH.split(':').filter(Boolean) : []
  const extras = [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  env.PATH = [...extras.filter((entry) => !current.includes(entry)), ...current].join(':')
  if (proxyFileHasEndpoint(env)) {
    return { env, proxySource: 'env' }
  }
  const loaded = loadProxyAssignments({ ...options, home })
  Object.assign(env, loaded.assignments)
  return { env, proxySource: loaded.source }
}

function defaultRun(bin, context = {}) {
  const prepared = context.env ? { env: context.env, proxySource: context.proxySource ?? 'env' } : envForAgy(process.env)
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'],
      {
        timeout: FETCH_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        cwd: tmpdir(),
        env: prepared.env,
        stdio: AGY_STDIO,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const out = stdout ?? ''
        const errText = stderr ?? ''
        if (error && out.trim().length === 0 && (error.killed || error.code === 'ENOENT' || errText.trim().length === 0)) {
          const wrapped = new Error(error.killed ? 'agy timed out' : error.message)
          wrapped.kind = error.killed ? 'timeout' : 'spawn'
          wrapped.proxySource = prepared.proxySource
          reject(wrapped)
          return
        }
        resolve({ stdout: out, stderr: errText })
      }
    )
  })
}

function interpretParsedQuota(parsed, logDiagnostic = null) {
  if (parsed.kind === 'ok') {
    return { windows: parsed.windows }
  }
  if (parsed.kind === 'prompt') {
    const error = new Error('agy treated /usage as a prompt. Orca stopped polling so it does not spend quota.')
    error.kind = 'prompt'
    throw error
  }
  if (parsed.kind === 'signed_out') {
    const error = new Error('agy is not signed in. Run agy in a terminal and sign in.')
    error.kind = 'signed_out'
    throw error
  }
  if (parsed.kind === 'tos_disabled') {
    const error = new Error(TOS_DISABLED_MESSAGE)
    error.kind = 'tos_disabled'
    throw error
  }
  if (
    parsed.kind === 'region_unsupported' ||
    parsed.kind === 'verification_required' ||
    parsed.kind === 'account_ineligible' ||
    parsed.kind === 'official_error'
  ) {
    const error = new Error(parsed.message || 'agy reported an account error.')
    error.kind = parsed.kind
    throw error
  }
  if (parsed.kind === 'transient') {
    const error = new Error('agy quota read hit a transient network error')
    error.kind = 'transient'
    throw error
  }
  if (logDiagnostic && typeof logDiagnostic.kind === 'string' && typeof logDiagnostic.message === 'string') {
    const error = new Error(logDiagnostic.message)
    error.kind = logDiagnostic.kind
    throw error
  }
  const error = new Error('agy did not report quota.')
  error.kind = 'no_quota'
  throw error
}

export async function readAgyQuota(options = {}) {
  const bin = options.bin ?? (await findAgyBinary(options))
  if (!bin) {
    const error = new Error('agy was not found. Install the Antigravity CLI or set AGY_BIN.')
    error.kind = 'no_binary'
    throw error
  }
  const run = options.run ?? defaultRun
  const startedAtMs = typeof options.now === 'function' ? options.now() : Date.now()
  const prepared = envForAgy(options.env ?? process.env, options)
  const result = await run(bin, { env: prepared.env, proxySource: prepared.proxySource, stdio: AGY_STDIO })
  const parsed = parseAgyUsageOutput(result.stdout, result.stderr)
  let logDiagnostic = result.logDiagnostic ?? null
  if (parsed.kind === 'empty' && !logDiagnostic && (options.logDir || !options.run)) {
    const logDir = options.logDir ?? agyCliLogDir(options.home ?? prepared.env.HOME)
    logDiagnostic = await findOfficialErrorSince(logDir, startedAtMs - 2_000, { filePrefix: 'cli-' }).catch(() => null)
  }
  return interpretParsedQuota(parsed, logDiagnostic)
}

export async function readAgyQuotaWithCredential(credentialContents, options = {}) {
  const bin = options.bin ?? (await findAgyBinary(options))
  if (!bin) {
    const error = new Error('agy was not found. Install the Antigravity CLI or set AGY_BIN.')
    error.kind = 'no_binary'
    throw error
  }
  const prepared = envForAgy(options.env ?? process.env, options)
  const runSandbox = options.runSandbox ?? runAgyQuotaInSandbox
  const result = await runSandbox({
    bin,
    credentialContents,
    env: prepared.env,
    proxySource: prepared.proxySource
  })
  const parsed = parseAgyUsageOutput(result.stdout, result.stderr)
  const quota = interpretParsedQuota(parsed, result.logDiagnostic ?? null)
  return { windows: quota.windows, refreshedCredential: result.refreshedCredential ?? null }
}

export function formatResetRelative(isoString, nowMs = Date.now()) {
  const targetMs = resetInstant(isoString)
  if (targetMs === null) {
    return '--'
  }
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) {
    return 'now'
  }
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) {
    return '<1m'
  }
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  }
  return `${minutes}m`
}

export function formatTimeAgo(isoOrMs, nowMs = Date.now()) {
  const ts = typeof isoOrMs === 'number' ? isoOrMs : typeof isoOrMs === 'string' ? Date.parse(isoOrMs) : Number.NaN
  if (!Number.isFinite(ts)) {
    return null
  }
  const diffMs = Math.max(0, nowMs - ts)
  if (diffMs < 60_000) {
    return '刚刚'
  }
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 60) {
    return `${mins} 分钟前`
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    return `${hours} 小时前`
  }
  const days = Math.floor(hours / 24)
  return `${days} 天前`
}

export function formatResetPassedCaption(isoOrMs, nowMs = Date.now()) {
  const ago = formatTimeAgo(isoOrMs, nowMs)
  if (!ago) {
    return '预计已重置'
  }
  return ago === '刚刚' ? '预计刚刚重置' : `预计已在 ${ago}重置`
}

export function formatResetCaption(isoOrMs, nowMs = Date.now()) {
  const targetMs = resetInstant(isoOrMs)
  if (targetMs === null) {
    return null
  }
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) {
    return '现在重置'
  }
  const totalSeconds = Math.floor(diffMs / 1000)
  if (totalSeconds < 60) {
    return `${Math.max(1, totalSeconds)} 秒后重置`
  }
  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes} 分 ${seconds} 秒后重置` : `${totalMinutes} 分钟后重置`
  }
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) {
    const parts = [`${days} 天`]
    if (hours > 0) parts.push(`${hours} 小时`)
    if (minutes > 0) parts.push(`${minutes} 分`)
    return `${parts.join(' ')}后重置`
  }
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟后重置` : `${hours} 小时后重置`
}

function localDateParts(ms, timeZone) {
  const options = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }
  if (timeZone) {
    options.timeZone = timeZone
  }
  const parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(new Date(ms))
  const map = {}
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value
    }
  }
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  return {
    year,
    month,
    day,
    monthStr: map.month,
    dayStr: map.day,
    hhmm: `${map.hour}:${map.minute}`,
    dayIndex: Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
  }
}

export function formatLocalTime(isoOrMs, nowMs = Date.now(), options = {}) {
  const ts = resetInstant(isoOrMs)
  if (ts === null) {
    return null
  }
  const target = localDateParts(ts, options.timeZone)
  const current = localDateParts(nowMs, options.timeZone)
  const dayDelta = target.dayIndex - current.dayIndex
  if (dayDelta === 0) {
    return target.hhmm
  }
  if (dayDelta === 1) {
    return `明天 ${target.hhmm}`
  }
  if (dayDelta === -1) {
    return `昨天 ${target.hhmm}`
  }
  if (target.year === current.year) {
    return `${target.monthStr}/${target.dayStr} ${target.hhmm}`
  }
  return `${target.year}/${target.monthStr}/${target.dayStr} ${target.hhmm}`
}

export function formatUpdatedSummary(isoOrMs, nowMs = Date.now(), options = {}) {
  const ago = formatTimeAgo(isoOrMs, nowMs)
  if (!ago) {
    return '尚未更新'
  }
  const local = formatLocalTime(isoOrMs, nowMs, options)
  return local ? `更新于 ${ago} · ${local}` : `更新于 ${ago}`
}

function headlineWindows(windows) {
  const summary = windows.filter((window) => window.summary)
  return summary.length > 0 ? summary : windows
}

export function computeQuotaTone(windows, warnThresholdPercent = DEFAULT_WARN_THRESHOLD_PERCENT) {
  const values = (windows ?? [])
    .map((window) => window.usedPct)
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
  if (values.length === 0) {
    return 'neutral'
  }
  const warn = clampInt(warnThresholdPercent, DEFAULT_WARN_THRESHOLD_PERCENT, 50, 99)
  const highest = Math.max(...values)
  if (highest >= 95) {
    return 'danger'
  }
  if (highest >= warn) {
    return 'warning'
  }
  return 'success'
}

export function formatStatusBarState(
  state,
  warnThresholdPercent = DEFAULT_WARN_THRESHOLD_PERCENT,
  nowMs = Date.now(),
  formatOptions = {}
) {
  const windows = state?.windows ?? null
  const status = state?.status ?? 'idle'
  const lastError = state?.lastError ?? null
  if (isTosDisabled(lastError)) {
    return {
      id: STATUS_BAR_ITEM_ID,
      icon: 'gauge',
      text: 'Agy 已停用',
      tone: 'danger',
      tooltip: TOS_DISABLED_MESSAGE
    }
  }
  if (isPersistentAccountBlock(lastError)) {
    const kind = lastError?.kind
    const text = kind === 'region_unsupported' ? 'Agy 地区受限' : 'Agy 不可用'
    return {
      id: STATUS_BAR_ITEM_ID,
      icon: 'gauge',
      text,
      tone: 'danger',
      tooltip: [lastError?.message || '账号受限', '点击刷新或切换账号'].filter(Boolean).join('\n')
    }
  }
  if (!windows || windows.length === 0) {
    if (status === 'error') {
      const kind = lastError?.kind
      const text =
        kind === 'signed_out'
          ? 'Agy 未登录'
          : kind === 'no_binary'
            ? 'Agy 未安装'
            : kind === 'prompt'
              ? 'Agy 停读'
              : kind === 'account_drift'
                ? 'Agy 串号防误读'
                : kind === 'region_unsupported'
                  ? 'Agy 地区受限'
                  : kind === 'verification_required'
                    ? 'Agy 需验证'
                    : kind === 'account_ineligible'
                      ? 'Agy 不可用'
                      : kind === 'official_error'
                        ? 'Agy 报错'
                        : 'Agy 失败'
      const tone =
        kind === 'signed_out' || kind === 'no_binary'
          ? 'neutral'
          : kind === 'prompt' ||
              kind === 'region_unsupported' ||
              kind === 'verification_required' ||
              kind === 'account_ineligible'
            ? 'danger'
            : 'warning'
      return {
        id: STATUS_BAR_ITEM_ID,
        icon: 'gauge',
        text,
        tone,
        tooltip: ['Antigravity 额度不可用', lastError?.message, '点击重试'].filter(Boolean).join('\n')
      }
    }
    return {
      id: STATUS_BAR_ITEM_ID,
      icon: 'gauge',
      text: 'Agy --',
      tone: 'neutral',
      tooltip: 'Antigravity 额度（点击刷新）'
    }
  }

  const headline = headlineWindows(windows)
    .map((window) => `${window.groupShort} ${window.usedPct}%`)
    .join(' · ')
  const stale = status === 'stale'
  const text = stale ? `Agy ${headline} !` : `Agy ${headline}`
  let tone = computeQuotaTone(windows, warnThresholdPercent)
  if (stale && tone === 'success') {
    tone = 'warning'
  }
  const header = state.updatedAt
    ? `Antigravity 额度（${formatUpdatedSummary(state.updatedAt, nowMs, formatOptions)}）`
    : 'Antigravity 额度'
  const lines = [header]
  for (const window of windows) {
    const resetTs = resetInstant(window.resetsAt)
    const passed = stale && resetTs !== null && resetTs <= nowMs
    const caption = passed
      ? formatResetPassedCaption(window.resetsAt, nowMs)
      : formatResetCaption(window.resetsAt, nowMs)
    const localReset = formatLocalTime(window.resetsAt, nowMs, formatOptions)
    if (caption && localReset) {
      lines.push(`${window.label}: ${window.usedPct}% 已用 · ${caption}（${localReset}）`)
    } else if (caption) {
      lines.push(`${window.label}: ${window.usedPct}% 已用 · ${caption}`)
    } else {
      lines.push(`${window.label}: ${window.usedPct}% 已用`)
    }
  }
  if (typeof state.accountCount === 'number' && state.accountCount > 1) {
    const cachedCount = typeof state.cachedCount === 'number' ? state.cachedCount : 0
    if (cachedCount > 1) {
      lines.push(`已保存 ${state.accountCount} 个账号（已读取 ${cachedCount} 个），显示当前登录`)
    } else {
      lines.push(`已保存 ${state.accountCount} 个账号，显示当前登录`)
    }
  }
  if (state.omp && typeof state.omp.accountCount === 'number' && state.omp.accountCount > 0) {
    lines.push(
      state.omp.pinnedCount > 0
        ? `OMP 已钉 (${state.omp.accountCount}号)`
        : state.omp.policyMode === 'priority'
          ? `OMP 按序 (${state.omp.accountCount}号)`
          : `OMP 轮询 (${state.omp.accountCount}号)`
    )
  }
  if (stale && lastError?.message) {
    lines.push(`缓存: ${lastError.message}`)
  }
  lines.push('点击刷新')
  let tooltip = lines.join('\n')
  if (tooltip.length > 256) {
    const compact = lines.filter((line) => !line.startsWith('已保存 ') && !line.startsWith('OMP '))
    tooltip = compact.join('\n')
  }
  if (tooltip.length > 256) {
    tooltip = `${tooltip.slice(0, 255)}…`
  }
  return { id: STATUS_BAR_ITEM_ID, icon: 'gauge', text, tone, tooltip }
}

function makeSafeError(kind, message) {
  const error = new Error(message)
  error.kind = kind
  return error
}

function delayMs(ms) {
  if (!ms || ms <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
  })
}

const CLOCK_TICK_INTERVAL_MS = 60_000
const BACKUP_RESET_SOON_MS = 30 * 60 * 1000
const BACKUP_FIVE_HOUR_RATE_CAP_PCT = 90
const DEFAULT_BACKUP_REFRESH_RETRY_COOLDOWN_MS = 30 * 60 * 1000
const PRE_SWITCH_BACKUP_REFRESH_RETRY_COOLDOWN_MS = 5 * 60 * 1000
const PRE_SWITCH_BACKUP_REFRESH_LIMIT = 3

export function createAgyQuotaController(orca, options = {}) {
  const now = options.now ?? (() => Date.now())
  const fetchQuota = options.fetchQuota ?? (() => readAgyQuota(options))
  const fetchQuotaWithCredential =
    options.fetchQuotaWithCredential ?? ((credentialContents) => readAgyQuotaWithCredential(credentialContents, options))
  const fetchRoster = options.fetchRoster ?? (async () => ({ accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null }))
  const fetchPausedAccountIds = options.fetchPausedAccountIds ?? (async () => [])
  const readHostCredential = options.readNativeCredential ?? (() => readNativeHostCredential(options))
  const selectOrcaAccount =
    options.selectOrcaAccount ??
    ((accountId) => selectOrcaAntigravityAccount(accountId, { env: envForAgy(options.env ?? process.env, options).env }))
  const authManager = options.authManager ?? createInteractiveAuthManager({ now, ...(options.authOptions ?? {}) })
  const openBrowserUrl = options.openAuthUrl ?? ((url) => openAuthUrlInBrowser(url, options))
  const loadLedger =
    options.loadSubscriptionLedger ??
    ((csvPath) => loadSubscriptionLedger(csvPath ? { ...options, csvPath } : options))
  const sleep = options.sleep ?? delayMs
  const batchStaggerMs = options.batchStaggerMs ?? DEFAULT_BATCH_STAGGER_MS
  const scheduleInterval = options.setInterval ?? setInterval
  const cancelInterval = options.clearInterval ?? clearInterval
  const listPairedServers = options.listPairedServers ?? (() => listPairedOrcaServers(options))
  const invokeRemoteAction =
    options.invokeRemoteAction ?? ((server, payload) => invokeRemoteAntigravityAction(server, payload, options))
  const checkLocalAgy =
    options.hasLocalAgy ??
    (options.fetchQuota ? async () => true : async () => Boolean(options.bin ?? (await findAgyBinary(options))))
  const fetchGlobalResetFeed =
    options.fetchGlobalResetFeed ??
    (options.fetchQuota
      ? async () => ''
      : (url) => fetchResetFeedText(url, { env: envForAgy(options.env ?? process.env, options).env }))
  const fetchResetForecastText =
    options.fetchResetForecastText ??
    (options.fetchQuota
      ? async () => ''
      : (url) => fetchResetFeedText(url, { env: envForAgy(options.env ?? process.env, options).env }))
  const autoSwitchCooldownMs = options.autoSwitchCooldownMs ?? DEFAULT_AUTO_SWITCH_COOLDOWN_MS
  const autoSwitchPingPongMs = options.autoSwitchPingPongMs ?? DEFAULT_AUTO_SWITCH_PINGPONG_MS
  const hasCustomResetFeedPollMs = options.resetFeedPollMs !== undefined
  const resetFeedPollMs = options.resetFeedPollMs ?? DEFAULT_RESET_FEED_POLL_MS
  const backupRefreshEnabled =
    options.backupRefreshEnabled ?? (!options.fetchQuota || Boolean(options.fetchQuotaWithCredential))
  const backupRefreshMaxAgeMs = options.backupRefreshMaxAgeMs ?? SWITCH_READING_MAX_AGE_MS
  const backupRefreshRetryCooldownMs =
    options.backupRefreshRetryCooldownMs ?? DEFAULT_BACKUP_REFRESH_RETRY_COOLDOWN_MS
  const findServiceDisabled =
    options.findServiceDisabled ??
    (options.fetchQuota ? async () => null : (sinceMs) => findTosDisabledSince(agyCliLogDir(options.home), sinceMs))
  const findPersistentAccountBlocks =
    options.findPersistentAccountBlocks ??
    (options.fetchQuota
      ? async () => ({ byEmail: new Map(), unattributed: null })
      : (sinceMs) => findPersistentAccountBlocksSince(agyCliLogDir(options.home), sinceMs))
  const probeServiceDisabled =
    options.probeServiceDisabled ??
    (async (credentialContents) => {
      if (!credentialContents) {
        return null
      }
      const bin = options.bin ?? (await findAgyBinary(options))
      if (!bin) {
        return null
      }
      const prepared = envForAgy(options.env ?? process.env, options)
      try {
        const output = await runAgyInSandbox({
          bin,
          credentialContents,
          env: prepared.env,
          proxySource: prepared.proxySource,
          args: ['-p', 'ok', '--output-format', 'json', '--print-timeout', '15s'],
          timeoutMs: 20_000
        })
        const blob = `${output.stdout ?? ''}\n${output.stderr ?? ''}`
        if (isTosDisabledText(blob)) {
          return true
        }
        const classified = classifyOfficialAgyError(blob)
        if (classified && isPersistentAccountBlock(classified)) {
          return { kind: classified.kind, message: classified.message }
        }
        if (/"status"\s*:\s*"SUCCESS"/.test(blob)) {
          return false
        }
        return null
      } catch (error) {
        const blob = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}\n${error instanceof Error ? error.message : ''}`
        const classified = classifyOfficialAgyError(blob)
        if (classified && isPersistentAccountBlock(classified)) {
          return { kind: classified.kind, message: classified.message }
        }
        return null
      }
    })
  const weeklyWakeupRandom = options.weeklyWakeupRandom ?? Math.random
  const weeklyWakeupPollMs = options.weeklyWakeupPollMs ?? WEEKLY_WAKEUP_POLL_MS
  const weeklyWakeupCooldownMs = options.weeklyWakeupCooldownMs ?? WEEKLY_WAKEUP_COOLDOWN_MS
  const runWeeklyWakeupPing =
    options.runWeeklyWakeupPing ??
    (async ({ credentialContents, bucket }) => {
      if (!credentialContents) {
        return { ok: false, kind: 'no_credential', message: '未保存令牌' }
      }
      const bin = options.bin ?? (await findAgyBinary(options))
      if (!bin) {
        return { ok: false, kind: 'no_binary', message: '找不到 agy' }
      }
      const prepared = envForAgy(options.env ?? process.env, options)
      try {
        const output = await runAgyInSandbox({
          bin,
          credentialContents,
          env: prepared.env,
          proxySource: prepared.proxySource,
          args: buildWeeklyWakeupArgs(bucket),
          timeoutMs: 35_000
        })
        const blob = `${output.stdout ?? ''}\n${output.stderr ?? ''}`
        if (isTosDisabledText(blob)) {
          return {
            ok: false,
            kind: 'tos_disabled',
            message: TOS_DISABLED_MESSAGE,
            refreshedCredential: output.refreshedCredential
          }
        }
        const classified = classifyOfficialAgyError(blob)
        if (classified && isPersistentAccountBlock(classified)) {
          return {
            ok: false,
            kind: classified.kind,
            message: classified.message,
            refreshedCredential: output.refreshedCredential
          }
        }
        if (/"status"\s*:\s*"SUCCESS"/.test(blob)) {
          return { ok: true, refreshedCredential: output.refreshedCredential }
        }
        const fallback = output.logDiagnostic ?? classified
        return {
          ok: false,
          kind: fallback?.kind ?? 'wakeup_error',
          message: fallback?.message ?? 'agy ping 未返回 SUCCESS',
          refreshedCredential: output.refreshedCredential
        }
      } catch (error) {
        const kind = typeof error?.kind === 'string' ? error.kind : 'wakeup_error'
        return {
          ok: false,
          kind,
          message: error instanceof Error ? error.message.slice(0, 180) : 'agy ping 失败'
        }
      }
    })
  const remoteSyncPollMs = options.remoteSyncPollMs ?? REMOTE_SYNC_POLL_MS
  const remoteBusyPollMs = options.remoteBusyPollMs ?? REMOTE_BUSY_POLL_MS
  const fetchOmpStatus =
    options.fetchOmpStatus ??
    (options.fetchQuota
      ? async () => ({ listed: [], usage: { generatedAt: null, byEmail: new Map() }, policies: [] })
      : () => readOmpStatus({ ...options, env: envForAgy(options.env ?? process.env, options).env }))
  const writeOmpPin =
    options.writeOmpPin ??
    ((targetEmail, pinOpts = {}) =>
      writeOmpPinPolicy(targetEmail, { ...options, ...pinOpts, env: envForAgy(options.env ?? process.env, options).env }))

  let config = {
    uiLanguage: 'auto',
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    warnThresholdPercent: DEFAULT_WARN_THRESHOLD_PERCENT,
    subscriptionCsvPath: '',
    remoteServer: '',
    autoSwitchEnabled: false,
    autoSwitchStrategy: DEFAULT_AUTO_SWITCH_STRATEGY,
    autoSwitchThresholdPercent: DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT,
    autoSwitchMode: DEFAULT_AUTO_SWITCH_MODE,
    burstPollIntervalMinutes: DEFAULT_BURST_POLL_INTERVAL_MINUTES,
    burstFiveHourThresholdPercent: DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT,
    burstWeeklyThresholdPercent: DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT,
    autoSwitchManualHoldMinutes: DEFAULT_MANUAL_SWITCH_HOLD_MINUTES,
    globalResetFeedEnabled: true,
    globalResetFeedUrl: DEFAULT_GLOBAL_RESET_FEED_URL,
    autoWakeupEnabled: false,
    autoWakeupScope: DEFAULT_WEEKLY_WAKEUP_SCOPE
  }
  let cache = sanitizeStoredCache(null)
  let cacheLoaded = false
  let remotePrefLoaded = false
  let remoteSourcePref = null
  let remoteModeState = {
    mode: 'local',
    activeServer: null,
    availableServers: [],
    preference: 'auto'
  }
  let remoteAuthorizedCount = 0
  let remoteAutoSwitchEnabled = false
  let remoteAutoSwitchMode = DEFAULT_AUTO_SWITCH_MODE
  let remoteEffectivePollIntervalMinutes = DEFAULT_POLL_INTERVAL_MINUTES
  let remoteBurstPollIntervalMinutes = DEFAULT_BURST_POLL_INTERVAL_MINUTES
  let remoteBurstFiveHourThresholdPercent = DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT
  let remoteBurstWeeklyThresholdPercent = DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT
  let remoteAutoSwitchStrategy = DEFAULT_AUTO_SWITCH_STRATEGY
  let remoteAutoSwitchThresholdPercent = DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  let remoteAutoSwitchManualHoldMinutes = DEFAULT_MANUAL_SWITCH_HOLD_MINUTES
  let remoteManualHold = null
  let remoteAutoSwitchPlan = null
  let remoteLastAutoSwitch = null
  let remoteLastGlobalReset = null
  let remoteResetForecast = null
  let remoteResetChecking = false
  let remoteAutoWakeupEnabled = false
  let remoteAutoWakeupScope = DEFAULT_WEEKLY_WAKEUP_SCOPE
  let remoteWeeklyWakeup = { pending: [], recent: [] }
  let remoteRecommendedSwitchAccountId = null
  let remoteRecommendedSwitchLabel = null
  let remoteRecommendedSwitchGeminiUsedPct = null
  let remoteSyncTimer = null
  let remoteBusyTimer = null
  let lastRoster = { accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null }
  let lastPausedIds = []
  let state = { status: 'idle', windows: null, accounts: null, accountCount: 0, cachedCount: 0, updatedAt: null, lastError: null, omp: null }
  let ompState = {
    status: 'idle',
    provider: OMP_PROVIDER,
    policyMode: 'auto',
    accounts: [],
    accountCount: 0,
    pinnedEmail: null,
    pinnedCount: 0,
    policyCount: 0,
    updatedAt: null,
    lastError: null,
    refreshing: false,
    pinningEmail: null
  }
  let inFlightOmpRefresh = null
  let syncing = { running: false, kind: null, done: 0, total: 0, message: null, error: null }
  let switchingAccountId = null
  let resetChecking = false
  let lastResetFeedCheckAtMs = 0
  let lastBlockLogScanAtMs = null
  let lastAutoSwitchAtMs = 0
  let lastAutoSwitch = null
  const recentAutoSwitchFromIds = new Map()
  const lastBackupRefreshAttemptById = new Map()
  const refreshingIds = new Set()
  let pollTimer = null
  let clockTimer = null
  let rosterTimer = null
  let wakeupTimer = null
  let inFlightWakeupTick = null
  let currentPollIntervalMs = null
  let nextRefreshAt = null
  let lastStatusBarSignature = null
  let inFlightRefresh = null
  let inFlightBatch = null
  let promptLatched = false
  let disposed = false

  async function hostCallSafe(method, params) {
    try {
      return await orca.host.call(method, params)
    } catch {
      return null
    }
  }

  async function loadCache() {
    if (cacheLoaded) {
      return cache
    }
    cacheLoaded = true
    const response = await hostCallSafe('storage.get', { key: STORAGE_CACHE_KEY })
    if (response && response.value) {
      const rawAccounts = response.value.accounts
      cache = sanitizeStoredCache(response.value)
      if (rawAccounts && typeof rawAccounts === 'object' && !Array.isArray(rawAccounts)) {
        for (const [id, entry] of Object.entries(rawAccounts)) {
          const rawKind = typeof entry?.lastError?.kind === 'string' ? entry.lastError.kind : ''
          const rawMessage = typeof entry?.lastError?.message === 'string' ? entry.lastError.message : ''
          if (!isTransientQuotaFailure(rawKind, rawMessage)) {
            continue
          }
          if (cache.accounts[id]?.lastError == null) {
            await persistCache()
            break
          }
        }
      }
    }
    return cache
  }

  async function persistCache() {
    await hostCallSafe('storage.set', {
      key: STORAGE_CACHE_KEY,
      value: { ...cache, autoSwitchOverride: null }
    })
  }

  async function loadRemotePref() {
    if (remotePrefLoaded) {
      return remoteSourcePref
    }
    remotePrefLoaded = true
    const response = await hostCallSafe('storage.get', { key: STORAGE_REMOTE_PREF_KEY })
    const raw = typeof response?.value === 'string' ? response.value.trim() : ''
    remoteSourcePref = raw || null
    return remoteSourcePref
  }

  function stopRemoteTimers() {
    if (remoteSyncTimer !== null) {
      cancelInterval(remoteSyncTimer)
      remoteSyncTimer = null
    }
    if (remoteBusyTimer !== null) {
      clearTimeout(remoteBusyTimer)
      remoteBusyTimer = null
    }
  }

  function ensureRemoteSyncPolling() {
    if (disposed || remoteModeState.mode !== 'remote') {
      stopRemoteTimers()
      return
    }
    startClock()
    if (remoteSyncTimer !== null || remoteSyncPollMs <= 0) {
      return
    }
    remoteSyncTimer = scheduleInterval(() => {
      if (disposed || remoteModeState.mode !== 'remote') {
        return
      }
      void refresh({ reason: 'remote-poll' })
    }, remoteSyncPollMs)
    if (remoteSyncTimer && typeof remoteSyncTimer.unref === 'function') {
      remoteSyncTimer.unref()
    }
  }

  function scheduleRemoteBusyFollowup() {
    if (remoteBusyTimer !== null) {
      clearTimeout(remoteBusyTimer)
      remoteBusyTimer = null
    }
    if (disposed || remoteModeState.mode !== 'remote' || !syncing.running || remoteBusyPollMs <= 0) {
      return
    }
    remoteBusyTimer = setTimeout(() => {
      remoteBusyTimer = null
      if (disposed || remoteModeState.mode !== 'remote') {
        return
      }
      void proxyRemoteAction('quota.get').catch(() => {})
    }, remoteBusyPollMs)
    if (typeof remoteBusyTimer.unref === 'function') {
      remoteBusyTimer.unref()
    }
  }

  async function resolveDataSource() {
    await loadRemotePref()
    let servers = []
    try {
      const listed = listPairedServers()
      if (Array.isArray(listed)) {
        servers = listed
      }
    } catch {
      servers = []
    }
    const rawPref = remoteSourcePref || config.remoteServer || 'auto'
    const preference = rawPref === 'local' ? 'local' : rawPref === 'auto' || !rawPref ? 'auto' : rawPref

    if (preference === 'local') {
      remoteModeState = { mode: 'local', activeServer: null, availableServers: servers, preference: 'local' }
      stopRemoteTimers()
      return remoteModeState
    }

    if (preference === 'auto') {
      const localAvailable = await checkLocalAgy().catch(() => false)
      if (!localAvailable && servers.length > 0) {
        remoteModeState = { mode: 'remote', activeServer: servers[0], availableServers: servers, preference: 'auto' }
        stopPolling()
        ensureRemoteSyncPolling()
        return remoteModeState
      }
      remoteModeState = { mode: 'local', activeServer: null, availableServers: servers, preference: 'auto' }
      stopRemoteTimers()
      return remoteModeState
    }

    const matched = resolveTargetServer(servers, preference)
    if (matched) {
      remoteModeState = { mode: 'remote', activeServer: matched, availableServers: servers, preference: matched.id }
      stopPolling()
      ensureRemoteSyncPolling()
      return remoteModeState
    }

    remoteModeState = { mode: 'local', activeServer: null, availableServers: servers, preference }
    stopRemoteTimers()
    return remoteModeState
  }

  function applyRemoteSnapshot(remotePayload) {
    if (!remotePayload || typeof remotePayload !== 'object') {
      throw makeSafeError('remote_invalid', '远端主机返回了无效的额度数据')
    }
    state.status = typeof remotePayload.status === 'string' ? remotePayload.status : 'ok'
    state.windows = Array.isArray(remotePayload.windows)
      ? remotePayload.windows.map((window) => ({ ...window }))
      : null
    state.accounts = Array.isArray(remotePayload.accounts) ? copyAccounts(remotePayload.accounts) : []
    state.accountCount =
      typeof remotePayload.accountCount === 'number' ? remotePayload.accountCount : state.accounts.length
    state.cachedCount =
      typeof remotePayload.cachedCount === 'number'
        ? remotePayload.cachedCount
        : state.accounts.filter((a) => Array.isArray(a.windows) && a.windows.length > 0).length
    remoteAuthorizedCount =
      typeof remotePayload.authorizedCount === 'number'
        ? remotePayload.authorizedCount
        : state.accounts.filter((a) => a.hasCredential).length
    state.updatedAt = typeof remotePayload.updatedAt === 'string' ? remotePayload.updatedAt : null
    state.lastError = remotePayload.lastError ? { ...remotePayload.lastError } : null
    nextRefreshAt = typeof remotePayload.nextRefreshAt === 'string' ? remotePayload.nextRefreshAt : null
    promptLatched = remotePayload.promptLatched === true
    switchingAccountId = typeof remotePayload.switchingAccountId === 'string' ? remotePayload.switchingAccountId : null
    remoteAutoSwitchEnabled = remotePayload.autoSwitchEnabled === true
    remoteAutoSwitchMode = normalizeAutoSwitchMode(remotePayload.autoSwitchMode)
    remoteEffectivePollIntervalMinutes =
      typeof remotePayload.effectivePollIntervalMinutes === 'number' && Number.isFinite(remotePayload.effectivePollIntervalMinutes)
        ? remotePayload.effectivePollIntervalMinutes
        : remoteAutoSwitchMode === 'burst'
          ? DEFAULT_BURST_POLL_INTERVAL_MINUTES
          : DEFAULT_POLL_INTERVAL_MINUTES
    remoteBurstPollIntervalMinutes =
      typeof remotePayload.burstPollIntervalMinutes === 'number' && Number.isFinite(remotePayload.burstPollIntervalMinutes)
        ? remotePayload.burstPollIntervalMinutes
        : DEFAULT_BURST_POLL_INTERVAL_MINUTES
    remoteBurstFiveHourThresholdPercent =
      typeof remotePayload.burstFiveHourThresholdPercent === 'number' && Number.isFinite(remotePayload.burstFiveHourThresholdPercent)
        ? remotePayload.burstFiveHourThresholdPercent
        : DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT
    remoteBurstWeeklyThresholdPercent =
      typeof remotePayload.burstWeeklyThresholdPercent === 'number' && Number.isFinite(remotePayload.burstWeeklyThresholdPercent)
        ? remotePayload.burstWeeklyThresholdPercent
        : DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT
    remoteAutoSwitchStrategy = normalizeAutoSwitchStrategy(remotePayload.autoSwitchStrategy)
    remoteAutoSwitchThresholdPercent =
      typeof remotePayload.autoSwitchThresholdPercent === 'number'
        ? remotePayload.autoSwitchThresholdPercent
        : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
    remoteAutoSwitchManualHoldMinutes = normalizeManualSwitchHoldMinutes(
      remotePayload.autoSwitchManualHoldMinutes,
      DEFAULT_MANUAL_SWITCH_HOLD_MINUTES
    )
    remoteManualHold =
      remotePayload.manualHold && typeof remotePayload.manualHold === 'object' ? { ...remotePayload.manualHold } : null
    remoteAutoSwitchPlan =
      remotePayload.autoSwitchPlan && typeof remotePayload.autoSwitchPlan === 'object'
        ? { ...remotePayload.autoSwitchPlan }
        : null
    remoteLastAutoSwitch =
      remotePayload.lastAutoSwitch && typeof remotePayload.lastAutoSwitch === 'object'
        ? { ...remotePayload.lastAutoSwitch }
        : null
    remoteLastGlobalReset = sanitizeLastGlobalReset(remotePayload.lastGlobalReset)
    remoteResetForecast = sanitizeResetForecast(remotePayload.resetForecast)
    remoteResetChecking = remotePayload.resetChecking === true
    remoteAutoWakeupEnabled = remotePayload.autoWakeupEnabled === true
    remoteAutoWakeupScope = normalizeWeeklyWakeupScope(remotePayload.autoWakeupScope)
    remoteWeeklyWakeup =
      remotePayload.weeklyWakeup && typeof remotePayload.weeklyWakeup === 'object'
        ? {
            pending: Array.isArray(remotePayload.weeklyWakeup.pending) ? remotePayload.weeklyWakeup.pending : [],
            recent: Array.isArray(remotePayload.weeklyWakeup.recent) ? remotePayload.weeklyWakeup.recent : []
          }
        : { pending: [], recent: [] }
    remoteRecommendedSwitchAccountId =
      typeof remotePayload.recommendedSwitchAccountId === 'string' ? remotePayload.recommendedSwitchAccountId : null
    remoteRecommendedSwitchLabel =
      typeof remotePayload.recommendedSwitchLabel === 'string' ? remotePayload.recommendedSwitchLabel : null
    remoteRecommendedSwitchGeminiUsedPct =
      typeof remotePayload.recommendedSwitchGeminiUsedPct === 'number'
        ? remotePayload.recommendedSwitchGeminiUsedPct
        : null
    syncing =
      remotePayload.syncing && typeof remotePayload.syncing === 'object'
        ? {
            running: remotePayload.syncing.running === true,
            kind: remotePayload.syncing.kind ?? null,
            done: remotePayload.syncing.done ?? 0,
            total: remotePayload.syncing.total ?? 0,
            message: remotePayload.syncing.message ?? null,
            error: remotePayload.syncing.error ?? null
          }
        : { running: false, kind: null, done: 0, total: 0, message: null, error: null }
    scheduleRemoteBusyFollowup()
  }

  async function proxyRemoteAction(op, extra = {}) {
    const source = await resolveDataSource()
    if (source.mode !== 'remote' || !source.activeServer) {
      throw makeSafeError('remote_unavailable', '未找到可用的远端 Orca 服务器')
    }
    const server = source.activeServer
    const remoteState = await invokeRemoteAction(server, { op, ...extra })
    if (disposed) {
      return getPublicState()
    }
    applyRemoteSnapshot(remoteState)
    await syncStatusBar()
    postStateToPanels()
    return getPublicState()
  }

  async function saveCredential(accountId, contents) {
    const parsed = parseNativeCredential(contents)
    const response = await orca.host.call('secrets.set', { key: secretKeyForAccount(accountId), value: parsed.contents })
    if (!response || response.ok !== true) {
      throw makeSafeError('secret_store_error', '无法将凭证写入插件加密库')
    }
    if (!cache.credentialAccountIds.includes(accountId)) {
      cache.credentialAccountIds.push(accountId)
    }
    await persistCache()
    return parsed
  }

  async function loadCredential(accountId) {
    const response = await hostCallSafe('secrets.get', { key: secretKeyForAccount(accountId) })
    const value = response && typeof response.value === 'string' && response.value.length > 0 ? response.value : null
    if (!value && cache.credentialAccountIds.includes(accountId)) {
      cache.credentialAccountIds = cache.credentialAccountIds.filter((id) => id !== accountId)
      await persistCache()
    }
    return value
  }

  async function deleteCredential(accountId, { persist = true } = {}) {
    await hostCallSafe('secrets.delete', { key: secretKeyForAccount(accountId) })
    cache.credentialAccountIds = cache.credentialAccountIds.filter((id) => id !== accountId)
    if (persist) {
      await persistCache()
    }
  }

  function rebuildAccounts() {
    let ledger = null
    try {
      ledger = loadLedger(config.subscriptionCsvPath || undefined)
    } catch {
      ledger = null
    }
    const thresholds = effectiveSwitchThresholds()
    const accounts = mergeAccountsWithCache(lastRoster, state.windows, {
      cache,
      ledger,
      credentialIds: cache.credentialAccountIds,
      switchPoolDisabledIds: cache.switchPoolDisabledIds,
      pausedAccountIds: lastPausedIds,
      refreshingIds,
      activeUpdatedAt: state.updatedAt,
      activeStatus: state.status,
      activeError: state.lastError,
      maxUsedPct: thresholds.maxUsedPct,
      fiveHourMaxUsedPct: thresholds.fiveHourPct,
      weeklyMaxUsedPct: thresholds.weeklyPct,
      strategy: effectiveAutoSwitchStrategy(),
      nowMs: now()
    })
    state.accounts = accounts
    state.accountCount = accounts.length
    state.cachedCount = accounts.filter((account) => Array.isArray(account.windows) && account.windows.length > 0).length
    return accounts
  }

  function copyAccounts(accounts) {
    if (!Array.isArray(accounts)) {
      return null
    }
    return accounts.map((account) => ({
      id: account.id,
      label: account.label,
      origin: account.origin ?? 'orca',
      active: account.active === true,
      status: account.status,
      updatedAt: account.updatedAt ?? null,
      lastError: account.lastError ? { ...account.lastError } : null,
      hasCredential: account.hasCredential === true,
      paused: account.paused === true,
      inSwitchPool: account.inSwitchPool !== false && (account.origin ?? 'orca') !== 'local' && account.paused !== true,
      recommendedSwitch: account.recommendedSwitch === true,
      refreshing: account.refreshing === true,
      plan: account.plan ?? null,
      expiresAt: account.expiresAt ?? null,
      expiryNote: account.expiryNote ?? null,
      autoRenew: account.autoRenew === true,
      metaSource: account.metaSource ?? null,
      windows: Array.isArray(account.windows) ? account.windows.map((window) => ({ ...window })) : null
    }))
  }

  function effectiveAutoSwitchMode() {
    if (remoteModeState.mode === 'remote') {
      return remoteAutoSwitchMode
    }
    return cache.autoSwitchModeOverride ?? config.autoSwitchMode ?? DEFAULT_AUTO_SWITCH_MODE
  }

  function effectivePollIntervalMinutes() {
    if (remoteModeState.mode === 'remote') {
      return remoteEffectivePollIntervalMinutes
    }
    return effectiveAutoSwitchMode() === 'burst'
      ? config.burstPollIntervalMinutes
      : config.pollIntervalMinutes
  }

  function effectiveSwitchThresholds() {
    if (remoteModeState.mode === 'remote') {
      if (remoteAutoSwitchMode === 'burst') {
        return {
          fiveHourPct: remoteBurstFiveHourThresholdPercent,
          weeklyPct: remoteBurstWeeklyThresholdPercent,
          maxUsedPct: Math.max(remoteBurstFiveHourThresholdPercent, remoteBurstWeeklyThresholdPercent)
        }
      }
      return {
        fiveHourPct: remoteAutoSwitchThresholdPercent,
        weeklyPct: remoteAutoSwitchThresholdPercent,
        maxUsedPct: remoteAutoSwitchThresholdPercent
      }
    }
    if (effectiveAutoSwitchMode() === 'burst') {
      return {
        fiveHourPct: config.burstFiveHourThresholdPercent,
        weeklyPct: config.burstWeeklyThresholdPercent,
        maxUsedPct: Math.max(config.burstFiveHourThresholdPercent, config.burstWeeklyThresholdPercent)
      }
    }
    return {
      fiveHourPct: config.autoSwitchThresholdPercent,
      weeklyPct: config.autoSwitchThresholdPercent,
      maxUsedPct: config.autoSwitchThresholdPercent
    }
  }

  function effectiveAutoSwitchCooldownMs() {
    if (effectiveAutoSwitchMode() === 'burst') {
      return Math.min(autoSwitchCooldownMs, Math.max(60_000, Math.floor(config.burstPollIntervalMinutes * 60_000 * 0.8)))
    }
    return autoSwitchCooldownMs
  }

  function effectiveAutoSwitchEnabled() {
    if (remoteModeState.mode === 'remote') {
      return remoteAutoSwitchEnabled
    }
    if (typeof cache.autoSwitchPanelOverride === 'boolean') {
      return cache.autoSwitchPanelOverride
    }
    if (effectiveAutoSwitchMode() === 'burst') {
      return true
    }
    return cache.autoSwitchOverride !== null ? cache.autoSwitchOverride : config.autoSwitchEnabled === true
  }

  function effectiveAutoSwitchStrategy() {
    if (remoteModeState.mode === 'remote') {
      return remoteAutoSwitchStrategy
    }
    return cache.autoSwitchStrategyOverride ?? config.autoSwitchStrategy ?? DEFAULT_AUTO_SWITCH_STRATEGY
  }

  function effectiveAutoSwitchManualHoldMinutes() {
    if (remoteModeState.mode === 'remote') {
      return remoteAutoSwitchManualHoldMinutes
    }
    if (typeof cache.autoSwitchManualHoldMinutesOverride === 'number') {
      return normalizeManualSwitchHoldMinutes(cache.autoSwitchManualHoldMinutesOverride)
    }
    return normalizeManualSwitchHoldMinutes(config.autoSwitchManualHoldMinutes, DEFAULT_MANUAL_SWITCH_HOLD_MINUTES)
  }

  function clearManualHoldFields() {
    const had = Boolean(cache.manualSelectedAccountId || cache.manualSelectedAt || cache.manualSelectedBaselineDueAt)
    cache.manualSelectedAccountId = null
    cache.manualSelectedAt = null
    cache.manualSelectedBaselineDueAt = null
    return had
  }

  function computeManualHoldState(active, activeHeadroom, nowMs) {
    const holdMinutes = effectiveAutoSwitchManualHoldMinutes()
    const base = {
      active: false,
      accountId: null,
      accountLabel: null,
      startedAt: null,
      untilAt: null,
      remainingMs: 0,
      holdMinutes,
      expiredReason: null
    }
    if (holdMinutes <= 0 || !cache.manualSelectedAccountId || !active) {
      return base
    }
    if (cache.manualSelectedAccountId !== active.id) {
      return { ...base, expiredReason: 'account_changed' }
    }
    const startedMs = cache.manualSelectedAt ? Date.parse(cache.manualSelectedAt) : Number.NaN
    if (!Number.isFinite(startedMs)) {
      return { ...base, expiredReason: 'missing_timestamp' }
    }
    const untilMs = startedMs + holdMinutes * 60_000
    if (nowMs >= untilMs) {
      return { ...base, expiredReason: 'ttl_elapsed' }
    }
    const baselineMs = cache.manualSelectedBaselineDueAt ? Date.parse(cache.manualSelectedBaselineDueAt) : Number.NaN
    if (
      activeHeadroom?.known &&
      Number.isFinite(activeHeadroom.dueAtMs) &&
      Number.isFinite(baselineMs) &&
      activeHeadroom.dueAtMs >= baselineMs + PROACTIVE_DUE_MARGIN_MS
    ) {
      return { ...base, expiredReason: 'cycle_rollover' }
    }
    return {
      active: true,
      accountId: active.id,
      accountLabel: active.label || active.email || active.id,
      startedAt: cache.manualSelectedAt,
      untilAt: new Date(untilMs).toISOString(),
      remainingMs: Math.max(0, untilMs - nowMs),
      holdMinutes,
      expiredReason: null
    }
  }

  function effectiveAutoWakeupEnabled() {
    if (remoteModeState.mode === 'remote') {
      return remoteAutoWakeupEnabled
    }
    if (typeof cache.autoWakeupPanelOverride === 'boolean') {
      return cache.autoWakeupPanelOverride
    }
    return config.autoWakeupEnabled === true
  }

  function effectiveAutoWakeupScope() {
    if (remoteModeState.mode === 'remote') {
      return remoteAutoWakeupScope
    }
    return cache.autoWakeupScopeOverride ?? config.autoWakeupScope ?? DEFAULT_WEEKLY_WAKEUP_SCOPE
  }

  function enrichOmpAccounts(accounts, ledger) {
    if (!Array.isArray(accounts)) {
      return []
    }
    return accounts.map((account) => {
      const emailKey = normalizeEmail(account.email)?.toLowerCase() ?? null
      const fromCsv = emailKey && ledger instanceof Map ? ledger.get(emailKey) ?? null : null
      return {
        index: account.index,
        email: account.email,
        org: account.org ?? null,
        accountId: account.accountId ?? null,
        pinned: account.pinned === true,
        priority: account.priority ?? null,
        disabledCause: account.disabledCause ?? null,
        cooldownUntil: account.cooldownUntil ?? null,
        cooldownReason: account.cooldownReason ?? null,
        withoutUsage: account.withoutUsage === true,
        exhausted: account.exhausted === true,
        limits: Array.isArray(account.limits)
          ? account.limits.map((limit) => ({
              ...limit,
              modelUsages: Array.isArray(limit.modelUsages) ? limit.modelUsages.map((m) => ({ ...m })) : []
            }))
          : [],
        plan: account.plan ?? fromCsv?.plan ?? null,
        expiresAt: account.expiresAt ?? fromCsv?.expiresAt ?? null,
        expiryNote: account.expiryNote ?? fromCsv?.expiryNote ?? null,
        autoRenew: account.autoRenew === true || fromCsv?.autoRenew === true
      }
    })
  }

  function copyOmpState() {
    return {
      status: ompState.status,
      provider: ompState.provider,
      policyMode: ompState.policyMode ?? 'auto',
      accounts: enrichOmpAccounts(ompState.accounts, null),
      accountCount: ompState.accountCount,
      pinnedEmail: ompState.pinnedEmail,
      pinnedCount: ompState.pinnedCount,
      policyCount: ompState.policyCount,
      updatedAt: ompState.updatedAt,
      lastError: ompState.lastError ? { ...ompState.lastError } : null,
      refreshing: ompState.refreshing === true,
      pinningEmail: ompState.pinningEmail
    }
  }

  function syncStateOmpSummary() {
    state.omp = {
      status: ompState.status,
      policyMode: ompState.policyMode ?? 'auto',
      accountCount: ompState.accountCount,
      pinnedCount: ompState.pinnedCount
    }
  }

  function getPublicState() {
    const accounts = copyAccounts(state.accounts)
    const authorizedCount =
      remoteModeState.mode === 'remote'
        ? remoteAuthorizedCount
        : accounts
          ? accounts.filter((account) => account.hasCredential).length
          : cache.credentialAccountIds.length
    const cachedCount = accounts
      ? accounts.filter((account) => Array.isArray(account.windows) && account.windows.length > 0).length
      : state.cachedCount ?? 0
    let recommendedSwitchAccountId = null
    let recommendedSwitchLabel = null
    let recommendedSwitchGeminiUsedPct = null
    let recommendedSwitchBalancePct = null
    let manualHold = null
    let autoSwitchPlan = null
    const currentNowMs = now()
    if (remoteModeState.mode === 'remote') {
      recommendedSwitchAccountId = remoteRecommendedSwitchAccountId
      recommendedSwitchLabel = remoteRecommendedSwitchLabel
      recommendedSwitchGeminiUsedPct = remoteRecommendedSwitchGeminiUsedPct
      manualHold = remoteManualHold
        ? { ...remoteManualHold }
        : { active: false, holdMinutes: effectiveAutoSwitchManualHoldMinutes(), untilAt: null, remainingMs: 0 }
      autoSwitchPlan = remoteAutoSwitchPlan ? { ...remoteAutoSwitchPlan } : null
    } else {
      const strategy = effectiveAutoSwitchStrategy()
      const activeAccount = accounts ? accounts.find((account) => account.active) ?? null : null
      const activeWindows = state.windows ?? activeAccount?.windows ?? null
      const activeHeadroom = activeAccount
        ? strategySwitchHeadroom(activeWindows, strategy, currentNowMs, state.updatedAt ?? activeAccount.updatedAt ?? currentNowMs, activeAccount)
        : null
      const holdInfo = computeManualHoldState(activeAccount, activeHeadroom, currentNowMs)
      manualHold = {
        active: holdInfo.active,
        accountId: holdInfo.accountId,
        accountLabel: holdInfo.accountLabel,
        startedAt: holdInfo.startedAt,
        untilAt: holdInfo.untilAt,
        remainingMs: holdInfo.remainingMs,
        holdMinutes: holdInfo.holdMinutes
      }
      const thresholds = effectiveSwitchThresholds()
      if (accounts && accounts.length > 0) {
        const best = selectBestSwitchCandidate(accounts, {
          nowMs: currentNowMs,
          maxUsedPct: thresholds.maxUsedPct,
          fiveHourMaxUsedPct: thresholds.fiveHourPct,
          weeklyMaxUsedPct: thresholds.weeklyPct,
          strategy,
          allowUnread: true
        })
        if (best.candidate) {
          recommendedSwitchAccountId = best.candidate.id
          recommendedSwitchLabel = best.candidate.label
          recommendedSwitchGeminiUsedPct = best.geminiUsedPct
          recommendedSwitchBalancePct = best.geminiRemainingPct
        }
        const activeCooldownMs = effectiveAutoSwitchCooldownMs()
        const cooldownUntilMs =
          lastAutoSwitchAtMs > 0 && currentNowMs - lastAutoSwitchAtMs < activeCooldownMs
            ? lastAutoSwitchAtMs + activeCooldownMs
            : null
        const activeExclusions = []
        for (const [id, switchedAt] of recentAutoSwitchFromIds.entries()) {
          if (Number.isFinite(switchedAt) && currentNowMs - switchedAt < autoSwitchPingPongMs) {
            activeExclusions.push(id)
          }
        }
        autoSwitchPlan = buildAutoSwitchPlan({
          accounts,
          activeAccount,
          activeWindows,
          activeUpdatedAt: state.updatedAt ?? activeAccount?.updatedAt ?? currentNowMs,
          strategy,
          maxUsedPct: thresholds.maxUsedPct,
          fiveHourMaxUsedPct: thresholds.fiveHourPct,
          weeklyMaxUsedPct: thresholds.weeklyPct,
          nowMs: currentNowMs,
          manualHold,
          cooldownUntilMs,
          nextRefreshAt: promptLatched ? null : nextRefreshAt,
          excludeAccountIds: activeExclusions
        })
      }
    }
    const effectiveThresholds = effectiveSwitchThresholds()
    return {
      status: state.status,
      windows: state.windows ? state.windows.map((window) => ({ ...window })) : null,
      accounts,
      accountCount: state.accountCount ?? 0,
      authorizedCount,
      cachedCount,
      updatedAt: state.updatedAt,
      nextRefreshAt: promptLatched ? null : nextRefreshAt,
      lastError: state.lastError ? { ...state.lastError } : null,
      tone: formatStatusBarState(state, config.warnThresholdPercent, currentNowMs).tone,
      uiLanguage: config.uiLanguage,
      warnThresholdPercent: config.warnThresholdPercent,
      pollIntervalMinutes: config.pollIntervalMinutes,
      effectivePollIntervalMinutes: effectivePollIntervalMinutes(),
      burstPollIntervalMinutes:
        remoteModeState.mode === 'remote' ? remoteBurstPollIntervalMinutes : config.burstPollIntervalMinutes,
      burstFiveHourThresholdPercent:
        remoteModeState.mode === 'remote'
          ? remoteBurstFiveHourThresholdPercent
          : config.burstFiveHourThresholdPercent,
      burstWeeklyThresholdPercent:
        remoteModeState.mode === 'remote'
          ? remoteBurstWeeklyThresholdPercent
          : config.burstWeeklyThresholdPercent,
      effectiveThresholds,
      autoSwitchMode: effectiveAutoSwitchMode(),
      autoSwitchEnabled: effectiveAutoSwitchEnabled(),
      autoSwitchStrategy: effectiveAutoSwitchStrategy(),
      autoSwitchThresholdPercent:
        remoteModeState.mode === 'remote' ? remoteAutoSwitchThresholdPercent : config.autoSwitchThresholdPercent,
      autoSwitchManualHoldMinutes: effectiveAutoSwitchManualHoldMinutes(),
      manualHold,
      autoSwitchPlan,
      lastAutoSwitch: remoteModeState.mode === 'remote' ? remoteLastAutoSwitch : lastAutoSwitch ? { ...lastAutoSwitch } : null,
      globalResetFeedEnabled: config.globalResetFeedEnabled === true,
      lastGlobalReset:
        remoteModeState.mode === 'remote'
          ? remoteLastGlobalReset
          : cache.lastGlobalReset
            ? { ...cache.lastGlobalReset }
            : null,
      resetForecast:
        remoteModeState.mode === 'remote'
          ? remoteResetForecast
          : cache.resetForecast
            ? sanitizeResetForecast(cache.resetForecast)
            : null,
      resetChecking: remoteModeState.mode === 'remote' ? remoteResetChecking : resetChecking,
      autoWakeupEnabled: effectiveAutoWakeupEnabled(),
      autoWakeupScope: effectiveAutoWakeupScope(),
      weeklyWakeup:
        remoteModeState.mode === 'remote'
          ? remoteWeeklyWakeup
          : publicWeeklyWakeupSummary(cache.weeklyWakeupState),
      recommendedSwitchAccountId,
      recommendedSwitchLabel,
      recommendedSwitchGeminiUsedPct,
      recommendedSwitchBalancePct,
      promptLatched,
      switchingAccountId,
      syncing: { ...syncing },
      authSession: remoteModeState.mode === 'remote' ? null : authManager.getPublicSession(),
      remoteSource: {
        mode: remoteModeState.mode,
        activeServerId: remoteModeState.activeServer?.id ?? null,
        activeServerName: remoteModeState.activeServer?.name ?? null,
        preference: remoteModeState.preference,
        availableServers: remoteModeState.availableServers.map((s) => ({ id: s.id, name: s.name }))
      },
      omp: copyOmpState()
    }
  }

  function postStateToPanels() {
    try {
      orca.panels?.post?.('quota.updated', getPublicState())
    } catch {
      // Panels are optional in tests.
    }
  }

  function statusBarSignature(patch) {
    return `${patch.text}\0${patch.tone}\0${patch.tooltip}`
  }

  async function syncStatusBar(opts = {}) {
    const patch = formatStatusBarState(state, config.warnThresholdPercent, now())
    const signature = statusBarSignature(patch)
    if (opts.onlyIfChanged && signature === lastStatusBarSignature) {
      return patch
    }
    lastStatusBarSignature = signature
    try {
      const result = await orca.host.call('statusBar.update', patch)
      if (!result || result.ok !== true) {
        orca.log(`[agy-usage-status] status bar update was not accepted for ${patch.text}`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'status bar update failed'
      orca.log(`[agy-usage-status] status bar update failed: ${message.slice(0, 160)}`)
    }
    return patch
  }

  function tickStatusBar() {
    if (disposed || !state.windows || state.windows.length === 0) {
      return Promise.resolve(null)
    }
    return syncStatusBar({ onlyIfChanged: true })
  }

  async function loadConfig() {
    let settings = {}
    try {
      const response = await orca.host.call('settings.get')
      if (response && typeof response.settings === 'object' && response.settings !== null) {
        settings = response.settings
      }
    } catch {
      // Keep the defaults when settings are unavailable.
    }
    const uiLanguage = ['auto', 'en', 'zh-CN'].includes(settings.uiLanguage) ? settings.uiLanguage : 'auto'
    const subscriptionCsvPath = typeof settings.subscriptionCsvPath === 'string' ? settings.subscriptionCsvPath.trim() : ''
    const remoteServer = typeof settings.remoteServer === 'string' ? settings.remoteServer.trim() : ''
    const rawResetUrl = typeof settings.globalResetFeedUrl === 'string' ? settings.globalResetFeedUrl.trim() : ''
    const globalResetFeedUrl = rawResetUrl && isSafeResetFeedUrl(rawResetUrl) ? rawResetUrl : DEFAULT_GLOBAL_RESET_FEED_URL
    config = {
      uiLanguage,
      pollIntervalMinutes: clampInt(settings.pollIntervalMinutes, DEFAULT_POLL_INTERVAL_MINUTES, 5, 120),
      warnThresholdPercent: clampInt(settings.warnThresholdPercent, DEFAULT_WARN_THRESHOLD_PERCENT, 50, 99),
      subscriptionCsvPath,
      remoteServer,
      autoSwitchEnabled: settings.autoSwitchEnabled === true,
      autoSwitchStrategy: normalizeAutoSwitchStrategy(settings.autoSwitchStrategy),
      autoSwitchThresholdPercent: clampInt(
        settings.autoSwitchThresholdPercent,
        DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT,
        80,
        100
      ),
      autoSwitchMode: normalizeAutoSwitchMode(settings.autoSwitchMode),
      burstPollIntervalMinutes: clampInt(
        settings.burstPollIntervalMinutes,
        DEFAULT_BURST_POLL_INTERVAL_MINUTES,
        1,
        15
      ),
      burstFiveHourThresholdPercent: clampInt(
        settings.burstFiveHourThresholdPercent,
        DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT,
        50,
        100
      ),
      burstWeeklyThresholdPercent: clampInt(
        settings.burstWeeklyThresholdPercent,
        DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT,
        50,
        100
      ),
      autoSwitchManualHoldMinutes: normalizeManualSwitchHoldMinutes(
        settings.autoSwitchManualHoldMinutes,
        DEFAULT_MANUAL_SWITCH_HOLD_MINUTES
      ),
      globalResetFeedEnabled: settings.globalResetFeedEnabled !== false,
      globalResetFeedUrl,
      autoWakeupEnabled: settings.autoWakeupEnabled === true,
      autoWakeupScope: normalizeWeeklyWakeupScope(settings.autoWakeupScope)
    }
    return { ...config }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      cancelInterval(pollTimer)
      pollTimer = null
      currentPollIntervalMs = null
    }
    nextRefreshAt = null
  }

  function stopClock() {
    if (clockTimer !== null) {
      cancelInterval(clockTimer)
      clockTimer = null
    }
  }

  function stopRosterWatch() {
    if (rosterTimer !== null) {
      cancelInterval(rosterTimer)
      rosterTimer = null
    }
  }

  function stopWeeklyWakeupWatch() {
    if (wakeupTimer !== null) {
      cancelInterval(wakeupTimer)
      wakeupTimer = null
    }
  }

  function startWeeklyWakeupWatch() {
    if (
      disposed ||
      promptLatched ||
      remoteModeState.mode !== 'local' ||
      effectiveAutoWakeupEnabled() !== true ||
      weeklyWakeupPollMs <= 0
    ) {
      stopWeeklyWakeupWatch()
      return
    }
    if (wakeupTimer !== null) {
      return
    }
    wakeupTimer = scheduleInterval(() => {
      void runWeeklyWakeupTick()
    }, weeklyWakeupPollMs)
    if (wakeupTimer && typeof wakeupTimer.unref === 'function') {
      wakeupTimer.unref()
    }
  }

  function startRosterWatch() {
    if (disposed || rosterTimer !== null) {
      return
    }
    rosterTimer = scheduleInterval(() => {
      void syncRosterOnly()
    }, ROSTER_SYNC_INTERVAL_MS)
    if (rosterTimer && typeof rosterTimer.unref === 'function') {
      rosterTimer.unref()
    }
  }

  function rosterSignature() {
    const accounts = lastRoster.accounts ?? []
    const activeId = accounts.find((account) => account.active)?.id ?? ''
    const ids = accounts.map((account) => account.id).join('\n')
    const paused = [...lastPausedIds].sort().join('\n')
    return `${activeId}\n${ids}\n${paused}`
  }

  function clearTransientCachedError(account) {
    if (!account?.id) {
      return false
    }
    const prev = cache.accounts[account.id]
    if (!prev?.lastError) {
      return false
    }
    if (!isTransientQuotaFailure(prev.lastError.kind, prev.lastError.message)) {
      return false
    }
    cache.accounts[account.id] = { ...prev, lastError: null }
    return true
  }

  function startClock() {
    if (disposed || clockTimer !== null) {
      return
    }
    clockTimer = scheduleInterval(() => {
      void tickStatusBar()
    }, CLOCK_TICK_INTERVAL_MS)
    if (clockTimer && typeof clockTimer.unref === 'function') {
      clockTimer.unref()
    }
  }

  function startPolling(opts = {}) {
    if (disposed) {
      stopPolling()
      stopRosterWatch()
      stopWeeklyWakeupWatch()
      return
    }
    startRosterWatch()
    if (promptLatched) {
      stopPolling()
      stopWeeklyWakeupWatch()
      return
    }
    startClock()
    startWeeklyWakeupWatch()
    const intervalMs = effectivePollIntervalMinutes() * 60_000
    if (pollTimer !== null && currentPollIntervalMs === intervalMs && !opts.resetSchedule) {
      if (!nextRefreshAt) {
        nextRefreshAt = new Date(now() + intervalMs).toISOString()
      }
      return
    }
    stopPolling()
    currentPollIntervalMs = intervalMs
    nextRefreshAt = new Date(now() + intervalMs).toISOString()
    pollTimer = scheduleInterval(() => {
      nextRefreshAt = new Date(now() + intervalMs).toISOString()
      void refresh({ reason: 'poll' })
    }, intervalMs)
    if (pollTimer && typeof pollTimer.unref === 'function') {
      pollTimer.unref()
    }
  }

  function resolveAccountForCredential(parsedCredential, targetAccountId = null) {
    const allKnown = [
      ...(lastRoster.accounts ?? []),
      ...(cache.extraAccounts ?? [])
    ]
    const matched = matchCredentialToAccount(parsedCredential, allKnown)
    if (matched) {
      return matched
    }
    if (targetAccountId) {
      const target = allKnown.find((account) => account.id === targetAccountId)
      if (target) {
        const targetEmail = normalizeEmail(target.email ?? target.label)?.toLowerCase() ?? null
        const credEmail = normalizeEmail(parsedCredential.email)?.toLowerCase() ?? null
        if (!targetEmail || !credEmail || targetEmail === credEmail) {
          return target
        }
      }
    }
    const keyPart = parsedCredential.subject ?? parsedCredential.email?.toLowerCase() ?? `acct-${now()}`
    const localId = `local:${keyPart}`
    const existing = cache.extraAccounts.find((item) => item.id === localId)
    if (existing) {
      return existing
    }
    const created = {
      id: localId,
      label: parsedCredential.email ?? '独立授权账号',
      email: parsedCredential.email,
      subject: parsedCredential.subject,
      origin: 'local'
    }
    cache.extraAccounts.push(created)
    return created
  }

  function storedPersistentBlockError(error) {
    if (!error || typeof error !== 'object') {
      return null
    }
    if (isTosDisabled(error)) {
      return { kind: 'tos_disabled', message: TOS_DISABLED_MESSAGE }
    }
    if (isPersistentAccountBlock(error)) {
      const kind = typeof error.kind === 'string' && error.kind ? error.kind : 'account_ineligible'
      const message =
        typeof error.message === 'string' && error.message.trim()
          ? error.message.trim().slice(0, 320)
          : kind === 'region_unsupported'
            ? '地区不支持'
            : '账号不可用'
      return { kind, message }
    }
    return null
  }

  function isBlockClearedAfter(accountId, eventMs) {
    const clearedIso = cache.blockClearedAtByAccountId?.[accountId]
    if (!clearedIso) {
      return false
    }
    const clearedMs = Date.parse(clearedIso)
    if (!Number.isFinite(clearedMs)) {
      return false
    }
    if (typeof eventMs === 'number' && Number.isFinite(eventMs)) {
      return eventMs <= clearedMs
    }
    return false
  }

  function isLogBlockSuperseded(accountId, hit, refreshedAccountId = null, refreshedAtMs = null) {
    if (!hit) {
      return true
    }
    if (isBlockClearedAfter(accountId, hit.timestampMs)) {
      return true
    }
    if (requiresProbeToClearBlock(hit)) {
      return false
    }
    if (typeof hit.timestampMs !== 'number' || !Number.isFinite(hit.timestampMs)) {
      return false
    }
    if (refreshedAccountId && accountId === refreshedAccountId && typeof refreshedAtMs === 'number' && Number.isFinite(refreshedAtMs)) {
      if (hit.timestampMs <= refreshedAtMs) {
        return true
      }
    }
    const updatedIso = cache.accounts[accountId]?.updatedAt
    const updatedMs = updatedIso ? Date.parse(updatedIso) : Number.NaN
    return Number.isFinite(updatedMs) && hit.timestampMs <= updatedMs
  }

  function markAccountBlockCleared(accountId, attemptIso) {
    if (!accountId || !attemptIso) {
      return
    }
    cache.blockClearedAtByAccountId = {
      ...(cache.blockClearedAtByAccountId ?? {}),
      [accountId]: attemptIso
    }
  }

  async function syncPersistentAccountBlocksFromLogs(activeAccount, attemptIso, options = {}) {
    const nowMs = now()
    const scanSinceMs =
      lastBlockLogScanAtMs !== null
        ? Math.max(0, lastBlockLogScanAtMs - 5_000)
        : Math.max(0, nowMs - 24 * 60 * 60 * 1000)
    lastBlockLogScanAtMs = nowMs
    const refreshedAccountId = options.refreshedActive === true ? activeAccount?.id ?? null : null
    const refreshedAtMs = attemptIso ? Date.parse(attemptIso) : nowMs
    let scanned = null
    try {
      scanned = await findPersistentAccountBlocks(scanSinceMs)
    } catch {
      scanned = null
    }
    if (!scanned) {
      return false
    }
    let changed = false
    const byEmail = scanned.byEmail instanceof Map ? scanned.byEmail : new Map()
    if (byEmail.size > 0) {
      const allKnownAccounts = [...(lastRoster.accounts ?? []), ...(cache.extraAccounts ?? [])]
      for (const account of allKnownAccounts) {
        if (!account || typeof account.id !== 'string') {
          continue
        }
        const emailKey = normalizeEmail(account.email ?? account.label)?.toLowerCase() ?? null
        if (!emailKey || !byEmail.has(emailKey)) {
          continue
        }
        const hit = byEmail.get(emailKey)
        if (!hit || isLogBlockSuperseded(account.id, hit, refreshedAccountId, refreshedAtMs)) {
          continue
        }
        const prevErr = cache.accounts[account.id]?.lastError ?? null
        const nextErr = storedPersistentBlockError(hit)
        if (!nextErr) {
          continue
        }
        if (prevErr?.kind !== nextErr.kind || prevErr?.message !== nextErr.message) {
          updateCachedAccountError(account, nextErr.kind, nextErr.message)
          changed = true
          orca.log(`[agy-usage-status] remembered persistent account block from log (${account.id.slice(0, 8)}, ${nextErr.kind})`)
        }
      }
    }
    const unattributed = scanned.unattributed ?? null
    if (unattributed && activeAccount?.id && activeAccount.id !== 'current') {
      const watchSinceMs = cache.serviceWatchSince ? Date.parse(cache.serviceWatchSince) : Number.NaN
      const afterWatch =
        !Number.isFinite(watchSinceMs) ||
        (typeof unattributed.timestampMs === 'number' && unattributed.timestampMs >= watchSinceMs)
      if (afterWatch && !isLogBlockSuperseded(activeAccount.id, unattributed, refreshedAccountId, refreshedAtMs)) {
        const nextErr = storedPersistentBlockError(unattributed)
        const prevErr = cache.accounts[activeAccount.id]?.lastError ?? null
        if (nextErr && (prevErr?.kind !== nextErr.kind || prevErr?.message !== nextErr.message)) {
          updateCachedAccountError(activeAccount, nextErr.kind, nextErr.message)
          changed = true
        }
      }
    }
    return changed
  }

  async function resolveActiveServiceBlockError(account, reason, attemptIso) {
    const previous = cache.accounts[account.id] ?? null
    const previousBlock = storedPersistentBlockError(previous?.lastError)
    // A successful `/usage` read already passes agy's eligibility check, so non-ToS blocks
    // like `region_unsupported` and `account_ineligible` clear immediately upon refresh.
    if (previousBlock && !requiresProbeToClearBlock(previousBlock)) {
      markAccountBlockCleared(account.id, attemptIso)
    }
    await syncPersistentAccountBlocksFromLogs(account, attemptIso, { refreshedActive: true })
    const afterLogSync = cache.accounts[account.id] ?? null
    if (typeof cache.serviceWatchSince !== 'string' || !Number.isFinite(Date.parse(cache.serviceWatchSince))) {
      cache.serviceWatchSince = afterLogSync?.updatedAt ?? attemptIso
    }
    let blockError = storedPersistentBlockError(afterLogSync?.lastError)
    if (blockError && !requiresProbeToClearBlock(blockError)) {
      blockError = null
      markAccountBlockCleared(account.id, attemptIso)
    }
    const manualRefresh =
      reason === 'panel-refresh' ||
      reason === 'command' ||
      reason === 'account-refresh' ||
      reason === 'refresh-all' ||
      reason === 'sync-orca' ||
      reason === 'account-switch'
    if (manualRefresh && blockError && requiresProbeToClearBlock(blockError)) {
      let credential = await loadCredential(account.id)
      if (!credential && !inspectRosterDrift(lastRoster).drifted) {
        try {
          const hostCred = await readHostCredential()
          if (hostCred && !credentialConflictsWithAccount(hostCred, account)) {
            credential = hostCred.contents
          }
        } catch {
          credential = null
        }
      }
      const verdict = credential ? await probeServiceDisabled(credential) : null
      if (verdict === false) {
        blockError = null
        cache.serviceWatchSince = attemptIso
        markAccountBlockCleared(account.id, attemptIso)
        if (cache.tosNotifiedFor === account.id) {
          cache.tosNotifiedFor = null
        }
      } else if (verdict && typeof verdict === 'object' && isPersistentAccountBlock(verdict)) {
        blockError = storedPersistentBlockError(verdict)
      }
    }
    if (!blockError) {
      const sinceMs = Date.parse(cache.serviceWatchSince)
      if (Number.isFinite(sinceMs)) {
        let hit = null
        try {
          hit = await findServiceDisabled(sinceMs)
        } catch {
          hit = null
        }
        if (typeof hit === 'number' && Number.isFinite(hit) && hit >= sinceMs && !isBlockClearedAfter(account.id, hit)) {
          blockError = { kind: 'tos_disabled', message: TOS_DISABLED_MESSAGE }
        }
      }
    }
    return blockError
  }

  function updateCachedAccountQuota(account, windows, updatedAtIso, lastError = undefined) {
    const prev = cache.accounts[account.id] ?? null
    const resolved =
      lastError === undefined
        ? requiresProbeToClearBlock(prev?.lastError)
          ? storedPersistentBlockError(prev?.lastError)
          : null
        : storedPersistentBlockError(lastError)
    cache.accounts[account.id] = {
      id: account.id,
      label: account.label,
      email: account.email ?? prev?.email ?? null,
      subject: account.subject ?? prev?.subject ?? null,
      windows: windows.map((window) => ({ ...window })),
      updatedAt: updatedAtIso,
      lastError: resolved
    }
  }

  function updateCachedAccountError(account, kind, message, checkedAtIso = null) {
    const prev = cache.accounts[account.id] ?? null
    const checkedAt =
      typeof checkedAtIso === 'string' && Number.isFinite(Date.parse(checkedAtIso)) ? checkedAtIso : null
    cache.accounts[account.id] = {
      id: account.id,
      label: account.label,
      email: account.email ?? prev?.email ?? null,
      subject: account.subject ?? prev?.subject ?? null,
      windows: prev?.windows ?? null,
      updatedAt: prev?.updatedAt ?? null,
      lastError: { kind, message, ...(checkedAt ? { checkedAt } : {}) }
    }
  }

  function migrateExtraAccountsIntoRoster() {
    if (!lastRoster.accounts || lastRoster.accounts.length === 0 || cache.extraAccounts.length === 0) {
      return false
    }
    let changed = false
    const remaining = []
    for (const extra of cache.extraAccounts) {
      const matched = matchCredentialToAccount(extra, lastRoster.accounts)
      if (!matched) {
        remaining.push(extra)
        continue
      }
      changed = true
      if (cache.accounts[extra.id] && !cache.accounts[matched.id]) {
        cache.accounts[matched.id] = { ...cache.accounts[extra.id], id: matched.id, label: matched.label }
      }
      delete cache.accounts[extra.id]
      if (cache.credentialAccountIds.includes(extra.id)) {
        // Re-keying secret asynchronously is handled when reading/capturing; keep local id until re-bound or copy below.
        void (async () => {
          const val = await loadCredential(extra.id)
          if (val) {
            await saveCredential(matched.id, val).catch(() => {})
            await deleteCredential(extra.id).catch(() => {})
          }
        })()
      }
    }
    if (changed) {
      cache.extraAccounts = remaining
    }
    return changed
  }

  async function refreshPausedAccountIds() {
    try {
      const ids = await fetchPausedAccountIds()
      if (Array.isArray(ids)) {
        lastPausedIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
      }
    } catch {
      // Keep the last successful pause list if Orca settings cannot be read.
    }
  }

  async function pruneDeletedOrcaAccounts() {
    const staleIds = collectStalePluginAccountIds({
      liveAccountIds: (lastRoster.accounts ?? []).map((account) => account.id),
      extraAccountIds: (cache.extraAccounts ?? []).map((item) => item.id),
      cachedIds: [
        ...Object.keys(cache.accounts ?? {}),
        ...Object.keys(cache.accountMeta ?? {}),
        ...(cache.credentialAccountIds ?? []),
        ...(cache.switchPoolDisabledIds ?? []),
        ...(cache.quotaNotifiedAccountIds ?? []),
        ...Object.keys(cache.blockClearedAtByAccountId ?? {})
      ]
    })
    if (staleIds.length === 0) {
      return false
    }
    const stale = new Set(staleIds)
    for (const id of stale) {
      delete cache.accounts[id]
      delete cache.accountMeta[id]
      if (cache.blockClearedAtByAccountId) {
        delete cache.blockClearedAtByAccountId[id]
      }
      if (cache.weeklyWakeupState) {
        for (const mapName of ['pendingByKey', 'historyByKey']) {
          const map = cache.weeklyWakeupState[mapName]
          if (!map || typeof map !== 'object') continue
          for (const key of Object.keys(map)) {
            if (key.startsWith(`${id}::`)) {
              delete map[key]
            }
          }
        }
      }
      await deleteCredential(id, { persist: false })
    }
    cache.switchPoolDisabledIds = (cache.switchPoolDisabledIds ?? []).filter((id) => !stale.has(id))
    cache.quotaNotifiedAccountIds = (cache.quotaNotifiedAccountIds ?? []).filter((id) => !stale.has(id))
    if (typeof cache.tosNotifiedFor === 'string' && stale.has(cache.tosNotifiedFor)) {
      cache.tosNotifiedFor = null
    }
    if (typeof cache.manualSelectedAccountId === 'string' && stale.has(cache.manualSelectedAccountId)) {
      clearManualHoldFields()
    }
    return true
  }

  async function loadHostRoster() {
    lastRoster = await fetchRoster()
    await refreshPausedAccountIds()
    const migrated = migrateExtraAccountsIntoRoster()
    const pruned = await pruneDeletedOrcaAccounts()
    if (migrated || pruned) {
      await persistCache()
    }
    return lastRoster
  }

  async function syncRosterOnly() {
    if (disposed || inFlightRefresh || inFlightBatch) {
      return getPublicState()
    }
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return getPublicState()
    }
    await loadCache()
    let externalModeChanged = false
    let externalModeEnteredBurst = false
    try {
      const stored = await orca.host.call('storage.get', { key: STORAGE_CACHE_KEY })
      const raw = stored?.value
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const diskModeOverride =
          typeof raw.autoSwitchModeOverride === 'string' && raw.autoSwitchModeOverride.trim()
            ? normalizeAutoSwitchMode(raw.autoSwitchModeOverride)
            : null
        const diskPanelOverride =
          typeof raw.autoSwitchPanelOverride === 'boolean' ? raw.autoSwitchPanelOverride : null
        const diskPreBurst =
          typeof raw.preBurstAutoSwitchPanelOverride === 'boolean'
            ? raw.preBurstAutoSwitchPanelOverride
            : null
        const prevMode = effectiveAutoSwitchMode()
        const prevEnabled = effectiveAutoSwitchEnabled()
        if (
          diskModeOverride !== cache.autoSwitchModeOverride ||
          diskPanelOverride !== cache.autoSwitchPanelOverride ||
          diskPreBurst !== cache.preBurstAutoSwitchPanelOverride
        ) {
          cache.autoSwitchModeOverride = diskModeOverride
          cache.autoSwitchPanelOverride = diskPanelOverride
          cache.preBurstAutoSwitchPanelOverride = diskPreBurst
          const nextMode = effectiveAutoSwitchMode()
          const nextEnabled = effectiveAutoSwitchEnabled()
          if (nextMode !== prevMode) {
            clearManualHoldFields()
            startPolling({ resetSchedule: true })
            externalModeEnteredBurst = nextMode === 'burst'
            orca.log(
              `[agy-usage-status] synced external mode change: ${prevMode} -> ${nextMode} (poll=${effectivePollIntervalMinutes()}m)`
            )
          }
          if (nextMode !== prevMode || nextEnabled !== prevEnabled) {
            externalModeChanged = true
          }
        }
      }
    } catch {
      // Ignore storage read errors during background roster sync.
    }
    const previousActiveId = (lastRoster.accounts ?? []).find((account) => account.active)?.id ?? null
    const previousSignature = rosterSignature()
    try {
      await loadHostRoster()
    } catch {
      if (externalModeChanged) {
        rebuildAccounts()
        await syncStatusBar()
        postStateToPanels()
      }
      return getPublicState()
    }
    if (disposed) {
      return getPublicState()
    }
    const nextActiveId = (lastRoster.accounts ?? []).find((account) => account.active)?.id ?? null
    let manualChanged = false
    if (previousActiveId && nextActiveId && previousActiveId !== nextActiveId) {
      const cached = cache.accounts[nextActiveId] ?? null
      const windows = Array.isArray(cached?.windows) && cached.windows.length > 0 ? cached.windows.map((window) => ({ ...window })) : null
      state.windows = windows
      state.updatedAt = windows ? cached?.updatedAt ?? null : null
      state.status = windows ? 'stale' : 'idle'
      state.lastError = null
      if (!switchingAccountId) {
        const switchNowMs = now()
        const nextRow = rebuildAccounts().find((account) => account.id === nextActiveId) ?? null
        const h = nextRow
          ? strategySwitchHeadroom(windows, effectiveAutoSwitchStrategy(), switchNowMs, cached?.updatedAt ?? switchNowMs, nextRow)
          : null
        if (effectiveAutoSwitchManualHoldMinutes() > 0) {
          cache.manualSelectedAccountId = nextActiveId
          cache.manualSelectedAt = new Date(switchNowMs).toISOString()
          cache.manualSelectedBaselineDueAt =
            h?.known && Number.isFinite(h.dueAtMs) ? new Date(h.dueAtMs).toISOString() : null
        } else {
          clearManualHoldFields()
        }
        manualChanged = true
      }
    }
    let cleared = false
    for (const account of Object.values(cache.accounts ?? {})) {
      if (clearTransientCachedError(account)) {
        cleared = true
      }
    }
    if (cleared || manualChanged) {
      await persistCache()
    }
    if (rosterSignature() === previousSignature && !cleared && !externalModeChanged) {
      return getPublicState()
    }
    rebuildAccounts()
    await syncStatusBar()
    postStateToPanels()
    if (externalModeEnteredBurst && effectiveAutoSwitchEnabled() && state.status === 'ok') {
      await maybeAutoSwitch('mode-change').catch(() => {})
    }
    return getPublicState()
  }

  async function hydrateFromCache() {
    await loadCache()
    try {
      await loadHostRoster()
    } catch {
      // Roster is optional at hydrate time.
    }
    const active = lastRoster.accounts.find((account) => account.active) ?? lastRoster.accounts[0] ?? null
    const activeCached = active ? cache.accounts[active.id] : cache.accounts.current
    if (activeCached?.windows?.length > 0 && !state.windows) {
      state.windows = activeCached.windows.map((window) => ({ ...window }))
      state.updatedAt = activeCached.updatedAt
      state.status = 'stale'
    }
    if (cache.ompCache && ompState.status === 'idle') {
      let ledger = null
      try {
        ledger = loadLedger(config.subscriptionCsvPath)
      } catch {
        ledger = null
      }
      ompState = {
        ...ompState,
        status: cache.ompCache.accounts.length > 0 ? 'stale' : 'idle',
        provider: cache.ompCache.provider ?? OMP_PROVIDER,
        policyMode: cache.ompCache.policyMode ?? 'auto',
        accounts: enrichOmpAccounts(cache.ompCache.accounts, ledger),
        accountCount: cache.ompCache.accountCount,
        pinnedEmail: cache.ompCache.pinnedEmail,
        pinnedCount: cache.ompCache.pinnedCount,
        policyCount: cache.ompCache.policyCount,
        updatedAt: cache.ompCache.updatedAt,
        lastError: null
      }
      syncStateOmpSummary()
    }
    rebuildAccounts()
    await syncStatusBar()
    postStateToPanels()
    return getPublicState()
  }

  async function tryRefreshActiveInSandbox(targetAccount) {
    if (!targetAccount || !targetAccount.id || targetAccount.id === 'current') {
      return null
    }
    const savedCred = await loadCredential(targetAccount.id)
    if (!savedCred) {
      return null
    }
    let parsed
    try {
      parsed = parseNativeCredential(savedCred)
    } catch {
      return null
    }
    if (credentialConflictsWithAccount(parsed, targetAccount)) {
      orca.log(`[agy-usage-status] skipped mismatched stored credential for active account (${targetAccount.id.slice(0, 8)})`)
      return null
    }
    const sandboxResult = await fetchQuotaWithCredential(savedCred)
    if (disposed) {
      return null
    }
    if (sandboxResult.refreshedCredential) {
      await saveCredential(targetAccount.id, sandboxResult.refreshedCredential).catch(() => {})
    }
    return { windows: Array.isArray(sandboxResult?.windows) ? sandboxResult.windows : [] }
  }

  async function runRefresh(reason) {
    await loadConfig()
    await loadCache()
    if (disposed) {
      return getPublicState()
    }
    const source = await resolveDataSource()
    if (source.mode === 'remote' && source.activeServer) {
      const readOnlyReasons = new Set(['startup', 'poll', 'panel', 'remote-poll', 'source-switch'])
      const remoteOp = readOnlyReasons.has(reason) ? 'quota.get' : 'quota.refresh'
      try {
        await proxyRemoteAction(remoteOp)
        orca.log(`[agy-usage-status] synced remote (${source.activeServer.name}, ${remoteOp})`)
      } catch (error) {
        if (disposed) {
          return getPublicState()
        }
        const kind = typeof error?.code === 'string' ? error.code : 'remote_error'
        const message = error instanceof Error ? error.message : '远端 Orca 同步失败'
        state.status = state.windows ? 'stale' : 'error'
        state.lastError = { kind, message }
        await syncStatusBar()
        postStateToPanels()
        orca.log(`[agy-usage-status] remote sync failed (${source.activeServer.name}, ${kind})`)
      }
      return getPublicState()
    }
    if (promptLatched && reason === 'poll') {
      return getPublicState()
    }
    startPolling()
    const attemptIso = new Date(now()).toISOString()
    let signedOutAccount = null
    try {
      let rosterBefore = lastRoster
      let rosterBeforeLive = false
      try {
        await loadHostRoster()
        rosterBeforeLive = true
      } catch {
        // Keep last known roster.
      }
      if (disposed) {
        return getPublicState()
      }
      rosterBefore = lastRoster
      let active = lastRoster.accounts.find((account) => account.active) ?? lastRoster.accounts[0] ?? {
        id: 'current',
        label: '当前登录',
        email: lastRoster.currentAccount?.email ?? null,
        subject: lastRoster.currentAccount?.subject ?? null
      }
      const hasSavedOrcaAccounts = Array.isArray(lastRoster.accounts) && lastRoster.accounts.length > 0
      const driftBefore = inspectRosterDrift(lastRoster)
      signedOutAccount = active?.id && active.id !== 'current' ? active : null
      if (lastRoster.chatAgySignedOut === true && signedOutAccount) {
        updateCachedAccountError(signedOutAccount, 'signed_out', 'Orca 报告当前 Antigravity 未登录')
        await persistCache()
      }
      let windows = []

      if (driftBefore.drifted) {
        const sandbox = await tryRefreshActiveInSandbox(active)
        if (disposed) {
          return getPublicState()
        }
        if (sandbox && sandbox.windows.length > 0) {
          windows = sandbox.windows
          orca.log(`[agy-usage-status] native keychain drifted; refreshed selected account via sandbox (${active.id.slice(0, 8)})`)
        } else if (sandbox) {
          throw makeSafeError('no_quota', 'agy did not report quota.')
        } else {
          throw makeSafeError(
            'account_drift',
            '检测到本机 agy 钥匙串账号已偏移（可能被旧会话续期覆盖），已跳过读取以防串号。请点「一键同步」保存隔离令牌，或重新切换账号。'
          )
        }
      } else {
        let quota = null
        let sandboxRecovered = false
        try {
          quota = await fetchQuota()
        } catch (nativeError) {
          const nativeKind = typeof nativeError?.kind === 'string' ? nativeError.kind : ''
          const nativeMsg = nativeError instanceof Error ? nativeError.message : ''
          if (nativeKind === 'signed_out' && !isExplicitTokenRevocation(nativeMsg)) {
            let sandbox = null
            try {
              sandbox = await tryRefreshActiveInSandbox(active)
            } catch {
              sandbox = null
            }
            if (disposed) {
              return getPublicState()
            }
            if (sandbox && sandbox.windows.length > 0) {
              windows = sandbox.windows
              sandboxRecovered = true
              orca.log(
                `[agy-usage-status] native agy reported signed_out while sandbox succeeded (likely locked keychain); kept active account (${active.id.slice(0, 8)})`
              )
            } else {
              throw nativeError
            }
          } else {
            throw nativeError
          }
        }
        if (disposed) {
          return getPublicState()
        }
        let nativeVerified = !sandboxRecovered
        if (!sandboxRecovered && hasSavedOrcaAccounts && rosterBeforeLive) {
          let rosterAfter = null
          try {
            await loadHostRoster()
            rosterAfter = lastRoster
          } catch {
            rosterAfter = null
          }
          if (disposed) {
            return getPublicState()
          }
          if (rosterAfter) {
            const driftAfter = inspectRosterDrift(rosterAfter)
            const nativeChangedMidFetch =
              driftAfter.drifted ||
              (driftBefore.nativeActiveAccountId !== null &&
                driftAfter.nativeActiveAccountId !== null &&
                driftAfter.nativeActiveAccountId !== driftBefore.nativeActiveAccountId) ||
              (active.id !== 'current' &&
                driftAfter.nativeActiveAccountId !== null &&
                driftAfter.nativeActiveAccountId !== active.id)
            active = lastRoster.accounts.find((account) => account.active) ?? active
            if (nativeChangedMidFetch) {
              nativeVerified = false
              const sandbox = await tryRefreshActiveInSandbox(active)
              if (disposed) {
                return getPublicState()
              }
              if (sandbox && sandbox.windows.length > 0) {
                windows = sandbox.windows
                orca.log(`[agy-usage-status] native keychain changed mid-refresh; verified via sandbox (${active.id.slice(0, 8)})`)
              } else if (sandbox) {
                throw makeSafeError('no_quota', 'agy did not report quota.')
              } else {
                throw makeSafeError(
                  'account_drift',
                  '刷新过程中本机 agy 钥匙串账号发生变化（可能被旧会话续期覆盖），已放弃本次读数以防串号。请点「一键同步」保存隔离令牌，或重试。'
                )
              }
            }
          }
        }
        if (nativeVerified) {
          windows = Array.isArray(quota?.windows) ? quota.windows : []
        }
      }

      if (windows.length === 0) {
        throw makeSafeError('no_quota', 'agy did not report quota.')
      }
      const serviceBlockError = await resolveActiveServiceBlockError(active, reason, attemptIso)
      updateCachedAccountQuota(active, windows, attemptIso, serviceBlockError)
      await persistCache()

      promptLatched = false
      startPolling({ resetSchedule: true })
      state.status = 'ok'
      state.windows = windows
      state.updatedAt = attemptIso
      state.lastError = serviceBlockError
      if (
        isTosDisabled(serviceBlockError) &&
        cache.tosNotifiedFor !== active.id &&
        reason !== 'account-switch' &&
        reason !== 'auto-switch'
      ) {
        cache.tosNotifiedFor = active.id
        await persistCache()
        await notifyAccountSwitch('Antigravity 账号已停用', `${active.label || active.id.slice(0, 8)} 因违反服务条款已停用`)
        orca.log(`[agy-usage-status] service disabled (tos, ${active.id.slice(0, 8)})`)
      }
      const accounts = rebuildAccounts()

      const tone = computeQuotaTone(windows, config.warnThresholdPercent)
      await syncStatusBar()
      postStateToPanels()
      const notifiedIds = new Set(cache.quotaNotifiedAccountIds ?? [])
      const notifyAccountId = typeof active?.id === 'string' ? active.id : ''
      if ((tone === 'warning' || tone === 'danger') && notifyAccountId) {
        if (!notifiedIds.has(notifyAccountId)) {
          notifiedIds.add(notifyAccountId)
          cache.quotaNotifiedAccountIds = [...notifiedIds]
          await persistCache()
          const tightest = [...windows].sort((left, right) => right.usedPct - left.usedPct)[0]
          await orca.host
            .call('notifications.show', {
              title: tone === 'danger' ? 'Antigravity 额度将尽' : 'Antigravity 额度偏高',
              body: tightest ? `${tightest.label} 已用 ${tightest.usedPct}%` : '额度已用偏高'
            })
            .catch(() => {})
        }
      } else if (notifyAccountId && notifiedIds.delete(notifyAccountId)) {
        cache.quotaNotifiedAccountIds = [...notifiedIds]
        await persistCache()
      }
      const unread = accounts.filter((account) => account.status === 'unread').length
      orca.log(
        `[agy-usage-status] refreshed (${reason}): ${headlineWindows(windows).map((window) => `${window.groupShort} ${window.usedPct}%`).join(' ')} accounts=${accounts.length} unread=${unread}`
      )
      if (config.globalResetFeedEnabled && !disposed) {
        await checkGlobalReset({ force: false, silent: true }).catch(() => {})
      }
      if (effectiveAutoWakeupEnabled() && !disposed) {
        await runWeeklyWakeupTick().catch(() => {})
      }
      if (reason === 'poll' && !disposed) {
        await refreshStaleSavedBackups({ maxCount: 1, mode: 'reset-only' }).catch(() => {})
      }
      if (reason !== 'account-switch' && reason !== 'auto-switch' && !disposed) {
        await maybeAutoSwitch(reason).catch(() => {})
      }
    } catch (error) {
      if (disposed) {
        return getPublicState()
      }
      const kind = typeof error === 'object' && error !== null && typeof error.kind === 'string' ? error.kind : 'fetch_error'
      if (kind === 'prompt') {
        promptLatched = true
        stopPolling()
      }
      const failureMessage =
        kind === 'tos_disabled'
          ? TOS_DISABLED_MESSAGE
          : error instanceof Error
            ? error.message
            : 'agy quota read failed'
      if (isTransientQuotaFailure(kind, failureMessage)) {
        const cleared = signedOutAccount ? clearTransientCachedError(signedOutAccount) : false
        if (cleared) {
          await persistCache()
        }
        if (state.lastError && isTransientQuotaFailure(state.lastError.kind, state.lastError.message)) {
          state.lastError = null
        }
        if (Array.isArray(state.windows) && state.windows.length > 0) {
          state.status = 'stale'
        }
        rebuildAccounts()
        await syncStatusBar()
        postStateToPanels()
        orca.log(`[agy-usage-status] refresh skipped transient network error (${reason})`)
        return getPublicState()
      }
      const blockingError = isAccountBlockingError({ kind, message: failureMessage })
      if ((kind === 'signed_out' || kind === 'no_quota' || blockingError) && signedOutAccount?.id) {
        updateCachedAccountError(
          signedOutAccount,
          kind,
          kind === 'no_quota' ? '读不到额度' : failureMessage.slice(0, 320),
          attemptIso
        )
        await persistCache()
      }
      state.status = state.windows ? 'stale' : 'error'
      state.lastError = { kind, message: failureMessage }
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
      const proxySource = typeof error === 'object' && error !== null && typeof error.proxySource === 'string' ? error.proxySource : ''
      orca.log(`[agy-usage-status] refresh failed (${reason}, ${kind}${proxySource ? `, proxy=${proxySource}` : ''})`)
      const activeRow = rebuildAccounts().find((account) => account.active) ?? null
      if (
        !disposed &&
        reason !== 'account-switch' &&
        reason !== 'auto-switch' &&
        (kind === 'signed_out' || kind === 'no_quota' || kind === 'account_drift' || blockingError || isCachedLoginDead(activeRow))
      ) {
        await maybeAutoSwitch(reason).catch(() => {})
      }
    }
    return getPublicState()
  }

  function refresh(opts = {}) {
    if (inFlightRefresh) {
      return inFlightRefresh
    }
    const reason = opts.reason ?? 'manual'
    inFlightRefresh = runRefresh(reason).finally(() => {
      inFlightRefresh = null
    })
    return inFlightRefresh
  }

  async function refreshAccount(accountId, opts = {}) {
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('quota.refreshAccount', { accountId })
    }
    if (!accountId || typeof accountId !== 'string') {
      return refresh({ reason: 'account-refresh' })
    }
    const currentAccounts = rebuildAccounts()
    const target = currentAccounts.find((account) => account.id === accountId)
    if (!target) {
      throw makeSafeError('not_found', '找不到该账号')
    }
    if (target.active && opts.sandboxOnly !== true) {
      return refresh({ reason: 'account-refresh' })
    }
    if (refreshingIds.has(accountId)) {
      return getPublicState()
    }
    const credential = await loadCredential(accountId)
    if (!credential) {
      updateCachedAccountError(target, 'no_credential', '未保存令牌，请点顶部「补录令牌」')
      await persistCache()
      rebuildAccounts()
      postStateToPanels()
      return getPublicState()
    }
    try {
      const parsedCred = parseNativeCredential(credential)
      if (credentialConflictsWithAccount(parsedCred, target)) {
        updateCachedAccountError(target, 'identity_mismatch', '保存的令牌与该账号身份不一致，请点顶部「同步账号」重新捕获')
        await persistCache()
        rebuildAccounts()
        postStateToPanels()
        return getPublicState()
      }
    } catch {
      updateCachedAccountError(target, 'invalid_credential', '保存的令牌格式无效，请点顶部「同步账号」重新捕获')
      await persistCache()
      rebuildAccounts()
      postStateToPanels()
      return getPublicState()
    }
    refreshingIds.add(accountId)
    rebuildAccounts()
    postStateToPanels()
    const attemptIso = new Date(now()).toISOString()
    try {
      const result = await fetchQuotaWithCredential(credential)
      if (disposed) {
        return getPublicState()
      }
      if (result.refreshedCredential) {
        await saveCredential(accountId, result.refreshedCredential).catch(() => {})
      }
      const windows = Array.isArray(result.windows) ? result.windows : []
      if (windows.length === 0) {
        throw makeSafeError('no_quota', 'agy 未返回额度数据')
      }
      let sticky = storedPersistentBlockError(cache.accounts[target.id]?.lastError)
      if (sticky && !requiresProbeToClearBlock(sticky)) {
        // `/usage` passed agy's eligibility check, so `region_unsupported` / `account_ineligible` is cleared.
        sticky = null
        markAccountBlockCleared(target.id, attemptIso)
      } else if (sticky && requiresProbeToClearBlock(sticky)) {
        const verdict = await probeServiceDisabled(credential)
        if (verdict === false) {
          sticky = null
          markAccountBlockCleared(target.id, attemptIso)
        } else if (verdict && typeof verdict === 'object' && isPersistentAccountBlock(verdict)) {
          sticky = storedPersistentBlockError(verdict)
        }
      }
      updateCachedAccountQuota(target, windows, attemptIso, sticky)
      if (target.active) {
        state.status = 'ok'
        state.windows = windows.map((window) => ({ ...window }))
        state.updatedAt = attemptIso
        state.lastError = sticky
      }
      await persistCache()
      orca.log(`[agy-usage-status] sandbox refreshed account (${accountId.slice(0, 8)}): windows=${windows.length}`)
    } catch (error) {
      const kind = typeof error === 'object' && error !== null && typeof error.kind === 'string' ? error.kind : 'fetch_error'
      const message =
        kind === 'signed_out'
          ? '保存的令牌已失效，请重新登录或同步账号'
          : kind === 'tos_disabled'
            ? TOS_DISABLED_MESSAGE
            : error instanceof Error
              ? error.message
              : '刷新该账号失败'
      if (isTransientQuotaFailure(kind, message)) {
        if (clearTransientCachedError(target)) {
          await persistCache()
        }
        if (target.active && state.lastError && isTransientQuotaFailure(state.lastError.kind, state.lastError.message)) {
          state.lastError = null
          if (Array.isArray(state.windows) && state.windows.length > 0) {
            state.status = 'stale'
          }
        }
        orca.log(`[agy-usage-status] sandbox refresh skipped transient network error (${accountId.slice(0, 8)})`)
      } else {
        updateCachedAccountError(target, kind, message, attemptIso)
        await persistCache()
        orca.log(`[agy-usage-status] sandbox refresh failed (${accountId.slice(0, 8)}, ${kind})`)
      }
    } finally {
      refreshingIds.delete(accountId)
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
    }
    if (opts.skipAutoSwitch !== true && !inFlightBatch && !disposed && effectiveAutoSwitchEnabled()) {
      await maybeAutoSwitch('refresh-account').catch(() => {})
    }
    return getPublicState()
  }

  function backupRefreshReason(account, nowMs, { mode = 'reset-only', maxAgeMs = backupRefreshMaxAgeMs } = {}) {
    if (!account || account.active || account.origin !== 'orca') {
      return null
    }
    if (account.hasCredential !== true || account.inSwitchPool === false || account.paused === true) {
      return null
    }
    if (refreshingIds.has(account.id)) {
      return null
    }
    if (isAccountExpired(account, nowMs) || isCachedSwitchBlocked(account)) {
      return null
    }
    if (!Array.isArray(account.windows) || account.windows.length === 0) {
      return 'missing_windows'
    }
    const updatedAtMs = account.updatedAt ? Date.parse(account.updatedAt) : Number.NaN
    if (!Number.isFinite(updatedAtMs)) {
      return mode === 'pre-switch' ? 'stale_age' : null
    }
    // After a confirmed global Gemini reset, verify each eligible saved backup once.
    const lastReset = cache.lastGlobalReset
    if (lastReset?.pubDate) {
      const globalResetMs = Date.parse(lastReset.pubDate)
      const isFree = typeof account.plan === 'string' && /^\s*free\b/i.test(account.plan)
      const hasGemini = account.windows.some((win) => isGeminiWindow(win))
      if (
        Number.isFinite(globalResetMs) &&
        updatedAtMs < globalResetMs &&
        hasGemini &&
        !(lastReset.scope === 'paid' && isFree)
      ) {
        return 'global_reset_unverified'
      }
    }
    for (const window of account.windows) {
      if (!window?.resetsAt) {
        continue
      }
      const resetTs = Date.parse(window.resetsAt)
      if (!Number.isFinite(resetTs)) {
        continue
      }
      if (window.window === 'weekly') {
        if (resetTs > updatedAtMs && resetTs <= nowMs) {
          return 'weekly_reset_passed'
        }
        // Trigger at most once within 30m before a weekly reset (updatedAt moves past resetTs - 30m).
        if (resetTs > nowMs && resetTs - nowMs <= BACKUP_RESET_SOON_MS && updatedAtMs < resetTs - BACKUP_RESET_SOON_MS) {
          return 'weekly_reset_soon'
        }
      } else if (window.window === '5h') {
        const usedPct = typeof window.usedPct === 'number' && Number.isFinite(window.usedPct) ? window.usedPct : 0
        if (usedPct >= BACKUP_FIVE_HOUR_RATE_CAP_PCT && resetTs > updatedAtMs && resetTs <= nowMs) {
          return 'five_hour_reset_passed'
        }
      }
    }
    if (mode === 'pre-switch' && nowMs - updatedAtMs >= maxAgeMs) {
      return 'stale_age'
    }
    return null
  }

  async function refreshStaleSavedBackups({
    maxCount = 1,
    mode = 'reset-only',
    maxAgeMs = backupRefreshMaxAgeMs,
    retryCooldownMs = backupRefreshRetryCooldownMs
  } = {}) {
    if (!backupRefreshEnabled || disposed || inFlightBatch || switchingAccountId) {
      return 0
    }
    if (remoteModeState.mode === 'remote') {
      return 0
    }
    const nowMs = now()
    const staleBackups = rebuildAccounts()
      .map((account) => ({
        account,
        reason: backupRefreshReason(account, nowMs, { mode, maxAgeMs })
      }))
      .filter(({ account, reason }) => {
        if (!reason) {
          return false
        }
        const lastAttempt = lastBackupRefreshAttemptById.get(account.id)
        const sameReason = lastAttempt && typeof lastAttempt === 'object' ? lastAttempt.reason === reason : true
        const lastAttemptAt = lastAttempt && typeof lastAttempt === 'object' ? lastAttempt.atMs : lastAttempt
        return !sameReason || !Number.isFinite(lastAttemptAt) || nowMs - lastAttemptAt >= retryCooldownMs
      })
      .sort((a, b) => {
        const aTs = a.account.updatedAt ? Date.parse(a.account.updatedAt) : Number.NEGATIVE_INFINITY
        const bTs = b.account.updatedAt ? Date.parse(b.account.updatedAt) : Number.NEGATIVE_INFINITY
        return aTs - bTs
      })
      .slice(0, Math.max(0, maxCount))
    let refreshedCount = 0
    for (const { account, reason } of staleBackups) {
      if (disposed || inFlightBatch || switchingAccountId) {
        break
      }
      lastBackupRefreshAttemptById.set(account.id, { atMs: now(), reason })
      orca.log(`[agy-usage-status] sandbox backup refresh (${account.id.slice(0, 8)}, ${reason})`)
      await refreshAccount(account.id, { sandboxOnly: true, skipAutoSwitch: true }).catch(() => {})
      refreshedCount += 1
    }
    return refreshedCount
  }

  async function captureCurrentAccount() {
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('account.captureCurrent')
    }
    try {
      await loadHostRoster()
    } catch {
      // Keep last known roster.
    }
    const credential = await readHostCredential()
    if (!credential) {
      throw makeSafeError('signed_out', '当前本机未检测到已登录的 agy 凭证')
    }
    const active = lastRoster.accounts.find((account) => account.active) ?? null
    const account = resolveAccountForCredential(credential, active?.id ?? null)
    await saveCredential(account.id, credential.contents)
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] captured current credential (${account.id.slice(0, 8)})`)
    if (!cache.accounts[account.id]?.windows?.length) {
      await refresh({ reason: 'capture' })
    }
    return getPublicState()
  }

  async function runBatchRefreshAll() {
    await loadCache()
    const accounts = rebuildAccounts()
    const targets = accounts.filter((account) => !account.active && account.hasCredential && account.paused !== true)
    const total = 1 + targets.length
    syncing = { running: true, kind: 'refresh-all', done: 0, total, message: `正在刷新当前账号 (1/${total})…`, error: null }
    postStateToPanels()
    try {
      await refresh({ reason: 'refresh-all' })
      let done = 1
      for (const account of targets) {
        if (disposed) break
        syncing = {
          running: true,
          kind: 'refresh-all',
          done,
          total,
          message: `正在沙箱刷新第 ${done + 1}/${total} 个账号…`,
          error: null
        }
        postStateToPanels()
        await sleep(batchStaggerMs)
        await refreshAccount(account.id)
        done += 1
      }
      syncing = { running: false, kind: null, done: 0, total: 0, message: null, error: null }
    } catch (error) {
      syncing = {
        running: false,
        kind: null,
        done: 0,
        total: 0,
        message: null,
        error: error instanceof Error ? error.message : '批量刷新失败'
      }
    } finally {
      syncing.running = false
      syncing.kind = null
      syncing.message = null
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
    }
    return getPublicState()
  }

  function refreshAllAuthorized(opts = {}) {
    if (remoteModeState.mode === 'remote') {
      return proxyRemoteAction('quota.refreshAll')
    }
    if (inFlightBatch) {
      return opts.awaitCompletion ? inFlightBatch : Promise.resolve(getPublicState())
    }
    syncing = { running: true, kind: 'refresh-all', done: 0, total: 1, message: '准备刷新全部已授权账号…', error: null }
    postStateToPanels()
    const batchPromise = (async () => {
      try {
        await runBatchRefreshAll()
      } finally {
        inFlightBatch = null
      }
      if (!disposed && effectiveAutoSwitchEnabled()) {
        await maybeAutoSwitch('refresh-all').catch(() => {})
      }
      return getPublicState()
    })()
    inFlightBatch = batchPromise
    if (opts.awaitCompletion) {
      return batchPromise
    }
    batchPromise.catch(() => {})
    return Promise.resolve(getPublicState())
  }

  async function runSyncAllFromOrca(opts = {}) {
    await loadCache()
    const forceRecapture = opts.forceRecapture === true
    await loadHostRoster()
    const rosterAccounts = lastRoster.accounts ?? []
    if (rosterAccounts.length === 0) {
      syncing = { running: false, kind: null, done: 0, total: 0, message: null, error: 'Orca 账号列表里暂无已保存的 Antigravity 账号' }
      postStateToPanels()
      throw makeSafeError('no_accounts', 'Orca 账号列表里暂无已保存的 Antigravity 账号')
    }
    const originalAccountId = lastRoster.activeAccountId ?? lastRoster.selectedAccountId ?? rosterAccounts[0]?.id ?? null
    const active = rosterAccounts.find((account) => account.id === originalAccountId) ?? rosterAccounts[0]
    const pausedSet = new Set(lastPausedIds)
    const needCapture = rosterAccounts.filter((account) => {
      if (pausedSet.has(account.id) && account.id !== active?.id) {
        return false
      }
      return forceRecapture || !cache.credentialAccountIds.includes(account.id)
    })

    const totalCapture = needCapture.length
    syncing = {
      running: true,
      kind: 'sync-orca',
      done: 0,
      total: totalCapture,
      message: totalCapture > 0 ? `正在捕获已保存账号令牌 (0/${totalCapture})…` : '已全部持有令牌，无需补录',
      error: null
    }
    postStateToPanels()

    let switchedAway = false
    let capturedCount = 0
    const capturedIds = []
    try {
      // 1. Capture active account first without switching, verifying Keychain has not drifted.
      if (active && (forceRecapture || !cache.credentialAccountIds.includes(active.id))) {
        try {
          const activeDrifted = inspectRosterDrift(lastRoster).drifted
          let cred = activeDrifted ? null : await readHostCredential()
          if (cred && credentialConflictsWithAccount(cred, active)) {
            cred = null
          }
          if (!cred) {
            await selectOrcaAccount(active.id)
            switchedAway = true
            cred = await readHostCredential()
          }
          if (cred && !credentialConflictsWithAccount(cred, active) && (matchCredentialToAccount(cred, [active]) || (!active.subject && !active.email))) {
            await saveCredential(active.id, cred.contents)
            capturedIds.push(active.id)
            capturedCount += 1
          } else if (cred) {
            updateCachedAccountError(active, 'identity_mismatch', '读取到的凭证身份与目标账号不一致，已跳过')
          }
        } catch {
          // Keep going for other accounts.
        }
        syncing = {
          running: true,
          kind: 'sync-orca',
          done: capturedCount,
          total: totalCapture,
          message: `正在捕获已保存账号令牌 (${capturedCount}/${totalCapture})…`,
          error: null
        }
        rebuildAccounts()
        postStateToPanels()
      }

      // 2. Briefly select each remaining account to snapshot its native token, then restore.
      const othersToCapture = needCapture.filter((account) => account.id !== active?.id)
      for (const account of othersToCapture) {
        if (disposed) break
        syncing = {
          running: true,
          kind: 'sync-orca',
          done: capturedCount,
          total: totalCapture,
          message: `正在短暂切换并捕获令牌 (${capturedCount + 1}/${totalCapture})…`,
          error: null
        }
        postStateToPanels()
        try {
          await selectOrcaAccount(account.id)
          switchedAway = true
          const cred = await readHostCredential()
          if (!cred) {
            updateCachedAccountError(account, 'keychain_empty', '切换后未读到该账号凭证')
          } else {
            const matched = matchCredentialToAccount(cred, [account])
            if (matched || (!account.subject && !account.email)) {
              await saveCredential(account.id, cred.contents)
              capturedIds.push(account.id)
              capturedCount += 1
            } else {
              updateCachedAccountError(account, 'identity_mismatch', '读取到的凭证身份与目标账号不一致，已跳过')
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : '捕获该账号令牌失败'
          updateCachedAccountError(account, 'capture_failed', message)
        }
        await persistCache()
        rebuildAccounts()
        postStateToPanels()
      }
    } finally {
      if (switchedAway && originalAccountId) {
        syncing = {
          running: true,
          kind: 'sync-orca',
          done: capturedCount,
          total: totalCapture || rosterAccounts.length,
          message: '正在恢复原当前登录账号…',
          error: null
        }
        postStateToPanels()
        try {
          await selectOrcaAccount(originalAccountId)
          await loadHostRoster()
        } catch {
          orca.log('[agy-usage-status] failed to restore original account after sync')
        }
      }
    }

    // 3. Sandbox-refresh only the accounts captured in this run.
    // Never call native agy here: the keychain can still belong to the last switched account
    // and would overwrite the current account's quota.
    try {
      const refreshIds = capturedIds.filter((id) => !pausedSet.has(id) || id === originalAccountId)
      const refreshTotal = refreshIds.length
      syncing = {
        running: true,
        kind: 'sync-orca',
        done: 0,
        total: refreshTotal,
        message:
          refreshTotal > 0
            ? `原账号已恢复，正在沙箱刷新刚补录的账号 (0/${refreshTotal})…`
            : '原账号已恢复，没有新补录的账号需要刷新',
        error: null
      }
      postStateToPanels()
      let refreshed = 0
      for (const accountId of refreshIds) {
        if (disposed) break
        syncing = {
          running: true,
          kind: 'sync-orca',
          done: refreshed,
          total: refreshTotal,
          message: `正在沙箱刷新刚补录的账号 (${refreshed + 1}/${refreshTotal})…`,
          error: null
        }
        postStateToPanels()
        await sleep(batchStaggerMs)
        await refreshAccount(accountId, { sandboxOnly: true })
        refreshed += 1
      }
      syncing = { running: false, kind: null, done: 0, total: 0, message: null, error: null }
    } catch (error) {
      syncing = {
        running: false,
        kind: null,
        done: 0,
        total: 0,
        message: null,
        error: error instanceof Error ? error.message : '同步刷新失败'
      }
    } finally {
      syncing.running = false
      syncing.kind = null
      syncing.message = null
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
    }
    orca.log(`[agy-usage-status] sync-orca finished: captured=${capturedCount} total=${rosterAccounts.length}`)
    return getPublicState()
  }

  function syncAllFromOrca(opts = {}) {
    if (remoteModeState.mode === 'remote') {
      return proxyRemoteAction('accounts.syncAllFromOrca', { forceRecapture: opts.forceRecapture === true })
    }
    if (inFlightBatch) {
      return opts.awaitCompletion ? inFlightBatch : Promise.resolve(getPublicState())
    }
    syncing = { running: true, kind: 'sync-orca', done: 0, total: 1, message: '准备同步 Orca 已保存账号…', error: null }
    postStateToPanels()
    inFlightBatch = runSyncAllFromOrca(opts).finally(() => {
      inFlightBatch = null
    })
    if (opts.awaitCompletion) {
      return inFlightBatch
    }
    inFlightBatch.catch(() => {})
    return Promise.resolve(getPublicState())
  }

  async function startAuth(opts = {}) {
    await loadCache()
    const bin = options.bin ?? (await findAgyBinary(options))
    if (!bin) {
      throw makeSafeError('no_binary', '未找到 agy，请先安装 Antigravity CLI')
    }
    const accounts = rebuildAccounts()
    const target = opts.accountId ? accounts.find((account) => account.id === opts.accountId) : null
    const prepared = envForAgy(options.env ?? process.env, options)
    await authManager.start({
      bin,
      env: prepared.env,
      targetAccountId: target?.id ?? null,
      targetLabel: target?.label ?? null
    })
    postStateToPanels()
    orca.log('[agy-usage-status] started isolated OAuth login session')
    return getPublicState()
  }

  async function openAuthUrl() {
    const session = authManager.getPublicSession()
    if (!session || !session.authUrl) {
      throw makeSafeError('auth_no_session', '当前没有进行中的登录会话')
    }
    await openBrowserUrl(session.authUrl)
    return { ok: true }
  }

  async function submitAuth({ sessionId, code } = {}) {
    await loadCache()
    const result = await authManager.submit(sessionId, code)
    try {
      await loadHostRoster()
    } catch {
      // Keep last known roster.
    }
    const account = resolveAccountForCredential(result.credential, result.targetAccountId)
    await saveCredential(account.id, result.credential.contents)
    const parsedUsage = parseAgyUsageOutput(result.stdout, result.stderr)
    const attemptIso = new Date(now()).toISOString()
    if (parsedUsage.kind === 'ok' && parsedUsage.windows.length > 0) {
      updateCachedAccountQuota(account, parsedUsage.windows, attemptIso)
      await persistCache()
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
    } else {
      rebuildAccounts()
      postStateToPanels()
      await refreshAccount(account.id)
    }
    orca.log(`[agy-usage-status] isolated OAuth bound account (${account.id.slice(0, 8)})`)
    return getPublicState()
  }

  async function cancelAuth({ sessionId } = {}) {
    await authManager.cancel(sessionId)
    postStateToPanels()
    return getPublicState()
  }

  async function selectAccount(accountId, opts = {}) {
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('account.select', { accountId })
    }
    if (!accountId || typeof accountId !== 'string') {
      throw makeSafeError('invalid_account', '缺少要切换的账号 ID')
    }
    if (inFlightBatch) {
      throw makeSafeError('busy', '批量同步或刷新进行中，请稍后再切换账号')
    }
    if (switchingAccountId) {
      throw makeSafeError('busy', '正在切换账号，请稍候')
    }
    const accounts = rebuildAccounts()
    const target = accounts.find((account) => account.id === accountId)
    if (!target) {
      throw makeSafeError('not_found', '找不到该账号')
    }
    if (target.origin !== 'orca') {
      throw makeSafeError('not_orca_account', '独立授权的本地账号未登记在 Orca 账号库中，无法直接设为全局当前号')
    }
    if (target.active) {
      return getPublicState()
    }
    switchingAccountId = accountId
    postStateToPanels()
    try {
      await selectOrcaAccount(accountId)
      try {
        await loadHostRoster()
      } catch {
        lastRoster = {
          ...lastRoster,
          activeAccountId: accountId,
          selectedAccountId: accountId,
          accounts: (lastRoster.accounts ?? []).map((row) => ({ ...row, active: row.id === accountId }))
        }
      }
      const cached = cache.accounts[accountId] ?? null
      state.windows = cached?.windows ? cached.windows.map((window) => ({ ...window })) : null
      state.updatedAt = cached?.updatedAt ?? null
      state.status = state.windows ? 'stale' : 'idle'
      state.lastError = null
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
      orca.log(`[agy-usage-status] switched active account (${accountId.slice(0, 8)})`)
    } finally {
      switchingAccountId = null
      postStateToPanels()
    }
    const isManualSelection = opts.manual === true || (opts.reason !== 'auto-switch' && opts.autoAdvance !== true)
    const switchNowMs = now()
    cache.serviceWatchSince = new Date(switchNowMs).toISOString()
    if (isManualSelection && effectiveAutoSwitchManualHoldMinutes() > 0) {
      const targetAfterSwitch = rebuildAccounts().find((account) => account.id === accountId) ?? target
      const initialHeadroom = strategySwitchHeadroom(
        state.windows ?? targetAfterSwitch?.windows,
        effectiveAutoSwitchStrategy(),
        switchNowMs,
        state.updatedAt ?? targetAfterSwitch?.updatedAt ?? switchNowMs,
        targetAfterSwitch
      )
      cache.manualSelectedAccountId = accountId
      cache.manualSelectedAt = new Date(switchNowMs).toISOString()
      cache.manualSelectedBaselineDueAt =
        initialHeadroom.known && Number.isFinite(initialHeadroom.dueAtMs)
          ? new Date(initialHeadroom.dueAtMs).toISOString()
          : null
    } else {
      clearManualHoldFields()
    }
    await persistCache()
    if (opts.skipRefresh === true) {
      return getPublicState()
    }
    // Call runRefresh directly. refresh() joins inFlightRefresh, and auto-switch
    // invokes selectAccount from inside that same refresh.
    const refreshed = await runRefresh(opts.reason ?? 'account-switch')
    if (isManualSelection && cache.manualSelectedAccountId === accountId) {
      const refreshedTarget = rebuildAccounts().find((account) => account.id === accountId) ?? target
      const freshHeadroom = strategySwitchHeadroom(
        state.windows ?? refreshedTarget?.windows,
        effectiveAutoSwitchStrategy(),
        now(),
        now(),
        refreshedTarget
      )
      if (freshHeadroom.known && Number.isFinite(freshHeadroom.dueAtMs)) {
        cache.manualSelectedBaselineDueAt = new Date(freshHeadroom.dueAtMs).toISOString()
        await persistCache()
      }
    }
    const landedError = refreshed?.lastError
    const landedUnusable =
      isAuthUnusable(landedError) ||
      isTosDisabled(landedError) ||
      isAccountBlockingError(landedError) ||
      landedError?.kind === 'no_quota'
    const activeThresholds = effectiveSwitchThresholds()
    const landedThreshold = clampInt(opts.maxUsedPct, activeThresholds.maxUsedPct, 1, 100)
    const landedFiveHourPct =
      typeof opts.fiveHourMaxUsedPct === 'number' && Number.isFinite(opts.fiveHourMaxUsedPct)
        ? clampInt(opts.fiveHourMaxUsedPct, activeThresholds.fiveHourPct, 1, 100)
        : activeThresholds.fiveHourPct
    const landedWeeklyPct =
      typeof opts.weeklyMaxUsedPct === 'number' && Number.isFinite(opts.weeklyMaxUsedPct)
        ? clampInt(opts.weeklyMaxUsedPct, activeThresholds.weeklyPct, 1, 100)
        : activeThresholds.weeklyPct
    const landedStrategy = normalizeAutoSwitchStrategy(opts.strategy ?? effectiveAutoSwitchStrategy())
    const requireQuotaCheck = opts.requireQuota === true || opts.requireGeminiQuota === true
    const landedEvaluation =
      requireQuotaCheck && refreshed?.status === 'ok' && Array.isArray(refreshed.windows)
        ? evaluateWindowThresholds(refreshed.windows, landedStrategy, {
            fiveHourThresholdPct: landedFiveHourPct,
            weeklyThresholdPct: landedWeeklyPct,
            nowMs: now(),
            isCached: false
          })
        : null
    const landedQuotaExhausted = landedEvaluation !== null && landedEvaluation.triggered
    const shouldAutoAdvance = opts.autoAdvance === true && opts.skipUsableCheck !== true
    if (!shouldAutoAdvance || (!landedUnusable && !landedQuotaExhausted)) {
      if ((opts.hop ?? 0) > 0 && refreshed?.status === 'ok') {
        await notifyAccountSwitch(`Antigravity 已切到可用账号`, `当前为 ${target.label}`)
      }
      return refreshed
    }
    return advancePastUnusableAccount(target, {
      ...opts,
      strategy: landedStrategy,
      maxUsedPct: landedThreshold,
      fiveHourMaxUsedPct: landedFiveHourPct,
      weeklyMaxUsedPct: landedWeeklyPct,
      exhaustedQuotaPct: landedQuotaExhausted ? landedEvaluation.triggerUsedPct : null,
      exhaustedBucket: landedQuotaExhausted ? landedEvaluation.triggerBucket : null
    })
  }

  function strategyBucketDisplayName(strategyOrBucket) {
    if (strategyOrBucket === 'opus') return 'Opus (Claude/GPT)'
    if (strategyOrBucket === 'either') return 'Gemini / Opus'
    return 'Gemini'
  }

  async function notifyAccountSwitch(title, body) {
    await orca.host
      .call('notifications.show', { title, body })
      .catch(() => {})
  }

  async function advancePastUnusableAccount(failedTarget, opts = {}) {
    const hop = (opts.hop ?? 0) + 1
    const excluded = new Set(opts.excludeAccountIds ?? [])
    excluded.add(failedTarget.id)
    const strategy = normalizeAutoSwitchStrategy(opts.strategy ?? effectiveAutoSwitchStrategy())
    const exhaustedQuotaPct =
      typeof opts.exhaustedQuotaPct === 'number' && Number.isFinite(opts.exhaustedQuotaPct)
        ? opts.exhaustedQuotaPct
        : typeof opts.exhaustedGeminiPct === 'number' && Number.isFinite(opts.exhaustedGeminiPct)
          ? opts.exhaustedGeminiPct
          : null
    const bucketName = strategyBucketDisplayName(opts.exhaustedBucket ?? strategy)
    const tos = exhaustedQuotaPct === null && isTosDisabled(state.lastError)
    const blockingOfficial = exhaustedQuotaPct === null && !tos && isAccountBlockingError(state.lastError)
    const noQuota = exhaustedQuotaPct === null && state.lastError?.kind === 'no_quota'
    const kind =
      exhaustedQuotaPct !== null
        ? strategy === 'opus'
          ? 'opus_exhausted'
          : 'gemini_exhausted'
        : tos
          ? 'tos_disabled'
          : blockingOfficial
            ? state.lastError?.kind || 'official_error'
            : noQuota
              ? 'no_quota'
              : 'signed_out'
    const isGenericSignedOut = kind === 'signed_out' && !isExplicitTokenRevocation(state.lastError?.message)
    const genericSignedOutChain = isGenericSignedOut
      ? [...new Set([...(Array.isArray(opts.consecutiveGenericSignedOutIds) ? opts.consecutiveGenericSignedOutIds : []), failedTarget.id])]
      : []
    if (isGenericSignedOut && genericSignedOutChain.length >= 2) {
      for (const id of genericSignedOutChain) {
        if (cache.accounts[id]?.lastError?.kind === 'signed_out') {
          cache.accounts[id].lastError = null
        }
      }
      const restoreId =
        typeof opts.originAccountId === 'string' && opts.originAccountId.trim().length > 0 ? opts.originAccountId : null
      if (restoreId && restoreId !== failedTarget.id) {
        try {
          await selectOrcaAccount(restoreId)
          try {
            await loadHostRoster()
          } catch {
            lastRoster = {
              ...lastRoster,
              activeAccountId: restoreId,
              selectedAccountId: restoreId,
              accounts: (lastRoster.accounts ?? []).map((row) => ({ ...row, active: row.id === restoreId }))
            }
          }
        } catch {
          // Best-effort restore when keychain/daemon is transiently unavailable.
        }
      }
      const restoredId = restoreId ?? failedTarget.id
      const restoredCached = cache.accounts[restoredId] ?? null
      state.windows = restoredCached?.windows ? restoredCached.windows.map((window) => ({ ...window })) : null
      state.updatedAt = restoredCached?.updatedAt ?? null
      state.status = state.windows ? 'stale' : 'error'
      state.lastError = {
        kind: 'keychain_locked',
        message: '连续多个账号报 agy 未登录（疑似系统锁屏或钥匙串暂时不可读），已中止自动切号并保留账号状态，解锁后刷新即可恢复'
      }
      recentAutoSwitchFromIds.clear()
      await persistCache()
      rebuildAccounts()
      await syncStatusBar()
      postStateToPanels()
      orca.log(
        `[agy-usage-status] keychain circuit breaker tripped (${genericSignedOutChain.length} consecutive generic signed_out); rolled back and halted switch`
      )
      await notifyAccountSwitch(
        'Antigravity 钥匙串暂时不可读',
        '连续多个账号报未登录（疑似锁屏或钥匙串受限），已中止切号并保留原账号状态，解锁后点刷新即可恢复'
      )
      return getPublicState()
    }
    if (exhaustedQuotaPct === null) {
      const message = tos
        ? '账号因违反服务条款已停用，已跳过'
        : blockingOfficial
          ? (state.lastError?.message || '官方接口报错，已跳过').slice(0, 320)
          : noQuota
            ? '读不到额度，已跳过'
            : '登录失效，已跳过'
      updateCachedAccountError(failedTarget, kind, message)
      await persistCache()
      rebuildAccounts()
    }
    orca.log(
      exhaustedQuotaPct !== null
        ? `[agy-usage-status] switched account ${bucketName} exhausted (${failedTarget.id.slice(0, 8)}, ${exhaustedQuotaPct}%), trying next`
        : `[agy-usage-status] switched account unusable (${failedTarget.id.slice(0, 8)}, ${kind}), trying next`
    )
    const blockingTitle =
      kind === 'region_unsupported'
        ? 'Antigravity 账号地区不支持'
        : kind === 'verification_required'
          ? 'Antigravity 账号需要验证'
          : kind === 'account_ineligible'
            ? 'Antigravity 账号不可用'
            : 'Antigravity 账号官方报错'
    await notifyAccountSwitch(
      exhaustedQuotaPct !== null
        ? `Antigravity 目标账号 ${bucketName} 额度已用完`
        : tos
          ? 'Antigravity 账号已停用'
          : blockingOfficial
            ? blockingTitle
            : 'Antigravity 账号登录失效',
      exhaustedQuotaPct !== null
        ? `${failedTarget.label} 的 ${bucketName} 额度已用 ${exhaustedQuotaPct}%，正在切下一个`
        : tos
          ? `${failedTarget.label} 因违反服务条款已停用，正在切下一个`
          : blockingOfficial
            ? `${failedTarget.label}（${(state.lastError?.message || kind).slice(0, 140)}），正在切下一个`
            : `${failedTarget.label} 无法登录，正在切下一个`
    )
    if (hop >= MAX_UNUSABLE_SWITCH_HOPS) {
      await notifyAccountSwitch(
        exhaustedQuotaPct !== null
          ? `Antigravity 没有剩余 ${bucketName} 额度的备用号`
          : tos || blockingOfficial
            ? 'Antigravity 没有可用的备用号'
            : 'Antigravity 没有可登录的备用号',
        exhaustedQuotaPct !== null
          ? `连续多个账号 ${bucketName} 额度已用完，已停止自动切号`
          : tos || blockingOfficial
            ? '连续多个账号不可用，已停止自动切号'
            : '连续多个账号无法登录，已停止自动切号'
      )
      return getPublicState()
    }
    const activeThresholds = effectiveSwitchThresholds()
    const nextMaxUsedPct = clampInt(opts.maxUsedPct, activeThresholds.maxUsedPct, 1, 100)
    const nextFiveHourPct =
      typeof opts.fiveHourMaxUsedPct === 'number' && Number.isFinite(opts.fiveHourMaxUsedPct)
        ? clampInt(opts.fiveHourMaxUsedPct, activeThresholds.fiveHourPct, 1, 100)
        : activeThresholds.fiveHourPct
    const nextWeeklyPct =
      typeof opts.weeklyMaxUsedPct === 'number' && Number.isFinite(opts.weeklyMaxUsedPct)
        ? clampInt(opts.weeklyMaxUsedPct, activeThresholds.weeklyPct, 1, 100)
        : activeThresholds.weeklyPct
    const best = selectBestSwitchCandidate(rebuildAccounts(), {
      nowMs: now(),
      maxUsedPct: nextMaxUsedPct,
      fiveHourMaxUsedPct: nextFiveHourPct,
      weeklyMaxUsedPct: nextWeeklyPct,
      strategy,
      allowUnread: opts.allowUnread === true,
      excludeAccountIds: [...excluded],
      currentAccountId: failedTarget.id
    })
    if (!best.candidate) {
      await notifyAccountSwitch(
        exhaustedQuotaPct !== null
          ? `Antigravity 没有剩余 ${bucketName} 额度的备用号`
          : tos || blockingOfficial
            ? 'Antigravity 没有可用的备用号'
            : 'Antigravity 没有可登录的备用号',
        exhaustedQuotaPct !== null
          ? `${failedTarget.label} 的 ${bucketName} 额度已用 ${exhaustedQuotaPct}%，切号池里没有剩余 ${bucketName} 额度的备用号`
          : tos
            ? `${failedTarget.label} 因违反服务条款已停用，切号池里没有下一个`
            : blockingOfficial
              ? `${failedTarget.label}（${(state.lastError?.message || kind).slice(0, 140)}），切号池里没有下一个`
              : `${failedTarget.label} 无法登录，切号池里没有下一个`
      )
      return getPublicState()
    }
    return selectAccount(best.candidate.id, {
      ...opts,
      strategy,
      autoAdvance: true,
      exhaustedQuotaPct: null,
      exhaustedGeminiPct: null,
      maxUsedPct: nextMaxUsedPct,
      fiveHourMaxUsedPct: nextFiveHourPct,
      weeklyMaxUsedPct: nextWeeklyPct,
      originAccountId: opts.originAccountId ?? failedTarget.id,
      consecutiveGenericSignedOutIds: genericSignedOutChain,
      hop,
      excludeAccountIds: [...excluded],
      skipRefresh: false,
      skipUsableCheck: false
    })
  }

  async function setAccountSwitchPool({ accountId, enabled } = {}) {
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('account.setSwitchPool', { accountId, enabled: Boolean(enabled) })
    }
    if (!accountId || typeof accountId !== 'string') {
      throw makeSafeError('invalid_account', '缺少账号 ID')
    }
    const accounts = rebuildAccounts()
    const target = accounts.find((account) => account.id === accountId)
    if (!target) {
      throw makeSafeError('not_found', '找不到该账号')
    }
    if (target.origin === 'local') {
      throw makeSafeError('not_orca_account', '独立授权的本地账号无法加入一键切号池')
    }
    const disabled = new Set(cache.switchPoolDisabledIds ?? [])
    if (enabled === false) {
      disabled.add(accountId)
    } else {
      disabled.delete(accountId)
    }
    cache.switchPoolDisabledIds = [...disabled]
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] updated switch pool (${accountId.slice(0, 8)}, enabled=${enabled !== false})`)
    return getPublicState()
  }

  async function setAutoSwitchEnabled({ enabled } = {}) {
    await loadConfig()
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoSwitch.setEnabled', { enabled: Boolean(enabled) })
    }
    cache.autoSwitchOverride = Boolean(enabled)
    cache.autoSwitchPanelOverride = Boolean(enabled)
    if (cache.autoSwitchPanelOverride) {
      clearManualHoldFields()
    }
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] auto-switch set to ${cache.autoSwitchPanelOverride}`)
    if (cache.autoSwitchPanelOverride && state.status === 'ok') {
      await maybeAutoSwitch('toggle').catch(() => {})
    }
    return getPublicState()
  }

  async function setAutoSwitchMode({ mode } = {}) {
    await loadConfig()
    await loadCache()
    const next = normalizeAutoSwitchMode(mode)
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoSwitch.setMode', { mode: next })
    }
    const prev = effectiveAutoSwitchMode()
    if (next === 'burst' && prev !== 'burst') {
      cache.preBurstAutoSwitchPanelOverride = cache.autoSwitchPanelOverride
      cache.autoSwitchPanelOverride = true
    } else if (next === 'normal' && prev === 'burst') {
      cache.autoSwitchPanelOverride = cache.preBurstAutoSwitchPanelOverride ?? null
      cache.preBurstAutoSwitchPanelOverride = null
    }
    cache.autoSwitchModeOverride = next
    clearManualHoldFields()
    await persistCache()
    startPolling({ resetSchedule: true })
    rebuildAccounts()
    postStateToPanels()
    orca.log(
      `[agy-usage-status] auto-switch mode set to ${next} (poll=${effectivePollIntervalMinutes()}m)`
    )
    if (next === 'burst' && effectiveAutoSwitchEnabled() && state.status === 'ok') {
      await maybeAutoSwitch('mode-change').catch(() => {})
    }
    return getPublicState()
  }

  async function setAutoSwitchStrategy({ strategy } = {}) {
    await loadConfig()
    await loadCache()
    const next = normalizeAutoSwitchStrategy(strategy)
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoSwitch.setStrategy', { strategy: next })
    }
    cache.autoSwitchStrategyOverride = next
    clearManualHoldFields()
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] auto-switch strategy set to ${next}`)
    if (effectiveAutoSwitchEnabled() && state.status === 'ok') {
      await maybeAutoSwitch('strategy-change').catch(() => {})
    }
    return getPublicState()
  }

  async function setAutoSwitchManualHold({ minutes } = {}) {
    await loadConfig()
    await loadCache()
    const next = normalizeManualSwitchHoldMinutes(minutes, DEFAULT_MANUAL_SWITCH_HOLD_MINUTES)
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoSwitch.setManualHold', { minutes: next })
    }
    cache.autoSwitchManualHoldMinutesOverride = next
    if (next <= 0) {
      clearManualHoldFields()
    }
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] auto-switch manual hold set to ${next}m`)
    if (effectiveAutoSwitchEnabled() && state.status === 'ok') {
      await maybeAutoSwitch('manual-hold-change').catch(() => {})
    }
    return getPublicState()
  }

  async function clearManualSwitchHold() {
    await loadConfig()
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoSwitch.clearManualHold', {})
    }
    clearManualHoldFields()
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log('[agy-usage-status] auto-switch manual hold cleared')
    if (effectiveAutoSwitchEnabled() && state.status === 'ok') {
      await maybeAutoSwitch('manual-hold-clear').catch(() => {})
    }
    return getPublicState()
  }

  async function setAutoWakeupEnabled({ enabled } = {}) {
    await loadConfig()
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoWakeup.setEnabled', { enabled: Boolean(enabled) })
    }
    cache.autoWakeupPanelOverride = Boolean(enabled)
    await persistCache()
    if (cache.autoWakeupPanelOverride) {
      startWeeklyWakeupWatch()
    } else {
      stopWeeklyWakeupWatch()
    }
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] auto-wakeup set to ${cache.autoWakeupPanelOverride}`)
    if (cache.autoWakeupPanelOverride) {
      await runWeeklyWakeupTick().catch(() => {})
    }
    return getPublicState()
  }

  async function setAutoWakeupScope({ scope } = {}) {
    await loadConfig()
    await loadCache()
    const next = normalizeWeeklyWakeupScope(scope)
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('autoWakeup.setScope', { scope: next })
    }
    cache.autoWakeupScopeOverride = next
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] auto-wakeup scope set to ${next}`)
    if (effectiveAutoWakeupEnabled()) {
      await runWeeklyWakeupTick().catch(() => {})
    }
    return getPublicState()
  }

  async function switchToNextAccount(opts = {}) {
    await loadConfig()
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('account.switchNext', { allowUnread: opts.allowUnread !== false })
    }
    if (inFlightBatch) {
      throw makeSafeError('busy', '批量同步或刷新进行中，请稍后再切号')
    }
    if (switchingAccountId) {
      throw makeSafeError('busy', '正在切换账号，请稍候')
    }
    const strategy = normalizeAutoSwitchStrategy(opts.strategy ?? effectiveAutoSwitchStrategy())
    const bucketName = strategyBucketDisplayName(strategy)
    await refreshStaleSavedBackups({
      maxCount: PRE_SWITCH_BACKUP_REFRESH_LIMIT,
      mode: 'pre-switch',
      maxAgeMs: SWITCH_READING_MAX_AGE_MS,
      retryCooldownMs: PRE_SWITCH_BACKUP_REFRESH_RETRY_COOLDOWN_MS
    }).catch(() => 0)
    const accounts = rebuildAccounts()
    const active = accounts.find((account) => account.active) ?? null
    const thresholds = effectiveSwitchThresholds()
    const best = selectBestSwitchCandidate(accounts, {
      nowMs: now(),
      maxUsedPct: thresholds.maxUsedPct,
      fiveHourMaxUsedPct: thresholds.fiveHourPct,
      weeklyMaxUsedPct: thresholds.weeklyPct,
      strategy,
      allowUnread: opts.allowUnread !== false,
      currentAccountId: active?.id ?? null
    })
    if (!best.candidate) {
      throw makeSafeError('no_switch_candidate', `切号池中暂无有 ${bucketName} 额度的备用账号（请检查切号池或刷新额度）`)
    }
    return selectAccount(best.candidate.id, {
      autoAdvance: true,
      strategy,
      maxUsedPct: thresholds.maxUsedPct,
      fiveHourMaxUsedPct: thresholds.fiveHourPct,
      weeklyMaxUsedPct: thresholds.weeklyPct,
      allowUnread: opts.allowUnread !== false,
      requireQuota: true,
      requireGeminiQuota: strategy === 'gemini',
      originAccountId: active?.id ?? null,
      consecutiveGenericSignedOutIds: []
    })
  }

  async function checkGlobalReset(opts = {}) {
    await loadConfig()
    await loadCache()
    const force = opts.force === true
    const silent = opts.silent === true
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('reset.check', { force })
    }
    if (!force && !config.globalResetFeedEnabled) {
      return getPublicState()
    }
    const nowMs = now()
    const effectiveResetPollMs = hasCustomResetFeedPollMs
      ? resetFeedPollMs
      : Math.max(60_000, cache.resetForecast?.recommendedPollMs ?? resetFeedPollMs)
    if (!force && lastResetFeedCheckAtMs > 0 && nowMs - lastResetFeedCheckAtMs < effectiveResetPollMs) {
      return getPublicState()
    }
    if (resetChecking) {
      return getPublicState()
    }
    const feedUrl = config.globalResetFeedUrl || DEFAULT_GLOBAL_RESET_FEED_URL
    resetChecking = true
    lastResetFeedCheckAtMs = nowMs
    if (!silent) {
      postStateToPanels()
    }
    try {
      const [rssRes, statusRes, forecastRes, agyStatusRes] = await Promise.allSettled([
        fetchGlobalResetFeed(feedUrl),
        fetchResetForecastText(DEFAULT_GEMINI_RESET_STATUS_URL),
        fetchResetForecastText(DEFAULT_GEMINI_RESET_FORECAST_URL),
        fetchResetForecastText(DEFAULT_ANTIGRAVITY_RESETS_URL)
      ])
      if (disposed) {
        return getPublicState()
      }
      if (
        rssRes.status === 'rejected' &&
        statusRes.status === 'rejected' &&
        forecastRes.status === 'rejected' &&
        agyStatusRes.status === 'rejected'
      ) {
        throw rssRes.reason
      }
      const rssEvent = rssRes.status === 'fulfilled' ? latestResetEventFromRss(rssRes.value) : null
      const statusText = statusRes.status === 'fulfilled' ? statusRes.value : ''
      const forecastText = forecastRes.status === 'fulfilled' ? forecastRes.value : ''
      const agyStatusText = agyStatusRes.status === 'fulfilled' ? agyStatusRes.value : ''
      const statusParsed = parseGeminiResetStatusJson(statusText)
      const agyParsed = parseAntigravityResetsStatusJson(agyStatusText)
      const latest = pickNewestGlobalResetEvent([rssEvent, statusParsed.lastReset, agyParsed.lastReset])
      const checkNowMs = now()
      const hasForecastPayload = Boolean(
        (typeof statusText === 'string' && statusText.trim()) ||
          (typeof forecastText === 'string' && forecastText.trim()) ||
          (typeof agyStatusText === 'string' && agyStatusText.trim())
      )
      let cacheDirty = false
      if (hasForecastPayload) {
        const forecastSummary = buildResetForecastSummary({
          statusData: statusText,
          forecastData: forecastText,
          agyStatusData: agyStatusText,
          lastGlobalReset: latest ?? cache.lastGlobalReset,
          nowMs: checkNowMs,
          checkedAt: new Date(checkNowMs).toISOString()
        })
        if (forecastSummary.sources.length > 0) {
          const prevSig = JSON.stringify(cache.resetForecast ?? null)
          cache.resetForecast = forecastSummary
          if (JSON.stringify(cache.resetForecast) !== prevSig) {
            cacheDirty = true
          }
          if (forecastSummary.upcomingReset) {
            const upcomingKey = `${forecastSummary.upcomingReset.targetAt ?? ''}|${forecastSummary.upcomingReset.title}`
            if (cache.upcomingResetNotifiedKey !== upcomingKey) {
              cache.upcomingResetNotifiedKey = upcomingKey
              cacheDirty = true
              await orca.host
                .call('notifications.show', {
                  title: 'Gemini 全局重置预告',
                  body: forecastSummary.upcomingReset.title
                })
                .catch(() => {})
            }
          }
        }
      }
      if (!latest) {
        if (cacheDirty) {
          await persistCache()
        }
        return getPublicState()
      }
      const currentAccounts = rebuildAccounts()
      const applied = applyGlobalGeminiResetToCache(cache, latest, currentAccounts, { nowMs: checkNowMs })
      if (applied.applied) {
        // Also clear active in-memory Gemini windows if their reading predates this global reset.
        const activeAccount = currentAccounts.find((account) => account.active) ?? null
        const activeUpdatedTs = state.updatedAt ? Date.parse(state.updatedAt) : Number.NaN
        const activeIsFree = typeof activeAccount?.plan === 'string' && /^\s*free\b/i.test(activeAccount.plan)
        if (
          state.windows &&
          (!Number.isFinite(activeUpdatedTs) || activeUpdatedTs < latest.resetAtMs) &&
          !(latest.scope === 'paid' && activeIsFree)
        ) {
          state.windows = clearGeminiWindowsForGlobalReset(state.windows, latest.pubDate)
        }
        const strategy = effectiveAutoSwitchStrategy()
        recentAutoSwitchFromIds.clear()
        if (strategy !== 'opus') {
          clearManualHoldFields()
        }
        await persistCache()
        rebuildAccounts()
        await syncStatusBar()
        postStateToPanels()
        orca.log(
          `[agy-usage-status] global Gemini reset applied (${latest.guid}, affected=${applied.affectedAccountIds.length})`
        )
        if (applied.affectedAccountIds.length > 0) {
          await orca.host
            .call('notifications.show', {
              title: 'Gemini 全局额度已重置',
              body: `已将本地 ${applied.affectedAccountIds.length} 个账号的 Gemini 已用量清零（保留原未来重置时间，Claude/GPT 不变），后续轮询将逐个复核备用号`
            })
            .catch(() => {})
        }
        if (strategy !== 'opus' && effectiveAutoSwitchEnabled() && !disposed) {
          await maybeAutoSwitch('global-reset').catch(() => {})
        }
      } else if (cacheDirty) {
        await persistCache()
      }
    } catch (error) {
      if (!silent) {
        throw error
      }
      orca.log(`[agy-usage-status] global reset check skipped: ${error instanceof Error ? error.message.slice(0, 120) : 'error'}`)
    } finally {
      resetChecking = false
      postStateToPanels()
    }
    return getPublicState()
  }

  function formatLeadHoursText(leadHours) {
    if (!Number.isFinite(leadHours) || leadHours <= 0) return '2 小时'
    if (leadHours >= 24) {
      const days = Math.floor(leadHours / 24)
      const remHours = Math.round(leadHours - days * 24)
      return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`
    }
    return `${Math.max(2, Math.round(leadHours))} 小时`
  }

  async function maybeAutoSwitch(reason) {
    if (disposed || inFlightBatch || switchingAccountId) {
      return null
    }
    if (!effectiveAutoSwitchEnabled()) {
      return null
    }
    const nowMs = now()
    const bypassCooldown =
      reason === 'global-reset' ||
      reason === 'toggle' ||
      reason === 'mode-change' ||
      reason === 'strategy-change' ||
      reason === 'manual-hold-clear' ||
      reason === 'manual-hold-change'
    const activeCooldownMs = effectiveAutoSwitchCooldownMs()
    if (!bypassCooldown && lastAutoSwitchAtMs > 0 && nowMs - lastAutoSwitchAtMs < activeCooldownMs) {
      return null
    }
    const accounts = rebuildAccounts()
    const active = accounts.find((account) => account.active) ?? null
    const failureKind = state.lastError?.kind ?? null
    const triggerErrorMessage = typeof state.lastError?.message === 'string' ? state.lastError.message : null
    const loginDead = isCachedLoginDead(active) || failureKind === 'signed_out'
    const blockingOfficial = isAccountBlockingError(state.lastError)
    const noQuota = failureKind === 'no_quota'
    const hasCachedWindows = Array.isArray(active?.windows) && active.windows.length > 0
    // Keychain drift with a saved reading stays put: an old agy process can overwrite the
    // keychain while the selected account is still healthy. Drift with no reading cannot.
    const unreadable = failureKind === 'account_drift' && !hasCachedWindows
    const forcedReason = loginDead
      ? 'signed-out'
      : blockingOfficial
        ? failureKind || 'official-error'
        : noQuota
          ? 'no-quota'
          : unreadable
            ? 'unreadable'
            : null
    const strategy = effectiveAutoSwitchStrategy()
    for (const [id, switchedAt] of recentAutoSwitchFromIds.entries()) {
      if (!Number.isFinite(switchedAt) || nowMs - switchedAt >= autoSwitchPingPongMs) {
        recentAutoSwitchFromIds.delete(id)
      }
    }

    const mode = effectiveAutoSwitchMode()
    const thresholds = effectiveSwitchThresholds()
    let triggerUsedPct = null
    let triggerBucket = strategy
    let triggerWindow = null
    let triggerThresholdPct = null
    let isProactive = false
    let proactiveLeadHours = null
    let best = null

    if (!forcedReason) {
      if (state.status !== 'ok' || !Array.isArray(state.windows) || state.windows.length === 0) {
        return null
      }
      const evaluation = evaluateWindowThresholds(state.windows, strategy, {
        fiveHourThresholdPct: thresholds.fiveHourPct,
        weeklyThresholdPct: thresholds.weeklyPct,
        nowMs,
        isCached: false
      })
      if (evaluation.triggered) {
        triggerUsedPct = evaluation.triggerUsedPct
        triggerBucket = evaluation.triggerBucket
        triggerWindow = evaluation.triggerWindow
        triggerThresholdPct = evaluation.triggerThresholdPct
      } else {
        // Active account is healthy: check EDF proactive preemption (strictly earlier deadline by >= 2h).
        // Skip proactive preemption while macOS Keychain is drifted/unstable (only keep passive rescue).
        const rosterDrifted = inspectRosterDrift(lastRoster).drifted === true
        if (!active || active.inSwitchPool === false || rosterDrifted) {
          return null
        }
        const activeHeadroom = strategySwitchHeadroom(state.windows, strategy, nowMs, nowMs, active)
        const holdState = computeManualHoldState(active, activeHeadroom, nowMs)
        if (!holdState.active && cache.manualSelectedAccountId) {
          clearManualHoldFields()
          await persistCache()
        } else if (holdState.active) {
          const baselineMs = cache.manualSelectedBaselineDueAt ? Date.parse(cache.manualSelectedBaselineDueAt) : Number.NaN
          if (
            activeHeadroom.known &&
            Number.isFinite(activeHeadroom.dueAtMs) &&
            (!Number.isFinite(baselineMs) || activeHeadroom.dueAtMs < baselineMs)
          ) {
            cache.manualSelectedBaselineDueAt = new Date(activeHeadroom.dueAtMs).toISOString()
            await persistCache()
          }
          return null
        }
        const proactive = evaluateProactiveSwitch({
          activeAccount: active,
          activeWindows: state.windows,
          activeUpdatedAt: nowMs,
          accounts,
          strategy,
          maxUsedPct: thresholds.maxUsedPct,
          fiveHourMaxUsedPct: thresholds.fiveHourPct,
          weeklyMaxUsedPct: thresholds.weeklyPct,
          nowMs,
          excludeAccountIds: [...recentAutoSwitchFromIds.keys()],
          manualLockActive: false
        })
        if (!proactive.shouldSwitch || !proactive.candidate) {
          return null
        }
        isProactive = true
        proactiveLeadHours = proactive.leadHours
        best = proactive.best
      }
    }

    if (!isProactive) {
      const refreshedBackups = await refreshStaleSavedBackups({
        maxCount: PRE_SWITCH_BACKUP_REFRESH_LIMIT,
        mode: 'pre-switch',
        maxAgeMs: SWITCH_READING_MAX_AGE_MS,
        retryCooldownMs: PRE_SWITCH_BACKUP_REFRESH_RETRY_COOLDOWN_MS
      }).catch(() => 0)
      const selectionAccounts = refreshedBackups > 0 ? rebuildAccounts() : accounts
      const selectionNowMs = refreshedBackups > 0 ? now() : nowMs
      best = selectBestSwitchCandidate(selectionAccounts, {
        nowMs: selectionNowMs,
        maxUsedPct: thresholds.maxUsedPct,
        fiveHourMaxUsedPct: thresholds.fiveHourPct,
        weeklyMaxUsedPct: thresholds.weeklyPct,
        strategy,
        excludeAccountIds: [...recentAutoSwitchFromIds.keys()],
        allowUnread: false,
        currentAccountId: active?.id ?? null
      })
      if (!best.candidate && recentAutoSwitchFromIds.size > 0) {
        recentAutoSwitchFromIds.clear()
        best = selectBestSwitchCandidate(selectionAccounts, {
          nowMs: selectionNowMs,
          maxUsedPct: thresholds.maxUsedPct,
          fiveHourMaxUsedPct: thresholds.fiveHourPct,
          weeklyMaxUsedPct: thresholds.weeklyPct,
          strategy,
          allowUnread: false,
          currentAccountId: active?.id ?? null
        })
      }
      if (!best.candidate) {
        return null
      }
    }

    lastAutoSwitchAtMs = nowMs
    // Only block the previous account from immediate re-selection on passive exhaustion/error switches.
    // On proactive EDF switches, the previous account is still healthy so it must stay available as fallback
    // if the candidate turns out exhausted or blocked on live verification.
    if (!isProactive && active?.id) {
      recentAutoSwitchFromIds.set(active.id, nowMs)
    }
    clearManualHoldFields()
    lastAutoSwitch = {
      at: new Date(nowMs).toISOString(),
      fromId: active?.id ?? null,
      toId: best.candidate.id,
      toLabel: best.candidate.label,
      mode,
      strategy,
      triggerUsedPct,
      triggerWindow,
      triggerThresholdPct,
      proactive: isProactive,
      leadHours: proactiveLeadHours,
      reason: forcedReason ?? (isProactive ? `proactive:${String(reason ?? 'poll')}` : String(reason ?? 'poll'))
    }
    const triggerLabel =
      forcedReason === 'signed-out'
        ? 'signed_out'
        : forcedReason === 'no-quota'
          ? 'no_quota'
          : forcedReason === 'unreadable'
            ? 'unreadable'
            : forcedReason
              ? forcedReason
              : isProactive
                ? `proactive_edf(-${proactiveLeadHours}h)`
                : `${triggerBucket}-${triggerWindow ?? 'max'}:${triggerUsedPct}%>=${triggerThresholdPct}%`
    orca.log(
      `[agy-usage-status] auto-switching account (${best.candidate.id.slice(0, 8)}, mode=${mode}, strategy=${strategy}, trigger=${triggerLabel})`
    )
    const initialGenericSignedOutIds =
      forcedReason === 'signed-out' && active?.id && !isExplicitTokenRevocation(triggerErrorMessage) ? [active.id] : []
    const result = await selectAccount(best.candidate.id, {
      reason: 'auto-switch',
      strategy,
      autoAdvance: true,
      maxUsedPct: thresholds.maxUsedPct,
      fiveHourMaxUsedPct: thresholds.fiveHourPct,
      weeklyMaxUsedPct: thresholds.weeklyPct,
      allowUnread: false,
      requireQuota: true,
      requireGeminiQuota: strategy === 'gemini',
      originAccountId: active?.id ?? null,
      consecutiveGenericSignedOutIds: initialGenericSignedOutIds,
      excludeAccountIds: [...recentAutoSwitchFromIds.keys()]
    })
    const landed = result.accounts?.find((account) => account.active) ?? null
    if (result.status === 'ok' && landed) {
      lastAutoSwitch.toId = landed.id
      lastAutoSwitch.toLabel = landed.label
      if (landed.id === best.candidate.id) {
        const bucketLabel = strategyBucketDisplayName(triggerBucket)
        const windowLabel = triggerWindow === '5h' ? '5 小时' : triggerWindow === 'weekly' ? '每周' : ''
        const thresholdNote =
          mode === 'burst' && triggerThresholdPct !== null
            ? `（并发阈值 ${triggerThresholdPct}%）`
            : ''
        const switchBody = loginDead
          ? `当前账号登录失效，已切换至 ${landed.label}（对新开 agy 会话生效）`
          : blockingOfficial
            ? `当前账号受限（${(triggerErrorMessage || forcedReason).slice(0, 120)}），已切换至 ${landed.label}（对新开 agy 会话生效）`
            : forcedReason
              ? `当前账号读不到额度，已切换至 ${landed.label}（对新开 agy 会话生效）`
              : isProactive
                ? reason === 'global-reset'
                  ? `全局重置后已切换至更早截止账号 ${landed.label}（早约 ${formatLeadHoursText(proactiveLeadHours)}，对新开 agy 会话生效）`
                  : `发现更早截止账号，已主动切换至 ${landed.label}（早约 ${formatLeadHoursText(proactiveLeadHours)}，对新开 agy 会话生效）`
                : `当前账号 ${bucketLabel} ${windowLabel}已用 ${triggerUsedPct}%${thresholdNote}，已切换至 ${landed.label}（对新开 agy 会话生效）`
        await notifyAccountSwitch('Antigravity 已自动切号', switchBody)
      }
    }
    return lastAutoSwitch
  }

  async function setAccountMeta({ accountId, plan, expiresAt, expiryNote, autoRenew, clear = false } = {}) {
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('account.setMeta', {
        meta: { accountId, plan, expiresAt, expiryNote, autoRenew, clear }
      })
    }
    if (!accountId || typeof accountId !== 'string') {
      throw makeSafeError('invalid_account', '缺少账号 ID')
    }
    if (clear) {
      delete cache.accountMeta[accountId]
    } else {
      if (isAmbiguousUltraPlan(plan)) {
        throw makeSafeError('invalid_plan', 'Ultra 套餐必须标明档位：请填写 Ultra 20x 或 Ultra 5x')
      }
      const existingManual = cache.accountMeta[accountId] ?? null
      const existingRow = rebuildAccounts().find((account) => account.id === accountId) ?? null
      const resolvedAutoRenew =
        typeof autoRenew === 'boolean'
          ? autoRenew
          : existingManual
            ? existingManual.autoRenew === true
            : existingRow?.autoRenew === true
      const resolvedExpiryNote =
        expiryNote !== undefined
          ? expiryNote
          : existingManual?.expiryNote ?? (resolvedAutoRenew ? '自动续订' : existingRow?.expiryNote ?? null)
      const clean = sanitizeAccountMeta({
        plan,
        expiresAt,
        expiryNote: resolvedExpiryNote,
        autoRenew: resolvedAutoRenew
      })
      if (clean) {
        cache.accountMeta[accountId] = clean
      } else {
        delete cache.accountMeta[accountId]
      }
    }
    await persistCache()
    rebuildAccounts()
    postStateToPanels()
    orca.log(`[agy-usage-status] updated account meta (${accountId.slice(0, 8)})`)
    if (!disposed && effectiveAutoSwitchEnabled()) {
      await maybeAutoSwitch('meta-update').catch(() => {})
    }
    return getPublicState()
  }

  async function removeAccountCredential({ accountId, removeAccount = false } = {}) {
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      return proxyRemoteAction('account.removeCredential', { accountId, removeAccount })
    }
    if (!accountId || typeof accountId !== 'string') {
      throw makeSafeError('invalid_account', '缺少账号 ID')
    }
    await deleteCredential(accountId)
    if (removeAccount) {
      cache.extraAccounts = cache.extraAccounts.filter((item) => item.id !== accountId)
      delete cache.accounts[accountId]
      await persistCache()
    }
    rebuildAccounts()
    await syncStatusBar()
    postStateToPanels()
    orca.log(`[agy-usage-status] removed stored credential (${accountId.slice(0, 8)})`)
    return getPublicState()
  }

  async function setRemoteSourcePreference(target) {
    const normalized = typeof target === 'string' ? target.trim() : ''
    remotePrefLoaded = true
    remoteSourcePref = !normalized || normalized === 'auto' ? null : normalized
    await hostCallSafe('storage.set', { key: STORAGE_REMOTE_PREF_KEY, value: remoteSourcePref ?? '' })
    state = { status: 'idle', windows: null, accounts: null, accountCount: 0, cachedCount: 0, updatedAt: null, lastError: null }
    syncing = { running: false, kind: null, done: 0, total: 0, message: null, error: null }
    switchingAccountId = null
    remoteAuthorizedCount = 0
    await resolveDataSource()
    if (remoteModeState.mode === 'local') {
      await hydrateFromCache()
    }
    return refresh({ reason: 'source-switch' })
  }

  async function handleRemoteRpc(args = {}) {
    await loadConfig()
    await loadCache()
    const source = await resolveDataSource()
    if (source.mode === 'remote') {
      throw makeSafeError('remote_loop_blocked', 'Target Orca host is itself in remote-mirror mode.')
    }
    const op = typeof args?.op === 'string' ? args.op : 'quota.get'
    if (op === 'quota.get') {
      const current = getPublicState()
      if (current.status === 'idle') {
        return refresh({ reason: 'remote-get' })
      }
      return current
    }
    if (op === 'quota.refresh') {
      return refresh({ reason: 'remote-refresh' })
    }
    if (op === 'quota.refreshAccount') {
      return refreshAccount(args.accountId)
    }
    if (op === 'quota.refreshAll') {
      return refreshAllAuthorized()
    }
    if (op === 'account.captureCurrent') {
      return captureCurrentAccount()
    }
    if (op === 'account.select') {
      return selectAccount(args.accountId)
    }
    if (op === 'account.switchNext') {
      return switchToNextAccount({ allowUnread: args.allowUnread !== false })
    }
    if (op === 'account.setSwitchPool') {
      return setAccountSwitchPool({ accountId: args.accountId, enabled: args.enabled !== false })
    }
    if (op === 'autoSwitch.setEnabled') {
      return setAutoSwitchEnabled({ enabled: args.enabled === true })
    }
    if (op === 'autoSwitch.setMode') {
      return setAutoSwitchMode({ mode: args.mode })
    }
    if (op === 'autoSwitch.setStrategy') {
      return setAutoSwitchStrategy({ strategy: args.strategy })
    }
    if (op === 'autoSwitch.setManualHold') {
      return setAutoSwitchManualHold({ minutes: args.minutes })
    }
    if (op === 'autoSwitch.clearManualHold') {
      return clearManualSwitchHold()
    }
    if (op === 'autoWakeup.setEnabled') {
      return setAutoWakeupEnabled({ enabled: args.enabled === true })
    }
    if (op === 'autoWakeup.setScope') {
      return setAutoWakeupScope({ scope: args.scope })
    }
    if (op === 'reset.check') {
      return checkGlobalReset({ force: args.force === true })
    }
    if (op === 'account.setMeta') {
      return setAccountMeta(args.meta ?? {})
    }
    if (op === 'accounts.syncAllFromOrca') {
      return syncAllFromOrca({ forceRecapture: args.forceRecapture === true })
    }
    if (op === 'account.removeCredential') {
      return removeAccountCredential({
        accountId: args.accountId,
        removeAccount: args.removeAccount === true
      })
    }
    throw makeSafeError('unknown_remote_op', `Unsupported remote op: ${op}`)
  }

  async function runRefreshOmp(reason) {
    await loadCache()
    if (disposed) {
      return getPublicState()
    }
    ompState.refreshing = true
    postStateToPanels()
    const attemptIso = new Date(now()).toISOString()
    try {
      const raw = await fetchOmpStatus()
      if (disposed) {
        return getPublicState()
      }
      let ledger = null
      try {
        ledger = loadLedger(config.subscriptionCsvPath)
      } catch {
        ledger = null
      }
      const snapshot = buildOmpSnapshot({
        listed: raw?.listed ?? [],
        usage: raw?.usage ?? null,
        policies: raw?.policies ?? [],
        ledger,
        cooldowns: raw?.cooldowns ?? null,
        updatedAt: attemptIso
      })
      ompState = {
        status: 'ok',
        provider: snapshot.provider,
        policyMode: snapshot.policyMode,
        accounts: snapshot.accounts,
        accountCount: snapshot.accountCount,
        pinnedEmail: snapshot.pinnedEmail,
        pinnedCount: snapshot.pinnedCount,
        policyCount: snapshot.policyCount,
        updatedAt: snapshot.updatedAt,
        lastError: null,
        refreshing: false,
        pinningEmail: ompState.pinningEmail
      }
      cache.ompCache = {
        provider: snapshot.provider,
        policyMode: snapshot.policyMode,
        accounts: snapshot.accounts.map(({ plan, expiresAt, expiryNote, autoRenew, ...rest }) => rest),
        accountCount: snapshot.accountCount,
        pinnedEmail: snapshot.pinnedEmail,
        pinnedCount: snapshot.pinnedCount,
        policyCount: snapshot.policyCount,
        updatedAt: snapshot.updatedAt
      }
      syncStateOmpSummary()
      await persistCache()
      await syncStatusBar({ onlyIfChanged: true })
      postStateToPanels()
      orca.log(
        `[agy-usage-status] omp refreshed (${reason}): accounts=${snapshot.accountCount} mode=${snapshot.policyMode} pinned=${snapshot.pinnedCount} policies=${snapshot.policyCount}`
      )
    } catch (error) {
      if (disposed) {
        return getPublicState()
      }
      const kind = typeof error === 'object' && error !== null && typeof error.kind === 'string' ? error.kind : 'fetch_error'
      const message = error instanceof Error ? error.message : 'omp 额度读取失败'
      ompState.refreshing = false
      ompState.status = kind === 'no_binary' ? 'no_binary' : ompState.accounts.length > 0 ? 'stale' : 'error'
      ompState.lastError = { kind, message: message.slice(0, 240) }
      syncStateOmpSummary()
      await syncStatusBar({ onlyIfChanged: true })
      postStateToPanels()
      orca.log(`[agy-usage-status] omp refresh failed (${reason}, ${kind})`)
    }
    return getPublicState()
  }

  function refreshOmp({ reason = 'manual' } = {}) {
    if (inFlightOmpRefresh) {
      return inFlightOmpRefresh
    }
    inFlightOmpRefresh = runRefreshOmp(reason).finally(() => {
      inFlightOmpRefresh = null
    })
    return inFlightOmpRefresh
  }

  async function pinOmpAccount({ email, priority } = {}) {
    await loadCache()
    const cleanEmail = normalizeEmail(email)
    if (!cleanEmail) {
      throw makeSafeError('invalid_account', '缺少有效的 OMP 账号邮箱')
    }
    if (ompState.pinningEmail) {
      throw makeSafeError('busy', '正在更新 OMP 钉号策略，请稍候')
    }
    ompState.pinningEmail = cleanEmail
    postStateToPanels()
    try {
      await writeOmpPin(cleanEmail, { priority })
      orca.log('[agy-usage-status] omp account pinned')
    } finally {
      ompState.pinningEmail = null
      postStateToPanels()
    }
    return refreshOmp({ reason: 'omp-pin' })
  }

  async function clearOmpPin() {
    await loadCache()
    if (ompState.pinningEmail) {
      throw makeSafeError('busy', '正在更新 OMP 钉号策略，请稍候')
    }
    ompState.pinningEmail = '__clear__'
    postStateToPanels()
    try {
      await writeOmpPin(null)
      orca.log('[agy-usage-status] omp pin cleared')
    } finally {
      ompState.pinningEmail = null
      postStateToPanels()
    }
    return refreshOmp({ reason: 'omp-clear-pin' })
  }

  async function executeWeeklyWakeupTick() {
    await loadCache()
    if (disposed || promptLatched || remoteModeState.mode !== 'local' || effectiveAutoWakeupEnabled() !== true) {
      return { executed: 0, scheduled: 0 }
    }
    const scope = effectiveAutoWakeupScope()
    const accounts = rebuildAccounts()
    const currentNowMs = now()
    const reconciled = reconcileWeeklyWakeups({
      accounts,
      wakeupState: cache.weeklyWakeupState,
      scope,
      nowMs: currentNowMs,
      randomFn: weeklyWakeupRandom,
      cooldownMs: weeklyWakeupCooldownMs,
      minDelayMinutes: DEFAULT_WEEKLY_WAKEUP_DELAY_MIN_MINUTES,
      maxDelayMinutes: DEFAULT_WEEKLY_WAKEUP_DELAY_MAX_MINUTES
    })
    cache.weeklyWakeupState = reconciled.state
    let dirty = reconciled.changed
    let executed = 0

    for (const task of reconciled.due) {
      if (disposed || effectiveAutoWakeupEnabled() !== true || promptLatched) {
        break
      }
      const key = weeklyWakeupKey(task.accountId, task.bucket)
      const latestAccounts = rebuildAccounts()
      const target = latestAccounts.find((account) => account.id === task.accountId)
      if (!isAccountEligibleForWakeup(target)) {
        delete cache.weeklyWakeupState.pendingByKey[key]
        dirty = true
        continue
      }
      const credential = await loadCredential(task.accountId)
      if (!credential) {
        cache.weeklyWakeupState.historyByKey[key] = {
          cycleKey: task.cycleKey,
          lastTriggeredAt: new Date(now()).toISOString(),
          lastStatus: 'skipped_no_credential',
          lastModel: weeklyWakeupModelForBucket(task.bucket),
          lastError: '未保存令牌'
        }
        delete cache.weeklyWakeupState.pendingByKey[key]
        dirty = true
        continue
      }

      // Always verify live quota in sandbox before sending a ping so we never fire on exhausted or already-ticking windows.
      let verifiedOk = false
      let skipStatus = null
      let skipError = null
      let currentCredential = credential
      try {
        const fresh = await fetchQuotaWithCredential(currentCredential)
        if (fresh?.refreshedCredential) {
          currentCredential = fresh.refreshedCredential
          await saveCredential(task.accountId, currentCredential).catch(() => {})
        }
        const freshWindows = Array.isArray(fresh?.windows) ? fresh.windows : []
        if (freshWindows.length > 0) {
          const sticky = storedPersistentBlockError(cache.accounts[target.id]?.lastError)
          updateCachedAccountQuota(target, freshWindows, new Date(now()).toISOString(), sticky)
          if (target.active) {
            state.status = 'ok'
            state.windows = freshWindows.map((w) => ({ ...w }))
            state.updatedAt = new Date(now()).toISOString()
            state.lastError = sticky
          }
          dirty = true
        }
        const match = findWeeklyWakeupWindows(freshWindows, scope).find((item) => item.bucket === task.bucket)
        if (!match) {
          skipStatus = 'skipped_no_bucket'
        } else {
          const check = evaluateWeeklyWindowForWakeup(match.window, now())
          if (!check.eligible) {
            skipStatus = check.reason === 'active_countdown' ? 'skipped_active' : 'skipped_not_reset'
          } else if (match.window.usedPct !== 0) {
            skipStatus = 'skipped_not_reset'
          } else {
            verifiedOk = true
          }
        }
      } catch (error) {
        const kind = typeof error?.kind === 'string' ? error.kind : 'fetch_error'
        skipStatus = 'skipped_verify_failed'
        skipError = error instanceof Error ? error.message.slice(0, 180) : kind
        if (isAccountBlockingError({ kind, message: skipError })) {
          updateCachedAccountError(target, kind, skipError, new Date(now()).toISOString())
        }
      }

      if (!verifiedOk) {
        cache.weeklyWakeupState.historyByKey[key] = {
          cycleKey: task.cycleKey,
          lastTriggeredAt: new Date(now()).toISOString(),
          lastStatus: skipStatus ?? 'skipped_not_reset',
          lastModel: weeklyWakeupModelForBucket(task.bucket),
          lastError: skipError
        }
        delete cache.weeklyWakeupState.pendingByKey[key]
        dirty = true
        continue
      }

      const model = weeklyWakeupModelForBucket(task.bucket)
      const pingResult = await runWeeklyWakeupPing({
        accountId: task.accountId,
        bucket: task.bucket,
        model,
        credentialContents: currentCredential
      })
      if (pingResult?.refreshedCredential) {
        currentCredential = pingResult.refreshedCredential
        await saveCredential(task.accountId, currentCredential).catch(() => {})
      }
      const triggeredAtIso = new Date(now()).toISOString()
      delete cache.weeklyWakeupState.pendingByKey[key]
      if (pingResult?.ok === true) {
        executed += 1
        cache.weeklyWakeupState.historyByKey[key] = {
          cycleKey: task.cycleKey,
          lastTriggeredAt: triggeredAtIso,
          lastStatus: 'ok',
          lastModel: model,
          lastError: null
        }
        orca.log(`[agy-usage-status] weekly wakeup ping ok (${task.accountId.slice(0, 8)}, ${task.bucket}, ${model})`)
        try {
          const after = await fetchQuotaWithCredential(currentCredential)
          if (after?.refreshedCredential) {
            await saveCredential(task.accountId, after.refreshedCredential).catch(() => {})
          }
          const afterWindows = Array.isArray(after?.windows) ? after.windows : []
          if (afterWindows.length > 0) {
            const sticky = storedPersistentBlockError(cache.accounts[target.id]?.lastError)
            const afterIso = new Date(now()).toISOString()
            updateCachedAccountQuota(target, afterWindows, afterIso, sticky)
            if (target.active) {
              state.status = 'ok'
              state.windows = afterWindows.map((w) => ({ ...w }))
              state.updatedAt = afterIso
              state.lastError = sticky
            }
          }
        } catch {
          // Non-fatal: the next poll or refresh will pick up the updated reset timer.
        }
      } else {
        const errKind = typeof pingResult?.kind === 'string' ? pingResult.kind : 'wakeup_error'
        const errMsg = typeof pingResult?.message === 'string' ? pingResult.message.slice(0, 180) : 'agy ping 失败'
        cache.weeklyWakeupState.historyByKey[key] = {
          cycleKey: task.cycleKey,
          lastTriggeredAt: triggeredAtIso,
          lastStatus: 'error',
          lastModel: model,
          lastError: errMsg
        }
        if (isAccountBlockingError({ kind: errKind, message: errMsg })) {
          updateCachedAccountError(target, errKind, errMsg, triggeredAtIso)
        }
        orca.log(`[agy-usage-status] weekly wakeup ping failed (${task.accountId.slice(0, 8)}, ${task.bucket}, ${errKind})`)
      }
      dirty = true
    }

    if (dirty) {
      await persistCache()
      rebuildAccounts()
      postStateToPanels()
    }
    return {
      executed,
      scheduled: Object.keys(cache.weeklyWakeupState.pendingByKey).length
    }
  }

  function runWeeklyWakeupTick() {
    if (inFlightWakeupTick) {
      return inFlightWakeupTick
    }
    inFlightWakeupTick = executeWeeklyWakeupTick().finally(() => {
      inFlightWakeupTick = null
    })
    return inFlightWakeupTick
  }

  async function handleSettingsChanged() {
    if (disposed) {
      return
    }
    const prevMode = remoteModeState.mode
    const prevServerId = remoteModeState.activeServer?.id ?? null
    await loadConfig()
    cache.autoSwitchOverride = null
    cache.autoSwitchPanelOverride = null
    cache.preBurstAutoSwitchPanelOverride = null
    cache.autoSwitchModeOverride = null
    cache.autoSwitchStrategyOverride = null
    cache.autoSwitchManualHoldMinutesOverride = null
    cache.autoWakeupPanelOverride = null
    cache.autoWakeupScopeOverride = null
    await persistCache()
    await resolveDataSource()
    if (remoteModeState.mode !== prevMode || (remoteModeState.activeServer?.id ?? null) !== prevServerId) {
      await refresh({ reason: 'source-switch' })
      return
    }
    if (remoteModeState.mode === 'local') {
      rebuildAccounts()
      startPolling()
      if (effectiveAutoWakeupEnabled()) {
        void runWeeklyWakeupTick().catch(() => {})
      } else {
        stopWeeklyWakeupWatch()
      }
    } else {
      stopWeeklyWakeupWatch()
    }
    await syncStatusBar()
    postStateToPanels()
  }

  function dispose() {
    disposed = true
    stopPolling()
    stopRemoteTimers()
    stopRosterWatch()
    stopWeeklyWakeupWatch()
    stopClock()
    authManager.dispose()
  }

  return {
    loadConfig,
    hydrateFromCache,
    syncRosterOnly,
    refresh,
    refreshOmp,
    pinOmpAccount,
    clearOmpPin,
    refreshAccount,
    refreshAllAuthorized,
    captureCurrentAccount,
    selectAccount,
    switchToNextAccount,
    setAccountSwitchPool,
    setAutoSwitchEnabled,
    setAutoSwitchMode,
    setAutoSwitchStrategy,
    setAutoSwitchManualHold,
    clearManualSwitchHold,
    setAutoWakeupEnabled,
    setAutoWakeupScope,
    checkGlobalReset,
    runWeeklyWakeupTick,
    syncAllFromOrca,
    startAuth,
    openAuthUrl,
    submitAuth,
    cancelAuth,
    setAccountMeta,
    removeAccountCredential,
    setRemoteSourcePreference,
    handleRemoteRpc,
    syncStatusBar,
    tickStatusBar,
    startPolling,
    handleSettingsChanged,
    getPublicState,
    dispose
  }
}

let activeController = null
let activeDisposables = []

export default async function activate(orca, options = {}) {
  activeController = createAgyQuotaController(orca, {
    fetchRoster: () => listAntigravityAccounts(),
    fetchPausedAccountIds: readOrcaPausedAntigravityIds,
    ...options
  })
  activeDisposables = [
    orca.commands.register('refresh', (args) => {
      if (args && typeof args === 'object' && args.remoteRpc === true) {
        return activeController.handleRemoteRpc(args)
      }
      void activeController.refreshOmp({ reason: 'command' })
      return activeController.refresh({ reason: 'command' })
    }),
    orca.commands.register('switchNext', () => activeController.switchToNextAccount({ allowUnread: true })),
    orca.panels.handle('quota.get', async () => {
      const current = activeController.getPublicState()
      if (current.omp?.status === 'idle') {
        void activeController.refreshOmp({ reason: 'panel' })
      }
      if (current.status === 'idle') {
        return activeController.refresh({ reason: 'panel' })
      }
      return activeController.syncRosterOnly()
    }),
    orca.panels.handle('source.select', (input) => activeController.setRemoteSourcePreference(input?.target)),
    orca.panels.handle('quota.refresh', () => {
      void activeController.refreshOmp({ reason: 'panel-refresh' })
      return activeController.refresh({ reason: 'panel-refresh' })
    }),
    orca.panels.handle('omp.refresh', () => activeController.refreshOmp({ reason: 'panel-omp-refresh' })),
    orca.panels.handle('omp.pin', (input) => activeController.pinOmpAccount(input ?? {})),
    orca.panels.handle('omp.clearPin', () => activeController.clearOmpPin()),
    orca.panels.handle('quota.refreshAccount', (input) => activeController.refreshAccount(input?.accountId)),
    orca.panels.handle('quota.refreshAll', () => activeController.refreshAllAuthorized()),
    orca.panels.handle('account.captureCurrent', () => activeController.captureCurrentAccount()),
    orca.panels.handle('account.select', (input) => activeController.selectAccount(input?.accountId, { manual: true })),
    orca.panels.handle('account.switchNext', (input) => activeController.switchToNextAccount(input ?? {})),
    orca.panels.handle('account.setSwitchPool', (input) => activeController.setAccountSwitchPool(input ?? {})),
    orca.panels.handle('autoSwitch.setEnabled', (input) => activeController.setAutoSwitchEnabled(input ?? {})),
    orca.panels.handle('autoSwitch.setMode', (input) => activeController.setAutoSwitchMode(input ?? {})),
    orca.panels.handle('autoSwitch.setStrategy', (input) => activeController.setAutoSwitchStrategy(input ?? {})),
    orca.panels.handle('autoSwitch.setManualHold', (input) => activeController.setAutoSwitchManualHold(input ?? {})),
    orca.panels.handle('autoSwitch.clearManualHold', () => activeController.clearManualSwitchHold()),
    orca.panels.handle('autoWakeup.setEnabled', (input) => activeController.setAutoWakeupEnabled(input ?? {})),
    orca.panels.handle('autoWakeup.setScope', (input) => activeController.setAutoWakeupScope(input ?? {})),
    orca.panels.handle('reset.check', (input) => activeController.checkGlobalReset({ force: input?.force !== false })),
    orca.panels.handle('account.setMeta', (input) => activeController.setAccountMeta(input ?? {})),
    orca.panels.handle('accounts.syncAllFromOrca', (input) =>
      activeController.syncAllFromOrca({ forceRecapture: input?.forceRecapture === true })
    ),
    orca.panels.handle('account.removeCredential', (input) => activeController.removeAccountCredential(input ?? {})),
    orca.panels.handle('auth.start', (input) => activeController.startAuth(input ?? {})),
    orca.panels.handle('auth.openUrl', () => activeController.openAuthUrl()),
    orca.panels.handle('auth.submit', (input) => activeController.submitAuth(input ?? {})),
    orca.panels.handle('auth.cancel', (input) => activeController.cancelAuth(input ?? {}))
  ]
  if (typeof orca.settings?.onDidChange === 'function') {
    activeDisposables.push(
      orca.settings.onDidChange(() => {
        void activeController?.handleSettingsChanged()
      })
    )
  }
  await activeController.loadConfig()
  await activeController.hydrateFromCache()
  activeController.startPolling()
  void activeController.refresh({ reason: 'startup' })
  void activeController.refreshOmp({ reason: 'startup' })
  orca.log('[agy-usage-status] ready')
}

export function deactivate() {
  for (const disposable of activeDisposables) {
    try {
      disposable?.dispose?.()
    } catch {
      // Ignore cleanup errors during shutdown.
    }
  }
  activeDisposables = []
  activeController?.dispose()
  activeController = null
}
