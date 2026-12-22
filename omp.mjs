import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export const OMP_PROVIDER = 'google-ai-ultra'
export const OMP_DEFAULT_PIN_PRIORITY = 100
export const OMP_ENV_VARS_TO_STRIP = ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT', 'PI_SESSION_FILE']
export const OMP_DEFAULT_COOLDOWN_STATE_FILE = '.cache/gemini-quota-switch/state.json'

const OMP_TIMEOUT_MS = 25_000
const OMP_MAX_OUTPUT_BYTES = 1024 * 1024
const EARLIEST_RESET_MS = Date.UTC(2000, 0, 1)

function isoOrNull(value) {
  let ts = Number.NaN
  if (typeof value === 'number' && Number.isFinite(value)) {
    ts = value
  } else if (typeof value === 'string' && value.length > 0) {
    ts = Date.parse(value)
  }
  if (!Number.isFinite(ts) || ts < EARLIEST_RESET_MS) {
    return null
  }
  return new Date(ts).toISOString()
}

function normalizeEmail(value) {
  const email = typeof value === 'string' ? value.trim() : ''
  return email.includes('@') && email.length <= 120 ? email : null
}

function roundPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null
  }
  const clamped = Math.min(100, Math.max(0, value))
  return Math.round(clamped * 10) / 10
}

function extractJsonPayload(raw) {
  const text = String(raw ?? '').trim()
  if (!text) {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    // Fall back to outer JSON delimiters when CLI emits leading noise.
  }
  for (const [startCh, endCh] of [
    ['{', '}'],
    ['[', ']']
  ]) {
    const start = text.indexOf(startCh)
    const end = text.lastIndexOf(endCh)
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1))
      } catch {
        // Try next delimiter pair.
      }
    }
  }
  return null
}

export function ompCandidates(env = process.env, home = homedir()) {
  const values = [
    env.OMP_BIN,
    join(home, '.bun', 'bin', 'omp'),
    join(home, '.local', 'bin', 'omp'),
    '/opt/homebrew/bin/omp',
    '/usr/local/bin/omp'
  ]
  return [...new Set(values.filter((value) => typeof value === 'string' && value.trim().length > 0))]
}

export async function findOmpBinary(options = {}) {
  const check = options.access ?? ((filePath) => access(filePath))
  for (const filePath of options.candidates ?? ompCandidates(options.env, options.home)) {
    try {
      await check(filePath)
      return filePath
    } catch {
      // Try next location.
    }
  }
  return null
}

export function envForOmp(baseEnv = process.env, options = {}) {
  const env = { ...baseEnv }
  for (const key of OMP_ENV_VARS_TO_STRIP) {
    delete env[key]
  }
  const home = options.home ?? (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir())
  if (!env.HOME) {
    env.HOME = home
  }
  const current = typeof env.PATH === 'string' ? env.PATH.split(':').filter(Boolean) : []
  const extras = [join(home, '.bun', 'bin'), join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  env.PATH = [...extras.filter((entry) => !current.includes(entry)), ...current].join(':')
  return env
}

export function parseOmpAccountList(text) {
  const accounts = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\.\s+(\S.*?)\s*$/.exec(line)
    if (!match) {
      continue
    }
    const label = match[2]
    let email = label
    let org = null
    const splitAt = label.indexOf(' (')
    if (splitAt > 0 && label.endsWith(')')) {
      email = label.slice(0, splitAt).trim()
      org = label.slice(splitAt + 2, -1).trim()
    }
    accounts.push({
      index: Number(match[1]),
      email,
      org,
      label
    })
  }
  return accounts
}

export function parseOmpPoliciesOutput(stdout) {
  const parsed = extractJsonPayload(stdout)
  if (!parsed || typeof parsed !== 'object') {
    return []
  }
  const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed.value) ? parsed.value : []
  return rawList.filter((item) => item && typeof item === 'object' && !Array.isArray(item))
}

export function policyMatchesOmpAccount(policy, account, provider = OMP_PROVIDER) {
  if (!policy || typeof policy !== 'object' || policy.provider !== provider) {
    return false
  }
  const identity = policy.account
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return false
  }
  const keys = Object.keys(identity)
  if (keys.length === 0) {
    return false
  }
  for (const key of keys) {
    const want = identity[key]
    if (key === 'email') {
      if (String(account.email ?? '').toLowerCase() !== String(want ?? '').toLowerCase()) {
        return false
      }
    } else if (account[key] !== want) {
      return false
    }
  }
  return true
}

