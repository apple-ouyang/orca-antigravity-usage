import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyCliLogDir, findOfficialErrorSince } from './tos-disabled.mjs'

export const MAX_CREDENTIAL_BYTES = 64 * 1024
export const KEYCHAIN_SERVICE = 'gemini'
export const KEYCHAIN_ACCOUNT = 'antigravity'
export const KEYCHAIN_UNIFIED_ACCOUNT = 'antigravity-unified'
export const SANDBOX_SSH_CONNECTION = '127.0.0.1 1 127.0.0.1 22'
const OAUTH_URL_PATTERN = /https:\/\/accounts\.google\.com\/o\/oauth2\/[^\s"'<>]+/
const AUTH_START_TIMEOUT_MS = 18_000
const AUTH_SUBMIT_TIMEOUT_MS = 35_000
const AUTH_SESSION_TTL_MS = 120_000
const SANDBOX_FETCH_TIMEOUT_MS = 25_000
const MAX_OUTPUT_BYTES = 512 * 1024

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function makeCredentialError(kind, message) {
  const error = new Error(message)
  error.kind = kind
  return error
}

function decodeUtf8Strict(bytes) {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw makeCredentialError('invalid_credential', 'Antigravity 凭证编码无效')
  }
  return text
}

/** Decode go-keyring prefixes used by agy when storing tokens in macOS Keychain. */
export function decodeKeychainCredentialValue(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_CREDENTIAL_BYTES) {
    throw makeCredentialError('invalid_credential', 'Antigravity 凭证格式无效')
  }
  const trimmed = value.trim()
  if (trimmed.startsWith('go-keyring-base64:')) {
    const encoded = trimmed.slice('go-keyring-base64:'.length)
    const bytes = Buffer.from(encoded, 'base64')
    if (!encoded || bytes.toString('base64') !== encoded) {
      throw makeCredentialError('invalid_credential', 'Antigravity 钥匙串 base64 凭证无效')
    }
    return decodeUtf8Strict(bytes)
  }
  if (trimmed.startsWith('go-keyring-encoded:')) {
    const encoded = trimmed.slice('go-keyring-encoded:'.length)
    if (!/^(?:[\da-f]{2})+$/i.test(encoded)) {
      throw makeCredentialError('invalid_credential', 'Antigravity 钥匙串 hex 凭证无效')
    }
    return decodeUtf8Strict(Buffer.from(encoded, 'hex'))
  }
  return trimmed
}

function readJwtIdentity(idToken) {
  if (typeof idToken !== 'string') {
    return { email: null, subject: null }
  }
  const parts = idToken.split('.')
  if (parts.length !== 3 || !/^[\w-]+$/.test(parts[1])) {
    return { email: null, subject: null }
  }
  try {
    const claims = JSON.parse(decodeUtf8Strict(Buffer.from(parts[1], 'base64url')))
    if (!isRecord(claims)) {
      return { email: null, subject: null }
    }
    const iss = String(claims.iss ?? '')
    if (iss && !['accounts.google.com', 'https://accounts.google.com'].includes(iss)) {
      return { email: null, subject: null }
    }
    const subject = typeof claims.sub === 'string' && claims.sub.trim() ? claims.sub.trim() : null
    const email =
      claims.email_verified !== false && typeof claims.email === 'string' && claims.email.includes('@')
        ? claims.email.trim()
        : null
    return { email, subject }
  } catch {
    return { email: null, subject: null }
  }
}

/** Validate and inspect an agy native OAuth token JSON blob without exposing secrets. */
export function parseNativeCredential(contents) {
  if (typeof contents !== 'string' || Buffer.byteLength(contents) > MAX_CREDENTIAL_BYTES) {
    throw makeCredentialError('invalid_credential', 'Antigravity 凭证内容无效')
  }
  let parsed
  try {
    parsed = JSON.parse(contents)
  } catch {
    throw makeCredentialError('invalid_credential', 'Antigravity 凭证不是合法 JSON')
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.auth_method !== 'string' ||
    !parsed.auth_method.trim() ||
    !isRecord(parsed.token) ||
    typeof parsed.token.access_token !== 'string' ||
    !parsed.token.access_token.trim()
  ) {
    throw makeCredentialError('invalid_credential', 'Antigravity 凭证缺少必填字段')
  }
  const jwt = readJwtIdentity(parsed.id_token ?? parsed.token.id_token)
  const topEmail =
    typeof parsed.id_token_email === 'string' && parsed.id_token_email.includes('@')
      ? parsed.id_token_email.trim()
      : null
  return {
    contents,
    authMethod: parsed.auth_method.trim(),
    email: topEmail ?? jwt.email,
    subject: jwt.subject,
    unified: parsed.unified === true
  }
}

