import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const TOS_DISABLED_MESSAGE = '账号因违反服务条款已停用'
export const REGION_UNSUPPORTED_MESSAGE = '地区不支持'
export const VERIFICATION_REQUIRED_MESSAGE = '需要验证账号'
export const ACCOUNT_INELIGIBLE_MESSAGE = '账号不可用'

const TOS_DISABLED_PATTERN =
  /disabled in this account for violation of Terms of Service|antigravity\.google\.com\/appeal|违反服务条款已停用/i
const REGION_UNSUPPORTED_PATTERN =
  /not currently available in your location|location is not eligible|not available in your (?:country|region|location)|not supported in your (?:country|region|location)|unsupported (?:country|region|location)|Detected location:\s*[A-Z]{2}|地区不支持/i
const VERIFICATION_REQUIRED_PATTERN =
  /Verify your account to continue|account verification required|VALIDATION_REQUIRED|需要验证账号/i
const ACCOUNT_INELIGIBLE_PATTERN = /Account ineligible:\s*(.+)|not eligible for Antigravity/i
const OFFICIAL_API_ERROR_PATTERN =
  /(?:PERMISSION_DENIED|FAILED_PRECONDITION|UNAUTHENTICATED|RESOURCE_EXHAUSTED|INVALID_ARGUMENT|ABORTED)\s*\(code\s*\d+\)\s*:\s*(.+)|transport error\s*\([^)]+\)\s*:\s*(.+)|Validation failed:\s*(.+)/i
const OFFICIAL_CLI_ERROR_LINE_PATTERN =
  /^(?:error|fatal|failed|denied|unauthorized|forbidden)\b[:\s-]*(.+)/i
const TRANSIENT_AGY_TRANSPORT_PATTERN =
  /\bEOF\b|TLS handshake timeout|context deadline exceeded|connection reset(?: by peer)?|connection refused|(?:^|[\s:])i\/o timeout|Client\.Timeout|network is unreachable|no such host|http2: client connection (?:lost|closed)|use of closed network connection/i
const REAL_ACCOUNT_STATUS_PATTERN =
  /PERMISSION_DENIED|FAILED_PRECONDITION|UNAUTHENTICATED|RESOURCE_EXHAUSTED|INVALID_ARGUMENT|\bABORTED\b/
const NOISE_LINE_PATTERN =
  /^(?:usage:|try\b|run\b|press\b|opening\b|listening\b|loading\b|starting\b|warning:\s*debugger|node:|at\s+)/i
const LINE_STAMP = /\b[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/
const GLOG_PREFIX_PATTERN = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d+\s+[^\]]+\]\s*/
const MAX_LOG_BYTES = 2_000_000
const MAX_OFFICIAL_MESSAGE_LEN = 280

export const ACCOUNT_BLOCKING_ERROR_KINDS = new Set([
  'tos_disabled',
  'region_unsupported',
  'verification_required',
  'account_ineligible',
  'official_error'
])

/** Account/service blocks that can be detected from agy logs and remembered across idle cache reads. */
export const PERSISTENT_BLOCK_ERROR_KINDS = new Set([
  'tos_disabled',
  'region_unsupported',
  'account_ineligible'
])

/**
 * Blocks that a plain `/usage` quota read cannot clear because `/usage` still returns 200
 * while generation requests are rejected. `region_unsupported` and `account_ineligible` ARE
 * checked during `agy -p /usage` (`eligibility check`), so a successful `/usage` clears them.
 */
export const PROBE_REQUIRED_BLOCK_ERROR_KINDS = new Set(['tos_disabled'])

const NON_FATAL_AICODE_FALLBACK_PATTERN =
  /\baicode_fallback\.go:\d+\]|\baicode_scope\.go:\d+\]|;\s*falling back to [A-Za-z0-9_-]+\s*$|hiding AICode-backed flags on CCPA fallback|Failed to make AI Code FetchLicenses request|AICode request for (?:fetch_config|fetch_licenses) failed\b[\s\S]*falling back to/i

/** True when a log line or diagnostic is a non-fatal AICode shadow/CCPA fallback warning. */
export function isNonFatalAiCodeFallbackText(text) {
  return NON_FATAL_AICODE_FALLBACK_PATTERN.test(String(text ?? ''))
}