function sanitizeModelUsages(rawList) {
  if (!Array.isArray(rawList)) {
    return []
  }
  const result = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const modelId = typeof item.modelId === 'string' && item.modelId.trim() ? item.modelId.trim() : null
    const pct = roundPct(item.usedPercentage)
    if (!modelId || pct === null) {
      continue
    }
    result.push({ modelId, usedPercentage: pct })
  }
  return result
}

function parseOmpLimit(limit) {
  if (!limit || typeof limit !== 'object') {
    return null
  }
  const amount = limit.amount && typeof limit.amount === 'object' ? limit.amount : {}
  let usedPct = roundPct(amount.used)
  if (usedPct === null && typeof amount.usedFraction === 'number' && Number.isFinite(amount.usedFraction)) {
    usedPct = roundPct(amount.usedFraction * 100)
  }
  if (usedPct === null && typeof amount.remainingFraction === 'number' && Number.isFinite(amount.remainingFraction)) {
    usedPct = roundPct((1 - amount.remainingFraction) * 100)
  }
  if (usedPct === null) {
    return null
  }
  const id = typeof limit.id === 'string' && limit.id.trim() ? limit.id.trim() : 'monthly'
  const label = id === 'monthly' ? '月度额度' : typeof limit.label === 'string' && limit.label.trim() ? limit.label.trim() : '额度'
  const status = typeof limit.status === 'string' && limit.status.trim() ? limit.status.trim() : 'ok'
  return {
    id,
    label,
    usedPct,
    resetsAt: isoOrNull(limit.window?.resetsAt),
    status,
    modelUsages: sanitizeModelUsages(limit.modelUsages)
  }
}

export function parseOmpUsageOutput(stdout, provider = OMP_PROVIDER) {
  const payload = extractJsonPayload(stdout)
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { generatedAt: null, byEmail: new Map() }
  }
  const byEmail = new Map()
  const ensure = (email) => {
    const key = email.toLowerCase()
    let entry = byEmail.get(key)
    if (!entry) {
      entry = {
        email,
        accountId: null,
        limits: [],
        withoutUsage: false,
        disabledCause: null
      }
      byEmail.set(key, entry)
    }
    return entry
  }

  for (const report of Array.isArray(payload.reports) ? payload.reports : []) {
    if (!report || typeof report !== 'object' || report.provider !== provider) {
      continue
    }
    const email = normalizeEmail(report.metadata?.email ?? report.email)
    if (!email) {
      continue
    }
    const entry = ensure(email)
    const accountId = report.metadata?.accountId ?? report.accountId
    if (typeof accountId === 'string' && accountId.trim()) {
      entry.accountId = accountId.trim()
    }
    const limits = (Array.isArray(report.limits) ? report.limits : []).map(parseOmpLimit).filter(Boolean)
    if (limits.length > 0) {
      entry.limits = limits
      entry.withoutUsage = false
    }
  }

  for (const item of Array.isArray(payload.accountsWithoutUsage) ? payload.accountsWithoutUsage : []) {
    if (!item || typeof item !== 'object' || item.provider !== provider) {
      continue
    }
    const email = normalizeEmail(item.email ?? item.metadata?.email)
    if (!email) {
      continue
    }
    const entry = ensure(email)
    if (typeof item.accountId === 'string' && item.accountId.trim()) {
      entry.accountId = item.accountId.trim()
    }
    if (entry.limits.length === 0) {
      entry.withoutUsage = true
    }
  }

  for (const item of Array.isArray(payload.disabledCredentials) ? payload.disabledCredentials : []) {
    if (!item || typeof item !== 'object' || item.provider !== provider) {
      continue
    }
    const email = normalizeEmail(item.email ?? item.metadata?.email)
    if (!email) {
      continue
    }
    const entry = ensure(email)
    const cause = typeof item.cause === 'string' ? item.cause.trim().slice(0, 200) : 'disabled'
    entry.disabledCause = cause || 'disabled'
  }

  return {
    generatedAt: isoOrNull(payload.generatedAt),
    byEmail
  }
}

