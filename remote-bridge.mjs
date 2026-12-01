import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const nacl = require('./vendor/nacl-fast.min.cjs')

export const DEFAULT_REMOTE_PLUGIN_KEYS = ['apple-ouyang.antigravity-usage', 'local.antigravity-usage']
const DEFAULT_RPC_TIMEOUT_MS = 25_000
const ENVIRONMENTS_FILE = 'orca-environments.json'
const ENVIRONMENTS_SIDECAR_FILE = 'orca-environments.sidecar.json'

export function resolveOrcaUserDataDir(env = process.env, home = homedir(), platform = process.platform) {
  if (typeof env?.ORCA_USER_DATA_PATH === 'string' && env.ORCA_USER_DATA_PATH.trim()) {
    return env.ORCA_USER_DATA_PATH.trim()
  }
  if (platform === 'win32') {
    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'orca')
  }
  if (platform === 'linux') {
    const configHome = env?.XDG_CONFIG_HOME || join(home, '.config')
    return join(configHome, 'orca')
  }
  return join(home, 'Library', 'Application Support', 'orca')
}

export function normalizeWsEndpoint(raw) {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed
  }
  if (/^https:\/\//i.test(trimmed)) {
    return `wss://${trimmed.slice('https://'.length)}`
  }
  if (/^http:\/\//i.test(trimmed)) {
    return `ws://${trimmed.slice('http://'.length)}`
  }
  return null
}

function readJsonFileSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function sanitizeEndpointEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return null
  }
  const endpoint = normalizeWsEndpoint(entry.endpoint)
  const deviceToken = typeof entry.deviceToken === 'string' ? entry.deviceToken.trim() : ''
  const publicKeyB64 = typeof entry.publicKeyB64 === 'string' ? entry.publicKeyB64.trim() : ''
  if (!endpoint || !deviceToken || !publicKeyB64) {
    return null
  }
  return {
    id: typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : endpoint,
    label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : endpoint,
    endpoint,
    deviceToken,
    publicKeyB64
  }
}

/**
 * Read saved Remote Orca Servers from `<ORCA_USER_DATA_PATH>/orca-environments.json`.
 * Never log the returned objects directly because each endpoint holds a pairing `deviceToken`.
 */
export function listPairedOrcaServers(options = {}) {
  const userDataDir =
    options.userDataDir ?? resolveOrcaUserDataDir(options.env, options.home, options.platform)
  const store = readJsonFileSafe(join(userDataDir, ENVIRONMENTS_FILE))
  if (!store || !Array.isArray(store.environments)) {
    return []
  }
  const sidecar = readJsonFileSafe(join(userDataDir, ENVIRONMENTS_SIDECAR_FILE))
  const sidecarEntries = sidecar && typeof sidecar.entries === 'object' && sidecar.entries !== null ? sidecar.entries : {}

  const servers = []
  for (const raw of store.environments) {
    if (!raw || typeof raw !== 'object') {
      continue
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!id || !name) {
      continue
    }
    const endpoints = Array.isArray(raw.endpoints)
      ? raw.endpoints.map(sanitizeEndpointEntry).filter(Boolean)
      : []
    if (endpoints.length === 0) {
      continue
    }
    const overlay = sidecarEntries[id] && typeof sidecarEntries[id] === 'object' ? sidecarEntries[id] : null
    const preferredEndpointId =
      (typeof overlay?.preferredEndpointId === 'string' && overlay.preferredEndpointId.trim()) ||
      (typeof raw.preferredEndpointId === 'string' && raw.preferredEndpointId.trim()) ||
      endpoints[0].id
    const lastUsedAt =
      typeof overlay?.lastUsedAt === 'number' && Number.isFinite(overlay.lastUsedAt)
        ? overlay.lastUsedAt
        : typeof raw.lastUsedAt === 'number' && Number.isFinite(raw.lastUsedAt)
          ? raw.lastUsedAt
          : typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
            ? raw.updatedAt
            : 0

    servers.push({
      id,
      name,
      preferredEndpointId,
      lastUsedAt,
      endpoints
    })
  }

  servers.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name))
  return servers
}

export function resolveTargetServer(servers, selector) {
  if (!Array.isArray(servers) || servers.length === 0) {
    return null
  }
  const key = typeof selector === 'string' ? selector.trim() : ''
  if (!key || key === 'auto') {
    return servers[0]
  }
  if (key === 'local') {
    return null
  }
  const byId = servers.find((s) => s.id === key)
  if (byId) {
    return byId
  }
  const lower = key.toLowerCase()
  return servers.find((s) => s.name.toLowerCase() === lower) ?? null
}

