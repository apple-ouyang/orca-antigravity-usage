#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { selectOrcaAntigravityAccount } from './credentials.mjs'
import {
  DEFAULT_AUTO_SWITCH_MODE,
  DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT,
  DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT,
  DEFAULT_BURST_POLL_INTERVAL_MINUTES,
  DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT,
  DEFAULT_GLOBAL_RESET_FEED_URL,
  accountExpiryBounds,
  applyGlobalGeminiResetToCache,
  computeGeminiUsageSummary,
  computeStrategyUsageSummary,
  createGlobalResetEpoch,
  evaluateWindowThresholds,
  fetchResetFeedText,
  isExternalResetEventTooOld,
  isSafeResetFeedUrl,
  latestResetEventFromRss,
  matchExternalResetToEpoch,
  normalizeAutoSwitchMode,
  normalizeAutoSwitchStrategy,
  selectBestSwitchCandidate
} from './global-reset.mjs'
import {
  STORAGE_CACHE_KEY,
  findAgyBinary,
  inspectRosterDrift,
  quotaReadingMatchesAccount,
  listAntigravityAccounts,
  loadProxyAssignments,
  mergeAccountsWithCache,
  isAuthUnusable,
  readAgyQuota,
  resolveAccountMetaFields,
  sanitizeStoredCache
} from './index.mjs'
import { readOrcaPausedAntigravityIds } from './orca-host-state.mjs'
import { DEFAULT_PLUGIN_KEY, resolveDefaultPluginDataDir, withStorageLock, writeJsonAtomic } from './storage-lock.mjs'
import { loadSubscriptionLedger } from './subscriptions.mjs'
import { isAccountBlockingError, isTosDisabled, requiresProbeToClearBlock } from './tos-disabled.mjs'

export const PLUGIN_KEY = DEFAULT_PLUGIN_KEY

export function resolvePluginDataDir(options = {}) {
  return resolveDefaultPluginDataDir({ ...options, pluginKey: PLUGIN_KEY })
}

async function readJsonFile(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.name === 'SyntaxError')) {
      return null
    }
    throw error
  }
}

/**
 * Re-read the latest storage.json inside a cross-process cooperative lock before writing
 * so concurrent worker/CLI writes (mode changes, resetCoordinator, weeklyWakeupState,
 * other accounts, or unrelated top-level keys) are serialized and never clobber each other.
 */
async function patchStorageCacheAtomic(bundle, mutateFn) {
  return await withStorageLock(bundle.storagePath, async () => {
    const latestRawStorage = (await readJsonFile(bundle.storagePath)) ?? {}
    const baseStorage =
      latestRawStorage && typeof latestRawStorage === 'object' && !Array.isArray(latestRawStorage)
        ? { ...latestRawStorage }
        : {}
    const latestCache = sanitizeStoredCache(baseStorage[STORAGE_CACHE_KEY])
    const outcome = await mutateFn(latestCache)
    if (outcome === false) {
      bundle.rawStorage = baseStorage
      bundle.cache = latestCache
      return { wrote: false, cache: latestCache }
    }
    const nextStorage = { ...baseStorage, [STORAGE_CACHE_KEY]: latestCache }
    await writeJsonAtomic(bundle.storagePath, nextStorage)
    bundle.rawStorage = nextStorage
    bundle.cache = latestCache
    return { wrote: true, cache: latestCache }
  })
}

function sanitizeAccountForOutput(account, nowMs) {
  if (!account) return null
  const summary = computeGeminiUsageSummary(account.windows, nowMs, true)
  return {
    id: account.id,
    email: account.email ?? null,
    label: account.label ?? account.email ?? account.id,
    origin: account.origin ?? 'orca',
    placeholder: account.placeholder === true || account.id === 'current',
    active: account.active === true,
    status: account.status ?? 'unread',
    paused: account.paused === true,
    inSwitchPool: account.inSwitchPool !== false && account.paused !== true,
    recommendedSwitch: account.recommendedSwitch === true,
    hasCredential: account.hasCredential === true,
    plan: account.plan ?? null,
    expiresAt: account.expiresAt ?? null,
    updatedAt: account.updatedAt ?? null,
    lastError: account.lastError ?? null,
    gemini: {
      hasWindow: summary.hasGemini,
      maxUsedPct: summary.maxUsedPct,
      fiveHourUsedPct: summary.fiveHourUsedPct,
      weeklyUsedPct: summary.weeklyUsedPct
    },
    thirdPartyMaxUsedPct: summary.thirdPartyMaxUsedPct,
    windows: Array.isArray(account.windows) ? account.windows.map((w) => ({ ...w })) : null
  }
}

function resolveModeState(rawSettings, cache) {
  const normalPollMinutes =
    typeof rawSettings.pollIntervalMinutes === 'number' && Number.isFinite(rawSettings.pollIntervalMinutes)
      ? Math.min(120, Math.max(5, Math.round(rawSettings.pollIntervalMinutes)))
      : 15
  const burstPollMinutes =
    typeof rawSettings.burstPollIntervalMinutes === 'number' && Number.isFinite(rawSettings.burstPollIntervalMinutes)
      ? Math.min(15, Math.max(1, Math.round(rawSettings.burstPollIntervalMinutes)))
      : DEFAULT_BURST_POLL_INTERVAL_MINUTES
  const normalThresholdPct =
    typeof rawSettings.autoSwitchThresholdPercent === 'number' &&
    Number.isFinite(rawSettings.autoSwitchThresholdPercent)
      ? Math.min(100, Math.max(80, Math.round(rawSettings.autoSwitchThresholdPercent)))
      : DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const burstFiveHourPct =
    typeof rawSettings.burstFiveHourThresholdPercent === 'number' &&
    Number.isFinite(rawSettings.burstFiveHourThresholdPercent)
      ? Math.min(100, Math.max(50, Math.round(rawSettings.burstFiveHourThresholdPercent)))
      : DEFAULT_BURST_FIVE_HOUR_THRESHOLD_PERCENT
  const burstWeeklyPct =
    typeof rawSettings.burstWeeklyThresholdPercent === 'number' &&
    Number.isFinite(rawSettings.burstWeeklyThresholdPercent)
      ? Math.min(100, Math.max(50, Math.round(rawSettings.burstWeeklyThresholdPercent)))
      : DEFAULT_BURST_WEEKLY_THRESHOLD_PERCENT
  const mode = normalizeAutoSwitchMode(cache.autoSwitchModeOverride ?? rawSettings.autoSwitchMode ?? DEFAULT_AUTO_SWITCH_MODE)
  const autoSwitchEnabled =
    typeof cache.autoSwitchPanelOverride === 'boolean'
      ? cache.autoSwitchPanelOverride
      : mode === 'burst'
        ? true
        : rawSettings.autoSwitchEnabled === true
  const pollIntervalMinutes = mode === 'burst' ? burstPollMinutes : normalPollMinutes
  const fiveHourPct = mode === 'burst' ? burstFiveHourPct : normalThresholdPct
  const weeklyPct = mode === 'burst' ? burstWeeklyPct : normalThresholdPct
  const maxUsedPct = mode === 'burst' ? Math.max(burstFiveHourPct, burstWeeklyPct) : normalThresholdPct
  return {
    mode,
    autoSwitchEnabled,
    pollIntervalMinutes,
    normalPollMinutes,
    burstPollMinutes,
    normalThresholdPct,
    burstFiveHourPct,
    burstWeeklyPct,
    thresholds: {
      fiveHourPct,
      weeklyPct,
      maxUsedPct,
      normalThresholdPct
    }
  }
}