export function loadOmpLocalCooldowns(options = {}) {
  const home = options.home ?? homedir()
  const stateFile = options.stateFile ?? join(home, OMP_DEFAULT_COOLDOWN_STATE_FILE)
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, 'utf8'))
  const byAccount = new Map()
  let parsed = null
  try {
    parsed = JSON.parse(readFile(stateFile))
  } catch {
    return byAccount
  }
  const entries = parsed && Array.isArray(parsed.cooldowns) ? parsed.cooldowns : []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || entry.channel !== 'omp') {
      continue
    }
    const untilIso = isoOrNull(entry.until)
    if (!untilIso || Date.parse(untilIso) <= nowMs) {
      continue
    }
    const rawAccount = typeof entry.account === 'string' && entry.account.trim() ? entry.account.trim().toLowerCase() : 'all'
    const reason = typeof entry.reason === 'string' && entry.reason.trim() ? entry.reason.trim().slice(0, 200) : null
    const existing = byAccount.get(rawAccount)
    if (!existing || Date.parse(untilIso) > Date.parse(existing.until)) {
      byAccount.set(rawAccount, { until: untilIso, reason })
    }
  }
  return byAccount
}

export function resolveOmpPolicyMode(accounts = []) {
  const prioritizedCount = accounts.filter(
    (account) => typeof account?.priority === 'number' && Number.isFinite(account.priority) && account.priority > 0
  ).length
  if (prioritizedCount === 1) {
    return 'pinned'
  }
  if (prioritizedCount > 1) {
    return 'priority'
  }
  return 'auto'
}

export function sortOmpAccounts(accounts) {
  accounts.sort((left, right) => {
    if (left.pinned !== right.pinned) return Number(right.pinned) - Number(left.pinned)
    const leftPrio = typeof left.priority === 'number' && Number.isFinite(left.priority) && left.priority > 0 ? left.priority : null
    const rightPrio = typeof right.priority === 'number' && Number.isFinite(right.priority) && right.priority > 0 ? right.priority : null
    if (leftPrio !== null && rightPrio !== null && leftPrio !== rightPrio) {
      return rightPrio - leftPrio
    }
    if ((leftPrio !== null) !== (rightPrio !== null)) {
      return leftPrio !== null ? -1 : 1
    }
    return left.index - right.index
  })
  return accounts
}

export function buildOmpSnapshot({
  listed = [],
  usage = null,
  policies = [],
  ledger = null,
  cooldowns = null,
  updatedAt = null,
  provider = OMP_PROVIDER
} = {}) {
  const byEmail = usage?.byEmail instanceof Map ? usage.byEmail : new Map()
  const ordered = []
  const seen = new Set()

  for (const row of listed) {
    const email = normalizeEmail(row?.email)
    if (!email) {
      continue
    }
    const key = email.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    ordered.push({
      index: typeof row.index === 'number' && Number.isFinite(row.index) ? row.index : ordered.length + 1,
      email,
      org: typeof row.org === 'string' && row.org.trim() ? row.org.trim() : null
    })
  }

  for (const [key, detail] of byEmail.entries()) {
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    ordered.push({
      index: ordered.length + 1,
      email: detail.email,
      org: null
    })
  }

  const providerPolicies = policies.filter((policy) => policy && typeof policy === 'object' && policy.provider === provider)
  const cooldownMap = cooldowns instanceof Map ? cooldowns : new Map()
  const globalCooldown = cooldownMap.get('all') ?? null

  const rawAccounts = ordered.map((row) => {
    const key = row.email.toLowerCase()
    const detail = byEmail.get(key) ?? null
    const accountForMatch = {
      email: row.email,
      accountId: detail?.accountId ?? null
    }
    const matchedPolicy = providerPolicies.find((policy) => policyMatchesOmpAccount(policy, accountForMatch, provider)) ?? null
    const priority = typeof matchedPolicy?.priority === 'number' && Number.isFinite(matchedPolicy.priority) ? matchedPolicy.priority : null
    const limits = Array.isArray(detail?.limits) ? detail.limits.map((limit) => ({ ...limit, modelUsages: [...(limit.modelUsages ?? [])] })) : []
    const exhausted = limits.some((limit) => limit.status === 'exhausted' || limit.usedPct >= 100)
    const fromCsv = ledger instanceof Map ? ledger.get(key) ?? null : null
    const cooldown = cooldownMap.get(key) ?? globalCooldown
    return {
      index: row.index,
      email: row.email,
      org: row.org,
      accountId: detail?.accountId ?? null,
      pinned: false,
      priority,
      disabledCause: detail?.disabledCause ?? null,
      cooldownUntil: cooldown?.until ?? null,
      cooldownReason: cooldown?.reason ?? null,
      withoutUsage: detail ? detail.withoutUsage === true && limits.length === 0 : limits.length === 0,
      exhausted,
      limits,
      plan: fromCsv?.plan ?? null,
      expiresAt: fromCsv?.expiresAt ?? null,
      expiryNote: fromCsv?.expiryNote ?? null,
      autoRenew: fromCsv?.autoRenew === true
    }
  })

  const policyMode = resolveOmpPolicyMode(rawAccounts)
  const accounts = sortOmpAccounts(
    rawAccounts.map((account) => ({
      ...account,
      pinned: policyMode === 'pinned' && account.priority !== null && account.priority > 0
    }))
  )

  const pinnedAccounts = accounts.filter((account) => account.pinned)
  const pinnedEmail = pinnedAccounts.length > 0 ? pinnedAccounts[0].email : null

  return {
    provider,
    policyMode,
    accounts,
    accountCount: accounts.length,
    pinnedEmail,
    pinnedCount: pinnedAccounts.length,
    policyCount: providerPolicies.length,
    updatedAt: updatedAt ?? usage?.generatedAt ?? null
  }
}

