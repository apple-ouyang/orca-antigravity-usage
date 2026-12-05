import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const TOS_DISABLED_MESSAGE = '账号因违反服务条款已停用'

const TOS_DISABLED_PATTERN =
  /disabled in this account for violation of Terms of Service|antigravity\.google\.com\/appeal|违反服务条款已停用/i
const LINE_STAMP = /\b[IWEF](\d{2})(\d{2})\s+(\d{2}):(\d{2}):(\d{2})/
const MAX_LOG_BYTES = 2_000_000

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

/** Local timestamp of a glog line such as `E1205 10:43:09.146342`. Year comes from the file name. */
export function tosEventMsFromLine(line, year) {
  if (!isTosDisabledText(line)) {
    return null
  }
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
