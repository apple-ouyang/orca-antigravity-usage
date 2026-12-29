import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_PLUGIN_KEY = 'apple-ouyang.antigravity-usage'

export function resolveDefaultPluginDataDir(options = {}) {
  if (typeof options.dataDir === 'string' && options.dataDir.trim()) {
    return options.dataDir.trim()
  }
  const envDir = options.env?.AGY_USAGE_DATA_DIR
  if (typeof envDir === 'string' && envDir.trim()) {
    return envDir.trim()
  }
  const home = options.home ?? homedir()
  const platform = options.platform ?? process.platform
  const pluginKey = options.pluginKey ?? DEFAULT_PLUGIN_KEY
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca', 'plugins-data', pluginKey)
  }
  if (platform === 'win32') {
    const appData = options.env?.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'orca', 'plugins-data', pluginKey)
  }
  const xdgConfig = options.env?.XDG_CONFIG_HOME || join(home, '.config')
  return join(xdgConfig, 'orca', 'plugins-data', pluginKey)
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  if (pid === process.pid) {
    return true
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && error.code === 'EPERM') {
      return true
    }
    return false
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function tryReapStaleLock(lockDir, nowMs, staleMs) {
  let lockStat = null
  try {
    lockStat = await stat(lockDir)
  } catch {
    return false
  }
  const dirAgeMs = Math.max(0, nowMs - lockStat.mtimeMs)
  let owner = null
  try {
    const raw = await readFile(join(lockDir, 'owner.json'), 'utf8')
    owner = JSON.parse(raw)
  } catch {
    owner = null
  }
  const hasOwnerPid = owner && typeof owner.pid === 'number' && Number.isInteger(owner.pid) && owner.pid > 0
  if (hasOwnerPid) {
    if (isPidAlive(owner.pid)) {
      // Never steal a lock while the recorded holder PID is still alive, unless an extreme
      // hard ceiling (120s) is exceeded (e.g. wedged process).
      const acquiredAt = typeof owner.acquiredAt === 'number' && Number.isFinite(owner.acquiredAt) ? owner.acquiredAt : null
      const ageMs = acquiredAt !== null ? Math.max(0, nowMs - acquiredAt) : dirAgeMs
      if (ageMs < Math.max(staleMs * 8, 120_000)) {
        return false
      }
    } else if (dirAgeMs < 500) {
      return false
    }
  } else {
    // No owner.json yet: give the creator at least 3s (or staleMs) to finish writing owner.json
    // after mkdir() before considering it an orphaned directory.
    if (dirAgeMs < Math.min(staleMs, 3_000)) {
      return false
    }
  }
  const trashDir = `${lockDir}.stale.${process.pid}.${randomUUID()}`
  try {
    await rename(lockDir, trashDir)
    await rm(trashDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * Cross-process cooperative directory lock around `storage.json` read-modify-write cycles.
 * When `storagePath` is falsy (e.g. in-memory unit tests), runs `fn()` directly.
 */
export async function withStorageLock(storagePath, fn, options = {}) {
  if (typeof storagePath !== 'string' || !storagePath.trim()) {
    return await fn()
  }
  const lockDir = `${storagePath}.lock`
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 8_000
  const staleMs = typeof options.staleMs === 'number' && options.staleMs > 0 ? options.staleMs : 15_000
  await mkdir(dirname(storagePath), { recursive: true })
  const token = `${process.pid}:${Date.now()}:${randomUUID()}`
  const ownerPath = join(lockDir, 'owner.json')
  const deadline = Date.now() + timeoutMs
  let acquired = false

  while (!acquired) {
    try {
      await mkdir(lockDir)
      await writeFile(
        ownerPath,
        JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() }),
        { mode: 0o600 }
      )
      acquired = true
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        throw error
      }
      const nowMs = Date.now()
      const reaped = await tryReapStaleLock(lockDir, nowMs, staleMs)
      if (reaped) {
        continue
      }
      if (nowMs >= deadline) {
        const timeoutErr = new Error(`Timed out acquiring storage lock after ${timeoutMs}ms: ${lockDir}`)
        timeoutErr.code = 'storage_lock_timeout'
        throw timeoutErr
      }
      const jitter = 10 + Math.floor(Math.random() * 22)
      await sleepMs(jitter)
    }
  }

  try {
    return await fn()
  } finally {
    try {
      const raw = await readFile(ownerPath, 'utf8')
      const owner = JSON.parse(raw)
      if (owner?.token === token) {
        await rm(lockDir, { recursive: true, force: true })
      }
    } catch {
      // If owner.json disappeared or lock was already reaped, do not delete another holder's lock.
    }
  }
}

export async function writeJsonAtomic(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID()}`
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}