export function isUnifiedLoginEnabled(env = process.env) {
  const raw = typeof env?.AGY_UNIFIED_LOGIN === 'string' ? env.AGY_UNIFIED_LOGIN.trim().toLowerCase() : ''
  return raw === '' || raw === '1' || raw === 'true' || raw === 'on'
}

async function defaultFileExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export function isFileStorageHost(env = process.env) {
  return ['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'WSL_DISTRO_NAME', 'WSL_INTEROP'].some((key) =>
    Boolean(env[key])
  )
}

function runSecurityFind(service = KEYCHAIN_SERVICE, account = KEYCHAIN_ACCOUNT) {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      {
        timeout: 5_000,
        maxBuffer: MAX_CREDENTIAL_BYTES,
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          if (error.code === 44) {
            resolve(null)
            return
          }
          reject(makeCredentialError('keychain_error', '无法读取 macOS 钥匙串中的 Antigravity 登录凭证'))
          return
        }
        resolve(typeof stdout === 'string' ? stdout : '')
      }
    )
  })
}

export async function readNativeHostCredential(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? (typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : homedir())
  const cliDir = join(home, '.gemini', 'antigravity-cli')
  const legacyFilePath = join(cliDir, 'antigravity-oauth-token')
  const unifiedFilePath = join(cliDir, 'antigravity-oauth-token-unified')
  const nativeUnifiedMarkerPath = join(home, '.gemini', 'antigravity-unified-session')
  const fileUnifiedMarkerPath = join(cliDir, 'antigravity-oauth-token-unified-session')
  const readTextFile = options.readTextFile ?? ((path) => readFile(path, 'utf8'))
  const fileExists = options.fileExists ?? defaultFileExists
  const readKeychain = options.readKeychain ?? runSecurityFind
  const unifiedEnabled = isUnifiedLoginEnabled(env)

  const readFileCandidate = async (path) => {
    try {
      const raw = await readTextFile(path)
      return parseNativeCredential(raw)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return null
      }
      throw makeCredentialError('credential_read_error', '无法读取本地 Antigravity 凭证文件')
    }
  }

  if (platform === 'darwin' && !isFileStorageHost(env)) {
    const unifiedActive = unifiedEnabled && (await fileExists(nativeUnifiedMarkerPath))
    if (unifiedActive) {
      const rawUnifiedKeychain = await readKeychain(KEYCHAIN_SERVICE, KEYCHAIN_UNIFIED_ACCOUNT)
      if (typeof rawUnifiedKeychain === 'string' && rawUnifiedKeychain.trim().length > 0) {
        return parseNativeCredential(decodeKeychainCredentialValue(rawUnifiedKeychain))
      }
      const unifiedFileCred = await readFileCandidate(unifiedFilePath)
      if (unifiedFileCred) {
        return unifiedFileCred
      }
    }
    const rawKeychain = await readKeychain(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
    if (typeof rawKeychain === 'string' && rawKeychain.trim().length > 0) {
      return parseNativeCredential(decodeKeychainCredentialValue(rawKeychain))
    }
    return readFileCandidate(legacyFilePath)
  }

  const fileUnifiedActive = unifiedEnabled && (await fileExists(fileUnifiedMarkerPath))
  if (fileUnifiedActive) {
    const unifiedFileCred = await readFileCandidate(unifiedFilePath)
    if (unifiedFileCred) {
      return unifiedFileCred
    }
  }
  return readFileCandidate(legacyFilePath)
}