/**
 * True for a transport blip (EOF, TLS timeout, connection reset).
 * A real account or API status in the same text still wins.
 */
export function isTransientAgyTransportError(text) {
  const raw = String(text ?? '')
  if (!TRANSIENT_AGY_TRANSPORT_PATTERN.test(raw)) {
    return false
  }
  if (
    TOS_DISABLED_PATTERN.test(raw) ||
    REGION_UNSUPPORTED_PATTERN.test(raw) ||
    VERIFICATION_REQUIRED_PATTERN.test(raw) ||
    ACCOUNT_INELIGIBLE_PATTERN.test(raw) ||
    REAL_ACCOUNT_STATUS_PATTERN.test(raw)
  ) {
    return false
  }
  return true
}

const LOG_AUTH_EMAIL_PATTERN =
  /(?:applyAuthResult:\s*email=|authenticated successfully as\s+)([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i

/** Strip glog framing, duplicated RPC tails, and sensitive paths/emails/tokens before displaying. */
export function sanitizeOfficialErrorText(text, maxLen = MAX_OFFICIAL_MESSAGE_LEN) {
  let clean = String(text ?? '')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(GLOG_PREFIX_PATTERN, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) {
    return ''
  }
  // Remove duplicated "transport error (...): X: PERMISSION_DENIED (code 403): X" wrappers.
  const nestedStatus = /(?:PERMISSION_DENIED|FAILED_PRECONDITION|UNAUTHENTICATED|RESOURCE_EXHAUSTED|INVALID_ARGUMENT)\s*\(code\s*\d+\)\s*:\s*(.+)$/i.exec(
    clean
  )
  if (nestedStatus && nestedStatus[1].trim().length >= 8) {
    clean = nestedStatus[1].trim()
  }
  // Strip trailing noise like "; falling back to CCPA".
  clean = clean.replace(/\);\s*falling back to [A-Za-z0-9_-]+\s*$/i, '').replace(/["']+$/, '').trim()
  // Redact obvious credentials or bearer tokens if an upstream error ever echoes one.
  clean = clean
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [redacted]')
    .replace(/\bya29\.[A-Za-z0-9._-]{12,}/g, '[redacted-token]')
    .replace(/\b1\/\/[A-Za-z0-9._-]{12,}/g, '[redacted-token]')
  if (clean.length > maxLen) {
    clean = `${clean.slice(0, maxLen - 1).trimEnd()}…`
  }
  return clean
}

function formatClassifiedMessage(prefix, rawDetail) {
  const detail = sanitizeOfficialErrorText(rawDetail)
  if (!detail) {
    return prefix
  }
  if (detail.startsWith(prefix)) {
    return detail
  }
  return sanitizeOfficialErrorText(`${prefix}：${detail}`)
}

function extractOfficialDetailFromText(text) {
  const raw = String(text ?? '')
  if (!raw.trim()) {
    return null
  }
  // 1. Check structured JSON error envelopes if stdout/stderr contains JSON.
  const jsonStart = raw.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart))
      if (parsed && typeof parsed === 'object') {
        const candidates = [
          typeof parsed.error === 'string' ? parsed.error : null,
          typeof parsed.error?.message === 'string' ? parsed.error.message : null,
          typeof parsed.message === 'string' ? parsed.message : null,
          typeof parsed.command?.error === 'string' ? parsed.command.error : null,
          typeof parsed.command?.error?.message === 'string' ? parsed.command.error.message : null,
          parsed.status && parsed.status !== 'SUCCESS' && typeof parsed.result === 'string' ? parsed.result : null
        ]
        for (const item of candidates) {
          const clean = sanitizeOfficialErrorText(item)
          if (clean.length >= 4) {
            return clean
          }
        }
      }
    } catch {
      // Not a standalone JSON payload; fall through to line scanning.
    }
  }
  // 2. Scan individual lines for known official error formats first, then concise stderr lines.
  const lines = raw.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.replace(GLOG_PREFIX_PATTERN, '').trim()
    if (!line) continue
    const ineligible = ACCOUNT_INELIGIBLE_PATTERN.exec(line)
    if (ineligible) {
      return sanitizeOfficialErrorText(ineligible[1] || line)
    }
    const apiErr = OFFICIAL_API_ERROR_PATTERN.exec(line)
    if (apiErr) {
      return sanitizeOfficialErrorText(apiErr[1] || apiErr[2] || apiErr[3] || line)
    }
  }
  for (const rawLine of lines) {
    const line = rawLine.replace(GLOG_PREFIX_PATTERN, '').trim()
    if (!line || line.startsWith('{') || line.startsWith('}') || NOISE_LINE_PATTERN.test(line)) {
      continue
    }
    if (OFFICIAL_CLI_ERROR_LINE_PATTERN.test(line)) {
      return sanitizeOfficialErrorText(line)
    }
  }
  return null
}