function orderedEndpoints(server) {
  if (!server || !Array.isArray(server.endpoints) || server.endpoints.length === 0) {
    return []
  }
  const preferred = server.endpoints.find((ep) => ep.id === server.preferredEndpointId)
  if (!preferred) {
    return server.endpoints
  }
  return [preferred, ...server.endpoints.filter((ep) => ep.id !== preferred.id)]
}

export function encryptE2eeFrame(plaintext, sharedKey) {
  const nonce = nacl.randomBytes(nacl.box.nonceLength)
  const messageBytes = new TextEncoder().encode(plaintext)
  const ciphertext = nacl.box.after(messageBytes, nonce, sharedKey)
  const bundle = new Uint8Array(nonce.length + ciphertext.length)
  bundle.set(nonce)
  bundle.set(ciphertext, nonce.length)
  return Buffer.from(bundle).toString('base64')
}

export function decryptE2eeFrame(encoded, sharedKey) {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    return null
  }
  try {
    const bundle = Uint8Array.from(Buffer.from(encoded, 'base64'))
    if (bundle.length < nacl.box.nonceLength + nacl.box.overheadLength) {
      return null
    }
    const nonce = bundle.slice(0, nacl.box.nonceLength)
    const ciphertext = bundle.slice(nacl.box.nonceLength)
    const opened = nacl.box.open.after(ciphertext, nonce, sharedKey)
    return opened ? new TextDecoder().decode(opened) : null
  } catch {
    return null
  }
}

export function createE2eeSession(serverPublicKeyB64) {
  const peerPublicKey = Uint8Array.from(Buffer.from(serverPublicKeyB64, 'base64'))
  if (peerPublicKey.length !== 32) {
    throw new Error('Invalid remote Orca public key.')
  }
  const keyPair = nacl.box.keyPair()
  const sharedKey = nacl.box.before(peerPublicKey, keyPair.secretKey)
  return {
    publicKeyB64: Buffer.from(keyPair.publicKey).toString('base64'),
    sharedKey
  }
}

function isKeepalivePayload(msg) {
  return Boolean(msg && typeof msg === 'object' && (msg.type === 'keepalive' || msg.keepalive === true))
}

/**
 * Send one E2EE JSON-RPC request to a paired Remote Orca Server over WebSocket.
 */