export function sanitizeStoredOmpCache(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const updatedAt = typeof raw.updatedAt === 'string' && Number.isFinite(Date.parse(raw.updatedAt)) ? raw.updatedAt : null
  const rawAccounts = []
  if (Array.isArray(raw.accounts)) {
    for (const item of raw.accounts) {
      if (!item || typeof item !== 'object') {
        continue
      }
      const email = normalizeEmail(item.email)
      if (!email) {
        continue
      }
      const limits = Array.isArray(item.limits)
        ? item.limits
            .map((limit) => {
              if (!limit || typeof limit !== 'object') return null
              const usedPct = roundPct(limit.usedPct)
              if (usedPct === null) return null
              return {
                id: typeof limit.id === 'string' && limit.id.trim() ? limit.id.trim() : 'monthly',
                label: typeof limit.label === 'string' && limit.label.trim() ? limit.label.trim() : '月度额度',
                usedPct,
                resetsAt: isoOrNull(limit.resetsAt),
                status: typeof limit.status === 'string' && limit.status.trim() ? limit.status.trim() : 'ok',
                modelUsages: sanitizeModelUsages(limit.modelUsages)
              }
            })
            .filter(Boolean)
        : []
      const priority = typeof item.priority === 'number' && Number.isFinite(item.priority) ? item.priority : null
      rawAccounts.push({
        index: typeof item.index === 'number' && Number.isFinite(item.index) ? item.index : rawAccounts.length + 1,
        email,
        org: typeof item.org === 'string' && item.org.trim() ? item.org.trim() : null,
        accountId: typeof item.accountId === 'string' && item.accountId.trim() ? item.accountId.trim() : null,
        pinned: item.pinned === true,
        priority,
        disabledCause: typeof item.disabledCause === 'string' && item.disabledCause.trim() ? item.disabledCause.trim().slice(0, 200) : null,
        cooldownUntil: isoOrNull(item.cooldownUntil),
        cooldownReason: typeof item.cooldownReason === 'string' && item.cooldownReason.trim() ? item.cooldownReason.trim().slice(0, 200) : null,
        withoutUsage: item.withoutUsage === true && limits.length === 0,
        exhausted: item.exhausted === true || limits.some((limit) => limit.status === 'exhausted' || limit.usedPct >= 100),
        limits
      })
    }
  }
  const hasAnyPriority = rawAccounts.some((account) => account.priority !== null && account.priority > 0)
  const policyMode = hasAnyPriority
    ? resolveOmpPolicyMode(rawAccounts)
    : raw.policyMode === 'pinned' || raw.policyMode === 'priority' || raw.policyMode === 'auto'
      ? raw.policyMode
      : rawAccounts.filter((account) => account.pinned).length === 1
        ? 'pinned'
        : rawAccounts.filter((account) => account.pinned).length > 1
          ? 'priority'
          : 'auto'
  const accounts = sortOmpAccounts(
    rawAccounts.map((account) => ({
      ...account,
      pinned:
        policyMode === 'pinned'
          ? hasAnyPriority
            ? account.priority !== null && account.priority > 0
            : account.pinned === true
          : false
    }))
  )
  const pinnedAccounts = accounts.filter((account) => account.pinned)
  return {
    provider: typeof raw.provider === 'string' && raw.provider.trim() ? raw.provider.trim() : OMP_PROVIDER,
    policyMode,
    accounts,
    accountCount: accounts.length,
    pinnedEmail: pinnedAccounts.length > 0 ? pinnedAccounts[0].email : null,
    pinnedCount: pinnedAccounts.length,
    policyCount: typeof raw.policyCount === 'number' && Number.isFinite(raw.policyCount) ? raw.policyCount : accounts.filter((account) => account.priority !== null && account.priority > 0).length,
    updatedAt
  }
}