/**
 * Classify known official agy account errors and fall back to surfacing raw official error text.
 * Returns `{ kind, message, rawMessage }` or `null` when no official error is present.
 */
export function classifyOfficialAgyError(text, options = {}) {
  const blob = String(text ?? '')
  if (!blob.trim()) {
    return null
  }
  if (TOS_DISABLED_PATTERN.test(blob)) {
    return {
      kind: 'tos_disabled',
      message: TOS_DISABLED_MESSAGE,
      rawMessage: sanitizeOfficialErrorText(extractOfficialDetailFromText(blob) ?? blob)
    }
  }
  if (isNonFatalAiCodeFallbackText(blob)) {
    return null
  }
  if (REGION_UNSUPPORTED_PATTERN.test(blob)) {
    const detail = extractOfficialDetailFromText(blob) ?? sanitizeOfficialErrorText(blob)
    return {
      kind: 'region_unsupported',
      message: formatClassifiedMessage(REGION_UNSUPPORTED_MESSAGE, detail),
      rawMessage: sanitizeOfficialErrorText(detail)
    }
  }
  if (VERIFICATION_REQUIRED_PATTERN.test(blob)) {
    const detail = extractOfficialDetailFromText(blob) ?? sanitizeOfficialErrorText(blob)
    return {
      kind: 'verification_required',
      message: formatClassifiedMessage(VERIFICATION_REQUIRED_MESSAGE, detail),
      rawMessage: sanitizeOfficialErrorText(detail)
    }
  }
  if (ACCOUNT_INELIGIBLE_PATTERN.test(blob)) {
    const detail = extractOfficialDetailFromText(blob) ?? sanitizeOfficialErrorText(blob)
    return {
      kind: 'account_ineligible',
      message: formatClassifiedMessage(ACCOUNT_INELIGIBLE_MESSAGE, detail),
      rawMessage: sanitizeOfficialErrorText(detail)
    }
  }
  if (isTransientAgyTransportError(blob)) {
    return null
  }
  const detail = extractOfficialDetailFromText(blob)
  if (detail && !isTransientAgyTransportError(detail)) {
    return {
      kind: 'official_error',
      message: detail,
      rawMessage: detail
    }
  }
  if (options.allowFallbackText === true && !isTransientAgyTransportError(blob)) {
    const fallbackLines = blob
      .split(/\r?\n/)
      .map((line) => line.replace(GLOG_PREFIX_PATTERN, '').trim())
      .filter((line) => line && !line.startsWith('{') && !line.startsWith('}') && !NOISE_LINE_PATTERN.test(line))
    if (fallbackLines.length > 0) {
      const clean = sanitizeOfficialErrorText(fallbackLines[0])
      if (clean.length >= 6 && !isTransientAgyTransportError(clean)) {
        return {
          kind: 'official_error',
          message: clean,
          rawMessage: clean
        }
      }
    }
  }
  return null
}

/** True when a cached or live error represents a known official account-blocking error. */
export function isAccountBlockingError(error) {
  if (!error || typeof error !== 'object') {
    return false
  }
  const kind = typeof error.kind === 'string' ? error.kind : typeof error.code === 'string' ? error.code : ''
  if (ACCOUNT_BLOCKING_ERROR_KINDS.has(kind)) {
    return true
  }
  const message = typeof error.message === 'string' ? error.message : ''
  return (
    TOS_DISABLED_PATTERN.test(message) ||
    REGION_UNSUPPORTED_PATTERN.test(message) ||
    VERIFICATION_REQUIRED_PATTERN.test(message) ||
    ACCOUNT_INELIGIBLE_PATTERN.test(message)
  )
}