async function loadStateBundle(deps = {}, options = {}) {
  const dataDir = resolvePluginDataDir(deps)
  const settingsPath = join(dataDir, 'settings.json')
  const storagePath = join(dataDir, 'storage.json')
  const rawSettings = (await readJsonFile(settingsPath)) ?? {}
  const rawStorage = (await readJsonFile(storagePath)) ?? {}
  const cache = sanitizeStoredCache(rawStorage?.[STORAGE_CACHE_KEY])
  const roster = options.skipRoster === true
    ? { accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null, rosterLoaded: true, rosterError: null }
    : deps.listRoster
      ? await deps.listRoster()
      : await listAntigravityAccounts({ runOrca: deps.runOrca })

  const csvPath =
    typeof rawSettings.subscriptionCsvPath === 'string' && rawSettings.subscriptionCsvPath.trim()
      ? rawSettings.subscriptionCsvPath.trim()
      : deps.env?.AGY_SUBSCRIPTION_CSV ?? process.env.AGY_SUBSCRIPTION_CSV ?? ''
  let ledger = null
  if (csvPath) {
    try {
      ledger = deps.loadLedger ? await deps.loadLedger(csvPath) : loadSubscriptionLedger({ csvPath })
    } catch {
      ledger = null
    }
  }
  const modeState = resolveModeState(rawSettings, cache)
  const thresholdPct = modeState.thresholds.maxUsedPct
  const strategy = normalizeAutoSwitchStrategy(cache.autoSwitchStrategyOverride ?? rawSettings.autoSwitchStrategy)
  const feedUrl =
    typeof rawSettings.globalResetFeedUrl === 'string' && isSafeResetFeedUrl(rawSettings.globalResetFeedUrl)
      ? rawSettings.globalResetFeedUrl.trim()
      : DEFAULT_GLOBAL_RESET_FEED_URL
  let pausedAccountIds = []
  try {
    const ids = deps.fetchPausedAccountIds
      ? await deps.fetchPausedAccountIds()
      : readOrcaPausedAntigravityIds()
    if (Array.isArray(ids)) {
      pausedAccountIds = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))]
    }
  } catch {
    pausedAccountIds = []
  }

  return {
    dataDir,
    settingsPath,
    storagePath,
    rawSettings,
    rawStorage,
    cache,
    roster,
    ledger,
    thresholdPct,
    modeState,
    strategy,
    feedUrl,
    pausedAccountIds
  }
}

function buildAccountsView(bundle, activeWindows, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  const activeId = bundle.roster.activeAccountId ?? null
  const cachedActive = activeId ? bundle.cache.accounts[activeId] : null
  const windows = activeWindows ?? cachedActive?.windows ?? null
  const activeUpdatedAt = options.activeUpdatedAt ?? (activeWindows ? new Date(nowMs).toISOString() : cachedActive?.updatedAt ?? null)
  const explicitMaxUsed = typeof options.maxUsedPct === 'number' && Number.isFinite(options.maxUsedPct)
  const thresholdPct = explicitMaxUsed ? options.maxUsedPct : bundle.thresholdPct
  const fiveHourMaxUsedPct = explicitMaxUsed ? options.maxUsedPct : bundle.modeState?.thresholds?.fiveHourPct ?? thresholdPct
  const weeklyMaxUsedPct = explicitMaxUsed ? options.maxUsedPct : bundle.modeState?.thresholds?.weeklyPct ?? thresholdPct
  const strategy = normalizeAutoSwitchStrategy(options.strategy ?? bundle.strategy)
  const rows = mergeAccountsWithCache(bundle.roster, windows, {
    cache: bundle.cache,
    ledger: bundle.ledger,
    pausedAccountIds: options.pausedAccountIds ?? bundle.pausedAccountIds,
    activeUpdatedAt,
    activeStatus: windows ? 'ok' : cachedActive ? 'cached' : 'idle',
    activeError: options.activeError ?? cachedActive?.lastError ?? null,
    maxUsedPct: thresholdPct,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    strategy,
    nowMs
  })
  const activeRow = rows.find((r) => r.active) ?? null
  const activeSummary = activeRow ? computeGeminiUsageSummary(activeRow.windows, nowMs, true) : null
  const best = selectBestSwitchCandidate(rows, {
    nowMs,
    maxUsedPct: thresholdPct,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    strategy,
    allowUnread: options.allowUnread === true,
    currentAccountId: activeRow?.id ?? null
  })
  return {
    rows,
    activeRow,
    activeSummary,
    best,
    thresholdPct,
    fiveHourMaxUsedPct,
    weeklyMaxUsedPct,
    strategy
  }
}