export function buildNextAccountPolicies(existingPolicies, targetEmail, options = {}) {
  const provider = options.provider ?? OMP_PROVIDER
  const priority = typeof options.priority === 'number' && Number.isFinite(options.priority) ? options.priority : OMP_DEFAULT_PIN_PRIORITY
  const preserved = (Array.isArray(existingPolicies) ? existingPolicies : []).filter(
    (policy) => policy && typeof policy === 'object' && policy.provider !== provider
  )
  if (!targetEmail) {
    return preserved
  }
  const email = normalizeEmail(targetEmail)
  if (!email) {
    throw new Error('无效的 OMP 账号邮箱')
  }
  return [
    ...preserved,
    {
      provider,
      account: { email },
      priority
    }
  ]
}

function defaultRunOmpCommand(bin, args, context = {}) {
  const env = envForOmp(context.env ?? process.env, context)
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: context.timeoutMs ?? OMP_TIMEOUT_MS,
        maxBuffer: OMP_MAX_OUTPUT_BYTES,
        cwd: tmpdir(),
        env,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : error.killed ? 124 : 1) : 0
        resolve({
          exitCode,
          stdout: stdout ?? '',
          stderr: stderr ?? (error?.message ?? '')
        })
      }
    )
  })
}

export async function readOmpStatus(options = {}) {
  const bin = options.ompBin ?? (await findOmpBinary(options))
  if (!bin) {
    const error = new Error('未找到 omp，请先安装 omp CLI 或设置 OMP_BIN')
    error.kind = 'no_binary'
    throw error
  }
  const run = options.runOmp ?? defaultRunOmpCommand
  const provider = options.provider ?? OMP_PROVIDER
  const ctx = { env: options.env ?? process.env, home: options.home, timeoutMs: options.timeoutMs }

  const [listRes, usageRes, policyRes] = await Promise.all([
    run(bin, ['token', provider, '--list'], ctx),
    run(bin, ['usage', '--json'], ctx),
    run(bin, ['config', 'get', 'auth.accountPolicies', '--json'], ctx)
  ])

  const listed = listRes.exitCode === 0 ? parseOmpAccountList(listRes.stdout) : []
  const usage = usageRes.exitCode === 0 ? parseOmpUsageOutput(usageRes.stdout, provider) : null
  const policies = policyRes.exitCode === 0 ? parseOmpPoliciesOutput(policyRes.stdout) : []

  if (listRes.exitCode !== 0 && usageRes.exitCode !== 0) {
    const msg = (usageRes.stderr || listRes.stderr || 'omp 读取额度失败').trim().slice(0, 200)
    const error = new Error(msg)
    error.kind = 'fetch_error'
    throw error
  }

  const cooldowns = loadOmpLocalCooldowns({
    home: options.home ?? ctx.env?.HOME ?? homedir(),
    stateFile: options.cooldownStateFile,
    nowMs: options.nowMs
  })

  return {
    listed,
    usage,
    policies,
    cooldowns
  }
}

export async function writeOmpPinPolicy(targetEmail, options = {}) {
  const bin = options.ompBin ?? (await findOmpBinary(options))
  if (!bin) {
    const error = new Error('未找到 omp，请先安装 omp CLI 或设置 OMP_BIN')
    error.kind = 'no_binary'
    throw error
  }
  const run = options.runOmp ?? defaultRunOmpCommand
  const provider = options.provider ?? OMP_PROVIDER
  const ctx = { env: options.env ?? process.env, home: options.home, timeoutMs: options.timeoutMs }

  const policyRes = await run(bin, ['config', 'get', 'auth.accountPolicies', '--json'], ctx)
  const existing = policyRes.exitCode === 0 ? parseOmpPoliciesOutput(policyRes.stdout) : []
  const nextPolicies = buildNextAccountPolicies(existing, targetEmail, {
    provider,
    priority: options.priority ?? OMP_DEFAULT_PIN_PRIORITY
  })
  const payload = JSON.stringify(nextPolicies)
  const setRes = await run(bin, ['config', 'set', 'auth.accountPolicies', payload], ctx)
  if (setRes.exitCode !== 0) {
    const msg = (setRes.stderr || setRes.stdout || '写入 omp auth.accountPolicies 失败').trim().slice(0, 200)
    const error = new Error(msg)
    error.kind = 'config_error'
    throw error
  }
  return { ok: true, policies: nextPolicies }
}