/** True when a cached or live error represents an account/service block detected from agy logs or official errors. */
export function isPersistentAccountBlock(error) {
  if (!error || typeof error !== 'object') {
    return false
  }
  const kind = typeof error.kind === 'string' ? error.kind : typeof error.code === 'string' ? error.code : ''
  if (PERSISTENT_BLOCK_ERROR_KINDS.has(kind)) {
    return true
  }
  const message = typeof error.message === 'string' ? error.message : ''
  return (
    TOS_DISABLED_PATTERN.test(message) ||
    REGION_UNSUPPORTED_PATTERN.test(message) ||
    ACCOUNT_INELIGIBLE_PATTERN.test(message)
  )
}

/** True only when a block cannot be disproved by a successful `/usage` read and requires a prompt probe to clear. */
export function requiresProbeToClearBlock(error) {
  if (!error || typeof error !== 'object') {
    return false
  }
  const kind = typeof error.kind === 'string' ? error.kind : typeof error.code === 'string' ? error.code : ''
  if (PROBE_REQUIRED_BLOCK_ERROR_KINDS.has(kind)) {
    return true
  }
  return isTosDisabled(error)
}

/** Extract the authenticated Google account email from an agy CLI/ACP log if present. */
export function extractEmailFromAgyLog(text) {
  const match = LOG_AUTH_EMAIL_PATTERN.exec(String(text ?? ''))
  return match ? match[1].trim().toLowerCase() : null
}

/** agy prints this when Generate is denied. Quota `/usage` can still succeed. */
export function isTosDisabledText(text) {
  return TOS_DISABLED_PATTERN.test(String(text ?? ''))
}

/** Error object from a quota read or a cached lastError. Login failure is not this. */
export function isTosDisabled(error) {
  if (!error || typeof error !== 'object') {
    return false
  }
  const kind = typeof error.kind === 'string' ? error.kind : typeof error.code === 'string' ? error.code : ''
  if (kind === 'tos_disabled') {
    return true
  }
  const message = typeof error.message === 'string' ? error.message : ''
  return isTosDisabledText(`${kind}\n${message}`)
}

export function agyCliLogDir(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli', 'log')
}

function lineTimestampMs(line, year) {
  const match = LINE_STAMP.exec(line)
  if (!match) {
    return null
  }
  const month = Number(match[1])
  const day = Number(match[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null
  }
  const stamp = new Date(year, month - 1, day, Number(match[3]), Number(match[4]), Number(match[5])).getTime()
  return Number.isFinite(stamp) ? stamp : null
}

/** Local timestamp of a glog line such as `E1205 10:43:09.146342`. Year comes from the file name. */
export function tosEventMsFromLine(line, year) {
  if (!isTosDisabledText(line)) {
    return null
  }
  return lineTimestampMs(line, year)
}

/** Latest Terms-of-Service line in one log. File names look like `acp-server-20261205_104303-5437.log`. */
export function latestTosEventMs(fileName, text, fallbackYear = new Date().getFullYear()) {
  const named = /(\d{4})(\d{2})(\d{2})/.exec(String(fileName ?? ''))
  const year = named ? Number(named[1]) : fallbackYear
  let latest = null
  for (const line of String(text ?? '').split(/\n/)) {
    const stamp = tosEventMsFromLine(line, year)
    if (stamp === null) {
      continue
    }
    if (latest === null || stamp > latest) {
      latest = stamp
    }
  }
  return latest
}

/** Latest official account/API error in one agy log file (e.g. Account ineligible, region blocked, verify required, PERMISSION_DENIED). */
export function latestOfficialErrorFromLog(fileName, text, options = {}) {
  const named = /(\d{4})(\d{2})(\d{2})/.exec(String(fileName ?? ''))
  const fallbackYear = options.fallbackYear ?? new Date().getFullYear()
  const year = named ? Number(named[1]) : fallbackYear
  const sinceMs = typeof options.sinceMs === 'number' && Number.isFinite(options.sinceMs) ? options.sinceMs : null
  let best = null
  const priority = {
    tos_disabled: 5,
    region_unsupported: 4,
    verification_required: 4,
    account_ineligible: 3,
    official_error: 1
  }
  for (const line of String(text ?? '').split(/\n/)) {
    // Only inspect warning/error/fatal glog lines or explicit official error markers.
    if (!/^[WEF]\d{4}\s/.test(line) && !ACCOUNT_INELIGIBLE_PATTERN.test(line) && !OFFICIAL_API_ERROR_PATTERN.test(line)) {
      continue
    }
    // Skip routine LLM safety monitor telemetry unless it carries a real account/API block.
    if (/runner\.go:\d+\]\s*Monitor\b/.test(line) && !TOS_DISABLED_PATTERN.test(line) && !VERIFICATION_REQUIRED_PATTERN.test(line)) {
      continue
    }
    // Skip non-fatal AICode shadow/CCPA fallback warnings (account continues working normally via CCPA).
    if (isNonFatalAiCodeFallbackText(line)) {
      continue
    }
    const stamp = lineTimestampMs(line, year)
    if (sinceMs !== null && (stamp === null || stamp < sinceMs)) {
      continue
    }
    const stripped = line.replace(GLOG_PREFIX_PATTERN, '').trim()
    // Ignore transient network handshake / EOF retries so they don't overwrite real account blocks.
    if (isTransientAgyTransportError(stripped)) {
      continue
    }
    const classified = classifyOfficialAgyError(stripped)
    if (!classified) {
      continue
    }
    const score = priority[classified.kind] ?? 0
    if (
      !best ||
      score > best.score ||
      (score === best.score && (stamp ?? 0) >= (best.timestampMs ?? 0))
    ) {
      best = {
        ...classified,
        timestampMs: stamp,
        score
      }
    }
  }
  if (!best) {
    return null
  }
  return {
    kind: best.kind,
    message: best.message,
    rawMessage: best.rawMessage,
    timestampMs: best.timestampMs
  }
}

