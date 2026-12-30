import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import activate, {
  STORAGE_CACHE_KEY,
  agyCandidates,
  attachQuotaToAccounts,
  computeQuotaTone,
  createAgyQuotaController,
  deactivate,
  envForAgy,
  findAgyBinary,
  formatLocalTime,
  formatResetCaption,
  formatResetPassedCaption,
  formatResetRelative,
  formatStatusBarState,
  formatTimeAgo,
  formatUpdatedSummary,
  inspectRosterDrift,
  isAuthUnusable,
  parseAgyUsageOutput,
  parseAntigravityAccountList,
  readAgyQuota,
  resetInstant,
  secretKeyForAccount
} from './index.mjs'
import {
  createInteractiveAuthManager,
  decodeKeychainCredentialValue,
  extractAuthorizationCode,
  isSafeGoogleAuthUrl,
  parseNativeCredential,
  sandboxTokenPath
} from './credentials.mjs'
import {
  DEFAULT_SUBSCRIPTION_CSV_PATH,
  expandCsvPath,
  loadSubscriptionLedger,
  normalizePlanLabel,
  parseExpiryDate,
  parseSubscriptionLedgerCsv
} from './subscriptions.mjs'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const JSON_FIXTURE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: 'ignored',
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.94, reset_time: '2026-12-05T07:14:10Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: '2026-11-28T12:14:10Z' },
            { id: 'gemini-extra', window: 'weekly', remaining_fraction: 0, disabled: true }
          ]
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.98, reset_time: '2026-12-05T07:48:41Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 0.96, reset_time: '2026-11-28T12:48:41Z' }
          ]
        }
      ]
    }
  }
})

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeCredJson({ email, subject, accessToken = 'ya29.test-token', refreshToken = '1//test-refresh' }) {
  const payload = {
    auth_method: 'oauth-personal',
    id_token_email: email,
    token: {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      ...(subject ? { id_token: makeJwt({ iss: 'https://accounts.google.com', sub: subject, email, email_verified: true }) } : {})
    }
  }
  return JSON.stringify(payload)
}

function createFakeOrca(settings = {}, backing = {}) {
  const statusUpdates = []
  const notifications = []
  const logs = []
  const commands = new Map()
  const panelHandlers = new Map()
  const storage = backing.storage ?? new Map()
  const secrets = backing.secrets ?? new Map()
  const posted = []
  const orca = {
    statusUpdates,
    notifications,
    logs,
    storage,
    secrets,
    posted,
    commandHandlers: commands,
    panelHandlers,
    commandsApi: {
      register(id, handler) {
        commands.set(id, handler)
        return { dispose: () => commands.delete(id) }
      }
    },
    panels: {
      handle(name, handler) {
        panelHandlers.set(name, handler)
        return { dispose: () => panelHandlers.delete(name) }
      },
      post(event, payload) {
        posted.push({ event, payload })
      }
    },
    settings: { onDidChange() { return { dispose() {} } } },
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings: { ...settings } }
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { delivered: true }
        }
        if (method === 'storage.get') {
          return { value: storage.has(params.key) ? structuredClone(storage.get(params.key)) : null }
        }
        if (method === 'storage.set') {
          storage.set(params.key, structuredClone(params.value))
          return { ok: true }
        }
        if (method === 'storage.delete') {
          storage.delete(params.key)
          return { ok: true }
        }
        if (method === 'secrets.get') {
          return { value: secrets.has(params.key) ? secrets.get(params.key) : null }
        }
        if (method === 'secrets.set') {
          secrets.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'secrets.delete') {
          secrets.delete(params.key)
          return { ok: true }
        }
        throw new Error(`unexpected host call: ${method}`)
      }
    },
    log(message) {
      logs.push(String(message))
    }
  }
  orca.commands = orca.commandsApi
  return orca
}

test('parses the json envelope into used percents and skips disabled buckets', () => {
  const parsed = parseAgyUsageOutput(JSON_FIXTURE)
  assert.equal(parsed.kind, 'ok')
  assert.deepEqual(
    parsed.windows.map((window) => [window.id, window.usedPct, window.summary]),
    [
      ['gemini-weekly', 6, false],
      ['gemini-5h', 15, true],
      ['3p-weekly', 2, false],
      ['3p-5h', 4, true]
    ]
  )
})

test('falls back to tab-separated remaining percents', () => {
  const stdout = [
    'Gemini Models\tFive Hour Limit Remaining\t85%\t2026-11-28T12:14:10Z',
    'Claude and GPT models\tWeekly Limit Remaining\t98%\t2026-12-05T07:48:41Z',
    'noise'
  ].join('\n')
  const parsed = parseAgyUsageOutput(stdout)
  assert.equal(parsed.kind, 'ok')
  assert.equal(parsed.windows[0].groupShort, 'Gm')
  assert.equal(parsed.windows[0].usedPct, 15)
  assert.equal(parsed.windows[0].window, '5h')
  assert.equal(parsed.windows[1].groupShort, '3p')
  assert.equal(parsed.windows[1].usedPct, 2)
  assert.equal(parsed.windows[1].window, 'weekly')
})

test('classifies signed-out text and a model turn', () => {
  assert.equal(parseAgyUsageOutput('', 'Not authenticated. Run agy login.').kind, 'signed_out')
  assert.equal(parseAgyUsageOutput('Authentication required. Please visit the URL to log in:').kind, 'signed_out')
  assert.equal(parseAgyUsageOutput('', 'token refresh failed: oauth2: "invalid_grant" "Bad Request"').kind, 'signed_out')
  assert.equal(isAuthUnusable({ kind: 'signed_out', message: 'agy is not signed in' }), true)
  assert.equal(isAuthUnusable({ kind: 'no_quota', message: 'agy did not report quota.' }), false)
  assert.equal(
    parseAgyUsageOutput(JSON.stringify({ status: 'SUCCESS', num_turns: 1, response: 'hello' })).kind,
    'prompt'
  )
})

test('classifies a Terms of Service disable ahead of a model turn', () => {
  const sentence =
    'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n\nSubmit Appeal: https://antigravity.google.com/appeal'
  assert.equal(parseAgyUsageOutput('', `error: ${sentence}`).kind, 'tos_disabled')
  assert.equal(
    parseAgyUsageOutput(JSON.stringify({ status: 'ERROR', num_turns: 1, response: '', error: sentence }), sentence).kind,
    'tos_disabled'
  )
  assert.equal(parseAgyUsageOutput(JSON_FIXTURE).kind, 'ok')
  assert.equal(isAuthUnusable({ kind: 'tos_disabled', message: '账号因违反服务条款已停用' }), false)
  const bar = formatStatusBarState(
    {
      status: 'ok',
      windows: parseAgyUsageOutput(JSON_FIXTURE).windows,
      lastError: { kind: 'tos_disabled', message: '账号因违反服务条款已停用' }
    },
    80,
    Date.parse('2026-12-05T02:50:00.000Z')
  )
  assert.equal(bar.text, 'Agy 已停用')
  assert.equal(bar.tone, 'danger')
  assert.ok(bar.tooltip.length < 256)
  assert.doesNotMatch(bar.tooltip, /appeal|@/)
})

test('reads a Terms of Service log line as a local timestamp', async () => {
  const { latestTosEventMs, findTosDisabledSince } = await import('./tos-disabled.mjs')
  const line =
    'E1205 10:43:09.146342 errorreport.go:282] transport error (PermissionDenied, HTTP 403): This service has been disabled in this account for violation of Terms of Service.'
  const stamp = latestTosEventMs('acp-server-20261205_104303-5437.log', line)
  const since = new Date(2026, 11, 5, 10, 42, 46).getTime()
  assert.equal(stamp, new Date(2026, 11, 5, 10, 43, 9).getTime())
  assert.ok(stamp > since)
  const older = latestTosEventMs('acp-server-20261205_104303-5437.log', line.replace('10:43:09', '10:40:00'))
  assert.ok(older < since)
  const found = await findTosDisabledSince('/logs', since, {
    readdir: async () => ['acp-server-20261205_104303-5437.log', 'notes.txt'],
    stat: async () => ({ mtimeMs: stamp }),
    readFile: async () => line
  })
  assert.equal(found, stamp)
  const missed = await findTosDisabledSince('/logs', stamp + 1000, {
    readdir: async () => ['acp-server-20261205_104303-5437.log'],
    stat: async () => ({ mtimeMs: stamp }),
    readFile: async () => line
  })
  assert.equal(missed, null)
})

test('status bar shows the five-hour used percents and local tooltip times', () => {
  const parsed = parseAgyUsageOutput(JSON_FIXTURE)
  const nowMs = Date.parse('2026-11-28T08:05:00.000Z')
  const view = formatStatusBarState(
    { status: 'ok', windows: parsed.windows, updatedAt: '2026-11-28T08:00:00.000Z' },
    80,
    nowMs,
    { timeZone: 'Asia/Shanghai' }
  )
  assert.equal(view.text, 'Agy Gm 15% · 3p 4%')
  assert.equal(view.tone, 'success')
  assert.match(view.tooltip, /更新于 5 分钟前 · 16:00/)
  assert.match(view.tooltip, /Gemini 5 小时: 15% 已用 · 4 小时 9 分钟后重置（20:14）/)
  assert.match(view.tooltip, /Gemini 每周: 6% 已用 · 6 天 23 小时 9 分后重置（12\/05 15:14）/)
  assert.doesNotMatch(view.tooltip, /T\d{2}:\d{2}:\d{2}/)
  assert.equal(computeQuotaTone(parsed.windows.map((window) => ({ ...window, usedPct: 96 }))), 'danger')
})

test('reset label and Orca-style relative/local time formatters work across boundaries', () => {
  const nowMs = Date.parse('2026-11-29T03:00:00Z') // 11:00 Asia/Shanghai
  assert.equal(formatResetRelative('2026-11-28T12:14:10Z', Date.parse('2026-11-28T08:00:00Z')), '4h 14m')
  assert.equal(formatTimeAgo('2026-11-29T02:59:30Z', nowMs), '刚刚')
  assert.equal(formatTimeAgo('2026-11-29T02:47:00Z', nowMs), '13 分钟前')
  assert.equal(formatTimeAgo('2026-11-29T00:10:00Z', nowMs), '2 小时前')
  assert.equal(formatTimeAgo('2026-11-27T02:00:00Z', nowMs), '2 天前')
  assert.equal(formatTimeAgo('2026-11-29T03:05:00Z', nowMs), '刚刚')

  assert.equal(formatResetCaption('2026-11-29T03:00:00Z', nowMs), '现在重置')
  assert.equal(formatResetCaption('2026-11-29T03:00:30Z', nowMs), '30 秒后重置')
  assert.equal(formatResetCaption('2026-11-29T03:42:00Z', nowMs), '42 分钟后重置')
  assert.equal(formatResetCaption('2026-11-29T03:42:15Z', nowMs), '42 分 15 秒后重置')
  assert.equal(formatResetCaption('2026-11-29T07:14:00Z', nowMs), '4 小时 14 分钟后重置')
  assert.equal(formatResetCaption('2026-12-05T07:14:00Z', nowMs), '6 天 4 小时 14 分后重置')
  assert.equal(formatResetCaption('2026-12-05T07:00:00Z', nowMs), '6 天 4 小时后重置')
  assert.equal(formatResetCaption('2026-12-05T03:15:00Z', nowMs), '6 天 15 分后重置')
  assert.equal(formatResetPassedCaption('2026-11-29T02:59:40Z', nowMs), '预计刚刚重置')
  assert.equal(formatResetPassedCaption('2026-11-29T02:55:00Z', nowMs), '预计已在 5 分钟前重置')
  assert.equal(formatResetPassedCaption('2026-11-28T13:00:00Z', nowMs), '预计已在 14 小时前重置')
  assert.equal(formatResetPassedCaption(null, nowMs), '预计已重置')

  const tz = { timeZone: 'Asia/Shanghai' }
  assert.equal(formatLocalTime('2026-11-29T06:21:00Z', nowMs, tz), '14:21')
  assert.equal(formatLocalTime('2026-11-29T18:14:00Z', nowMs, tz), '明天 02:14')
  assert.equal(formatLocalTime('2026-11-28T15:40:00Z', nowMs, tz), '昨天 23:40')
  assert.equal(formatLocalTime('2026-12-05T07:14:10Z', nowMs, tz), '12/05 15:14')
  assert.equal(formatLocalTime('2027-01-02T01:05:00Z', nowMs, tz), '2027/01/02 09:05')
  assert.equal(formatUpdatedSummary('2026-11-29T02:53:00Z', nowMs, tz), '更新于 7 分钟前 · 10:53')
  assert.equal(formatUpdatedSummary(null, nowMs, tz), '尚未更新')
})

test('finds the first executable candidate', async () => {
  assert.deepEqual(agyCandidates({ AGY_BIN: '/tmp/agy' }, '/home/me')[0], '/tmp/agy')
  const found = await findAgyBinary({
    candidates: ['/missing', '/present'],
    access: async (filePath) => {
      if (filePath !== '/present') throw new Error('missing')
    }
  })
  assert.equal(found, '/present')
})

test('fills the shell proxy when the plugin host has none', () => {
  const text = [
    'export NO_PROXY=localhost,127.0.0.1',
    'export HTTP_PROXY="http://127.0.0.1:7890"',
    'export HTTPS_PROXY="$HTTP_PROXY"',
    'export ALL_PROXY="$HTTP_PROXY"'
  ].join('\n')
  const filled = envForAgy(
    { PATH: '/usr/bin', HOME: '/home/me' },
    {
      home: '/home/me',
      readFile: () => text,
      runScutil: () => {
        throw new Error('scutil should not run when the shell file has a proxy')
      }
    }
  )
  assert.equal(filled.proxySource, 'shell-file')
  assert.equal(filled.env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(filled.env.ALL_PROXY, 'http://127.0.0.1:7890')
  assert.equal(filled.env.NO_PROXY, 'localhost,127.0.0.1')
  assert.match(filled.env.PATH, /^\/home\/me\/\.local\/bin:/)

  const kept = envForAgy(
    { HTTP_PROXY: 'http://127.0.0.1:1', PATH: '/usr/bin' },
    {
      home: '/home/me',
      readFile: () => {
        throw new Error('existing proxy must win')
      }
    }
  )
  assert.equal(kept.proxySource, 'env')
  assert.equal(kept.env.HTTP_PROXY, 'http://127.0.0.1:1')

  const scutil = [
    'HTTPEnable : 1',
    'HTTPPort : 7890',
    'HTTPProxy : 127.0.0.1',
    'HTTPSEnable : 1',
    'HTTPSPort : 7890',
    'HTTPSProxy : 127.0.0.1'
  ].join('\n')
  const fromSystem = envForAgy(
    {},
    {
      home: '/home/me',
      readFile: () => {
        throw new Error('missing')
      },
      runScutil: () => scutil
    }
  )
  assert.equal(fromSystem.proxySource, 'scutil')
  assert.equal(fromSystem.env.https_proxy, 'http://127.0.0.1:7890')
  assert.equal(fromSystem.env.HOME, '/home/me')
})

test('readAgyQuota passes the filled proxy to agy and ignores stdin', async () => {
  let seen = null
  const result = await readAgyQuota({
    bin: '/tmp/agy',
    env: { PATH: '/usr/bin', HOME: '/home/me' },
    home: '/home/me',
    readFile: () => 'export HTTP_PROXY="http://127.0.0.1:7890"\nexport HTTPS_PROXY="$HTTP_PROXY"\n',
    run: async (bin, context) => {
      seen = { bin, proxy: context.env.HTTPS_PROXY, proxySource: context.proxySource, stdio: context.stdio }
      return { stdout: JSON_FIXTURE, stderr: '' }
    }
  })
  assert.equal(seen.bin, '/tmp/agy')
  assert.equal(seen.proxy, 'http://127.0.0.1:7890')
  assert.equal(seen.proxySource, 'shell-file')
  assert.deepEqual(seen.stdio, ['ignore', 'pipe', 'pipe'])
  assert.equal(result.windows.length, 4)
})

test('readAgyQuota reports a missing binary without spawning', async () => {
  await assert.rejects(
    () => readAgyQuota({ bin: null, candidates: [], access: async () => { throw new Error('missing') } }),
    (error) => error.kind === 'no_binary'
  )
})

test('controller publishes a reading and keeps it when the next poll fails', async () => {
  const orca = createFakeOrca({ pollIntervalMinutes: 15, warnThresholdPercent: 80 })
  let calls = 0
  const controller = createAgyQuotaController(orca, {
    fetchQuota: async () => {
      calls += 1
      if (calls === 1) return { windows: parseAgyUsageOutput(JSON_FIXTURE).windows }
      const error = new Error('network')
      error.kind = 'fetch_error'
      throw error
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  const first = await controller.refresh({ reason: 'startup' })
  assert.equal(first.status, 'ok')
  assert.equal(first.accountCount, 1)
  assert.equal(first.accounts[0].label, '当前登录')
  assert.equal(orca.statusUpdates.at(-1).text, 'Agy Gm 15% · 3p 4%')
  assert.doesNotMatch(orca.statusUpdates.at(-1).tooltip, /个账号/)
  const second = await controller.refresh({ reason: 'poll' })
  assert.equal(second.status, 'stale')
  assert.equal(second.windows.length, 4)
  assert.match(orca.statusUpdates.at(-1).text, /!$/)
  controller.dispose()
})

test('a prompt answer stops later polls', async () => {
  const orca = createFakeOrca()
  let calls = 0
  const controller = createAgyQuotaController(orca, {
    fetchQuota: async () => {
      calls += 1
      const error = new Error('prompt')
      error.kind = 'prompt'
      throw error
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  await controller.refresh({ reason: 'startup' })
  await controller.refresh({ reason: 'poll' })
  assert.equal(calls, 1)
  assert.equal(orca.statusUpdates.at(-1).text, 'Agy 停读')
  controller.dispose()
})

test('activate registers all panel handlers and does not throw', async () => {
  const orca = createFakeOrca()
  await activate(orca, {
    fetchQuota: async () => ({ windows: parseAgyUsageOutput(JSON_FIXTURE).windows }),
    fetchRoster: async () => ({ accounts: [], activeAccountId: null }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  assert.equal(typeof orca.commandHandlers.get('refresh'), 'function')
  for (const name of [
    'quota.get',
    'quota.refresh',
    'quota.refreshAccount',
    'quota.refreshAll',
    'account.captureCurrent',
    'account.select',
    'account.setMeta',
    'accounts.syncAllFromOrca',
    'account.removeCredential',
    'auth.start',
    'auth.openUrl',
    'auth.submit',
    'auth.cancel'
  ]) {
    assert.equal(typeof orca.panelHandlers.get(name), 'function', `missing handler ${name}`)
  }
  await orca.panelHandlers.get('quota.get')()
  deactivate()
})

test('controller tracks nextRefreshAt and ticks status bar tooltip without re-fetching', async () => {
  const orca = createFakeOrca({ pollIntervalMinutes: 15, warnThresholdPercent: 80 })
  let currentMs = Date.parse('2026-11-28T08:00:00.000Z')
  let calls = 0
  const controller = createAgyQuotaController(orca, {
    now: () => currentMs,
    fetchQuota: async () => {
      calls += 1
      return { windows: parseAgyUsageOutput(JSON_FIXTURE).windows }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  const first = await controller.refresh({ reason: 'startup' })
  assert.equal(first.nextRefreshAt, '2026-11-28T08:15:00.000Z')
  const countBeforeTick = orca.statusUpdates.length
  await controller.tickStatusBar()
  assert.equal(orca.statusUpdates.length, countBeforeTick)

  currentMs += 5 * 60_000
  await controller.tickStatusBar()
  assert.equal(calls, 1)
  assert.equal(orca.statusUpdates.length, countBeforeTick + 1)
  assert.match(orca.statusUpdates.at(-1).tooltip, /更新于 5 分钟前/)
  controller.dispose()
})

test('panel html inline script parses cleanly and obeys Orca panel shell constraints', () => {
  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match, 'panel/index.html should have an inline script')
  assert.doesNotThrow(() => new Function(match[1]))
  assert.match(html, /formatResetCaption/)
  assert.match(html, /formatTimeAgo/)
  assert.match(html, /formatLocalTime/)
  assert.match(html, /EARLIEST_RESET_MS/)
  assert.match(html, /未读取/)
  assert.match(html, /刷新全部额度/)
  assert.match(html, /补录令牌/)
  assert.match(html, /formatResetPassedCaption/)
  assert.match(html, /预计已在 /)
  assert.match(html, /account\.select/)
  assert.match(html, /登录失效/)
  assert.match(html, /已停用/)
  assert.match(html, /agy-spin/)
  assert.match(html, /account\.setMeta/)
  assert.match(html, /formatExpiryInfo/)
  assert.match(html, /refreshActiveBtn/)
  assert.match(html, /auto-switch-toggle/)
  assert.match(html, /btn-auto-switch-help/)
  // Streamlined UI: Switch Next, Check Reset, standalone Sign In, and per-card plan prompts removed
  assert.doesNotMatch(html, /btn-switch-next/)
  assert.doesNotMatch(html, /btn-check-reset/)
  assert.doesNotMatch(html, /btn-auth-add/)
  assert.doesNotMatch(html, /标套餐\/到期/)
  assert.doesNotMatch(html, /'解绑'/)
  assert.doesNotMatch(html, /data-plan="Ultra 家庭组"/)
  // No redundant "已授权" pill next to account names
  assert.doesNotMatch(html, /textContent\s*=\s*'已授权'/)
  // Orca panel shell blocks <a href> and <form> submits; verify panel avoids both.
  assert.doesNotMatch(html, /<a\s+[^>]*href=/i)
  assert.doesNotMatch(html, /<form[\s>]/i)
})

test('epoch reset times are unknown, not a reset that already happened', () => {
  const parsed = parseAgyUsageOutput(
    JSON.stringify({
      status: 'SUCCESS',
      num_turns: 0,
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Claude and GPT models',
              buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00.000Z' }]
            }
          ]
        }
      }
    })
  )
  assert.equal(parsed.kind, 'ok')
  assert.equal(parsed.windows[0].usedPct, 0)
  assert.equal(parsed.windows[0].resetsAt, null)
  assert.equal(resetInstant('1970-01-01T00:00:00Z'), null)
  assert.equal(resetInstant(0), null)
  assert.equal(formatResetCaption('1970-01-01T00:00:00.000Z'), null)
  assert.equal(formatResetRelative('1970-01-01T00:00:00Z'), '--')
  assert.equal(formatLocalTime(0), null)
  assert.equal(formatLocalTime('1970-01-01T00:00:00.000Z'), null)
})

test('saved accounts keep the live reading on the signed-in row only when cache is empty', () => {
  const roster = parseAntigravityAccountList({
    result: {
      activeAccountId: 'b',
      accounts: [
        { id: 'a', email: 'one@example.com' },
        { id: 'b', email: 'two@example.com' }
      ]
    }
  })
  const windows = parseAgyUsageOutput(JSON_FIXTURE).windows
  const accounts = attachQuotaToAccounts(roster, windows)
  assert.equal(accounts[0].id, 'b')
  assert.equal(accounts[0].active, true)
  assert.equal(accounts[0].status, 'ok')
  assert.equal(accounts[0].windows.length, 4)
  assert.equal(accounts[1].id, 'a')
  assert.equal(accounts[1].status, 'unread')
  assert.equal(accounts[1].windows, null)
  const selectedOnly = parseAntigravityAccountList({
    selectedAccountId: 'a',
    accounts: [{ id: 'a', email: 'one@example.com' }, { id: 'b' }]
  })
  assert.equal(selectedOnly.accounts[0].id, 'a')
  assert.equal(selectedOnly.accounts[1].label, '账号 2')
  const nowMs = Date.parse('2026-11-28T08:05:00.000Z')
  const view = formatStatusBarState(
    { status: 'ok', windows, updatedAt: '2026-11-28T08:00:00.000Z', accountCount: 4 },
    80,
    nowMs,
    { timeZone: 'Asia/Shanghai' }
  )
  assert.equal(view.text, 'Agy Gm 15% · 3p 4%')
  assert.match(view.tooltip, /4 个账号/)
  assert.doesNotMatch(view.tooltip, /example\.com/)
})

test('credential codec decodes keychain wrappers, validates JSON, and parses auth codes safely', () => {
  const credJson = makeCredJson({ email: 'alice@gmail.com', subject: 'sub-123' })
  const b64 = `go-keyring-base64:${Buffer.from(credJson, 'utf8').toString('base64')}`
  const hex = `go-keyring-encoded:${Buffer.from(credJson, 'utf8').toString('hex')}`
  assert.equal(decodeKeychainCredentialValue(b64), credJson)
  assert.equal(decodeKeychainCredentialValue(hex), credJson)

  const parsed = parseNativeCredential(credJson)
  assert.equal(parsed.email, 'alice@gmail.com')
  assert.equal(parsed.subject, 'sub-123')
  assert.throws(() => parseNativeCredential('{"auth_method":"oauth"}'), /缺少必填字段/)

  assert.equal(
    extractAuthorizationCode('https://antigravity.google/oauth-callback?state=xyz&code=4%2F0AbCdEf&scope=openid'),
    '4/0AbCdEf'
  )
  assert.equal(extractAuthorizationCode('code=4/0Plain&scope=openid'), '4/0Plain')
  assert.equal(extractAuthorizationCode('  4/0RawCode  '), '4/0RawCode')
  assert.equal(extractAuthorizationCode('line1\nline2'), null)

  assert.equal(isSafeGoogleAuthUrl('https://accounts.google.com/o/oauth2/auth?client_id=1'), true)
  assert.equal(isSafeGoogleAuthUrl('https://evil.example/o/oauth2/auth'), false)
  assert.equal(isSafeGoogleAuthUrl('javascript:alert(1)'), false)
})

test('persists quota across account switches and survives controller restart', async () => {
  const sharedStorage = new Map()
  const sharedSecrets = new Map()
  const windowsA = parseAgyUsageOutput(JSON_FIXTURE).windows
  const windowsB = windowsA.map((w) => ({ ...w, usedPct: Math.min(99, w.usedPct + 20) }))
  let activeId = 'a'
  let nowMs = Date.parse('2026-11-30T09:00:00.000Z')

  const makeRoster = () =>
    parseAntigravityAccountList({
      result: {
        activeAccountId: activeId,
        accounts: [
          { id: 'a', email: 'one@example.com', subject: 'sub-a' },
          { id: 'b', email: 'two@example.com', subject: 'sub-b' }
        ]
      }
    })

  const orca1 = createFakeOrca({}, { storage: sharedStorage, secrets: sharedSecrets })
  const c1 = createAgyQuotaController(orca1, {
    now: () => nowMs,
    fetchRoster: async () => makeRoster(),
    fetchQuota: async () => ({ windows: activeId === 'a' ? windowsA : windowsB }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  // 1. Read account A
  await c1.refresh({ reason: 'startup' })
  assert.ok(sharedStorage.has(STORAGE_CACHE_KEY))

  // 2. Switch to account B and read B -> A stays cached instead of turning unread!
  activeId = 'b'
  nowMs += 5 * 60_000
  const afterSwitch = await c1.refresh({ reason: 'manual' })
  assert.equal(afterSwitch.accounts[0].id, 'b')
  assert.equal(afterSwitch.accounts[0].status, 'ok')
  assert.equal(afterSwitch.accounts[0].windows[1].usedPct, 35)
  assert.equal(afterSwitch.accounts[1].id, 'a')
  assert.equal(afterSwitch.accounts[1].status, 'cached')
  assert.equal(afterSwitch.accounts[1].windows[1].usedPct, 15)
  assert.equal(afterSwitch.accounts[1].updatedAt, '2026-11-30T09:00:00.000Z')
  assert.equal(afterSwitch.cachedCount, 2)
  assert.equal(orca1.logs.some((line) => line.includes('@')), false)
  c1.dispose()

  // 3. New controller hydrates cached readings for both accounts immediately before live fetch
  const orca2 = createFakeOrca({}, { storage: sharedStorage, secrets: sharedSecrets })
  const c2 = createAgyQuotaController(orca2, {
    now: () => nowMs + 60_000,
    fetchRoster: async () => makeRoster(),
    fetchQuota: async () => ({ windows: windowsB }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  const hydrated = await c2.hydrateFromCache()
  assert.equal(hydrated.cachedCount, 2)
  assert.equal(hydrated.accounts.find((acc) => acc.id === 'a').status, 'cached')
  assert.equal(hydrated.accounts.find((acc) => acc.id === 'a').windows[1].usedPct, 15)
  c2.dispose()
})

test('refreshes non-active account in sandbox, updates refreshed OAuth token, and never logs secrets', async () => {
  const orca = createFakeOrca()
  const windowsA = parseAgyUsageOutput(JSON_FIXTURE).windows
  const windowsB = windowsA.map((w) => ({ ...w, usedPct: 42 }))
  const credB = makeCredJson({ email: 'two@example.com', subject: 'sub-b', accessToken: 'old-access-secret' })
  const credBRefreshed = makeCredJson({ email: 'two@example.com', subject: 'sub-b', accessToken: 'new-access-secret' })

  orca.secrets.set(secretKeyForAccount('b'), credB)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {},
    extraAccounts: [],
    credentialAccountIds: ['b']
  })

  const seenCredentials = []
  const controller = createAgyQuotaController(orca, {
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: 'a',
          accounts: [
            { id: 'a', email: 'one@example.com', subject: 'sub-a' },
            { id: 'b', email: 'two@example.com', subject: 'sub-b' }
          ]
        }
      }),
    fetchQuota: async () => ({ windows: windowsA }),
    fetchQuotaWithCredential: async (contents) => {
      seenCredentials.push(contents)
      return { windows: windowsB, refreshedCredential: credBRefreshed }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.refresh({ reason: 'startup' })
  const updated = await controller.refreshAccount('b')
  assert.equal(seenCredentials.length, 1)
  assert.equal(seenCredentials[0], credB)
  assert.equal(orca.secrets.get(secretKeyForAccount('b')), credBRefreshed)

  const rowB = updated.accounts.find((acc) => acc.id === 'b')
  assert.equal(rowB.status, 'cached')
  assert.equal(rowB.hasCredential, true)
  assert.equal(rowB.windows[0].usedPct, 42)
  assert.equal(orca.logs.some((line) => line.includes('@') || line.includes('access-secret')), false)
  controller.dispose()
})

test('syncAllFromOrca captures all accounts, restores original account even on failure, then refreshes in sandboxes', async () => {
  const orca = createFakeOrca()
  const windows = parseAgyUsageOutput(JSON_FIXTURE).windows
  let currentOrcaId = 'a'
  const selectHistory = []
  const credsByAccount = {
    a: makeCredJson({ email: 'one@example.com', subject: 'sub-a', accessToken: 'tok-a' }),
    b: makeCredJson({ email: 'two@example.com', subject: 'sub-b', accessToken: 'tok-b' }),
    c: makeCredJson({ email: 'three@example.com', subject: 'sub-c', accessToken: 'tok-c' })
  }

  const sandboxCalls = []
  let nativeQuotaCalls = 0
  const controller = createAgyQuotaController(orca, {
    sleep: async () => {},
    batchStaggerMs: 0,
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: currentOrcaId,
          accounts: [
            { id: 'a', email: 'one@example.com', subject: 'sub-a' },
            { id: 'b', email: 'two@example.com', subject: 'sub-b' },
            { id: 'c', email: 'three@example.com', subject: 'sub-c' }
          ]
        }
      }),
    selectOrcaAccount: async (id) => {
      selectHistory.push(id)
      if (id === 'c') {
        throw new Error('simulated switch failure')
      }
      currentOrcaId = id
      return { ok: true }
    },
    readNativeCredential: async () => parseNativeCredential(credsByAccount[currentOrcaId]),
    fetchQuota: async () => {
      nativeQuotaCalls += 1
      return { windows }
    },
    fetchQuotaWithCredential: async (contents) => {
      sandboxCalls.push(parseNativeCredential(contents).email)
      return { windows: windows.map((w) => ({ ...w, usedPct: 33 })) }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  const finalState = await controller.syncAllFromOrca({ awaitCompletion: true })
  // Selected b, tried c (failed), and MUST have restored original account 'a'
  assert.deepEqual(selectHistory, ['b', 'c', 'a'])
  assert.equal(currentOrcaId, 'a')
  assert.equal(orca.secrets.get(secretKeyForAccount('a')), credsByAccount.a)
  assert.equal(orca.secrets.get(secretKeyForAccount('b')), credsByAccount.b)
  assert.equal(orca.secrets.has(secretKeyForAccount('c')), false)
  assert.equal(nativeQuotaCalls, 0)
  assert.deepEqual(sandboxCalls, ['one@example.com', 'two@example.com'])
  assert.equal(finalState.accounts.find((acc) => acc.id === 'a').windows[0].usedPct, 33)
  assert.equal(finalState.windows[0].usedPct, 33)
  assert.equal(finalState.accounts.find((acc) => acc.id === 'b').windows[0].usedPct, 33)
  assert.equal(finalState.accounts.find((acc) => acc.id === 'c').status, 'error')
  assert.equal(orca.logs.some((line) => line.includes('@') || line.includes('tok-')), false)
  controller.dispose()
})

test('syncAllFromOrca refreshes only newly captured accounts and keeps the current account quota', async () => {
  const orca = createFakeOrca()
  const currentWindow = {
    id: 'gemini-weekly',
    group: 'Gemini',
    groupShort: 'Gm',
    window: 'weekly',
    windowLabel: '每周',
    summary: false,
    label: 'Gemini 每周',
    usedPct: 86,
    resetsAt: '2026-12-23T09:54:00.000Z'
  }
  const credA = makeCredJson({ email: 'one@example.com', subject: 'sub-a', accessToken: 'tok-a' })
  const credsByAccount = {
    a: credA,
    b: makeCredJson({ email: 'two@example.com', subject: 'sub-b', accessToken: 'tok-b' }),
    c: makeCredJson({ email: 'three@example.com', subject: 'sub-c', accessToken: 'tok-c' })
  }
  orca.secrets.set(secretKeyForAccount('a'), credA)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      a: {
        id: 'a',
        label: 'one@example.com',
        email: 'one@example.com',
        subject: 'sub-a',
        updatedAt: '2026-12-17T01:00:00.000Z',
        windows: [currentWindow]
      }
    },
    credentialAccountIds: ['a']
  })

  let currentOrcaId = 'a'
  const selectHistory = []
  const sandboxCalls = []
  let nativeQuotaCalls = 0
  const controller = createAgyQuotaController(orca, {
    sleep: async () => {},
    batchStaggerMs: 0,
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: currentOrcaId,
          accounts: [
            { id: 'a', email: 'one@example.com', subject: 'sub-a' },
            { id: 'b', email: 'two@example.com', subject: 'sub-b' },
            { id: 'c', email: 'three@example.com', subject: 'sub-c' }
          ]
        }
      }),
    selectOrcaAccount: async (id) => {
      selectHistory.push(id)
      currentOrcaId = id
      return { ok: true }
    },
    readNativeCredential: async () => parseNativeCredential(credsByAccount[currentOrcaId]),
    fetchQuota: async () => {
      nativeQuotaCalls += 1
      return {
        windows: [{ ...currentWindow, usedPct: 100, resetsAt: '2026-12-19T04:56:00.000Z' }]
      }
    },
    fetchQuotaWithCredential: async (contents) => {
      sandboxCalls.push(parseNativeCredential(contents).email)
      return {
        windows: [{ ...currentWindow, usedPct: 7, resetsAt: '2026-12-24T02:39:00.000Z' }]
      }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  const before = await controller.hydrateFromCache()
  assert.equal(before.accounts.find((acc) => acc.id === 'a').windows[0].usedPct, 86)
  const finalState = await controller.syncAllFromOrca({ awaitCompletion: true })
  assert.deepEqual(selectHistory, ['b', 'c', 'a'])
  assert.equal(currentOrcaId, 'a')
  assert.equal(nativeQuotaCalls, 0)
  assert.deepEqual(sandboxCalls, ['two@example.com', 'three@example.com'])
  assert.equal(finalState.windows[0].usedPct, 86)
  assert.equal(finalState.windows[0].resetsAt, '2026-12-23T09:54:00.000Z')
  const current = finalState.accounts.find((acc) => acc.id === 'a')
  assert.equal(current.windows[0].usedPct, 86)
  assert.equal(current.windows[0].resetsAt, '2026-12-23T09:54:00.000Z')
  assert.equal(finalState.accounts.find((acc) => acc.id === 'b').windows[0].usedPct, 7)
  assert.equal(finalState.accounts.find((acc) => acc.id === 'c').windows[0].usedPct, 7)
  const stored = orca.storage.get(STORAGE_CACHE_KEY)
  assert.equal(stored.accounts.a.windows[0].usedPct, 86)
  assert.equal(stored.accounts.a.windows[0].resetsAt, '2026-12-23T09:54:00.000Z')
  assert.equal(orca.secrets.get(secretKeyForAccount('a')), credA)
  controller.dispose()
})

test('interactive OAuth manager runs isolated agy, accepts pasted callback URL, and binds account without touching Keychain', async () => {
  const orca = createFakeOrca()
  const credNew = makeCredJson({ email: 'extra@example.com', subject: 'sub-extra', accessToken: 'tok-extra' })
  const authUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz'
  let capturedSpawnEnv = null
  let receivedCode = ''

  const fakeSpawn = (_bin, _args, spawnOpts) => {
    capturedSpawnEnv = spawnOpts.env
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => {
      child.emit('exit', 0)
    }
    child.stdin.on('data', (chunk) => {
      receivedCode += String(chunk)
      const tokFile = sandboxTokenPath(spawnOpts.env.HOME)
      mkdirSync(dirname(tokFile), { recursive: true })
      writeFileSync(tokFile, credNew, 'utf8')
      child.stdout.write(`${JSON_FIXTURE}\n`)
      child.emit('exit', 0)
    })
    setImmediate(() => {
      child.stdout.write(`Authentication required. Please visit the URL to log in:\n  ${authUrl}\n`)
    })
    return child
  }

  const manager = createInteractiveAuthManager({ spawn: fakeSpawn })
  const controller = createAgyQuotaController(orca, {
    bin: '/tmp/agy',
    authManager: manager,
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: 'a',
          accounts: [{ id: 'a', email: 'one@example.com', subject: 'sub-a' }]
        }
      }),
    fetchQuota: async () => ({ windows: parseAgyUsageOutput(JSON_FIXTURE).windows }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  const started = await controller.startAuth({})
  assert.equal(started.authSession.authUrl, authUrl)
  assert.ok(capturedSpawnEnv.SSH_CONNECTION)
  assert.match(capturedSpawnEnv.HOME, /agy-auth-/)

  const completed = await controller.submitAuth({
    sessionId: started.authSession.sessionId,
    code: 'https://antigravity.google/oauth-callback?code=4%2F0OAuthCode&state=xyz'
  })
  assert.equal(receivedCode.trim(), '4/0OAuthCode')
  assert.equal(completed.authSession, null)
  const extra = completed.accounts.find((acc) => acc.label === 'extra@example.com')
  assert.ok(extra, 'newly authorized extra account should appear in panel list')
  assert.equal(extra.origin, 'local')
  assert.equal(extra.hasCredential, true)
  assert.equal(extra.windows.length, 4)
  assert.equal(orca.secrets.get(secretKeyForAccount(extra.id)), credNew)
  assert.equal(orca.logs.some((line) => line.includes('@') || line.includes('tok-extra')), false)
  controller.dispose()
})

test('selectAccount switches Orca active account, preserves previous cache, and refreshes the new active account', async () => {
  const orca = createFakeOrca()
  const windowsA = parseAgyUsageOutput(JSON_FIXTURE).windows
  const windowsB = windowsA.map((w) => ({ ...w, usedPct: 55 }))
  let activeId = 'a'
  const selectedCalls = []

  const controller = createAgyQuotaController(orca, {
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: activeId,
          accounts: [
            { id: 'a', email: 'one@example.com', subject: 'sub-a' },
            { id: 'b', email: 'two@example.com', subject: 'sub-b' }
          ]
        }
      }),
    selectOrcaAccount: async (id) => {
      selectedCalls.push(id)
      activeId = id
      return { ok: true }
    },
    fetchQuota: async () => ({ windows: activeId === 'a' ? windowsA : windowsB }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.refresh({ reason: 'startup' })
  const switched = await controller.selectAccount('b')
  assert.deepEqual(selectedCalls, ['b'])
  assert.equal(switched.switchingAccountId, null)
  assert.equal(switched.accounts[0].id, 'b')
  assert.equal(switched.accounts[0].active, true)
  assert.equal(switched.accounts[0].status, 'ok')
  assert.equal(switched.accounts[0].windows[0].usedPct, 55)
  assert.equal(switched.accounts[1].id, 'a')
  assert.equal(switched.accounts[1].active, false)
  assert.equal(switched.accounts[1].status, 'cached')
  assert.equal(switched.accounts[1].windows[1].usedPct, 15)
  assert.equal(orca.logs.some((line) => line.includes('@')), false)
  controller.dispose()
})

test('parses subscription ledger CSV for plan and expiry without reading password/notes columns, and supports manual overrides', async () => {
  const csv = [
    '邮箱,产品,开通日期,到期日期,状态,实付,ego profile,供应商,购买/记录日期,备注',
    'a@example.com,Google AI Ultra 20x 独立订阅（成品号）,2026-11-12,2026-12-12,在用,¥550,p1,s1,2026-11-12,密码 super-secret-pw',
    'b@example.com,Google AI Ultra (30 TB) 官方独立直订,2026-11-24,2026-12-24,在用（自动续订）,$199.99,p2,s2,2026-11-24,order-1',
    'c@example.com,Google AI Ultra 家庭组（外购车位）,2026-11-28,2026-12-28（预计）,申诉中,未记,p3,s3,2026-11-28,note'
  ].join('\n')

  const ledger = parseSubscriptionLedgerCsv(csv)
  assert.equal(normalizePlanLabel('Google AI Pro 订阅'), 'Pro')
  assert.equal(normalizePlanLabel('Google AI Ultra 5x'), 'Ultra 5x')
  assert.equal(normalizePlanLabel('Google AI Ultra 20x 家庭组（外购车位）'), 'Ultra 20x（家庭组）')
  assert.equal(normalizePlanLabel('Google AI Ultra 5x 家庭组'), 'Ultra 5x（家庭组）')
  assert.equal(normalizePlanLabel('Google AI Ultra 独立订阅（外购代开）'), null)
  assert.equal(normalizePlanLabel('Google AI Ultra 家庭组（外购车位）'), null)
  assert.deepEqual(parseExpiryDate('2026-12-28（预计）'), { expiresAt: '2026-12-28', expiryNote: '预计' })

  assert.deepEqual(ledger.get('a@example.com'), {
    plan: 'Ultra 20x',
    expiresAt: '2026-12-12',
    expiryNote: null,
    autoRenew: false
  })
  assert.deepEqual(ledger.get('b@example.com'), {
    plan: 'Ultra 20x',
    expiresAt: '2026-12-24',
    expiryNote: '自动续订',
    autoRenew: true
  })
  assert.deepEqual(ledger.get('c@example.com'), {
    plan: null,
    expiresAt: '2026-12-28',
    expiryNote: '预计',
    autoRenew: false
  })
  assert.equal(JSON.stringify([...ledger.values()]).includes('super-secret-pw'), false)

  const orca = createFakeOrca()
  const controller = createAgyQuotaController(orca, {
    loadSubscriptionLedger: () => ledger,
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: 'a',
          accounts: [
            { id: 'a', email: 'a@example.com', subject: 'sub-a' },
            { id: 'c', email: 'c@example.com', subject: 'sub-c' }
          ]
        }
      }),
    fetchQuota: async () => ({ windows: parseAgyUsageOutput(JSON_FIXTURE).windows }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  const initial = await controller.refresh({ reason: 'startup' })
  assert.equal(initial.accounts[0].plan, 'Ultra 20x')
  assert.equal(initial.accounts[0].expiresAt, '2026-12-12')
  assert.equal(initial.accounts[0].metaSource, 'ledger')
  assert.equal(initial.accounts[1].plan, null)
  assert.equal(initial.accounts[1].expiryNote, '预计')

  // Rejects ambiguous bare Ultra without 20x or 5x
  await assert.rejects(
    () => controller.setAccountMeta({ accountId: 'c', plan: 'Ultra' }),
    (error) => error.kind === 'invalid_plan'
  )
  await assert.rejects(
    () => controller.setAccountMeta({ accountId: 'c', plan: 'Ultra 家庭组' }),
    (error) => error.kind === 'invalid_plan'
  )

  // Manual override wins over CSV ledger
  const overridden = await controller.setAccountMeta({
    accountId: 'c',
    plan: 'Ultra 5x',
    expiresAt: '2027-01-15'
  })
  const rowC = overridden.accounts.find((acc) => acc.id === 'c')
  assert.equal(rowC.plan, 'Ultra 5x')
  assert.equal(rowC.expiresAt, '2027-01-15')
  assert.equal(rowC.metaSource, 'manual')

  // Clearing override falls back to CSV ledger
  const restored = await controller.setAccountMeta({ accountId: 'c', clear: true })
  const rowCRestored = restored.accounts.find((acc) => acc.id === 'c')
  assert.equal(rowCRestored.plan, null)
  assert.equal(rowCRestored.expiresAt, '2026-12-28')
  assert.equal(rowCRestored.metaSource, 'ledger')
  controller.dispose()
})

test('public release manifest and subscription defaults contain no private paths', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.id, 'antigravity-usage')
  assert.equal(manifest.version, '1.8.8')
  const autoSwitchSetting = manifest.contributes.settings.find((item) => item.key === 'autoSwitchEnabled')
  assert.equal(autoSwitchSetting?.default, false)
  const autoWakeupSetting = manifest.contributes.settings.find((item) => item.key === 'autoWakeupEnabled')
  assert.equal(autoWakeupSetting?.default, false)
  const autoWakeupScopeSetting = manifest.contributes.settings.find((item) => item.key === 'autoWakeupScope')
  assert.equal(autoWakeupScopeSetting?.default, 'gemini')
  assert.deepEqual(autoWakeupScopeSetting?.enum, ['gemini', 'both'])
  const strategySetting = manifest.contributes.settings.find((item) => item.key === 'autoSwitchStrategy')
  assert.equal(strategySetting?.default, 'gemini')
  assert.deepEqual(strategySetting?.enum, ['gemini', 'opus', 'either'])
  assert.equal(manifest.publisher, undefined)
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.icon, 'assets/icon.png')
  assert.equal(manifest.cover.path, 'assets/cover.png')
  assert.equal(DEFAULT_SUBSCRIPTION_CSV_PATH, null)
  assert.equal(expandCsvPath('~/subs.csv', '/home/demo'), '/home/demo/subs.csv')
  assert.equal(loadSubscriptionLedger({ env: {} }).size, 0)
})

test('listPairedOrcaServers parses orca-environments.json, applies sidecar preference, and sorts by lastUsedAt', async () => {
  const { listPairedOrcaServers, normalizeWsEndpoint } = await import('./remote-bridge.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'orca-envs-'))
  try {
    writeFileSync(
      join(dir, 'orca-environments.json'),
      JSON.stringify({
        version: 1,
        environments: [
          {
            id: 'env-old',
            name: 'Older Box',
            lastUsedAt: 1000,
            preferredEndpointId: 'ep1',
            endpoints: [{ id: 'ep1', label: 'LAN', endpoint: 'ws://192.168.1.5:6768', deviceToken: 'tok-old', publicKeyB64: 'A'.repeat(44) }]
          },
          {
            id: 'env-mac',
            name: 'Mac Studio',
            lastUsedAt: 5000,
            preferredEndpointId: 'ep-lan',
            endpoints: [
              { id: 'ep-lan', label: 'LAN', endpoint: 'ws://192.168.1.10:6768', deviceToken: 'tok-1', publicKeyB64: 'B'.repeat(44) },
              { id: 'ep-pub', label: 'Public', endpoint: 'https://orca.example.com', deviceToken: 'tok-2', publicKeyB64: 'B'.repeat(44) }
            ]
          }
        ]
      })
    )
    writeFileSync(
      join(dir, 'orca-environments.sidecar.json'),
      JSON.stringify({ entries: { 'env-mac': { preferredEndpointId: 'ep-pub', lastUsedAt: 9000 } } })
    )
    const servers = listPairedOrcaServers({ userDataDir: dir })
    assert.equal(servers.length, 2)
    assert.equal(servers[0].id, 'env-mac')
    assert.equal(servers[0].preferredEndpointId, 'ep-pub')
    assert.equal(servers[0].endpoints[1].endpoint, 'wss://orca.example.com')
    assert.equal(normalizeWsEndpoint('http://127.0.0.1:6768'), 'ws://127.0.0.1:6768')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendOrcaE2eeRpc completes NaCl E2EE handshake, handles keepalive, and returns encrypted RPC result', async () => {
  const { createRequire } = await import('node:module')
  const { decryptE2eeFrame, encryptE2eeFrame, invokeRemoteAntigravityAction } = await import('./remote-bridge.mjs')
  const req = createRequire(import.meta.url)
  const nacl = req('./vendor/nacl-fast.js')
  const serverKp = nacl.box.keyPair()
  const serverPubB64 = Buffer.from(serverKp.publicKey).toString('base64')
  const expectedToken = 'pair-token-demo'
  const seenInvocations = []

  class MockE2eeWebSocket {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.sharedKey = null
      this.stage = 'hello'
      queueMicrotask(() => this.emit('open', {}))
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev)
    }
    send(frame) {
      if (this.stage === 'hello') {
        const hello = JSON.parse(frame)
        assert.equal(hello.type, 'e2ee_hello')
        const clientPub = Uint8Array.from(Buffer.from(hello.publicKeyB64, 'base64'))
        this.sharedKey = nacl.box.before(clientPub, serverKp.secretKey)
        this.stage = 'auth'
        queueMicrotask(() => this.emit('message', { data: JSON.stringify({ type: 'e2ee_ready' }) }))
        return
      }
      const plaintext = decryptE2eeFrame(frame, this.sharedKey)
      const msg = JSON.parse(plaintext)
      if (this.stage === 'auth') {
        assert.equal(msg.type, 'e2ee_auth')
        assert.equal(msg.deviceToken, expectedToken)
        this.stage = 'rpc'
        queueMicrotask(() =>
          this.emit('message', { data: encryptE2eeFrame(JSON.stringify({ type: 'e2ee_authenticated' }), this.sharedKey) })
        )
        return
      }
      seenInvocations.push(msg)
      queueMicrotask(() => {
        this.emit('message', { data: encryptE2eeFrame(JSON.stringify({ type: 'keepalive' }), this.sharedKey) })
        this.emit('message', {
          data: encryptE2eeFrame(
            JSON.stringify({ id: msg.id, ok: true, result: { status: 'ok', accountCount: 3 } }),
            this.sharedKey
          )
        })
      })
    }
    close() {}
  }

  const server = {
    id: 'srv-1',
    name: 'Host Mac',
    preferredEndpointId: 'ep-1',
    endpoints: [{ id: 'ep-1', label: 'Public', endpoint: 'wss://orca.example.com', deviceToken: expectedToken, publicKeyB64: serverPubB64 }]
  }
  const result = await invokeRemoteAntigravityAction(server, { op: 'quota.get' }, { WebSocketImpl: MockE2eeWebSocket })
  assert.deepEqual(result, { status: 'ok', accountCount: 3 })
  assert.equal(seenInvocations.length, 1)
  assert.equal(seenInvocations[0].method, 'plugins.invokeCommand')
  assert.equal(seenInvocations[0].params.pluginKey, 'apple-ouyang.antigravity-usage')
  assert.equal(seenInvocations[0].params.commandId, 'refresh')
  assert.deepEqual(seenInvocations[0].params.args, { remoteRpc: true, op: 'quota.get' })
})

test('client without local agy automatically mirrors paired Remote Orca Server and forwards account switch', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const switchedOnHost = []

  // Simulated Host Mac controller
  const hostUpdates = []
  const hostOrca = {
    log: () => {},
    host: {
      call: async (method) => {
        if (method === 'settings.get') return { settings: {} }
        if (method === 'storage.get') return { value: null }
        if (method === 'storage.set') return { ok: true }
        if (method === 'statusBar.update') {
          hostUpdates.push(method)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  let hostActiveId = 'acc-1'
  const hostController = createAgyQuotaController(hostOrca, {
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: hostActiveId,
      selectedAccountId: hostActiveId,
      accounts: [
        { id: 'acc-1', label: 'a@example.com', email: 'a@example.com', active: hostActiveId === 'acc-1', origin: 'orca' },
        { id: 'acc-2', label: 'b@example.com', email: 'b@example.com', active: hostActiveId === 'acc-2', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switchedOnHost.push(id)
      hostActiveId = id
    },
    fetchQuota: async () => ({
      windows: [
        { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', windowLabel: '5 小时', summary: true, label: 'Gemini 5 小时', usedPct: hostActiveId === 'acc-1' ? 25 : 5, resetsAt: '2026-12-03T10:00:00.000Z' }
      ]
    }),
    loadSubscriptionLedger: () => new Map([['a@example.com', { plan: 'Ultra 20x', expiresAt: '2026-12-28' }]]),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await hostController.refresh({ reason: 'startup' })

  // Simulated Windows Client controller (no local agy, paired to Host Mac)
  const clientStatusBars = []
  const clientStorage = new Map()
  const clientOrca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') return { settings: {} }
        if (method === 'storage.get') return { value: clientStorage.get(params.key) ?? null }
        if (method === 'storage.set') {
          clientStorage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'statusBar.update') {
          clientStatusBars.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const clientController = createAgyQuotaController(clientOrca, {
    hasLocalAgy: async () => false,
    listPairedServers: () => [
      { id: 'mac-host', name: 'My Mac', preferredEndpointId: 'ep1', lastUsedAt: 1000, endpoints: [{ id: 'ep1', label: 'Public', endpoint: 'wss://orca.example.com', deviceToken: 't', publicKeyB64: 'B'.repeat(44) }] }
    ],
    invokeRemoteAction: async (_server, payload) => hostController.handleRemoteRpc({ remoteRpc: true, ...payload }),
    remoteSyncPollMs: 0,
    remoteBusyPollMs: 0,
    setInterval: () => 1,
    clearInterval: () => {}
  })

  const initial = await clientController.refresh({ reason: 'startup' })
  assert.equal(initial.remoteSource.mode, 'remote')
  assert.equal(initial.remoteSource.activeServerName, 'My Mac')
  assert.equal(initial.accounts.length, 2)
  assert.equal(initial.accounts[0].plan, 'Ultra 20x')
  assert.equal(initial.accounts[0].expiresAt, '2026-12-28')
  assert.equal(initial.windows[0].usedPct, 25)
  assert.ok(clientStatusBars.some((sb) => sb.text.includes('25%')))

  // Switching account on Windows forwards to Mac host and reflects Mac's new active quota!
  const afterSwitch = await clientController.selectAccount('acc-2')
  assert.deepEqual(switchedOnHost, ['acc-2'])
  assert.equal(afterSwitch.windows[0].usedPct, 5)
  assert.equal(afterSwitch.accounts.find((a) => a.id === 'acc-2').active, true)

  // Switch-pool toggle & auto-switch toggle also forward over E2EE remote RPC
  const afterPool = await clientController.setAccountSwitchPool({ accountId: 'acc-1', enabled: false })
  assert.equal(afterPool.accounts.find((a) => a.id === 'acc-1').inSwitchPool, false)
  const afterAutoToggle = await clientController.setAutoSwitchEnabled({ enabled: true })
  assert.equal(afterAutoToggle.autoSwitchEnabled, true)

  // Recursion protection: client in remote mode refuses incoming remoteRpc
  await assert.rejects(() => clientController.handleRemoteRpc({ op: 'quota.get' }), /remote-mirror mode/)

  clientController.dispose()
  hostController.dispose()
})

test('parseResetGeminiRss extracts only Gemini reset items and ignores policy items', async () => {
  const { parseResetGeminiRss, latestResetEventFromRss } = await import('./global-reset.mjs')
  const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <item>
      <title>Gemini limit change (all plans) — 2026-12-02</title>
      <guid>policy-1</guid>
      <pubDate>Wed, 02 Dec 2026 02:00:00 GMT</pubDate>
      <category>policy</category>
      <description>Cache hit rate improved by 5%.</description>
    </item>
    <item>
      <title>Gemini quota reset (all plans) — 2026-12-01</title>
      <link>https://resetgemini.com/resets/2026-12-01/</link>
      <guid>resetgemini-2127648858826223888</guid>
      <pubDate>Tue, 01 Dec 2026 06:19:52 GMT</pubDate>
      <category>reset</category>
      <description>Resetting Gemini quota on AGY for all users</description>
    </item>
    <item>
      <title>Gemini quota reset (paid plans) — 2026-11-26</title>
      <link>https://resetgemini.com/resets/2026-11-26/</link>
      <guid>resetgemini-2125851902009311306</guid>
      <pubDate>Thu, 26 Nov 2026 07:19:24 GMT</pubDate>
      <category>reset</category>
      <description>Resetting Gemini quota for Pro &amp; Ultra users</description>
    </item>
  </channel>
</rss>`
  const events = parseResetGeminiRss(sampleRss)
  assert.equal(events.length, 2)
  assert.equal(events[0].guid, 'resetgemini-2127648858826223888')
  assert.equal(events[0].scope, 'all')
  assert.equal(events[0].pubDate, '2026-12-01T06:19:52.000Z')
  assert.equal(events[1].guid, 'resetgemini-2125851902009311306')
  assert.equal(events[1].scope, 'paid')
  assert.equal(latestResetEventFromRss(sampleRss).guid, 'resetgemini-2127648858826223888')
})

test('applyGlobalGeminiResetToCache clears only older Gemini windows and preserves Claude/GPT usage', async () => {
  const { applyGlobalGeminiResetToCache } = await import('./global-reset.mjs')
  const { sanitizeStoredCache } = await import('./index.mjs')
  const cache = sanitizeStoredCache({
    accounts: {
      oldAcc: {
        id: 'oldAcc',
        label: 'old@example.com',
        updatedAt: '2026-11-30T10:00:00.000Z',
        windows: [
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 100, resetsAt: '2026-12-01T01:00:00.000Z' },
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 95, resetsAt: '2026-12-05T00:00:00.000Z' },
          { id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 62, resetsAt: '2026-12-01T12:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 80, resetsAt: '2026-12-06T00:00:00.000Z' }
        ]
      },
      freshAcc: {
        id: 'freshAcc',
        label: 'fresh@example.com',
        updatedAt: '2026-12-01T09:00:00.000Z',
        windows: [
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 45, resetsAt: '2026-12-01T14:00:00.000Z' }
        ]
      },
      freeAcc: {
        id: 'freeAcc',
        label: 'free@example.com',
        updatedAt: '2026-11-30T10:00:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 90, resetsAt: '2026-12-05T00:00:00.000Z' }
        ]
      }
    }
  })
  const resetEvent = {
    guid: 'resetgemini-paid-1',
    title: 'Gemini quota reset (paid plans) — 2026-12-01',
    link: 'https://resetgemini.com/resets/2026-12-01/',
    pubDate: '2026-12-01T06:19:52.000Z',
    resetAtMs: Date.parse('2026-12-01T06:19:52.000Z'),
    scope: 'paid'
  }
  const accounts = [
    { id: 'oldAcc', plan: 'Ultra 20x' },
    { id: 'freshAcc', plan: 'Pro' },
    { id: 'freeAcc', plan: 'Free' }
  ]
  const first = applyGlobalGeminiResetToCache(cache, resetEvent, accounts, { nowMs: Date.parse('2026-12-01T10:00:00.000Z') })
  assert.equal(first.applied, true)
  assert.deepEqual(first.affectedAccountIds, ['oldAcc'])

  // oldAcc: Gemini usage cleared to 0%, future resetsAt preserved, past resetsAt cleared, Claude/GPT untouched!
  const oldWindows = cache.accounts.oldAcc.windows
  assert.equal(oldWindows.find((w) => w.id === 'gemini-5h').usedPct, 0)
  assert.equal(oldWindows.find((w) => w.id === 'gemini-5h').resetsAt, null)
  assert.equal(oldWindows.find((w) => w.id === 'gemini-5h').globalResetAt, '2026-12-01T06:19:52.000Z')
  assert.equal(oldWindows.find((w) => w.id === 'gemini-weekly').usedPct, 0)
  assert.equal(oldWindows.find((w) => w.id === 'gemini-weekly').resetsAt, '2026-12-05T00:00:00.000Z')
  assert.equal(oldWindows.find((w) => w.id === 'gemini-weekly').globalResetAt, '2026-12-01T06:19:52.000Z')
  assert.equal(oldWindows.find((w) => w.id === '3p-5h').usedPct, 62)
  assert.equal(oldWindows.find((w) => w.id === '3p-weekly').usedPct, 80)

  // In-memory helper obeys the same rule: keep future reset times, drop elapsed ones, leave Claude/GPT intact.
  const { clearGeminiWindowsForGlobalReset } = await import('./global-reset.mjs')
  const clearedInMemory = clearGeminiWindowsForGlobalReset(
    [
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 55, resetsAt: '2026-12-01T05:00:00.000Z' },
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 70, resetsAt: '2026-12-06T00:00:00.000Z' },
      { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 40, resetsAt: '2026-12-07T00:00:00.000Z' }
    ],
    '2026-12-01T06:19:52.000Z'
  )
  assert.equal(clearedInMemory.find((w) => w.id === 'gemini-5h').resetsAt, null)
  assert.equal(clearedInMemory.find((w) => w.id === 'gemini-weekly').resetsAt, '2026-12-06T00:00:00.000Z')
  assert.equal(clearedInMemory.find((w) => w.id === '3p-weekly').usedPct, 40)
  assert.equal(clearedInMemory.find((w) => w.id === '3p-weekly').resetsAt, '2026-12-07T00:00:00.000Z')

  // freshAcc refreshed AFTER reset: untouched!
  assert.equal(cache.accounts.freshAcc.windows[0].usedPct, 45)
  // freeAcc skipped because scope=paid!
  assert.equal(cache.accounts.freeAcc.windows[0].usedPct, 90)

  // Idempotent: same guid does not re-apply.
  const second = applyGlobalGeminiResetToCache(cache, resetEvent, accounts)
  assert.equal(second.applied, false)
  assert.equal(second.alreadyApplied, true)
})

test('switch candidate ranks strictly by highest usable Gemini remaining, ignoring Claude/GPT and skipping exhausted 5h or weekly', async () => {
  const { selectBestSwitchCandidate } = await import('./global-reset.mjs')
  const nowMs = Date.parse('2026-12-04T12:00:00.000Z')
  const weekly = (id, group, usedPct) => ({
    id,
    group,
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  const fiveHour = (id, group, usedPct, resetsAt = '2026-12-04T15:00:00.000Z') => ({
    id,
    group,
    window: '5h',
    usedPct,
    resetsAt
  })
  const account = (id, windows, extra = {}) => ({
    id,
    origin: 'orca',
    active: false,
    inSwitchPool: true,
    updatedAt: '2026-12-04T11:00:00.000Z',
    windows,
    ...extra
  })
  const best = selectBestSwitchCandidate(
    [
      account('five-hour-exhausted', [
        weekly('gemini-weekly', 'Gemini', 20),
        fiveHour('gemini-5h', 'Gemini', 98),
        weekly('3p-weekly', 'Claude/GPT', 0)
      ]),
      account('weekly-exhausted', [
        weekly('gemini-weekly', 'Gemini', 99),
        fiveHour('gemini-5h', 'Gemini', 0),
        weekly('3p-weekly', 'Claude/GPT', 10)
      ]),
      account('opus-empty-best-gemini', [
        weekly('gemini-weekly', 'Gemini', 40),
        fiveHour('gemini-5h', 'Gemini', 0),
        weekly('3p-weekly', 'Claude/GPT', 100)
      ]),
      account('mid-gemini', [
        weekly('gemini-weekly', 'Gemini', 55),
        fiveHour('gemini-5h', 'Gemini', 10),
        weekly('3p-weekly', 'Claude/GPT', 0)
      ]),
      account('current', [weekly('gemini-weekly', 'Gemini', 10), weekly('3p-weekly', 'Claude/GPT', 10)], { active: true })
    ],
    { nowMs, currentAccountId: 'current', maxUsedPct: 98 }
  )
  assert.equal(best.candidate.id, 'opus-empty-best-gemini')
  assert.equal(best.geminiRemainingPct, 60)
  assert.equal(best.balancePct, 60)
  assert.equal(best.eligibleCount, 2)

  // Once the 5h window's reset time has passed, that account becomes eligible again based on its weekly Gemini remaining.
  const afterFiveHourReset = selectBestSwitchCandidate(
    [
      account('five-hour-recovered', [
        weekly('gemini-weekly', 'Gemini', 20),
        fiveHour('gemini-5h', 'Gemini', 100, '2026-12-04T11:30:00.000Z'),
        weekly('3p-weekly', 'Claude/GPT', 100)
      ]),
      account('mid-gemini', [
        weekly('gemini-weekly', 'Gemini', 55),
        fiveHour('gemini-5h', 'Gemini', 0),
        weekly('3p-weekly', 'Claude/GPT', 0)
      ])
    ],
    { nowMs, maxUsedPct: 98 }
  )
  assert.equal(afterFiveHourReset.candidate.id, 'five-hour-recovered')
  assert.equal(afterFiveHourReset.geminiRemainingPct, 80)

  // Equal usable Gemini remaining prefers higher weekly Gemini remaining.
  const tie = selectBestSwitchCandidate(
    [
      account('weekly-tight', [
        weekly('gemini-weekly', 'Gemini', 60),
        fiveHour('gemini-5h', 'Gemini', 0),
        weekly('3p-weekly', 'Claude/GPT', 0)
      ]),
      account('weekly-roomy', [
        weekly('gemini-weekly', 'Gemini', 20),
        fiveHour('gemini-5h', 'Gemini', 60),
        weekly('3p-weekly', 'Claude/GPT', 100)
      ])
    ],
    { nowMs, maxUsedPct: 98 }
  )
  assert.equal(tie.candidate.id, 'weekly-roomy')
  assert.equal(tie.geminiRemainingPct, 40)

  const skippedDead = selectBestSwitchCandidate(
    [
      account('dead-full', [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)], {
        lastError: { kind: 'signed_out', message: '登录失效' }
      }),
      account('live', [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)])
    ],
    { nowMs }
  )
  assert.equal(skippedDead.candidate.id, 'live')
  assert.equal(skippedDead.eligibleCount, 1)

  const skippedTos = selectBestSwitchCandidate(
    [
      account('banned-full', [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)], {
        lastError: { kind: 'tos_disabled', message: '账号因违反服务条款已停用' }
      }),
      account('live', [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)])
    ],
    { nowMs }
  )
  assert.equal(skippedTos.candidate.id, 'live')
  assert.equal(skippedTos.eligibleCount, 1)

  const skippedEmpty = selectBestSwitchCandidate(
    [
      account('empty-full', [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)], {
        lastError: { kind: 'no_quota', message: '读不到额度' }
      }),
      account('live', [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)])
    ],
    { nowMs }
  )
  assert.equal(skippedEmpty.candidate.id, 'live')
  assert.equal(skippedEmpty.eligibleCount, 1)
})

test('a weekly 0% older than 6 hours keeps EDF priority on earlier deadline while losing same-deadline ties to fresh readings', async () => {
  const { selectBestSwitchCandidate, SWITCH_READING_MAX_AGE_MS } = await import('./global-reset.mjs')
  const nowMs = Date.parse('2026-12-05T06:00:00.000Z')
  const weekly = (id, group, usedPct, extra = {}) => ({
    id,
    group,
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z',
    ...extra
  })
  const account = (id, updatedAt, windows) => ({
    id,
    origin: 'orca',
    active: false,
    inSwitchPool: true,
    updatedAt,
    windows
  })
  const freshAt = new Date(nowMs - 60 * 60 * 1000).toISOString()
  const staleAt = new Date(nowMs - SWITCH_READING_MAX_AGE_MS - 1).toISOString()
  const edgeAt = new Date(nowMs - SWITCH_READING_MAX_AGE_MS).toISOString()

  // Same deadline hour: fresh reading wins the tie over stale 0%, while stale 0% remains eligible.
  const staleZero = selectBestSwitchCandidate(
    [
      account('stale-zero', staleAt, [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)]),
      account('fresh-partial', freshAt, [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)])
    ],
    { nowMs }
  )
  assert.equal(staleZero.candidate.id, 'fresh-partial')
  assert.equal(staleZero.eligibleCount, 2)

  // Earlier deadline: idle stale 0% (resets in 2d) beats fresher partial (resets in 6d).
  const earlierStaleZero = selectBestSwitchCandidate(
    [
      account('idle-soon', staleAt, [
        weekly('gemini-weekly', 'Gemini', 0, { resetsAt: '2026-12-07T06:00:00.000Z' }),
        weekly('3p-weekly', 'Claude/GPT', 38, { resetsAt: '2026-12-07T12:00:00.000Z' })
      ]),
      account('fresh-later', freshAt, [
        weekly('gemini-weekly', 'Gemini', 18, { resetsAt: '2026-12-11T06:00:00.000Z' }),
        weekly('3p-weekly', 'Claude/GPT', 100, { resetsAt: '2026-12-05T14:00:00.000Z' })
      ])
    ],
    { nowMs }
  )
  assert.equal(earlierStaleZero.candidate.id, 'idle-soon')
  assert.equal(earlierStaleZero.eligibleCount, 2)

  // Missing updatedAt without a reset mark remains unknown.
  const undatedZero = selectBestSwitchCandidate(
    [account('undated-zero', null, [weekly('gemini-weekly', 'Gemini', 0)])],
    { nowMs }
  )
  assert.equal(undatedZero.candidate, null)
  assert.equal(undatedZero.eligibleCount, 0)

  // Previously exhausted account whose reset passed > 6 hours ago stays eligible instead of disappearing.
  const postResetPassed = selectBestSwitchCandidate(
    [
      account('post-reset', '2026-12-01T00:00:00.000Z', [
        weekly('gemini-weekly', 'Gemini', 95, { resetsAt: '2026-12-04T20:00:00.000Z' })
      ])
    ],
    { nowMs }
  )
  assert.equal(postResetPassed.candidate.id, 'post-reset')
  assert.equal(postResetPassed.geminiRemainingPct, 100)

  const freshZero = selectBestSwitchCandidate(
    [
      account('fresh-zero', freshAt, [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)]),
      account('fresh-partial', freshAt, [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)])
    ],
    { nowMs }
  )
  assert.equal(freshZero.candidate.id, 'fresh-zero')

  const edge = selectBestSwitchCandidate(
    [account('edge-zero', edgeAt, [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)])],
    { nowMs }
  )
  assert.equal(edge.candidate.id, 'edge-zero')

  const staleNonZero = selectBestSwitchCandidate(
    [account('stale-used', staleAt, [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)])],
    { nowMs }
  )
  assert.equal(staleNonZero.candidate.id, 'stale-used')
  assert.equal(staleNonZero.balancePct, 60)

  const resetMark = selectBestSwitchCandidate(
    [
      account('reset-mark', staleAt, [
        weekly('gemini-weekly', 'Gemini', 0, { resetsAt: null, globalResetAt: '2026-12-05T06:00:00.000Z' }),
        weekly('3p-weekly', 'Claude/GPT', 40)
      ])
    ],
    { nowMs }
  )
  assert.equal(resetMark.candidate.id, 'reset-mark')
  assert.equal(resetMark.geminiRemainingPct, 100)
  assert.equal(resetMark.balancePct, 100)
})

test('signed-out account is listed last after usable accounts', async () => {
  const { mergeAccountsWithCache } = await import('./index.mjs')
  const weekly = (id, usedPct) => ({
    id,
    group: id.startsWith('3p') ? 'Claude/GPT' : 'Gemini',
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  const rows = mergeAccountsWithCache(
    {
      accounts: [
        { id: 'live', label: 'live@example.com', active: true },
        { id: 'fresh', label: 'fresh@example.com', active: false },
        { id: 'dead', label: 'dead@example.com', active: false }
      ]
    },
    [weekly('gemini-weekly', 10), weekly('3p-weekly', 10)],
    {
      nowMs: Date.parse('2026-12-04T12:00:00.000Z'),
      activeStatus: 'ok',
      activeUpdatedAt: '2026-12-04T12:00:00.000Z',
      credentialIds: ['live', 'fresh', 'dead'],
      cache: {
        accounts: {
          fresh: {
            id: 'fresh',
            updatedAt: '2026-12-04T12:00:00.000Z',
            windows: [weekly('gemini-weekly', 1), weekly('3p-weekly', 1)]
          },
          dead: {
            id: 'dead',
            updatedAt: '2026-12-01T00:00:00.000Z',
            windows: [weekly('gemini-weekly', 0), weekly('3p-weekly', 0)],
            lastError: { kind: 'signed_out', message: '登录已失效' }
          }
        },
        extraAccounts: [],
        credentialAccountIds: ['live', 'fresh', 'dead'],
        accountMeta: {},
        switchPoolDisabledIds: []
      }
    }
  )
  assert.deepEqual(
    rows.map((row) => row.id),
    ['live', 'fresh', 'dead']
  )
})

test('Terms-of-Service account is listed last after usable accounts', async () => {
  const { mergeAccountsWithCache } = await import('./index.mjs')
  const weekly = (id, usedPct) => ({
    id,
    group: id.startsWith('3p') ? 'Claude/GPT' : 'Gemini',
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  const rows = mergeAccountsWithCache(
    {
      accounts: [
        { id: 'live', label: 'live@example.com', active: true },
        { id: 'fresh', label: 'fresh@example.com', active: false },
        { id: 'banned', label: 'banned@example.com', active: false }
      ]
    },
    [weekly('gemini-weekly', 10), weekly('3p-weekly', 10)],
    {
      nowMs: Date.parse('2026-12-04T12:00:00.000Z'),
      activeStatus: 'ok',
      activeUpdatedAt: '2026-12-04T12:00:00.000Z',
      credentialIds: ['live', 'fresh', 'banned'],
      cache: {
        accounts: {
          fresh: {
            id: 'fresh',
            updatedAt: '2026-12-04T12:00:00.000Z',
            windows: [weekly('gemini-weekly', 1), weekly('3p-weekly', 1)]
          },
          banned: {
            id: 'banned',
            updatedAt: '2026-12-01T00:00:00.000Z',
            windows: [weekly('gemini-weekly', 0), weekly('3p-weekly', 0)],
            lastError: { kind: 'tos_disabled', message: '账号因违反服务条款已停用' }
          }
        },
        extraAccounts: [],
        credentialAccountIds: ['live', 'fresh', 'banned'],
        accountMeta: {},
        switchPoolDisabledIds: []
      }
    }
  )
  assert.deepEqual(
    rows.map((row) => row.id),
    ['live', 'fresh', 'banned']
  )
  assert.equal(rows.find((row) => row.id === 'banned').recommendedSwitch, false)
})

test('active account keeps a Terms of Service mark after quota still reads', async () => {
  const storage = new Map()
  const notifications = []
  const logs = []
  const windows = [
    {
      id: 'gemini-weekly',
      group: 'Gemini',
      groupShort: 'Gm',
      window: 'weekly',
      windowLabel: '每周',
      summary: true,
      label: 'Gemini 每周',
      usedPct: 2,
      resetsAt: '2026-12-08T06:32:29Z'
    },
    {
      id: '3p-weekly',
      group: 'Claude/GPT',
      groupShort: '3p',
      window: 'weekly',
      windowLabel: '每周',
      summary: true,
      label: 'Claude/GPT 每周',
      usedPct: 14,
      resetsAt: '2026-12-08T01:53:52Z'
    }
  ]
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-florian': {
        id: 'acc-florian',
        label: 'banned@example.com',
        email: 'banned@example.com',
        updatedAt: '2026-12-05T02:42:46.000Z',
        windows
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-florian'],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: false,
    lastGlobalReset: null
  })
  let hit = Date.parse('2026-12-05T02:43:09.000Z')
  const orca = {
    log: (line) => logs.push(line),
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: false, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        if (method === 'secrets.get') return { value: 'saved-token' }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-05T03:00:00.000Z'),
    fetchRoster: async () => ({
      activeAccountId: 'acc-florian',
      selectedAccountId: 'acc-florian',
      accounts: [
        { id: 'acc-florian', label: 'banned@example.com', email: 'banned@example.com', active: true, origin: 'orca' }
      ]
    }),
    fetchQuota: async () => ({ windows }),
    findServiceDisabled: async () => hit,
    probeServiceDisabled: async () => false,
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.hydrateFromCache()
  const first = await controller.refresh({ reason: 'poll' })
  assert.equal(first.status, 'ok')
  assert.equal(first.lastError.kind, 'tos_disabled')
  assert.equal(first.lastError.message, '账号因违反服务条款已停用')
  assert.equal(first.windows.length, 2)
  assert.equal(first.accounts.find((account) => account.active).lastError.kind, 'tos_disabled')
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].title, /已停用/)
  assert.equal(logs.some((line) => line.includes('@')), false)
  assert.match(logs.join('\n'), /service disabled \(tos, acc-flor/)
  hit = null
  const second = await controller.refresh({ reason: 'poll' })
  assert.equal(second.lastError.kind, 'tos_disabled')
  assert.equal(notifications.length, 1)
  const cleared = await controller.refresh({ reason: 'panel-refresh' })
  assert.equal(cleared.lastError, null)
  assert.equal(cleared.status, 'ok')
  controller.dispose()
})

test('switch hops off a Terms of Service account without calling it a dead login', async () => {
  const storage = new Map()
  const notifications = []
  const logs = []
  const switched = []
  let activeId = 'acc-main'
  const weekly = (id, group, usedPct) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window: 'weekly',
    windowLabel: '每周',
    summary: true,
    label: `${group} 每周`,
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-05T01:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 20), weekly('3p-weekly', 'Claude/GPT', 20)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: false,
    lastGlobalReset: null
  })
  const orca = {
    log: (line) => logs.push(line),
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: false, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-05T03:00:00.000Z'),
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-banned', label: 'banned@example.com', email: 'banned@example.com', active: activeId === 'acc-banned', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-banned') {
        const error = new Error('This service has been disabled in this account for violation of Terms of Service.')
        error.kind = 'tos_disabled'
        throw error
      }
      return { windows: [weekly('gemini-weekly', 'Gemini', 20), weekly('3p-weekly', 'Claude/GPT', 20)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.hydrateFromCache()
  const after = await controller.selectAccount('acc-banned', { autoAdvance: true })
  assert.deepEqual(switched, ['acc-banned', 'acc-good'])
  assert.equal(after.status, 'ok')
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-good')
  assert.equal(after.accounts.find((account) => account.id === 'acc-banned').lastError.kind, 'tos_disabled')
  assert.ok(notifications.some((note) => note.title.includes('已停用') && note.body.includes('正在切下一个')))
  assert.equal(notifications.some((note) => note.title.includes('登录失效') || note.body.includes('无法登录')), false)
  assert.equal(logs.some((line) => line.includes('@')), false)
  controller.dispose()
})

test('manual selectAccount stays on the chosen account without auto-hopping even when it is unusable', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const switched = []
  let activeId = 'acc-main'
  const weekly = (id, group, usedPct) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-05T01:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 20), weekly('3p-weekly', 'Claude/GPT', 20)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: false, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-05T03:00:00.000Z'),
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-banned', label: 'banned@example.com', email: 'banned@example.com', active: activeId === 'acc-banned', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-banned') {
        const error = new Error('This service has been disabled in this account for violation of Terms of Service.')
        error.kind = 'tos_disabled'
        throw error
      }
      return { windows: [weekly('gemini-weekly', 'Gemini', 20)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.loadConfig()
  await controller.hydrateFromCache()
  // Legacy cached autoSwitchOverride: true is ignored so settings.autoSwitchEnabled: false is respected.
  assert.equal(controller.getPublicState().autoSwitchEnabled, false)
  const after = await controller.selectAccount('acc-banned')
  assert.deepEqual(switched, ['acc-banned'])
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-banned')
  assert.equal(after.accounts.find((account) => account.id === 'acc-banned').lastError.kind, 'tos_disabled')
  controller.dispose()
})

test('auto-switch stays off by default even with legacy cache override, and follows settings changes immediately', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const switched = []
  let activeId = 'acc-main'
  let settingEnabled = false
  const geminiWindow = (usedPct) => ({
    id: 'gemini-5h',
    group: 'Gemini',
    groupShort: 'Gm',
    window: '5h',
    windowLabel: '5 小时',
    summary: true,
    label: 'Gemini 5 小时',
    usedPct,
    resetsAt: '2026-12-06T00:00:00.000Z'
  })
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-05T02:00:00.000Z',
        windows: [geminiWindow(10)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: settingEnabled, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-05T03:00:00.000Z'),
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => ({ windows: [geminiWindow(activeId === 'acc-main' ? 100 : 10)] }),
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.loadConfig()
  await controller.hydrateFromCache()
  // Even with 100% Gemini usage and legacy autoSwitchOverride: true, auto-switch stays OFF.
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, [])
  assert.equal(controller.getPublicState().autoSwitchEnabled, false)

  // Opting in via Settings enables auto-switch on the next poll.
  settingEnabled = true
  await controller.handleSettingsChanged()
  assert.equal(controller.getPublicState().autoSwitchEnabled, true)
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-good'])
  controller.dispose()
})

test('switch pool exclusion, one-click switchNext, and auto-switch respect excluded accounts and global reset', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const notifications = []
  const switched = []
  let activeId = 'acc-main'
  let nowMs = Date.parse('2026-12-01T08:00:00.000Z')

  // Seed cache: backup-1 (family, 0% Gemini) and backup-2 (exhausted before global reset, 75% Claude/GPT)
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-family': {
        id: 'acc-family',
        label: 'family@example.com',
        updatedAt: '2026-11-30T12:00:00.000Z',
        windows: [
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 0, resetsAt: '2026-12-02T00:00:00.000Z' },
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-08T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 0, resetsAt: '2026-12-08T00:00:00.000Z' }
        ]
      },
      'acc-backup': {
        id: 'acc-backup',
        label: 'backup@example.com',
        updatedAt: '2026-11-30T12:00:00.000Z',
        windows: [
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 100, resetsAt: '2026-12-02T00:00:00.000Z' },
          { id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 75, resetsAt: '2026-12-02T00:00:00.000Z' },
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 100, resetsAt: '2026-12-08T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 75, resetsAt: '2026-12-08T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {
      'acc-family': { plan: 'Ultra 20x（家庭组）' },
      'acc-backup': { plan: 'Ultra 20x' }
    },
    switchPoolDisabledIds: [],
    autoSwitchOverride: null,
    lastGlobalReset: null
  })

  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: false, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: true } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }

  let rssXml = ''
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-family', label: 'family@example.com', email: 'family@example.com', active: activeId === 'acc-family', origin: 'orca' },
        { id: 'acc-backup', label: 'backup@example.com', email: 'backup@example.com', active: activeId === 'acc-backup', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => ({
      windows: [
        {
          id: 'gemini-5h',
          group: 'Gemini',
          groupShort: 'Gm',
          window: '5h',
          windowLabel: '5 小时',
          summary: true,
          label: 'Gemini 5 小时',
          usedPct: activeId === 'acc-main' ? 100 : 0,
          resetsAt: '2026-12-02T00:00:00.000Z'
        },
        {
          id: '3p-5h',
          group: 'Claude/GPT',
          groupShort: '3p',
          window: '5h',
          windowLabel: '5 小时',
          summary: true,
          label: 'Claude/GPT 5 小时',
          usedPct: activeId === 'acc-main' ? 10 : 75,
          resetsAt: '2026-12-02T00:00:00.000Z'
        }
      ]
    }),
    fetchGlobalResetFeed: async () => rssXml,
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  // Exclude family-group account from switch pool
  await controller.setAccountSwitchPool({ accountId: 'acc-family', enabled: false })
  const afterExclude = controller.getPublicState()
  assert.equal(afterExclude.accounts.find((a) => a.id === 'acc-family').inSwitchPool, false)
  // acc-backup is 100% exhausted and acc-family is excluded -> no eligible switch candidate yet!
  await assert.rejects(() => controller.switchToNextAccount({ allowUnread: false }), /暂无有 Gemini 额度的备用账号/)

  // Now ResetGemini publishes a global Gemini reset!
  rssXml = `<?xml version="1.0"?><rss version="2.0"><channel><item>
    <title>Gemini quota reset (all plans) — 2026-12-01</title>
    <guid>resetgemini-live-1</guid>
    <pubDate>Tue, 01 Dec 2026 06:19:52 GMT</pubDate>
    <category>reset</category>
    <description>Resetting Gemini quota on AGY for all users</description>
  </item></channel></rss>`

  const afterReset = await controller.checkGlobalReset({ force: true })
  const backupAfterReset = afterReset.accounts.find((a) => a.id === 'acc-backup')
  // Gemini cleared to 0%, Claude/GPT stayed 75%, and backup is now recommended!
  assert.equal(backupAfterReset.windows.find((w) => w.id === 'gemini-5h').usedPct, 0)
  assert.equal(backupAfterReset.windows.find((w) => w.id === '3p-5h').usedPct, 75)
  assert.equal(afterReset.recommendedSwitchAccountId, 'acc-backup')

  // Enable auto-switch -> active acc-main is at 100% Gemini -> auto-switches straight to acc-backup (skipping excluded acc-family)!
  await controller.refresh({ reason: 'poll' })
  const afterAuto = await controller.setAutoSwitchEnabled({ enabled: true })
  assert.deepEqual(switched, ['acc-backup'])
  assert.equal(afterAuto.accounts.find((a) => a.id === 'acc-backup').active, true)
  assert.equal(afterAuto.lastAutoSwitch.toId, 'acc-backup')
  assert.ok(notifications.some((n) => n.title.includes('自动切号')))
  assert.ok(notifications.some((n) => n.title.includes('全局额度已重置')))

  controller.dispose()
})

test('switch skips a dead login, notifies, and lands on the next pooled account', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const notifications = []
  const switched = []
  const logs = []
  let activeId = 'acc-main'
  const nowMs = Date.parse('2026-12-04T10:33:29.000Z')
  const geminiWindow = (usedPct) => ({
    id: 'gemini-5h',
    group: 'Gemini',
    groupShort: 'Gm',
    window: '5h',
    windowLabel: '5 小时',
    summary: true,
    label: 'Gemini 5 小时',
    usedPct,
    resetsAt: '2026-12-05T00:00:00.000Z'
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-dead': {
        id: 'acc-dead',
        label: 'dead@example.com',
        email: 'dead@example.com',
        updatedAt: '2026-12-04T10:00:00.000Z',
        windows: [
          geminiWindow(0),
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      },
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-04T08:00:00.000Z',
        windows: [
          geminiWindow(15),
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  const orca = {
    log: (line) => logs.push(line),
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-dead', label: 'dead@example.com', email: 'dead@example.com', active: activeId === 'acc-dead', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-dead') {
        const error = new Error('token refresh failed: oauth2: "invalid_grant"')
        error.kind = 'signed_out'
        throw error
      }
      return { windows: [geminiWindow(activeId === 'acc-main' ? 98 : 15)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-dead', 'acc-good'])
  assert.equal(after.status, 'ok')
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-good')
  assert.equal(after.lastAutoSwitch.toId, 'acc-good')
  assert.equal(after.accounts.find((account) => account.id === 'acc-dead').lastError.kind, 'signed_out')
  assert.ok(notifications.some((note) => note.title.includes('登录失效') && note.body.includes('dead@example.com')))
  assert.ok(notifications.some((note) => note.title.includes('已切到可用账号') && note.body.includes('good@example.com')))
  assert.equal(logs.some((line) => line.includes('@')), false)
  controller.dispose()
})

test('switch stops and notifies when every pooled login is dead', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const notifications = []
  const switched = []
  let activeId = 'acc-main'
  const nowMs = Date.parse('2026-12-04T10:33:29.000Z')
  const window = {
    id: 'gemini-5h',
    group: 'Gemini',
    groupShort: 'Gm',
    window: '5h',
    windowLabel: '5 小时',
    summary: true,
    label: 'Gemini 5 小时',
    usedPct: 0,
    resetsAt: '2026-12-05T00:00:00.000Z'
  }
  const storage = new Map()
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-dead': {
        id: 'acc-dead',
        label: 'dead@example.com',
        updatedAt: '2026-12-04T10:00:00.000Z',
        windows: [
          { ...window },
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-dead', label: 'dead@example.com', email: 'dead@example.com', active: activeId === 'acc-dead', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-dead') {
        const error = new Error('not logged in')
        error.kind = 'signed_out'
        throw error
      }
      return { windows: [{ ...window, usedPct: 98 }] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-dead'])
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-dead')
  assert.ok(notifications.some((note) => note.title.includes('没有可登录的备用号')))
  controller.dispose()
})

test('signed-out active account switches away without waiting for 98% Gemini', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const notifications = []
  const switched = []
  let activeId = 'acc-bad'
  const nowMs = Date.parse('2026-12-05T06:00:00.000Z')
  const weekly = (id, group, usedPct) => ({
    id,
    group,
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  const storage = new Map()
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-bad': {
        id: 'acc-bad',
        label: 'bad@example.com',
        email: 'bad@example.com',
        updatedAt: '2026-12-05T05:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)]
      },
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-05T05:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      chatAgySignedOut: activeId === 'acc-bad',
      accounts: [
        { id: 'acc-bad', label: 'bad@example.com', email: 'bad@example.com', active: activeId === 'acc-bad', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-bad') {
        const error = new Error('token refresh failed: oauth2: "invalid_grant"')
        error.kind = 'signed_out'
        throw error
      }
      return { windows: [weekly('gemini-weekly', 'Gemini', 40), weekly('3p-weekly', 'Claude/GPT', 40)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-good'])
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-good')
  assert.equal(after.accounts.find((account) => account.id === 'acc-bad').lastError.kind, 'signed_out')
  assert.equal(after.accounts.find((account) => account.id === 'acc-good').lastError, null)
  assert.ok(notifications.some((note) => note.title.includes('自动切号') && note.body.includes('登录失效')))
  controller.dispose()
})

test('no quota on the active account auto-switches even when its cache still looks full', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const notifications = []
  const switched = []
  let activeId = 'acc-bad'
  const nowMs = Date.parse('2026-12-05T08:00:00.000Z')
  const weekly = (id, group, usedPct) => ({
    id,
    group,
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  const storage = new Map()
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-bad': {
        id: 'acc-bad',
        label: 'bad@example.com',
        email: 'bad@example.com',
        updatedAt: '2026-12-05T07:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 0), weekly('3p-weekly', 'Claude/GPT', 0)]
      },
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-05T07:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 34), weekly('3p-weekly', 'Claude/GPT', 0)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-bad', label: 'bad@example.com', email: 'bad@example.com', active: activeId === 'acc-bad', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-bad') {
        const error = new Error('agy did not report quota.')
        error.kind = 'no_quota'
        throw error
      }
      return { windows: [weekly('gemini-weekly', 'Gemini', 34), weekly('3p-weekly', 'Claude/GPT', 0)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-good'])
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-good')
  assert.equal(after.accounts.find((account) => account.id === 'acc-bad').lastError.kind, 'no_quota')
  assert.ok(notifications.some((note) => note.title.includes('自动切号') && note.body.includes('读不到额度')))
  controller.dispose()
})

test('account drift with no saved reading auto-switches to a pooled account', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const switched = []
  let activeId = 'acc-empty'
  const nowMs = Date.parse('2026-12-05T08:00:00.000Z')
  const weekly = (id, group, usedPct) => ({
    id,
    group,
    window: 'weekly',
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })
  const storage = new Map()
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-good': {
        id: 'acc-good',
        label: 'good@example.com',
        email: 'good@example.com',
        updatedAt: '2026-12-05T07:00:00.000Z',
        windows: [weekly('gemini-weekly', 'Gemini', 32), weekly('3p-weekly', 'Claude/GPT', 0)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') return { ok: true }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId === 'acc-empty' ? null : activeId,
      selectedAccountId: activeId,
      nativeDrifted: activeId === 'acc-empty',
      currentAccount: activeId === 'acc-empty' ? { email: null, identityKnown: false, unread: true } : { email: 'good@example.com', identityKnown: true, unread: false },
      accounts: [
        { id: 'acc-empty', label: 'empty@example.com', email: 'empty@example.com', active: activeId === 'acc-empty', origin: 'orca' },
        { id: 'acc-good', label: 'good@example.com', email: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => ({ windows: [weekly('gemini-weekly', 'Gemini', 32), weekly('3p-weekly', 'Claude/GPT', 0)] }),
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-good'])
  assert.equal(after.status, 'ok')
  assert.equal(after.accounts.find((account) => account.active).id, 'acc-good')
  controller.dispose()
})

test('a successful quota read clears a signed-out mark from chatAgySignedOut', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const switched = []
  const storage = new Map()
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-main': {
        id: 'acc-main',
        label: 'main@example.com',
        email: 'main@example.com',
        updatedAt: '2026-12-05T05:00:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-05T06:00:00.000Z'),
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-main',
      selectedAccountId: 'acc-main',
      chatAgySignedOut: true,
      accounts: [{ id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: true, origin: 'orca' }]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
    },
    fetchQuota: async () => ({
      windows: [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' },
        { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' }
      ]
    }),
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })
  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, [])
  assert.equal(after.status, 'ok')
  assert.equal(after.accounts.find((account) => account.id === 'acc-main').lastError, null)
  controller.dispose()
})

test('low-quota notification is once per account until that account drops below the warn line', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const notifications = []
  const storage = new Map()
  let usedPct = 100
  const windowsFor = () => [
    { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', label: 'Gemini 每周', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' },
    { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', label: 'Claude/GPT 每周', usedPct, resetsAt: '2026-12-10T00:00:00.000Z' }
  ]
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {},
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: false,
    lastGlobalReset: null
  })
  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: false, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false, warnThresholdPercent: 80 } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }
  const deps = {
    now: () => Date.parse('2026-12-05T06:00:00.000Z'),
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-main',
      selectedAccountId: 'acc-main',
      nativeActiveAccountId: 'acc-main',
      hasNativeActiveField: true,
      currentAccount: { email: 'main@example.com', identityKnown: true, unread: false },
      accounts: [{ id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: true, origin: 'orca' }]
    }),
    fetchQuota: async () => ({ windows: windowsFor() }),
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  }
  const first = createAgyQuotaController(orca, deps)
  await first.hydrateFromCache()
  await first.refresh({ reason: 'poll' })
  await first.refresh({ reason: 'poll' })
  first.dispose()
  assert.equal(notifications.filter((note) => note.title.includes('额度将尽')).length, 1)

  const restarted = createAgyQuotaController(orca, deps)
  await restarted.hydrateFromCache()
  await restarted.refresh({ reason: 'poll' })
  restarted.dispose()
  assert.equal(notifications.filter((note) => note.title.includes('额度将尽')).length, 1)

  usedPct = 10
  const recovered = createAgyQuotaController(orca, deps)
  await recovered.hydrateFromCache()
  await recovered.refresh({ reason: 'poll' })
  recovered.dispose()
  usedPct = 100
  const again = createAgyQuotaController(orca, deps)
  await again.hydrateFromCache()
  await again.refresh({ reason: 'poll' })
  again.dispose()
  assert.equal(notifications.filter((note) => note.title.includes('额度将尽')).length, 2)
})

test('cli.mjs status, reset-check, switch-next, and switch respect switch pool and atomic cache updates', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-cli-test-'))
  try {
    let activeId = 'acc-main'
    const selectedIds = []
    let restartedCount = 0

    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({
        autoSwitchThresholdPercent: 98,
        globalResetFeedUrl: 'https://resetgemini.com/rss.xml',
        subscriptionCsvPath: '/tmp/nonexistent-ledger.csv'
      })
    )
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        quotaCacheV1: {
          version: 1,
          accounts: {
            'acc-main': {
              id: 'acc-main',
              label: 'main@example.com',
              email: 'main@example.com',
              updatedAt: '2026-12-01T08:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 100, resetsAt: '2026-12-02T00:00:00.000Z' }
              ]
            },
            'acc-family': {
              id: 'acc-family',
              label: 'family@example.com',
              email: 'family@example.com',
              updatedAt: '2026-12-01T08:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 0, resetsAt: '2026-12-02T00:00:00.000Z' }
              ]
            },
            'acc-backup': {
              id: 'acc-backup',
              label: 'backup@example.com',
              email: 'backup@example.com',
              updatedAt: '2026-11-30T08:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 100, resetsAt: '2026-12-02T00:00:00.000Z' },
                { id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 50, resetsAt: '2026-12-02T00:00:00.000Z' },
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 100, resetsAt: '2026-12-08T00:00:00.000Z' },
                { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 50, resetsAt: '2026-12-08T00:00:00.000Z' }
              ]
            }
          },
          switchPoolDisabledIds: ['acc-family'],
          lastGlobalReset: null
        }
      })
    )

    const baseDeps = {
      dataDir,
      now: () => Date.parse('2026-12-01T10:00:00.000Z'),
      listRoster: async () => {
        const emailMap = {
          'acc-main': 'main@example.com',
          'acc-family': 'family@example.com',
          'acc-backup': 'backup@example.com'
        }
        return {
          activeAccountId: activeId,
          selectedAccountId: activeId,
          currentAccount: { email: emailMap[activeId], subject: null, identityKnown: true, unread: false },
          accounts: [
            { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
            { id: 'acc-family', label: 'family@example.com', email: 'family@example.com', active: activeId === 'acc-family', origin: 'orca' },
            { id: 'acc-backup', label: 'backup@example.com', email: 'backup@example.com', active: activeId === 'acc-backup', origin: 'orca' }
          ]
        }
      },
      selectAccount: async (id) => {
        selectedIds.push(id)
        activeId = id
      },
      readQuota: async () => ({
        windows: [
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 0, resetsAt: '2026-12-02T00:00:00.000Z' },
          { id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 50, resetsAt: '2026-12-02T00:00:00.000Z' }
        ]
      }),
      restartPlugin: async () => {
        restartedCount += 1
        return true
      },
      fetchFeed: async () => ''
    }

    const s1 = await runAgyQuotaCli(['status', '--json'], baseDeps)
    assert.equal(s1.exitCode, 0)
    assert.equal(s1.payload.activeExhausted, true)
    assert.equal(s1.payload.eligibleCount, 0)

    const failSwitch = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], baseDeps)
    assert.equal(failSwitch.exitCode, 2)
    assert.equal(failSwitch.payload.error, 'no_switch_candidate')

    const rssXml = `<?xml version="1.0"?><rss version="2.0"><channel><item>
      <title>Gemini quota reset (all plans) — 2026-12-01</title>
      <guid>resetgemini-cli-1</guid>
      <pubDate>Tue, 01 Dec 2026 06:19:52 GMT</pubDate>
      <category>reset</category>
      <description>Resetting Gemini quota on AGY for all users</description>
    </item></channel></rss>`
    const s2 = await runAgyQuotaCli(['switch-next', '--json'], { ...baseDeps, fetchFeed: async () => rssXml })
    assert.equal(s2.exitCode, 0)
    assert.equal(s2.payload.switched, true)
    assert.equal(s2.payload.resetApplied, true)
    assert.deepEqual(selectedIds, ['acc-backup'])
    assert.equal(restartedCount, 0, 'CLI switch-next must never restart/idle the Orca plugin worker')
    assert.equal(s2.payload.restartedPlugin, false)
    assert.equal(s2.payload.syncedVia, 'live_storage_watch')
    assert.equal(s2.payload.toAccount.id, 'acc-backup')

    const stored = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))
    assert.equal(stored.quotaCacheV1.lastGlobalReset.guid, 'resetgemini-cli-1')
    assert.equal(stored.quotaCacheV1.accounts['acc-backup'].windows[0].usedPct, 0)
    assert.equal(stored.quotaCacheV1.accounts['acc-backup'].windows[1].usedPct, 50)

    const s3 = await runAgyQuotaCli(['switch', 'main@example.com', '--json'], baseDeps)
    assert.equal(s3.exitCode, 0)
    assert.equal(s3.payload.switched, true)
    assert.deepEqual(selectedIds, ['acc-backup', 'acc-main'])

    // Regression: CLI refuses live refresh when native Keychain drifted from Orca selection
    let liveFetchCalled = false
    await assert.rejects(
      () =>
        runAgyQuotaCli(['refresh', '--json'], {
          ...baseDeps,
          listRoster: async () =>
            parseAntigravityAccountList({
              result: {
                activeAccountId: null,
                selectedAccountId: 'acc-main',
                restoresSelectionAtLaunch: true,
                currentAccount: { email: null, subject: null, identityKnown: false, unread: true },
                accounts: [
                  { id: 'acc-main', email: 'main@example.com' },
                  { id: 'acc-backup', email: 'backup@example.com' }
                ]
              }
            }),
          readQuota: async () => {
            liveFetchCalled = true
            return { windows: parseAgyUsageOutput(JSON_FIXTURE).windows }
          }
        }),
      (error) => error.code === 'account_drift'
    )
    assert.equal(liveFetchCalled, false)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('cli switch-next skips an unusable login and verifies the next account', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-cli-skip-'))
  try {
    let activeId = 'acc-main'
    const selectedIds = []
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        quotaCacheV1: {
          version: 1,
          accounts: {
            'acc-main': {
              id: 'acc-main',
              email: 'main@example.com',
              label: 'main@example.com',
              updatedAt: '2026-12-04T10:00:00.000Z',
              windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 98, resetsAt: '2026-12-05T00:00:00.000Z' }]
            },
            'acc-dead': {
              id: 'acc-dead',
              email: 'dead@example.com',
              label: 'dead@example.com',
              updatedAt: '2026-12-04T10:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 0, resetsAt: '2026-12-05T00:00:00.000Z' },
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' },
                { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }
              ]
            },
            'acc-good': {
              id: 'acc-good',
              email: 'good@example.com',
              label: 'good@example.com',
              updatedAt: '2026-12-04T09:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 20, resetsAt: '2026-12-05T00:00:00.000Z' },
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 30, resetsAt: '2026-12-10T00:00:00.000Z' },
                { id: '3p-weekly', group: 'Claude/GPT', groupShort: '3p', window: 'weekly', usedPct: 30, resetsAt: '2026-12-10T00:00:00.000Z' }
              ]
            }
          },
          switchPoolDisabledIds: [],
          lastGlobalReset: null
        }
      })
    )
    const result = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-04T10:40:00.000Z'),
      listRoster: async () => {
        const emailMap = {
          'acc-main': 'main@example.com',
          'acc-dead': 'dead@example.com',
          'acc-good': 'good@example.com'
        }
        return {
          activeAccountId: activeId,
          selectedAccountId: activeId,
          currentAccount: { email: emailMap[activeId], subject: null, identityKnown: true, unread: false },
          accounts: [
            { id: 'acc-main', email: 'main@example.com', label: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
            { id: 'acc-dead', email: 'dead@example.com', label: 'dead@example.com', active: activeId === 'acc-dead', origin: 'orca' },
            { id: 'acc-good', email: 'good@example.com', label: 'good@example.com', active: activeId === 'acc-good', origin: 'orca' }
          ]
        }
      },
      selectAccount: async (id) => {
        selectedIds.push(id)
        activeId = id
      },
      restartPlugin: async () => true,
      readQuota: async () => {
        if (activeId === 'acc-dead') {
          const error = new Error('oauth2: invalid_grant')
          error.kind = 'signed_out'
          throw error
        }
        return {
          windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 20, resetsAt: '2026-12-05T00:00:00.000Z' }]
        }
      }
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.payload.usable, true)
    assert.equal(result.payload.toAccount.id, 'acc-good')
    assert.deepEqual(selectedIds, ['acc-dead', 'acc-good'])
    assert.deepEqual(
      result.payload.skipped.map((row) => row.id),
      ['acc-dead']
    )
    const stored = JSON.parse((await import('node:fs')).readFileSync(join(dataDir, 'storage.json'), 'utf8'))
    assert.equal(stored.quotaCacheV1.accounts['acc-dead'].lastError.kind, 'signed_out')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('cli switch --refresh does not store quota when Orca identity is still empty', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-cli-identity-'))
  try {
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        quotaCacheV1: {
          version: 1,
          accounts: {
            'acc-main': {
              id: 'acc-main',
              email: 'main@example.com',
              label: 'main@example.com',
              updatedAt: '2026-12-05T04:00:00.000Z',
              windows: [
                { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 32, resetsAt: '2026-12-10T00:00:00.000Z' },
                { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' }
              ]
            },
            'acc-next': {
              id: 'acc-next',
              email: 'next@example.com',
              label: 'next@example.com',
              updatedAt: '2026-12-05T04:00:00.000Z',
              windows: [
                { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T00:00:00.000Z' },
                { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T00:00:00.000Z' }
              ]
            }
          },
          switchPoolDisabledIds: [],
          lastGlobalReset: null
        }
      })
    )
    const unreadRoster = {
      activeAccountId: 'acc-next',
      selectedAccountId: 'acc-next',
      nativeActiveAccountId: null,
      hasNativeActiveField: true,
      nativeDrifted: true,
      currentAccount: { email: null, identityKnown: false, unread: true },
      accounts: [
        { id: 'acc-main', email: 'main@example.com', label: 'main@example.com', active: false, origin: 'orca' },
        { id: 'acc-next', email: 'next@example.com', label: 'next@example.com', active: true, origin: 'orca' }
      ]
    }
    const hidden = await runAgyQuotaCli(['switch', 'next@example.com', '--refresh', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-05T06:00:00.000Z'),
      listRoster: async () => unreadRoster,
      selectAccount: async () => {},
      restartPlugin: async () => true,
      readQuota: async () => ({
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 1, resetsAt: '2026-12-10T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 1, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      })
    })
    assert.equal(hidden.exitCode, 0)
    assert.equal(hidden.payload.quotaAttributed, false)
    const stored = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))
    assert.equal(stored.quotaCacheV1.accounts['acc-next'].windows[0].usedPct, 40)

    const confirmed = await runAgyQuotaCli(['switch', 'next@example.com', '--refresh', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-05T06:00:00.000Z'),
      listRoster: async () => ({
        activeAccountId: 'acc-next',
        selectedAccountId: 'acc-next',
        nativeActiveAccountId: 'acc-next',
        hasNativeActiveField: true,
        nativeDrifted: false,
        currentAccount: { email: 'next@example.com', identityKnown: true, unread: false },
        accounts: unreadRoster.accounts
      }),
      selectAccount: async () => {},
      restartPlugin: async () => true,
      readQuota: async () => ({
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 1, resetsAt: '2026-12-10T00:00:00.000Z' },
          { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 1, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      })
    })
    assert.equal(confirmed.payload.quotaAttributed, true)
    const storedAfter = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))
    assert.equal(storedAfter.quotaCacheV1.accounts['acc-next'].windows[0].usedPct, 1)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('parseAntigravityAccountList detects macOS Keychain drift without conflating activeAccountId and selectedAccountId', () => {
  const unreadDrift = parseAntigravityAccountList({
    result: {
      activeAccountId: null,
      selectedAccountId: 'acc-galaxy',
      restoresSelectionAtLaunch: true,
      currentAccount: { email: null, subject: null, authMethod: '', identityKnown: false, unread: true },
      accounts: [
        { id: 'acc-old', email: 'old@example.com', subject: 'sub-old' },
        { id: 'acc-galaxy', email: 'galaxy@example.com', subject: 'sub-galaxy' }
      ]
    }
  })
  assert.equal(unreadDrift.activeAccountId, 'acc-galaxy')
  assert.equal(unreadDrift.selectedAccountId, 'acc-galaxy')
  assert.equal(unreadDrift.nativeActiveAccountId, null)
  assert.equal(unreadDrift.nativeDrifted, true)
  assert.equal(unreadDrift.currentAccount.unread, true)
  assert.equal(inspectRosterDrift(unreadDrift).drifted, true)

  const mismatchedDrift = parseAntigravityAccountList({
    result: {
      activeAccountId: 'acc-old',
      selectedAccountId: 'acc-galaxy',
      restoresSelectionAtLaunch: true,
      currentAccount: { email: 'old@example.com', subject: 'sub-old', identityKnown: true },
      accounts: [
        { id: 'acc-old', email: 'old@example.com', subject: 'sub-old' },
        { id: 'acc-galaxy', email: 'galaxy@example.com', subject: 'sub-galaxy' }
      ]
    }
  })
  assert.equal(mismatchedDrift.activeAccountId, 'acc-galaxy')
  assert.equal(mismatchedDrift.nativeActiveAccountId, 'acc-old')
  assert.equal(mismatchedDrift.nativeDrifted, true)
  assert.equal(inspectRosterDrift(mismatchedDrift).drifted, true)

  const aligned = parseAntigravityAccountList({
    result: {
      activeAccountId: 'acc-galaxy',
      selectedAccountId: 'acc-galaxy',
      restoresSelectionAtLaunch: true,
      currentAccount: { email: 'galaxy@example.com', subject: 'sub-galaxy', identityKnown: true },
      accounts: [
        { id: 'acc-old', email: 'old@example.com', subject: 'sub-old' },
        { id: 'acc-galaxy', email: 'galaxy@example.com', subject: 'sub-galaxy' }
      ]
    }
  })
  assert.equal(aligned.nativeDrifted, false)
  assert.equal(aligned.chatAgySignedOut, false)
  assert.equal(inspectRosterDrift(aligned).drifted, false)

  const signedOut = parseAntigravityAccountList({
    result: {
      activeAccountId: 'acc-galaxy',
      selectedAccountId: 'acc-galaxy',
      chatAgySignedOut: true,
      currentAccount: { email: 'galaxy@example.com', identityKnown: true },
      accounts: [{ id: 'acc-galaxy', email: 'galaxy@example.com' }]
    }
  })
  assert.equal(signedOut.chatAgySignedOut, true)
})

test('regression: drifted macOS Keychain uses selected account sandbox credential and never triggers false auto-switch', async () => {
  const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false })
  const credGalaxy = makeCredJson({ email: 'galaxy@example.com', subject: 'sub-galaxy', accessToken: 'tok-galaxy' })
  orca.secrets.set(secretKeyForAccount('acc-galaxy'), credGalaxy)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-galaxy': {
        id: 'acc-galaxy',
        label: 'galaxy@example.com',
        email: 'galaxy@example.com',
        subject: 'sub-galaxy',
        updatedAt: '2026-12-03T12:47:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 4, resetsAt: '2026-12-10T12:08:14.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 9, resetsAt: '2026-12-03T17:08:14.000Z' }
        ]
      },
      'acc-backup': {
        id: 'acc-backup',
        label: 'backup@example.com',
        email: 'backup@example.com',
        subject: 'sub-backup',
        updatedAt: '2026-12-03T12:00:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-galaxy'],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  let nativeQuotaCalls = 0
  let sandboxCalls = 0
  const switched = []
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-03T13:02:41.000Z'),
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: null,
          selectedAccountId: 'acc-galaxy',
          restoresSelectionAtLaunch: true,
          currentAccount: { email: null, subject: null, authMethod: '', identityKnown: false, unread: true },
          accounts: [
            { id: 'acc-old', email: 'old@example.com', subject: 'sub-old' },
            { id: 'acc-galaxy', email: 'galaxy@example.com', subject: 'sub-galaxy' },
            { id: 'acc-backup', email: 'backup@example.com', subject: 'sub-backup' }
          ]
        }
      }),
    fetchQuota: async () => {
      nativeQuotaCalls += 1
      return {
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: 98, resetsAt: '2026-12-08T17:44:13.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', windowLabel: '5 小时', summary: true, label: 'Gemini 5 小时', usedPct: 28, resetsAt: '2026-12-03T14:44:13.000Z' }
        ]
      }
    },
    fetchQuotaWithCredential: async (contents) => {
      sandboxCalls += 1
      assert.equal(contents, credGalaxy)
      return {
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: 3, resetsAt: '2026-12-10T12:08:14.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', windowLabel: '5 小时', summary: true, label: 'Gemini 5 小时', usedPct: 9, resetsAt: '2026-12-03T17:08:14.000Z' }
        ]
      }
    },
    selectOrcaAccount: async (id) => {
      switched.push(id)
      return { ok: true }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const refreshed = await controller.refresh({ reason: 'poll' })
  assert.equal(nativeQuotaCalls, 0, 'must not read drifted macOS Keychain when activeAccountId is null/unread')
  assert.equal(sandboxCalls, 1, 'should transparently refresh selected account in isolated sandbox')
  assert.deepEqual(switched, [], 'must not auto-switch away from healthy selected account')
  assert.equal(refreshed.status, 'ok')
  const galaxyRow = refreshed.accounts.find((a) => a.id === 'acc-galaxy')
  assert.equal(galaxyRow.active, true)
  assert.equal(galaxyRow.windows.find((w) => w.id === 'gemini-weekly').usedPct, 3)
  assert.equal(galaxyRow.windows.find((w) => w.id === 'gemini-5h').usedPct, 9)
  controller.dispose()
})

test('regression: drifted Keychain without saved credential keeps stale cache and never poisons or auto-switches', async () => {
  const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false })
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-galaxy': {
        id: 'acc-galaxy',
        label: 'galaxy@example.com',
        email: 'galaxy@example.com',
        subject: 'sub-galaxy',
        updatedAt: '2026-12-03T12:47:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 4, resetsAt: '2026-12-10T12:08:14.000Z' }
        ]
      },
      'acc-backup': {
        id: 'acc-backup',
        label: 'backup@example.com',
        email: 'backup@example.com',
        subject: 'sub-backup',
        updatedAt: '2026-12-03T12:00:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  let nativeQuotaCalls = 0
  const switched = []
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-03T13:02:41.000Z'),
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: null,
          selectedAccountId: 'acc-galaxy',
          restoresSelectionAtLaunch: true,
          currentAccount: { email: null, subject: null, authMethod: '', identityKnown: false, unread: true },
          accounts: [
            { id: 'acc-galaxy', email: 'galaxy@example.com', subject: 'sub-galaxy' },
            { id: 'acc-backup', email: 'backup@example.com', subject: 'sub-backup' }
          ]
        }
      }),
    fetchQuota: async () => {
      nativeQuotaCalls += 1
      return {
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: 98, resetsAt: '2026-12-08T17:44:13.000Z' }
        ]
      }
    },
    selectOrcaAccount: async (id) => {
      switched.push(id)
      return { ok: true }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const refreshed = await controller.refresh({ reason: 'poll' })
  assert.equal(nativeQuotaCalls, 0)
  assert.deepEqual(switched, [])
  assert.equal(refreshed.status, 'stale')
  assert.equal(refreshed.lastError.kind, 'account_drift')
  const galaxyRow = refreshed.accounts.find((a) => a.id === 'acc-galaxy')
  assert.equal(galaxyRow.windows.find((w) => w.id === 'gemini-weekly').usedPct, 4)
  controller.dispose()
})

test('regression: mid-fetch Keychain drift discards polluted native reading and verifies via sandbox', async () => {
  const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false })
  const credGalaxy = makeCredJson({ email: 'galaxy@example.com', subject: 'sub-galaxy', accessToken: 'tok-galaxy' })
  orca.secrets.set(secretKeyForAccount('acc-galaxy'), credGalaxy)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-backup': {
        id: 'acc-backup',
        label: 'backup@example.com',
        email: 'backup@example.com',
        subject: 'sub-backup',
        updatedAt: '2026-12-03T12:00:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-galaxy'],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  let rosterCalls = 0
  let sandboxCalls = 0
  const switched = []
  const controller = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-03T13:02:41.000Z'),
    fetchRoster: async () => {
      rosterCalls += 1
      const drifted = rosterCalls >= 2
      return parseAntigravityAccountList({
        result: {
          activeAccountId: drifted ? null : 'acc-galaxy',
          selectedAccountId: 'acc-galaxy',
          restoresSelectionAtLaunch: true,
          currentAccount: drifted
            ? { email: null, subject: null, authMethod: '', identityKnown: false, unread: true }
            : { email: 'galaxy@example.com', subject: 'sub-galaxy', authMethod: 'consumer', identityKnown: true },
          accounts: [
            { id: 'acc-galaxy', email: 'galaxy@example.com', subject: 'sub-galaxy' },
            { id: 'acc-backup', email: 'backup@example.com', subject: 'sub-backup' }
          ]
        }
      })
    },
    fetchQuota: async () => ({
      windows: [
        { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: 98, resetsAt: '2026-12-08T17:44:13.000Z' }
      ]
    }),
    fetchQuotaWithCredential: async () => {
      sandboxCalls += 1
      return {
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: 5, resetsAt: '2026-12-10T12:08:14.000Z' }
        ]
      }
    },
    selectOrcaAccount: async (id) => {
      switched.push(id)
      return { ok: true }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  const refreshed = await controller.refresh({ reason: 'poll' })
  assert.equal(sandboxCalls, 1)
  assert.deepEqual(switched, [])
  assert.equal(refreshed.status, 'ok')
  assert.equal(refreshed.accounts.find((a) => a.id === 'acc-galaxy').windows[0].usedPct, 5)
  controller.dispose()
})

test('regression: syncAllFromOrca re-selects active account if Keychain drifted before capturing step 1', async () => {
  const orca = createFakeOrca()
  const windows = parseAgyUsageOutput(JSON_FIXTURE).windows
  let keychainOwner = 'b'
  const selectHistory = []
  const credsByAccount = {
    a: makeCredJson({ email: 'one@example.com', subject: 'sub-a', accessToken: 'tok-a' }),
    b: makeCredJson({ email: 'two@example.com', subject: 'sub-b', accessToken: 'tok-b' })
  }

  const controller = createAgyQuotaController(orca, {
    sleep: async () => {},
    batchStaggerMs: 0,
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: keychainOwner === 'a' ? 'a' : null,
          selectedAccountId: 'a',
          restoresSelectionAtLaunch: true,
          currentAccount:
            keychainOwner === 'a'
              ? { email: 'one@example.com', subject: 'sub-a', identityKnown: true }
              : { email: null, subject: null, identityKnown: false, unread: true },
          accounts: [
            { id: 'a', email: 'one@example.com', subject: 'sub-a' },
            { id: 'b', email: 'two@example.com', subject: 'sub-b' }
          ]
        }
      }),
    selectOrcaAccount: async (id) => {
      selectHistory.push(id)
      keychainOwner = id
      return { ok: true }
    },
    readNativeCredential: async () => parseNativeCredential(credsByAccount[keychainOwner]),
    fetchQuota: async () => ({ windows }),
    fetchQuotaWithCredential: async () => ({ windows }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.syncAllFromOrca({ awaitCompletion: true })
  assert.equal(orca.secrets.get(secretKeyForAccount('a')), credsByAccount.a)
  assert.equal(orca.secrets.get(secretKeyForAccount('b')), credsByAccount.b)
  assert.deepEqual(selectHistory, ['a', 'b', 'a'])
  controller.dispose()
})

test('Claude/GPT exhaustion never triggers auto-switch, while Gemini exhaustion switches to highest-Gemini account even if Claude/GPT is 100%', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const switched = []
  let activeId = 'acc-main'
  let mainGeminiUsed = 20
  const nowMs = Date.parse('2026-12-05T16:25:00.000Z')
  const w = (id, group, window, usedPct, resetsAt = '2026-12-10T00:00:00.000Z') => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-5h-full': {
        id: 'acc-5h-full',
        label: '5hfull@example.com',
        email: '5hfull@example.com',
        updatedAt: '2026-12-05T16:15:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 98, '2026-12-05T17:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 58),
          w('3p-weekly', 'Claude/GPT', 'weekly', 8)
        ]
      },
      'acc-best-gemini': {
        id: 'acc-best-gemini',
        label: 'bestgemini@example.com',
        email: 'bestgemini@example.com',
        updatedAt: '2026-12-05T16:20:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 0, '2026-12-05T19:42:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 40),
          w('3p-weekly', 'Claude/GPT', 'weekly', 100)
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-5h-full', label: '5hfull@example.com', email: '5hfull@example.com', active: activeId === 'acc-5h-full', origin: 'orca' },
        { id: 'acc-best-gemini', label: 'bestgemini@example.com', email: 'bestgemini@example.com', active: activeId === 'acc-best-gemini', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-main') {
        return {
          windows: [
            w('gemini-5h', 'Gemini', '5h', mainGeminiUsed, '2026-12-05T19:00:00.000Z'),
            w('gemini-weekly', 'Gemini', 'weekly', mainGeminiUsed),
            w('3p-5h', 'Claude/GPT', '5h', 100, '2026-12-05T19:00:00.000Z'),
            w('3p-weekly', 'Claude/GPT', 'weekly', 100)
          ]
        }
      }
      return {
        windows: [
          w('gemini-5h', 'Gemini', '5h', 0, '2026-12-05T19:42:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 40),
          w('3p-weekly', 'Claude/GPT', 'weekly', 100)
        ]
      }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  // Claude/GPT is 100% exhausted, Gemini is 20% -> must NOT switch.
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, [])
  assert.equal(activeId, 'acc-main')

  // Now Gemini hits 100% -> must switch to acc-best-gemini (40% Gemini, 100% Claude/GPT) and skip acc-5h-full (98% 5h).
  mainGeminiUsed = 100
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-best-gemini'])
  assert.equal(after.accounts.find((a) => a.active).id, 'acc-best-gemini')
  controller.dispose()
})

test('auto-switch and switchToNextAccount skip a candidate whose live Gemini quota turns out to be exhausted', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const notifications = []
  const switched = []
  let activeId = 'acc-main'
  const nowMs = Date.parse('2026-12-05T16:25:00.000Z')
  const w = (id, group, window, usedPct, resetsAt = '2026-12-10T00:00:00.000Z') => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-stale-empty': {
        id: 'acc-stale-empty',
        label: 'staleempty@example.com',
        email: 'staleempty@example.com',
        updatedAt: '2026-12-05T15:00:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 10, '2026-12-05T19:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 10)
        ]
      },
      'acc-real-good': {
        id: 'acc-real-good',
        label: 'realgood@example.com',
        email: 'realgood@example.com',
        updatedAt: '2026-12-05T15:00:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 5, '2026-12-05T19:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 35)
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-stale-empty', label: 'staleempty@example.com', email: 'staleempty@example.com', active: activeId === 'acc-stale-empty', origin: 'orca' },
        { id: 'acc-real-good', label: 'realgood@example.com', email: 'realgood@example.com', active: activeId === 'acc-real-good', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-main') {
        return { windows: [w('gemini-weekly', 'Gemini', 'weekly', 100)] }
      }
      if (activeId === 'acc-stale-empty') {
        // Cache claimed 10% used, but live quota is actually 99% used!
        return { windows: [w('gemini-weekly', 'Gemini', 'weekly', 99)] }
      }
      return { windows: [w('gemini-weekly', 'Gemini', 'weekly', 35), w('3p-weekly', 'Claude/GPT', 'weekly', 100)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-stale-empty', 'acc-real-good'])
  assert.equal(after.status, 'ok')
  assert.equal(after.accounts.find((a) => a.active).id, 'acc-real-good')
  assert.equal(after.lastAutoSwitch.toId, 'acc-real-good')
  // Live reading for acc-stale-empty was cached (99%), without falsely marking it signed_out.
  const staleRow = after.accounts.find((a) => a.id === 'acc-stale-empty')
  assert.equal(staleRow.lastError, null)
  assert.equal(staleRow.windows[0].usedPct, 99)
  assert.ok(notifications.some((n) => n.title.includes('Gemini 额度已用完')))
  assert.ok(notifications.some((n) => n.title.includes('已切到可用账号') && n.body.includes('realgood@example.com')))
  controller.dispose()
})

test('cli switch-next skips a candidate whose live Gemini quota is exhausted and lands on the next account with Gemini headroom', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-cli-exhausted-'))
  try {
    let activeId = 'acc-main'
    const selectedIds = []
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        quotaCacheV1: {
          version: 1,
          accounts: {
            'acc-main': {
              id: 'acc-main',
              email: 'main@example.com',
              label: 'main@example.com',
              updatedAt: '2026-12-05T16:00:00.000Z',
              windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 100, resetsAt: '2026-12-10T00:00:00.000Z' }]
            },
            'acc-actually-empty': {
              id: 'acc-actually-empty',
              email: 'empty@example.com',
              label: 'empty@example.com',
              updatedAt: '2026-12-05T15:00:00.000Z',
              windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-10T00:00:00.000Z' }]
            },
            'acc-real-good': {
              id: 'acc-real-good',
              email: 'good@example.com',
              label: 'good@example.com',
              updatedAt: '2026-12-05T15:00:00.000Z',
              windows: [
                { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T00:00:00.000Z' },
                { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 100, resetsAt: '2026-12-10T00:00:00.000Z' }
              ]
            }
          },
          switchPoolDisabledIds: [],
          lastGlobalReset: null
        }
      })
    )
    const emailById = {
      'acc-main': 'main@example.com',
      'acc-actually-empty': 'empty@example.com',
      'acc-real-good': 'good@example.com'
    }
    const result = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--refresh', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-05T16:25:00.000Z'),
      listRoster: async () => ({
        activeAccountId: activeId,
        selectedAccountId: activeId,
        nativeActiveAccountId: activeId,
        hasNativeActiveField: true,
        nativeDrifted: false,
        currentAccount: { email: emailById[activeId], identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-main', email: 'main@example.com', label: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
          { id: 'acc-actually-empty', email: 'empty@example.com', label: 'empty@example.com', active: activeId === 'acc-actually-empty', origin: 'orca' },
          { id: 'acc-real-good', email: 'good@example.com', label: 'good@example.com', active: activeId === 'acc-real-good', origin: 'orca' }
        ]
      }),
      selectAccount: async (id) => {
        selectedIds.push(id)
        activeId = id
      },
      restartPlugin: async () => true,
      readQuota: async () => {
        if (activeId === 'acc-actually-empty') {
          return {
            windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 100, resetsAt: '2026-12-10T00:00:00.000Z' }]
          }
        }
        return {
          windows: [
            { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T00:00:00.000Z' },
            { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 100, resetsAt: '2026-12-10T00:00:00.000Z' }
          ]
        }
      }
    })
    assert.equal(result.exitCode, 0)
    assert.equal(result.payload.usable, true)
    assert.equal(result.payload.toAccount.id, 'acc-real-good')
    assert.deepEqual(selectedIds, ['acc-actually-empty', 'acc-real-good'])
    assert.equal(result.payload.skipped.length, 1)
    assert.equal(result.payload.skipped[0].id, 'acc-actually-empty')
    assert.equal(result.payload.skipped[0].reason, 'gemini_exhausted')
    const stored = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))
    assert.equal(stored.quotaCacheV1.accounts['acc-actually-empty'].windows[0].usedPct, 100)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('anti-ping-pong expires after 30 minutes so a 5h-recovered account with highest Gemini remaining is preferred over a weaker third account', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const switched = []
  let activeId = 'acc-a'
  let nowMs = Date.parse('2026-12-05T10:00:00.000Z')
  let bFiveHourUsed = 10
  const w = (id, group, window, usedPct, resetsAt) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-b': {
        id: 'acc-b',
        label: 'b@example.com',
        email: 'b@example.com',
        updatedAt: '2026-12-05T09:50:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 10, '2026-12-05T15:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 50, '2026-12-10T00:00:00.000Z')
        ]
      },
      'acc-c': {
        id: 'acc-c',
        label: 'c@example.com',
        email: 'c@example.com',
        updatedAt: '2026-12-05T09:50:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 0, '2026-12-05T15:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 85, '2026-12-10T00:00:00.000Z')
        ]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: activeId === 'acc-a', origin: 'orca' },
        { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', active: activeId === 'acc-b', origin: 'orca' },
        { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', active: activeId === 'acc-c', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-a') {
        const aFiveHour = nowMs >= Date.parse('2026-12-05T14:00:00.000Z') ? 0 : 98
        return {
          windows: [
            w('gemini-5h', 'Gemini', '5h', aFiveHour, '2026-12-05T14:00:00.000Z'),
            w('gemini-weekly', 'Gemini', 'weekly', 20, '2026-12-10T00:00:00.000Z')
          ]
        }
      }
      if (activeId === 'acc-b') {
        return {
          windows: [
            w('gemini-5h', 'Gemini', '5h', bFiveHourUsed, '2026-12-05T19:00:00.000Z'),
            w('gemini-weekly', 'Gemini', 'weekly', 50, '2026-12-10T00:00:00.000Z')
          ]
        }
      }
      return {
        windows: [
          w('gemini-5h', 'Gemini', '5h', 0, '2026-12-05T19:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 85, '2026-12-10T00:00:00.000Z')
        ]
      }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  // At 10:00, acc-a hits 98% on 5h (weekly still 20%) -> switches to acc-b (50% left > acc-c's 15% left).
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-b'])

  // At 14:30 (past acc-a's 14:00 5h reset AND past the 30-min anti-ping-pong window), acc-b hits 98% on 5h.
  // Should return to acc-a (80% Gemini remaining), NOT acc-c (15% Gemini remaining).
  nowMs = Date.parse('2026-12-05T14:30:00.000Z')
  bFiveHourUsed = 98
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-b', 'acc-a'])
  assert.equal(after.accounts.find((a) => a.active).id, 'acc-a')
  controller.dispose()
})

test('classifies region-unsupported, verification-required, account-ineligible, and surfaces raw official errors from output or CLI logs', async () => {
  const { classifyOfficialAgyError, findOfficialErrorSince } = await import('./tos-disabled.mjs')
  const { parseAgyUsageOutput, readAgyQuota } = await import('./index.mjs')
  const { selectBestSwitchCandidate } = await import('./global-reset.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const regionOut = parseAgyUsageOutput(
    '',
    'Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
  )
  assert.equal(regionOut.kind, 'region_unsupported')
  assert.match(regionOut.message, /地区不支持/)
  assert.match(regionOut.message, /not currently available in your location/i)

  // Non-fatal AICode CCPA fallback warnings must NOT be misclassified as region_unsupported.
  const ccpaFallbackOut = classifyOfficialAgyError(
    'AICode request for fetch_config failed (failed to make AI Code FetchConfig request: PERMISSION_DENIED (code 403): Your location is not eligible for this service at this time. Detected location: CN.); falling back to CCPA'
  )
  assert.equal(ccpaFallbackOut, null)

  // Direct location-not-eligible errors (without CCPA fallback) still classify as region_unsupported.
  const cnOut = classifyOfficialAgyError(
    'PERMISSION_DENIED (code 403): Your location is not eligible for this service at this time. Detected location: CN.'
  )
  assert.equal(cnOut.kind, 'region_unsupported')
  assert.match(cnOut.message, /Detected location: CN/)

  const verifyOut = parseAgyUsageOutput(
    '',
    'transport error (PermissionDenied, HTTP 403): Verify your account to continue.: PERMISSION_DENIED (code 403): Verify your account to continue.'
  )
  assert.equal(verifyOut.kind, 'verification_required')
  assert.match(verifyOut.message, /需要验证账号/)
  assert.match(verifyOut.message, /Verify your account to continue/)

  const ineligibleOut = parseAgyUsageOutput('', 'Account ineligible: Your organization admin has not enabled Antigravity.')
  assert.equal(ineligibleOut.kind, 'account_ineligible')
  assert.match(ineligibleOut.message, /organization admin has not enabled Antigravity/)

  const unknownOfficial = parseAgyUsageOutput(
    JSON.stringify({ status: 'ERROR', error: { message: 'FAILED_PRECONDITION (code 400): Custom upstream policy block' } }),
    ''
  )
  assert.equal(unknownOfficial.kind, 'official_error')
  assert.match(unknownOfficial.message, /Custom upstream policy block/)

  const redacted = classifyOfficialAgyError('Error: request rejected for Bearer ya29.secret_token_value_1234567890')
  assert.equal(redacted.kind, 'official_error')
  assert.equal(redacted.message.includes('ya29.secret_token'), false)

  // Empty stdout/stderr falls back to the agy CLI log written during this invocation.
  const logDir = mkdtempSync(join(tmpdir(), 'agy-official-log-'))
  try {
    const logTime = new Date(2026, 11, 5, 15, 18, 8).getTime()
    writeFileSync(
      join(logDir, 'cli-20261205_151800.log'),
      [
        'I1205 15:18:01.000000 100 server_oauth.go:100] Starting check',
        'W1205 15:18:08.875852 589 server_oauth.go:133] Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
      ].join('\n')
    )
    const found = await findOfficialErrorSince(logDir, logTime - 5_000)
    assert.equal(found.kind, 'region_unsupported')
    assert.match(found.message, /not currently available in your location/)

    await assert.rejects(
      () =>
        readAgyQuota({
          bin: '/fake/agy',
          run: async () => ({ stdout: '', stderr: '' }),
          logDir,
          now: () => logTime - 1_000
        }),
      (err) => err.kind === 'region_unsupported' && /not currently available in your location/.test(err.message)
    )
  } finally {
    rmSync(logDir, { recursive: true, force: true })
  }

  // Blocked official error accounts are skipped by candidate selection.
  const nowMs = Date.parse('2026-12-05T16:00:00.000Z')
  const best = selectBestSwitchCandidate(
    [
      {
        id: 'region-blocked',
        origin: 'orca',
        active: false,
        inSwitchPool: true,
        updatedAt: '2026-12-05T15:50:00.000Z',
        lastError: { kind: 'region_unsupported', message: '地区不支持：not available in your location' },
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }]
      },
      {
        id: 'verify-needed',
        origin: 'orca',
        active: false,
        inSwitchPool: true,
        updatedAt: '2026-12-05T15:50:00.000Z',
        lastError: { kind: 'verification_required', message: '需要验证账号：Verify your account to continue.' },
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: '2026-12-10T00:00:00.000Z' }]
      },
      {
        id: 'healthy',
        origin: 'orca',
        active: false,
        inSwitchPool: true,
        updatedAt: '2026-12-05T15:50:00.000Z',
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 35, resetsAt: '2026-12-10T00:00:00.000Z' }]
      }
    ],
    { nowMs }
  )
  assert.equal(best.candidate.id, 'healthy')
  assert.equal(best.eligibleCount, 1)
})

test('agy transport EOF is transient, dropped from cache, and does not become an official account error', async () => {
  const { classifyOfficialAgyError } = await import('./tos-disabled.mjs')
  const { sanitizeStoredCache } = await import('./index.mjs')
  const sentence =
    'error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'

  assert.equal(classifyOfficialAgyError(sentence), null)
  assert.equal(parseAgyUsageOutput('', sentence).kind, 'transient')
  assert.equal(classifyOfficialAgyError('error: TLS handshake timeout'), null)
  assert.equal(parseAgyUsageOutput('', 'context deadline exceeded').kind, 'transient')
  assert.equal(parseAgyUsageOutput('', 'error: Eligibility check failed: account not allowed').kind, 'official_error')

  const mixed = classifyOfficialAgyError(
    `${sentence}\nPERMISSION_DENIED (code 403): Custom upstream policy block`
  )
  assert.equal(mixed.kind, 'official_error')
  assert.match(mixed.message, /Custom upstream policy block/)

  const cache = sanitizeStoredCache({
    accounts: {
      leo1: {
        id: 'leo1',
        label: 'leo1@example.com',
        updatedAt: '2026-12-17T04:37:56.445Z',
        windows: [
          {
            id: 'gemini-weekly',
            group: 'Gemini',
            groupShort: 'Gm',
            window: 'weekly',
            usedPct: 1,
            resetsAt: '2026-12-24T02:23:00.000Z'
          }
        ],
        lastError: { kind: 'official_error', message: sentence, checkedAt: '2026-12-17T04:37:56.445Z' }
      },
      dead: {
        id: 'dead',
        label: 'dead@example.com',
        lastError: { kind: 'signed_out', message: '保存的令牌已失效，请重新登录或同步账号' }
      }
    }
  })
  assert.equal(cache.accounts.leo1.lastError, null)
  assert.equal(cache.accounts.leo1.windows[0].usedPct, 1)
  assert.equal(cache.accounts.dead.lastError.kind, 'signed_out')

  await assert.rejects(
    () =>
      readAgyQuota({
        bin: '/fake/agy',
        run: async () => ({ stdout: '', stderr: sentence })
      }),
    (error) => error.kind === 'transient'
  )
})

test('roster-only sync follows the Orca current account and keeps that account cache', async () => {
  const storage = new Map()
  const eof =
    'error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'
  const windowFor = (usedPct) => ({
    id: 'gemini-weekly',
    group: 'Gemini',
    groupShort: 'Gm',
    window: 'weekly',
    windowLabel: '每周',
    summary: false,
    label: 'Gemini 每周',
    usedPct,
    resetsAt: '2026-12-24T02:23:00.000Z'
  })
  storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      leo: {
        id: 'leo',
        label: 'old@example.com',
        email: 'old@example.com',
        updatedAt: '2026-12-17T04:38:51.454Z',
        windows: [windowFor(96)]
      },
      leo1: {
        id: 'leo1',
        label: 'current@example.com',
        email: 'current@example.com',
        updatedAt: '2026-12-17T04:37:56.445Z',
        windows: [windowFor(1)],
        lastError: { kind: 'official_error', message: eof, checkedAt: '2026-12-17T04:37:56.445Z' }
      }
    }
  })
  let activeId = 'leo'
  const switched = []
  const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 80 }, { storage })
  const controller = createAgyQuotaController(orca, {
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          restoresSelectionAtLaunch: true,
          selectedAccountId: activeId,
          activeAccountId: activeId,
          accounts: [
            { id: 'leo', email: 'old@example.com' },
            { id: 'leo1', email: 'current@example.com' },
            { id: 'fresh', email: 'fresh@example.com' }
          ]
        }
      }),
    fetchQuota: async () => {
      const error = new Error(eof)
      error.kind = 'official_error'
      throw error
    },
    selectOrcaAccount: async (id) => {
      switched.push(id)
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  const hydrated = await controller.hydrateFromCache()
  assert.equal(hydrated.accounts.find((account) => account.active).id, 'leo')
  assert.equal(hydrated.accounts.find((account) => account.active).windows[0].usedPct, 96)
  const cachedCurrent = hydrated.accounts.find((account) => account.id === 'leo1')
  assert.equal(cachedCurrent.lastError, null)
  assert.equal(cachedCurrent.windows[0].usedPct, 1)
  assert.equal(storage.get(STORAGE_CACHE_KEY).accounts.leo1.lastError, null)

  activeId = 'leo1'
  const postedBefore = orca.posted.length
  const synced = await controller.syncRosterOnly()
  const current = synced.accounts.find((account) => account.active)
  assert.equal(current.id, 'leo1')
  assert.equal(current.windows[0].usedPct, 1)
  assert.equal(current.lastError, null)
  assert.equal(synced.accounts.find((account) => account.id === 'leo').windows[0].usedPct, 96)
  assert.ok(orca.posted.length > postedBefore)

  const postedAfter = orca.posted.length
  await controller.syncRosterOnly()
  assert.equal(orca.posted.length, postedAfter)

  activeId = 'fresh'
  const freshState = await controller.syncRosterOnly()
  const fresh = freshState.accounts.find((account) => account.active)
  assert.equal(fresh.id, 'fresh')
  assert.equal(fresh.windows, null)
  assert.equal(freshState.accounts.find((account) => account.id === 'leo').windows[0].usedPct, 96)
  assert.equal(freshState.accounts.find((account) => account.id === 'leo1').windows[0].usedPct, 1)

  activeId = 'leo1'
  await controller.syncRosterOnly()
  const failed = await controller.refresh({ reason: 'poll' })
  assert.equal(failed.accounts.find((account) => account.active).id, 'leo1')
  assert.equal(failed.accounts.find((account) => account.active).windows[0].usedPct, 1)
  assert.equal(failed.lastError, null)
  assert.equal(failed.accounts.find((account) => account.active).lastError, null)
  assert.deepEqual(switched, [])
  assert.equal(storage.get(STORAGE_CACHE_KEY).accounts.leo1.lastError, null)
  controller.dispose()
})

test('region-unsupported error on active account is saved verbatim and auto-switches to the next healthy Gemini account', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const notifications = []
  const switched = []
  let activeId = 'acc-cn'
  const nowMs = Date.parse('2026-12-05T16:00:00.000Z')
  const w = (id, group, window, usedPct) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt: '2026-12-10T00:00:00.000Z'
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-us': {
        id: 'acc-us',
        label: 'us@example.com',
        email: 'us@example.com',
        updatedAt: '2026-12-05T15:30:00.000Z',
        windows: [w('gemini-weekly', 'Gemini', 'weekly', 25)]
      }
    },
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchOverride: true,
    lastGlobalReset: null
  })

  const orca = {
    log: () => {},
    host: {
      call: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post: () => {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-cn', label: 'cn@example.com', email: 'cn@example.com', active: activeId === 'acc-cn', origin: 'orca' },
        { id: 'acc-us', label: 'us@example.com', email: 'us@example.com', active: activeId === 'acc-us', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-cn') {
        const err = new Error(
          '地区不支持：Your current account is not eligible for Antigravity, because it is not currently available in your location.'
        )
        err.kind = 'region_unsupported'
        throw err
      }
      return { windows: [w('gemini-weekly', 'Gemini', 'weekly', 25)] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const after = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-us'])
  assert.equal(after.accounts.find((a) => a.active).id, 'acc-us')
  const cnRow = after.accounts.find((a) => a.id === 'acc-cn')
  assert.equal(cnRow.lastError.kind, 'region_unsupported')
  assert.match(cnRow.lastError.message, /not currently available in your location/)
  assert.ok(notifications.some((n) => n.title.includes('自动切号') && n.body.includes('地区不支持')))
  controller.dispose()
})

test('EDF selection prioritizes earliest deadline (reset or end-of-day expiry), guards 5h>=90%, and keeps expiring weekly<98%', async () => {
  const { selectBestSwitchCandidate, evaluateProactiveSwitch } = await import('./global-reset.mjs')
  const nowMs = Date.parse('2026-12-06T03:00:00.000Z')
  const makeAccount = (id, windows, extra = {}) => ({
    id,
    origin: 'orca',
    active: false,
    inSwitchPool: true,
    updatedAt: '2026-12-06T02:30:00.000Z',
    windows,
    ...extra
  })

  // 1. Prefer the account resetting soonest (2d before 6d before unstarted 7d).
  const byReset = selectBestSwitchCandidate(
    [
      makeAccount('unstarted', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null, globalResetAt: '2026-12-05T22:00:00.000Z' }
      ]),
      makeAccount('six-days', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: '2026-12-12T03:00:00.000Z' }
      ]),
      makeAccount('two-days', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 5, resetsAt: '2026-12-08T03:00:00.000Z' }
      ])
    ],
    { nowMs }
  )
  assert.equal(byReset.candidate.id, 'two-days')

  // 2. All freshly global-reset (same 0% usage, no reset clock yet): prefer earliest subscription expiry.
  const byExpiry = selectBestSwitchCandidate(
    [
      makeAccount(
        'exp-late',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null, globalResetAt: '2026-12-05T22:00:00.000Z' }],
        { expiresAt: '2026-12-28' }
      ),
      makeAccount(
        'exp-soon',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null, globalResetAt: '2026-12-05T22:00:00.000Z' }],
        { expiresAt: '2026-12-20' }
      ),
      makeAccount(
        'exp-mid',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null, globalResetAt: '2026-12-05T22:00:00.000Z' }],
        { expiresAt: '2026-12-24' }
      )
    ],
    { nowMs }
  )
  assert.equal(byExpiry.candidate.id, 'exp-soon')

  // 3. Pure EDF: A (50% left, 4h to reset) beats B (100% left, 8h to reset) so A drains cleanly without ping-pong;
  //    proactive preemption skips tiny scraps (< 10% headroom, e.g. 97% used).
  const edfDrainA = selectBestSwitchCandidate(
    [
      makeAccount('acc-b-8h', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: '2026-12-06T11:00:00.000Z' }
      ]),
      makeAccount('acc-a-4h', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 50, resetsAt: '2026-12-06T07:00:00.000Z' }
      ])
    ],
    { nowMs }
  )
  assert.equal(edfDrainA.candidate.id, 'acc-a-4h')

  const skipScrapOnProactive = evaluateProactiveSwitch({
    activeAccount: makeAccount(
      'active-8h',
      [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-06T11:00:00.000Z' }],
      { active: true }
    ),
    accounts: [
      makeAccount('tiny-tail', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 97, resetsAt: '2026-12-06T04:00:00.000Z' }
      ]),
      makeAccount('big-expiring', [
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-06T05:00:00.000Z' }
      ])
    ],
    nowMs,
    maxUsedPct: 98
  })
  assert.equal(skipScrapOnProactive.shouldSwitch, true)
  assert.equal(skipScrapOnProactive.candidate.id, 'big-expiring')

  // 4. Magpie LowShare (90%): 5h at 92% is held back in Tier 1 behind a healthy Tier 0 account,
  //    whereas weekly at 92% (WeekLow) stays in Tier 0 to finish before reset.
  const rateCapGuard = selectBestSwitchCandidate(
    [
      makeAccount('five-hour-tight', [
        { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 92, resetsAt: '2026-12-06T06:00:00.000Z' },
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-07T03:00:00.000Z' }
      ]),
      makeAccount('healthy-room', [
        { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 20, resetsAt: '2026-12-06T07:00:00.000Z' },
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 40, resetsAt: '2026-12-10T03:00:00.000Z' }
      ])
    ],
    { nowMs }
  )
  assert.equal(rateCapGuard.candidate.id, 'healthy-room')

  const weekLowKept = selectBestSwitchCandidate(
    [
      makeAccount('week-expiring-soon', [
        { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 0, resetsAt: '2026-12-06T07:00:00.000Z' },
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 92, resetsAt: '2026-12-06T05:00:00.000Z' }
      ]),
      makeAccount('week-far', [
        { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 0, resetsAt: '2026-12-06T07:00:00.000Z' },
        { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 20, resetsAt: '2026-12-12T03:00:00.000Z' }
      ])
    ],
    { nowMs }
  )
  assert.equal(weekLowKept.candidate.id, 'week-expiring-soon')
})

test('remembers real region_unsupported from agy logs, ignores non-fatal CCPA fallbacks and stale logs, and clears immediately on successful /usage refresh', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const { findPersistentAccountBlocksSince } = await import('./tos-disabled.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  // 1. Log scanner attributes real region_unsupported to the exact email and ignores non-fatal AICode CCPA fallbacks.
  const logDir = mkdtempSync(join(tmpdir(), 'agy-region-block-log-'))
  try {
    writeFileSync(
      join(logDir, 'cli-20261214_105537.log'),
      [
        'I1214 10:55:37.872139       1 server_oauth.go:314] applyAuthResult: email=blocked@example.com, authMethod=consumer, quotaProject=',
        'W1214 10:55:40.829752     583 server_oauth.go:198] Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
        'E1214 10:55:40.865698       1 printmode.go:332] Print mode: eligibility check failed: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
      ].join('\n')
    )
    writeFileSync(
      join(logDir, 'cli-20261214_201925.log'),
      [
        'I1214 20:19:26.601196       1 server_oauth.go:314] applyAuthResult: email=fallback-ok@example.com, authMethod=consumer, quotaProject=',
        'W1214 20:19:30.589895     510 aicode_scope.go:426] AICode rejected request with LOCATION_NOT_ELIGIBLE; hiding AICode-backed flags on CCPA fallback until AICode succeeds',
        'W1214 20:19:30.590000     510 aicode_fallback.go:117] AICode request for fetch_config failed (failed to make AI Code FetchConfig request: PERMISSION_DENIED (code 403): Your location is not eligible for this service at this time. Detected location: CN.); falling back to CCPA'
      ].join('\n')
    )
    const scanned = await findPersistentAccountBlocksSince(logDir, new Date(2026, 11, 14, 10, 0, 0).getTime())
    assert.equal(scanned.byEmail.has('blocked@example.com'), true)
    assert.equal(scanned.byEmail.get('blocked@example.com').kind, 'region_unsupported')
    assert.equal(scanned.byEmail.has('fallback-ok@example.com'), false)
  } finally {
    rmSync(logDir, { recursive: true, force: true })
  }

  // 2. Controller remembers newer region_unsupported logs, skips stale logs older than updatedAt,
  //    keeps region_unsupported (with checkedAt) when /usage still fails, and clears it immediately
  //    without calling probeServiceDisabled when /usage succeeds.
  const storage = new Map()
  const switched = []
  let activeId = 'acc-main'
  const nowMs = Date.parse('2026-12-14T04:30:00.000Z')
  const w = (id, group, window, usedPct, resetsAt) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-blocked': {
        id: 'acc-blocked',
        label: 'blocked@example.com',
        email: 'blocked@example.com',
        updatedAt: '2026-12-14T04:24:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 0, '2026-12-14T09:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 0, '2026-12-20T00:00:00.000Z')
        ],
        lastError: null
      },
      'acc-stale-log': {
        id: 'acc-stale-log',
        label: 'stale@example.com',
        email: 'stale@example.com',
        updatedAt: '2026-12-14T04:28:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 50, '2026-12-14T09:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 60, '2026-12-20T00:00:00.000Z')
        ],
        lastError: null
      },
      'acc-healthy': {
        id: 'acc-healthy',
        label: 'healthy@example.com',
        email: 'healthy@example.com',
        updatedAt: '2026-12-14T04:20:00.000Z',
        windows: [
          w('gemini-5h', 'Gemini', '5h', 40, '2026-12-14T09:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 50, '2026-12-20T00:00:00.000Z')
        ],
        lastError: null
      }
    },
    switchPoolDisabledIds: []
  })

  const orca = {
    log() {},
    panels: { post() {} },
    host: {
      async call(method, params) {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, structuredClone(params.value))
          return { ok: true }
        }
        if (method === 'secrets.get') {
          return {
            value: JSON.stringify({
              auth_method: 'consumer',
              id_token_email: 'blocked@example.com',
              token: { access_token: 'ya29.mock-token', refresh_token: '1//mock-refresh-token' }
            })
          }
        }
        return { ok: true }
      }
    }
  }

  let sandboxStillRegionBlocked = true
  let probeCalls = 0
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: activeId === 'acc-main', origin: 'orca' },
        { id: 'acc-blocked', label: 'blocked@example.com', email: 'blocked@example.com', active: activeId === 'acc-blocked', origin: 'orca' },
        { id: 'acc-stale-log', label: 'stale@example.com', email: 'stale@example.com', active: activeId === 'acc-stale-log', origin: 'orca' },
        { id: 'acc-healthy', label: 'healthy@example.com', email: 'healthy@example.com', active: activeId === 'acc-healthy', origin: 'orca' }
      ]
    }),
    fetchQuota: async () => {
      if (activeId === 'acc-main') {
        return {
          windows: [
            w('gemini-5h', 'Gemini', '5h', 100, '2026-12-14T09:00:00.000Z'),
            w('gemini-weekly', 'Gemini', 'weekly', 100, '2026-12-20T00:00:00.000Z')
          ]
        }
      }
      return {
        windows: [
          w('gemini-5h', 'Gemini', '5h', 40, '2026-12-14T09:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 50, '2026-12-20T00:00:00.000Z')
        ]
      }
    },
    fetchQuotaWithCredential: async () => {
      if (sandboxStillRegionBlocked) {
        const err = new Error('地区不支持：not currently available in your location')
        err.kind = 'region_unsupported'
        throw err
      }
      return {
        windows: [
          w('gemini-5h', 'Gemini', '5h', 0, '2026-12-14T09:00:00.000Z'),
          w('gemini-weekly', 'Gemini', 'weekly', 0, '2026-12-20T00:00:00.000Z')
        ]
      }
    },
    findPersistentAccountBlocks: async () => ({
      byEmail: new Map([
        [
          'blocked@example.com',
          {
            kind: 'region_unsupported',
            message: '地区不支持：not currently available in your location',
            timestampMs: nowMs - 60_000
          }
        ],
        [
          'stale@example.com',
          {
            kind: 'region_unsupported',
            message: '地区不支持：old stale log before updatedAt',
            // 04:20 < acc-stale-log.updatedAt (04:28), so it must NOT overwrite a newer successful /usage.
            timestampMs: Date.parse('2026-12-14T04:20:00.000Z')
          }
        ]
      ]),
      unattributed: null
    }),
    probeServiceDisabled: async () => {
      probeCalls += 1
      return null
    },
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    }
  })

  try {
    await controller.loadConfig()
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    // Even though acc-blocked had 0% Gemini usage, it was marked region_unsupported from the newer log and skipped in favor of acc-healthy.
    assert.deepEqual(switched, ['acc-healthy'])
    const blockedRow = controller.getPublicState().accounts.find((a) => a.id === 'acc-blocked')
    assert.equal(blockedRow?.lastError?.kind, 'region_unsupported')
    // acc-stale-log had a newer successful updatedAt (04:28 > 04:20), so the stale log must NOT re-block it.
    const staleRow = controller.getPublicState().accounts.find((a) => a.id === 'acc-stale-log')
    assert.equal(staleRow?.lastError, null)

    // Refreshing acc-blocked while still region-blocked keeps the error and records checkedAt.
    await controller.refreshAccount('acc-blocked')
    const stillBlocked = controller.getPublicState().accounts.find((a) => a.id === 'acc-blocked')
    assert.equal(stillBlocked?.lastError?.kind, 'region_unsupported')
    assert.equal(stillBlocked?.lastError?.checkedAt, new Date(nowMs).toISOString())

    // Once proxy/region is fixed and `/usage` passes eligibility check, region_unsupported clears immediately
    // WITHOUT invoking slow prompt probe (`probeServiceDisabled`), and stays cleared across subsequent refreshes.
    sandboxStillRegionBlocked = false
    await controller.refreshAccount('acc-blocked')
    assert.equal(controller.getPublicState().accounts.find((a) => a.id === 'acc-blocked')?.lastError, null)
    assert.equal(probeCalls, 0)

    await controller.refresh({ reason: 'poll' })
    assert.equal(controller.getPublicState().accounts.find((a) => a.id === 'acc-blocked')?.lastError, null)
  } finally {
    controller.dispose()
  }
})

test('refreshAllAuthorized clears active account region_unsupported on successful /usage and probes tos_disabled even without saved secret', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const storage = new Map()
  const nowMs = Date.parse('2026-12-14T05:00:00.000Z')
  const w = (id, group, window, usedPct) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt: '2026-12-20T00:00:00.000Z'
  })

  // Case A: active account has cached region_unsupported -> refresh-all clears it on successful /usage without probe.
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-active': {
        id: 'acc-active',
        label: 'active@example.com',
        email: 'active@example.com',
        updatedAt: '2026-12-14T04:00:00.000Z',
        windows: [w('gemini-weekly', 'Gemini', 'weekly', 20)],
        lastError: { kind: 'region_unsupported', message: '地区不支持：not available in your location' }
      }
    }
  })
  const orca = {
    log() {},
    panels: { post() {} },
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings: { autoSwitchEnabled: false, globalResetFeedEnabled: false } }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, structuredClone(params.value))
          return { ok: true }
        }
        if (method === 'secrets.get') return { value: null }
        return { ok: true }
      }
    }
  }
  let probeCalls = 0
  const controllerA = createAgyQuotaController(orca, {
    now: () => nowMs,
    sleep: async () => {},
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [{ id: 'acc-active', label: 'active@example.com', email: 'active@example.com', active: true, origin: 'orca' }]
    }),
    fetchQuota: async () => ({ windows: [w('gemini-weekly', 'Gemini', 'weekly', 25)] }),
    probeServiceDisabled: async () => {
      probeCalls += 1
      return false
    }
  })
  try {
    await controllerA.hydrateFromCache()
    await controllerA.refreshAllAuthorized({ awaitCompletion: true })
    const row = controllerA.getPublicState().accounts.find((a) => a.id === 'acc-active')
    assert.equal(row?.lastError, null)
    assert.equal(controllerA.getPublicState().lastError, null)
    assert.equal(probeCalls, 0)
  } finally {
    controllerA.dispose()
  }

  // Case B: active account has tos_disabled without a saved plugin secret -> refresh-all falls back to host credential and probes.
  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-active': {
        id: 'acc-active',
        label: 'active@example.com',
        email: 'active@example.com',
        updatedAt: '2026-12-14T04:00:00.000Z',
        windows: [w('gemini-weekly', 'Gemini', 'weekly', 20)],
        lastError: { kind: 'tos_disabled', message: '账号因违反服务条款已停用' }
      }
    }
  })
  const controllerB = createAgyQuotaController(orca, {
    now: () => nowMs,
    sleep: async () => {},
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [{ id: 'acc-active', label: 'active@example.com', email: 'active@example.com', active: true, origin: 'orca' }]
    }),
    fetchQuota: async () => ({ windows: [w('gemini-weekly', 'Gemini', 'weekly', 25)] }),
    readNativeCredential: async () => ({
      contents: JSON.stringify({
        auth_method: 'consumer',
        id_token_email: 'active@example.com',
        token: { access_token: 'ya29.host-token', refresh_token: '1//host-refresh' }
      }),
      email: 'active@example.com',
      subject: null
    }),
    probeServiceDisabled: async () => {
      probeCalls += 1
      return false
    }
  })
  try {
    await controllerB.hydrateFromCache()
    await controllerB.refreshAllAuthorized({ awaitCompletion: true })
    assert.equal(probeCalls, 1)
    assert.equal(controllerB.getPublicState().accounts.find((a) => a.id === 'acc-active')?.lastError, null)
  } finally {
    controllerB.dispose()
  }
})

test('autoSwitchStrategy defaults to gemini and supports switching to opus or either via dropdown action', async () => {
  const { createAgyQuotaController } = await import('./index.mjs')
  const { selectBestSwitchCandidate } = await import('./global-reset.mjs')
  const storage = new Map()
  const switched = []
  let activeId = 'acc-a'
  const nowMs = Date.parse('2026-12-14T04:30:00.000Z')
  const w = (id, group, window, usedPct, resetsAt) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt
  })

  storage.set('quotaCacheV1', {
    version: 1,
    accounts: {
      'acc-b': {
        id: 'acc-b',
        label: 'b@example.com',
        email: 'b@example.com',
        updatedAt: '2026-12-14T04:20:00.000Z',
        windows: [
          w('gemini-weekly', 'Gemini', 'weekly', 10, '2026-12-20T00:00:00.000Z'),
          w('3p-weekly', 'Claude/GPT', 'weekly', 100, '2026-12-20T00:00:00.000Z')
        ]
      },
      'acc-c': {
        id: 'acc-c',
        label: 'c@example.com',
        email: 'c@example.com',
        updatedAt: '2026-12-14T04:20:00.000Z',
        windows: [
          w('gemini-weekly', 'Gemini', 'weekly', 80, '2026-12-20T00:00:00.000Z'),
          w('3p-weekly', 'Claude/GPT', 'weekly', 20, '2026-12-20T00:00:00.000Z')
        ]
      }
    },
    switchPoolDisabledIds: []
  })

  const orca = {
    log() {},
    panels: { post() {} },
    host: {
      async call(method, params) {
        if (method === 'settings.get') {
          return { settings: { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, structuredClone(params.value))
          return { ok: true }
        }
        return { ok: true }
      }
    }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: activeId === 'acc-a', origin: 'orca' },
        { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', active: activeId === 'acc-b', origin: 'orca' },
        { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', active: activeId === 'acc-c', origin: 'orca' }
      ]
    }),
    fetchQuota: async () => {
      if (activeId === 'acc-a') {
        return {
          windows: [
            w('gemini-weekly', 'Gemini', 'weekly', 15, '2026-12-20T00:00:00.000Z'),
            w('3p-weekly', 'Claude/GPT', 'weekly', 100, '2026-12-20T00:00:00.000Z')
          ]
        }
      }
      return {
        windows: [
          w('gemini-weekly', 'Gemini', 'weekly', 80, '2026-12-20T00:00:00.000Z'),
          w('3p-weekly', 'Claude/GPT', 'weekly', 20, '2026-12-20T00:00:00.000Z')
        ]
      }
    },
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    }
  })

  try {
    await controller.loadConfig()
    await controller.hydrateFromCache()
    assert.equal(controller.getPublicState().autoSwitchStrategy, 'gemini')

    // Under default 'gemini' strategy, Opus 100% does NOT trigger auto-switch because Gemini is 15%.
    await controller.refresh({ reason: 'poll' })
    assert.deepEqual(switched, [])

    // Switching strategy to 'opus' via dropdown immediately triggers auto-switch to acc-c (skipping acc-b whose Opus is 100%).
    await controller.setAutoSwitchStrategy({ strategy: 'opus' })
    assert.equal(controller.getPublicState().autoSwitchStrategy, 'opus')
    assert.deepEqual(switched, ['acc-c'])

    // Verify 'either' strategy picks candidate with headroom on both Gemini and Opus.
    const eitherPick = selectBestSwitchCandidate(
      [
        {
          id: 'only-gemini',
          origin: 'orca',
          active: false,
          inSwitchPool: true,
          updatedAt: '2026-12-14T04:20:00.000Z',
          windows: [
            w('gemini-weekly', 'Gemini', 'weekly', 5, '2026-12-20T00:00:00.000Z'),
            w('3p-weekly', 'Claude/GPT', 'weekly', 100, '2026-12-20T00:00:00.000Z')
          ]
        },
        {
          id: 'both-ok',
          origin: 'orca',
          active: false,
          inSwitchPool: true,
          updatedAt: '2026-12-14T04:20:00.000Z',
          windows: [
            w('gemini-weekly', 'Gemini', 'weekly', 50, '2026-12-20T00:00:00.000Z'),
            w('3p-weekly', 'Claude/GPT', 'weekly', 40, '2026-12-20T00:00:00.000Z')
          ]
        }
      ],
      { nowMs, strategy: 'either' }
    )
    assert.equal(eitherPick.candidate?.id, 'both-ok')
  } finally {
    controller.dispose()
  }
})

test('panel auto-switch toggle persists via autoSwitchPanelOverride while keeping legacy override ignored, and OMP pin/clear works with <=256 tooltip', async () => {
  const { OMP_PROVIDER, parseOmpAccountList, parseOmpUsageOutput } = await import('./omp.mjs')
  const backing = { storage: new Map(), secrets: new Map() }
  const orca = createFakeOrca({ autoSwitchEnabled: false }, backing)
  let policies = []
  const writeCalls = []
  const listed = parseOmpAccountList('1. alpha@example.com\n2. beta@example.com\n')
  const usage = parseOmpUsageOutput(
    JSON.stringify({
      generatedAt: 1797330680548,
      reports: [
        {
          provider: OMP_PROVIDER,
          limits: [
            {
              id: 'monthly',
              label: 'Monthly allowance',
              window: { id: 'monthly', resetsAt: 1798790400000 },
              amount: { used: 45.7, limit: 100, remaining: 54.3 },
              status: 'ok',
              modelUsages: [{ modelId: 'gemini-4-neon', usedPercentage: 100 }]
            }
          ],
          metadata: { email: 'alpha@example.com', accountId: 'acc-a' }
        }
      ],
      accountsWithoutUsage: [{ provider: OMP_PROVIDER, email: 'beta@example.com', accountId: 'acc-b' }]
    })
  )

  const controller = createAgyQuotaController(orca, {
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchQuota: async () => ({ windows: parseAgyUsageOutput(JSON_FIXTURE).windows }),
    fetchRoster: async () => ({ accounts: [], activeAccountId: null }),
    fetchOmpStatus: async () => ({ listed, usage, policies }),
    writeOmpPin: async (targetEmail) => {
      writeCalls.push(targetEmail)
      policies = targetEmail ? [{ provider: OMP_PROVIDER, account: { email: targetEmail }, priority: 100 }] : []
      return { ok: true, policies }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  assert.equal(controller.getPublicState().autoSwitchEnabled, false)

  const toggledOn = await controller.setAutoSwitchEnabled({ enabled: true })
  assert.equal(toggledOn.autoSwitchEnabled, true)

  const ompInitial = await controller.refreshOmp({ reason: 'startup' })
  assert.equal(ompInitial.omp.accountCount, 2)
  assert.equal(ompInitial.omp.accounts[0].limits[0].usedPct, 45.7)

  const pinned = await controller.pinOmpAccount({ email: 'beta@example.com' })
  assert.deepEqual(writeCalls, ['beta@example.com'])
  assert.equal(pinned.omp.pinnedEmail, 'beta@example.com')

  const cleared = await controller.clearOmpPin()
  assert.deepEqual(writeCalls, ['beta@example.com', null])
  assert.equal(cleared.omp.pinnedEmail, null)

  assert.equal(orca.logs.some((line) => line.includes('@example.com')), false)
  assert.equal(orca.statusUpdates.every((patch) => patch.tooltip.length <= 256), true)
  controller.dispose()

  // Restart preserves panel auto-switch override and OMP cache
  const orca2 = createFakeOrca({ autoSwitchEnabled: false }, backing)
  const controller2 = createAgyQuotaController(orca2, {
    hasLocalAgy: async () => true,
    listPairedServers: () => [],
    fetchRoster: async () => ({ accounts: [], activeAccountId: null }),
    fetchOmpStatus: async () => ({ listed: [], usage: null, policies: [] }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  await controller2.loadConfig()
  const hydrated = await controller2.hydrateFromCache()
  assert.equal(hydrated.autoSwitchEnabled, true)
  assert.equal(hydrated.omp.accountCount, 2)
  controller2.dispose()
})

test('omp snapshot distinguishes auto, single pinned, and multi-account priority gradient, sanitizes legacy cache, and attaches active cooldowns', async () => {
  const {
    OMP_PROVIDER,
    buildOmpSnapshot,
    loadOmpLocalCooldowns,
    parseOmpAccountList,
    parseOmpUsageOutput,
    sanitizeStoredOmpCache
  } = await import('./omp.mjs')
  const listed = parseOmpAccountList('1. alpha@example.com\n2. beta@example.com\n3. gamma@example.com\n')
  const usage = parseOmpUsageOutput(
    JSON.stringify({
      generatedAt: Date.parse('2026-12-22T03:00:00.000Z'),
      reports: [],
      accountsWithoutUsage: [
        { provider: OMP_PROVIDER, email: 'alpha@example.com', accountId: 'a1' },
        { provider: OMP_PROVIDER, email: 'beta@example.com', accountId: 'b2' },
        { provider: OMP_PROVIDER, email: 'gamma@example.com', accountId: 'c3' }
      ]
    })
  )

  const autoSnap = buildOmpSnapshot({ listed, usage, policies: [] })
  assert.equal(autoSnap.policyMode, 'auto')
  assert.equal(autoSnap.pinnedEmail, null)
  assert.equal(autoSnap.pinnedCount, 0)
  assert.deepEqual(
    autoSnap.accounts.map((a) => [a.email, a.pinned]),
    [
      ['alpha@example.com', false],
      ['beta@example.com', false],
      ['gamma@example.com', false]
    ]
  )

  const singleSnap = buildOmpSnapshot({
    listed,
    usage,
    policies: [{ provider: OMP_PROVIDER, account: { email: 'beta@example.com' }, priority: 100 }]
  })
  assert.equal(singleSnap.policyMode, 'pinned')
  assert.equal(singleSnap.pinnedEmail, 'beta@example.com')
  assert.equal(singleSnap.pinnedCount, 1)
  assert.equal(singleSnap.accounts[0].email, 'beta@example.com')
  assert.equal(singleSnap.accounts[0].pinned, true)
  assert.equal(singleSnap.accounts[1].pinned, false)

  const cooldowns = loadOmpLocalCooldowns({
    stateFile: '/virtual/state.json',
    nowMs: Date.parse('2026-12-22T03:00:00.000Z'),
    readFile: () =>
      JSON.stringify({
        cooldowns: [
          {
            channel: 'omp',
            account: 'beta@example.com',
            until: '2027-01-01T08:00:00Z',
            reason: 'monthly limit reached'
          },
          {
            channel: 'omp',
            account: 'alpha@example.com',
            until: '2026-12-20T00:00:00Z',
            reason: 'expired'
          }
        ]
      })
  })
  const gradSnap = buildOmpSnapshot({
    listed,
    usage,
    cooldowns,
    policies: [
      { provider: OMP_PROVIDER, account: { email: 'gamma@example.com' }, priority: 1000 },
      { provider: OMP_PROVIDER, account: { email: 'beta@example.com' }, priority: 900 },
      { provider: OMP_PROVIDER, account: { email: 'alpha@example.com' }, priority: 800 }
    ]
  })
  assert.equal(gradSnap.policyMode, 'priority')
  assert.equal(gradSnap.pinnedEmail, null)
  assert.equal(gradSnap.pinnedCount, 0)
  assert.equal(gradSnap.policyCount, 3)
  assert.deepEqual(
    gradSnap.accounts.map((a) => [a.email, a.priority, a.pinned, Boolean(a.cooldownUntil)]),
    [
      ['gamma@example.com', 1000, false, false],
      ['beta@example.com', 900, false, true],
      ['alpha@example.com', 800, false, false]
    ]
  )
  assert.equal(gradSnap.accounts[1].cooldownReason, 'monthly limit reached')

  // Legacy cache stored pinned=true for every priority>0 account; sanitizer normalizes it immediately.
  const migrated = sanitizeStoredOmpCache({
    provider: OMP_PROVIDER,
    accounts: [
      { index: 1, email: 'alpha@example.com', priority: 500, pinned: true, limits: [] },
      { index: 2, email: 'beta@example.com', priority: 1000, pinned: true, limits: [] }
    ]
  })
  assert.equal(migrated.policyMode, 'priority')
  assert.equal(migrated.pinnedEmail, null)
  assert.equal(migrated.pinnedCount, 0)
  assert.deepEqual(
    migrated.accounts.map((a) => [a.email, a.priority, a.pinned]),
    [
      ['beta@example.com', 1000, false],
      ['alpha@example.com', 500, false]
    ]
  )
})

test('panel HTML includes auto-switch toggle + help button, view tabs, and OMP pin controls', () => {
  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  assert.equal(html.includes('id="auto-switch-row"'), true)
  assert.equal(html.includes('id="auto-switch-toggle"'), true)
  assert.equal(html.includes('id="btn-auto-switch-help"'), true)
  assert.equal(html.includes('id="auto-switch-help-box"'), true)
  assert.equal(html.includes('id="auto-switch-help-list"'), true)
  assert.equal(html.includes('id="btn-omp-pin-help"'), true)
  assert.equal(html.includes('id="omp-pin-help-box"'), true)
  assert.equal(html.includes('id="omp-pin-help-list"'), true)
  assert.equal(html.includes('刷新全部额度'), true)
  assert.equal(html.includes('重新录令牌'), true)
  assert.equal(html.includes('id="view-tabs"'), true)
  assert.equal(html.includes('id="omp-section"'), true)
  assert.equal(html.includes('omp.pin'), true)
  assert.equal(html.includes('omp.clearPin'), true)
  assert.equal(html.includes('优先级排序'), true)
  assert.equal(html.includes('冷却中'), true)
  assert.equal(html.includes('autoSwitch.setEnabled'), true)
  assert.equal(html.includes("zh ? '已暂停' : 'Paused'"), true)
  assert.equal(html.includes('pill paused'), true)
  assert.equal(html.includes('account.paused !== true'), true)
})

test('parsePausedAntigravityIdsFromSettings and collectStalePluginAccountIds guard empty roster', async () => {
  const {
    parsePausedAntigravityIdsFromSettings,
    parseOrcaActiveProfileId,
    collectStalePluginAccountIds
  } = await import('./orca-host-state.mjs')

  assert.deepEqual(parsePausedAntigravityIdsFromSettings(null), [])
  assert.deepEqual(parsePausedAntigravityIdsFromSettings({}), [])
  assert.deepEqual(parsePausedAntigravityIdsFromSettings({ pausedAccounts: { antigravity: 'nope' } }), [])
  assert.deepEqual(
    parsePausedAntigravityIdsFromSettings({
      pausedAccounts: { antigravity: [' a ', '', 'a', 'b', 1, null] }
    }),
    ['a', 'b']
  )

  assert.equal(parseOrcaActiveProfileId({ activeProfileId: 'p1' }), 'p1')
  assert.equal(parseOrcaActiveProfileId({ profiles: [{ id: 'first' }] }), 'first')
  assert.equal(parseOrcaActiveProfileId(null), 'local-default')

  assert.deepEqual(
    collectStalePluginAccountIds({
      liveAccountIds: [],
      extraAccountIds: [],
      cachedIds: ['gone']
    }),
    []
  )
  assert.deepEqual(
    collectStalePluginAccountIds({
      liveAccountIds: ['live'],
      extraAccountIds: ['local-extra'],
      cachedIds: ['live', 'local-extra', 'current', 'gone', 'gone', '']
    }),
    ['gone']
  )
})

test('readOrcaPausedAntigravityIds prefers sqlite over stale json and does not fall back when db is unreadable', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { readOrcaPausedAntigravityIds } = await import('./orca-host-state.mjs')

  const root = mkdtempSync(join(tmpdir(), 'agy-orca-host-'))
  try {
    const profileDir = join(root, 'profiles', 'local-default')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: 'local-default', profiles: [{ id: 'local-default' }] })
    )
    writeFileSync(
      join(profileDir, 'orca-data.json'),
      JSON.stringify({ settings: { pausedAccounts: { antigravity: ['from-json'] } } })
    )

    const sqlite = process.getBuiltinModule('node:sqlite')
    assert.equal(typeof sqlite?.DatabaseSync, 'function')
    const dbPath = join(profileDir, 'profile-state.db')
    const db = new sqlite.DatabaseSync(dbPath)
    db.exec('CREATE TABLE profile_state_documents (domain TEXT PRIMARY KEY, payload TEXT)')
    db.prepare('INSERT INTO profile_state_documents (domain, payload) VALUES (?, ?)').run(
      'settings',
      JSON.stringify({ pausedAccounts: { antigravity: ['from-sqlite'] } })
    )
    db.close()

    assert.deepEqual(readOrcaPausedAntigravityIds({ userDataDir: root }), ['from-sqlite'])

    writeFileSync(dbPath, 'this is not sqlite')
    assert.deepEqual(readOrcaPausedAntigravityIds({ userDataDir: root }), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readOrcaPausedAntigravityIds reads orca-data.json when profile-state.db is absent', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { readOrcaPausedAntigravityIds } = await import('./orca-host-state.mjs')

  const root = mkdtempSync(join(tmpdir(), 'agy-orca-json-'))
  try {
    const profileDir = join(root, 'profiles', 'work')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(root, 'orca-profile-index.json'),
      JSON.stringify({ activeProfileId: 'work', profiles: [{ id: 'work' }] })
    )
    writeFileSync(
      join(profileDir, 'orca-data.json'),
      JSON.stringify({ settings: { pausedAccounts: { antigravity: ['from-json'] } } })
    )
    assert.deepEqual(readOrcaPausedAntigravityIds({ userDataDir: root }), ['from-json'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Orca-paused accounts leave the switch pool even if not in switchPoolDisabledIds', async () => {
  const { mergeAccountsWithCache } = await import('./index.mjs')
  const rows = mergeAccountsWithCache(
    {
      accounts: [
        { id: 'live', label: 'live@example.com', active: true },
        { id: 'paused', label: 'paused@example.com', active: false }
      ]
    },
    [],
    {
      pausedAccountIds: ['paused'],
      credentialIds: ['live', 'paused'],
      cache: {
        accounts: {},
        extraAccounts: [],
        credentialAccountIds: ['live', 'paused'],
        accountMeta: {},
        switchPoolDisabledIds: []
      }
    }
  )
  const paused = rows.find((row) => row.id === 'paused')
  const live = rows.find((row) => row.id === 'live')
  assert.equal(paused.paused, true)
  assert.equal(paused.inSwitchPool, false)
  assert.equal(live.paused, false)
  assert.equal(live.inSwitchPool, true)
})

test('controller prunes Orca-deleted accounts, keeps extraAccounts, and does not wipe on empty roster', async () => {
  const windows = parseAgyUsageOutput(JSON_FIXTURE).windows
  const goneCred = makeCredJson({ email: 'gone@example.com', subject: 'sub-gone' })
  const extraCred = makeCredJson({ email: 'extra@example.com', subject: 'sub-extra' })
  const liveCred = makeCredJson({ email: 'live@example.com', subject: 'sub-live' })
  const cacheValue = {
    version: 1,
    accounts: {
      'acc-live': {
        id: 'acc-live',
        label: 'live@example.com',
        email: 'live@example.com',
        updatedAt: '2026-12-01T08:00:00.000Z',
        windows
      },
      'acc-gone': {
        id: 'acc-gone',
        label: 'gone@example.com',
        email: 'gone@example.com',
        updatedAt: '2026-12-01T08:00:00.000Z',
        windows
      },
      'acc-extra': {
        id: 'acc-extra',
        label: 'extra@example.com',
        email: 'extra@example.com',
        updatedAt: '2026-12-01T08:00:00.000Z',
        windows
      }
    },
    extraAccounts: [{ id: 'acc-extra', label: 'extra@example.com', email: 'extra@example.com', origin: 'local' }],
    credentialAccountIds: ['acc-live', 'acc-gone', 'acc-extra'],
    accountMeta: { 'acc-gone': { plan: 'Pro' } },
    switchPoolDisabledIds: ['acc-gone'],
    quotaNotifiedAccountIds: ['acc-gone'],
    tosNotifiedFor: 'acc-gone'
  }

  const orca = createFakeOrca()
  orca.storage.set(STORAGE_CACHE_KEY, cacheValue)
  orca.secrets.set(secretKeyForAccount('acc-live'), liveCred)
  orca.secrets.set(secretKeyForAccount('acc-gone'), goneCred)
  orca.secrets.set(secretKeyForAccount('acc-extra'), extraCred)

  const controller = createAgyQuotaController(orca, {
    fetchRoster: async () => ({
      activeAccountId: 'acc-live',
      selectedAccountId: 'acc-live',
      accounts: [{ id: 'acc-live', label: 'live@example.com', email: 'live@example.com', active: true, origin: 'orca' }]
    }),
    fetchQuota: async () => ({ windows }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  const after = await controller.hydrateFromCache()
  assert.equal(after.accounts.some((account) => account.id === 'acc-gone'), false)
  assert.equal(after.accounts.some((account) => account.id === 'acc-extra'), true)
  assert.equal(orca.secrets.has(secretKeyForAccount('acc-gone')), false)
  assert.equal(orca.secrets.has(secretKeyForAccount('acc-extra')), true)
  const stored = orca.storage.get(STORAGE_CACHE_KEY)
  assert.equal(stored.accounts['acc-gone'], undefined)
  assert.equal(stored.tosNotifiedFor, null)
  assert.equal(stored.switchPoolDisabledIds.includes('acc-gone'), false)
  controller.dispose()

  const emptyOrca = createFakeOrca({}, { storage: orca.storage, secrets: orca.secrets })
  const emptyController = createAgyQuotaController(emptyOrca, {
    fetchRoster: async () => ({ accounts: [], activeAccountId: null, selectedAccountId: null }),
    fetchQuota: async () => ({ windows }),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })
  await emptyController.hydrateFromCache()
  const kept = emptyOrca.storage.get(STORAGE_CACHE_KEY)
  assert.ok(kept.accounts['acc-live'])
  assert.ok(kept.accounts['acc-extra'])
  assert.equal(emptyOrca.secrets.has(secretKeyForAccount('acc-live')), true)
  emptyController.dispose()
})

test('refreshAllAuthorized and syncAllFromOrca skip Orca-paused non-active accounts', async () => {
  const windows = parseAgyUsageOutput(JSON_FIXTURE).windows
  const orca = createFakeOrca()
  const credActive = makeCredJson({ email: 'one@example.com', subject: 'sub-a', accessToken: 'tok-a' })
  const credPaused = makeCredJson({ email: 'paused@example.com', subject: 'sub-p', accessToken: 'tok-p' })
  const credOther = makeCredJson({ email: 'other@example.com', subject: 'sub-o', accessToken: 'tok-o' })
  orca.secrets.set(secretKeyForAccount('acc-active'), credActive)
  orca.secrets.set(secretKeyForAccount('acc-paused'), credPaused)
  orca.secrets.set(secretKeyForAccount('acc-other'), credOther)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    credentialAccountIds: ['acc-active', 'acc-paused', 'acc-other']
  })

  const sandboxEmails = []
  const selectHistory = []
  let currentOrcaId = 'acc-active'
  const controller = createAgyQuotaController(orca, {
    sleep: async () => {},
    batchStaggerMs: 0,
    fetchPausedAccountIds: async () => ['acc-paused'],
    fetchRoster: async () =>
      parseAntigravityAccountList({
        result: {
          activeAccountId: currentOrcaId,
          accounts: [
            { id: 'acc-active', email: 'one@example.com', subject: 'sub-a' },
            { id: 'acc-paused', email: 'paused@example.com', subject: 'sub-p' },
            { id: 'acc-other', email: 'other@example.com', subject: 'sub-o' }
          ]
        }
      }),
    selectOrcaAccount: async (id) => {
      selectHistory.push(id)
      currentOrcaId = id
      return { ok: true }
    },
    readNativeCredential: async () => parseNativeCredential(
      currentOrcaId === 'acc-active' ? credActive : currentOrcaId === 'acc-paused' ? credPaused : credOther
    ),
    fetchQuota: async () => ({ windows }),
    fetchQuotaWithCredential: async (contents) => {
      sandboxEmails.push(parseNativeCredential(contents).email)
      return { windows: windows.map((window) => ({ ...window, usedPct: 11 })) }
    },
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {}
  })

  await controller.hydrateFromCache()
  const refreshed = await controller.refreshAllAuthorized({ awaitCompletion: true })
  assert.equal(refreshed.accounts.find((account) => account.id === 'acc-paused').paused, true)
  assert.equal(refreshed.accounts.find((account) => account.id === 'acc-paused').inSwitchPool, false)
  assert.deepEqual(sandboxEmails, ['other@example.com'])

  sandboxEmails.length = 0
  selectHistory.length = 0
  const synced = await controller.syncAllFromOrca({ forceRecapture: true, awaitCompletion: true })
  assert.equal(selectHistory.includes('acc-paused'), false)
  assert.equal(sandboxEmails.includes('paused@example.com'), false)
  assert.equal(synced.accounts.find((account) => account.id === 'acc-paused').paused, true)
  controller.dispose()
})

test('cli status marks Orca-paused accounts and excludes them from the switch pool', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-cli-paused-'))
  try {
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchThresholdPercent: 98 }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        quotaCacheV1: {
          version: 1,
          accounts: {
            'acc-main': {
              id: 'acc-main',
              label: 'main@example.com',
              email: 'main@example.com',
              updatedAt: '2026-12-01T08:00:00.000Z',
              windows: [
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2026-12-08T00:00:00.000Z' }
              ]
            },
            'acc-paused': {
              id: 'acc-paused',
              label: 'paused@example.com',
              email: 'paused@example.com',
              updatedAt: '2026-12-01T08:00:00.000Z',
              windows: [
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 1, resetsAt: '2026-12-08T00:00:00.000Z' }
              ]
            }
          }
        }
      })
    )
    const result = await runAgyQuotaCli(['status', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-01T10:00:00.000Z'),
      fetchPausedAccountIds: async () => ['acc-paused'],
      listRoster: async () => ({
        activeAccountId: 'acc-main',
        selectedAccountId: 'acc-main',
        accounts: [
          { id: 'acc-main', label: 'main@example.com', email: 'main@example.com', active: true, origin: 'orca' },
          { id: 'acc-paused', label: 'paused@example.com', email: 'paused@example.com', active: false, origin: 'orca' }
        ]
      })
    })
    assert.equal(result.exitCode, 0)
    const paused = result.payload.accounts.find((account) => account.id === 'acc-paused')
    assert.equal(paused.paused, true)
    assert.equal(paused.inSwitchPool, false)
    assert.match(result.text, /paused/)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('weekly wakeup helpers enforce 1-3m fresh jitter, immediate overdue/unstarted execution, safety margin, scope filtering, and cross-cycle cooldown', async () => {
  const {
    buildWeeklyWakeupArgs,
    evaluateWeeklyWindowForWakeup,
    findWeeklyWakeupWindows,
    pickRandomWakeupDelayMs,
    reconcileWeeklyWakeups
  } = await import('./weekly-wakeup.mjs')

  assert.equal(pickRandomWakeupDelayMs(() => 0), 60_000)
  assert.equal(pickRandomWakeupDelayMs(() => 1), 3 * 60_000)
  assert.equal(pickRandomWakeupDelayMs(() => Number.NaN), 2 * 60_000)

  const geminiArgs = buildWeeklyWakeupArgs('gemini')
  assert.deepEqual(geminiArgs.slice(0, 4), ['-p', 'ping', '--model', 'gemini-helium-low'])
  assert.ok(geminiArgs.includes('--no-server'))
  assert.ok(geminiArgs.includes('--disable-slash-commands'))
  const claudeArgs = buildWeeklyWakeupArgs('claude')
  assert.deepEqual(claudeArgs.slice(0, 4), ['-p', 'ping', '--model', 'claude-sonnet-5-5-low'])

  const nowMs = Date.parse('2026-12-24T10:00:00.000Z')
  assert.equal(
    evaluateWeeklyWindowForWakeup(
      { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: '2026-12-31T10:00:00.000Z' },
      nowMs
    ).eligible,
    false
  )
  assert.equal(
    evaluateWeeklyWindowForWakeup(
      { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 98, resetsAt: '2026-12-24T09:59:30.000Z' },
      nowMs
    ).eligible,
    false
  )
  assert.deepEqual(
    evaluateWeeklyWindowForWakeup(
      { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 98, resetsAt: '2026-12-24T09:58:00.000Z' },
      nowMs
    ),
    {
      eligible: true,
      reason: 'reset_passed',
      cycleKey: 'reset:2026-12-24T09:58:00.000Z',
      immediate: false
    }
  )
  assert.deepEqual(
    evaluateWeeklyWindowForWakeup(
      { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 98, resetsAt: '2026-12-24T09:50:00.000Z' },
      nowMs
    ),
    {
      eligible: true,
      reason: 'reset_passed',
      cycleKey: 'reset:2026-12-24T09:50:00.000Z',
      immediate: true
    }
  )
  assert.equal(
    evaluateWeeklyWindowForWakeup(
      { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 0, resetsAt: null },
      nowMs
    ).reason,
    'unstarted'
  )
  assert.equal(
    evaluateWeeklyWindowForWakeup(
      { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 40, resetsAt: null },
      nowMs
    ).eligible,
    false
  )

  const windows = [
    { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null },
    { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 0, resetsAt: null },
    { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 0, resetsAt: null }
  ]
  assert.deepEqual(findWeeklyWakeupWindows(windows, 'gemini').map((item) => item.bucket), ['gemini'])
  assert.deepEqual(findWeeklyWakeupWindows(windows, 'both').map((item) => item.bucket), ['gemini', 'claude'])

  const freshResetWindows = [
    { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 98, resetsAt: '2026-12-24T09:58:00.000Z' }
  ]
  const accounts = [
    { id: 'acc-ok', origin: 'orca', inSwitchPool: true, orcaPaused: false, status: 'ok', hasCredential: true, windows: freshResetWindows },
    { id: 'acc-no-cred', origin: 'orca', inSwitchPool: true, orcaPaused: false, status: 'ok', hasCredential: false, windows: freshResetWindows },
    { id: 'acc-paused', origin: 'orca', inSwitchPool: false, orcaPaused: true, status: 'ok', windows: freshResetWindows },
    { id: 'acc-dead', origin: 'orca', inSwitchPool: true, orcaPaused: false, status: 'error', lastError: { kind: 'signed_out', message: 'out' }, windows: freshResetWindows },
    { id: 'acc-tos', origin: 'orca', inSwitchPool: true, orcaPaused: false, status: 'error', lastError: { kind: 'tos_disabled', message: 'tos' }, windows: freshResetWindows }
  ]

  // Fresh reset (<5m ago): short 1-3m jitter (randomFn=0.5 -> 2m).
  const first = reconcileWeeklyWakeups({ accounts, wakeupState: null, scope: 'gemini', nowMs, randomFn: () => 0.5 })
  assert.equal(Object.keys(first.state.pendingByKey).length, 2)
  assert.equal(first.state.pendingByKey['acc-ok::gemini'].plannedRunAt, '2026-12-24T10:02:00.000Z')
  assert.equal(first.state.pendingByKey['acc-no-cred::gemini'].plannedRunAt, '2026-12-24T10:02:00.000Z')
  assert.equal(first.due.length, 0)

  // Unstarted or overdue (>5m): immediate execution (0 delay) AND pulls stale future plannedRunAt forward.
  const immediatePull = reconcileWeeklyWakeups({
    accounts: [{ id: 'acc-ok', origin: 'orca', inSwitchPool: true, orcaPaused: false, status: 'ok', hasCredential: true, windows }],
    wakeupState: {
      pendingByKey: {
        'acc-ok::gemini': {
          accountId: 'acc-ok',
          bucket: 'gemini',
          cycleKey: 'unstarted:2026-12-24',
          scheduledAt: '2026-12-24T09:50:00.000Z',
          plannedRunAt: '2026-12-24T10:55:00.000Z',
          reason: 'unstarted'
        }
      },
      historyByKey: {}
    },
    scope: 'gemini',
    nowMs,
    randomFn: () => 1
  })
  assert.equal(immediatePull.state.pendingByKey['acc-ok::gemini'].plannedRunAt, '2026-12-24T10:00:00.000Z')
  assert.equal(immediatePull.due.length, 1)

  // Regression: a reset:* success followed immediately by unstarted:* still respects the 10-minute cooldown.
  const cooled = reconcileWeeklyWakeups({
    accounts: accounts.filter((a) => a.id !== 'acc-no-cred'),
    wakeupState: {
      pendingByKey: {},
      historyByKey: {
        'acc-ok::gemini': {
          cycleKey: 'reset:2026-12-24T09:58:00.000Z',
          lastTriggeredAt: '2026-12-24T09:55:00.000Z',
          lastStatus: 'ok'
        }
      }
    },
    scope: 'gemini',
    nowMs,
    randomFn: () => 0
  })
  assert.equal(Object.keys(cooled.state.pendingByKey).length, 0)
})

test('createAgyQuotaController keeps auto wake-up off by default and verifies live quota before pinging', async () => {
  let currentNowMs = Date.parse('2026-12-24T10:00:00.000Z')
  const storage = new Map()
  const secrets = new Map()
  const credJson = JSON.stringify({
    auth_method: 'google',
    id_token_email: 'pool@example.com',
    token: { access_token: 'tok-test' }
  })
  secrets.set(secretKeyForAccount('acc-pool'), credJson)
  storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    credentialAccountIds: ['acc-pool'],
    accounts: {
      'acc-pool': {
        id: 'acc-pool',
        label: 'pool@example.com',
        email: 'pool@example.com',
        updatedAt: '2026-12-24T08:00:00.000Z',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 98, resetsAt: '2026-12-24T09:58:00.000Z' }
        ]
      }
    }
  })

  const settings = { autoWakeupEnabled: false, autoWakeupScope: 'gemini', globalResetFeedEnabled: false }
  const pingCalls = []
  let sandboxQuotaReads = 0
  let sandboxQuotaMode = 'still_exhausted'
  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings }
        if (method === 'storage.get') return { value: storage.get(params.key) }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'secrets.get') return { value: secrets.get(params.key) ?? null }
        if (method === 'secrets.set') {
          secrets.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'statusBar.update') return { ok: true }
        return null
      }
    },
    panels: { post() {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => currentNowMs,
    weeklyWakeupRandom: () => 0,
    weeklyWakeupPollMs: 0,
    fetchRoster: async () => ({
      activeAccountId: 'acc-pool',
      selectedAccountId: 'acc-pool',
      currentAccount: { email: 'pool@example.com', identityKnown: true, unread: false },
      accounts: [{ id: 'acc-pool', label: 'pool@example.com', email: 'pool@example.com', active: true, origin: 'orca' }]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({
      windows: [
        { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 98, resetsAt: '2026-12-24T09:58:00.000Z' }
      ]
    }),
    fetchQuotaWithCredential: async () => {
      sandboxQuotaReads += 1
      if (sandboxQuotaMode === 'still_exhausted') {
        return {
          windows: [
            { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 100, resetsAt: '2026-12-24T09:58:00.000Z' }
          ]
        }
      }
      if (sandboxQuotaMode === 'ready') {
        sandboxQuotaMode = 'ticking'
        return {
          windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: null }]
        }
      }
      return {
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-31T10:15:00.000Z' }
        ]
      }
    },
    runWeeklyWakeupPing: async (args) => {
      pingCalls.push(args)
      return { ok: true }
    },
    listPairedServers: () => []
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  assert.equal(controller.getPublicState().autoWakeupEnabled, false)
  assert.equal((await controller.runWeeklyWakeupTick()).executed, 0)
  assert.equal(pingCalls.length, 0)

  // Enable wake-up: first tick schedules 1m later (randomFn=0), does not fire immediately.
  settings.autoWakeupEnabled = true
  await controller.loadConfig()
  const scheduled = await controller.runWeeklyWakeupTick()
  assert.equal(scheduled.scheduled, 1)
  assert.equal(scheduled.executed, 0)
  assert.equal(pingCalls.length, 0)

  // Advance past 1m while live /usage still says 100% used: must NOT ping!
  currentNowMs += 2 * 60_000
  const skipped = await controller.runWeeklyWakeupTick()
  assert.equal(skipped.executed, 0)
  assert.equal(pingCalls.length, 0)
  assert.equal(sandboxQuotaReads, 1)
  assert.equal(controller.getPublicState().weeklyWakeup.recent[0].lastStatus, 'skipped_not_reset')

  // Advance past 10m cooldown (now >5m overdue), flip live /usage to reset (0% used, unstarted): executes immediately without extra delay.
  currentNowMs += 11 * 60_000
  sandboxQuotaMode = 'ready'
  const fired = await controller.runWeeklyWakeupTick()
  assert.equal(fired.executed, 1)
  assert.equal(pingCalls.length, 1)
  assert.equal(pingCalls[0].bucket, 'gemini')
  assert.equal(pingCalls[0].model, 'gemini-helium-low')
  assert.equal(controller.getPublicState().weeklyWakeup.recent[0].lastStatus, 'ok')
  assert.equal(controller.getPublicState().windows[0].resetsAt, '2026-12-31T10:15:00.000Z')

  // Once the 7-day countdown is ticking, subsequent ticks do nothing.
  currentNowMs += 30 * 60_000
  const idle = await controller.runWeeklyWakeupTick()
  assert.equal(idle.scheduled, 0)
  assert.equal(pingCalls.length, 1)

  controller.dispose()
})

test('createAgyQuotaController auto-captures missing token by briefly switching and restores active account before pinging', async () => {
  let currentNowMs = Date.parse('2026-12-24T10:00:00.000Z')
  const storage = new Map()
  const secrets = new Map()
  let activeAccountId = 'acc-active'
  const selectCalls = []
  const pingCalls = []
  let sandboxReads = 0
  let keychainMode = 'match'

  const makeCred = (email, subject) => {
    const payload = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', email, email_verified: true, sub: subject })).toString('base64url')
    return {
      contents: JSON.stringify({
        auth_method: 'consumer',
        id_token_email: email,
        token: { access_token: `tok-${subject}`, id_token: `h.${payload}.s` }
      }),
      authMethod: 'consumer',
      email,
      subject
    }
  }

  const missingCred = makeCred('missing@example.com', 'sub-missing')
  const wrongCred = makeCred('other@example.com', 'sub-other')
  const activeCred = makeCred('active@example.com', 'sub-active')

  storage.set('quotaCacheV1', {
    version: 1,
    credentialAccountIds: [],
    accounts: {
      'acc-active': {
        id: 'acc-active',
        label: 'active@example.com',
        email: 'active@example.com',
        subject: 'sub-active',
        updatedAt: '2026-12-24T09:50:00.000Z',
        windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2026-12-30T10:00:00.000Z' }]
      },
      'acc-missing': {
        id: 'acc-missing',
        label: 'missing@example.com',
        email: 'missing@example.com',
        subject: 'sub-missing',
        updatedAt: '2026-12-24T09:50:00.000Z',
        windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 100, resetsAt: '2026-12-24T09:50:00.000Z' }]
      }
    }
  })

  const settings = { autoWakeupEnabled: true, autoWakeupScope: 'gemini', globalResetFeedEnabled: false }
  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings }
        if (method === 'storage.get') return { value: storage.get(params.key) }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'secrets.get') return { value: secrets.get(params.key) ?? null }
        if (method === 'secrets.set') {
          secrets.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'statusBar.update') return { ok: true }
        return null
      }
    },
    panels: { post() {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => currentNowMs,
    weeklyWakeupRandom: () => 0,
    weeklyWakeupPollMs: 0,
    fetchRoster: async () => ({
      activeAccountId,
      selectedAccountId: activeAccountId,
      currentAccount: {
        email: activeAccountId === 'acc-missing' ? 'missing@example.com' : 'active@example.com',
        subject: activeAccountId === 'acc-missing' ? 'sub-missing' : 'sub-active',
        identityKnown: true,
        unread: false
      },
      accounts: [
        { id: 'acc-active', label: 'active@example.com', email: 'active@example.com', subject: 'sub-active', active: activeAccountId === 'acc-active', origin: 'orca' },
        { id: 'acc-missing', label: 'missing@example.com', email: 'missing@example.com', subject: 'sub-missing', active: activeAccountId === 'acc-missing', origin: 'orca' }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    selectOrcaAccount: async (accountId) => {
      selectCalls.push(accountId)
      activeAccountId = accountId
    },
    readNativeCredential: async () => {
      if (activeAccountId === 'acc-missing') {
        if (keychainMode === 'empty') return null
        if (keychainMode === 'mismatch') return wrongCred
        return missingCred
      }
      return activeCred
    },
    fetchQuotaWithCredential: async (cred) => {
      assert.equal(activeAccountId, 'acc-active')
      if (cred === activeCred.contents) {
        return { windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2026-12-30T10:00:00.000Z' }] }
      }
      sandboxReads += 1
      assert.equal(cred, missingCred.contents)
      if (sandboxReads <= 2) {
        return { windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: null }] }
      }
      return { windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 0, resetsAt: '2026-12-31T10:15:00.000Z' }] }
    },
    runWeeklyWakeupPing: async (args) => {
      assert.equal(activeAccountId, 'acc-active')
      assert.equal(args.credentialContents, missingCred.contents)
      pingCalls.push(args)
      return { ok: true }
    },
    listPairedServers: () => []
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()

  // Overdue (>5m) + empty keychain: captures active token without switching, switches once for acc-missing, restores active login, records skipped_no_credential without double-switching.
  keychainMode = 'empty'
  const emptyRun = await controller.runWeeklyWakeupTick()
  assert.equal(emptyRun.executed, 0)
  assert.deepEqual(selectCalls, ['acc-missing', 'acc-active'])
  assert.equal(activeAccountId, 'acc-active')
  assert.equal(controller.getPublicState().weeklyWakeup.recent[0].lastStatus, 'skipped_no_credential')
  assert.ok(secrets.has(secretKeyForAccount('acc-active')))
  assert.equal(secrets.has(secretKeyForAccount('acc-missing')), false)

  // Identity mismatch after 10m cooldown: switches once, refuses wrong token, restores active login.
  selectCalls.length = 0
  keychainMode = 'mismatch'
  currentNowMs += 11 * 60_000
  await controller.runWeeklyWakeupTick()
  assert.deepEqual(selectCalls, ['acc-missing', 'acc-active'])
  assert.equal(activeAccountId, 'acc-active')
  assert.equal(controller.getPublicState().weeklyWakeup.recent[0].lastStatus, 'skipped_no_credential')
  assert.equal(secrets.has(secretKeyForAccount('acc-missing')), false)

  // Matching credential after 10m cooldown: proactively captures token, restores active login, refreshes real quota, and immediately pings in the same tick.
  selectCalls.length = 0
  keychainMode = 'match'
  currentNowMs += 11 * 60_000
  const fired = await controller.runWeeklyWakeupTick()
  assert.equal(fired.executed, 1)
  assert.deepEqual(selectCalls, ['acc-missing', 'acc-active'])
  assert.equal(activeAccountId, 'acc-active')
  assert.equal(pingCalls.length, 1)
  assert.equal(pingCalls[0].accountId, 'acc-missing')
  assert.equal(controller.getPublicState().weeklyWakeup.recent[0].lastStatus, 'ok')
  assert.ok(storage.get('quotaCacheV1').credentialAccountIds.includes('acc-missing'))

  controller.dispose()
})

test('credentials.mjs reads macOS unified Keychain slot when unified-session marker exists and writes unified sandbox layout', async () => {
  const { existsSync, readFileSync: readFsSync } = await import('node:fs')
  const {
    KEYCHAIN_ACCOUNT,
    KEYCHAIN_UNIFIED_ACCOUNT,
    parseNativeCredential,
    readNativeHostCredential,
    runAgyInSandbox,
    sandboxTokenPath,
    sandboxUnifiedSessionPath
  } = await import('./credentials.mjs')

  const legacyJson = JSON.stringify({
    auth_method: 'consumer',
    id_token_email: 'legacy@example.com',
    token: { access_token: 'tok-legacy' }
  })
  const unifiedJson = JSON.stringify({
    auth_method: 'consumer',
    id_token_email: 'unified@example.com',
    unified: true,
    token: { access_token: 'tok-unified' }
  })
  assert.equal(parseNativeCredential(legacyJson).unified, false)
  assert.equal(parseNativeCredential(unifiedJson).unified, true)

  const readCalls = []
  const mockKeychain = async (_service, account) => {
    readCalls.push(account)
    if (account === KEYCHAIN_UNIFIED_ACCOUNT) return `go-keyring-base64:${Buffer.from(unifiedJson, 'utf8').toString('base64')}`
    if (account === KEYCHAIN_ACCOUNT) return `go-keyring-base64:${Buffer.from(legacyJson, 'utf8').toString('base64')}`
    return null
  }

  // With unified-session marker present -> reads antigravity-unified slot.
  const unifiedRead = await readNativeHostCredential({
    platform: 'darwin',
    env: {},
    home: '/tmp/fake-home',
    fileExists: async (p) => p.endsWith('antigravity-unified-session'),
    readKeychain: mockKeychain
  })
  assert.equal(unifiedRead?.email, 'unified@example.com')
  assert.equal(unifiedRead?.unified, true)
  assert.deepEqual(readCalls, [KEYCHAIN_UNIFIED_ACCOUNT])

  // Without unified-session marker -> reads legacy antigravity slot.
  readCalls.length = 0
  const legacyRead = await readNativeHostCredential({
    platform: 'darwin',
    env: {},
    home: '/tmp/fake-home',
    fileExists: async () => false,
    readKeychain: mockKeychain
  })
  assert.equal(legacyRead?.email, 'legacy@example.com')
  assert.equal(legacyRead?.unified, false)
  assert.deepEqual(readCalls, [KEYCHAIN_ACCOUNT])

  // Sandbox writes antigravity-oauth-token-unified + unified-session marker for unified tokens and picks up refreshed unified token.
  const refreshedUnified = JSON.stringify({
    auth_method: 'consumer',
    id_token_email: 'unified@example.com',
    unified: true,
    token: { access_token: 'tok-unified-refreshed' }
  })
  let sawUnifiedFile = false
  let sawUnifiedMarker = false
  let sawLegacyFile = false
  const sandboxResult = await runAgyInSandbox({
    bin: '/bin/echo',
    credentialContents: unifiedJson,
    env: { AGY_UNIFIED_LOGIN: '0' },
    args: ['-p', '/usage'],
    exec: (_bin, _args, opts, cb) => {
      assert.equal(opts.env.AGY_UNIFIED_LOGIN, undefined)
      sawUnifiedFile = existsSync(sandboxTokenPath(opts.cwd, { unified: true }))
      sawUnifiedMarker = existsSync(sandboxUnifiedSessionPath(opts.cwd))
      sawLegacyFile = existsSync(sandboxTokenPath(opts.cwd, { unified: false }))
      assert.equal(readFsSync(sandboxTokenPath(opts.cwd, { unified: true }), 'utf8'), unifiedJson)
      writeFileSync(sandboxTokenPath(opts.cwd, { unified: true }), refreshedUnified, 'utf8')
      cb(null, '{"status":"SUCCESS","response":""}', '')
    }
  })
  assert.equal(sawUnifiedFile, true)
  assert.equal(sawUnifiedMarker, true)
  assert.equal(sawLegacyFile, false)
  assert.equal(sandboxResult.refreshedCredential, refreshedUnified)
})

test('panel auto wake-up switch and scope persist via cache overrides and reset on settings change', async () => {
  const html = readFileSync(join(PLUGIN_DIR, 'panel/index.html'), 'utf8')
  assert.match(html, /id="btn-auto-settings-toggle"/)
  assert.match(html, /id="auto-settings-panel"/)
  assert.match(html, /id="auto-wakeup-toggle"/)
  assert.match(html, /id="wakeup-scope-select"/)
  assert.match(html, /autoWakeup\.setEnabled/)
  assert.match(html, /autoWakeup\.setScope/)
  assert.match(html, /自动唤醒/)
  assert.doesNotMatch(html, /自动点亮/)
  assert.equal((html.match(/elBtnAutoSettingsToggle\.addEventListener/g) ?? []).length, 1)
  assert.doesNotMatch(html, /formatLocalTime\(wakeupPending\[0\]\.plannedRunAt,\s*currentMs\)/)

  const storage = new Map()
  const settings = { autoWakeupEnabled: false, autoWakeupScope: 'gemini', globalResetFeedEnabled: false }
  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings }
        if (method === 'storage.get') return { value: storage.get(params.key) }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'statusBar.update') return { ok: true }
        return null
      }
    },
    panels: { post() {} }
  }
  const controller = createAgyQuotaController(orca, {
    weeklyWakeupPollMs: 0,
    fetchRoster: async () => ({ activeAccountId: null, selectedAccountId: null, currentAccount: null, accounts: [] }),
    fetchPausedAccountIds: async () => [],
    listPairedServers: () => []
  })
  await controller.loadConfig()
  await controller.hydrateFromCache()
  assert.equal(controller.getPublicState().autoWakeupEnabled, false)
  assert.equal(controller.getPublicState().autoWakeupScope, 'gemini')

  const onState = await controller.setAutoWakeupEnabled({ enabled: true })
  assert.equal(onState.autoWakeupEnabled, true)
  const bothState = await controller.setAutoWakeupScope({ scope: 'both' })
  assert.equal(bothState.autoWakeupScope, 'both')

  await controller.handleSettingsChanged()
  assert.equal(controller.getPublicState().autoWakeupEnabled, false)
  assert.equal(controller.getPublicState().autoWakeupScope, 'gemini')
  controller.dispose()
})

test('panel inline script renders account cards without throwing when auto wake-up has pending pings', async () => {
  const vm = await import('node:vm')
  const html = readFileSync(join(PLUGIN_DIR, 'panel/index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match, 'inline script should exist')

  const elements = new Map()
  function makeEl(id = '') {
    const el = {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      className: '',
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      options: [],
      children: [],
      attributes: {},
      classList: {
        add() {},
        remove() {},
        toggle() {}
      },
      setAttribute(name, val) {
        this.attributes[name] = String(val)
      },
      addEventListener() {},
      append(...nodes) {
        this.children.push(...nodes)
      },
      replaceChildren(...nodes) {
        this.children = [...nodes]
      },
      querySelectorAll() {
        return []
      },
      querySelector() {
        return null
      }
    }
    return el
  }

  for (const idMatch of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(idMatch[1], makeEl(idMatch[1]))
  }
  elements.get('strategy-select').options = [{ value: 'gemini', textContent: '' }, { value: 'opus', textContent: '' }, { value: 'either', textContent: '' }]
  elements.get('wakeup-scope-select').options = [{ value: 'gemini', textContent: '' }, { value: 'both', textContent: '' }]

  const sampleState = {
    status: 'ok',
    uiLanguage: 'zh-CN',
    updatedAt: '2026-12-24T07:34:00.000Z',
    autoSwitchEnabled: true,
    autoSwitchStrategy: 'gemini',
    autoSwitchThresholdPercent: 98,
    autoWakeupEnabled: true,
    autoWakeupScope: 'both',
    weeklyWakeup: {
      pending: [{ accountId: 'acc-1', bucket: 'claude', plannedRunAt: '2026-12-24T08:05:00.000Z', reason: 'unstarted' }],
      recent: []
    },
    accounts: [
      {
        id: 'acc-1',
        label: 'demo@example.com',
        active: true,
        status: 'ok',
        hasCredential: true,
        inSwitchPool: true,
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2026-12-31T08:00:00.000Z' }
        ]
      }
    ],
    omp: { status: 'no_binary', accounts: [] }
  }

  let messageHandler = null
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    RegExp,
    JSON,
    Promise,
    Error,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    document: {
      documentElement: makeEl('html'),
      hidden: false,
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeEl(id))
        return elements.get(id)
      },
      createElement(tag) {
        return makeEl(tag)
      },
      createTextNode(text) {
        return { textContent: String(text) }
      }
    },
    navigator: { language: 'zh-CN' },
    window: {
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {},
      orca: {
        locale: 'zh-CN',
        plugin: {
          request: async () => sampleState,
          on(name, fn) {
            if (name === 'quota.updated') messageHandler = fn
          }
        }
      }
    }
  }
  sandbox.globalThis = sandbox

  vm.runInNewContext(match[1], sandbox, { filename: 'panel/index.html' })
  await new Promise((resolve) => setImmediate(resolve))
  if (messageHandler) messageHandler(sampleState)

  assert.equal(elements.get('wakeup-banner').hidden, false)
  assert.match(elements.get('wakeup-banner-text').textContent, /自动唤醒：1 个待发 ping/)
  assert.ok(elements.get('rows').children.length > 0, 'account cards must render below automation panel')
})

test('bonus global reset keeps original future reset time in switch ranking, skips ping when resetsAt exists, checks/pings when resetsAt is null, schedules no-credential wakeup, and shows both in panel', async () => {
  const vm = await import('node:vm')
  const { applyGlobalGeminiResetToCache, selectBestSwitchCandidate } = await import('./global-reset.mjs')
  const { evaluateWeeklyWindowForWakeup, reconcileWeeklyWakeups } = await import('./weekly-wakeup.mjs')

  const resetIso = '2026-12-24T22:51:24.000Z'
  const nowMs = Date.parse('2026-12-25T02:20:00.000Z')
  const cache = {
    accounts: {
      soon: {
        id: 'soon',
        updatedAt: '2026-12-24T20:00:00.000Z',
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 90, resetsAt: '2026-12-25T06:50:00.000Z' }]
      },
      later: {
        id: 'later',
        updatedAt: '2026-12-24T20:00:00.000Z',
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 90, resetsAt: '2026-12-29T06:50:00.000Z' }]
      }
    }
  }
  applyGlobalGeminiResetToCache(
    cache,
    { guid: 'xmas-reset', pubDate: resetIso, resetAtMs: Date.parse(resetIso), title: 'Holiday reset', scope: 'all' },
    [
      { id: 'soon', plan: 'Ultra 20x' },
      { id: 'later', plan: 'Ultra 20x' }
    ],
    { nowMs }
  )

  // Switch pool picks the account whose bonus 0% resets soonest (keeps original resetsAt).
  const picked = selectBestSwitchCandidate(
    [
      { id: 'later', origin: 'orca', inSwitchPool: true, updatedAt: cache.accounts.later.updatedAt, windows: cache.accounts.later.windows },
      { id: 'soon', origin: 'orca', inSwitchPool: true, updatedAt: cache.accounts.soon.updatedAt, windows: cache.accounts.soon.windows }
    ],
    { nowMs }
  )
  assert.equal(picked.candidate.id, 'soon')

  // Preserved future resetsAt does NOT trigger a ping; missing resetsAt (null) schedules a live check & ping if still unstarted.
  assert.deepEqual(
    evaluateWeeklyWindowForWakeup(cache.accounts.soon.windows[0], nowMs),
    { eligible: false, reason: 'active_countdown', cycleKey: null, immediate: false }
  )
  assert.deepEqual(
    evaluateWeeklyWindowForWakeup(
      { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null, globalResetAt: resetIso },
      nowMs
    ),
    { eligible: true, reason: 'global_reset', cycleKey: `global:${resetIso}`, immediate: true }
  )

  // Tokenless pooled accounts stay eligible for wake-up so the worker can briefly switch to capture their token before pinging.
  const rec = reconcileWeeklyWakeups({
    accounts: [
      {
        id: 'no-cred',
        origin: 'orca',
        hasCredential: false,
        inSwitchPool: true,
        orcaPaused: false,
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null }]
      },
      {
        id: 'with-cred',
        origin: 'orca',
        hasCredential: true,
        inSwitchPool: true,
        orcaPaused: false,
        windows: [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: null }]
      }
    ],
    wakeupState: {
      pendingByKey: {
        'no-cred::gemini': {
          accountId: 'no-cred',
          bucket: 'gemini',
          cycleKey: 'unstarted:2026-12-25',
          scheduledAt: '2026-12-25T02:00:00.000Z',
          plannedRunAt: '2026-12-25T02:30:00.000Z',
          reason: 'unstarted'
        }
      },
      historyByKey: {}
    },
    scope: 'gemini',
    nowMs,
    randomFn: () => 0
  })
  assert.ok(rec.state.pendingByKey['no-cred::gemini'])
  assert.ok(rec.state.pendingByKey['with-cred::gemini'])

  // Panel shows BOTH "已清零" AND the preserved original future reset countdown/clock.
  const html = readFileSync(join(PLUGIN_DIR, 'panel/index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  const elements = new Map()
  function makeEl(id = '') {
    return {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      className: '',
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      options: [],
      children: [],
      attributes: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(name, val) {
        this.attributes[name] = String(val)
      },
      addEventListener() {},
      append(...nodes) {
        this.children.push(...nodes)
      },
      replaceChildren(...nodes) {
        this.children = [...nodes]
      },
      querySelectorAll() {
        return []
      },
      querySelector() {
        return null
      }
    }
  }
  for (const idMatch of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(idMatch[1], makeEl(idMatch[1]))
  }
  const collectTexts = (node, out = []) => {
    if (!node) return out
    if (node.textContent) out.push(node.textContent)
    for (const child of node.children || []) collectTexts(child, out)
    return out
  }
  const sampleState = {
    status: 'ok',
    uiLanguage: 'zh-CN',
    updatedAt: '2026-12-25T02:19:00.000Z',
    accounts: [
      {
        id: 'soon',
        label: 'soon@example.com',
        active: false,
        status: 'ok',
        hasCredential: false,
        inSwitchPool: true,
        updatedAt: '2026-12-24T20:00:00.000Z',
        windows: cache.accounts.soon.windows
      }
    ],
    omp: { status: 'no_binary', accounts: [] }
  }
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [nowMs] : args))
    }
    static now() {
      return nowMs
    }
  }
  const sandbox = {
    console,
    Date: FixedDate,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    RegExp,
    JSON,
    Promise,
    Error,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    document: {
      documentElement: makeEl('html'),
      hidden: false,
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeEl(id))
        return elements.get(id)
      },
      createElement(tag) {
        return makeEl(tag)
      },
      createTextNode(text) {
        return { textContent: String(text) }
      }
    },
    navigator: { language: 'zh-CN' },
    window: {
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {},
      orca: {
        locale: 'zh-CN',
        plugin: {
          request: async () => sampleState,
          on() {}
        }
      }
    }
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(match[1], sandbox, { filename: 'panel/index.html' })
  await new Promise((resolve) => setImmediate(resolve))
  const joined = collectTexts(elements.get('rows')).join(' | ')
  assert.match(joined, /已清零 · .*后重置/)
  assert.match(joined, /重置/)
})

test('EDF expiry uses 48h probe window, preserves autoRenew exemption, 5h-only guard, and either-strategy min deadline', async () => {
  const { EXPIRY_GRACE_DAYS, isAccountExpired, isAccountInExpiryProbeWindow, selectBestSwitchCandidate, strategySwitchHeadroom } = await import('./global-reset.mjs')
  const nowMs = new Date(2026, 11, 25, 11, 0, 0).getTime()
  const endOfDayMs = (y, m, d) => new Date(y, m - 1, d, 23, 59, 59, 999).getTime()

  assert.equal(EXPIRY_GRACE_DAYS, 2)
  // Auto-renew account past CSV billing date (e.g. 2026-12-22 on 12-25) stays eligible and ignores expiresAt.
  assert.equal(isAccountExpired({ expiresAt: '2026-12-22', autoRenew: true }, nowMs), false)
  // Non-auto-renew account enters a 48h probe window after end-of-day on expiresAt and hard-expires after 48h:
  // On 12-25 11:00: 12-22 ended 59h ago (expired), 12-23 ended 35h ago (in 48h probe window), 12-25 is not yet expired.
  assert.equal(isAccountExpired({ expiresAt: '2026-12-22', autoRenew: false }, nowMs), true)
  assert.equal(isAccountExpired({ expiresAt: '2026-12-23', autoRenew: false }, nowMs), false)
  assert.equal(isAccountInExpiryProbeWindow({ expiresAt: '2026-12-23', autoRenew: false }, nowMs), true)
  assert.equal(isAccountExpired({ expiresAt: '2026-12-25', autoRenew: false }, nowMs), false)

  const makeAcc = (id, windows, extra = {}) => ({
    id,
    origin: 'orca',
    active: false,
    inSwitchPool: true,
    updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
    windows,
    ...extra
  })

  // Galaxy (autoRenew, resets 12-27) is NOT dropped and beats 12-28 accounts;
  // 5h-only account does not preempt weekly;
  // non-auto-renew 12-23 unverified inside 48h probe window is excluded;
  // non-auto-renew 12-22 past 48h is hard-expired.
  const ranked = selectBestSwitchCandidate(
    [
      makeAcc('five-hour-only', [
        { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 0, resetsAt: new Date(nowMs + 2 * 3600_000).toISOString() }
      ]),
      makeAcc(
        'galaxy',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: new Date(2026, 11, 27, 10, 53, 0).toISOString() }],
        { expiresAt: '2026-12-22', autoRenew: true }
      ),
      makeAcc(
        'futu-active',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 1, resetsAt: new Date(2026, 11, 29, 7, 25, 0).toISOString() }],
        { expiresAt: '2026-12-28', autoRenew: false }
      ),
      makeAcc(
        'probe-unverified',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: new Date(2026, 11, 26, 10, 0, 0).toISOString() }],
        {
          expiresAt: '2026-12-23',
          autoRenew: false,
          updatedAt: new Date(endOfDayMs(2026, 12, 23) - 3600_000).toISOString()
        }
      ),
      makeAcc(
        'expired-past-48h',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: new Date(2026, 11, 25, 13, 0, 0).toISOString() }],
        { expiresAt: '2026-12-22', autoRenew: false }
      )
    ],
    { nowMs }
  )
  assert.equal(ranked.candidate.id, 'galaxy')
  assert.equal(ranked.eligibleCount, 3)

  // Verified-alive account inside 48h probe window ranks ahead of non-expired accounts.
  const probeVerified = selectBestSwitchCandidate(
    [
      makeAcc(
        'galaxy',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: new Date(2026, 11, 27, 10, 53, 0).toISOString() }],
        { expiresAt: '2026-12-22', autoRenew: true }
      ),
      makeAcc(
        'probe-alive',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 5, resetsAt: new Date(2026, 11, 30, 10, 0, 0).toISOString() }],
        {
          expiresAt: '2026-12-23',
          autoRenew: false,
          updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
          expiryProbe: {
            probedAt: new Date(nowMs - 5 * 60_000).toISOString(),
            nominalEndMs: endOfDayMs(2026, 12, 23),
            status: 'alive',
            errorKind: null
          }
        }
      )
    ],
    { nowMs }
  )
  assert.equal(probeVerified.candidate.id, 'probe-alive')
  assert.equal(probeVerified.isExpiryDriven, true)
  assert.equal(probeVerified.inExpiryProbeWindow, true)

  // Non-auto-renew account expiring tomorrow end-of-day (12-26 23:59) beats a 12-27 reset because nominalEnd < 12-27.
  const expiryUrgent = selectBestSwitchCandidate(
    [
      makeAcc(
        'galaxy',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 0, resetsAt: new Date(2026, 11, 27, 10, 53, 0).toISOString() }],
        { expiresAt: '2026-12-22', autoRenew: true }
      ),
      makeAcc(
        'dying-soon',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: new Date(2026, 11, 30, 10, 0, 0).toISOString() }],
        { expiresAt: '2026-12-26', autoRenew: false }
      )
    ],
    { nowMs }
  )
  assert.equal(expiryUrgent.candidate.id, 'dying-soon')
  assert.equal(expiryUrgent.isExpiryDriven, true)

  // Stale (>6h) weekly reading whose reset just passed recently is treated as known (0%), not dropped.
  const justReset = selectBestSwitchCandidate(
    [
      makeAcc(
        'just-reset',
        [{ id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 80, resetsAt: new Date(nowMs - 30 * 60_000).toISOString() }],
        { updatedAt: new Date(nowMs - 10 * 3600_000).toISOString() }
      )
    ],
    { nowMs }
  )
  assert.equal(justReset.candidate?.id, 'just-reset')

  // Either strategy picks min(gemini.dueAtMs, opus.dueAtMs) regardless of which bucket has higher remainingPct.
  const eitherHeadroom = strategySwitchHeadroom(
    [
      { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: new Date(nowMs + 4 * 3600_000).toISOString() },
      { id: '3p-weekly', group: 'Claude/GPT', window: 'weekly', usedPct: 20, resetsAt: new Date(nowMs + 6 * 86_400_000).toISOString() }
    ],
    'either',
    nowMs,
    nowMs
  )
  assert.equal(eitherHeadroom.dueAtMs, nowMs + 4 * 3600_000)
})

test('proactive EDF switch fires on global reset, cycle rollover after manual lock, preserves autoRenew on meta edit, and falls back to healthy origin if target is exhausted', async () => {
  let currentNowMs = Date.parse('2026-12-25T03:00:00.000Z')
  let activeId = 'acc-wang'
  const switched = []
  const storage = new Map()
  const settings = { autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false }

  const w = (id, group, window, usedPct, resetsAt) => ({
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt
  })

  storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-wang': {
        id: 'acc-wang',
        label: 'wang@example.com',
        email: 'wang@example.com',
        updatedAt: '2026-12-25T02:55:00.000Z',
        windows: [w('gemini-weekly', 'Gemini', 'weekly', 5, '2026-12-25T06:50:00.000Z')]
      },
      'acc-bao': {
        id: 'acc-bao',
        label: 'bao@example.com',
        email: 'bao@example.com',
        updatedAt: '2026-12-25T02:55:00.000Z',
        windows: [w('gemini-weekly', 'Gemini', 'weekly', 0, '2026-12-25T11:00:00.000Z')]
      },
      'acc-leo': {
        id: 'acc-leo',
        label: 'leo@example.com',
        email: 'leo@example.com',
        updatedAt: '2026-12-25T02:55:00.000Z',
        windows: [w('gemini-weekly', 'Gemini', 'weekly', 0, '2026-12-31T07:00:00.000Z')]
      }
    }
  })

  let wangResetIso = '2026-12-25T06:50:00.000Z'
  let baoLiveUsedPct = 0
  let leoResetIso = '2026-12-31T07:00:00.000Z'

  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings }
        if (method === 'storage.get') return { value: storage.get(params.key) }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post() {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => currentNowMs,
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-wang', label: 'wang@example.com', email: 'wang@example.com', active: activeId === 'acc-wang', origin: 'orca' },
        { id: 'acc-bao', label: 'bao@example.com', email: 'bao@example.com', active: activeId === 'acc-bao', origin: 'orca' },
        { id: 'acc-leo', label: 'leo@example.com', email: 'leo@example.com', active: activeId === 'acc-leo', origin: 'orca' }
      ]
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-wang') return { windows: [w('gemini-weekly', 'Gemini', 'weekly', 5, wangResetIso)] }
      if (activeId === 'acc-bao') return { windows: [w('gemini-weekly', 'Gemini', 'weekly', baoLiveUsedPct, '2026-12-25T11:00:00.000Z')] }
      return { windows: [w('gemini-weekly', 'Gemini', 'weekly', 0, leoResetIso)] }
    },
    fetchGlobalResetFeed: async () =>
      `<rss><channel><item><guid>xmas-2026</guid><category>reset</category><title>Gemini quota reset (all plans)</title><pubDate>Fri, 25 Dec 2026 04:00:00 GMT</pubDate></item></channel></rss>`,
    loadSubscriptionLedger: () =>
      new Map([['leo@example.com', { plan: 'Ultra 20x', expiresAt: '2026-12-24', expiryNote: '自动续订', autoRenew: true }]]),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()

  // 1. Editing plan/expiry without passing autoRenew preserves autoRenew from CSV ledger!
  const afterMeta = await controller.setAccountMeta({ accountId: 'acc-leo', plan: 'Ultra 20x', expiresAt: '2026-12-24' })
  assert.equal(afterMeta.accounts.find((a) => a.id === 'acc-leo').autoRenew, true)

  // 2. Manual switch to acc-leo locks against proactive preemption while leo hasn't rolled over.
  await controller.selectAccount('acc-leo', { manual: true })
  assert.equal(activeId, 'acc-leo')
  switched.length = 0
  currentNowMs += 10 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, [], 'manual selection must hold while account has not rolled over')

  // 3. Global reset clears manual lock and proactively switches to soonest-resetting account (acc-wang, 06:50).
  currentNowMs = Date.parse('2026-12-25T04:05:00.000Z')
  await controller.checkGlobalReset({ force: true })
  assert.deepEqual(switched, ['acc-wang'])
  assert.equal(activeId, 'acc-wang')

  // 4. Manual switch to acc-wang, then acc-wang crosses its 06:50 reset and jumps to +7d (01-01):
  //    manual lock auto-releases and proactively rotates to acc-bao (11:00)!
  await controller.selectAccount('acc-wang', { manual: true })
  switched.length = 0
  currentNowMs = Date.parse('2026-12-25T07:00:00.000Z')
  wangResetIso = '2027-01-01T06:50:00.000Z'
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-bao'])
  assert.equal(activeId, 'acc-bao')

  // 5. Fallback safety: if proactive switch picks a cached account (acc-bao) that turns out 99% exhausted live,
  //    the healthy origin (acc-wang) was NOT blacklisted, so advancePastUnusableAccount seamlessly falls back!
  activeId = 'acc-wang'
  wangResetIso = '2026-12-28T06:50:00.000Z'
  leoResetIso = '2026-12-31T07:00:00.000Z'
  baoLiveUsedPct = 99
  storage.get(STORAGE_CACHE_KEY).accounts['acc-bao'].windows = [w('gemini-weekly', 'Gemini', 'weekly', 0, '2026-12-25T11:00:00.000Z')]
  storage.get(STORAGE_CACHE_KEY).accounts['acc-bao'].updatedAt = new Date(currentNowMs).toISOString()
  switched.length = 0
  currentNowMs += 10 * 60_000
  const fallbackState = await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, ['acc-bao', 'acc-wang'])
  assert.equal(fallbackState.accounts.find((a) => a.active).id, 'acc-wang')

  controller.dispose()
})

test('keychain lock guard: sandbox verifies native signed_out and circuit breaker halts/rolls back consecutive generic signed_out while still skipping real invalid_grant revocations', async () => {
  const nowMs = Date.parse('2026-12-25T03:32:00.000Z')
  const w = (id, usedPct, resetsAt) => ({
    id,
    group: 'Gemini',
    groupShort: 'Gm',
    window: 'weekly',
    windowLabel: '每周',
    summary: false,
    label: 'Gemini 每周',
    usedPct,
    resetsAt
  })

  // Case 1: Layer 1 — native agy throws generic signed_out, but saved sandbox credential succeeds -> no false signed_out, no switch.
  {
    const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false })
    const credA = makeCredJson({ email: 'a@example.com', subject: 'sub-a', accessToken: 'tok-a' })
    orca.secrets.set(secretKeyForAccount('acc-a'), credA)
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      credentialAccountIds: ['acc-a'],
      accounts: {
        'acc-a': {
          id: 'acc-a',
          label: 'a@example.com',
          email: 'a@example.com',
          subject: 'sub-a',
          updatedAt: '2026-12-25T03:00:00.000Z',
          windows: [w('gemini-weekly', 2, '2026-12-25T06:50:00.000Z')]
        },
        'acc-b': {
          id: 'acc-b',
          label: 'b@example.com',
          email: 'b@example.com',
          subject: 'sub-b',
          updatedAt: '2026-12-25T03:00:00.000Z',
          windows: [w('gemini-weekly', 0, '2026-12-25T11:00:00.000Z')]
        }
      }
    })
    const switched = []
    let sandboxCalls = 0
    const controller = createAgyQuotaController(orca, {
      now: () => nowMs,
      fetchRoster: async () => ({
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        accounts: [
          { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', subject: 'sub-a', active: true, origin: 'orca' },
          { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', subject: 'sub-b', active: false, origin: 'orca' }
        ]
      }),
      fetchQuota: async () => {
        const err = new Error('agy is not signed in. Run agy in a terminal and sign in.')
        err.kind = 'signed_out'
        throw err
      },
      fetchQuotaWithCredential: async () => {
        sandboxCalls += 1
        return { windows: [w('gemini-weekly', 4, '2026-12-25T06:50:00.000Z')] }
      },
      selectOrcaAccount: async (id) => {
        switched.push(id)
      },
      setInterval: () => 1,
      clearInterval: () => {}
    })
    await controller.hydrateFromCache()
    const stateAfter = await controller.refresh({ reason: 'poll' })
    assert.equal(sandboxCalls, 1)
    assert.deepEqual(switched, [])
    assert.equal(stateAfter.status, 'ok')
    assert.equal(stateAfter.accounts.find((a) => a.id === 'acc-a').lastError, null)
    assert.equal(stateAfter.accounts.find((a) => a.id === 'acc-a').windows[0].usedPct, 4)
    controller.dispose()
  }

  // Case 2: Layer 2 — no sandbox credentials, macOS lock screen makes every account report generic "agy is not signed in":
  // circuit breaker trips after 2nd account, halts before touching acc-c/acc-d, clears false signed_out, and restores acc-a.
  {
    const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false })
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      credentialAccountIds: [],
      accounts: {
        'acc-a': { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 2, '2026-12-25T06:50:00.000Z')] },
        'acc-b': { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 0, '2026-12-25T11:00:00.000Z')] },
        'acc-c': { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 0, '2026-12-27T02:00:00.000Z')] },
        'acc-d': { id: 'acc-d', label: 'd@example.com', email: 'd@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 0, '2026-12-28T02:00:00.000Z')] }
      }
    })
    let activeId = 'acc-a'
    const switched = []
    const controller = createAgyQuotaController(orca, {
      now: () => nowMs,
      fetchRoster: async () => ({
        activeAccountId: activeId,
        selectedAccountId: activeId,
        accounts: ['acc-a', 'acc-b', 'acc-c', 'acc-d'].map((id) => ({
          id,
          label: `${id}@example.com`,
          email: `${id}@example.com`,
          active: activeId === id,
          origin: 'orca'
        }))
      }),
      fetchQuota: async () => {
        const err = new Error('agy is not signed in. Run agy in a terminal and sign in.')
        err.kind = 'signed_out'
        throw err
      },
      selectOrcaAccount: async (id) => {
        switched.push(id)
        activeId = id
      },
      setInterval: () => 1,
      clearInterval: () => {}
    })
    await controller.hydrateFromCache()
    const after = await controller.refresh({ reason: 'poll' })
    // Tried acc-b, tripped on 2nd consecutive generic signed_out, restored acc-a, never touched acc-c or acc-d!
    assert.deepEqual(switched, ['acc-b', 'acc-a'])
    assert.equal(activeId, 'acc-a')
    assert.equal(after.lastError?.kind, 'keychain_locked')
    assert.equal(after.accounts.find((a) => a.id === 'acc-a').lastError?.kind, 'keychain_locked')
    for (const id of ['acc-b', 'acc-c', 'acc-d']) {
      assert.equal(after.accounts.find((a) => a.id === id).lastError, null, `${id} must not be poisoned with signed_out`)
    }
    const persisted = orca.storage.get(STORAGE_CACHE_KEY)
    for (const id of ['acc-a', 'acc-b', 'acc-c', 'acc-d']) {
      assert.equal(persisted.accounts[id].lastError, null, `${id} persisted cache must not store signed_out`)
    }
    assert.ok(orca.notifications.some((n) => n.title.includes('钥匙串')))
    controller.dispose()
  }

  // Case 3: Real OAuth revocations (invalid_grant) on two accounts still mark both signed_out and land on healthy acc-c.
  {
    const orca = createFakeOrca({ autoSwitchEnabled: true, autoSwitchThresholdPercent: 98, globalResetFeedEnabled: false })
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      credentialAccountIds: [],
      accounts: {
        'acc-a': { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 2, '2026-12-25T06:50:00.000Z')] },
        'acc-b': { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 0, '2026-12-25T11:00:00.000Z')] },
        'acc-c': { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', updatedAt: '2026-12-25T03:00:00.000Z', windows: [w('gemini-weekly', 0, '2026-12-27T02:00:00.000Z')] }
      }
    })
    let activeId = 'acc-a'
    const switched = []
    const controller = createAgyQuotaController(orca, {
      now: () => nowMs,
      fetchRoster: async () => ({
        activeAccountId: activeId,
        selectedAccountId: activeId,
        accounts: ['acc-a', 'acc-b', 'acc-c'].map((id) => ({
          id,
          label: `${id}@example.com`,
          email: `${id}@example.com`,
          active: activeId === id,
          origin: 'orca'
        }))
      }),
      fetchQuota: async () => {
        if (activeId === 'acc-a' || activeId === 'acc-b') {
          const err = new Error('token refresh failed: oauth2: "invalid_grant"')
          err.kind = 'signed_out'
          throw err
        }
        return { windows: [w('gemini-weekly', 0, '2026-12-27T02:00:00.000Z')] }
      },
      selectOrcaAccount: async (id) => {
        switched.push(id)
        activeId = id
      },
      setInterval: () => 1,
      clearInterval: () => {}
    })
    await controller.hydrateFromCache()
    const after = await controller.refresh({ reason: 'poll' })
    assert.deepEqual(switched, ['acc-b', 'acc-c'])
    assert.equal(activeId, 'acc-c')
    assert.equal(after.status, 'ok')
    assert.equal(after.accounts.find((a) => a.id === 'acc-a').lastError?.kind, 'signed_out')
    assert.equal(after.accounts.find((a) => a.id === 'acc-b').lastError?.kind, 'signed_out')
    assert.equal(after.accounts.find((a) => a.id === 'acc-c').lastError, null)
    controller.dispose()
  }
})

test('timed manual switch hold: pauses proactive EDF for configured duration, supports live adjust/cancel, and exposes next auto-switch plan to panel', async () => {
  const vm = await import('node:vm')
  let currentNowMs = Date.parse('2026-12-25T04:00:00.000Z')
  let activeId = 'acc-wang'
  const switched = []
  const storage = new Map()
  const settings = {
    autoSwitchEnabled: true,
    autoSwitchThresholdPercent: 98,
    autoSwitchManualHoldMinutes: 120,
    globalResetFeedEnabled: false
  }
  const w = (id, usedPct, resetsAt) => ({
    id,
    group: 'Gemini',
    groupShort: 'Gm',
    window: 'weekly',
    windowLabel: '每周',
    summary: false,
    label: 'Gemini 每周',
    usedPct,
    resetsAt
  })
  storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-wang': {
        id: 'acc-wang',
        label: 'wang@example.com',
        email: 'wang@example.com',
        updatedAt: '2026-12-25T03:55:00.000Z',
        windows: [w('gemini-weekly', 2, '2026-12-25T06:50:00.000Z')]
      },
      'acc-bao': {
        id: 'acc-bao',
        label: 'bao@example.com',
        email: 'bao@example.com',
        updatedAt: '2026-12-25T03:55:00.000Z',
        windows: [w('gemini-weekly', 0, '2026-12-25T11:00:00.000Z')]
      },
      'acc-leo': {
        id: 'acc-leo',
        label: 'leo@example.com',
        email: 'leo@example.com',
        updatedAt: '2026-12-25T03:55:00.000Z',
        windows: [w('gemini-weekly', 0, '2026-12-31T07:00:00.000Z')]
      }
    }
  })

  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') return { settings }
        if (method === 'storage.get') return { value: storage.get(params.key) }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post() {} }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => currentNowMs,
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: ['acc-wang', 'acc-bao', 'acc-leo'].map((id) => ({
        id,
        label: `${id.replace('acc-', '')}@example.com`,
        email: `${id.replace('acc-', '')}@example.com`,
        active: activeId === id,
        origin: 'orca'
      }))
    }),
    selectOrcaAccount: async (id) => {
      switched.push(id)
      activeId = id
    },
    fetchQuota: async () => {
      if (activeId === 'acc-wang') return { windows: [w('gemini-weekly', 2, '2026-12-25T06:50:00.000Z')] }
      if (activeId === 'acc-bao') return { windows: [w('gemini-weekly', 0, '2026-12-25T11:00:00.000Z')] }
      return { windows: [w('gemini-weekly', 0, '2026-12-31T07:00:00.000Z')] }
    },
    loadSubscriptionLedger: () => new Map(),
    setInterval: () => 1,
    clearInterval: () => {}
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()

  // 1. On acc-wang (earliest reset 06:50), plan predicts switching to acc-bao at 06:50 when acc-wang resets.
  const initial = await controller.refresh({ reason: 'poll' })
  assert.equal(initial.manualHold.active, false)
  assert.equal(initial.autoSwitchPlan.nextAccountId, 'acc-bao')
  assert.equal(initial.autoSwitchPlan.whenKind, 'after_active_reset')
  assert.equal(initial.autoSwitchPlan.plannedSwitchAt, '2026-12-25T06:50:00.000Z')

  // 2. Manual switch to acc-leo activates a 2h hold; plan predicts switching to acc-wang when hold ends (06:00).
  await controller.selectAccount('acc-leo', { manual: true })
  switched.length = 0
  const heldState = controller.getPublicState()
  assert.equal(heldState.manualHold.active, true)
  assert.equal(heldState.manualHold.untilAt, '2026-12-25T06:00:00.000Z')
  assert.equal(heldState.autoSwitchPlan.nextAccountId, 'acc-wang')
  assert.equal(heldState.autoSwitchPlan.whenKind, 'after_manual_hold')
  assert.equal(heldState.autoSwitchPlan.plannedSwitchAt, '2026-12-25T06:00:00.000Z')

  // 3. During the 2h window (after 60m), poll does NOT preempt acc-leo.
  currentNowMs += 60 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(switched, [])

  // 4. Lowering hold duration to 30m immediately expires the 60m-old hold and switches to acc-wang!
  await controller.setAutoSwitchManualHold({ minutes: 30 })
  assert.deepEqual(switched, ['acc-wang'])
  assert.equal(activeId, 'acc-wang')

  // 5. Manual switch to acc-leo again (with 60m hold), then click "Cancel hold" -> switches immediately to acc-wang!
  await controller.setAutoSwitchManualHold({ minutes: 60 })
  await controller.selectAccount('acc-leo', { manual: true })
  switched.length = 0
  assert.equal(controller.getPublicState().manualHold.active, true)
  await controller.clearManualSwitchHold()
  assert.deepEqual(switched, ['acc-wang'])
  assert.equal(controller.getPublicState().manualHold.active, false)

  // 6. Panel inline script renders both the manual hold countdown/cancel button and next-switch preview cleanly.
  const html = readFileSync(join(PLUGIN_DIR, 'panel/index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  const elements = new Map()
  function makeEl(id = '') {
    return {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      className: '',
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      options: [],
      children: [],
      attributes: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(name, val) {
        this.attributes[name] = String(val)
      },
      addEventListener() {},
      append(...nodes) {
        this.children.push(...nodes)
        if (this.id === 'manual-hold-select') this.options = this.children
      },
      replaceChildren(...nodes) {
        this.children = [...nodes]
      },
      querySelectorAll() {
        return []
      },
      querySelector() {
        return null
      }
    }
  }
  for (const idMatch of html.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(idMatch[1], makeEl(idMatch[1]))
  }
  elements.get('strategy-select').options = [
    { value: 'gemini', textContent: '' },
    { value: 'opus', textContent: '' },
    { value: 'either', textContent: '' }
  ]
  elements.get('wakeup-scope-select').options = [
    { value: 'gemini', textContent: '' },
    { value: 'both', textContent: '' }
  ]
  const panelNowMs = Date.parse('2026-12-25T04:15:00.000Z')
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length === 0 ? [panelNowMs] : args))
    }
    static now() {
      return panelNowMs
    }
  }
  const panelSample = {
    status: 'ok',
    uiLanguage: 'zh-CN',
    updatedAt: '2026-12-25T04:10:00.000Z',
    autoSwitchEnabled: true,
    autoSwitchStrategy: 'gemini',
    autoSwitchThresholdPercent: 98,
    autoSwitchManualHoldMinutes: 120,
    manualHold: {
      active: true,
      accountId: 'acc-leo',
      accountLabel: 'leo@example.com',
      startedAt: '2026-12-25T04:00:00.000Z',
      untilAt: '2026-12-25T06:00:00.000Z',
      remainingMs: 105 * 60_000,
      holdMinutes: 120
    },
    autoSwitchPlan: {
      strategy: 'gemini',
      hasCandidate: true,
      proactiveReady: true,
      nextAccountId: 'acc-wang',
      nextAccountLabel: 'wang@example.com',
      nextDueAt: '2026-12-25T06:50:00.000Z',
      leadHours: 144,
      whenKind: 'after_manual_hold',
      plannedSwitchAt: '2026-12-25T06:00:00.000Z'
    },
    accounts: [
      {
        id: 'acc-leo',
        label: 'leo@example.com',
        active: true,
        status: 'ok',
        hasCredential: true,
        inSwitchPool: true,
        windows: [w('gemini-weekly', 0, '2026-12-31T07:00:00.000Z')]
      }
    ],
    omp: { status: 'no_binary', accounts: [] }
  }
  const sandbox = {
    console,
    Date: FixedDate,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    RegExp,
    JSON,
    Promise,
    Error,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    document: {
      documentElement: makeEl('html'),
      hidden: false,
      addEventListener() {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, makeEl(id))
        return elements.get(id)
      },
      createElement(tag) {
        return makeEl(tag)
      },
      createTextNode(text) {
        return { textContent: String(text) }
      }
    },
    navigator: { language: 'zh-CN' },
    window: {
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {},
      orca: {
        locale: 'zh-CN',
        plugin: {
          request: async () => panelSample,
          on() {}
        }
      }
    }
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(match[1], sandbox, { filename: 'panel/index.html' })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(elements.get('manual-hold-row').hidden, false)
  assert.equal(elements.get('manual-hold-status-row').hidden, false)
  assert.equal(elements.get('manual-hold-banner').hidden, false)
  assert.match(elements.get('manual-hold-status-text').textContent, /由于手动切号.*不会主动换号/)
  assert.match(elements.get('next-switch-plan-text').textContent, /wang@example\.com/)
  assert.match(elements.get('next-switch-plan-text').textContent, /保护结束时/)
  assert.equal(elements.get('btn-clear-manual-hold').textContent, '取消限制')
  controller.dispose()
})

test('sortAccountsForDisplay puts active first, follows exact EDF auto-switch order, and pushes unusable accounts last', async () => {
  const { selectBestSwitchCandidate, sortAccountsForDisplay } = await import('./global-reset.mjs')
  const nowIso = '2026-12-25T04:00:00.000Z'
  const nowMs = Date.parse(nowIso)
  const makeWin = (weeklyUsed, weeklyReset, fiveHourUsed = 10, fiveHourReset = '2026-12-25T08:00:00.000Z', prefix = 'gemini') => [
    { id: `${prefix}-weekly`, group: prefix === '3p' ? 'Claude/GPT' : 'Gemini', window: 'weekly', usedPct: weeklyUsed, resetsAt: weeklyReset },
    { id: `${prefix}-5h`, group: prefix === '3p' ? 'Claude/GPT' : 'Gemini', window: '5h', usedPct: fiveHourUsed, resetsAt: fiveHourReset }
  ]

  const accounts = [
    // Blocked / unavailable
    { id: 'blocked-tos', label: 'tos@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(0, '2026-12-26T00:00:00.000Z'), lastError: { kind: 'tos_disabled', message: 'disabled' } },
    { id: 'blocked-signed-out', label: 'dead@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(5, '2026-12-26T00:00:00.000Z'), lastError: { kind: 'signed_out', message: 'signed out' } },
    { id: 'expired', label: 'expired@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, expiresAt: '2026-12-20', autoRenew: false, windows: makeWin(0, '2026-12-26T00:00:00.000Z') },
    // Out of switch pool
    { id: 'local-only', label: 'local@example.com', origin: 'local', active: false, inSwitchPool: false, hasCredential: true, updatedAt: nowIso, windows: makeWin(10, '2026-12-26T00:00:00.000Z') },
    { id: 'paused', label: 'paused@example.com', active: false, paused: true, inSwitchPool: false, hasCredential: true, updatedAt: nowIso, windows: makeWin(10, '2026-12-26T00:00:00.000Z') },
    { id: 'excluded', label: 'excluded@example.com', active: false, inSwitchPool: false, hasCredential: true, updatedAt: nowIso, windows: makeWin(10, '2026-12-26T00:00:00.000Z') },
    // Exhausted in pool
    { id: 'exhausted-late', label: 'ex-late@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(99, '2026-12-30T00:00:00.000Z') },
    { id: 'exhausted-soon', label: 'ex-soon@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(100, '2026-12-26T12:00:00.000Z') },
    // Unknown (undated weekly 0%) & unread, plus idle stale-0% that stays in Tier 0 EDF
    { id: 'stale-unknown', label: 'stale@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: null, windows: makeWin(0, '2026-12-30T00:00:00.000Z') },
    { id: 'tier0-idle-zero', label: 'idle0@example.com', active: false, inSwitchPool: true, hasCredential: false, updatedAt: '2026-12-22T02:00:00.000Z', windows: makeWin(0, '2026-12-29T00:00:00.000Z', 0, '2026-12-22T07:00:00.000Z') },
    { id: 'unread', label: 'unread@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: null, windows: null },
    // Tier 1 (5h >= 90%)
    { id: 'tier1-low', label: 't1-low@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(40, '2026-12-26T00:00:00.000Z', 95) },
    { id: 'tier1-high', label: 't1-high@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(20, '2026-12-28T00:00:00.000Z', 91) },
    // Tier 0 (5h < 90%, EDF order)
    { id: 'tier0-latest', label: 't0-latest@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, autoRenew: true, expiresAt: '2026-12-25', windows: makeWin(5, '2026-12-31T00:00:00.000Z') },
    { id: 'tier0-expiry', label: 't0-expiry@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, autoRenew: false, expiresAt: '2026-12-26', windows: makeWin(20, '2026-12-31T00:00:00.000Z') },
    { id: 'tier0-soon-reset', label: 't0-reset@example.com', active: false, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(50, '2026-12-28T00:00:00.000Z') },
    // Active account (even if exhausted or blocked, stays first)
    { id: 'active-now', label: 'active@example.com', active: true, inSwitchPool: true, hasCredential: true, updatedAt: nowIso, windows: makeWin(99, '2026-12-31T00:00:00.000Z'), lastError: { kind: 'tos_disabled', message: 'disabled' } }
  ]

  const sorted = sortAccountsForDisplay(accounts, { nowMs, strategy: 'gemini', maxUsedPct: 98 })
  assert.deepEqual(
    sorted.map((a) => a.id),
    [
      'active-now',
      'tier0-expiry', // hardDeath = 2026-12-26T23:59:59 local (earliest deadline)
      'tier0-soon-reset', // weekly reset 2026-12-28T00:00Z
      'tier0-idle-zero', // 3d-old cached 0% still ranks by EDF (2026-12-29T00:00Z < 2026-12-31)
      'tier0-latest', // autoRenew ignores ledger expiry 2026-12-25, uses weekly reset 2026-12-31
      'tier1-high', // 5h 91% (remaining 9%)
      'tier1-low', // 5h 95% (remaining 5%)
      'unread',
      'stale-unknown',
      'exhausted-soon',
      'exhausted-late',
      'excluded',
      'paused',
      'local-only',
      'expired',
      'blocked-tos',
      'blocked-signed-out'
    ]
  )

  const bestStrict = selectBestSwitchCandidate(accounts, { nowMs, strategy: 'gemini', maxUsedPct: 98, allowUnread: false })
  const bestAllowUnread = selectBestSwitchCandidate(accounts, { nowMs, strategy: 'gemini', maxUsedPct: 98, allowUnread: true })
  assert.equal(sorted[1].id, bestStrict.candidate.id)
  assert.equal(sorted[1].id, bestAllowUnread.candidate.id)

  // Verify strategy switch re-orders accounts using the exact same comparator as selectBestSwitchCandidate.
  const strategyAccounts = [
    { id: 'active', active: true, inSwitchPool: true, updatedAt: nowIso, windows: [...makeWin(10, '2026-12-30T00:00:00.000Z', 10), ...makeWin(10, '2026-12-30T00:00:00.000Z', 10, '2026-12-25T08:00:00.000Z', '3p')] },
    { id: 'gem-first', active: false, inSwitchPool: true, updatedAt: nowIso, windows: [...makeWin(10, '2026-12-26T00:00:00.000Z', 10), ...makeWin(10, '2026-12-31T00:00:00.000Z', 10, '2026-12-25T08:00:00.000Z', '3p')] },
    { id: 'opus-first', active: false, inSwitchPool: true, updatedAt: nowIso, windows: [...makeWin(10, '2026-12-31T00:00:00.000Z', 10), ...makeWin(10, '2026-12-26T00:00:00.000Z', 10, '2026-12-25T08:00:00.000Z', '3p')] }
  ]
  for (const strategy of ['gemini', 'opus', 'either']) {
    const ordered = sortAccountsForDisplay(strategyAccounts, { nowMs, strategy, maxUsedPct: 98 })
    const pick = selectBestSwitchCandidate(strategyAccounts, { nowMs, strategy, maxUsedPct: 98, allowUnread: false })
    assert.equal(ordered[0].id, 'active')
    assert.equal(ordered[1].id, pick.candidate.id)
  }
  assert.equal(sortAccountsForDisplay(strategyAccounts, { nowMs, strategy: 'gemini', maxUsedPct: 98 })[1].id, 'gem-first')
  assert.equal(sortAccountsForDisplay(strategyAccounts, { nowMs, strategy: 'opus', maxUsedPct: 98 })[1].id, 'opus-first')
})

test('burst mode helpers enforce dual 5h>=90% / weekly>=95% thresholds and filter candidates consistently', async () => {
  const {
    evaluateWindowThresholds,
    normalizeAutoSwitchMode,
    selectBestSwitchCandidate,
    sortAccountsForDisplay
  } = await import('./global-reset.mjs')
  const nowIso = '2026-12-25T05:00:00.000Z'
  const nowMs = Date.parse(nowIso)
  const makeWin = (weeklyUsed, weeklyReset, fiveHourUsed = 10, prefix = 'gemini') => [
    { id: `${prefix}-weekly`, group: prefix === '3p' ? 'Claude/GPT' : 'Gemini', window: 'weekly', usedPct: weeklyUsed, resetsAt: weeklyReset },
    { id: `${prefix}-5h`, group: prefix === '3p' ? 'Claude/GPT' : 'Gemini', window: '5h', usedPct: fiveHourUsed, resetsAt: '2026-12-25T09:00:00.000Z' }
  ]

  assert.equal(normalizeAutoSwitchMode('burst'), 'burst')
  assert.equal(normalizeAutoSwitchMode('concurrent'), 'burst')
  assert.equal(normalizeAutoSwitchMode('concurrency'), 'burst')
  assert.equal(normalizeAutoSwitchMode('full_burst'), 'burst')
  assert.equal(normalizeAutoSwitchMode('normal'), 'normal')
  assert.equal(normalizeAutoSwitchMode(''), 'normal')

  // 5h at 90% triggers in burst mode, weekly at 95% triggers in burst mode, 5h=89% + weekly=94% stays healthy.
  const hit5h = evaluateWindowThresholds(makeWin(30, '2026-12-30T00:00:00.000Z', 90), 'gemini', {
    fiveHourThresholdPct: 90,
    weeklyThresholdPct: 95,
    nowMs
  })
  assert.equal(hit5h.triggered, true)
  assert.equal(hit5h.triggerWindow, '5h')
  assert.equal(hit5h.triggerUsedPct, 90)
  assert.equal(hit5h.triggerThresholdPct, 90)

  const hitWeekly = evaluateWindowThresholds(makeWin(95, '2026-12-30T00:00:00.000Z', 20), 'gemini', {
    fiveHourThresholdPct: 90,
    weeklyThresholdPct: 95,
    nowMs
  })
  assert.equal(hitWeekly.triggered, true)
  assert.equal(hitWeekly.triggerWindow, 'weekly')
  assert.equal(hitWeekly.triggerUsedPct, 95)
  assert.equal(hitWeekly.triggerThresholdPct, 95)

  const healthy = evaluateWindowThresholds(makeWin(94, '2026-12-30T00:00:00.000Z', 89), 'gemini', {
    fiveHourThresholdPct: 90,
    weeklyThresholdPct: 95,
    nowMs
  })
  assert.equal(healthy.triggered, false)

  // Candidate selector & display sort skip 5h>=90% and weekly>=95% while keeping weekly=92% + 5h=10% eligible.
  const accounts = [
    { id: 'active', active: true, inSwitchPool: true, updatedAt: nowIso, windows: makeWin(20, '2026-12-30T00:00:00.000Z', 90) },
    { id: 'bad-5h', active: false, inSwitchPool: true, updatedAt: nowIso, windows: makeWin(10, '2026-12-26T00:00:00.000Z', 91) },
    { id: 'bad-weekly', active: false, inSwitchPool: true, updatedAt: nowIso, windows: makeWin(95, '2026-12-26T00:00:00.000Z', 5) },
    { id: 'ok-weekly-92', active: false, inSwitchPool: true, updatedAt: nowIso, windows: makeWin(92, '2026-12-27T00:00:00.000Z', 10) },
    { id: 'ok-fresh', active: false, inSwitchPool: true, updatedAt: nowIso, windows: makeWin(5, '2026-12-31T00:00:00.000Z', 5) }
  ]
  const pick = selectBestSwitchCandidate(accounts, {
    nowMs,
    strategy: 'gemini',
    maxUsedPct: 95,
    fiveHourMaxUsedPct: 90,
    weeklyMaxUsedPct: 95
  })
  assert.equal(pick.candidate?.id, 'ok-weekly-92')
  const sorted = sortAccountsForDisplay(accounts, {
    nowMs,
    strategy: 'gemini',
    maxUsedPct: 95,
    fiveHourMaxUsedPct: 90,
    weeklyMaxUsedPct: 95
  })
  assert.deepEqual(
    sorted.map((a) => a.id),
    ['active', 'ok-weekly-92', 'ok-fresh', 'bad-5h', 'bad-weekly']
  )
})

test('burst mode switches active poll interval to 2m, hot-switches at 5h>=90% or weekly>=95% ignoring manual hold, and restores normal state', async () => {
  const storage = new Map()
  const notifications = []
  const intervals = []
  let activeId = 'acc-a'
  let nowMs = Date.parse('2026-12-25T05:00:00.000Z')
  const makeWin = (weeklyUsed, fiveHourUsed, weeklyReset = '2026-12-30T00:00:00.000Z') => [
    { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: weeklyUsed, resetsAt: weeklyReset },
    { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', windowLabel: '5 小时', summary: true, label: 'Gemini 5 小时', usedPct: fiveHourUsed, resetsAt: '2026-12-25T09:00:00.000Z' }
  ]
  const quotas = {
    'acc-a': makeWin(30, 90), // hits burst 5h>=90% immediately
    'acc-b': makeWin(10, 91), // also >=90% 5h, must be skipped
    'acc-c': makeWin(20, 15)  // healthy candidate
  }
  const selectCalls = []
  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') {
          return {
            settings: {
              pollIntervalMinutes: 15,
              autoSwitchEnabled: false,
              autoSwitchMode: 'normal',
              burstPollIntervalMinutes: 2,
              burstFiveHourThresholdPercent: 90,
              burstWeeklyThresholdPercent: 95,
              autoSwitchThresholdPercent: 98,
              autoSwitchManualHoldMinutes: 120
            }
          }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') {
          notifications.push(params)
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: { post() {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: (fn, ms) => {
      const handle = { fn, ms, cleared: false }
      intervals.push(handle)
      return handle
    },
    clearInterval: (h) => {
      if (h) h.cleared = true
    },
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: activeId === 'acc-a' },
        { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', active: activeId === 'acc-b' },
        { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', active: activeId === 'acc-c' }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: quotas[activeId] }),
    selectOrcaAccount: async (id) => {
      selectCalls.push(id)
      activeId = id
    },
    loadLedger: () => new Map(),
    fetchGlobalResetFeed: async () => ''
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  controller.startPolling()
  const initialPoll = intervals.find((i) => !i.cleared && i.ms === 15 * 60_000)
  assert.ok(initialPoll, 'normal mode should poll every 15 minutes')

  // Seed cache and place a manual hold on acc-a; burst threshold breach must bypass the hold.
  await controller.refresh({ reason: 'startup' })
  assert.equal(activeId, 'acc-a')
  const storedBefore = storage.get(STORAGE_CACHE_KEY)
  storedBefore.accounts['acc-b'] = { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', windows: quotas['acc-b'], updatedAt: new Date(nowMs).toISOString(), lastError: null }
  storedBefore.accounts['acc-c'] = { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', windows: quotas['acc-c'], updatedAt: new Date(nowMs).toISOString(), lastError: null }
  storedBefore.manualSelectedAccountId = 'acc-a'
  storedBefore.manualSelectedAt = new Date(nowMs).toISOString()
  storage.set(STORAGE_CACHE_KEY, storedBefore)
  await controller.hydrateFromCache()

  const burstState = await controller.setAutoSwitchMode({ mode: 'burst' })
  assert.equal(burstState.autoSwitchMode, 'burst')
  assert.equal(burstState.autoSwitchEnabled, true)
  assert.equal(burstState.effectivePollIntervalMinutes, 2)
  assert.deepEqual(burstState.effectiveThresholds, { fiveHourPct: 90, weeklyPct: 95, maxUsedPct: 95 })
  assert.ok(intervals.some((i) => !i.cleared && i.ms === 2 * 60_000), 'burst mode must shorten active poll to 2 minutes')
  assert.equal(initialPoll.cleared, true, 'old 15m poll timer must be replaced')
  assert.deepEqual(selectCalls, ['acc-c'], 'must skip acc-b (5h=91%) and hot-switch directly to acc-c')
  assert.equal(activeId, 'acc-c')
  assert.ok(notifications.some((n) => /5 小时已用 90%/.test(n.body) && /并发阈值 90%/.test(n.body)))

  // Return to normal: poll interval restores to 15m and auto-switch restores to prior false.
  const normalState = await controller.setAutoSwitchMode({ mode: 'normal' })
  assert.equal(normalState.autoSwitchMode, 'normal')
  assert.equal(normalState.autoSwitchEnabled, false)
  assert.equal(normalState.effectivePollIntervalMinutes, 15)
  assert.ok(intervals.some((i) => !i.cleared && i.ms === 15 * 60_000), 'normal mode must restore 15m poll timer')
  controller.dispose()
})

test('cli.mjs mode command toggles burst/normal, persists overrides, and enforces dual thresholds on status', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtemp, writeFile, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(join(tmpdir(), 'agy-mode-cli-'))
  const nowMs = Date.parse('2026-12-25T05:00:00.000Z')
  const nowIso = new Date(nowMs).toISOString()
  await writeFile(join(dir, 'settings.json'), JSON.stringify({ pollIntervalMinutes: 15, autoSwitchEnabled: false, autoSwitchThresholdPercent: 98 }))
  await writeFile(
    join(dir, 'storage.json'),
    JSON.stringify({
      [STORAGE_CACHE_KEY]: {
        version: 1,
        accounts: {
          'a1': {
            id: 'a1',
            label: 'a1@example.com',
            email: 'a1@example.com',
            updatedAt: nowIso,
            windows: [
              { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 95, resetsAt: '2026-12-30T00:00:00.000Z' },
              { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 20, resetsAt: '2026-12-25T09:00:00.000Z' }
            ]
          },
          'a2': {
            id: 'a2',
            label: 'a2@example.com',
            email: 'a2@example.com',
            updatedAt: nowIso,
            windows: [
              { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 10, resetsAt: '2026-12-30T00:00:00.000Z' },
              { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 92, resetsAt: '2026-12-25T09:00:00.000Z' }
            ]
          },
          'a3': {
            id: 'a3',
            label: 'a3@example.com',
            email: 'a3@example.com',
            updatedAt: nowIso,
            windows: [
              { id: 'gemini-weekly', group: 'Gemini', window: 'weekly', usedPct: 15, resetsAt: '2026-12-30T00:00:00.000Z' },
              { id: 'gemini-5h', group: 'Gemini', window: '5h', usedPct: 10, resetsAt: '2026-12-25T09:00:00.000Z' }
            ]
          }
        },
        extraAccounts: [],
        credentialAccountIds: ['a1', 'a2', 'a3'],
        accountMeta: {},
        switchPoolDisabledIds: []
      }
    })
  )
  let restarts = 0
  const deps = {
    dataDir: dir,
    now: () => nowMs,
    fetchPausedAccountIds: async () => [],
    restartPlugin: async () => {
      restarts += 1
      return true
    },
    listRoster: async () => ({
      activeAccountId: 'a1',
      selectedAccountId: 'a1',
      accounts: [
        { id: 'a1', label: 'a1@example.com', email: 'a1@example.com', active: true },
        { id: 'a2', label: 'a2@example.com', email: 'a2@example.com', active: false },
        { id: 'a3', label: 'a3@example.com', email: 'a3@example.com', active: false }
      ]
    })
  }

  const initial = await runAgyQuotaCli(['mode', 'status', '--json'], deps)
  assert.equal(initial.exitCode, 0)
  assert.equal(initial.payload.mode, 'normal')
  assert.equal(initial.payload.pollIntervalMinutes, 15)
  assert.equal(initial.payload.autoSwitchEnabled, false)

  const invalid = await runAgyQuotaCli(['mode', 'set', 'bogus', '--json'], deps)
  assert.equal(invalid.exitCode, 1)
  assert.equal(invalid.payload.error, 'invalid_mode')

  const setBurst = await runAgyQuotaCli(['mode', 'set', 'burst', '--json'], deps)
  assert.equal(setBurst.exitCode, 0)
  assert.equal(setBurst.payload.mode, 'burst')
  assert.equal(setBurst.payload.previousMode, 'normal')
  assert.equal(setBurst.payload.pollIntervalMinutes, 2)
  assert.equal(setBurst.payload.autoSwitchEnabled, true)
  assert.equal(setBurst.payload.thresholds.fiveHourPct, 90)
  assert.equal(setBurst.payload.thresholds.weeklyPct, 95)
  assert.equal(setBurst.payload.syncedVia, 'live_storage_watch')
  assert.equal(setBurst.payload.restartedPlugin, false)
  assert.equal(restarts, 0)

  const statusBurst = await runAgyQuotaCli(['status', '--json'], deps)
  assert.equal(statusBurst.payload.mode, 'burst')
  assert.equal(statusBurst.payload.activeExhausted, true)
  assert.deepEqual(statusBurst.payload.activeTrigger, {
    bucket: 'gemini',
    window: 'weekly',
    usedPct: 95,
    thresholdPct: 95
  })
  assert.equal(statusBurst.payload.recommendedSwitch.id, 'a3')

  const setNormal = await runAgyQuotaCli(['mode', 'set', 'normal', '--json'], deps)
  assert.equal(setNormal.exitCode, 0)
  assert.equal(setNormal.payload.mode, 'normal')
  assert.equal(setNormal.payload.pollIntervalMinutes, 15)
  assert.equal(setNormal.payload.autoSwitchEnabled, false)
  const persisted = JSON.parse(await readFile(join(dir, 'storage.json'), 'utf8'))
  assert.equal(persisted[STORAGE_CACHE_KEY].autoSwitchModeOverride, 'normal')
})

test('panel inline script renders run mode selector and burst summary', async () => {
  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match)
  const elements = new Map()
  const makeEl = (id) => {
    const el = {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      textContent: '',
      title: '',
      className: '',
      dataset: {},
      style: {},
      options: id === 'auto-switch-mode-select'
        ? [{ value: 'normal', textContent: '' }, { value: 'burst', textContent: '' }]
        : [],
      children: [],
      setAttribute() {},
      addEventListener() {},
      append(...nodes) {
        this.children.push(...nodes)
      },
      replaceChildren(...nodes) {
        this.children = [...nodes]
      },
      querySelectorAll() {
        return []
      },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false } }
    }
    elements.set(id, el)
    return el
  }
  const panelSample = {
    status: 'ok',
    uiLanguage: 'zh-CN',
    pollIntervalMinutes: 15,
    effectivePollIntervalMinutes: 2,
    burstPollIntervalMinutes: 2,
    burstFiveHourThresholdPercent: 90,
    burstWeeklyThresholdPercent: 95,
    autoSwitchMode: 'burst',
    autoSwitchEnabled: true,
    autoSwitchStrategy: 'gemini',
    autoSwitchThresholdPercent: 98,
    autoSwitchManualHoldMinutes: 120,
    accounts: [],
    omp: { status: 'idle', accounts: [] }
  }
  const sandbox = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    RegExp,
    Intl,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    document: {
      hidden: false,
      documentElement: { lang: 'zh-CN' },
      getElementById: (id) => elements.get(id) ?? makeEl(id),
      addEventListener() {},
      createElement: (tag) => makeEl(tag),
      createTextNode: (t) => ({ textContent: String(t) })
    },
    navigator: { language: 'zh-CN' },
    window: {
      localStorage: { getItem: () => null, setItem() {} },
      addEventListener() {},
      orca: { locale: 'zh-CN', plugin: { request: async () => panelSample, on() {} } }
    }
  }
  const vm = await import('node:vm')
  sandbox.globalThis = sandbox
  vm.runInNewContext(match[1], sandbox, { filename: 'panel/index.html' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(elements.get('auto-switch-mode-select').value, 'burst')
  assert.equal(elements.get('auto-switch-mode-select').options[1].textContent, '并发（2m · 5h 90% / 周 95%）')
  assert.equal(elements.get('auto-settings-summary').textContent, '并发 · 2m')
})

test('syncRosterOnly picks up external CLI mode change from storage without restarting worker', async () => {
  const storage = new Map()
  const intervals = []
  let activeId = 'acc-1'
  const nowMs = Date.parse('2026-12-25T05:00:00.000Z')
  const makeWin = (weeklyUsed, fiveHourUsed) => [
    { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', windowLabel: '每周', summary: false, label: 'Gemini 每周', usedPct: weeklyUsed, resetsAt: '2026-12-30T00:00:00.000Z' },
    { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', windowLabel: '5 小时', summary: true, label: 'Gemini 5 小时', usedPct: fiveHourUsed, resetsAt: '2026-12-25T09:00:00.000Z' }
  ]
  const quotas = {
    'acc-1': makeWin(10, 91),
    'acc-2': makeWin(10, 10)
  }
  const orca = {
    log() {},
    host: {
      async call(method, params) {
        if (method === 'settings.get') {
          return { settings: { pollIntervalMinutes: 15, autoSwitchEnabled: false, autoSwitchMode: 'normal' } }
        }
        if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
        if (method === 'storage.set') {
          storage.set(params.key, params.value)
          return { ok: true }
        }
        if (method === 'notifications.show') return { ok: true }
        return { ok: true }
      }
    },
    panels: { post() {} }
  }
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: (fn, ms) => {
      const h = { fn, ms, cleared: false }
      intervals.push(h)
      return h
    },
    clearInterval: (h) => {
      if (h) h.cleared = true
    },
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-1', label: '1@example.com', email: '1@example.com', active: activeId === 'acc-1' },
        { id: 'acc-2', label: '2@example.com', email: '2@example.com', active: activeId === 'acc-2' }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: quotas[activeId] }),
    selectOrcaAccount: async (id) => {
      activeId = id
    },
    loadLedger: () => new Map(),
    fetchGlobalResetFeed: async () => ''
  })

  await controller.loadConfig()
  storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-2': { id: 'acc-2', label: '2@example.com', email: '2@example.com', windows: quotas['acc-2'], updatedAt: new Date(nowMs).toISOString(), lastError: null }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-1', 'acc-2'],
    accountMeta: {},
    switchPoolDisabledIds: []
  })
  await controller.hydrateFromCache()
  controller.startPolling()
  await controller.refresh({ reason: 'startup' })
  assert.equal(activeId, 'acc-1')

  // Simulate external `agy-quota mode set burst` writing storage.json directly.
  const stored = structuredClone(storage.get(STORAGE_CACHE_KEY))
  stored.preBurstAutoSwitchPanelOverride = null
  stored.autoSwitchPanelOverride = true
  stored.autoSwitchModeOverride = 'burst'
  storage.set(STORAGE_CACHE_KEY, stored)

  await controller.syncRosterOnly()
  const stateAfter = controller.getPublicState()
  assert.equal(stateAfter.autoSwitchMode, 'burst')
  assert.equal(stateAfter.effectivePollIntervalMinutes, 2)
  assert.ok(intervals.some((h) => !h.cleared && h.ms === 2 * 60_000))
  assert.equal(activeId, 'acc-2', 'live sync into burst mode should immediately hot-switch active 5h=91% account')
  controller.dispose()
})

test('burst auto-switch prefers 3d-idle 0% earlier-reset account over fresher 6d-reset account, and keeps saved backups fresh', async () => {
  const nowIso = '2026-12-28T11:45:07.000Z'
  let nowMs = Date.parse(nowIso)
  let activeId = 'acc-ceg'
  const selectHistory = []
  const sandboxRefreshed = []

  const liveQuotas = {
    'acc-ceg': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 48, resetsAt: '2027-01-04T03:49:45.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 90, resetsAt: '2026-12-28T14:50:09.000Z' }
    ],
    'acc-leo1': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2026-12-31T02:23:02.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-28T16:45:07.000Z' }
    ],
    'acc-wang': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2027-01-02T08:23:29.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-28T16:45:07.000Z' }
    ],
    'acc-amber': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 18, resetsAt: '2027-01-04T07:12:46.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 69, resetsAt: '2026-12-28T13:25:20.000Z' }
    ]
  }

  const orca = createFakeOrca({
    settings: { autoSwitchEnabled: true, autoSwitchMode: 'burst' }
  })
  const credWang = makeCredJson({ email: 'wang@example.com', subject: 'sub-wang', accessToken: 'tok-wang' })
  orca.secrets.set(secretKeyForAccount('acc-wang'), credWang)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-leo1': {
        id: 'acc-leo1',
        label: 'leo1@example.com',
        email: 'leo1@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2026-12-31T02:23:02.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-25T07:36:00.000Z' }
        ],
        updatedAt: '2026-12-25T02:36:00.000Z',
        lastError: null
      },
      'acc-wang': {
        id: 'acc-wang',
        label: 'wang@example.com',
        email: 'wang@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2027-01-02T08:23:29.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-27T03:14:07.000Z' }
        ],
        updatedAt: '2026-12-26T22:14:02.000Z',
        lastError: null
      },
      'acc-amber': {
        id: 'acc-amber',
        label: 'amber@example.com',
        email: 'amber@example.com',
        windows: liveQuotas['acc-amber'],
        updatedAt: '2026-12-28T11:30:00.000Z',
        lastError: null
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-wang'],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchPanelOverride: true,
    autoSwitchModeOverride: 'burst'
  })

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-ceg', label: 'ceg@example.com', email: 'ceg@example.com', subject: 'sub-ceg', active: activeId === 'acc-ceg' },
        { id: 'acc-leo1', label: 'leo1@example.com', email: 'leo1@example.com', subject: 'sub-leo1', active: activeId === 'acc-leo1' },
        { id: 'acc-wang', label: 'wang@example.com', email: 'wang@example.com', subject: 'sub-wang', active: activeId === 'acc-wang' },
        { id: 'acc-amber', label: 'amber@example.com', email: 'amber@example.com', subject: 'sub-amber', active: activeId === 'acc-amber' }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: liveQuotas[activeId] }),
    fetchQuotaWithCredential: async (contents) => {
      sandboxRefreshed.push(contents)
      return { windows: liveQuotas['acc-wang'] }
    },
    selectOrcaAccount: async (id) => {
      selectHistory.push(id)
      activeId = id
    },
    loadLedger: () => new Map(),
    fetchGlobalResetFeed: async () => ''
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  await controller.refresh({ reason: 'poll' })

  assert.equal(sandboxRefreshed.length, 1, 'stale saved-credential backup should be sandbox-refreshed during poll/pre-switch')
  assert.deepEqual(selectHistory, ['acc-leo1'], 'must switch to earlier-reset idle 0% leo1 instead of 6d-later amber')
  assert.equal(activeId, 'acc-leo1')
  controller.dispose()
})

test('pre-switch sandbox refresh catches stale saved-credential backup that is actually exhausted before switching', async () => {
  const nowMs = Date.parse('2026-12-28T11:45:07.000Z')
  let activeId = 'acc-active'
  const selectHistory = []
  let sandboxCalls = 0

  const liveQuotas = {
    'acc-active': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 40, resetsAt: '2027-01-04T00:00:00.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 92, resetsAt: '2026-12-28T15:00:00.000Z' }
    ],
    'acc-saved-exhausted': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 99, resetsAt: '2026-12-30T00:00:00.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 10, resetsAt: '2026-12-28T15:00:00.000Z' }
    ],
    'acc-healthy': [
      { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 10, resetsAt: '2027-01-02T00:00:00.000Z' },
      { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 10, resetsAt: '2026-12-28T15:00:00.000Z' }
    ]
  }

  const orca = createFakeOrca({
    settings: { autoSwitchEnabled: true, autoSwitchMode: 'burst' }
  })
  const credEx = makeCredJson({ email: 'ex@example.com', subject: 'sub-ex', accessToken: 'tok-ex' })
  orca.secrets.set(secretKeyForAccount('acc-saved-exhausted'), credEx)
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-saved-exhausted': {
        id: 'acc-saved-exhausted',
        label: 'ex@example.com',
        email: 'ex@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2026-12-30T00:00:00.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-27T00:00:00.000Z' }
        ],
        updatedAt: '2026-12-27T00:00:00.000Z',
        lastError: null
      },
      'acc-healthy': {
        id: 'acc-healthy',
        label: 'healthy@example.com',
        email: 'healthy@example.com',
        windows: liveQuotas['acc-healthy'],
        updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
        lastError: null
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-saved-exhausted'],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchPanelOverride: true,
    autoSwitchModeOverride: 'burst'
  })

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-active', label: 'active@example.com', email: 'active@example.com', subject: 'sub-active', active: activeId === 'acc-active' },
        { id: 'acc-saved-exhausted', label: 'ex@example.com', email: 'ex@example.com', subject: 'sub-ex', active: activeId === 'acc-saved-exhausted' },
        { id: 'acc-healthy', label: 'healthy@example.com', email: 'healthy@example.com', subject: 'sub-healthy', active: activeId === 'acc-healthy' }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: liveQuotas[activeId] }),
    fetchQuotaWithCredential: async () => {
      sandboxCalls += 1
      return { windows: liveQuotas['acc-saved-exhausted'] }
    },
    selectOrcaAccount: async (id) => {
      selectHistory.push(id)
      activeId = id
    },
    loadLedger: () => new Map(),
    fetchGlobalResetFeed: async () => ''
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  // Trigger manual refresh (not poll) so only pre-switch refresh runs inside maybeAutoSwitch.
  await controller.refresh({ reason: 'manual' })

  assert.equal(sandboxCalls, 1)
  assert.deepEqual(selectHistory, ['acc-healthy'], 'pre-switch sandbox check should reveal 99% exhaustion and switch directly to acc-healthy')
  assert.equal(activeId, 'acc-healthy')
  controller.dispose()
})

test('burst poll never blindly refreshes idle saved backups older than 4h, while refreshing once near/after reset or after global reset', async () => {
  let nowMs = Date.parse('2026-12-28T12:00:00.000Z')
  const refreshedIds = []

  const orca = createFakeOrca({
    settings: { autoSwitchEnabled: true, autoSwitchMode: 'burst', globalResetFeedEnabled: false }
  })
  const credIdle = makeCredJson({ email: 'idle@example.com', subject: 'sub-idle', accessToken: 'tok-idle' })
  const credSoon = makeCredJson({ email: 'soon@example.com', subject: 'sub-soon', accessToken: 'tok-soon' })
  const credCap = makeCredJson({ email: 'cap@example.com', subject: 'sub-cap', accessToken: 'tok-cap' })
  orca.secrets.set(secretKeyForAccount('acc-idle'), credIdle)
  orca.secrets.set(secretKeyForAccount('acc-soon'), credSoon)
  orca.secrets.set(secretKeyForAccount('acc-cap'), credCap)

  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-idle': {
        id: 'acc-idle',
        label: 'idle@example.com',
        email: 'idle@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2027-01-02T08:00:00.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-28T11:00:00.000Z' }
        ],
        updatedAt: '2026-12-28T05:00:00.000Z', // 7h stale, but future weekly reset and idle 5h
        lastError: null
      },
      'acc-soon': {
        id: 'acc-soon',
        label: 'soon@example.com',
        email: 'soon@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 40, resetsAt: '2026-12-28T12:25:00.000Z' }
        ],
        updatedAt: '2026-12-28T08:00:00.000Z',
        lastError: null
      },
      'acc-cap': {
        id: 'acc-cap',
        label: 'cap@example.com',
        email: 'cap@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 30, resetsAt: '2027-01-03T00:00:00.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 95, resetsAt: '2026-12-28T11:55:00.000Z' }
        ],
        updatedAt: '2026-12-28T10:00:00.000Z',
        lastError: null
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-idle', 'acc-soon', 'acc-cap'],
    accountMeta: {},
    switchPoolDisabledIds: [],
    autoSwitchPanelOverride: true,
    autoSwitchModeOverride: 'burst'
  })

  const activeWindows = [
    { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 10, resetsAt: '2026-12-29T00:00:00.000Z' },
    { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 10, resetsAt: '2026-12-28T17:00:00.000Z' }
  ]

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', label: 'active@example.com', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-idle', label: 'idle@example.com', email: 'idle@example.com', subject: 'sub-idle', active: false },
        { id: 'acc-soon', label: 'soon@example.com', email: 'soon@example.com', subject: 'sub-soon', active: false },
        { id: 'acc-cap', label: 'cap@example.com', email: 'cap@example.com', subject: 'sub-cap', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: activeWindows }),
    fetchQuotaWithCredential: async (contents) => {
      if (contents.includes('tok-idle')) {
        refreshedIds.push('acc-idle')
        return {
          windows: [
            { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2027-01-02T08:00:00.000Z' }
          ]
        }
      }
      if (contents.includes('tok-soon')) {
        refreshedIds.push('acc-soon')
        return {
          windows: [
            {
              id: 'gemini-weekly',
              group: 'Gemini',
              groupShort: 'Gm',
              window: 'weekly',
              label: 'Gemini 每周',
              usedPct: nowMs >= Date.parse('2026-12-28T12:25:00.000Z') ? 0 : 40,
              resetsAt: nowMs >= Date.parse('2026-12-28T12:25:00.000Z') ? '2027-01-04T12:25:00.000Z' : '2026-12-28T12:25:00.000Z'
            }
          ]
        }
      }
      refreshedIds.push('acc-cap')
      return {
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 30, resetsAt: '2027-01-03T00:00:00.000Z' },
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', label: 'Gemini 5 小时', usedPct: 0, resetsAt: '2026-12-28T17:00:00.000Z' }
        ]
      }
    },
    loadLedger: () => new Map(),
    fetchGlobalResetFeed: async () => ''
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()

  // Poll 1 (12:00): acc-soon (oldest eligible, within 30m of weekly reset) refreshes once.
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(refreshedIds, ['acc-soon'])

  // Poll 2 (12:02): acc-cap (rate-capped 5h reset passed) refreshes once.
  nowMs += 2 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(refreshedIds, ['acc-soon', 'acc-cap'])

  // Poll 3 (12:04): acc-idle is 7h old but NOT near/past reset -> MUST NOT be polled.
  // acc-soon already refreshed at 12:00 (>= resetTs - 30m) -> MUST NOT loop.
  nowMs += 2 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(refreshedIds, ['acc-soon', 'acc-cap'])

  // Poll 4 (12:26): acc-soon's weekly reset just passed (12:25) -> refreshes once post-reset.
  nowMs = Date.parse('2026-12-28T12:26:00.000Z')
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(refreshedIds, ['acc-soon', 'acc-cap', 'acc-soon'])

  // Poll 5 (12:28): nothing due anymore -> still no refresh of acc-idle.
  nowMs = Date.parse('2026-12-28T12:28:00.000Z')
  await controller.refresh({ reason: 'poll' })
  assert.deepEqual(refreshedIds, ['acc-soon', 'acc-cap', 'acc-soon'])
  controller.dispose()
})

test('global reset forecast monitors geminireset.net & antigravity-resets.com, deduplicates mirrors, tightens HTTP checks without clearing on announcements, and verifies backups once after confirmed reset', async () => {
  const {
    DEFAULT_ANTIGRAVITY_RESETS_URL,
    DEFAULT_GEMINI_RESET_FORECAST_URL,
    DEFAULT_GEMINI_RESET_STATUS_URL,
    DEFAULT_RESET_FORECAST_URGENT_POLL_MS,
    buildResetForecastSummary,
    isSameGlobalResetEvent
  } = await import('./global-reset.mjs')

  assert.equal(
    isSameGlobalResetEvent(
      { guid: 'resetgemini-2136233307503525904', pubDate: '2026-12-24T22:51:24.000Z' },
      { guid: 'geminireset-2136233307503525904', pubDate: '2026-12-24T22:51:24.000Z' }
    ),
    true
  )
  assert.equal(
    isSameGlobalResetEvent(
      { guid: 'resetgemini-111', pubDate: '2026-12-24T22:51:24.000Z' },
      { guid: 'antigravity-resets-222', pubDate: '2026-12-24T22:55:00.000Z' }
    ),
    true
  )
  assert.equal(
    isSameGlobalResetEvent(
      { guid: 'resetgemini-2136233307503525904', pubDate: '2026-12-24T22:51:24.000Z' },
      { guid: 'antigravity-resets-999999999999', pubDate: '2026-12-29T01:00:00.000Z' }
    ),
    false
  )

  const summary = buildResetForecastSummary({
    statusData: JSON.stringify({
      last_reset: {
        iso: '2026-12-24T22:51:24Z',
        title: 'Gemini quota reset',
        scope: 'Gemini quotas (Antigravity)',
        source: 'https://x.com/_mohansolo/status/2136233307503525904',
        author: '@_mohansolo'
      },
      freshness: { stale_48h: true }
    }),
    forecastData: JSON.stringify({
      sample: { verified_gaps: 19, median_days: 7.0, mean_days: 11.5 },
      interval_estimate_days: { p25: 2.9, p50: 7.0, p75: 15.8 },
      estimate_window_utc: { p25_date: '2026-12-27', p50_date: '2026-12-31', p75_date: '2027-01-09' }
    }),
    agyStatusData: JSON.stringify({ upcomingReset: null }),
    nowMs: Date.parse('2026-12-28T12:00:00.000Z')
  })
  assert.equal(summary.windowState, 'in_window')
  assert.equal(summary.recommendedPollMs, DEFAULT_RESET_FORECAST_URGENT_POLL_MS)

  // Controller end-to-end: same Dec 24 reset across mirrors must NOT re-apply; upcoming announcement tightens poll without clearing usage; new Dec 29 reset clears cache and refreshes backup once.
  let nowMs = Date.parse('2026-12-28T12:00:00.000Z')
  let upcomingPayload = { title: 'Reset coming soon', url: 'https://x.com/_mohansolo/status/999000111222' }
  let latestConfirmed = {
    id: 'x-2136233307503525904',
    tweetId: '2136233307503525904',
    timestamp: '2026-12-24T22:51:24.000Z',
    models: ['Gemini'],
    url: 'https://x.com/_mohansolo/status/2136233307503525904',
    authorHandle: '@_mohansolo',
    quoteText: 'Holiday reset'
  }
  const forecastCalls = []
  const backupRefreshes = []
  const notifications = []

  const orca = createFakeOrca({
    settings: { autoSwitchEnabled: true, autoSwitchMode: 'burst', globalResetFeedEnabled: true }
  })
  orca.host.call = (orig => async (method, params) => {
    if (method === 'notifications.show') {
      notifications.push(params)
      return { ok: true }
    }
    return orig(method, params)
  })(orca.host.call)
  orca.secrets.set(
    secretKeyForAccount('acc-bak'),
    makeCredJson({ email: 'bak@example.com', subject: 'sub-bak', accessToken: 'tok-bak' })
  )
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-bak': {
        id: 'acc-bak',
        label: 'bak@example.com',
        email: 'bak@example.com',
        windows: [
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 75, resetsAt: '2027-01-03T00:00:00.000Z' }
        ],
        updatedAt: '2026-12-28T11:00:00.000Z',
        lastError: null
      }
    },
    credentialAccountIds: ['acc-bak'],
    lastGlobalReset: {
      guid: 'resetgemini-2136233307503525904',
      pubDate: '2026-12-24T22:51:24.000Z',
      title: 'Gemini quota reset (all plans) — 2026-12-24',
      scope: 'all',
      appliedAt: '2026-12-25T01:18:50.114Z',
      affectedCount: 1
    },
    autoSwitchPanelOverride: true,
    autoSwitchModeOverride: 'burst'
  })

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', label: 'active@example.com', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-bak', label: 'bak@example.com', email: 'bak@example.com', subject: 'sub-bak', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({
      kind: 'ok',
      windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 20, resetsAt: '2027-01-02T00:00:00.000Z' }]
    }),
    fetchQuotaWithCredential: async () => {
      backupRefreshes.push(nowMs)
      return {
        windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', label: 'Gemini 每周', usedPct: 0, resetsAt: '2027-01-03T00:00:00.000Z' }]
      }
    },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async (url) => {
      forecastCalls.push(url)
      if (url === DEFAULT_GEMINI_RESET_STATUS_URL) {
        return JSON.stringify({
          last_reset: { iso: '2026-12-24T22:51:24Z', title: 'Holiday reset', source: 'https://x.com/_mohansolo/status/2136233307503525904' },
          freshness: { stale_48h: true }
        })
      }
      if (url === DEFAULT_GEMINI_RESET_FORECAST_URL) {
        return JSON.stringify({
          sample: { verified_gaps: 19, median_days: 7.0, mean_days: 11.5 },
          interval_estimate_days: { p25: 2.9, p50: 7.0, p75: 15.8 },
          estimate_window_utc: { p25_date: '2026-12-27', p50_date: '2026-12-31', p75_date: '2027-01-09' }
        })
      }
      if (url === DEFAULT_ANTIGRAVITY_RESETS_URL) {
        return JSON.stringify({ latest: latestConfirmed, upcomingReset: upcomingPayload })
      }
      return ''
    },
    loadLedger: () => new Map()
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  // Poll 1: fetches forecast, sees same Dec 24 reset (deduped!) + upcoming announcement -> does NOT clear 75% usage or poll backup.
  const state1 = await controller.refresh({ reason: 'poll' })
  assert.equal(state1.resetForecast.windowState, 'upcoming_announced')
  assert.equal(state1.resetForecast.recommendedPollMs, DEFAULT_RESET_FORECAST_URGENT_POLL_MS)
  assert.equal(state1.accounts.find((a) => a.id === 'acc-bak').windows[0].usedPct, 75)
  assert.equal(backupRefreshes.length, 0)
  assert.ok(notifications.some((n) => n.title.includes('预告')))

  // Poll 2 (+2m): throttled by 5m urgent poll cadence -> no HTTP re-fetch yet.
  const callsAfterFirst = forecastCalls.length
  nowMs += 2 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.equal(forecastCalls.length, callsAfterFirst)

  // Poll 3 (+5m total): urgent cadence elapsed -> fetches HTTP again, sees NEW confirmed global reset -> clears usage & verifies backup once!
  nowMs += 4 * 60_000
  upcomingPayload = null
  latestConfirmed = {
    id: 'x-2200000000000000001',
    tweetId: '2200000000000000001',
    timestamp: '2026-12-28T12:05:00.000Z',
    models: ['Gemini'],
    url: 'https://x.com/_mohansolo/status/2200000000000000001',
    authorHandle: '@_mohansolo',
    quoteText: 'New year reset!'
  }
  const state3 = await controller.refresh({ reason: 'poll' })
  assert.ok(forecastCalls.length > callsAfterFirst)
  assert.equal(backupRefreshes.length, 1, 'confirmed new global reset should verify saved backup once')
  assert.equal(state3.accounts.find((a) => a.id === 'acc-bak').windows[0].usedPct, 0)

  // Poll 4 (+2m): backup updatedAt is now >= global reset time -> must NOT refresh again.
  nowMs += 2 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.equal(backupRefreshes.length, 1)
  controller.dispose()
})

// ============================================================================
// v1.8.0 Red-Light Gate Suite ([Gate 01] - [Gate 12])
// Contract: 48h expiry probe/preemption + sudden reset self-check + persistent
// resetCoordinator + decoupled 60s primary feed with ETag/304 & backoff.
// ============================================================================

function makeGateWindow(id, group, window, usedPct, resetsAt, extra = {}) {
  return {
    id,
    group,
    groupShort: group === 'Gemini' ? 'Gm' : '3p',
    window,
    windowLabel: window === '5h' ? '5 小时' : '每周',
    summary: window === '5h',
    label: `${group} ${window === '5h' ? '5 小时' : '每周'}`,
    usedPct,
    resetsAt,
    ...extra
  }
}

function makeGateDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('[Gate 01] detectSuddenGeminiWeeklyReset enforces weekly thresholds, same resetsAt (±2m), >=30m early, and baseline age guards', async () => {
  const mod = await import('./global-reset.mjs')
  assert.equal(typeof mod.detectSuddenGeminiWeeklyReset, 'function', 'global-reset.mjs must export detectSuddenGeminiWeeklyReset')
  assert.equal(mod.SUDDEN_RESET_MIN_PREV_USED_PCT, 15)
  assert.equal(mod.SUDDEN_RESET_MAX_CURR_USED_PCT, 5)
  assert.equal(mod.SUDDEN_RESET_MIN_DROP_PCT, 10)
  assert.equal(mod.SUDDEN_RESET_MIN_EARLY_MS, 30 * 60_000)
  assert.equal(mod.SUDDEN_RESET_RESET_AT_DRIFT_MS, 2 * 60_000)
  assert.equal(mod.SUDDEN_RESET_ACTIVE_BASELINE_MAX_AGE_MS, 30 * 60_000)

  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const sameReset = '2027-01-03T12:00:00.000Z'
  const prevAt = new Date(nowMs - 15 * 60_000).toISOString()

  // Positive hit: 45% -> 2% (drop 43pp), resetsAt drift 90s (<=2m), early by 5d (>=30m), baseline 15m (<=30m).
  const hit = mod.detectSuddenGeminiWeeklyReset({
    prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 45, sameReset)],
    prevUpdatedAt: prevAt,
    currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 2, '2027-01-03T12:01:30.000Z')],
    nowMs
  })
  assert.equal(hit.detected, true)
  assert.equal(hit.prevUsedPct, 45)
  assert.equal(hit.currUsedPct, 2)
  assert.equal(hit.dropPct, 43)
  assert.equal(hit.prevResetsAt, sameReset)
  assert.equal(hit.currResetsAt, '2027-01-03T12:01:30.000Z')
  assert.equal(hit.earlyByMs, Date.parse(sameReset) - nowMs)

  // Exact boundary hit: 15% -> 5% (drop 10pp), drift 2m, early 30m, baseline 30m.
  const boundaryReset = new Date(nowMs + 30 * 60_000).toISOString()
  const boundaryHit = mod.detectSuddenGeminiWeeklyReset({
    prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 15, boundaryReset)],
    prevUpdatedAt: new Date(nowMs - 30 * 60_000).toISOString(),
    currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 5, new Date(Date.parse(boundaryReset) + 2 * 60_000).toISOString())],
    nowMs
  })
  assert.equal(boundaryHit.detected, true)

  // Drop < 10pp / prev < 15% / curr > 5%.
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 14, sameReset)],
      prevUpdatedAt: prevAt,
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, sameReset)],
      nowMs
    }).detected,
    false
  )
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 40, sameReset)],
      prevUpdatedAt: prevAt,
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 6, sameReset)],
      nowMs
    }).detected,
    false
  )

  // Natural expiry (<30m before resetsAt).
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, new Date(nowMs + 29 * 60_000).toISOString())],
      prevUpdatedAt: prevAt,
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, new Date(nowMs + 29 * 60_000).toISOString())],
      nowMs
    }).detected,
    false
  )

  // Shifted cycle (resetsAt drifted > 2m).
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, sameReset)],
      prevUpdatedAt: prevAt,
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-10T12:00:00.000Z')],
      nowMs
    }).detected,
    false
  )

  // Missing resetsAt on current reading.
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, sameReset)],
      prevUpdatedAt: prevAt,
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, null)],
      nowMs
    }).detected,
    false
  )

  // 5h-only drop MUST NOT trigger.
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [
        makeGateWindow('gemini-5h', 'Gemini', '5h', 90, new Date(nowMs + 3 * 3600_000).toISOString()),
        makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 40, sameReset)
      ],
      prevUpdatedAt: prevAt,
      currWindows: [
        makeGateWindow('gemini-5h', 'Gemini', '5h', 0, new Date(nowMs + 3 * 3600_000).toISOString()),
        makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 40, sameReset)
      ],
      nowMs
    }).detected,
    false
  )

  // Baseline older than 30m or missing prev reading.
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, sameReset)],
      prevUpdatedAt: new Date(nowMs - 31 * 60_000).toISOString(),
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, sameReset)],
      nowMs
    }).detected,
    false
  )
  assert.equal(
    mod.detectSuddenGeminiWeeklyReset({
      prevWindows: [],
      prevUpdatedAt: null,
      currWindows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, sameReset)],
      nowMs
    }).detected,
    false
  )
})

test('[Gate 02] sudden reset confirmation blocks account_drift, unknown identity, duplicate Google identity, and mismatched sandbox credential', async () => {
  const mod = await import('./global-reset.mjs')
  assert.equal(typeof mod.selectSuddenResetConfirmCandidates, 'function', 'global-reset.mjs must export selectSuddenResetConfirmCandidates')

  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'
  const active = { id: 'acc-a', email: 'alice@example.com', subject: 'sub-alice', origin: 'orca', active: true }
  const dupByEmail = {
    id: 'acc-dup-email',
    email: 'ALICE@example.com',
    subject: 'sub-other',
    origin: 'orca',
    active: false,
    hasCredential: true,
    updatedAt: new Date(nowMs - 20 * 60_000).toISOString(),
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 70, futureReset)]
  }
  const dupBySubject = {
    id: 'acc-dup-sub',
    email: 'alias@example.com',
    subject: 'sub-alice',
    origin: 'orca',
    active: false,
    hasCredential: true,
    updatedAt: new Date(nowMs - 20 * 60_000).toISOString(),
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 65, futureReset)]
  }
  assert.deepEqual(
    mod.selectSuddenResetConfirmCandidates([active, dupByEmail, dupBySubject], { activeAccount: active, nowMs }),
    []
  )

  // Controller E2E: roster drift mid-refresh, unknown identity, duplicate identity, and mismatched sandbox credential
  // must NEVER confirm a global reset or emit a global reset notification.
  const runScenario = async ({ rosterBefore, rosterAfter, credPayload, extraAccounts = [] }) => {
    const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: false })
    orca.secrets.set(secretKeyForAccount('acc-b'), credPayload)
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      accounts: {
        'acc-a': {
          id: 'acc-a',
          label: 'alice@example.com',
          email: rosterBefore.accounts[0].email,
          updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
          windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, futureReset)]
        },
        'acc-b': {
          id: 'acc-b',
          label: 'bob@example.com',
          email: 'bob@example.com',
          updatedAt: new Date(nowMs - 20 * 60_000).toISOString(),
          windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 60, futureReset)]
        }
      },
      credentialAccountIds: ['acc-b'],
      autoSwitchPanelOverride: true
    })
    let rosterCalls = 0
    let sandboxCalls = 0
    const controller = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => (rosterCalls++ === 0 ? rosterBefore : rosterAfter),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({
        kind: 'ok',
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)]
      }),
      fetchQuotaWithCredential: async () => {
        sandboxCalls += 1
        return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
      },
      loadLedger: () => new Map(),
      fetchGlobalResetFeed: async () => '',
      fetchResetForecastText: async () => ''
    })
    await controller.loadConfig()
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    const saved = orca.storage.get(STORAGE_CACHE_KEY)
    const resetNotifs = orca.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`))
    controller.dispose()
    return { sandboxCalls, resetNotifs, activeEpoch: saved?.resetCoordinator?.activeEpoch ?? null, extraAccounts }
  }

  const baseRoster = {
    activeAccountId: 'acc-a',
    selectedAccountId: 'acc-a',
    accounts: [
      { id: 'acc-a', label: 'alice@example.com', email: 'alice@example.com', subject: 'sub-alice', active: true },
      { id: 'acc-b', label: 'bob@example.com', email: 'bob@example.com', subject: 'sub-bob', active: false }
    ]
  }
  const driftedRoster = {
    activeAccountId: 'acc-a',
    selectedAccountId: 'acc-a',
    nativeActiveAccountId: 'acc-b',
    nativeDrifted: true,
    accounts: baseRoster.accounts
  }
  const unknownIdentityRoster = {
    activeAccountId: 'acc-a',
    selectedAccountId: 'acc-a',
    accounts: [
      { id: 'acc-a', label: 'unknown', email: null, subject: null, active: true },
      { id: 'acc-b', label: 'bob@example.com', email: 'bob@example.com', subject: 'sub-bob', active: false }
    ]
  }
  const driftRes = await runScenario({
    rosterBefore: baseRoster,
    rosterAfter: driftedRoster,
    credPayload: makeCredJson({ email: 'bob@example.com', subject: 'sub-bob', accessToken: 'tok-b' })
  })
  assert.equal(driftRes.resetNotifs.length, 0)
  assert.equal(driftRes.activeEpoch, null)

  const unknownRes = await runScenario({
    rosterBefore: unknownIdentityRoster,
    rosterAfter: unknownIdentityRoster,
    credPayload: makeCredJson({ email: 'bob@example.com', subject: 'sub-bob', accessToken: 'tok-b' })
  })
  assert.equal(unknownRes.sandboxCalls, 0)
  assert.equal(unknownRes.resetNotifs.length, 0)
  assert.equal(unknownRes.activeEpoch, null)

  const mismatchRes = await runScenario({
    rosterBefore: baseRoster,
    rosterAfter: baseRoster,
    credPayload: makeCredJson({ email: 'wrong@example.com', subject: 'sub-wrong', accessToken: 'tok-wrong' })
  })
  assert.equal(mismatchRes.resetNotifs.length, 0)
  assert.equal(mismatchRes.activeEpoch, null)
})

test('[Gate 03] selectSuddenResetConfirmCandidates orders B by usedPct desc -> farthest resetsAt -> newest updatedAt and never notifies without eligible B', async () => {
  const mod = await import('./global-reset.mjs')
  assert.equal(typeof mod.selectSuddenResetConfirmCandidates, 'function', 'global-reset.mjs must export selectSuddenResetConfirmCandidates')

  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const active = { id: 'acc-a', email: 'a@example.com', subject: 'sub-a', origin: 'orca', active: true }
  const mk = (id, usedPct, resetIso, ageMin, extra = {}) => ({
    id,
    email: `${id}@example.com`,
    subject: `sub-${id}`,
    origin: 'orca',
    active: false,
    hasCredential: true,
    paused: false,
    updatedAt: new Date(nowMs - ageMin * 60_000).toISOString(),
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', usedPct, resetIso)],
    ...extra
  })

  const ordered = mod.selectSuddenResetConfirmCandidates(
    [
      active,
      mk('low-usage', 14, '2027-01-05T00:00:00.000Z', 10),
      mk('no-cred', 95, '2027-01-05T00:00:00.000Z', 10, { hasCredential: false }),
      mk('paused', 95, '2027-01-05T00:00:00.000Z', 10, { paused: true }),
      mk('stale-25h', 95, '2027-01-05T00:00:00.000Z', 25 * 60),
      mk('near-expiry', 95, new Date(nowMs + 20 * 60_000).toISOString(), 10),
      mk('win-b', 80, '2027-01-04T00:00:00.000Z', 30),
      mk('win-a', 80, '2027-01-05T00:00:00.000Z', 60),
      mk('win-c', 80, '2027-01-04T00:00:00.000Z', 10),
      mk('top', 85, '2027-01-02T00:00:00.000Z', 90)
    ],
    { activeAccount: active, nowMs }
  )
  assert.deepEqual(
    ordered.map((a) => a.id),
    ['top', 'win-a', 'win-c', 'win-b']
  )

  // Controller E2E: only 0% and no-credential backups exist -> MUST NOT notify or create epoch.
  const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: false })
  orca.secrets.set(secretKeyForAccount('acc-zero'), makeCredJson({ email: 'zero@example.com', subject: 'sub-zero', accessToken: 'tok-zero' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-a': {
        id: 'acc-a',
        email: 'a@example.com',
        updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 55, '2027-01-03T12:00:00.000Z')]
      },
      'acc-zero': {
        id: 'acc-zero',
        email: 'zero@example.com',
        updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')]
      },
      'acc-nocred': {
        id: 'acc-nocred',
        email: 'nocred@example.com',
        updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, '2027-01-03T12:00:00.000Z')]
      }
    },
    credentialAccountIds: ['acc-zero']
  })
  let sandboxCalls = 0
  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-a',
      selectedAccountId: 'acc-a',
      accounts: [
        { id: 'acc-a', email: 'a@example.com', subject: 'sub-a', active: true },
        { id: 'acc-zero', email: 'zero@example.com', subject: 'sub-zero', active: false },
        { id: 'acc-nocred', email: 'nocred@example.com', subject: 'sub-nocred', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')] }),
    fetchQuotaWithCredential: async () => {
      sandboxCalls += 1
      return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')] }
    },
    loadLedger: () => new Map(),
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async () => ''
  })
  await controller.loadConfig()
  await controller.hydrateFromCache()
  await controller.refresh({ reason: 'poll' })
  assert.equal(sandboxCalls, 0)
  assert.equal(orca.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`)).length, 0)
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch ?? null, null)
  controller.dispose()
})

test('[Gate 04] sudden reset probe falls back transiently from B to C (max 2) and enforces single +5m retry + 20m cooldown on explicit negative', async () => {
  const mod = await import('./global-reset.mjs')
  assert.equal(mod.SUDDEN_RESET_NEGATIVE_RETRY_MS, 5 * 60_000)
  assert.equal(mod.SUDDEN_RESET_CANDIDATE_COOLDOWN_MS, 20 * 60_000)

  const futureReset = '2027-01-03T12:00:00.000Z'
  // Part A: B transient network error -> falls back to C (confirms 0%) -> creates local-confirm epoch & notifies once.
  {
    const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
    const probed = []
    const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: false })
    for (const id of ['acc-b', 'acc-c', 'acc-d']) {
      orca.secrets.set(secretKeyForAccount(id), makeCredJson({ email: `${id}@example.com`, subject: `sub-${id}`, accessToken: `tok-${id}` }))
    }
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      accounts: {
        'acc-a': { id: 'acc-a', email: 'acc-a@example.com', updatedAt: new Date(nowMs - 10 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, futureReset)] },
        'acc-b': { id: 'acc-b', email: 'acc-b@example.com', updatedAt: new Date(nowMs - 15 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, futureReset)] },
        'acc-c': { id: 'acc-c', email: 'acc-c@example.com', updatedAt: new Date(nowMs - 15 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 60, futureReset)] },
        'acc-d': { id: 'acc-d', email: 'acc-d@example.com', updatedAt: new Date(nowMs - 15 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 40, futureReset)] }
      },
      credentialAccountIds: ['acc-b', 'acc-c', 'acc-d']
    })
    const controller = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      batchStaggerMs: 0,
      listPairedServers: () => [],
      fetchRoster: async () => ({
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        accounts: ['acc-a', 'acc-b', 'acc-c', 'acc-d'].map((id) => ({ id, email: `${id}@example.com`, subject: `sub-${id}`, active: id === 'acc-a' }))
      }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
      fetchQuotaWithCredential: async (cred) => {
        if (cred.includes('tok-acc-b')) {
          probed.push('acc-b')
          const err = new Error('network timeout')
          err.kind = 'fetch_error'
          throw err
        }
        if (cred.includes('tok-acc-c')) {
          probed.push('acc-c')
          return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
        }
        probed.push('acc-d')
        return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
      },
      loadLedger: () => new Map(),
      fetchGlobalResetFeed: async () => '',
      fetchResetForecastText: async () => ''
    })
    await controller.loadConfig()
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    assert.deepEqual(probed.slice(0, 2), ['acc-b', 'acc-c'])
    assert.equal(orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch?.source, 'local-confirm')
    assert.equal(orca.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`)).length, 1)
    controller.dispose()
  }

  // Part B: B explicitly negative (78%) -> single +5m retry, then 20m cooldown; never notifies.
  {
    let nowMs = Date.parse('2026-12-29T12:00:00.000Z')
    const probeTimes = []
    const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: false })
    orca.secrets.set(secretKeyForAccount('acc-b'), makeCredJson({ email: 'acc-b@example.com', subject: 'sub-b', accessToken: 'tok-b' }))
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      accounts: {
        'acc-a': { id: 'acc-a', email: 'acc-a@example.com', updatedAt: new Date(nowMs - 10 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, futureReset)] },
        'acc-b': { id: 'acc-b', email: 'acc-b@example.com', updatedAt: new Date(nowMs - 15 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, futureReset)] }
      },
      credentialAccountIds: ['acc-b']
    })
    const controller = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => ({
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        accounts: [
          { id: 'acc-a', email: 'acc-a@example.com', subject: 'sub-a', active: true },
          { id: 'acc-b', email: 'acc-b@example.com', subject: 'sub-b', active: false }
        ]
      }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
      fetchQuotaWithCredential: async () => {
        probeTimes.push(nowMs)
        return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 78, futureReset)] }
      },
      loadLedger: () => new Map(),
      fetchGlobalResetFeed: async () => '',
      fetchResetForecastText: async () => ''
    })
    await controller.loadConfig()
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    assert.equal(probeTimes.length, 1)

    // +2m: still before +5m retry window -> skip B.
    nowMs += 2 * 60_000
    orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-a'].windows[0].usedPct = 50
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    assert.equal(probeTimes.length, 1)

    // +5m total: single +5m retry allowed -> probe B once more (still 78% negative).
    nowMs += 3 * 60_000
    orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-a'].windows[0].usedPct = 50
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    assert.equal(probeTimes.length, 2)

    // +10m total: inside 20m cooldown after negative retry -> MUST NOT probe B again.
    nowMs += 5 * 60_000
    orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-a'].windows[0].usedPct = 50
    await controller.hydrateFromCache()
    await controller.refresh({ reason: 'poll' })
    assert.equal(probeTimes.length, 2)
    assert.equal(orca.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`)).length, 0)
    controller.dispose()
  }
})

test('[Gate 05] 21:13:07 propagation-delay fixture enters reconcile queue with +5m/+15m bounded rechecks and protects post-reset new consumption', async () => {
  const mod = await import('./global-reset.mjs')
  assert.equal(mod.GLOBAL_RESET_PROPAGATION_GRACE_MS, 5 * 60_000)
  assert.deepEqual(mod.GLOBAL_RESET_PROPAGATION_RECHECK_DELAYS_MS, [5 * 60_000, 15 * 60_000])

  const eventIso = '2026-12-28T21:11:06.000Z'
  const wangReadIso = '2026-12-28T21:13:07.000Z' // Real propagation-delay reading: 2m01s after tweet, still 46%!
  let nowMs = Date.parse('2026-12-28T21:13:30.000Z')
  const wangUsedSeq = [46, 46, 0]
  let wangProbeCount = 0
  let agyEvent = {
    id: 'x-2200000000000002111',
    tweetId: '2200000000000002111',
    timestamp: eventIso,
    models: ['Gemini'],
    url: 'https://x.com/_mohansolo/status/2200000000000002111',
    authorHandle: '@_mohansolo',
    quoteText: 'Gemini quotas reset'
  }
  let mirrorRss = ''

  const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: true })
  orca.secrets.set(secretKeyForAccount('acc-wang'), makeCredJson({ email: 'wang@example.com', subject: 'sub-wang', accessToken: 'tok-wang' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': {
        id: 'acc-active',
        email: 'active@example.com',
        updatedAt: '2026-12-28T21:00:00.000Z',
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 55, '2027-01-03T12:00:00.000Z')]
      },
      'acc-wang': {
        id: 'acc-wang',
        email: 'wang@example.com',
        updatedAt: wangReadIso,
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 46, '2027-01-03T12:00:00.000Z')]
      },
      'acc-fresh': {
        id: 'acc-fresh',
        email: 'fresh@example.com',
        updatedAt: '2026-12-28T21:20:00.000Z',
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 2, '2027-01-03T12:00:00.000Z')]
      }
    },
    credentialAccountIds: ['acc-wang']
  })

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-wang', email: 'wang@example.com', subject: 'sub-wang', active: false },
        { id: 'acc-fresh', email: 'fresh@example.com', subject: 'sub-fresh', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({
      kind: 'ok',
      windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')]
    }),
    fetchQuotaWithCredential: async () => {
      const used = wangUsedSeq[Math.min(wangProbeCount, wangUsedSeq.length - 1)]
      wangProbeCount += 1
      return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', used, '2027-01-03T12:00:00.000Z')] }
    },
    fetchGlobalResetFeed: async () => mirrorRss,
    fetchResetForecastText: async (url) => (url === mod.DEFAULT_ANTIGRAVITY_RESETS_URL ? JSON.stringify({ latest: agyEvent, upcomingReset: null }) : ''),
    loadLedger: () => new Map()
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  await controller.checkGlobalReset({ force: true, silent: true })

  const epoch1 = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.ok(epoch1, 'activeEpoch must be persisted')
  assert.equal(wangProbeCount, 1, 'acc-wang read at 21:13:07 (< 21:11:06 + 5m) must enter reconcile queue immediately')
  assert.equal(epoch1.accounts['acc-wang'].state, 'propagation_recheck')

  // +5m: first bounded recheck (still 46%).
  nowMs += 5 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.equal(wangProbeCount, 2)
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).resetCoordinator.activeEpoch.accounts['acc-wang'].state, 'propagation_recheck')

  // +15m: second bounded recheck -> clears to 0% and transitions to reconciled.
  nowMs += 15 * 60_000
  await controller.refresh({ reason: 'poll' })
  assert.equal(wangProbeCount, 3)
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).resetCoordinator.activeEpoch.accounts['acc-wang'].state, 'reconciled')

  // Late mirror RSS arrives describing the same reset event; acc-fresh's 2% post-reset usage MUST NOT be wiped to 0%!
  nowMs += 2 * 60_000
  mirrorRss = `<rss><channel><item><title>Gemini quota reset (all plans)</title><category>reset</category><guid>resetgemini-2200000000000002111</guid><pubDate>Mon, 28 Dec 2026 21:12:00 GMT</pubDate></item></channel></rss>`
  await controller.checkGlobalReset({ force: true, silent: true })
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-fresh'].windows[0].usedPct, 2)
  controller.dispose()
})

test('[Gate 06] confirm notifies once immediately, reconciles serially active-first skipping paused/no-cred, and switches once after first pass on real readings', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const timeline = []
  let inflight = 0
  let maxConcurrency = 0
  const switched = []
  const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: true })
  orca.secrets.set(secretKeyForAccount('acc-active'), makeCredJson({ email: 'active@example.com', subject: 'sub-active', accessToken: 'tok-active' }))
  orca.secrets.set(secretKeyForAccount('acc-earlier'), makeCredJson({ email: 'earlier@example.com', subject: 'sub-earlier', accessToken: 'tok-earlier' }))
  orca.secrets.set(secretKeyForAccount('acc-paused'), makeCredJson({ email: 'paused@example.com', subject: 'sub-paused', accessToken: 'tok-paused' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': { id: 'acc-active', email: 'active@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 60, '2027-01-03T12:00:00.000Z')] },
      'acc-earlier': { id: 'acc-earlier', email: 'earlier@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, '2026-12-31T12:00:00.000Z')] },
      'acc-paused': { id: 'acc-paused', email: 'paused@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, '2026-12-30T12:00:00.000Z')] },
      'acc-nocred': { id: 'acc-nocred', email: 'nocred@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, '2026-12-30T00:00:00.000Z')] }
    },
    credentialAccountIds: ['acc-active', 'acc-earlier', 'acc-paused'],
    autoSwitchPanelOverride: true
  })
  const origCall = orca.host.call
  orca.host.call = async (method, params) => {
    if (method === 'notifications.show') {
      timeline.push('notify')
    }
    return origCall(method, params)
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-earlier', email: 'earlier@example.com', subject: 'sub-earlier', active: false },
        { id: 'acc-paused', email: 'paused@example.com', subject: 'sub-paused', active: false },
        { id: 'acc-nocred', email: 'nocred@example.com', subject: 'sub-nocred', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => ['acc-paused'],
    fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')] }),
    fetchQuotaWithCredential: async (cred) => {
      const id = cred.includes('tok-active') ? 'acc-active' : cred.includes('tok-earlier') ? 'acc-earlier' : 'acc-paused'
      inflight += 1
      maxConcurrency = Math.max(maxConcurrency, inflight)
      timeline.push(`start:${id}`)
      await Promise.resolve()
      timeline.push(`end:${id}`)
      inflight -= 1
      return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, id === 'acc-earlier' ? '2026-12-31T12:00:00.000Z' : '2027-01-03T12:00:00.000Z')] }
    },
    selectOrcaAccount: async (id) => {
      timeline.push(`switch:${id}`)
      switched.push(id)
    },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async (url) =>
      url.includes('antigravity-resets.com')
        ? JSON.stringify({
            latest: {
              id: 'x-2200000000000006000',
              tweetId: '2200000000000006000',
              timestamp: '2026-12-29T11:59:00.000Z',
              models: ['Gemini'],
              url: 'https://x.com/_mohansolo/status/2200000000000006000',
              authorHandle: '@_mohansolo',
              quoteText: 'Reset!'
            }
          })
        : '',
    loadLedger: () => new Map()
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  await controller.checkGlobalReset({ force: true, silent: true })

  const epoch = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.ok(epoch, 'resetCoordinator.activeEpoch must be persisted')
  assert.equal(epoch.notificationClaimed, true)
  assert.ok(epoch.firstPassDoneAt, 'firstPassDoneAt must be set after serial reconcile')
  assert.equal(epoch.accounts['acc-paused'].state, 'skipped_paused')
  assert.equal(epoch.accounts['acc-nocred'].state, 'unverified_no_cred')
  assert.equal(maxConcurrency, 1, 'reconcile queue must run strictly serially')
  assert.equal(timeline[0], 'notify', 'notification must fire immediately before reconcile completes')
  assert.ok(timeline.indexOf('start:acc-active') < timeline.indexOf('start:acc-earlier'), 'active must reconcile before backups')
  assert.ok(!timeline.includes('start:acc-paused'), 'paused account must not be probed')
  assert.deepEqual(switched, ['acc-earlier'], 'must NOT switch to unverified projection-only acc-nocred; switch once to acc-earlier after first pass')
  assert.ok(timeline.indexOf('end:acc-earlier') < timeline.indexOf('switch:acc-earlier'), 'EDF switch must happen after first reconcile pass completes')
  controller.dispose()
})

test('[Gate 07] stale in-flight response cannot reconcile new epoch and inFlightBatch does not swallow epoch arrived mid-batch', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const staleDeferred = makeGateDeferred()
  const batchDeferred = makeGateDeferred()
  const bakCalls = []

  const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: true })
  orca.secrets.set(secretKeyForAccount('acc-bak'), makeCredJson({ email: 'bak@example.com', subject: 'sub-bak', accessToken: 'tok-bak' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': { id: 'acc-active', email: 'active@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, '2027-01-03T12:00:00.000Z')] },
      'acc-bak': { id: 'acc-bak', email: 'bak@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 40, '2027-01-03T12:00:00.000Z')] }
    },
    credentialAccountIds: ['acc-bak']
  })

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')] }),
    fetchQuotaWithCredential: async () => {
      const idx = bakCalls.length
      bakCalls.push(idx)
      if (idx === 0) {
        await staleDeferred.promise
        await batchDeferred.promise
        return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 40, '2027-01-03T12:00:00.000Z')] }
      }
      return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2027-01-03T12:00:00.000Z')] }
    },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async (url) =>
      url.includes('antigravity-resets.com')
        ? JSON.stringify({
            latest: {
              id: 'x-2200000000000007000',
              tweetId: '2200000000000007000',
              timestamp: '2026-12-29T12:00:00.000Z',
              models: ['Gemini'],
              url: 'https://x.com/_mohansolo/status/2200000000000007000',
              authorHandle: '@_mohansolo',
              quoteText: 'Mid-batch reset!'
            }
          })
        : '',
    loadLedger: () => new Map()
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()

  // Start inFlightBatch BEFORE epoch exists.
  const batchPromise = controller.refreshAllAuthorized()
  await new Promise((r) => setImmediate(r))
  assert.equal(bakCalls.length, 1, 'initial batch call should be in flight')

  // Epoch arrives while inFlightBatch is running.
  await controller.checkGlobalReset({ force: true, silent: true })
  const midEpoch = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.ok(midEpoch, 'epoch arriving during inFlightBatch must be persisted instead of dropped')
  assert.notEqual(midEpoch.accounts['acc-bak'].state, 'reconciled')

  // Resolve the pre-epoch stale response and finish the batch.
  staleDeferred.resolve()
  batchDeferred.resolve()
  await batchPromise
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))

  const afterEpoch = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.ok(bakCalls.length >= 2, 'coordinator must automatically drain acc-bak after inFlightBatch finishes')
  assert.equal(afterEpoch.accounts['acc-bak'].state, 'reconciled')
  controller.dispose()
})

test('[Gate 08] bidirectional dedup persists across restarts, merges late mirrors silently, and never merges distinct known tweetIds 3m apart', async () => {
  const mod = await import('./global-reset.mjs')
  // Distinct known tweetIds 3 minutes apart MUST return false!
  assert.equal(
    mod.isSameGlobalResetEvent(
      { guid: 'resetgemini-2136233307503525904', pubDate: '2026-12-24T22:51:24.000Z' },
      { guid: 'antigravity-resets-2136233307503525999', pubDate: '2026-12-24T22:54:24.000Z' }
    ),
    false,
    'two distinct known tweetIds 3m apart must never be falsely merged'
  )
  assert.equal(typeof mod.matchExternalResetToEpoch, 'function', 'global-reset.mjs must export matchExternalResetToEpoch')
  assert.equal(typeof mod.mergeExternalMetadataIntoEpoch, 'function', 'global-reset.mjs must export mergeExternalMetadataIntoEpoch')

  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'
  const sharedStorage = new Map()
  const sharedSecrets = new Map()
  sharedSecrets.set(secretKeyForAccount('acc-b'), makeCredJson({ email: 'acc-b@example.com', subject: 'sub-b', accessToken: 'tok-b' }))
  sharedStorage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-a': { id: 'acc-a', email: 'acc-a@example.com', updatedAt: new Date(nowMs - 10 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, futureReset)] },
      'acc-b': { id: 'acc-b', email: 'acc-b@example.com', updatedAt: new Date(nowMs - 15 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 60, futureReset)] }
    },
    credentialAccountIds: ['acc-b']
  })

  // Worker 1: local-confirm first -> 1 notification; external arrives 3m later -> silently merges metadata, no 2nd notify.
  const orca1 = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: true }, { storage: sharedStorage, secrets: sharedSecrets })
  const makeCtrl = (orca, forecastHandler) =>
    createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      batchStaggerMs: 0,
      listPairedServers: () => [],
      fetchRoster: async () => ({
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        accounts: [
          { id: 'acc-a', email: 'acc-a@example.com', subject: 'sub-a', active: true },
          { id: 'acc-b', email: 'acc-b@example.com', subject: 'sub-b', active: false }
        ]
      }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
      fetchQuotaWithCredential: async () => ({ windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
      fetchGlobalResetFeed: async () => '',
      fetchResetForecastText: forecastHandler,
      loadLedger: () => new Map()
    })

  let externalPayload = ''
  const ctrl1 = makeCtrl(orca1, async (url) => (url.includes('antigravity-resets.com') ? externalPayload : ''))
  await ctrl1.loadConfig()
  await ctrl1.hydrateFromCache()
  await ctrl1.refresh({ reason: 'poll' })
  assert.equal(orca1.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`)).length, 1)

  externalPayload = JSON.stringify({
    latest: {
      id: 'x-2200000000000008000',
      tweetId: '2200000000000008000',
      timestamp: '2026-12-29T12:03:00.000Z',
      models: ['Gemini'],
      url: 'https://x.com/_mohansolo/status/2200000000000008000',
      authorHandle: '@_mohansolo',
      quoteText: 'Official announcement'
    }
  })
  await ctrl1.checkGlobalReset({ force: true, silent: true })
  assert.equal(orca1.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`)).length, 1, 'late external announcement must NOT double-notify')
  const mergedEpoch = sharedStorage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.ok(mergedEpoch?.externalAliases?.includes('2200000000000008000') || mergedEpoch?.tweetId === '2200000000000008000')
  ctrl1.dispose()

  // Worker 2 restarts from same persisted storage -> MUST NOT re-notify.
  const orca2 = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: true }, { storage: sharedStorage, secrets: sharedSecrets })
  const ctrl2 = makeCtrl(orca2, async (url) => (url.includes('antigravity-resets.com') ? externalPayload : ''))
  await ctrl2.loadConfig()
  await ctrl2.hydrateFromCache()
  await ctrl2.checkGlobalReset({ force: true, silent: true })
  assert.equal(orca2.notifications.filter((n) => /全局|重置/.test(`${n.title ?? ''} ${n.body ?? ''}`)).length, 0, 'restarted worker must honor persisted epoch notificationClaimed')
  ctrl2.dispose()
})

test('[Gate 09] decoupled 60s primary feed uses ETag 304 keeping forecast, backs off 1/2/4/8/10m with Retry-After, speeds slow mirrors to 15m, and keeps running when promptLatched', async () => {
  const mod = await import('./global-reset.mjs')
  assert.equal(mod.DEFAULT_PRIMARY_RESET_POLL_MS, 60_000)
  assert.equal(typeof mod.fetchResetFeedConditional, 'function', 'global-reset.mjs must export fetchResetFeedConditional')

  // Conditional request sends If-None-Match and returns notModified on 304.
  let capturedHeaders = null
  const res304 = await mod.fetchResetFeedConditional(mod.DEFAULT_ANTIGRAVITY_RESETS_URL, {
    etag: '"v1-etag"',
    fetch: async (_url, init) => {
      capturedHeaders = init?.headers ?? {}
      return { ok: false, status: 304, headers: { get: () => null }, text: async () => '' }
    }
  })
  assert.equal(capturedHeaders['If-None-Match'] ?? capturedHeaders['if-none-match'], '"v1-etag"')
  assert.equal(res304.status, 304)
  assert.equal(res304.notModified, true)

  // Controller E2E: primary polls every 60s independently of 15m agy, preserves summary on 304,
  // backs off on failure (respecting Retry-After), speeds slow mirrors from 60m to 15m after >=2 failures,
  // continues when promptLatched, and respects persisted nextDueAt across restart.
  let nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const intervals = []
  const reqs = []
  let primaryMode = '200'
  let agyPrompt = false

  const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: true })
  const makeForecastFn = async (url, meta = {}) => {
    reqs.push({ url, at: nowMs, etag: meta?.etag ?? null })
    if (url === mod.DEFAULT_ANTIGRAVITY_RESETS_URL) {
      if (primaryMode === '304') {
        return { status: 304, notModified: true, etag: '"agy-etag"', body: '' }
      }
      if (primaryMode === '429') {
        const err = new Error('HTTP 429')
        err.status = 429
        err.retryAfterMs = 3 * 60_000
        throw err
      }
      return {
        status: 200,
        notModified: false,
        etag: '"agy-etag"',
        body: JSON.stringify({ upcomingReset: { title: 'Forecast check' } })
      }
    }
    if (url === mod.DEFAULT_GEMINI_RESET_FORECAST_URL) {
      return {
        status: 200,
        notModified: false,
        body: JSON.stringify({
          sample: { verified_gaps: 19, median_days: 7.0, mean_days: 11.5 },
          interval_estimate_days: { p25: 2.9, p50: 7.0, p75: 15.8 },
          estimate_window_utc: { p25_date: '2026-12-27', p50_date: '2026-12-31', p75_date: '2027-01-09' }
        })
      }
    }
    return { status: 200, notModified: false, body: JSON.stringify({ freshness: { stale_48h: false } }) }
  }

  const controller = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      intervals.push(handle)
      return handle
    },
    clearInterval: () => {},
    listPairedServers: () => [],
    fetchRoster: async () => ({ activeAccountId: 'acc-a', selectedAccountId: 'acc-a', accounts: [{ id: 'acc-a', email: 'a@example.com', active: true }] }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => {
      if (agyPrompt) return { kind: 'prompt', message: 'interactive prompt' }
      return { kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, '2027-01-03T12:00:00.000Z')] }
    },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: makeForecastFn,
    loadLedger: () => new Map()
  })

  await controller.loadConfig()
  await controller.hydrateFromCache()
  controller.startPolling()
  const primaryTimer = intervals.find((h) => h.ms === 60_000)
  assert.ok(primaryTimer, 'controller must schedule an independent 60s primary reset timer')

  // Tick at +60s with 304 -> summary & intervalStats must be preserved.
  nowMs += 60_000
  primaryMode = '304'
  await primaryTimer.fn()
  const forecastAfter304 = orca.storage.get(STORAGE_CACHE_KEY)?.resetForecast
  assert.equal(forecastAfter304?.intervalStats?.medianDays, 7.0)

  // First 429 failure respects Retry-After (3m); second consecutive failure accelerates Tier-2 slow sources from 60m to 15m.
  nowMs += 60_000
  primaryMode = '429'
  await primaryTimer.fn()
  const primaryState1 = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.feedStates?.[mod.DEFAULT_ANTIGRAVITY_RESETS_URL]
  assert.ok(Date.parse(primaryState1?.nextDueAt ?? '') >= nowMs + 3 * 60_000)

  nowMs += 3 * 60_000
  const callsBeforeSecondFail = reqs.length
  await primaryTimer.fn()
  const primaryState2 = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.feedStates?.[mod.DEFAULT_ANTIGRAVITY_RESETS_URL]
  assert.equal(primaryState2?.consecutiveFailures, 2)
  const slowState = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.feedStates?.[mod.DEFAULT_GEMINI_RESET_STATUS_URL]
  assert.ok(slowState?.nextDueAt && Date.parse(slowState.nextDueAt) <= nowMs + 15 * 60_000 + 1000, 'slow source must accelerate to <=15m when primary fails >=2 times')
  assert.ok(reqs.length >= callsBeforeSecondFail)

  // Persisted nextDueAt prevents immediate re-fetch on worker restart.
  const restartReqs = []
  const restarted = createAgyQuotaController(
    createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: true }, { storage: orca.storage, secrets: orca.secrets }),
    {
      now: () => nowMs + 10_000,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => ({ activeAccountId: 'acc-a', selectedAccountId: 'acc-a', accounts: [{ id: 'acc-a', email: 'a@example.com', active: true }] }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, '2027-01-03T12:00:00.000Z')] }),
      fetchGlobalResetFeed: async () => '',
      fetchResetForecastText: async (url) => {
        restartReqs.push(url)
        return { status: 200, notModified: false, body: '{}' }
      },
      loadLedger: () => new Map()
    }
  )
  await restarted.loadConfig()
  await restarted.hydrateFromCache()
  await restarted.checkGlobalReset({ force: false, silent: true })
  assert.equal(restartReqs.includes(mod.DEFAULT_ANTIGRAVITY_RESETS_URL), false, 'restarted worker must honor persisted nextDueAt')
  restarted.dispose()

  // promptLatched stops agy polling while external HTTP timer keeps running.
  agyPrompt = true
  await controller.refresh({ reason: 'poll' })
  const countBeforeLatched = reqs.length
  nowMs += 10 * 60_000
  primaryMode = '200'
  await primaryTimer.fn()
  assert.ok(reqs.length > countBeforeLatched, 'primary external feed must keep running even when promptLatched')
  controller.dispose()
})

test('[Gate 10] remote viewer skips local coordinator, disabled flag stops HTTP, upcomingReset never clears, >24h old event only anchors, and CLI reset-check preserves resetCoordinator', async () => {
  const mod = await import('./global-reset.mjs')
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')

  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')

  // 0) remote viewer mode does NOT run local resetCoordinator / external HTTP polling.
  {
    let httpCalls = 0
    const orca = createFakeOrca({ globalResetFeedEnabled: true })
    const ctrl = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      hasLocalAgy: async () => false,
      listPairedServers: () => [{ id: 'srv-remote', name: 'Remote', host: 'remote.example.com' }],
      invokeRemoteAction: async () => ({ status: 'ok', accounts: [], activeAccountId: null }),
      fetchGlobalResetFeed: async () => { httpCalls += 1; return '' },
      fetchResetForecastText: async () => { httpCalls += 1; return '' },
      loadLedger: () => new Map()
    })
    await ctrl.loadConfig()
    await ctrl.hydrateFromCache()
    ctrl.startPolling()
    await ctrl.refresh({ reason: 'poll' })
    assert.equal(httpCalls, 0, 'remote viewer must not execute local external HTTP reset polling')
    assert.equal(orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch ?? null, null)
    ctrl.dispose()
  }

  // 1) globalResetFeedEnabled: false stops external HTTP.
  {
    let httpCalls = 0
    const orca = createFakeOrca({ globalResetFeedEnabled: false })
    const ctrl = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => ({ activeAccountId: 'a', selectedAccountId: 'a', accounts: [{ id: 'a', email: 'a@example.com', active: true }] }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, '2027-01-03T12:00:00.000Z')] }),
      fetchGlobalResetFeed: async () => { httpCalls += 1; return '' },
      fetchResetForecastText: async () => { httpCalls += 1; return '' },
      loadLedger: () => new Map()
    })
    await ctrl.loadConfig()
    ctrl.startPolling()
    await ctrl.refresh({ reason: 'poll' })
    assert.equal(httpCalls, 0)
    ctrl.dispose()
  }

  // 2) >24h old unseen historical announcement only records anchor without clearing or notifying.
  {
    const orca = createFakeOrca({ globalResetFeedEnabled: true })
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      accounts: {
        'acc-bak': {
          id: 'acc-bak',
          email: 'bak@example.com',
          updatedAt: '2026-12-25T00:00:00.000Z',
          windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 65, '2027-01-03T12:00:00.000Z')]
        }
      }
    })
    const ctrl = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => ({ activeAccountId: 'acc-bak', selectedAccountId: 'acc-bak', accounts: [{ id: 'acc-bak', email: 'bak@example.com', active: true }] }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 65, '2027-01-03T12:00:00.000Z')] }),
      fetchGlobalResetFeed: async () => '',
      fetchResetForecastText: async (url) =>
        url === mod.DEFAULT_ANTIGRAVITY_RESETS_URL
          ? JSON.stringify({
              latest: {
                id: 'x-2136233307503525904',
                tweetId: '2136233307503525904',
                timestamp: '2026-12-24T22:51:24.000Z', // 4.5 days old (>24h)!
                models: ['Gemini'],
                url: 'https://x.com/_mohansolo/status/2136233307503525904',
                authorHandle: '@_mohansolo',
                quoteText: 'Old historical reset'
              },
              upcomingReset: { title: 'Possible reset soon' }
            })
          : '',
      loadLedger: () => new Map()
    })
    await ctrl.loadConfig()
    await ctrl.hydrateFromCache()
    await ctrl.checkGlobalReset({ force: false, silent: true })
    assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-bak'].windows[0].usedPct, 65, 'old >24h announcement & upcomingReset must NOT clear usage')
    assert.equal(orca.notifications.filter((n) => n.title === 'Gemini 全局额度已重置').length, 0, 'old >24h announcement must NOT pop global reset notification')
    ctrl.dispose()
  }

  // 3) CLI reset-check preserves running resetCoordinator state (single-writer safety).
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-gate10-'))
  try {
    const existingCoordinator = {
      activeEpoch: {
        epochId: 'gr-active-1',
        source: 'local-confirm',
        detectedAt: '2026-12-29T11:55:00.000Z',
        eventAt: '2026-12-29T11:55:00.000Z',
        scope: 'all',
        guid: 'local-confirm-1',
        tweetId: null,
        title: 'Local reset',
        link: null,
        externalAliases: [],
        confirmedByAccountIds: ['acc-a', 'acc-b'],
        notifiedAt: '2026-12-29T11:55:00.000Z',
        notificationClaimed: true,
        firstPassDoneAt: null,
        accounts: {}
      },
      recentEpochs: [],
      confirmState: { negativeRetryByAccountId: {} },
      feedStates: { 'https://antigravity-resets.com/api/v1/status': { etag: '"keep-me"', nextDueAt: '2026-12-29T12:01:00.000Z', consecutiveFailures: 0, lastParsed: null } }
    }
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ globalResetFeedUrl: 'https://resetgemini.com/rss.xml', subscriptionCsvPath: '/tmp/none.csv' }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-a': { id: 'acc-a', email: 'a@example.com', updatedAt: '2026-12-29T11:00:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 50, '2027-01-03T12:00:00.000Z')] }
          },
          resetCoordinator: existingCoordinator
        }
      })
    )
    await runAgyQuotaCli(['reset-check', '--json'], {
      dataDir,
      now: () => nowMs,
      listRoster: async () => ({ activeAccountId: 'acc-a', selectedAccountId: 'acc-a', accounts: [{ id: 'acc-a', email: 'a@example.com', origin: 'orca', active: true }] }),
      fetchFeed: async () =>
        `<rss><channel><item><title>Gemini quota reset (all plans)</title><category>reset</category><guid>resetgemini-2200000000000010000</guid><pubDate>Tue, 29 Dec 2026 11:58:00 GMT</pubDate></item></channel></rss>`,
      restartPlugin: async () => false
    })
    const persisted = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.deepEqual(persisted.resetCoordinator?.activeEpoch?.epochId, 'gr-active-1')
    assert.equal(persisted.resetCoordinator?.feedStates?.['https://antigravity-resets.com/api/v1/status']?.etag, '"keep-me"')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('[Gate 11] 48h expiry probe enforces DST-exact 48h bounds, rejects globalResetAt/bare-updatedAt spoofing, probes initially even in reset-only mode, rechecks every 2h, and kicks blocked', async () => {
  const mod = await import('./global-reset.mjs')
  const { execFileSync } = await import('node:child_process')

  assert.equal(mod.EXPIRY_GRACE_DAYS, 2)
  assert.equal(mod.EXPIRY_PROBE_GRACE_HOURS, 48)
  assert.equal(mod.EXPIRY_PROBE_GRACE_MS, 48 * 3600_000)
  assert.equal(mod.EXPIRY_PROBE_RECHECK_MS, 2 * 3600_000)

  // DST exact 48h check (spring-forward 2026-03-07 and fall-back 2026-10-31 in America/New_York).
  const dstOutput = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict';
       import { accountExpiryBounds } from ${JSON.stringify(join(PLUGIN_DIR, 'global-reset.mjs'))};
       for (const d of ['2026-03-07', '2026-10-31']) {
         const b = accountExpiryBounds({ expiresAt: d, autoRenew: false });
         assert.equal(b.hardDeathMs - b.nominalEndMs, 48 * 3600_000, d);
       }`
    ],
    { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' }
  )
  assert.equal(dstOutput, '')

  // Projection (globalResetAt) or bare updatedAt > nominalEndMs without expiryProbe MUST NOT verify probe!
  const endOfDay23 = new Date(2026, 11, 23, 23, 59, 59, 999).getTime()
  const nowMs = new Date(2026, 11, 24, 12, 0, 0).getTime()
  const spoofedAccount = {
    id: 'acc-spoof',
    email: 'spoof@example.com',
    expiresAt: '2026-12-23',
    autoRenew: false,
    updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, '2026-12-30T00:00:00.000Z', { globalResetAt: new Date(nowMs - 5 * 60_000).toISOString() })]
  }
  assert.equal(
    mod.isAccountExpiryProbeVerified(spoofedAccount, nowMs),
    false,
    'bare updatedAt or globalResetAt projection without real expiryProbe MUST NOT satisfy isAccountExpiryProbeVerified'
  )

  // Changed expiresAt invalidates stale expiryProbe.nominalEndMs; mismatched identity invalidates probe.
  assert.equal(
    mod.isAccountExpiryProbeVerified(
      {
        ...spoofedAccount,
        expiresAt: '2026-12-24',
        expiryProbe: { probedAt: new Date(nowMs - 5 * 60_000).toISOString(), nominalEndMs: endOfDay23, status: 'alive', identity: 'spoof@example.com' }
      },
      new Date(2026, 11, 25, 12, 0, 0).getTime()
    ),
    false
  )
  assert.equal(
    mod.isAccountExpiryProbeVerified(
      {
        ...spoofedAccount,
        expiryProbe: { probedAt: new Date(nowMs - 5 * 60_000).toISOString(), nominalEndMs: endOfDay23, status: 'alive', identity: 'other@example.com' }
      },
      nowMs
    ),
    false
  )

  // Controller E2E: initial probe runs even in reset-only mode; alive rechecks every 2h; blocked kicks out immediately.
  let ctrlNowMs = new Date(2026, 11, 24, 12, 0, 0).getTime()
  const probeReasons = []
  let probeReturn = 'alive'
  const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: false })
  orca.secrets.set(secretKeyForAccount('acc-grace'), makeCredJson({ email: 'grace@example.com', subject: 'sub-grace', accessToken: 'tok-grace' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': { id: 'acc-active', email: 'active@example.com', updatedAt: new Date(ctrlNowMs - 5 * 60_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, '2026-12-30T00:00:00.000Z')] },
      'acc-grace': { id: 'acc-grace', email: 'grace@example.com', updatedAt: new Date(endOfDay23 - 3600_000).toISOString(), windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, '2026-12-30T00:00:00.000Z')] }
    },
    credentialAccountIds: ['acc-grace']
  })
  const ctrl = createAgyQuotaController(orca, {
    now: () => ctrlNowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-grace', email: 'grace@example.com', subject: 'sub-grace', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, '2026-12-30T00:00:00.000Z')] }),
    fetchQuotaWithCredential: async () => {
      probeReasons.push(ctrlNowMs)
      if (probeReturn === 'blocked') {
        const err = new Error('service disabled')
        err.kind = 'tos_disabled'
        throw err
      }
      return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, '2026-12-30T00:00:00.000Z')] }
    },
    loadLedger: () => new Map([['grace@example.com', { expiresAt: '2026-12-23', autoRenew: false }]]),
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async () => ''
  })
  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()
  await ctrl.refresh({ reason: 'poll' })
  assert.equal(probeReasons.length, 1, 'unverified 48h grace account must trigger expiry_grace_initial_probe on poll')
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-grace'].expiryProbe?.status, 'alive')

  ctrlNowMs += 60 * 60_000 // +1h (<2h) -> no recheck yet
  await ctrl.refresh({ reason: 'poll' })
  assert.equal(probeReasons.length, 1)

  ctrlNowMs += 60 * 60_000 // +2h -> expiry_grace_recheck fires; returns blocked -> status='blocked'
  probeReturn = 'blocked'
  await ctrl.refresh({ reason: 'poll' })
  assert.equal(probeReasons.length, 2)
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-grace'].expiryProbe?.status, 'blocked')
  ctrl.dispose()
})

test('[Gate 12] verified 48h grace account preempts healthy active immediately (bypassing 2h margin and 8% buffer), guards dual-grace/manual-lock/thresholds, and rescues past-48h active', async () => {
  const { evaluateProactiveSwitch, selectBestSwitchCandidate } = await import('./global-reset.mjs')
  const nowMs = new Date(2026, 11, 24, 12, 0, 0).getTime()
  const endOfDay23 = new Date(2026, 11, 23, 23, 59, 59, 999).getTime()

  const healthyActive = {
    id: 'acc-active',
    email: 'active@example.com',
    origin: 'orca',
    active: true,
    inSwitchPool: true,
    updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, new Date(nowMs + 1 * 3600_000).toISOString())]
  }
  const verifiedGrace94 = {
    id: 'acc-grace',
    email: 'grace@example.com',
    origin: 'orca',
    active: false,
    inSwitchPool: true,
    expiresAt: '2026-12-23',
    autoRenew: false,
    updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
    expiryProbe: {
      probedAt: new Date(nowMs - 5 * 60_000).toISOString(),
      nominalEndMs: endOfDay23,
      status: 'alive',
      identity: 'grace@example.com'
    },
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 94, new Date(nowMs + 5 * 86_400_000).toISOString())]
  }

  // Verified 48h grace account at 94% used (inside 98% threshold, OUTSIDE 90% proactive 8% buffer) MUST preempt immediately!
  const preempt = evaluateProactiveSwitch({
    activeAccount: healthyActive,
    accounts: [healthyActive, verifiedGrace94],
    maxUsedPct: 98,
    nowMs
  })
  assert.equal(preempt.shouldSwitch, true, 'verified 48h account at 94% must bypass 8% proactive buffer and 2h due margin')
  assert.equal(preempt.reason, 'expiry_grace_alive')
  assert.equal(preempt.candidate?.id, 'acc-grace')

  // Dual-grace guard: when active is ALSO inside 48h probe window, do NOT preempt (no ping-pong).
  const activeInGrace = {
    ...healthyActive,
    expiresAt: '2026-12-23',
    autoRenew: false,
    expiryProbe: {
      probedAt: new Date(nowMs - 5 * 60_000).toISOString(),
      nominalEndMs: endOfDay23,
      status: 'alive',
      identity: 'active@example.com'
    }
  }
  assert.equal(
    evaluateProactiveSwitch({
      activeAccount: activeInGrace,
      accounts: [activeInGrace, verifiedGrace94],
      maxUsedPct: 98,
      nowMs
    }).shouldSwitch,
    false
  )

  // Manual lock guard.
  assert.equal(
    evaluateProactiveSwitch({
      activeAccount: healthyActive,
      accounts: [healthyActive, verifiedGrace94],
      maxUsedPct: 98,
      nowMs,
      manualLockActive: true
    }).shouldSwitch,
    false
  )

  // Candidate at threshold (98%) or Tier 1 (5h >= 90%) MUST NOT preempt.
  assert.equal(
    evaluateProactiveSwitch({
      activeAccount: healthyActive,
      accounts: [
        healthyActive,
        { ...verifiedGrace94, windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 98, new Date(nowMs + 5 * 86_400_000).toISOString())] }
      ],
      maxUsedPct: 98,
      nowMs
    }).shouldSwitch,
    false
  )
  assert.equal(
    evaluateProactiveSwitch({
      activeAccount: healthyActive,
      accounts: [
        healthyActive,
        {
          ...verifiedGrace94,
          windows: [
            makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, new Date(nowMs + 5 * 86_400_000).toISOString()),
            makeGateWindow('gemini-5h', 'Gemini', '5h', 90, new Date(nowMs + 2 * 3600_000).toISOString())
          ]
        }
      ],
      maxUsedPct: 98,
      nowMs
    }).shouldSwitch,
    false
  )

  // Active past 48h hard expiry -> passive rescue selects healthy non-expired candidate.
  const hardExpiredActive = { ...healthyActive, expiresAt: '2026-12-21', autoRenew: false }
  const healthyBackup = {
    id: 'acc-healthy',
    email: 'healthy@example.com',
    origin: 'orca',
    active: false,
    inSwitchPool: true,
    updatedAt: new Date(nowMs - 5 * 60_000).toISOString(),
    windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, new Date(nowMs + 5 * 86_400_000).toISOString())]
  }
  const rescue = selectBestSwitchCandidate([hardExpiredActive, healthyBackup], {
    nowMs,
    maxUsedPct: 98,
    currentAccountId: hardExpiredActive.id
  })
  assert.equal(rescue.candidate?.id, 'acc-healthy')
})

test('[Fix 1] fetchResetFeedConditional parses HTTP proxy tunnel headers (200 Connection established), 304, 200+etag+body, 429+retry-after, and 302 redirect chains', async () => {
  const { fetchResetFeedConditional, DEFAULT_ANTIGRAVITY_RESETS_URL } = await import('./global-reset.mjs')
  const makeMockExec = (rawStdout) => (_cmd, _args, _opts, cb) => cb(null, rawStdout, '')

  // 1) Proxy tunnel + HTTP/2 304 Not Modified
  const r304 = await fetchResetFeedConditional(DEFAULT_ANTIGRAVITY_RESETS_URL, {
    etag: '"old-etag"',
    exec: makeMockExec('HTTP/1.1 200 Connection established\r\nProxy-Agent: test\r\n\r\nHTTP/2 304\r\netag: "new-etag"\r\n\r\n')
  })
  assert.equal(r304.status, 304)
  assert.equal(r304.notModified, true)
  assert.equal(r304.etag, '"new-etag"')
  assert.equal(r304.body, '')

  // 2) Proxy tunnel + HTTP/2 200 with etag and clean JSON body
  const r200 = await fetchResetFeedConditional(DEFAULT_ANTIGRAVITY_RESETS_URL, {
    exec: makeMockExec('HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 200\r\netag: "v2"\r\ncontent-type: application/json\r\n\r\n{"ok":true,"n":42}')
  })
  assert.equal(r200.status, 200)
  assert.equal(r200.notModified, false)
  assert.equal(r200.etag, '"v2"')
  assert.equal(r200.body, '{"ok":true,"n":42}')

  // 3) Proxy tunnel + 302 redirect + second tunnel + HTTP/2 200
  const rRedirect = await fetchResetFeedConditional(DEFAULT_ANTIGRAVITY_RESETS_URL, {
    exec: makeMockExec(
      'HTTP/1.1 200 Connection established\r\n\r\n' +
        'HTTP/1.1 302 Found\r\nLocation: https://antigravity-resets.com/api/v1/status?v=2\r\n\r\n' +
        'HTTP/1.1 200 Connection established\r\n\r\n' +
        'HTTP/2 200\r\netag: "redir-etag"\r\n\r\n{"redirected":true}'
    )
  })
  assert.equal(rRedirect.status, 200)
  assert.equal(rRedirect.notModified, false)
  assert.equal(rRedirect.etag, '"redir-etag"')
  assert.equal(rRedirect.body, '{"redirected":true}')

  // 4) Proxy tunnel + HTTP/2 429 with retry-after: 120
  await assert.rejects(
    () =>
      fetchResetFeedConditional(DEFAULT_ANTIGRAVITY_RESETS_URL, {
        nowMs: Date.parse('2026-12-29T12:00:00.000Z'),
        exec: makeMockExec('HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 429\r\nretry-after: 120\r\n\r\ntoo many requests')
      }),
    (err) => err.kind === 'reset_feed_error' && err.status === 429 && err.retryAfterMs === 120_000
  )
})

test('[Fix 2] failed live/sandbox reconcile never marks projected 0% as reconciled, keeps pendingVerify blocking switches, and preserves propagation_recheck attempts on transient errors', async () => {
  let nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'
  const switched = []
  const orca = createFakeOrca({ autoSwitchEnabled: true, globalResetFeedEnabled: true })
  orca.secrets.set(secretKeyForAccount('acc-bak'), makeCredJson({ email: 'bak@example.com', subject: 'sub-bak', accessToken: 'tok-bak' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': {
        id: 'acc-active',
        email: 'active@example.com',
        updatedAt: '2026-12-29T11:30:00.000Z',
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 99, futureReset)]
      },
      'acc-bak': {
        id: 'acc-bak',
        email: 'bak@example.com',
        updatedAt: '2026-12-29T11:30:00.000Z',
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, '2026-12-31T12:00:00.000Z')]
      }
    },
    credentialAccountIds: ['acc-bak'],
    autoSwitchPanelOverride: true
  })

  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => {
      const err = new Error('network timeout')
      err.kind = 'fetch_error'
      throw err
    },
    fetchQuotaWithCredential: async () => {
      const err = new Error('ETIMEDOUT')
      err.kind = 'fetch_error'
      throw err
    },
    selectOrcaAccount: async (id) => { switched.push(id) },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async (url) =>
      url.includes('antigravity-resets.com')
        ? JSON.stringify({
            latest: {
              id: 'x-2200000000000009001',
              tweetId: '2200000000000009001',
              timestamp: '2026-12-29T11:59:00.000Z',
              models: ['Gemini'],
              url: 'https://x.com/_mohansolo/status/2200000000000009001',
              authorHandle: '@_mohansolo',
              quoteText: 'Reset!'
            }
          })
        : '',
    loadLedger: () => new Map()
  })

  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()
  await ctrl.checkGlobalReset({ force: true, silent: true })

  const epoch = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.equal(epoch.accounts['acc-active'].state, 'failed', 'failed live reconcile must NOT be reconciled')
  assert.equal(epoch.accounts['acc-bak'].state, 'failed', 'failed sandbox reconcile must NOT be reconciled')
  const stateAfter = ctrl.getPublicState()
  const activeView = stateAfter.accounts.find((a) => a.id === 'acc-active')
  const bakView = stateAfter.accounts.find((a) => a.id === 'acc-bak')
  assert.equal(activeView?.pendingVerify, true, 'failed acc-active must stay pendingVerify')
  assert.equal(bakView?.pendingVerify, true, 'failed acc-bak must stay pendingVerify')
  assert.deepEqual(switched, [], 'failed reconcile must block auto-switching onto projected 0%')
  ctrl.dispose()

  // Part B: propagation_recheck遇网络瞬态错不白耗attempts
  const orca2 = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: false })
  orca2.secrets.set(secretKeyForAccount('acc-bak'), makeCredJson({ email: 'bak@example.com', subject: 'sub-bak', accessToken: 'tok-bak' }))
  orca2.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': { id: 'acc-active', email: 'active@example.com', updatedAt: '2026-12-29T11:59:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] },
      'acc-bak': { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', updatedAt: '2026-12-29T12:00:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 45, futureReset)] }
    },
    credentialAccountIds: ['acc-bak'],
    resetCoordinator: {
      activeEpoch: {
        epochId: 'gr-recheck-1',
        source: 'external',
        detectedAt: '2026-12-29T12:00:00.000Z',
        eventAt: '2026-12-29T11:59:00.000Z',
        scope: 'all',
        guid: 'antigravity-resets-2200000000000009002',
        tweetId: '2200000000000009002',
        title: 'Reset',
        link: null,
        externalAliases: [],
        confirmedByAccountIds: [],
        notifiedAt: '2026-12-29T12:00:00.000Z',
        notificationClaimed: true,
        firstPassDoneAt: '2026-12-29T12:00:10.000Z',
        accounts: {
          'acc-active': { state: 'reconciled', attempts: 1, nextRetryAt: null, lastCheckedAt: '2026-12-29T12:00:05.000Z', observedUsedPct: 0, note: null },
          'acc-bak': { state: 'propagation_recheck', attempts: 1, nextRetryAt: '2026-12-29T12:05:00.000Z', lastCheckedAt: '2026-12-29T12:00:05.000Z', observedUsedPct: 45, note: 'suspected_propagation_delay' }
        }
      },
      recentEpochs: [],
      confirmState: { negativeRetryByAccountId: {} },
      feedStates: {}
    }
  })
  nowMs = Date.parse('2026-12-29T12:06:00.000Z')
  const ctrl2 = createAgyQuotaController(orca2, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
    fetchQuotaWithCredential: async () => {
      const err = new Error('network timeout')
      err.kind = 'fetch_error'
      throw err
    },
    loadLedger: () => new Map()
  })
  await ctrl2.loadConfig()
  await ctrl2.hydrateFromCache()
  await ctrl2.refresh({ reason: 'poll' })
  const bakEpoch = orca2.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch?.accounts?.['acc-bak']
  assert.equal(bakEpoch.state, 'propagation_recheck', 'transient error must keep propagation_recheck')
  assert.equal(bakEpoch.attempts, 1, 'transient error must NOT burn propagation_recheck attempts')
  assert.ok(Date.parse(bakEpoch.nextRetryAt) > nowMs, 'transient error must defer nextRetryAt')
  ctrl2.dispose()
})

test('[Fix 3] restarted worker automatically resumes unfinished activeEpoch pending accounts and fills firstPassDoneAt', async () => {
  const nowMs = Date.parse('2026-12-29T12:10:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'
  let bakProbeCalls = 0
  const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: false })
  orca.secrets.set(secretKeyForAccount('acc-bak'), makeCredJson({ email: 'bak@example.com', subject: 'sub-bak', accessToken: 'tok-bak' }))
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': { id: 'acc-active', email: 'active@example.com', updatedAt: '2026-12-29T12:01:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] },
      'acc-bak': { id: 'acc-bak', email: 'bak@example.com', updatedAt: '2026-12-29T11:30:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
    },
    credentialAccountIds: ['acc-bak'],
    resetCoordinator: {
      activeEpoch: {
        epochId: 'gr-restart-resume-1',
        source: 'external',
        detectedAt: '2026-12-29T12:00:00.000Z',
        eventAt: '2026-12-29T11:59:00.000Z',
        scope: 'all',
        guid: 'antigravity-resets-2200000000000009003',
        tweetId: '2200000000000009003',
        title: 'Reset before restart',
        link: null,
        externalAliases: [],
        confirmedByAccountIds: [],
        notifiedAt: '2026-12-29T12:00:00.000Z',
        notificationClaimed: true,
        firstPassDoneAt: null,
        accounts: {
          'acc-active': { state: 'reconciled', attempts: 1, nextRetryAt: null, lastCheckedAt: '2026-12-29T12:01:00.000Z', observedUsedPct: 0, note: null },
          'acc-bak': { state: 'pending', attempts: 0, nextRetryAt: null, lastCheckedAt: null, observedUsedPct: null, note: null }
        }
      },
      recentEpochs: [],
      confirmState: { negativeRetryByAccountId: {} },
      feedStates: {}
    }
  })

  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [
        { id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true },
        { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', active: false }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
    fetchQuotaWithCredential: async () => {
      bakProbeCalls += 1
      return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
    },
    loadLedger: () => new Map()
  })

  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()
  await ctrl.refresh({ reason: 'startup' })

  const epoch = orca.storage.get(STORAGE_CACHE_KEY)?.resetCoordinator?.activeEpoch
  assert.equal(bakProbeCalls, 1, 'restarted worker must resume pending sandbox reconcile for acc-bak')
  assert.equal(epoch.accounts['acc-bak'].state, 'reconciled')
  assert.ok(epoch.firstPassDoneAt, 'firstPassDoneAt must be filled after resumed pass completes')
  assert.equal(orca.notifications.filter((n) => n.title === 'Gemini 全局额度已重置').length, 0, 'already-claimed epoch must not re-notify')
  ctrl.dispose()
})

test('[Fix 4] slow pre-epoch runRefresh response (80%) is discarded and never overwrites reconciled 0% cache or state.windows', async () => {
  let nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'
  const slowFetchDeferred = makeGateDeferred()
  let quotaCalls = 0
  const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: true })
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-active': {
        id: 'acc-active',
        email: 'active@example.com',
        updatedAt: '2026-12-29T11:50:00.000Z',
        windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, futureReset)]
      }
    }
  })

  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-active',
      selectedAccountId: 'acc-active',
      accounts: [{ id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true }]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => {
      quotaCalls += 1
      if (quotaCalls === 1) {
        await slowFetchDeferred.promise
        return { kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 80, futureReset)] }
      }
      return { kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
    },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async (url) =>
      url.includes('antigravity-resets.com')
        ? JSON.stringify({
            latest: {
              id: 'x-2200000000000009004',
              tweetId: '2200000000000009004',
              timestamp: '2026-12-29T12:01:00.000Z',
              models: ['Gemini'],
              url: 'https://x.com/_mohansolo/status/2200000000000009004',
              authorHandle: '@_mohansolo',
              quoteText: 'Reset mid-refresh!'
            }
          })
        : '',
    loadLedger: () => new Map()
  })

  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()

  // Start slow live runRefresh at 12:00:00 (before epoch).
  const slowRefresh = ctrl.refresh({ reason: 'poll' })
  await new Promise((r) => setImmediate(r))
  assert.equal(quotaCalls, 1)

  // At 12:02:00 global reset confirms and reconciles acc-active to 0%.
  nowMs = Date.parse('2026-12-29T12:02:00.000Z')
  await ctrl.checkGlobalReset({ force: true, silent: true })
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-active'].windows[0].usedPct, 0)
  assert.equal(ctrl.getPublicState().windows[0].usedPct, 0)

  // Now the pre-epoch slow runRefresh resolves with stale 80%.
  nowMs = Date.parse('2026-12-29T12:03:00.000Z')
  slowFetchDeferred.resolve()
  await slowRefresh

  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-active'].windows[0].usedPct, 0, 'pre-epoch 80% must NOT overwrite reconciled 0% in cache')
  assert.equal(ctrl.getPublicState().windows[0].usedPct, 0, 'pre-epoch 80% must NOT overwrite reconciled 0% in state.windows')
  ctrl.dispose()
})

test('[Fix 5] live runRefresh does not record expiryProbe: alive when fetchRoster fails or active identity is unknown', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'

  // Case A: fetchRoster throws (rosterBeforeLive === false)
  {
    let rosterCalls = 0
    const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: false })
    orca.storage.set(STORAGE_CACHE_KEY, {
      version: 1,
      accounts: {
        'acc-active': {
          id: 'acc-active',
          email: 'active@example.com',
          updatedAt: '2026-12-29T11:00:00.000Z',
          windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, futureReset)],
          expiryProbe: null
        }
      }
    })
    const ctrl = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => {
        rosterCalls += 1
        if (rosterCalls === 1) {
          return {
            activeAccountId: 'acc-active',
            selectedAccountId: 'acc-active',
            accounts: [{ id: 'acc-active', email: 'active@example.com', subject: 'sub-active', active: true }]
          }
        }
        throw new Error('roster ipc failed')
      },
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 25, futureReset)] }),
      loadLedger: () => new Map([['active@example.com', { expiresAt: '2026-12-28', autoRenew: false }]])
    })
    await ctrl.loadConfig()
    await ctrl.hydrateFromCache()
    await ctrl.refresh({ reason: 'manual' })
    assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-active'].expiryProbe ?? null, null, 'failed fetchRoster must NOT write expiryProbe: alive')
    ctrl.dispose()
  }

  // Case B: roster returns active account with empty email and empty subject
  {
    const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: false })
    const ctrl = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      listPairedServers: () => [],
      fetchRoster: async () => ({
        activeAccountId: 'acc-unknown',
        selectedAccountId: 'acc-unknown',
        accounts: [{ id: 'acc-unknown', label: 'Unknown', email: null, subject: null, active: true }]
      }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 25, futureReset)] }),
      loadLedger: () => new Map()
    })
    await ctrl.loadConfig()
    await ctrl.hydrateFromCache()
    await ctrl.refresh({ reason: 'manual' })
    assert.equal(orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-unknown'].expiryProbe ?? null, null, 'unknown identity account must NOT write expiryProbe: alive')
    ctrl.dispose()
  }
})

test('[Fix 6] cli switch-next preserves activeEpoch, reset-check skips >24h old events, and new reset staged by CLI is still notified once and reconciled by worker', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z')
  const futureReset = '2027-01-03T12:00:00.000Z'

  // 1) switch-next preserves existing activeEpoch & feedStates without overwriting resetCoordinator
  const dataDir1 = mkdtempSync(join(tmpdir(), 'agy-quota-fix6-switch-'))
  try {
    const existingCoordinator = {
      activeEpoch: {
        epochId: 'gr-keep-switch-1',
        source: 'local-confirm',
        detectedAt: '2026-12-29T11:55:00.000Z',
        eventAt: '2026-12-29T11:55:00.000Z',
        scope: 'all',
        guid: 'local-confirm-keep',
        tweetId: null,
        title: 'Keep me',
        link: null,
        externalAliases: [],
        confirmedByAccountIds: ['acc-main'],
        notifiedAt: '2026-12-29T11:55:00.000Z',
        notificationClaimed: true,
        firstPassDoneAt: '2026-12-29T11:56:00.000Z',
        accounts: {
          'acc-bak': { state: 'reconciled', attempts: 1, nextRetryAt: null, lastCheckedAt: '2026-12-29T11:56:00.000Z', observedUsedPct: 0, note: null }
        }
      },
      recentEpochs: [],
      confirmState: { negativeRetryByAccountId: {} },
      feedStates: { 'https://antigravity-resets.com/api/v1/status': { etag: '"keep-switch"', nextDueAt: null, consecutiveFailures: 0, lastParsed: null } }
    }
    writeFileSync(join(dataDir1, 'settings.json'), JSON.stringify({ globalResetFeedUrl: 'https://resetgemini.com/rss.xml', subscriptionCsvPath: '/tmp/none.csv' }))
    writeFileSync(
      join(dataDir1, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-main': { id: 'acc-main', email: 'main@example.com', updatedAt: '2026-12-29T11:50:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 99, futureReset)] },
            'acc-bak': { id: 'acc-bak', email: 'bak@example.com', updatedAt: '2026-12-29T11:56:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 5, futureReset)] }
          },
          resetCoordinator: existingCoordinator
        }
      })
    )
    const freshRss = `<rss><channel><item><title>Gemini quota reset (all plans)</title><category>reset</category><guid>resetgemini-2200000000000009010</guid><pubDate>Tue, 29 Dec 2026 11:59:00 GMT</pubDate></item></channel></rss>`
    let activeFix6Id = 'acc-main'
    const res = await runAgyQuotaCli(['switch-next', '--json'], {
      dataDir: dataDir1,
      now: () => nowMs,
      listRoster: async () => ({
        activeAccountId: activeFix6Id,
        selectedAccountId: activeFix6Id,
        currentAccount: {
          email: activeFix6Id === 'acc-main' ? 'main@example.com' : 'bak@example.com',
          subject: null,
          identityKnown: true,
          unread: false
        },
        accounts: [
          { id: 'acc-main', email: 'main@example.com', origin: 'orca', active: activeFix6Id === 'acc-main' },
          { id: 'acc-bak', email: 'bak@example.com', origin: 'orca', active: activeFix6Id === 'acc-bak' }
        ]
      }),
      fetchFeed: async () => freshRss,
      selectAccount: async (id) => {
        activeFix6Id = id
      },
      readQuota: async () => ({ windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 5, futureReset)] }),
      restartPlugin: async () => false
    })
    assert.equal(res.exitCode, 0)
    assert.equal(res.payload.resetApplied, false, 'switch-next must defer reset when activeEpoch exists')
    const saved = JSON.parse(readFileSync(join(dataDir1, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(saved.resetCoordinator?.activeEpoch?.epochId, 'gr-keep-switch-1')
    assert.equal(saved.resetCoordinator?.feedStates?.['https://antigravity-resets.com/api/v1/status']?.etag, '"keep-switch"')
    assert.equal(saved.accounts['acc-bak'].windows[0].usedPct, 5, 'switch-next must not wipe reconciled 5% under activeEpoch')
  } finally {
    rmSync(dataDir1, { recursive: true, force: true })
  }

  // 2) reset-check ignores >24h old event; stages fresh event without claiming notification so worker notifies once and reconciles
  const dataDir2 = mkdtempSync(join(tmpdir(), 'agy-quota-fix6-reset-'))
  try {
    writeFileSync(join(dataDir2, 'settings.json'), JSON.stringify({ globalResetFeedUrl: 'https://resetgemini.com/rss.xml', subscriptionCsvPath: '/tmp/none.csv' }))
    writeFileSync(
      join(dataDir2, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-main': { id: 'acc-main', email: 'main@example.com', updatedAt: '2026-12-28T00:00:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 70, futureReset)] },
            'acc-bak': { id: 'acc-bak', email: 'bak@example.com', updatedAt: '2026-12-28T00:00:00.000Z', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 60, futureReset)] }
          },
          credentialAccountIds: ['acc-bak']
        }
      })
    )
    const oldRss = `<rss><channel><item><title>Old Gemini quota reset</title><category>reset</category><guid>resetgemini-2200000000000009020</guid><pubDate>Sat, 26 Dec 2026 00:00:00 GMT</pubDate></item></channel></rss>`
    const oldRes = await runAgyQuotaCli(['reset-check', '--json'], {
      dataDir: dataDir2,
      now: () => nowMs,
      listRoster: async () => ({
        activeAccountId: 'acc-main',
        selectedAccountId: 'acc-main',
        accounts: [
          { id: 'acc-main', email: 'main@example.com', subject: 'sub-main', origin: 'orca', active: true },
          { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', origin: 'orca', active: false }
        ]
      }),
      fetchFeed: async () => oldRss,
      restartPlugin: async () => false
    })
    assert.equal(oldRes.payload.applied, false)
    assert.equal(oldRes.payload.stale, true)
    assert.equal(JSON.parse(readFileSync(join(dataDir2, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY].accounts['acc-main'].windows[0].usedPct, 70)

    const freshRss = `<rss><channel><item><title>Fresh Gemini quota reset</title><category>reset</category><guid>resetgemini-2200000000000009021</guid><pubDate>Tue, 29 Dec 2026 11:50:00 GMT</pubDate></item></channel></rss>`
    const freshRes = await runAgyQuotaCli(['reset-check', '--json'], {
      dataDir: dataDir2,
      now: () => nowMs,
      listRoster: async () => ({
        activeAccountId: 'acc-main',
        selectedAccountId: 'acc-main',
        accounts: [
          { id: 'acc-main', email: 'main@example.com', subject: 'sub-main', origin: 'orca', active: true },
          { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', origin: 'orca', active: false }
        ]
      }),
      fetchFeed: async () => freshRss,
      restartPlugin: async () => false
    })
    assert.equal(freshRes.payload.applied, true)
    const staged = JSON.parse(readFileSync(join(dataDir2, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(staged.resetCoordinator?.activeEpoch?.notificationClaimed, false, 'CLI must leave notificationClaimed=false for worker')
    assert.equal(staged.resetCoordinator?.activeEpoch?.firstPassDoneAt, null)

    // Worker wakes up with CLI-staged storage and sees the same feed -> MUST notify exactly once & reconcile acc-bak!
    let bakReconciled = 0
    const orca = createFakeOrca({ autoSwitchEnabled: false, globalResetFeedEnabled: true })
    orca.secrets.set(secretKeyForAccount('acc-bak'), makeCredJson({ email: 'bak@example.com', subject: 'sub-bak', accessToken: 'tok-bak' }))
    orca.storage.set(STORAGE_CACHE_KEY, staged)
    const ctrl = createAgyQuotaController(orca, {
      now: () => nowMs,
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
      batchStaggerMs: 0,
      listPairedServers: () => [],
      fetchRoster: async () => ({
        activeAccountId: 'acc-main',
        selectedAccountId: 'acc-main',
        accounts: [
          { id: 'acc-main', email: 'main@example.com', subject: 'sub-main', active: true },
          { id: 'acc-bak', email: 'bak@example.com', subject: 'sub-bak', active: false }
        ]
      }),
      fetchPausedAccountIds: async () => [],
      fetchQuota: async () => ({ kind: 'ok', windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }),
      fetchQuotaWithCredential: async () => {
        bakReconciled += 1
        return { windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 0, futureReset)] }
      },
      fetchGlobalResetFeed: async () => freshRss,
      fetchResetForecastText: async () => '',
      loadLedger: () => new Map()
    })
    await ctrl.loadConfig()
    await ctrl.hydrateFromCache()
    await ctrl.checkGlobalReset({ force: true, silent: true })
    await ctrl.refresh({ reason: 'startup' })
    assert.equal(orca.notifications.filter((n) => n.title === 'Gemini 全局额度已重置').length, 1, 'worker must emit exactly 1 notification for CLI-staged epoch')
    assert.equal(bakReconciled, 1, 'worker must reconcile acc-bak once')
    assert.equal(orca.storage.get(STORAGE_CACHE_KEY).resetCoordinator.activeEpoch.accounts['acc-bak'].state, 'reconciled')
    assert.ok(orca.storage.get(STORAGE_CACHE_KEY).resetCoordinator.activeEpoch.firstPassDoneAt)
    ctrl.dispose()
  } finally {
    rmSync(dataDir2, { recursive: true, force: true })
  }
})

test('v1.8.1 static & runtime gate: cli.mjs never calls orca plugin restart across any subcommand', async () => {
  const cliSource = readFileSync(join(PLUGIN_DIR, 'cli.mjs'), 'utf8')
  assert.doesNotMatch(
    cliSource,
    /['"`]restart['"`]/,
    'cli.mjs must never invoke `orca plugin restart`, which stops the worker and leaves it idle'
  )
  assert.doesNotMatch(cliSource, /defaultRestartPlugin/, 'defaultRestartPlugin must stay removed from cli.mjs')

  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-v181-no-restart-'))
  try {
    const nowMs = Date.parse('2026-12-29T07:25:00.000Z')
    const futureReset = '2027-01-05T07:25:00.000Z'
    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({ globalResetFeedUrl: 'https://resetgemini.com/rss.xml', subscriptionCsvPath: '/tmp/none.csv' })
    )
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-1': {
              id: 'acc-1',
              email: 'a1@example.com',
              updatedAt: '2026-12-29T07:20:00.000Z',
              windows: [makeGateWindow('gemini-5h', 'Gemini', '5h', 40, '2026-12-29T10:00:00.000Z')],
              expiryProbe: { probedAt: '2026-12-29T07:20:00.000Z', nominalEndMs: 1799683199999, status: 'alive', identity: 'a1@example.com', errorKind: null }
            },
            'acc-2': {
              id: 'acc-2',
              email: 'a2@example.com',
              updatedAt: '2026-12-29T07:20:00.000Z',
              windows: [makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 5, futureReset)]
            }
          }
        }
      })
    )
    let activeId = 'acc-1'
    let restartCalls = 0
    const deps = {
      dataDir,
      now: () => nowMs,
      listRoster: async () => ({
        activeAccountId: activeId,
        selectedAccountId: activeId,
        accounts: [
          { id: 'acc-1', email: 'a1@example.com', subject: 'sub-1', origin: 'orca', active: activeId === 'acc-1' },
          { id: 'acc-2', email: 'a2@example.com', subject: 'sub-2', origin: 'orca', active: activeId === 'acc-2' }
        ]
      }),
      selectAccount: async (id) => {
        activeId = id
      },
      readQuota: async () => ({
        windows: [
          makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 12, futureReset),
          makeGateWindow('gemini-5h', 'Gemini', '5h', 45, '2026-12-29T10:00:00.000Z')
        ]
      }),
      fetchFeed: async () =>
        `<rss><channel><item><title>Gemini reset</title><category>reset</category><guid>reset-v181-1</guid><pubDate>Tue, 29 Dec 2026 07:24:00 GMT</pubDate></item></channel></rss>`,
      restartPlugin: async () => {
        restartCalls += 1
        return true
      }
    }

    const stLive = await runAgyQuotaCli(['status', '--live', '--json'], deps)
    assert.equal(stLive.exitCode, 0)
    const afterLive = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(afterLive.accounts['acc-1'].expiryProbe.probedAt, '2026-12-29T07:25:00.000Z')
    assert.equal(afterLive.accounts['acc-1'].expiryProbe.nominalEndMs, null)

    const ref = await runAgyQuotaCli(['refresh', '--json'], deps)
    assert.equal(ref.exitCode, 0)
    assert.equal(ref.payload.restartedPlugin, false)
    assert.equal(ref.payload.syncedVia, 'live_storage_watch')

    const rc = await runAgyQuotaCli(['reset-check', '--json'], deps)
    assert.equal(rc.exitCode, 0)
    assert.equal(rc.payload.applied, true)
    assert.equal(rc.payload.restartedPlugin, false)
    assert.equal(rc.payload.syncedVia, 'live_storage_watch')

    const sw = await runAgyQuotaCli(['switch', 'acc-2', '--json'], deps)
    assert.equal(sw.exitCode, 0)
    assert.equal(sw.payload.switched, true)
    assert.equal(sw.payload.restartedPlugin, false)
    assert.equal(sw.payload.syncedVia, 'live_storage_watch')

    assert.equal(restartCalls, 0, 'none of status --live / refresh / reset-check / switch may call restartPlugin')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('v1.8.1 syncRosterOnly live-merges newer CLI quota readings and staged reset epochs without overwriting newer memory state', async () => {
  let nowMs = Date.parse('2026-12-29T07:20:00.000Z')
  let activeId = 'acc-1'
  const futureReset = '2027-01-05T07:25:00.000Z'
  const orca = createFakeOrca({
    autoSwitchEnabled: true,
    autoSwitchMode: 'burst',
    autoSwitchStrategy: 'gemini',
    burstFiveHourThresholdPercent: 90,
    globalResetFeedEnabled: true
  })
  const makeWin = (weeklyPct, fiveHourPct) => [
    makeGateWindow('gemini-weekly', 'Gemini', 'weekly', weeklyPct, futureReset),
    makeGateWindow('gemini-5h', 'Gemini', '5h', fiveHourPct, '2026-12-29T10:00:00.000Z')
  ]
  const quotas = {
    'acc-1': makeWin(20, 40),
    'acc-2': makeWin(10, 5)
  }
  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: activeId,
      selectedAccountId: activeId,
      accounts: [
        { id: 'acc-1', label: 'a1@example.com', email: 'a1@example.com', subject: 'sub-1', active: activeId === 'acc-1' },
        { id: 'acc-2', label: 'a2@example.com', email: 'a2@example.com', subject: 'sub-2', active: activeId === 'acc-2' }
      ]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: quotas[activeId] }),
    selectOrcaAccount: async (id) => {
      activeId = id
    },
    fetchGlobalResetFeed: async () => '',
    fetchResetForecastText: async () => '',
    loadLedger: () => new Map()
  })

  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-2': {
        id: 'acc-2',
        label: 'a2@example.com',
        email: 'a2@example.com',
        windows: quotas['acc-2'],
        updatedAt: new Date(nowMs).toISOString(),
        lastError: null
      }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-1', 'acc-2'],
    accountMeta: {},
    switchPoolDisabledIds: []
  })
  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()
  await ctrl.refresh({ reason: 'startup' })
  assert.equal(activeId, 'acc-1')

  // 1) Stale disk write must NOT clobber newer in-memory reading.
  const staleDisk = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  staleDisk.accounts['acc-1'].updatedAt = '2026-12-29T07:10:00.000Z'
  staleDisk.accounts['acc-1'].windows = makeWin(99, 99)
  orca.storage.set(STORAGE_CACHE_KEY, staleDisk)
  await ctrl.syncRosterOnly()
  assert.equal(activeId, 'acc-1', 'stale disk reading must not overwrite newer memory or trigger switch')
  assert.equal(ctrl.getPublicState().windows.find((w) => w.window === '5h').usedPct, 40)

  // 2) Newer external CLI reading (5h=92% >= 90% burst threshold) merges live and triggers hot-switch.
  nowMs = Date.parse('2026-12-29T07:22:00.000Z')
  const freshDisk = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  freshDisk.accounts['acc-1'].updatedAt = new Date(nowMs).toISOString()
  freshDisk.accounts['acc-1'].windows = makeWin(25, 92)
  orca.storage.set(STORAGE_CACHE_KEY, freshDisk)
  await ctrl.syncRosterOnly()
  assert.equal(activeId, 'acc-2', 'newer external CLI reading hitting 5h>=90% must live-merge and trigger auto-switch')

  // 3) Externally staged reset-check epoch is adopted and notified once by syncRosterOnly without worker restart.
  nowMs = Date.parse('2026-12-29T07:25:00.000Z')
  const epochDisk = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  epochDisk.resetCoordinator = {
    ...(epochDisk.resetCoordinator ?? {}),
    activeEpoch: {
      epochId: 'gr-external-cli-1',
      source: 'external',
      guid: 'reset-ext-1',
      title: 'Gemini quota reset (CLI)',
      eventAt: '2026-12-29T07:24:00.000Z',
      detectedAt: '2026-12-29T07:25:00.000Z',
      scope: 'all',
      notificationClaimed: false,
      notifiedAt: null,
      firstPassDoneAt: null,
      accounts: {
        'acc-2': { state: 'pending', attempts: 0, lastCheckedAt: null, nextRetryAt: null, observedUsedPct: null, note: null }
      }
    }
  }
  orca.storage.set(STORAGE_CACHE_KEY, epochDisk)
  await ctrl.syncRosterOnly()
  assert.equal(
    orca.notifications.filter((n) => n.title === 'Gemini 全局额度已重置').length,
    1,
    'syncRosterOnly must adopt externally staged activeEpoch and notify once'
  )
  ctrl.dispose()
})

test('v1.8.2 H1: CLI and worker never clobber concurrent storage.json updates in either direction', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-v182-h1-'))
  try {
    const nowMs = Date.parse('2026-12-29T08:00:00.000Z')
    const futureReset = '2027-01-05T08:00:00.000Z'
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ subscriptionCsvPath: '/tmp/none.csv' }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        unrelatedPluginKey: { keepMe: true },
        [STORAGE_CACHE_KEY]: {
          version: 1,
          autoSwitchModeOverride: 'burst',
          autoSwitchPanelOverride: true,
          accounts: {
            'acc-1': {
              id: 'acc-1',
              email: 'a1@example.com',
              updatedAt: '2026-12-29T07:50:00.000Z',
              windows: [makeGateWindow('gemini-5h', 'Gemini', '5h', 10, '2026-12-29T12:00:00.000Z')]
            },
            'acc-2': {
              id: 'acc-2',
              email: 'a2@example.com',
              updatedAt: '2026-12-29T07:50:00.000Z',
              windows: [makeGateWindow('gemini-5h', 'Gemini', '5h', 12, '2026-12-29T12:00:00.000Z')]
            }
          }
        }
      })
    )

    // Direction A: While CLI is waiting on readQuota, another writer flips mode->normal, updates acc-2->88%, adds custom key.
    const res = await runAgyQuotaCli(['status', '--live', '--json'], {
      dataDir,
      now: () => nowMs,
      listRoster: async () => ({
        activeAccountId: 'acc-1',
        selectedAccountId: 'acc-1',
        accounts: [
          { id: 'acc-1', email: 'a1@example.com', subject: 's1', origin: 'orca', active: true },
          { id: 'acc-2', email: 'a2@example.com', subject: 's2', origin: 'orca', active: false }
        ]
      }),
      readQuota: async () => {
        const diskNow = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))
        diskNow.extraConcurrentKey = 'preserve-me'
        diskNow[STORAGE_CACHE_KEY].autoSwitchModeOverride = 'normal'
        diskNow[STORAGE_CACHE_KEY].autoSwitchPanelOverride = false
        diskNow[STORAGE_CACHE_KEY].accounts['acc-2'].windows = [
          makeGateWindow('gemini-5h', 'Gemini', '5h', 88, '2026-12-29T12:00:00.000Z')
        ]
        diskNow[STORAGE_CACHE_KEY].accounts['acc-2'].updatedAt = '2026-12-29T07:59:30.000Z'
        writeFileSync(join(dataDir, 'storage.json'), JSON.stringify(diskNow))
        return {
          windows: [
            makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, futureReset),
            makeGateWindow('gemini-5h', 'Gemini', '5h', 35, '2026-12-29T12:00:00.000Z')
          ]
        }
      }
    })
    assert.equal(res.exitCode, 0)
    const afterCli = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))
    assert.equal(afterCli.extraConcurrentKey, 'preserve-me')
    assert.equal(afterCli.unrelatedPluginKey.keepMe, true)
    assert.equal(afterCli[STORAGE_CACHE_KEY].autoSwitchModeOverride, 'normal', 'CLI must not clobber concurrent mode change')
    assert.equal(afterCli[STORAGE_CACHE_KEY].accounts['acc-2'].windows[0].usedPct, 88, 'CLI must not clobber concurrent backup quota')
    assert.equal(afterCli[STORAGE_CACHE_KEY].accounts['acc-1'].windows.find((w) => w.window === '5h').usedPct, 35)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }

  // Direction B: Worker is in burst in memory; disk changes to normal BEFORE worker runs refresh() -> persistCache() must NOT clobber disk back to burst.
  const orca = createFakeOrca({ autoSwitchEnabled: false, autoSwitchMode: 'normal', globalResetFeedEnabled: false })
  const nowMs = Date.parse('2026-12-29T08:00:00.000Z')
  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    autoSwitchModeOverride: 'burst',
    autoSwitchPanelOverride: true,
    accounts: {},
    extraAccounts: [],
    credentialAccountIds: [],
    accountMeta: {},
    switchPoolDisabledIds: []
  })
  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    listPairedServers: () => [],
    fetchRoster: async () => ({
      activeAccountId: 'acc-1',
      selectedAccountId: 'acc-1',
      accounts: [{ id: 'acc-1', email: 'a1@example.com', subject: 's1', active: true }]
    }),
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({
      kind: 'ok',
      windows: [makeGateWindow('gemini-5h', 'Gemini', '5h', 40, '2026-12-29T12:00:00.000Z')]
    }),
    loadLedger: () => new Map()
  })
  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()
  assert.equal(ctrl.getPublicState().autoSwitchMode, 'burst')
  // External CLI writes normal to disk before worker's refresh() persists.
  const externalDisk = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  externalDisk.autoSwitchModeOverride = 'normal'
  externalDisk.autoSwitchPanelOverride = false
  orca.storage.set(STORAGE_CACHE_KEY, externalDisk)
  await ctrl.refresh({ reason: 'poll' })
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).autoSwitchModeOverride, 'normal', 'worker persistCache must preserve external disk mode change')
  assert.equal(ctrl.getPublicState().autoSwitchMode, 'normal')
  ctrl.dispose()
})

test('v1.8.2 H2/H6/M1: CLI switch-next enforces burst 5h=90% separately, persists live reading without --refresh, preserves tos_disabled, and allows reset after completed epoch', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-v182-h2h6m1-'))
  try {
    const nowMs = Date.parse('2026-12-29T08:00:00.000Z')
    const futureReset = '2027-01-05T08:00:00.000Z'
    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({
        autoSwitchMode: 'burst',
        burstFiveHourThresholdPercent: 90,
        burstWeeklyThresholdPercent: 95,
        globalResetFeedUrl: 'https://resetgemini.com/rss.xml',
        subscriptionCsvPath: '/tmp/none.csv'
      })
    )
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          autoSwitchModeOverride: 'burst',
          autoSwitchPanelOverride: true,
          accounts: {
            'acc-1': {
              id: 'acc-1',
              email: 'a1@example.com',
              updatedAt: '2026-12-29T07:55:00.000Z',
              windows: [
                makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, futureReset),
                makeGateWindow('gemini-5h', 'Gemini', '5h', 95, '2026-12-29T10:00:00.000Z')
              ],
              lastError: { kind: 'tos_disabled', message: '账号因违反服务条款已停用', checkedAt: '2026-12-29T07:50:00.000Z' }
            },
            'acc-2': {
              id: 'acc-2',
              email: 'a2@example.com',
              updatedAt: '2026-12-29T07:55:00.000Z',
              windows: [
                makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 12, '2027-01-02T08:00:00.000Z'),
                makeGateWindow('gemini-5h', 'Gemini', '5h', 12, '2026-12-29T10:00:00.000Z')
              ]
            },
            'acc-3': {
              id: 'acc-3',
              email: 'a3@example.com',
              updatedAt: '2026-12-29T07:55:00.000Z',
              windows: [
                makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, '2027-01-03T08:00:00.000Z'),
                makeGateWindow('gemini-5h', 'Gemini', '5h', 5, '2026-12-29T10:00:00.000Z')
              ]
            }
          },
          resetCoordinator: {
            activeEpoch: {
              epochId: 'gr-completed-old',
              source: 'external',
              guid: 'reset-old-1',
              title: 'Old completed reset',
              eventAt: '2026-12-28T20:00:00.000Z',
              detectedAt: '2026-12-28T20:01:00.000Z',
              scope: 'all',
              notificationClaimed: true,
              notifiedAt: '2026-12-28T20:01:00.000Z',
              firstPassDoneAt: '2026-12-28T20:02:00.000Z',
              accounts: {
                'acc-1': { state: 'reconciled', attempts: 1, lastCheckedAt: '2026-12-28T20:02:00.000Z', nextRetryAt: null, observedUsedPct: 0, note: null }
              }
            },
            recentEpochs: [],
            confirmState: { negativeRetryByAccountId: {} },
            feedStates: {}
          }
        }
      })
    )

    let activeId = 'acc-1'
    const liveByAccount = {
      'acc-1': [
        makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 20, futureReset),
        makeGateWindow('gemini-5h', 'Gemini', '5h', 95, '2026-12-29T10:00:00.000Z')
      ],
      'acc-2': [
        makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 12, '2027-01-02T08:00:00.000Z'),
        makeGateWindow('gemini-5h', 'Gemini', '5h', 92, '2026-12-29T10:00:00.000Z')
      ],
      'acc-3': [
        makeGateWindow('gemini-weekly', 'Gemini', 'weekly', 10, '2027-01-03T08:00:00.000Z'),
        makeGateWindow('gemini-5h', 'Gemini', '5h', 18, '2026-12-29T10:00:00.000Z')
      ]
    }
    const deps = {
      dataDir,
      now: () => nowMs,
      listRoster: async () => ({
        activeAccountId: activeId,
        selectedAccountId: activeId,
        accounts: [
          { id: 'acc-1', email: 'a1@example.com', subject: 's1', origin: 'orca', active: activeId === 'acc-1' },
          { id: 'acc-2', email: 'a2@example.com', subject: 's2', origin: 'orca', active: activeId === 'acc-2' },
          { id: 'acc-3', email: 'a3@example.com', subject: 's3', origin: 'orca', active: activeId === 'acc-3' }
        ],
        currentAccount: { email: `${activeId.replace('acc-', 'a')}@example.com`, subject: `s${activeId.slice(-1)}`, identityKnown: true }
      }),
      selectAccount: async (id) => {
        activeId = id
      },
      readQuota: async () => ({ windows: liveByAccount[activeId] })
    }

    // H6: status --live on tos_disabled acc-1 must NOT clear tos_disabled or set expiryProbe=alive or write blockClearedAtByAccountId.
    const st1 = await runAgyQuotaCli(['status', '--live', '--json'], deps)
    assert.equal(st1.exitCode, 0)
    const afterH6 = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(afterH6.accounts['acc-1'].lastError?.kind, 'tos_disabled')
    assert.equal(afterH6.accounts['acc-1'].expiryProbe?.status, 'blocked')
    assert.equal(afterH6.blockClearedAtByAccountId?.['acc-1'], undefined)

    // H2: switch-next (without --refresh) must reject acc-2 (5h=92% >= burst 90%), hop to acc-3, and return/persist live 18% (not stale 5%).
    const sw = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], deps)
    assert.equal(sw.exitCode, 0)
    assert.equal(sw.payload.toAccount.id, 'acc-3', 'switch-next must reject acc-2 at 5h=92% under burst 90% threshold')
    assert.equal(sw.payload.skipped.length, 1)
    assert.equal(sw.payload.skipped[0].id, 'acc-2')
    assert.equal(sw.payload.toAccount.gemini.fiveHourUsedPct, 18, 'switch-next must return live probed 18% even without --refresh')
    const afterSw = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(afterSw.accounts['acc-3'].windows.find((w) => w.window === '5h').usedPct, 18)

    // M1: reset-check must NOT be permanently blocked by a completed activeEpoch.
    const newRss = `<rss><channel><item><title>New Gemini Reset</title><category>reset</category><guid>reset-new-m1</guid><pubDate>Tue, 29 Dec 2026 07:59:00 GMT</pubDate></item></channel></rss>`
    const rc = await runAgyQuotaCli(['reset-check', '--json'], { ...deps, fetchFeed: async () => newRss })
    assert.equal(rc.exitCode, 0)
    assert.equal(rc.payload.applied, true, 'completed old activeEpoch must not block staging a new global reset')
    assert.equal(rc.payload.deferredToActiveEpoch, false)
    const afterM1 = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(afterM1.resetCoordinator.activeEpoch.guid, 'reset-new-m1')
    assert.ok(afterM1.resetCoordinator.recentEpochs.some((e) => e.epochId === 'gr-completed-old'))
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('v1.8.2 H3/H4/H5/M2: syncRosterOnly handles simultaneous switch+92%, transient roster failure, post-reset protection, and same-timestamp error clear', async () => {
  let nowMs = Date.parse('2026-12-29T08:00:00.000Z')
  let activeId = 'acc-a'
  let failRosterOnce = false
  const futureReset = '2027-01-05T08:00:00.000Z'
  const makeWin = (weeklyPct, fiveHourPct, extra = {}) => [
    { ...makeGateWindow('gemini-weekly', 'Gemini', 'weekly', weeklyPct, futureReset), ...extra },
    { ...makeGateWindow('gemini-5h', 'Gemini', '5h', fiveHourPct, '2026-12-29T12:00:00.000Z'), ...extra },
    makeGateWindow('3p-weekly', 'Claude/GPT', 'weekly', 30, futureReset)
  ]
  const quotas = {
    'acc-a': makeWin(10, 12),
    'acc-b': makeWin(10, 92),
    'acc-c': makeWin(10, 5)
  }
  const orca = createFakeOrca({
    autoSwitchEnabled: true,
    autoSwitchMode: 'burst',
    autoSwitchStrategy: 'gemini',
    burstFiveHourThresholdPercent: 90,
    globalResetFeedEnabled: false
  })
  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    batchStaggerMs: 0,
    listPairedServers: () => [],
    fetchRoster: async () => {
      if (failRosterOnce) {
        failRosterOnce = false
        throw new Error('transient roster failure')
      }
      return {
        activeAccountId: activeId,
        selectedAccountId: activeId,
        accounts: [
          { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', subject: 'sa', active: activeId === 'acc-a' },
          { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', subject: 'sb', active: activeId === 'acc-b' },
          { id: 'acc-c', label: 'c@example.com', email: 'c@example.com', subject: 'sc', active: activeId === 'acc-c' }
        ]
      }
    },
    fetchPausedAccountIds: async () => [],
    fetchQuota: async () => ({ kind: 'ok', windows: quotas[activeId] }),
    selectOrcaAccount: async (id) => {
      activeId = id
    },
    loadLedger: () => new Map()
  })

  orca.storage.set(STORAGE_CACHE_KEY, {
    version: 1,
    accounts: {
      'acc-b': { id: 'acc-b', email: 'b@example.com', windows: makeWin(10, 10), updatedAt: '2026-12-29T07:55:00.000Z', lastError: null },
      'acc-c': { id: 'acc-c', email: 'c@example.com', windows: makeWin(10, 5), updatedAt: '2026-12-29T07:55:00.000Z', lastError: null }
    },
    extraAccounts: [],
    credentialAccountIds: ['acc-a', 'acc-b', 'acc-c'],
    accountMeta: {},
    switchPoolDisabledIds: []
  })
  await ctrl.loadConfig()
  await ctrl.hydrateFromCache()
  await ctrl.refresh({ reason: 'startup' })
  assert.equal(activeId, 'acc-a')

  // H4: Transient roster failure must NOT swallow a newly written 92% reading on acc-a; next healthy syncRosterOnly must switch away.
  nowMs = Date.parse('2026-12-29T08:02:00.000Z')
  const diskH4 = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  diskH4.accounts['acc-a'].windows = makeWin(15, 92)
  diskH4.accounts['acc-a'].updatedAt = new Date(nowMs).toISOString()
  orca.storage.set(STORAGE_CACHE_KEY, diskH4)
  failRosterOnce = true
  await ctrl.syncRosterOnly()
  assert.equal(activeId, 'acc-a', 'failed roster sync stays on acc-a')
  await ctrl.syncRosterOnly()
  assert.notEqual(activeId, 'acc-a', 'recovered syncRosterOnly must still process 92% and auto-switch away from acc-a')

  // Reset back to acc-a healthy, then test H3: simultaneous external switch acc-a -> acc-b + fresh 92% on acc-b must immediately hot-switch to acc-c!
  nowMs = Date.parse('2026-12-29T08:05:00.000Z')
  activeId = 'acc-a'
  await ctrl.refresh({ reason: 'manual' })
  assert.equal(activeId, 'acc-a')

  nowMs = Date.parse('2026-12-29T08:08:00.000Z')
  activeId = 'acc-b'
  const diskH3 = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  diskH3.accounts['acc-b'].windows = makeWin(12, 92)
  diskH3.accounts['acc-b'].updatedAt = new Date(nowMs).toISOString()
  diskH3.accounts['acc-c'].windows = makeWin(10, 5)
  diskH3.accounts['acc-c'].updatedAt = new Date(nowMs).toISOString()
  orca.storage.set(STORAGE_CACHE_KEY, diskH3)
  await ctrl.syncRosterOnly()
  assert.equal(activeId, 'acc-c', 'simultaneous external switch to acc-b with fresh 5h=92% must immediately hot-switch to acc-c')

  // H5: Stale disk global reset snapshot (pubDate 08:07) must NOT zero out acc-c memory reading already refreshed at 08:08!
  const diskH5 = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  diskH5.lastGlobalReset = {
    guid: 'reset-h5',
    pubDate: '2026-12-29T08:07:00.000Z',
    title: 'Reset',
    link: null,
    scope: 'all',
    appliedAt: '2026-12-29T08:07:05.000Z',
    affectedCount: 1
  }
  diskH5.accounts['acc-c'].updatedAt = '2026-12-29T08:06:00.000Z'
  diskH5.accounts['acc-c'].windows = makeWin(0, 0, { globalResetAt: '2026-12-29T08:07:00.000Z' })
  orca.storage.set(STORAGE_CACHE_KEY, diskH5)
  await ctrl.syncRosterOnly()
  assert.equal(
    ctrl.getPublicState().accounts.find((a) => a.id === 'acc-c').windows.find((w) => w.window === 'weekly').usedPct,
    10,
    'post-reset memory reading (08:08 >= 08:07) must not be zeroed out by older reset snapshot'
  )

  // M2: Same-timestamp error clear on disk via blockClearedAtByAccountId must clear memory lastError (without changing updatedAt).
  nowMs = Date.parse('2026-12-29T08:10:00.000Z')
  const diskM2Err = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  diskM2Err.accounts['acc-b'].updatedAt = '2026-12-29T08:08:00.000Z'
  diskM2Err.accounts['acc-b'].lastError = { kind: 'signed_out', message: 'not signed in', checkedAt: '2026-12-29T08:09:00.000Z' }
  orca.storage.set(STORAGE_CACHE_KEY, diskM2Err)
  await ctrl.syncRosterOnly()
  assert.equal(ctrl.getPublicState().accounts.find((a) => a.id === 'acc-b').lastError?.kind, 'signed_out')

  const diskM2Clr = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  diskM2Clr.accounts['acc-b'].lastError = null
  diskM2Clr.blockClearedAtByAccountId = { ...(diskM2Clr.blockClearedAtByAccountId ?? {}), 'acc-b': '2026-12-29T08:10:00.000Z' }
  orca.storage.set(STORAGE_CACHE_KEY, diskM2Clr)
  await ctrl.syncRosterOnly()
  assert.equal(
    ctrl.getPublicState().accounts.find((a) => a.id === 'acc-b').lastError,
    null,
    'same-timestamp disk error clear with newer blockClearedAtByAccountId must clear memory lastError'
  )
  ctrl.dispose()
})

test('v1.8.3 roster failure never fakes in-pool current and recovery never cross-attributes account A windows to account B', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { listAntigravityAccounts } = await import('./index.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-v183-roster-'))
  try {
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchMode: 'burst' }))
    writeFileSync(join(dataDir, 'storage.json'), JSON.stringify({ [STORAGE_CACHE_KEY]: { version: 1, accounts: {} } }))

    const failedRoster = await listAntigravityAccounts({
      runOrca: async () => {
        throw new Error('orca account list timed out')
      }
    })
    assert.equal(failedRoster.rosterLoaded, false)
    assert.match(failedRoster.rosterError, /timed out/)

    const cliStatus = await runAgyQuotaCli(['status', '--live', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:00:00.000Z'),
      runOrca: async () => {
        throw new Error('orca account list timed out')
      },
      readQuota: async () => ({
        windows: [
          { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 10, resetsAt: '2026-12-29T12:00:00.000Z' },
          { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 20, resetsAt: '2027-01-04T00:00:00.000Z' }
        ]
      })
    })
    assert.equal(cliStatus.exitCode, 0)
    assert.equal(cliStatus.payload.rosterLoaded, false)
    assert.equal(cliStatus.payload.rosterComplete, false)
    assert.equal(cliStatus.payload.accounts.length, 1)
    assert.equal(cliStatus.payload.accounts[0].id, 'current')
    assert.equal(cliStatus.payload.accounts[0].placeholder, true)
    assert.equal(cliStatus.payload.accounts[0].inSwitchPool, false, 'placeholder current row on failed roster must never claim inSwitchPool=true')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }

  // Controller recovery: if first refresh ran while roster failed (state.windows holds A's 13%),
  // recovering roster with B active must show B's cached 92% instead of A's 13%.
  let nowMs = Date.parse('2026-12-29T08:00:00.000Z')
  let rosterMode = 'fail'
  const makeWin = (wk, h5) => [
    { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: wk, resetsAt: '2027-01-04T00:00:00.000Z' },
    { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: h5, resetsAt: '2026-12-29T12:00:00.000Z' }
  ]
  const orca = createFakeOrca(
    { autoSwitchEnabled: false, autoSwitchMode: 'normal', globalResetFeedEnabled: false },
    {
      storage: new Map([
        [
          STORAGE_CACHE_KEY,
          {
            version: 1,
            accounts: {
              'acc-a': { id: 'acc-a', email: 'a@example.com', updatedAt: '2026-12-29T07:55:00.000Z', windows: makeWin(10, 13) },
              'acc-b': { id: 'acc-b', email: 'b@example.com', updatedAt: '2026-12-29T07:59:00.000Z', windows: makeWin(20, 92) }
            }
          }
        ]
      ])
    }
  )
  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    fetchRoster: async () => {
      if (rosterMode === 'fail') {
        return { accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null, rosterLoaded: false, rosterError: 'timeout' }
      }
      return {
        rosterLoaded: true,
        rosterError: null,
        activeAccountId: 'acc-b',
        selectedAccountId: 'acc-b',
        currentAccount: { email: 'b@example.com', identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: false, origin: 'orca' },
          { id: 'acc-b', label: 'b@example.com', email: 'b@example.com', active: true, origin: 'orca' }
        ]
      }
    },
    fetchQuota: async () => ({ windows: makeWin(10, 13) }),
    fetchPausedAccountIds: async () => []
  })
  await ctrl.loadConfig()
  await ctrl.refresh({ reason: 'manual' })
  assert.equal(ctrl.getPublicState().windows.find((w) => w.window === '5h').usedPct, 13)

  rosterMode = 'ok'
  nowMs = Date.parse('2026-12-29T08:01:00.000Z')
  await ctrl.syncRosterOnly()
  const recovered = ctrl.getPublicState()
  const rowB = recovered.accounts.find((a) => a.id === 'acc-b')
  assert.equal(rowB.active, true)
  assert.equal(rowB.windows.find((w) => w.window === '5h').usedPct, 92, 'recovered active account B must display B cached 92%, never A 13%')
  ctrl.dispose()
})

test('v1.8.3 storage lock prevents same-process and cross-process clobber, persistCache failure keeps baseline, and panel toggle never overwrites CLI mode', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { spawn } = await import('node:child_process')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-v183-lock-'))
  try {
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchMode: 'normal', globalResetFeedEnabled: false }))
    const blankStorage = () => ({
      [STORAGE_CACHE_KEY]: {
        version: 1,
        accounts: {
          'acc-a': {
            id: 'acc-a',
            email: 'a@example.com',
            updatedAt: '2026-12-29T07:00:00.000Z',
            windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 5, resetsAt: '2026-12-29T12:00:00.000Z' }]
          }
        }
      }
    })
    const makeRoster = async () => ({
      rosterLoaded: true,
      activeAccountId: 'acc-a',
      selectedAccountId: 'acc-a',
      currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
      accounts: [{ id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: true, origin: 'orca' }]
    })

    // 1) Same-process concurrent mode set + live status (20 iterations -> 0 errors, 0 lost writes)
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(dataDir, 'storage.json'), JSON.stringify(blankStorage()))
      const [mRes, sRes] = await Promise.all([
        runAgyQuotaCli(['mode', 'set', 'burst', '--json'], { dataDir, now: () => Date.parse('2026-12-29T08:00:00.000Z'), listRoster: makeRoster }),
        runAgyQuotaCli(['status', '--live', '--json'], {
          dataDir,
          now: () => Date.parse('2026-12-29T08:01:00.000Z'),
          listRoster: makeRoster,
          readQuota: async () => ({
            windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 19, resetsAt: '2026-12-29T12:00:00.000Z' }]
          })
        })
      ])
      assert.equal(mRes.exitCode, 0)
      assert.equal(sRes.exitCode, 0)
      const stored = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
      assert.equal(stored.autoSwitchModeOverride, 'burst', `iter ${i}: mode must not be clobbered`)
      assert.equal(stored.accounts['acc-a'].windows[0].usedPct, 19, `iter ${i}: live reading must not be clobbered`)
    }

    // 2) Cross-process collision across 2 independent Node processes (20 iterations -> 0 lost writes)
    const lockModuleUrl = new URL('./storage-lock.mjs', import.meta.url).href
    const storagePath = join(dataDir, 'storage.json')
    const runChild = (field, value) =>
      new Promise((resolve, reject) => {
        const script = `
          import { readFileSync } from 'node:fs';
          import { withStorageLock, writeJsonAtomic } from ${JSON.stringify(lockModuleUrl)};
          const p = ${JSON.stringify(storagePath)};
          for (let i = 0; i < 20; i++) {
            await withStorageLock(p, async () => {
              const cur = JSON.parse(readFileSync(p, 'utf8'));
              cur[${JSON.stringify(field)}] = i + 1;
              await writeJsonAtomic(p, cur);
            });
          }
        `
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'pipe' })
        let stderr = ''
        child.stderr.on('data', (d) => { stderr += d.toString() })
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child ${field} exit ${code}: ${stderr}`))))
      })
    writeFileSync(storagePath, JSON.stringify({ modeCount: 0, readingCount: 0 }))
    await Promise.all([runChild('modeCount', 1), runChild('readingCount', 1)])
    const finalCross = JSON.parse(readFileSync(storagePath, 'utf8'))
    assert.equal(finalCross.modeCount, 20)
    assert.equal(finalCross.readingCount, 20)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }

  // 3) persistCache storage.set failure preserves baseline, and panel toggle preserves CLI mode override
  let failNextSet = true
  const orca = createFakeOrca(
    { autoSwitchEnabled: false, autoSwitchMode: 'normal', globalResetFeedEnabled: false },
    {
      storage: new Map([
        [STORAGE_CACHE_KEY, { version: 1, accounts: {}, autoSwitchModeOverride: null, autoSwitchPanelOverride: null }]
      ])
    }
  )
  const origCall = orca.host.call
  orca.host.call = async (method, params) => {
    if (method === 'storage.set' && failNextSet) {
      failNextSet = false
      throw new Error('simulated disk write failure')
    }
    return origCall(method, params)
  }
  const ctrl = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-29T08:00:00.000Z'),
    fetchRoster: async () => ({ rosterLoaded: true, activeAccountId: null, selectedAccountId: null, currentAccount: null, accounts: [] }),
    fetchQuota: async () => ({ windows: [] }),
    fetchPausedAccountIds: async () => []
  })
  await ctrl.loadConfig()
  await ctrl.setAutoSwitchMode({ mode: 'burst' })
  // First write failed -> storage must still be null/normal, NOT advanced to burst baseline
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).autoSwitchModeOverride, null)
  // Now retry another persist (e.g. panel toggle): pending local mode mutation is preserved and written cleanly
  await ctrl.setAutoSwitchEnabled({ enabled: true })
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).autoSwitchModeOverride, 'burst')
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).autoSwitchPanelOverride, true)

  // Panel toggle alone (autoSwitch.setEnabled) must NOT clobber a concurrent CLI autoSwitchModeOverride change on disk!
  const cliDisk = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  cliDisk.autoSwitchModeOverride = 'normal'
  orca.storage.set(STORAGE_CACHE_KEY, cliDisk)
  await ctrl.setAutoSwitchEnabled({ enabled: false })
  assert.equal(
    orca.storage.get(STORAGE_CACHE_KEY).autoSwitchModeOverride,
    'normal',
    'panel autoSwitch.setEnabled must preserve concurrent CLI autoSwitchModeOverride on disk'
  )
  assert.equal(orca.storage.get(STORAGE_CACHE_KEY).autoSwitchPanelOverride, false)
  ctrl.dispose()
})

test('v1.8.3 switch-next rejects identity mismatch, unverified roster, missing Gemini window, concurrent 99% reading, and tos_disabled', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-v183-switch-'))
  try {
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchMode: 'burst', globalResetFeedEnabled: false }))
    const seedStorage = (extraAccB = {}) => {
      writeFileSync(
        join(dataDir, 'storage.json'),
        JSON.stringify({
          [STORAGE_CACHE_KEY]: {
            version: 1,
            accounts: {
              'acc-a': {
                id: 'acc-a',
                email: 'a@example.com',
                updatedAt: '2026-12-29T08:00:00.000Z',
                windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' }]
              },
              'acc-b': {
                id: 'acc-b',
                email: 'b@example.com',
                updatedAt: '2026-12-29T08:00:00.000Z',
                windows: [
                  { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' },
                  { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 12, resetsAt: '2027-01-04T00:00:00.000Z' }
                ],
                ...extraAccB
              }
            }
          }
        })
      )
    }

    // 1) Identity mismatch (landed back on acc-a after selectAccount('acc-b'))
    seedStorage()
    const rMismatch = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:05:00.000Z'),
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-a', email: 'a@example.com', active: true, origin: 'orca' },
          { id: 'acc-b', email: 'b@example.com', active: false, origin: 'orca' }
        ]
      }),
      selectAccount: async () => {},
      readQuota: async () => ({
        windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' }]
      })
    })
    assert.equal(rMismatch.exitCode, 2)
    assert.equal(rMismatch.payload.usable, false)
    assert.equal(rMismatch.payload.error, 'identity_mismatch')

    // 2) Missing Gemini window (only 3p returned)
    seedStorage()
    let activeMissing = 'acc-a'
    const rMissing = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:05:00.000Z'),
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: activeMissing,
        selectedAccountId: activeMissing,
        currentAccount: { email: activeMissing === 'acc-a' ? 'a@example.com' : 'b@example.com', identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-a', email: 'a@example.com', active: activeMissing === 'acc-a', origin: 'orca' },
          { id: 'acc-b', email: 'b@example.com', active: activeMissing === 'acc-b', origin: 'orca' }
        ]
      }),
      selectAccount: async (id) => { activeMissing = id },
      readQuota: async () => ({
        windows: [{ id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 5, resetsAt: '2026-12-29T12:00:00.000Z' }]
      })
    })
    assert.equal(rMissing.exitCode, 2)
    assert.equal(rMissing.payload.usable, false)
    assert.equal(rMissing.payload.skipped[0].reason, 'missing_gemini_window')

    // 3) Concurrent newer 99% reading already persisted on disk during probe -> must NOT return usable=true!
    seedStorage({
      updatedAt: '2026-12-29T08:10:00.000Z',
      windows: [
        { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' },
        { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 50, resetsAt: '2027-01-04T00:00:00.000Z' }
      ]
    })
    // Make initial view think acc-b is 12%, then write 99% to disk before patchStorageCacheAtomic runs
    seedStorage()
    let activeMid = 'acc-a'
    const rMid = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:05:00.000Z'),
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: activeMid,
        selectedAccountId: activeMid,
        currentAccount: { email: activeMid === 'acc-a' ? 'a@example.com' : 'b@example.com', identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-a', email: 'a@example.com', active: activeMid === 'acc-a', origin: 'orca' },
          { id: 'acc-b', email: 'b@example.com', active: activeMid === 'acc-b', origin: 'orca' }
        ]
      }),
      selectAccount: async (id) => { activeMid = id },
      readQuota: async () => {
        // Simulate concurrent worker persisting a newer 99% reading while probe was running
        seedStorage({
          updatedAt: '2026-12-29T08:10:00.000Z',
          windows: [
            { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' },
            { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 50, resetsAt: '2027-01-04T00:00:00.000Z' }
          ]
        })
        return {
          windows: [
            { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' },
            { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 12, resetsAt: '2027-01-04T00:00:00.000Z' }
          ]
        }
      }
    })
    assert.equal(rMid.exitCode, 2)
    assert.equal(rMid.payload.usable, false)
    assert.equal(rMid.payload.skipped[0].reason, 'gemini_exhausted')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('v1.8.3 reset epoch refuses older epoch rollback, recovers crash without pending accounts, and prevents cleared-error/pruned-account resurrection', async () => {
  const nowMs = Date.parse('2026-12-29T10:00:00.000Z')
  const orca = createFakeOrca(
    { autoSwitchEnabled: false, globalResetFeedEnabled: false },
    {
      storage: new Map([
        [
          STORAGE_CACHE_KEY,
          {
            version: 1,
            accounts: {
              'acc-a': {
                id: 'acc-a',
                email: 'a@example.com',
                updatedAt: '2026-12-29T09:00:00.000Z',
                windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2027-01-04T00:00:00.000Z' }]
              },
              'acc-deleted': {
                id: 'acc-deleted',
                email: 'del@example.com',
                updatedAt: '2026-12-29T09:00:00.000Z',
                windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 5, resetsAt: '2027-01-04T00:00:00.000Z' }]
              }
            },
            resetCoordinator: {
              activeEpoch: {
                epochId: 'gr-crash-no-pending',
                source: 'official-rss',
                detectedAt: '2026-12-29T09:30:00.000Z',
                eventAt: '2026-12-29T09:30:00.000Z',
                scope: 'all',
                guid: 'g-crash',
                title: 'Reset',
                notificationClaimed: true,
                notifiedAt: '2026-12-29T09:30:05.000Z',
                firstPassDoneAt: null,
                accounts: {
                  'acc-a': { state: 'reconciled', attempts: 1, nextRetryAt: null, lastCheckedAt: '2026-12-29T09:31:00.000Z', observedUsedPct: 0, note: null }
                }
              },
              recentEpochs: [],
              confirmState: { negativeRetryByAccountId: {} },
              feedStates: {}
            }
          }
        ]
      ])
    }
  )
  const ctrl = createAgyQuotaController(orca, {
    now: () => nowMs,
    fetchRoster: async () => ({
      rosterLoaded: true,
      activeAccountId: 'acc-a',
      selectedAccountId: 'acc-a',
      currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
      accounts: [{ id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: true, origin: 'orca' }]
    }),
    fetchQuota: async () => ({
      windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2027-01-04T00:00:00.000Z' }]
    }),
    fetchPausedAccountIds: async () => []
  })
  await ctrl.loadConfig()
  await ctrl.refresh({ reason: 'manual' })
  const afterCrashRecover = orca.storage.get(STORAGE_CACHE_KEY)
  assert.ok(
    afterCrashRecover.resetCoordinator.activeEpoch.firstPassDoneAt,
    'epoch crashed with 0 pending accounts and null firstPassDoneAt must finalize firstPassDoneAt on recovery'
  )
  assert.equal(afterCrashRecover.accounts['acc-deleted'], undefined, 'pruned account must be removed')

  // Simulate stale disk snapshot trying to resurrect older unfinished epoch AND pruned acc-deleted
  const staleDisk = structuredClone(afterCrashRecover)
  staleDisk.resetCoordinator.activeEpoch = {
    epochId: 'gr-older-epoch',
    source: 'official-rss',
    detectedAt: '2026-12-29T08:00:00.000Z',
    eventAt: '2026-12-29T08:00:00.000Z',
    scope: 'all',
    guid: 'g-older',
    title: 'Older Reset',
    notificationClaimed: false,
    firstPassDoneAt: null,
    accounts: { 'acc-a': { state: 'pending', attempts: 0 } }
  }
  staleDisk.accounts['acc-deleted'] = {
    id: 'acc-deleted',
    email: 'del@example.com',
    updatedAt: '2026-12-29T10:01:00.000Z',
    windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 1, resetsAt: '2027-01-04T00:00:00.000Z' }]
  }
  orca.storage.set(STORAGE_CACHE_KEY, staleDisk)
  await ctrl.syncRosterOnly()
  await ctrl.setAutoSwitchEnabled({ enabled: false })
  const finalCache = orca.storage.get(STORAGE_CACHE_KEY)
  assert.equal(
    finalCache.resetCoordinator.activeEpoch.epochId,
    'gr-crash-no-pending',
    'older unfinished disk epoch must never roll back a newer completed epoch'
  )
  assert.equal(
    finalCache.accounts['acc-deleted'],
    undefined,
    'recently pruned account must not be resurrected by concurrent disk snapshot'
  )
  ctrl.dispose()
})

test('v1.8.4 fixes stale-roster native attribution, manual switch fallback hop, opus hasQuota, live lock protection, secrets error handling, and mode fast path', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { withStorageLock } = await import('./storage-lock.mjs')
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-v184-'))
  try {
    // 1) mode set/status must skip listRoster completely (fast path, never waits 8s on orca account list)
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchMode: 'normal', globalResetFeedEnabled: false }))
    writeFileSync(join(dataDir, 'storage.json'), JSON.stringify({ [STORAGE_CACHE_KEY]: { version: 1, accounts: {} } }))
    let rosterCallsForMode = 0
    const modeRes = await runAgyQuotaCli(['mode', 'set', 'burst', '--json'], {
      dataDir,
      listRoster: async () => {
        rosterCallsForMode += 1
        throw new Error('should not be called for mode set')
      }
    })
    assert.equal(modeRes.exitCode, 0)
    assert.equal(modeRes.payload.mode, 'burst')
    assert.equal(rosterCallsForMode, 0, 'mode set must not call listRoster')

    // 2) Manual `switch B` when B fails login must NOT hop back to A and report usable=true!
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-a': {
              id: 'acc-a',
              email: 'a@example.com',
              updatedAt: '2026-12-29T08:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 10, resetsAt: '2026-12-29T12:00:00.000Z' },
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 10, resetsAt: '2027-01-04T00:00:00.000Z' }
              ]
            },
            'acc-b': {
              id: 'acc-b',
              email: 'b@example.com',
              updatedAt: '2026-12-29T08:00:00.000Z',
              windows: [
                { id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 5, resetsAt: '2026-12-29T12:00:00.000Z' },
                { id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 5, resetsAt: '2027-01-04T00:00:00.000Z' }
              ]
            }
          }
        }
      })
    )
    let activeManual = 'acc-a'
    const selectedManual = []
    const manualFail = await runAgyQuotaCli(['switch', 'b@example.com', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:05:00.000Z'),
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: activeManual,
        selectedAccountId: activeManual,
        currentAccount: { email: activeManual === 'acc-a' ? 'a@example.com' : 'b@example.com', identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-a', email: 'a@example.com', active: activeManual === 'acc-a', origin: 'orca' },
          { id: 'acc-b', email: 'b@example.com', active: activeManual === 'acc-b', origin: 'orca' }
        ]
      }),
      selectAccount: async (id) => {
        selectedManual.push(id)
        activeManual = id
      },
      readQuota: async () => {
        const err = new Error('oauth2: invalid_grant')
        err.kind = 'signed_out'
        throw err
      }
    })
    assert.equal(manualFail.exitCode, 2)
    assert.equal(manualFail.payload.usable, false)
    assert.deepEqual(selectedManual, ['acc-b'], 'manual switch B must never fallback-hop to A')

    // 3) Opus strategy switch-next succeeds when 3p window is present (hasQuota bug fixed)
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchStrategy: 'opus', autoSwitchThresholdPercent: 95, globalResetFeedEnabled: false }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-a': {
              id: 'acc-a',
              email: 'a@example.com',
              updatedAt: '2026-12-29T08:00:00.000Z',
              windows: [{ id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' }]
            },
            'acc-b': {
              id: 'acc-b',
              email: 'b@example.com',
              updatedAt: '2026-12-29T08:00:00.000Z',
              windows: [{ id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 10, resetsAt: '2026-12-29T12:00:00.000Z' }]
            }
          }
        }
      })
    )
    let activeOpus = 'acc-a'
    const opusRes = await runAgyQuotaCli(['switch-next', '--no-reset-check', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:05:00.000Z'),
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: activeOpus,
        selectedAccountId: activeOpus,
        currentAccount: { email: activeOpus === 'acc-a' ? 'a@example.com' : 'b@example.com', identityKnown: true, unread: false },
        accounts: [
          { id: 'acc-a', email: 'a@example.com', active: activeOpus === 'acc-a', origin: 'orca' },
          { id: 'acc-b', email: 'b@example.com', active: activeOpus === 'acc-b', origin: 'orca' }
        ]
      }),
      selectAccount: async (id) => { activeOpus = id },
      readQuota: async () => ({
        windows: [{ id: '3p-5h', group: 'Claude/GPT', groupShort: '3p', window: '5h', usedPct: 10, resetsAt: '2026-12-29T12:00:00.000Z' }]
      })
    })
    assert.equal(opusRes.exitCode, 0)
    assert.equal(opusRes.payload.usable, true)
    assert.equal(opusRes.payload.toAccount.id, 'acc-b')

    // 4) Same-millisecond 99% reading on disk must NOT be clobbered by same-ms 12% live reading
    const sameTs = Date.parse('2026-12-29T08:05:00.000Z')
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchMode: 'normal', globalResetFeedEnabled: false }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-a': {
              id: 'acc-a',
              email: 'a@example.com',
              updatedAt: new Date(sameTs).toISOString(),
              windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' }]
            }
          }
        }
      })
    )
    await runAgyQuotaCli(['status', '--live', '--json'], {
      dataDir,
      now: () => sameTs,
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
        accounts: [{ id: 'acc-a', email: 'a@example.com', active: true, origin: 'orca' }]
      }),
      readQuota: async () => ({
        windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' }]
      })
    })
    const sameMsStored = JSON.parse(readFileSync(join(dataDir, 'storage.json'), 'utf8'))[STORAGE_CACHE_KEY]
    assert.equal(sameMsStored.accounts['acc-a'].windows[0].usedPct, 99, 'same-ms 99% on disk must not be overwritten')

    // 5) Live holder PID lock must NOT be stolen just because staleMs (e.g. 50ms) elapsed
    const lockTarget = join(dataDir, 'live-lock.json')
    const lockDir = `${lockTarget}.lock`
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token: 'live-holder', pid: process.pid, acquiredAt: Date.now() - 20_000 }))
    await assert.rejects(
      () => withStorageLock(lockTarget, async () => 'stolen', { staleMs: 100, timeoutMs: 120 }),
      (err) => err?.code === 'storage_lock_timeout'
    )
    rmSync(lockDir, { recursive: true, force: true })

    // 6) Old RSS announcement must NOT roll back a newer completed epoch in CLI reset-check
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-a': {
              id: 'acc-a',
              email: 'a@example.com',
              updatedAt: '2026-12-29T08:00:00.000Z',
              windows: [{ id: 'gemini-weekly', group: 'Gemini', groupShort: 'Gm', window: 'weekly', usedPct: 30, resetsAt: '2027-01-04T00:00:00.000Z' }]
            }
          },
          resetCoordinator: {
            activeEpoch: {
              epochId: 'gr-newer-done',
              source: 'official-rss',
              detectedAt: '2026-12-29T07:00:00.000Z',
              eventAt: '2026-12-29T07:00:00.000Z',
              scope: 'all',
              guid: 'g-newer',
              title: 'Newer Reset',
              notificationClaimed: true,
              firstPassDoneAt: '2026-12-29T07:05:00.000Z',
              accounts: {}
            },
            recentEpochs: [],
            confirmState: { negativeRetryByAccountId: {} },
            feedStates: {}
          }
        }
      })
    )
    const olderRss = `<rss><channel><item><title>Gemini quota reset (all plans)</title><category>reset</category><guid>g-older-different</guid><pubDate>Tue, 29 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>`
    const rcOld = await runAgyQuotaCli(['reset-check', '--json'], {
      dataDir,
      now: () => Date.parse('2026-12-29T08:05:00.000Z'),
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
        accounts: [{ id: 'acc-a', email: 'a@example.com', active: true, origin: 'orca' }]
      }),
      fetchFeed: async () => olderRss
    })
    assert.equal(rcOld.payload.applied, false)
    assert.equal(rcOld.payload.stale, true)

    // 6b) Post-fetch roster failure during `status --live` must throw account_drift instead of returning rosterComplete=true
    let liveRosterCalls = 0
    await assert.rejects(
      () =>
        runAgyQuotaCli(['status', '--live', '--json'], {
          dataDir,
          now: () => Date.parse('2026-12-29T08:06:00.000Z'),
          listRoster: async () => {
            liveRosterCalls += 1
            if (liveRosterCalls === 1) {
              return {
                rosterLoaded: true,
                activeAccountId: 'acc-a',
                selectedAccountId: 'acc-a',
                currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
                accounts: [{ id: 'acc-a', email: 'a@example.com', active: true, origin: 'orca' }]
              }
            }
            return { accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null, rosterLoaded: false, rosterError: 'tail timeout' }
          },
          readQuota: async () => ({
            windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 20, resetsAt: '2026-12-29T12:00:00.000Z' }]
          })
        }),
      (err) => err?.code === 'account_drift'
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }

  // 7) Controller: stale roster failure must NOT write native reading (87%) to stale account A;
  //    secrets.get exception must NOT strip credentialAccountIds;
  //    storage.get failure inside persistCache must abort write without clobbering disk mode;
  //    deleted pending account inside activeEpoch must not block firstPassDoneAt forever.
  let failRoster = false
  let failSecretsOnce = false
  let failStorageGetOnce = false
  const orca = createFakeOrca(
    { autoSwitchEnabled: false, autoSwitchMode: 'normal', globalResetFeedEnabled: false },
    {
      storage: new Map([
        [
          STORAGE_CACHE_KEY,
          {
            version: 1,
            credentialAccountIds: ['acc-a'],
            accounts: {
              'acc-a': {
                id: 'acc-a',
                email: 'a@example.com',
                updatedAt: '2026-12-29T07:55:00.000Z',
                windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 13, resetsAt: '2026-12-29T12:00:00.000Z' }]
              }
            },
            resetCoordinator: {
              activeEpoch: {
                epochId: 'gr-orphan-pending',
                source: 'official-rss',
                detectedAt: '2026-12-29T07:50:00.000Z',
                eventAt: '2026-12-29T07:50:00.000Z',
                scope: 'all',
                guid: 'g-orphan',
                title: 'Reset',
                notificationClaimed: true,
                firstPassDoneAt: null,
                accounts: {
                  'acc-gone': { state: 'pending', attempts: 0 }
                }
              },
              recentEpochs: [],
              confirmState: { negativeRetryByAccountId: {} },
              feedStates: {}
            }
          }
        ]
      ])
    }
  )
  const origHostCall = orca.host.call
  orca.host.call = async (method, params) => {
    if (method === 'secrets.get' && failSecretsOnce) {
      failSecretsOnce = false
      throw new Error('keychain temporarily unavailable')
    }
    if (method === 'storage.get' && failStorageGetOnce) {
      failStorageGetOnce = false
      throw new Error('storage.get transient error')
    }
    return origHostCall(method, params)
  }
  const ctrl = createAgyQuotaController(orca, {
    now: () => Date.parse('2026-12-29T08:00:00.000Z'),
    fetchRoster: async () => {
      if (failRoster) {
        return { accounts: [], activeAccountId: null, selectedAccountId: null, currentAccount: null, rosterLoaded: false, rosterError: 'timeout' }
      }
      return {
        rosterLoaded: true,
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
        accounts: [{ id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: true, origin: 'orca' }]
      }
    },
    fetchQuota: async () => ({
      windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 87, resetsAt: '2026-12-29T12:00:00.000Z' }]
    }),
    fetchPausedAccountIds: async () => []
  })
  await ctrl.loadConfig()
  // First refresh succeeds and finalizes orphan pending epoch (acc-gone deleted)
  await ctrl.refresh({ reason: 'manual' })
  assert.ok(
    orca.storage.get(STORAGE_CACHE_KEY).resetCoordinator.activeEpoch.firstPassDoneAt,
    'deleted orphan pending account must be cleaned so firstPassDoneAt completes'
  )

  // Reset acc-a cached reading to 13% and test failed roster: must NOT attribute native 87% to acc-a!
  const beforeFail = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  beforeFail.accounts['acc-a'].windows[0].usedPct = 13
  orca.storage.set(STORAGE_CACHE_KEY, beforeFail)
  await ctrl.syncRosterOnly()
  failRoster = true
  failSecretsOnce = true
  await ctrl.refresh({ reason: 'poll' })
  assert.equal(
    orca.storage.get(STORAGE_CACHE_KEY).accounts['acc-a'].windows[0].usedPct,
    13,
    'failed roster must never write unverified native 87% onto stale active acc-a'
  )
  assert.equal(
    orca.storage.get(STORAGE_CACHE_KEY).credentialAccountIds.includes('acc-a'),
    true,
    'transient secrets.get exception must never strip credentialAccountIds'
  )

  // storage.get failure inside persistCache must abort write and preserve CLI burst mode on disk
  failRoster = false
  const cliModeDisk = structuredClone(orca.storage.get(STORAGE_CACHE_KEY))
  cliModeDisk.autoSwitchModeOverride = 'burst'
  orca.storage.set(STORAGE_CACHE_KEY, cliModeDisk)
  failStorageGetOnce = true
  await ctrl.setAutoSwitchEnabled({ enabled: false })
  assert.equal(
    orca.storage.get(STORAGE_CACHE_KEY).autoSwitchModeOverride,
    'burst',
    'storage.get failure inside persistCache must abort write without clobbering disk burst mode'
  )
  ctrl.dispose()
})

test('v1.8.5 fixes cold-start storage failure clobber, skipped_deleted deserialization, null active drift, live PID lock, and same-ms higher value preservation', async () => {
  const { runAgyQuotaCli } = await import('./cli.mjs')
  const { withStorageLock } = await import('./storage-lock.mjs')
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-v185-'))
  try {
    // 1) Cold-start storage.get throws -> later setAutoSwitchEnabled must NOT wipe credentialAccountIds / switchPoolDisabledIds!
    let failFirstGet = true
    const orcaCold = createFakeOrca(
      { autoSwitchEnabled: false, autoSwitchMode: 'normal', globalResetFeedEnabled: false },
      {
        storage: new Map([
          [
            STORAGE_CACHE_KEY,
            {
              version: 1,
              credentialAccountIds: ['acc-a'],
              switchPoolDisabledIds: ['acc-disabled'],
              accounts: {
                'acc-a': {
                  id: 'acc-a',
                  email: 'a@example.com',
                  updatedAt: '2026-12-29T07:59:00.000Z',
                  windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 10, resetsAt: '2026-12-29T12:00:00.000Z' }]
                }
              },
              resetCoordinator: {
                activeEpoch: {
                  epochId: 'gr-del-persist',
                  source: 'external',
                  detectedAt: '2026-12-29T07:00:00.000Z',
                  eventAt: '2026-12-29T07:00:00.000Z',
                  scope: 'all',
                  guid: 'g-del-persist',
                  title: 'Reset',
                  notificationClaimed: true,
                  firstPassDoneAt: '2026-12-29T07:05:00.000Z',
                  accounts: {
                    'acc-gone': { state: 'skipped_deleted', attempts: 0 }
                  }
                },
                recentEpochs: [],
                confirmState: { negativeRetryByAccountId: {} },
                feedStates: {}
              }
            }
          ]
        ])
      }
    )
    const origColdCall = orcaCold.host.call
    orcaCold.host.call = async (method, params) => {
      if (method === 'storage.get' && failFirstGet) {
        failFirstGet = false
        throw new Error('cold start storage unavailable')
      }
      return origColdCall(method, params)
    }
    let injectConcurrentDisk99 = false
    const ctrlCold = createAgyQuotaController(orcaCold, {
      now: () => Date.parse('2026-12-29T08:00:00.000Z'),
      fetchRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        nativeActiveAccountId: 'acc-a',
        hasNativeActiveField: true,
        currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
        accounts: [{ id: 'acc-a', label: 'a@example.com', email: 'a@example.com', active: true, origin: 'orca' }]
      }),
      fetchQuota: async () => {
        if (injectConcurrentDisk99) {
          injectConcurrentDisk99 = false
          const disk99 = structuredClone(orcaCold.storage.get(STORAGE_CACHE_KEY))
          disk99.accounts['acc-a'].updatedAt = '2026-12-29T08:00:00.000Z'
          disk99.accounts['acc-a'].windows = [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' }]
          orcaCold.storage.set(STORAGE_CACHE_KEY, disk99)
        }
        return {
          windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' }]
        }
      },
      fetchPausedAccountIds: async () => []
    })
    await ctrlCold.loadConfig()
    await ctrlCold.hydrateFromCache() // fails first storage.get
    await ctrlCold.setAutoSwitchEnabled({ enabled: true }) // recovers disk state before writing!
    const afterCold = orcaCold.storage.get(STORAGE_CACHE_KEY)
    assert.deepEqual(afterCold.credentialAccountIds, ['acc-a'], 'cold-start failure must never wipe credentialAccountIds')
    assert.deepEqual(afterCold.switchPoolDisabledIds, ['acc-disabled'], 'cold-start failure must never wipe switchPoolDisabledIds')
    assert.equal(
      afterCold.resetCoordinator.activeEpoch.accounts['acc-gone'].state,
      'skipped_deleted',
      'skipped_deleted must survive sanitizeStoredCache without reverting to pending'
    )
    // Same-ms concurrent CLI 99% written to disk mid-fetch must not be overwritten by worker's same-ms 12% persist
    injectConcurrentDisk99 = true
    await ctrlCold.refresh({ reason: 'manual' })
    assert.equal(
      orcaCold.storage.get(STORAGE_CACHE_KEY).accounts['acc-a'].windows[0].usedPct,
      99,
      'same-ms worker 12% must not overwrite concurrent disk same-ms 99%'
    )
    ctrlCold.dispose()

    // 2) Live PID lock > 120s must NEVER be stolen while holder PID is alive
    const lockTarget = join(dataDir, 'live-150s.json')
    const lockDir = `${lockTarget}.lock`
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ token: 'live-150s', pid: process.pid, acquiredAt: Date.now() - 150_000 }))
    await assert.rejects(
      () => withStorageLock(lockTarget, async () => 'stolen', { staleMs: 100, timeoutMs: 100 }),
      (err) => err?.code === 'storage_lock_timeout'
    )
    rmSync(lockDir, { recursive: true, force: true })

    // 3) CLI status --live: A -> null tail drift must throw account_drift, and same-ms 99% must be returned in stdout too
    const sameTs = Date.parse('2026-12-29T08:05:00.000Z')
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ autoSwitchMode: 'normal', globalResetFeedEnabled: false }))
    writeFileSync(
      join(dataDir, 'storage.json'),
      JSON.stringify({
        [STORAGE_CACHE_KEY]: {
          version: 1,
          accounts: {
            'acc-a': {
              id: 'acc-a',
              email: 'a@example.com',
              updatedAt: new Date(sameTs).toISOString(),
              windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 99, resetsAt: '2026-12-29T12:00:00.000Z' }]
            }
          }
        }
      })
    )
    const sameMsRes = await runAgyQuotaCli(['status', '--live', '--json'], {
      dataDir,
      now: () => sameTs,
      listRoster: async () => ({
        rosterLoaded: true,
        activeAccountId: 'acc-a',
        selectedAccountId: 'acc-a',
        nativeActiveAccountId: 'acc-a',
        hasNativeActiveField: true,
        currentAccount: { email: 'a@example.com', identityKnown: true, unread: false },
        accounts: [{ id: 'acc-a', email: 'a@example.com', active: true, origin: 'orca' }]
      }),
      readQuota: async () => ({
        windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' }]
      })
    })
    assert.equal(sameMsRes.payload.activeAccount.gemini.fiveHourUsedPct, 99, 'CLI stdout must reflect persisted 99% on same-ms tie')

    let callNum = 0
    await assert.rejects(
      () =>
        runAgyQuotaCli(['status', '--live', '--json'], {
          dataDir,
          now: () => sameTs + 1000,
          listRoster: async () => {
            callNum += 1
            return {
              rosterLoaded: true,
              activeAccountId: callNum === 1 ? 'acc-a' : null,
              selectedAccountId: callNum === 1 ? 'acc-a' : null,
              nativeActiveAccountId: callNum === 1 ? 'acc-a' : null,
              hasNativeActiveField: true,
              currentAccount: callNum === 1 ? { email: 'a@example.com', identityKnown: true, unread: false } : null,
              accounts: [{ id: 'acc-a', email: 'a@example.com', active: callNum === 1, origin: 'orca' }]
            }
          },
          readQuota: async () => ({
            windows: [{ id: 'gemini-5h', group: 'Gemini', groupShort: 'Gm', window: '5h', usedPct: 12, resetsAt: '2026-12-29T12:00:00.000Z' }]
          })
        }),
      (err) => err?.code === 'account_drift'
    )
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