export function extractAuthorizationCode(rawInput) {
  const trimmed = String(rawInput ?? '').trim()
  if (!trimmed) {
    return null
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const code = parsed.searchParams.get('code')?.trim()
      return code && !/[\r\n]/.test(code) ? code : null
    } catch {
      return null
    }
  }
  if (trimmed.includes('code=')) {
    const query = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed.slice(trimmed.indexOf('code='))
    const params = new URLSearchParams(query)
    const code = params.get('code')?.trim()
    if (code && !/[\r\n]/.test(code)) {
      return code
    }
  }
  if (/[\r\n]/.test(trimmed) || trimmed.length > 2048) {
    return null
  }
  return trimmed
}

export function isSafeGoogleAuthUrl(url) {
  if (typeof url !== 'string' || url.length > 4096) {
    return false
  }
  try {
    const parsed = new URL(url)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'accounts.google.com' &&
      parsed.pathname.startsWith('/o/oauth2/')
    )
  } catch {
    return false
  }
}

export function openAuthUrlInBrowser(url, options = {}) {
  if (!isSafeGoogleAuthUrl(url)) {
    return Promise.reject(makeCredentialError('invalid_url', '只允许打开 Google 官方 OAuth 登录链接'))
  }
  const opener = options.openUrl
  if (opener) {
    return Promise.resolve(opener(url))
  }
  const command = process.platform === 'darwin' ? '/usr/bin/open' : process.platform === 'linux' ? 'xdg-open' : null
  if (!command) {
    return Promise.reject(makeCredentialError('unsupported_platform', '当前平台请手动复制链接到浏览器打开'))
  }
  return new Promise((resolve, reject) => {
    execFile(command, [url], { timeout: 5_000, windowsHide: true }, (error) => {
      if (error) {
        reject(makeCredentialError('open_failed', '无法自动打开浏览器，请复制链接手动打开'))
        return
      }
      resolve()
    })
  })
}

export function buildSandboxEnv(baseEnv, tmpHome) {
  const env = { ...baseEnv }
  env.HOME = tmpHome
  env.SSH_CONNECTION = SANDBOX_SSH_CONNECTION
  delete env.XDG_CONFIG_HOME
  delete env.XDG_CACHE_HOME
  delete env.AGY_UNIFIED_LOGIN
  return env
}

export function sandboxTokenPath(tmpHome, options = {}) {
  const fileName = options.unified === true ? 'antigravity-oauth-token-unified' : 'antigravity-oauth-token'
  return join(tmpHome, '.gemini', 'antigravity-cli', fileName)
}

export function sandboxUnifiedSessionPath(tmpHome) {
  return join(tmpHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session')
}

async function prepareSandboxHome(prefix, credentialContents = null) {
  const tmpHome = await mkdtemp(join(tmpdir(), prefix))
  await chmod(tmpHome, 0o700).catch(() => {})
  let unified = false
  if (credentialContents !== null) {
    const parsed = parseNativeCredential(credentialContents)
    unified = parsed.unified === true
    const configDir = join(tmpHome, '.gemini', 'antigravity-cli')
    await mkdir(configDir, { recursive: true, mode: 0o700 })
    const tokenFile = sandboxTokenPath(tmpHome, { unified })
    await writeFile(tokenFile, credentialContents, { encoding: 'utf8', mode: 0o600 })
    await chmod(tokenFile, 0o600).catch(() => {})
    if (unified) {
      const markerFile = sandboxUnifiedSessionPath(tmpHome)
      await writeFile(markerFile, '', { encoding: 'utf8', mode: 0o600 })
      await chmod(markerFile, 0o600).catch(() => {})
    }
  }
  return { tmpHome, unified }
}

async function readSandboxTokenIfValid(tmpHome, options = {}) {
  const preferUnified =
    typeof options.unified === 'boolean'
      ? options.unified
      : await defaultFileExists(sandboxUnifiedSessionPath(tmpHome))
  const candidates = preferUnified
    ? [sandboxTokenPath(tmpHome, { unified: true }), sandboxTokenPath(tmpHome, { unified: false })]
    : [sandboxTokenPath(tmpHome, { unified: false }), sandboxTokenPath(tmpHome, { unified: true })]
  for (const path of candidates) {
    try {
      const text = await readFile(path, 'utf8')
      return parseNativeCredential(text)
    } catch {
      // Try next slot.
    }
  }
  return null
}

const USAGE_SANDBOX_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s']

/** Run one agy command inside an isolated temp HOME with file-backed OAuth credentials. */
export async function runAgyInSandbox({
  bin,
  credentialContents,
  env,
  args,
  proxySource = 'env',
  exec = execFile,
  timeoutMs = SANDBOX_FETCH_TIMEOUT_MS
}) {
  parseNativeCredential(credentialContents)
  const { tmpHome, unified } = await prepareSandboxHome('agy-quota-', credentialContents)
  const sandboxEnv = buildSandboxEnv(env, tmpHome)
  try {
    const output = await new Promise((resolve, reject) => {
      exec(
        bin,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          cwd: tmpHome,
          env: sandboxEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        },
        (error, stdout, stderr) => {
          const out = stdout ?? ''
          const errText = stderr ?? ''
          if (error && out.trim().length === 0 && (error.killed || error.code === 'ENOENT' || errText.trim().length === 0)) {
            const wrapped = new Error(error.killed ? 'agy timed out' : error.message)
            wrapped.kind = error.killed ? 'timeout' : 'spawn'
            wrapped.proxySource = proxySource
            reject(wrapped)
            return
          }
          resolve({ stdout: out, stderr: errText })
        }
      )
    })
    const after = await readSandboxTokenIfValid(tmpHome, { unified })
    const refreshedCredential = after && after.contents !== credentialContents ? after.contents : null
    const logDiagnostic = await findOfficialErrorSince(agyCliLogDir(tmpHome), null, { filePrefix: null }).catch(() => null)
    return { ...output, refreshedCredential, logDiagnostic }
  } finally {
    await rm(tmpHome, { recursive: true, force: true }).catch(() => {})
  }
}