async function fetchLiveActiveQuota(deps = {}, roster = null) {
  const hasSavedAccounts = Boolean(roster && Array.isArray(roster.accounts) && roster.accounts.length > 0)
  const driftInitial = roster ? inspectRosterDrift(roster) : null
  const missingActiveBefore =
    hasSavedAccounts &&
    roster.rosterLoaded !== false &&
    (!roster.activeAccountId || (roster.hasNativeActiveField === true && !driftInitial?.nativeActiveAccountId))
  if ((roster && driftInitial?.drifted) || missingActiveBefore) {
    const err = new Error(
      'Native agy Keychain account drifted or has no confirmed active account in Orca; skipped live read to avoid cross-account quota mismatch.'
    )
    err.code = 'account_drift'
    throw err
  }
  const readQuota = deps.readQuota ?? readAgyQuota
  const proxyEnv = deps.proxyEnv ?? loadProxyAssignments({ home: deps.home, env: deps.env })
  const agyPath = deps.agyPath ?? (await findAgyBinary({ env: deps.env, home: deps.home }))
  const result = await readQuota({
    ...(agyPath ? { bin: agyPath, agyPath } : {}),
    env: { ...process.env, ...deps.env, ...(proxyEnv?.assignments ?? proxyEnv) }
  })
  const windows = Array.isArray(result?.windows) ? result.windows : null
  if (result?.kind && result.kind !== 'ok') {
    const err = new Error(result.message || `Failed to read Antigravity quota (${result.kind})`)
    err.code = result.kind
    throw err
  }
  if (!windows || windows.length === 0) {
    const err = new Error(result?.message || 'Failed to read Antigravity quota (no_quota)')
    err.code = 'no_quota'
    throw err
  }
  if (roster && roster.rosterLoaded !== false && Array.isArray(roster.accounts) && roster.accounts.length > 0) {
    const rosterAfter = deps.listRoster
      ? await deps.listRoster()
      : await listAntigravityAccounts({ runOrca: deps.runOrca })
    if (!rosterAfter || rosterAfter.rosterLoaded === false) {
      const err = new Error(
        'Failed to confirm active Antigravity account after live quota read; discarded reading to avoid cross-account mismatch.'
      )
      err.code = 'account_drift'
      throw err
    }
    const driftBefore = inspectRosterDrift(roster)
    const driftAfter = inspectRosterDrift(rosterAfter)
    const activeBeforeId = roster.activeAccountId ?? null
    const activeAfterId = rosterAfter.activeAccountId ?? null
    if (
      driftAfter.drifted ||
      !activeAfterId ||
      (activeBeforeId !== null && activeAfterId !== activeBeforeId) ||
      (driftBefore.nativeActiveAccountId !== null &&
        driftAfter.nativeActiveAccountId !== driftBefore.nativeActiveAccountId) ||
      (rosterAfter.hasNativeActiveField === true && !driftAfter.nativeActiveAccountId)
    ) {
      const err = new Error(
        'Native agy Keychain account changed during live quota read; discarded reading to avoid cross-account quota mismatch.'
      )
      err.code = 'account_drift'
      throw err
    }
  }
  return { ...result, windows }
}

function updateCacheWithLiveReading(cache, roster, liveResult, nowMs, ledger = null) {
  const activeId = roster.activeAccountId
  if (!activeId || inspectRosterDrift(roster).drifted) return false
  const prev = cache.accounts[activeId] ?? {}
  const prevUpdatedMs = prev.updatedAt ? Date.parse(prev.updatedAt) : Number.NaN
  if (
    Number.isFinite(prevUpdatedMs) &&
    (prevUpdatedMs > nowMs ||
      (prevUpdatedMs === nowMs && Array.isArray(prev.windows) && prev.windows.length > 0))
  ) {
    return false
  }
  const activeMeta = (roster.accounts ?? []).find((a) => a.id === activeId) ?? {}
  const nowIso = new Date(nowMs).toISOString()
  const email = activeMeta.email ?? prev.email ?? null
  const subject = activeMeta.subject ?? prev.subject ?? null
  const label = activeMeta.label ?? prev.label ?? email ?? activeId
  const metaFields = resolveAccountMetaFields({ id: activeId, label, email, subject }, cache, ledger)
  const { nominalEndMs } = accountExpiryBounds({ ...activeMeta, ...metaFields })
  const identity = email ?? subject ?? prev.expiryProbe?.identity ?? null
  const keepProbeRequiredBlock = requiresProbeToClearBlock(prev.lastError)
  const nextLastError = keepProbeRequiredBlock ? { ...prev.lastError } : null
  const expiryProbe = identity
    ? {
        probedAt: nowIso,
        nominalEndMs: nominalEndMs ?? null,
        status: keepProbeRequiredBlock ? 'blocked' : 'alive',
        identity,
        errorKind: keepProbeRequiredBlock ? prev.lastError.kind || 'tos_disabled' : null
      }
    : prev.expiryProbe ?? null
  cache.accounts[activeId] = {
    id: activeId,
    label,
    email,
    subject,
    windows: liveResult.windows,
    updatedAt: nowIso,
    lastError: nextLastError,
    expiryProbe
  }
  if (prev.lastError && !keepProbeRequiredBlock) {
    cache.blockClearedAtByAccountId = {
      ...(cache.blockClearedAtByAccountId ?? {}),
      [activeId]: nowIso
    }
  }
  return true
}

function resolveAccountTarget(rows, selector) {
  const query = String(selector ?? '').trim().toLowerCase()
  if (!query) return null
  const byId = rows.find((r) => r.id.toLowerCase() === query)
  if (byId) return byId
  const byEmail = rows.filter((r) => (r.email ?? '').toLowerCase() === query)
  if (byEmail.length === 1) return byEmail[0]
  if (byEmail.length > 1) {
    throw Object.assign(new Error(`Multiple accounts match email ${selector}; pass the full account ID`), { code: 'ambiguous_account' })
  }
  const byLabel = rows.filter((r) => (r.label ?? '').toLowerCase() === query)
  if (byLabel.length === 1) return byLabel[0]
  if (byLabel.length > 1) {
    throw Object.assign(new Error(`Multiple accounts match label ${selector}; pass the full account ID`), { code: 'ambiguous_account' })
  }
  return null
}

function parseCliArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 2) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1)
      continue
    }
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--') && ['max-used', 'data-dir'].includes(key)) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = true
    }
  }
  return { command: positional[0] ?? 'status', args: positional.slice(1), flags }
}

function usageText() {
  return [
    'Usage: agy-quota <command> [options]',
    '',
    'Commands:',
    '  status [--live] [--allow-unread] [--max-used <pct>] [--json]',
    '  refresh [--json]',
    '  reset-check [--dry-run] [--json]',
    '  switch-next [--max-used <pct>] [--allow-unread] [--no-reset-check] [--refresh] [--dry-run] [--json]',
    '  switch <id|email|label> [--refresh] [--dry-run] [--json]',
    '  mode [status] [--json]',
    '  mode set <normal|burst> [--json]'
  ].join('\n')
}

async function probeActiveLogin(deps) {
  const readQuota = deps.readQuota ?? readAgyQuota
  try {
    const result = await readQuota({ env: deps.env, home: deps.home })
    const windows = Array.isArray(result?.windows) ? result.windows : null
    if (result?.kind && result.kind !== 'ok') {
      const error = new Error(result.message || `Failed to read Antigravity quota (${result.kind})`)
      error.kind = result.kind
      throw error
    }
    if (!windows || windows.length === 0) {
      const error = new Error('agy did not report quota.')
      error.kind = 'no_quota'
      throw error
    }
    return { ok: true, windows }
  } catch (error) {
    return { ok: false, error }
  }
}

function confirmedOtherAccount(roster, accountId) {
  if (!roster || typeof accountId !== 'string') {
    return false
  }
  const otherId = inspectRosterDrift(roster).nativeActiveAccountId
  if (!otherId || otherId === accountId) {
    return false
  }
  const current = roster.currentAccount
  return (
    current?.identityKnown === true &&
    current?.unread !== true &&
    typeof current.email === 'string' &&
    current.email.trim().length > 0
  )
}

