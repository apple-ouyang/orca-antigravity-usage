import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_SUBSCRIPTION_CSV_PATH = null

export function expandCsvPath(rawPath, home = homedir()) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!trimmed) {
    return null
  }
  if (trimmed === '~') {
    return home
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return trimmed
}

/** RFC-4180 CSV parser supporting quoted fields and commas inside quotes. */
export function parseCsvRows(text) {
  const rows = []
  let row = []
  let cell = ''
  let inQuotes = false
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      if (source[i + 1] === '\n') {
        i += 1
      }
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((value) => value.trim().length > 0))
}

const ULTRA_20X_PATTERN = /20x|30\s*tb|200\s*刀/i
const ULTRA_5X_PATTERN = /5x|100\s*刀/i

/** True when a plan mentions Ultra without specifying 20x or 5x. */
export function isAmbiguousUltraPlan(rawProduct) {
  const text = String(rawProduct ?? '').trim()
  if (!text || !/ultra/i.test(text)) {
    return false
  }
  return !ULTRA_20X_PATTERN.test(text) && !ULTRA_5X_PATTERN.test(text)
}

/** Normalize a verbose subscription product description into a concise plan badge. */
export function normalizePlanLabel(rawProduct) {
  const text = String(rawProduct ?? '').trim()
  if (!text) {
    return null
  }
  if (/ultra/i.test(text)) {
    const isFamily = /家庭组|family/i.test(text)
    if (ULTRA_20X_PATTERN.test(text)) {
      return isFamily ? 'Ultra 20x（家庭组）' : 'Ultra 20x'
    }
    if (ULTRA_5X_PATTERN.test(text)) {
      return isFamily ? 'Ultra 5x（家庭组）' : 'Ultra 5x'
    }
    // Never emit an ambiguous bare "Ultra" (or "Ultra 家庭组") without 20x/5x.
    return null
  }
  if (/\bpro\b|ai\s*pro/i.test(text)) {
    if (/家庭组|family/i.test(text)) {
      return 'Pro（家庭组）'
    }
    return 'Pro'
  }
  if (/\bfree\b|免费/i.test(text)) {
    return 'Free'
  }
  return text.length > 24 ? `${text.slice(0, 24)}…` : text
}

/** Extract YYYY-MM-DD expiry date and optional parenthetical note (e.g. 预计). */
export function parseExpiryDate(rawValue) {
  const text = String(rawValue ?? '').trim()
  if (!text) {
    return { expiresAt: null, expiryNote: null }
  }
  const match = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text)
  if (!match) {
    return { expiresAt: null, expiryNote: null }
  }
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { expiresAt: null, expiryNote: null }
  }
  const pad = (n) => (n < 10 ? `0${n}` : String(n))
  const expiresAt = `${year}-${pad(month)}-${pad(day)}`
  const noteMatch = /[（(]([^（）()]+)[）)]/.exec(text)
  const expiryNote = noteMatch ? noteMatch[1].trim().slice(0, 20) : null
  return { expiresAt, expiryNote }
}

/**
 * Parse only safe non-secret columns (email, product/plan, expiry date, status) from
 * a subscription ledger CSV. Never reads notes or other columns that may hold passwords.
 */
export function parseSubscriptionLedgerCsv(csvText) {
  const rows = parseCsvRows(csvText)
  if (rows.length < 2) {
    return new Map()
  }
  const headers = rows[0].map((col) => col.trim())
  const idxEmail = headers.findIndex((col) => col === '邮箱' || /^email$/i.test(col))
  const idxProduct = headers.findIndex((col) => col === '产品' || /^(product|plan|tier)$/i.test(col))
  const idxExpiry = headers.findIndex((col) => col === '到期日期' || /^(expires?_?at|expiry)$/i.test(col))
  const idxStatus = headers.findIndex((col) => col === '状态' || /^status$/i.test(col))
  if (idxEmail < 0) {
    return new Map()
  }
  const map = new Map()
  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i]
    const email = String(cols[idxEmail] ?? '').trim().toLowerCase()
    if (!email || !email.includes('@')) {
      continue
    }
    const rawProduct = idxProduct >= 0 ? String(cols[idxProduct] ?? '').trim() : ''
    const rawExpiry = idxExpiry >= 0 ? String(cols[idxExpiry] ?? '').trim() : ''
    const rawStatus = idxStatus >= 0 ? String(cols[idxStatus] ?? '').trim() : ''
    const plan = normalizePlanLabel(rawProduct)
    const { expiresAt, expiryNote } = parseExpiryDate(rawExpiry)
    const autoRenew = /自动续订|auto[- ]?renew/i.test(rawStatus)
    map.set(email, {
      plan,
      expiresAt,
      expiryNote: expiryNote ?? (autoRenew ? '自动续订' : null),
      autoRenew
    })
  }
  return map
}

export function loadSubscriptionLedger(options = {}) {
  const rawPath = options.csvPath ?? options.env?.AGY_SUBSCRIPTION_CSV ?? DEFAULT_SUBSCRIPTION_CSV_PATH
  const filePath = expandCsvPath(rawPath, options.home)
  if (!filePath) {
    return new Map()
  }
  const read = options.readFile ?? ((p) => readFileSync(p, 'utf8'))
  try {
    return parseSubscriptionLedgerCsv(read(filePath))
  } catch {
    return new Map()
  }
}

export function sanitizeAccountMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const rawPlan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim().slice(0, 32) : null
  const plan = rawPlan ? normalizePlanLabel(rawPlan) : null
  const { expiresAt } = parseExpiryDate(raw.expiresAt)
  const expiryNote = typeof raw.expiryNote === 'string' && raw.expiryNote.trim() ? raw.expiryNote.trim().slice(0, 20) : null
  const autoRenew = raw.autoRenew === true
  if (!plan && !expiresAt && !expiryNote) {
    return null
  }
  return { plan, expiresAt, expiryNote, autoRenew }
}