/**
 * Latest official account/API error written to agy CLI logs at or after `sinceMs`.
 * By default scans `cli-*.log` (or all `*.log` when `filePrefix` is null).
 */
export async function findOfficialErrorSince(dir, sinceMs, options = {}) {
  if (typeof dir !== 'string' || dir.length === 0) {
    return null
  }
  const hasSince = typeof sinceMs === 'number' && Number.isFinite(sinceMs)
  const listDir = options.readdir ?? readdir
  const readText = options.readFile ?? readFile
  const statFile = options.stat ?? stat
  const filePrefix = options.filePrefix === undefined ? 'cli-' : options.filePrefix
  let names
  try {
    names = await listDir(dir)
  } catch {
    return null
  }
  let best = null
  const priority = {
    tos_disabled: 5,
    region_unsupported: 4,
    verification_required: 4,
    account_ineligible: 3,
    official_error: 1
  }
  for (const name of names) {
    if (typeof name !== 'string' || !name.endsWith('.log')) {
      continue
    }
    if (filePrefix && !name.startsWith(filePrefix)) {
      continue
    }
    const filePath = join(dir, name)
    try {
      const info = await statFile(filePath)
      if (hasSince && typeof info.mtimeMs === 'number' && info.mtimeMs < sinceMs - 120_000) {
        continue
      }
      let text = await readText(filePath, 'utf8')
      if (typeof text !== 'string') {
        text = String(text ?? '')
      }
      if (text.length > MAX_LOG_BYTES) {
        text = text.slice(-MAX_LOG_BYTES)
      }
      const found = latestOfficialErrorFromLog(name, text, { sinceMs: hasSince ? sinceMs : null })
      if (!found) {
        continue
      }
      const score = priority[found.kind] ?? 0
      if (
        !best ||
        score > best.score ||
        (score === best.score && (found.timestampMs ?? 0) >= (best.timestampMs ?? 0))
      ) {
        best = { ...found, score }
      }
    } catch {
      // An unreadable log is not evidence.
    }
  }
  if (!best) {
    return null
  }
  return {
    kind: best.kind,
    message: best.message,
    rawMessage: best.rawMessage,
    timestampMs: best.timestampMs
  }
}

/**
 * Latest ToS log timestamp at or after `sinceMs`.
 * Files last written before that window are skipped. Returns null when nothing matches.
 */