async function switchUntilLoginWorks({
  bundle,
  customDeps,
  view,
  target,
  nowMs,
  maxUsedPct,
  fiveHourMaxUsedPct,
  weeklyMaxUsedPct,
  allowUnread,
  requireGeminiQuota = false,
  allowFallbackHop = requireGeminiQuota
}) {
  const excluded = new Set()
  const skipped = []
  const select = customDeps.selectAccount ?? ((id) => selectOrcaAntigravityAccount(id, { env: customDeps.env }))
  let current = target
  let activeId = view.activeRow?.id ?? null
  const startedId = activeId
  const explicitMaxUsed = typeof maxUsedPct === 'number' && Number.isFinite(maxUsedPct)
  const thresholdPct = explicitMaxUsed ? maxUsedPct : bundle.thresholdPct ?? DEFAULT_AUTO_SWITCH_THRESHOLD_PERCENT
  const fiveHourThresholdPct =
    typeof fiveHourMaxUsedPct === 'number' && Number.isFinite(fiveHourMaxUsedPct)
      ? fiveHourMaxUsedPct
      : explicitMaxUsed
        ? thresholdPct
        : bundle.modeState?.thresholds?.fiveHourPct ?? thresholdPct
  const weeklyThresholdPct =
    typeof weeklyMaxUsedPct === 'number' && Number.isFinite(weeklyMaxUsedPct)
      ? weeklyMaxUsedPct
      : explicitMaxUsed
        ? thresholdPct
        : bundle.modeState?.thresholds?.weeklyPct ?? thresholdPct

  for (let hop = 0; hop < 8 && current; hop += 1) {
    if (current.id !== activeId) {
      await select(current.id, { env: customDeps.env })
      activeId = current.id
    }
    const probe = await probeActiveLogin(customDeps)
    let rosterAfter = null
    try {
      rosterAfter = customDeps.listRoster
        ? await customDeps.listRoster()
        : await listAntigravityAccounts({ runOrca: customDeps.runOrca, env: customDeps.env })
    } catch {
      rosterAfter = null
    }
    const identityConfirmed = quotaReadingMatchesAccount(rosterAfter, current.id)
    const landedOnOtherAccount = confirmedOtherAccount(rosterAfter, current.id)
    if (probe.ok) {
      const activeStrategy = normalizeAutoSwitchStrategy(bundle.strategy)
      const liveEval = evaluateWindowThresholds(probe.windows, activeStrategy, {
        fiveHourThresholdPct,
        weeklyThresholdPct,
        nowMs,
        isCached: false
      })
      const strategySummary = computeStrategyUsageSummary(probe.windows, activeStrategy, nowMs, false)
      const hasRequiredStrategyWindow =
        activeStrategy === 'opus'
          ? strategySummary.hasQuota === true
          : computeGeminiUsageSummary(probe.windows, nowMs, false).hasGemini === true
      const quotaExhausted = requireGeminiQuota && liveEval.triggered
      const missingRequiredWindow = requireGeminiQuota && !hasRequiredStrategyWindow
      let toAccount = sanitizeAccountForOutput({ ...current, active: true }, nowMs)
      let effectiveWindows = probe.windows
      let effectiveLastError = null
      if (identityConfirmed) {
        await patchStorageCacheAtomic(bundle, (latestCache) =>
          updateCacheWithLiveReading(latestCache, rosterAfter, { windows: probe.windows }, nowMs, bundle.ledger)
        )
        const updatedEntry = bundle.cache.accounts?.[current.id] ?? null
        effectiveWindows = updatedEntry?.windows ?? probe.windows
        effectiveLastError = updatedEntry?.lastError ?? null
        toAccount = sanitizeAccountForOutput(
          {
            ...current,
            active: true,
            status: effectiveLastError ? 'error' : 'ok',
            windows: effectiveWindows,
            updatedAt: updatedEntry?.updatedAt ?? new Date(nowMs).toISOString(),
            lastError: effectiveLastError
          },
          nowMs
        )
      }
      const effectiveEval = evaluateWindowThresholds(effectiveWindows, activeStrategy, {
        fiveHourThresholdPct,
        weeklyThresholdPct,
        nowMs,
        isCached: false
      })
      const effectiveSummary = computeStrategyUsageSummary(effectiveWindows, activeStrategy, nowMs, false)
      const effectiveHasRequiredWindow =
        activeStrategy === 'opus'
          ? effectiveSummary.hasQuota === true
          : computeGeminiUsageSummary(effectiveWindows, nowMs, false).hasGemini === true
      const effectiveExhausted = requireGeminiQuota && (quotaExhausted || effectiveEval.triggered)
      const effectiveMissingWindow = requireGeminiQuota && (missingRequiredWindow || !effectiveHasRequiredWindow)
      const effectiveBlocked = isAccountBlockingError(effectiveLastError) || isTosDisabled(effectiveLastError)
      if (landedOnOtherAccount || (requireGeminiQuota && !identityConfirmed)) {
        const mismatchReason = landedOnOtherAccount ? 'identity_mismatch' : 'identity_unverified'
        if (!allowFallbackHop) {
          return {
            usable: false,
            switched: current.id !== startedId,
            skipped,
            quotaAttributed: false,
            toAccount,
            error: mismatchReason,
            message: landedOnOtherAccount
              ? 'Active Antigravity login belongs to a different account after switch'
              : 'Could not verify active Antigravity account identity after switch'
          }
        }
        skipped.push({
          id: current.id,
          email: current.email ?? current.label ?? null,
          reason: mismatchReason
        })
      } else if (effectiveBlocked) {
        const blockReason = effectiveLastError?.kind || 'account_blocked'
        if (!allowFallbackHop) {
          return {
            usable: false,
            switched: current.id !== startedId,
            skipped,
            quotaAttributed: identityConfirmed,
            toAccount,
            error: blockReason,
            message: effectiveLastError?.message || 'Switched account is blocked'
          }
        }
        skipped.push({
          id: current.id,
          email: current.email ?? current.label ?? null,
          reason: blockReason
        })
      } else if (!effectiveExhausted && !effectiveMissingWindow) {
        return {
          usable: true,
          switched: current.id !== startedId,
          skipped,
          quotaAttributed: identityConfirmed,
          toAccount
        }
      } else {
        const failReason = effectiveMissingWindow
          ? activeStrategy === 'opus'
            ? 'missing_opus_window'
            : 'missing_gemini_window'
          : activeStrategy === 'opus'
            ? 'opus_exhausted'
            : 'gemini_exhausted'
        if (!allowFallbackHop) {
          return {
            usable: false,
            switched: current.id !== startedId,
            skipped,
            quotaAttributed: identityConfirmed,
            toAccount,
            error: failReason,
            message: effectiveMissingWindow
              ? 'Target account did not report required quota window'
              : 'Target account quota is already exhausted'
          }
        }
        skipped.push({
          id: current.id,
          email: current.email ?? current.label ?? null,
          reason: failReason,
          geminiUsedPct: effectiveEval.triggered ? effectiveEval.triggerUsedPct : liveEval.triggerUsedPct
        })
      }
      excluded.add(current.id)
      const rows = buildAccountsView(bundle, null, {
        nowMs,
        maxUsedPct: explicitMaxUsed ? thresholdPct : undefined,
        strategy: activeStrategy,
        allowUnread
      }).rows.map((row) => ({
        ...row,
        active: row.id === current.id
      }))
      const best = selectBestSwitchCandidate(rows, {
        nowMs,
        maxUsedPct: thresholdPct,
        fiveHourMaxUsedPct: fiveHourThresholdPct,
        weeklyMaxUsedPct: weeklyThresholdPct,
        strategy: activeStrategy,
        allowUnread,
        excludeAccountIds: [...excluded],
        currentAccountId: current.id
      })
      if (!best.candidate) {
        const lastReason = skipped[skipped.length - 1]?.reason ?? 'no_quota_account'
        return {
          usable: false,
          switched: current.id !== startedId,
          skipped,
          quotaAttributed: identityConfirmed,
          toAccount,
          error:
            lastReason === 'identity_mismatch' || lastReason === 'identity_unverified'
              ? lastReason
              : 'no_quota_account',
          message:
            lastReason === 'identity_mismatch'
              ? 'Switched Antigravity login landed on a different account and no further pooled candidate is available'
              : lastReason === 'identity_unverified'
                ? 'Could not verify switched Antigravity account identity and no further pooled candidate is available'
                : 'No further pooled account has remaining Gemini quota'
        }
      }
      current = best.candidate
      continue
    }
    const probeBlocking = isAuthUnusable(probe.error) || isTosDisabled(probe.error) || isAccountBlockingError(probe.error)
    if (probeBlocking && !confirmedOtherAccount(rosterAfter, current.id)) {
      const errKind = isTosDisabled(probe.error)
        ? 'tos_disabled'
        : isAccountBlockingError(probe.error)
          ? probe.error?.kind || probe.error?.code || 'official_error'
          : 'signed_out'
      const errMsg = (probe.error instanceof Error ? probe.error.message : '登录失效').slice(0, 320)
      const checkedAt = new Date(nowMs).toISOString()
      await patchStorageCacheAtomic(bundle, (latestCache) => {
        const prev = latestCache.accounts?.[current.id] ?? {}
        const prevUpdatedMs = prev.updatedAt ? Date.parse(prev.updatedAt) : Number.NaN
        if (Number.isFinite(prevUpdatedMs) && prevUpdatedMs > nowMs) {
          return false
        }
        latestCache.accounts[current.id] = {
          ...prev,
          id: current.id,
          label: current.label ?? prev.label ?? current.email ?? current.id,
          email: current.email ?? prev.email ?? null,
          lastError: {
            kind: errKind,
            message: errMsg,
            checkedAt
          }
        }
        return true
      })
    }
    if (!probeBlocking || !allowFallbackHop) {
      return {
        usable: false,
        switched: current.id !== startedId,
        skipped,
        toAccount: sanitizeAccountForOutput({ ...current, active: true }, nowMs),
        error: probeBlocking
          ? isTosDisabled(probe.error)
            ? 'tos_disabled'
            : isAccountBlockingError(probe.error)
              ? probe.error?.kind || probe.error?.code || 'account_blocked'
              : 'signed_out'
          : probe.error?.kind || probe.error?.code || 'verify_failed',
        message: probe.error instanceof Error ? probe.error.message : 'Could not verify the Antigravity login'
      }
    }
    skipped.push({ id: current.id, email: current.email ?? current.label ?? null })
    excluded.add(current.id)
    const rows = buildAccountsView(bundle, null, {
      nowMs,
      maxUsedPct: explicitMaxUsed ? thresholdPct : undefined,
      allowUnread
    }).rows.map((row) => ({
      ...row,
      active: row.id === current.id
    }))
    const best = selectBestSwitchCandidate(rows, {
      nowMs,
      maxUsedPct: thresholdPct,
      fiveHourMaxUsedPct: fiveHourThresholdPct,
      weeklyMaxUsedPct: weeklyThresholdPct,
      strategy: bundle.strategy,
      allowUnread,
      excludeAccountIds: [...excluded],
      currentAccountId: current.id
    })
    if (!best.candidate) {
      return {
        usable: false,
        switched: current.id !== startedId,
        skipped,
        toAccount: sanitizeAccountForOutput({ ...current, active: true }, nowMs),
        error: 'no_usable_account',
        message: 'No further pooled account could be verified'
      }
    }
    current = best.candidate
  }

  return {
    usable: false,
    switched: activeId !== startedId,
    skipped,
    toAccount: current ? sanitizeAccountForOutput({ ...current, active: true }, nowMs) : null,
    error: 'no_usable_account',
    message: 'Stopped after too many unusable Antigravity accounts'
  }
}

