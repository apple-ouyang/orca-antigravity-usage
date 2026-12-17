import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_PROFILE_ID = 'local-default'
const SETTINGS_DOMAIN = 'settings'

export function parsePausedAntigravityIdsFromSettings(settings) {
  const raw = settings && typeof settings === 'object' ? settings.pausedAccounts : null
  const ids = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.antigravity : null
  if (!Array.isArray(ids)) {
    return []
  }
  return [...new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()))]
}

export function parseOrcaActiveProfileId(indexPayload) {
  const root =
    indexPayload && typeof indexPayload === 'object' && !Array.isArray(indexPayload) ? indexPayload : null
  const active = typeof root?.activeProfileId === 'string' ? root.activeProfileId.trim() : ''
  if (active) {
    return active
  }
  const first = Array.isArray(root?.profiles) ? root.profiles.find((row) => row && typeof row.id === 'string' && row.id.trim()) : null
  return first?.id.trim() || DEFAULT_PROFILE_ID
}

export function collectStalePluginAccountIds({ liveAccountIds = [], extraAccountIds = [], cachedIds = [] } = {}) {
  const live = new Set(
    (Array.isArray(liveAccountIds) ? liveAccountIds : []).filter((id) => typeof id === 'string' && id.trim().length > 0)
  )
  if (live.size === 0) {
    return []
  }
  const extra = new Set(
    (Array.isArray(extraAccountIds) ? extraAccountIds : []).filter((id) => typeof id === 'string' && id.trim().length > 0)
  )
  const stale = []
  const seen = new Set()
  for (const raw of Array.isArray(cachedIds) ? cachedIds : []) {
    if (typeof raw !== 'string' || !raw.trim()) {
      continue
    }
    const id = raw.trim()
    if (id === 'current' || live.has(id) || extra.has(id) || seen.has(id)) {
      continue
    }
    seen.add(id)
    stale.push(id)
  }
  return stale
}

export function resolveOrcaUserDataDir(options = {}) {
  if (typeof options.userDataDir === 'string' && options.userDataDir.trim()) {
    return options.userDataDir.trim()
  }
  const env = options.env ?? process.env
  const fromEnv = typeof env?.ORCA_USER_DATA === 'string' ? env.ORCA_USER_DATA.trim() : ''
  if (fromEnv) {
    return fromEnv
  }
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const candidates =
    platform === 'darwin'
      ? [join(home, 'Library', 'Application Support', 'Orca'), join(home, 'Library', 'Application Support', 'orca')]
      : platform === 'win32'
        ? [join(env?.APPDATA || join(home, 'AppData', 'Roaming'), 'Orca')]
        : [join(home, '.config', 'Orca'), join(home, '.config', 'orca')]
  for (const dir of candidates) {
    if (existsSync(dir)) {
      return dir
    }
  }
  return candidates[0]
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function readPausedIdsFromNodeSqlite(dbPath) {
  let db
  try {
    const sqlite = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null
    const DatabaseSync = sqlite?.DatabaseSync
    if (typeof DatabaseSync !== 'function') {
      return null
    }
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?').get(SETTINGS_DOMAIN)
    const payload = typeof row?.payload === 'string' ? row.payload : null
    if (!payload) {
      return []
    }
    return parsePausedAntigravityIdsFromSettings(JSON.parse(payload))
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}

function readPausedIdsFromSqliteCli(dbPath) {
  try {
    const stdout = execFileSync(
      'sqlite3',
      ['-readonly', dbPath, `SELECT payload FROM profile_state_documents WHERE domain='${SETTINGS_DOMAIN}';`],
      {
        encoding: 'utf8',
        timeout: 4_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      }
    )
    const payload = typeof stdout === 'string' ? stdout.trim() : ''
    if (!payload) {
      return []
    }
    return parsePausedAntigravityIdsFromSettings(JSON.parse(payload))
  } catch {
    return null
  }
}

export function readOrcaPausedAntigravityIds(options = {}) {
  const userDataDir = resolveOrcaUserDataDir(options)
  const index = readJsonFile(join(userDataDir, 'orca-profile-index.json'))
  const profileId = parseOrcaActiveProfileId(index)
  const profileDir = join(userDataDir, 'profiles', profileId)
  const dbPath = join(profileDir, 'profile-state.db')
  if (existsSync(dbPath)) {
    const fromDb = readPausedIdsFromNodeSqlite(dbPath) ?? readPausedIdsFromSqliteCli(dbPath)
    if (fromDb) {
      return fromDb
    }
    return []
  }
  const dataFile = readJsonFile(join(profileDir, 'orca-data.json'))
  if (dataFile && typeof dataFile === 'object') {
    return parsePausedAntigravityIdsFromSettings(dataFile.settings)
  }
  return []
}