export async function findTosDisabledSince(dir, sinceMs, options = {}) {
  if (typeof dir !== 'string' || dir.length === 0 || !Number.isFinite(sinceMs)) {
    return null
  }
  const listDir = options.readdir ?? readdir
  const readText = options.readFile ?? readFile
  const statFile = options.stat ?? stat
  let names
  try {
    names = await listDir(dir)
  } catch {
    return null
  }
  let latest = null
  for (const name of names) {
    if (typeof name !== 'string' || !name.endsWith('.log')) {
      continue
    }
    const filePath = join(dir, name)
    try {
      const info = await statFile(filePath)
      if (typeof info.mtimeMs === 'number' && info.mtimeMs < sinceMs - 120_000) {
        continue
      }
      let text = await readText(filePath, 'utf8')
      if (typeof text !== 'string') {
        text = String(text ?? '')
      }
      if (text.length > MAX_LOG_BYTES) {
        text = text.slice(-MAX_LOG_BYTES)
      }
      const stamp = latestTosEventMs(name, text)
      if (stamp !== null && stamp >= sinceMs && (latest === null || stamp > latest)) {
        latest = stamp
      }
    } catch {
      // An unreadable log is not evidence.
    }
  }
  return latest
}

/**
 * Scan recent agy CLI/ACP logs at or after `sinceMs` for persistent account blocks
 * (`tos_disabled`, `region_unsupported`, `account_ineligible`) and attribute each hit
 * to the authenticated email recorded in that log file when available.
 */
export async function findPersistentAccountBlocksSince(dir, sinceMs, options = {}) {
  const empty = { byEmail: new Map(), unattributed: null }
  if (typeof dir !== 'string' || dir.length === 0 || !Number.isFinite(sinceMs)) {
    return empty
  }
  const listDir = options.readdir ?? readdir
  const readText = options.readFile ?? readFile
  const statFile = options.stat ?? stat
  const maxFiles =
    typeof options.maxFiles === 'number' && Number.isFinite(options.maxFiles) && options.maxFiles > 0
      ? Math.floor(options.maxFiles)
      : 160
  let names
  try {
    names = await listDir(dir)
  } catch {
    return empty
  }
  const logNames = names.filter((name) => typeof name === 'string' && name.endsWith('.log'))
  // Stat candidate logs, skip anything older than sinceMs, and scan newest files first.
  const recentFiles = []
  for (const name of logNames) {
    const filePath = join(dir, name)
    try {
      const info = await statFile(filePath)
      const mtimeMs = typeof info?.mtimeMs === 'number' ? info.mtimeMs : 0
      if (mtimeMs > 0 && mtimeMs < sinceMs - 120_000) {
        continue
      }
      recentFiles.push({ name, filePath, mtimeMs })
    } catch {
      // Ignore unreadable log entries.
    }
  }
  recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  const toScan = recentFiles.slice(0, maxFiles)

  const priority = {
    tos_disabled: 5,
    region_unsupported: 4,
    account_ineligible: 3
  }
  const byEmail = new Map()
  let unattributed = null

  function pickHigher(prev, next) {
    if (!prev) return next
    const prevScore = priority[prev.kind] ?? 0
    const nextScore = priority[next.kind] ?? 0
    if (nextScore > prevScore) return next
    if (nextScore < prevScore) return prev
    return (next.timestampMs ?? 0) >= (prev.timestampMs ?? 0) ? next : prev
  }

  for (const file of toScan) {
    try {
      let text = await readText(file.filePath, 'utf8')
      if (typeof text !== 'string') {
        text = String(text ?? '')
      }
      if (text.length > MAX_LOG_BYTES) {
        text = text.slice(-MAX_LOG_BYTES)
      }
      const found = latestOfficialErrorFromLog(file.name, text, { sinceMs })
      if (!found || !isPersistentAccountBlock(found)) {
        continue
      }
      const email = extractEmailFromAgyLog(text)
      if (email) {
        byEmail.set(email, pickHigher(byEmail.get(email) ?? null, found))
      } else {
        unattributed = pickHigher(unattributed, found)
      }
    } catch {
      // Ignore unreadable log files.
    }
  }
  return { byEmail, unattributed }
}