function isEpochUnfinished(epoch) {
  if (!epoch || typeof epoch !== 'object') {
    return false
  }
  if (!epoch.firstPassDoneAt) {
    return true
  }
  return Object.values(epoch.accounts ?? {}).some(
    (entry) => entry && (entry.state === 'pending' || entry.state === 'propagation_recheck')
  )
}

function maybeStageExternalResetInCli(bundle, latest, { nowMs, force = false, targetCache = null } = {}) {
  if (!latest) {
    return {
      applied: false,
      stale: false,
      deferredToActiveEpoch: false,
      alreadyMatchedEpoch: false,
      affectedAccountIds: [],
      event: null
    }
  }
  if (!force && isExternalResetEventTooOld(latest, nowMs)) {
    return {
      applied: false,
      stale: true,
      deferredToActiveEpoch: false,
      alreadyMatchedEpoch: false,
      affectedAccountIds: [],
      event: latest
    }
  }
  const cacheObj = targetCache ?? bundle.cache
  const existingCoordinator = cacheObj.resetCoordinator ?? null
  const existingActiveEpoch = existingCoordinator?.activeEpoch ?? null
  const hasActiveEpoch = isEpochUnfinished(existingActiveEpoch)
  const epochCandidates = [
    ...(existingActiveEpoch ? [existingActiveEpoch] : []),
    ...(Array.isArray(existingCoordinator?.recentEpochs) ? existingCoordinator.recentEpochs : [])
  ]
  const matchedEpoch = epochCandidates.length > 0 ? matchExternalResetToEpoch(epochCandidates, latest) : null
  const knownEventTimes = epochCandidates
    .map((e) => Date.parse(e?.eventAt ?? e?.detectedAt ?? ''))
    .filter((t) => Number.isFinite(t))
  const latestKnownEventMs = knownEventTimes.length > 0 ? Math.max(...knownEventTimes) : Number.NaN
  const candidateEventMs = Date.parse(latest.pubDate ?? '')
  const olderThanKnownEpoch =
    !force &&
    Number.isFinite(latestKnownEventMs) &&
    Number.isFinite(candidateEventMs) &&
    candidateEventMs <= latestKnownEventMs
  if (hasActiveEpoch || matchedEpoch || olderThanKnownEpoch) {
    return {
      applied: false,
      stale: olderThanKnownEpoch,
      deferredToActiveEpoch: hasActiveEpoch,
      alreadyMatchedEpoch: Boolean(matchedEpoch),
      affectedAccountIds: [],
      event: latest
    }
  }
  const viewBundle = cacheObj === bundle.cache ? bundle : { ...bundle, cache: cacheObj }
  const preRows = buildAccountsView(viewBundle, null, { nowMs }).rows
  const applied = applyGlobalGeminiResetToCache(cacheObj, latest, preRows, { nowMs, force })
  if (applied.applied) {
    const baseCoordinator = existingCoordinator ?? {
      activeEpoch: null,
      recentEpochs: [],
      confirmState: { negativeRetryByAccountId: {} },
      feedStates: {}
    }
    const nextRecent = Array.isArray(baseCoordinator.recentEpochs) ? [...baseCoordinator.recentEpochs] : []
    if (existingActiveEpoch && !nextRecent.some((e) => e.epochId === existingActiveEpoch.epochId)) {
      nextRecent.unshift({ ...existingActiveEpoch, accounts: {} })
    }
    const epoch = createGlobalResetEpoch({
      source: 'external',
      event: latest,
      accounts: preRows,
      nowMs,
      pausedAccountIds: bundle.pausedAccountIds
    })
    cacheObj.resetCoordinator = {
      ...baseCoordinator,
      recentEpochs: nextRecent.slice(0, 8),
      activeEpoch: epoch
    }
  }
  return {
    ...applied,
    stale: false,
    deferredToActiveEpoch: false,
    alreadyMatchedEpoch: false
  }
}