export async function sendOrcaE2eeRpc({
  endpoint,
  deviceToken,
  publicKeyB64,
  method,
  params,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  WebSocketImpl = globalThis.WebSocket
}) {
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('WebSocket is unavailable in this Node runtime.')
  }
  const wsUrl = normalizeWsEndpoint(endpoint)
  if (!wsUrl) {
    throw new Error('Invalid remote Orca server endpoint.')
  }
  const session = createE2eeSession(publicKeyB64)
  const requestId = randomUUID()

  return new Promise((resolve, reject) => {
    let settled = false
    let stage = 'awaiting_ready'
    let ws = null
    let timer = null

    const finish = (error, value) => {
      if (settled) {
        return
      }
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      try {
        ws?.close()
      } catch {
        // Best-effort close.
      }
      if (error) {
        reject(error)
      } else {
        resolve(value)
      }
    }

    const resetTimer = () => {
      if (timer) {
        clearTimeout(timer)
      }
      timer = setTimeout(() => {
        finish(new Error(`Remote Orca server timed out (${stage}).`))
      }, timeoutMs)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
    }

    resetTimer()
    try {
      ws = new WebSocketImpl(wsUrl)
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)))
      return
    }

    const onOpen = () => {
      try {
        ws.send(JSON.stringify({ type: 'e2ee_hello', publicKeyB64: session.publicKeyB64 }))
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    }

    const onMessage = (event) => {
      const text = typeof event?.data === 'string' ? event.data : String(event?.data ?? '')
      if (stage === 'awaiting_ready') {
        let ready
        try {
          ready = JSON.parse(text)
        } catch {
          finish(new Error('Remote Orca server returned an invalid E2EE handshake frame.'))
          return
        }
        if (ready?.type !== 'e2ee_ready') {
          finish(new Error('Remote Orca server returned an unexpected handshake frame.'))
          return
        }
        stage = 'awaiting_authenticated'
        resetTimer()
        ws.send(
          encryptE2eeFrame(
            JSON.stringify({
              type: 'e2ee_auth',
              deviceToken,
              clientCapabilities: []
            }),
            session.sharedKey
          )
        )
        return
      }

      const plaintext = decryptE2eeFrame(text, session.sharedKey)
      if (plaintext === null) {
        finish(new Error('Remote Orca server returned an undecryptable E2EE frame.'))
        return
      }

      let msg
      try {
        msg = JSON.parse(plaintext)
      } catch {
        finish(new Error('Remote Orca server returned malformed JSON.'))
        return
      }

      if (stage === 'awaiting_authenticated') {
        if (msg?.type === 'e2ee_authenticated') {
          stage = 'ready'
          resetTimer()
          ws.send(
            encryptE2eeFrame(
              JSON.stringify({
                id: requestId,
                deviceToken,
                method,
                params
              }),
              session.sharedKey
            )
          )
          return
        }
        const reason = msg?.error?.message || 'Remote Orca server rejected the pairing token.'
        const err = new Error(reason)
        err.code = msg?.error?.code || 'unauthorized'
        finish(err)
        return
      }

      if (isKeepalivePayload(msg)) {
        resetTimer()
        return
      }

      if (msg?.id !== requestId) {
        return
      }

      if (msg.ok === false) {
        const err = new Error(msg?.error?.message || `Remote RPC ${method} failed.`)
        err.code = msg?.error?.code || 'rpc_error'
        finish(err)
        return
      }

      finish(null, msg.result)
    }

    const onError = (event) => {
      const message =
        (event && typeof event.message === 'string' && event.message) ||
        (event?.error instanceof Error && event.error.message) ||
        'Could not connect to Remote Orca server.'
      const err = new Error(message)
      err.code = 'connect_failed'
      finish(err)
    }

    const onClose = (event) => {
      if (!settled) {
        const reason = typeof event?.reason === 'string' && event.reason.trim() ? `: ${event.reason.trim()}` : ''
        finish(new Error(`Remote Orca connection closed (${event?.code ?? 1006})${reason}`))
      }
    }

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen)
      ws.addEventListener('message', onMessage)
      ws.addEventListener('error', onError)
      ws.addEventListener('close', onClose)
    } else if (typeof ws.on === 'function') {
      ws.on('open', onOpen)
      ws.on('message', (data) => onMessage({ data: typeof data === 'string' ? data : data.toString('utf8') }))
      ws.on('error', onError)
      ws.on('close', (code, reason) => onClose({ code, reason: reason?.toString?.('utf8') ?? '' }))
    }
  })
}

function isPluginNotInstalledError(error) {
  const msg = error instanceof Error ? error.message : String(error ?? '')
  return /is not enabled|not found|unknown plugin|registered no handler/i.test(msg)
}

/**
 * Invoke an action on the Antigravity Usage plugin running on a paired Remote Orca Server.
 * Tries preferred endpoint first, then fallback endpoints, and falls back from installed
 * plugin key to dev plugin key if needed.
 */
export async function invokeRemoteAntigravityAction(server, actionPayload, options = {}) {
  const endpoints = orderedEndpoints(server)
  if (endpoints.length === 0) {
    throw new Error('No reachable endpoints configured for this Remote Orca server.')
  }
  const pluginKeys = options.pluginKeys ?? DEFAULT_REMOTE_PLUGIN_KEYS
  const timeoutMs = options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  const rpcFn = options.sendRpc ?? sendOrcaE2eeRpc
  const WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket

  let lastError = null
  for (const ep of endpoints) {
    let endpointReachable = false
    for (const pluginKey of pluginKeys) {
      try {
        const result = await rpcFn({
          endpoint: ep.endpoint,
          deviceToken: ep.deviceToken,
          publicKeyB64: ep.publicKeyB64,
          method: 'plugins.invokeCommand',
          params: {
            pluginKey,
            commandId: 'refresh',
            args: { remoteRpc: true, ...actionPayload }
          },
          timeoutMs,
          WebSocketImpl
        })
        return result
      } catch (error) {
        lastError = error
        if (isPluginNotInstalledError(error)) {
          endpointReachable = true
          continue
        }
        if (error?.code === 'unauthorized') {
          throw error
        }
        // Connection/network error on this endpoint -> try next endpoint.
        break
      }
    }
    if (endpointReachable) {
      const err = new Error(
        `Remote Orca server "${server.name}" does not have Antigravity Usage enabled (v1.1.0+ required on host).`
      )
      err.code = 'remote_plugin_missing'
      throw err
    }
  }
  throw lastError ?? new Error(`Could not reach Remote Orca server "${server.name}".`)
}