/** Run `agy -p /usage` inside an isolated temp HOME with file-backed OAuth credentials. */
export async function runAgyQuotaInSandbox(options) {
  return runAgyInSandbox({ ...options, args: options.args ?? USAGE_SANDBOX_ARGS })
}

/** Interactive OAuth login manager running an isolated `agy` process without touching Keychain. */
export function createInteractiveAuthManager(options = {}) {
  const spawnProcess = options.spawn ?? spawn
  const now = options.now ?? (() => Date.now())
  const startTimeoutMs = options.startTimeoutMs ?? AUTH_START_TIMEOUT_MS
  const submitTimeoutMs = options.submitTimeoutMs ?? AUTH_SUBMIT_TIMEOUT_MS
  const sessionTtlMs = options.sessionTtlMs ?? AUTH_SESSION_TTL_MS
  let current = null

  async function cleanupSession(session) {
    if (!session || session.cleaned) {
      return
    }
    session.cleaned = true
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer)
      session.ttlTimer = null
    }
    if (current && current.sessionId === session.sessionId) {
      current = null
    }
    if (session.child && !session.exited) {
      try {
        session.child.kill('SIGTERM')
      } catch {
        // Ignore already-exited processes.
      }
    }
    if (session.tmpHome) {
      await rm(session.tmpHome, { recursive: true, force: true }).catch(() => {})
    }
  }

  async function start({ bin, env, targetAccountId = null, targetLabel = null }) {
    if (current) {
      await cleanupSession(current)
    }
    const { tmpHome } = await prepareSandboxHome('agy-auth-', null)
    const sandboxEnv = buildSandboxEnv(env, tmpHome)
    const child = spawnProcess(bin, ['-p', '/usage', '--output-format', 'json', '--print-timeout', '90s'], {
      cwd: tmpHome,
      env: sandboxEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const session = {
      sessionId: randomUUID(),
      tmpHome,
      child,
      targetAccountId,
      targetLabel,
      authUrl: null,
      stdout: '',
      stderr: '',
      exited: false,
      exitCode: null,
      cleaned: false,
      ttlTimer: null,
      expiresAt: new Date(now() + sessionTtlMs).toISOString(),
      exitListeners: []
    }
    current = session

    const notifyExit = () => {
      const listeners = session.exitListeners.splice(0, session.exitListeners.length)
      for (const listener of listeners) {
        listener()
      }
    }

    child.on('exit', (code) => {
      session.exited = true
      session.exitCode = code
      notifyExit()
    })
    child.on('error', () => {
      session.exited = true
      notifyExit()
    })

    const authUrl = await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const inspectChunk = () => {
        const match = OAUTH_URL_PATTERN.exec(`${session.stdout}\n${session.stderr}`)
        if (match && isSafeGoogleAuthUrl(match[0])) {
          finish(resolve, match[0])
        }
      }
      const timer = setTimeout(() => {
        finish(reject, makeCredentialError('auth_start_timeout', '启动 agy 登录超时，请检查代理后重试'))
      }, startTimeoutMs)
      if (typeof timer.unref === 'function') {
        timer.unref()
      }
      child.stdout?.on('data', (chunk) => {
        session.stdout += String(chunk)
        inspectChunk()
      })
      child.stderr?.on('data', (chunk) => {
        session.stderr += String(chunk)
        inspectChunk()
      })
      session.exitListeners.push(() => {
        inspectChunk()
        finish(reject, makeCredentialError('auth_exited', 'agy 在输出登录链接前已退出'))
      })
    }).catch(async (error) => {
      await cleanupSession(session)
      throw error
    })

    session.authUrl = authUrl
    session.ttlTimer = setTimeout(() => {
      void cleanupSession(session)
    }, sessionTtlMs)
    if (typeof session.ttlTimer.unref === 'function') {
      session.ttlTimer.unref()
    }
    return getPublicSession()
  }

  async function submit(sessionId, rawCode) {
    if (!current || (sessionId && current.sessionId !== sessionId)) {
      throw makeCredentialError('auth_no_session', '登录会话已过期或不存在，请重新点「授权」')
    }
    const code = extractAuthorizationCode(rawCode)
    if (!code) {
      throw makeCredentialError('invalid_code', '请粘贴有效的 Google 授权码或回调链接')
    }
    const session = current
    try {
      if (!session.exited && session.child.stdin && !session.child.stdin.destroyed) {
        session.child.stdin.write(`${code}\n`)
        session.child.stdin.end()
      }
      await new Promise((resolve, reject) => {
        if (session.exited) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          reject(makeCredentialError('auth_submit_timeout', '等待 Google 校验授权码超时，请重新授权'))
        }, submitTimeoutMs)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }
        session.exitListeners.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
      const credential = await readSandboxTokenIfValid(session.tmpHome)
      if (!credential) {
        throw makeCredentialError('auth_failed', '授权未完成或授权码无效，未生成有效凭证')
      }
      return {
        credential,
        stdout: session.stdout,
        stderr: session.stderr,
        targetAccountId: session.targetAccountId
      }
    } finally {
      await cleanupSession(session)
    }
  }

  async function cancel(sessionId = null) {
    if (!current) {
      return false
    }
    if (sessionId && current.sessionId !== sessionId) {
      return false
    }
    await cleanupSession(current)
    return true
  }

  function getPublicSession() {
    if (!current || !current.authUrl) {
      return null
    }
    return {
      sessionId: current.sessionId,
      authUrl: current.authUrl,
      targetAccountId: current.targetAccountId,
      targetLabel: current.targetLabel,
      expiresAt: current.expiresAt
    }
  }

  function dispose() {
    if (current) {
      void cleanupSession(current)
    }
  }

  return { start, submit, cancel, getPublicSession, dispose }
}

/** Run `orca account select --agent antigravity --account <id> --json`. */
export function selectOrcaAntigravityAccount(accountId, options = {}) {
  if (typeof accountId !== 'string' || !accountId.trim()) {
    return Promise.reject(makeCredentialError('invalid_account', '无效的账号 ID'))
  }
  const env = options.env ?? process.env
  const exec = options.exec ?? execFile
  return new Promise((resolve, reject) => {
    exec(
      'orca',
      ['account', 'select', '--agent', 'antigravity', '--account', accountId, '--json'],
      {
        timeout: 12_000,
        maxBuffer: 256 * 1024,
        cwd: tmpdir(),
        env,
        windowsHide: true
      },
      (error, stdout) => {
        if (error) {
          reject(makeCredentialError('orca_select_failed', '切换 Orca Antigravity 账号失败'))
          return
        }
        try {
          resolve(JSON.parse(stdout ?? '{}'))
        } catch {
          resolve({ ok: true })
        }
      }
    )
  })
}