export async function runAgyQuotaCli(argv, deps = {}) {
  const { command, args, flags } = parseCliArgs(argv)
  const nowMs = (deps.now ?? Date.now)()
  const asJson = flags.json === true
  const customDeps = flags['data-dir'] ? { ...deps, dataDir: flags['data-dir'] } : deps

  if (command === 'help' || flags.help === true) {
    return { exitCode: 0, payload: { ok: true, help: usageText() }, text: usageText() }
  }

  const maxUsedPct =
    flags['max-used'] !== undefined ? Math.min(100, Math.max(1, Number(flags['max-used']))) : undefined
  if (maxUsedPct !== undefined && !Number.isFinite(maxUsedPct)) {
    return {
      exitCode: 1,
      payload: { ok: false, error: 'invalid_argument', message: '--max-used must be a number between 1 and 100' }
    }
  }

  const bundle = await loadStateBundle(customDeps, { skipRoster: command === 'mode' })

  if (command === 'mode') {
    const sub = args[0]?.trim().toLowerCase() ?? 'status'
    const isStatus = sub === 'status' || sub === 'get'
    const rawTarget = sub === 'set' ? args[1] : isStatus ? null : args[0]
    if (isStatus) {
      const ms = bundle.modeState
      const payload = {
        ok: true,
        command: 'mode',
        action: 'status',
        mode: ms.mode,
        pollIntervalMinutes: ms.pollIntervalMinutes,
        normalPollIntervalMinutes: ms.normalPollMinutes,
        burstPollIntervalMinutes: ms.burstPollMinutes,
        autoSwitchEnabled: ms.autoSwitchEnabled,
        strategy: bundle.strategy,
        thresholds: ms.thresholds
      }
      return {
        exitCode: 0,
        payload,
        text: asJson
          ? JSON.stringify(payload, null, 2)
          : `mode=${ms.mode} poll=${ms.pollIntervalMinutes}m autoSwitch=${ms.autoSwitchEnabled} strategy=${bundle.strategy} thresholds=5h:${ms.thresholds.fiveHourPct}%/weekly:${ms.thresholds.weeklyPct}%`
      }
    }
    const normalizedInput = typeof rawTarget === 'string' ? rawTarget.trim().toLowerCase() : ''
    const validTargets = new Set(['normal', 'default', 'burst', 'concurrent', 'concurrency', 'full_burst'])
    if (!validTargets.has(normalizedInput)) {
      return {
        exitCode: 1,
        payload: {
          ok: false,
          command: 'mode',
          error: 'invalid_mode',
          message: `Invalid mode: ${rawTarget ?? ''}. Use 'normal' or 'burst'.`
        }
      }
    }
    const previousMode = bundle.modeState.mode
    const nextMode = normalizeAutoSwitchMode(normalizedInput)
    await patchStorageCacheAtomic(bundle, (latestCache) => {
      const latestPrevMode = resolveModeState(bundle.rawSettings, latestCache).mode
      if (nextMode === 'burst' && latestPrevMode !== 'burst') {
        latestCache.preBurstAutoSwitchPanelOverride = latestCache.autoSwitchPanelOverride
        latestCache.autoSwitchPanelOverride = true
      } else if (nextMode === 'normal' && latestPrevMode === 'burst') {
        latestCache.autoSwitchPanelOverride = latestCache.preBurstAutoSwitchPanelOverride ?? null
        latestCache.preBurstAutoSwitchPanelOverride = null
      }
      latestCache.autoSwitchModeOverride = nextMode
      latestCache.manualSelectedAccountId = null
      latestCache.manualSelectedAt = null
      latestCache.manualSelectedBaselineDueAt = null
      return true
    })
    // Do NOT call `orca plugin restart` here: Orca stops the worker and leaves it idle until the next event.
    // The running worker reads storage.json every 30s inside syncRosterOnly() and merges changes live.
    const ms = resolveModeState(bundle.rawSettings, bundle.cache)
    const payload = {
      ok: true,
      command: 'mode',
      action: 'set',
      mode: ms.mode,
      previousMode,
      pollIntervalMinutes: ms.pollIntervalMinutes,
      normalPollIntervalMinutes: ms.normalPollMinutes,
      burstPollIntervalMinutes: ms.burstPollMinutes,
      autoSwitchEnabled: ms.autoSwitchEnabled,
      strategy: bundle.strategy,
      thresholds: ms.thresholds,
      syncedVia: 'live_storage_watch',
      appliedWithinSeconds: 30,
      restartedPlugin: false
    }
    return {
      exitCode: 0,
      payload,
      text: asJson
        ? JSON.stringify(payload, null, 2)
        : `mode=${ms.mode} (was ${previousMode}) poll=${ms.pollIntervalMinutes}m autoSwitch=${ms.autoSwitchEnabled} thresholds=5h:${ms.thresholds.fiveHourPct}%/weekly:${ms.thresholds.weeklyPct}% sync=live_watch(<=30s)`
    }
  }

  if (command === 'status') {
    let liveResult = null
    let effectiveLiveWindows = null
    let effectiveLiveUpdatedAt = null
    if (flags.live === true) {
      liveResult = await fetchLiveActiveQuota(customDeps, bundle.roster)
      await patchStorageCacheAtomic(bundle, (latestCache) =>
        updateCacheWithLiveReading(latestCache, bundle.roster, liveResult, nowMs, bundle.ledger)
      )
      const persistedActive = bundle.roster.activeAccountId ? bundle.cache.accounts?.[bundle.roster.activeAccountId] : null
      effectiveLiveWindows =
        Array.isArray(persistedActive?.windows) && persistedActive.windows.length > 0
          ? persistedActive.windows
          : liveResult.windows
      effectiveLiveUpdatedAt = persistedActive?.updatedAt ?? new Date(nowMs).toISOString()
      // Never kill/idle the running Orca plugin worker here; syncRosterOnly() merges storage.json live.
    }
    const view = buildAccountsView(bundle, effectiveLiveWindows, {
      nowMs,
      activeUpdatedAt: effectiveLiveUpdatedAt ?? undefined,
      maxUsedPct,
      allowUnread: flags['allow-unread'] === true
    })
    const activeEval = view.activeRow
      ? evaluateWindowThresholds(view.activeRow.windows, view.strategy, {
          fiveHourThresholdPct: view.fiveHourMaxUsedPct,
          weeklyThresholdPct: view.weeklyMaxUsedPct,
          nowMs,
          isCached: liveResult === null
        })
      : null
    const activeExhausted = activeEval?.triggered === true
    const rosterLoaded = bundle.roster?.rosterLoaded !== false
    const rosterComplete =
      rosterLoaded && !view.rows.some((r) => r.placeholder === true || r.id === 'current')
    const payload = {
      ok: true,
      command: 'status',
      rosterLoaded,
      rosterComplete,
      rosterError: bundle.roster?.rosterError ?? null,
      mode: bundle.modeState.mode,
      pollIntervalMinutes: bundle.modeState.pollIntervalMinutes,
      autoSwitchEnabled: bundle.modeState.autoSwitchEnabled,
      strategy: view.strategy,
      thresholdPct: view.thresholdPct,
      thresholds: {
        fiveHourPct: view.fiveHourMaxUsedPct,
        weeklyPct: view.weeklyMaxUsedPct,
        maxUsedPct: view.thresholdPct,
        normalThresholdPct: bundle.modeState.normalThresholdPct
      },
      activeExhausted,
      activeTrigger: activeEval?.triggered
        ? {
            bucket: activeEval.triggerBucket,
            window: activeEval.triggerWindow,
            usedPct: activeEval.triggerUsedPct,
            thresholdPct: activeEval.triggerThresholdPct
          }
        : null,
      activeAccount: sanitizeAccountForOutput(view.activeRow, nowMs),
      recommendedSwitch: view.best.candidate
        ? {
            ...sanitizeAccountForOutput(view.best.candidate, nowMs),
            eligibleCount: view.best.eligibleCount,
            geminiUsedPct: view.best.geminiUsedPct,
            geminiRemainingPct: view.best.geminiRemainingPct,
            pacePerHour: view.best.pacePerHour,
            dueAt: view.best.dueAt
          }
        : null,
      eligibleCount: view.best.eligibleCount,
      lastGlobalReset: bundle.cache.lastGlobalReset,
      accounts: view.rows.map((r) => sanitizeAccountForOutput(r, nowMs))
    }
    return {
      exitCode: 0,
      payload,
      text: asJson ? JSON.stringify(payload, null, 2) : formatStatusText(payload)
    }
  }

  if (command === 'refresh') {
    const liveResult = await fetchLiveActiveQuota(customDeps, bundle.roster)
    await patchStorageCacheAtomic(bundle, (latestCache) =>
      updateCacheWithLiveReading(latestCache, bundle.roster, liveResult, nowMs, bundle.ledger)
    )
    const persistedActive = bundle.roster.activeAccountId ? bundle.cache.accounts?.[bundle.roster.activeAccountId] : null
    const effectiveRefreshWindows =
      Array.isArray(persistedActive?.windows) && persistedActive.windows.length > 0
        ? persistedActive.windows
        : liveResult.windows
    // Never stop/idle the running Orca plugin worker; syncRosterOnly() merges storage.json live.
    const view = buildAccountsView(bundle, effectiveRefreshWindows, {
      nowMs,
      activeUpdatedAt: persistedActive?.updatedAt ?? new Date(nowMs).toISOString(),
      maxUsedPct
    })
    const payload = {
      ok: true,
      command: 'refresh',
      syncedVia: 'live_storage_watch',
      restartedPlugin: false,
      activeAccount: sanitizeAccountForOutput(view.activeRow, nowMs),
      recommendedSwitch: view.best.candidate
        ? {
            ...sanitizeAccountForOutput(view.best.candidate, nowMs),
            eligibleCount: view.best.eligibleCount
          }
        : null
    }
    return {
      exitCode: 0,
      payload,
      text: asJson ? JSON.stringify(payload, null, 2) : `Refreshed ${payload.activeAccount?.email ?? 'active'}`
    }
  }

  if (command === 'reset-check') {
    const feedXml = await (customDeps.fetchFeed ?? fetchResetFeedText)(bundle.feedUrl)
    const latest = latestResetEventFromRss(feedXml)
    let applied
    if (flags['dry-run'] === true) {
      applied = maybeStageExternalResetInCli(bundle, latest, { nowMs, force: flags.force === true })
    } else {
      await patchStorageCacheAtomic(bundle, (latestCache) => {
        applied = maybeStageExternalResetInCli(bundle, latest, {
          nowMs,
          force: flags.force === true,
          targetCache: latestCache
        })
        return applied.applied === true
      })
      // Never stop/idle the running Orca plugin worker; syncRosterOnly() adopts staged epochs live.
    }
    const view = buildAccountsView(bundle, null, { nowMs, maxUsedPct, allowUnread: flags['allow-unread'] === true })
    const payload = {
      ok: true,
      command: 'reset-check',
      dryRun: flags['dry-run'] === true,
      applied: applied.applied,
      stale: applied.stale,
      affectedAccountIds: applied.affectedAccountIds,
      event: latest,
      deferredToActiveEpoch: applied.deferredToActiveEpoch,
      alreadyMatchedEpoch: applied.alreadyMatchedEpoch,
      syncedVia: 'live_storage_watch',
      restartedPlugin: false,
      activeAccount: sanitizeAccountForOutput(view.activeRow, nowMs),
      recommendedSwitch: view.best.candidate
        ? {
            ...sanitizeAccountForOutput(view.best.candidate, nowMs),
            eligibleCount: view.best.eligibleCount
          }
        : null,
      eligibleCount: view.best.eligibleCount
    }
    return {
      exitCode: 0,
      payload,
      text: asJson
        ? JSON.stringify(payload, null, 2)
        : `reset-check: applied=${payload.applied} affected=${payload.affectedAccountIds.length} eligible=${payload.eligibleCount}`
    }
  }

  if (command === 'switch-next' || command === 'switch') {
    let resetApplied = false
    let resetAffected = []
    if (command === 'switch-next' && flags['no-reset-check'] !== true && flags['dry-run'] !== true) {
      try {
        const feedXml = await (customDeps.fetchFeed ?? fetchResetFeedText)(bundle.feedUrl)
        const latest = latestResetEventFromRss(feedXml)
        let res = null
        await patchStorageCacheAtomic(bundle, (latestCache) => {
          res = maybeStageExternalResetInCli(bundle, latest, {
            nowMs,
            force: false,
            targetCache: latestCache
          })
          return res.applied === true
        })
        if (res?.applied) {
          resetApplied = true
          resetAffected = res.affectedAccountIds
        }
      } catch {
        // Global RSS check is best-effort during switch-next.
      }
    }

    const view = buildAccountsView(bundle, null, {
      nowMs,
      maxUsedPct,
      allowUnread: flags['allow-unread'] === true
    })

    let target = null
    if (command === 'switch') {
      target = resolveAccountTarget(view.rows, args[0])
      if (!target) {
        return {
          exitCode: 2,
          payload: { ok: false, command, error: 'not_found', message: `Antigravity account not found: ${args[0] ?? ''}` }
        }
      }
      if (target.origin !== 'orca') {
        return {
          exitCode: 2,
          payload: { ok: false, command, error: 'not_orca_account', message: 'Standalone local account is not registered in Orca and cannot be selected as the host default' }
        }
      }
    } else {
      target = view.best.candidate
      if (!target) {
        return {
          exitCode: 2,
          payload: {
            ok: false,
            command,
            error: 'no_switch_candidate',
            message: 'No eligible backup Antigravity account in switch pool (try --allow-unread, run reset-check, or wait for reset)',
            activeAccount: sanitizeAccountForOutput(view.activeRow, nowMs),
            eligibleCount: 0
          }
        }
      }
    }

    if (flags['dry-run'] === true) {
      const payload = {
        ok: true,
        command,
        dryRun: true,
        switched: false,
        fromAccount: sanitizeAccountForOutput(view.activeRow, nowMs),
        toAccount: sanitizeAccountForOutput(target, nowMs),
        eligibleCount: view.best.eligibleCount
      }
      return { exitCode: 0, payload, text: asJson ? JSON.stringify(payload, null, 2) : `Dry-run: would switch to ${target.email}` }
    }

    const landed = await switchUntilLoginWorks({
      bundle,
      customDeps,
      view,
      target,
      nowMs,
      maxUsedPct,
      fiveHourMaxUsedPct: maxUsedPct !== undefined ? maxUsedPct : view.fiveHourMaxUsedPct,
      weeklyMaxUsedPct: maxUsedPct !== undefined ? maxUsedPct : view.weeklyMaxUsedPct,
      allowUnread: flags['allow-unread'] === true,
      requireGeminiQuota: command === 'switch-next' || flags['require-quota'] === true,
      allowFallbackHop: command === 'switch-next'
    })

    // Never stop/idle the running Orca plugin worker; syncRosterOnly() detects the roster/storage change live.
    const payload = {
      ok: landed.usable,
      command,
      switched: landed.switched,
      usable: landed.usable,
      quotaAttributed: landed.quotaAttributed === true,
      skipped: landed.skipped,
      resetApplied,
      resetAffectedAccountIds: resetAffected,
      syncedVia: 'live_storage_watch',
      restartedPlugin: false,
      fromAccount: sanitizeAccountForOutput(view.activeRow, nowMs),
      toAccount: landed.toAccount,
      error: landed.usable ? undefined : landed.error,
      message: landed.usable ? undefined : landed.message,
      note: landed.usable
        ? 'Host default Antigravity account updated for new agy/Orca launches; relaunch exhausted worktree sessions via `orca agent launch`.'
        : 'Switched accounts were not logged in. No further pooled account could be verified.'
    }
    const skipNote = landed.skipped.length > 0 ? ` skipped ${landed.skipped.map((row) => row.email ?? row.id).join(', ')}.` : ''
    return {
      exitCode: landed.usable ? 0 : 2,
      payload,
      text: asJson
        ? JSON.stringify(payload, null, 2)
        : landed.usable
          ? `Switched Antigravity account -> ${landed.toAccount?.email ?? landed.toAccount?.id}${skipNote}`
          : `No usable Antigravity account.${skipNote}`
    }
  }

  return {
    exitCode: 1,
    payload: { ok: false, error: 'unknown_command', message: `Unknown command: ${command}`, help: usageText() }
  }
}

function formatStatusText(payload) {
  const lines = []
  const active = payload.activeAccount
  const modeLabel = payload.mode === 'burst'
    ? `burst (${payload.pollIntervalMinutes}m, 5h>=${payload.thresholds?.fiveHourPct ?? 90}% / wk>=${payload.thresholds?.weeklyPct ?? 95}%)`
    : `normal (${payload.pollIntervalMinutes ?? 15}m, ${payload.thresholdPct}%)`
  lines.push(
    `Active: ${active?.email ?? active?.id ?? 'none'} (Gemini max=${active?.gemini?.maxUsedPct ?? '?'}%, plan=${active?.plan ?? '?'}, mode=${modeLabel})`
  )
  lines.push(
    `Recommended next: ${payload.recommendedSwitch?.email ?? 'none'} (eligible=${payload.eligibleCount}, threshold=${payload.thresholdPct}%)`
  )
  for (const acc of payload.accounts) {
    lines.push(
      `  ${acc.active ? '*' : ' '} ${acc.email ?? acc.id} | pool=${acc.inSwitchPool ? 'in' : 'out'}${acc.paused ? ' | paused' : ''} | gem=${acc.gemini.maxUsedPct ?? '?'}% | plan=${acc.plan ?? '-'}`
    )
  }
  return lines.join('\n')
}

const isDirectExecution = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isDirectExecution) {
  const args = process.argv.slice(2)
  const wantJson = args.includes('--json')
  runAgyQuotaCli(args)
    .then((res) => {
      const out = wantJson ? JSON.stringify(res.payload, null, 2) : res.text ?? JSON.stringify(res.payload, null, 2)
      if (out) process.stdout.write(`${out}\n`)
      process.exitCode = res.exitCode
    })
    .catch((err) => {
      const payload = { ok: false, error: err?.code ?? 'cli_error', message: err instanceof Error ? err.message : String(err) }
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      process.exitCode = 1
    })
}
