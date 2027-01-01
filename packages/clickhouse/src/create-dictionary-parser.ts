import { isTrivia, literalDefaultFingerprint, splitTopLevelComma, stringLiteralValue, tokenizeSQL, type SQLToken } from '@chkit/core'

export interface ParsedDictionaryAttribute {
  name: string
  type: string
  default?: string | number
  expression?: string
  hierarchical?: boolean
  bidirectional?: boolean
  injective?: boolean
  isObjectId?: boolean
}

const MODIFIER_KEYWORDS = [
  'DEFAULT',
  'EXPRESSION',
  'HIERARCHICAL',
  'BIDIRECTIONAL',
  'INJECTIVE',
  'IS_OBJECT_ID',
]

const PAREN_CLAUSES = new Set(['SOURCE', 'LAYOUT', 'LIFETIME', 'RANGE', 'SETTINGS'])

interface ParenGroup {
  open: number
  close: number
}

interface DictionaryStatement {
  attributes: ParenGroup
  primaryKey?: { start: number; end: number }
  clauses: Map<string, ParenGroup[]>
}

/** Undefined when the statement cannot be read whole. */
function locateDictionaryStatement(query: string): DictionaryStatement | undefined {
  const allTokens = tokenizeSQL(query)
  if (allTokens.some((token) => !token.terminated)) return undefined
  const tokens = allTokens.filter((token) => !isTrivia(token))
  const clauses = new Map<string, ParenGroup[]>()
  let sawDictionary = false
  let attributesOpen: number | undefined
  let attributes: ParenGroup | undefined
  let attributesEnd = -1
  let primaryKey: { start: number; end: number } | undefined
  let clause: { keyword: string; open: number } | undefined
  let depth = 0
  for (const [i, token] of tokens.entries()) {
    if (depth === 0 && attributes) primaryKey = trackPrimaryKey(tokens, i, attributesEnd, primaryKey, query.length)
    if (token.kind === 'punctuation' && token.text === '(') {
      const keyword = upperWord(tokens[i - 1])
      if (depth === 0 && sawDictionary && attributesOpen === undefined) attributesOpen = token.start
      else if (depth === 0 && attributes && keyword !== undefined && PAREN_CLAUSES.has(keyword)) {
        clause = { keyword, open: token.start }
      }
      depth += 1
    } else if (token.kind === 'punctuation' && token.text === ')') {
      depth -= 1
      if (depth < 0) return undefined
      if (depth === 0 && !attributes && attributesOpen !== undefined) {
        attributes = { open: attributesOpen, close: token.start }
        attributesEnd = i
      } else if (depth === 0 && clause) {
        clauses.set(clause.keyword, [...(clauses.get(clause.keyword) ?? []), { open: clause.open, close: token.start }])
        clause = undefined
      }
    } else if (depth === 0 && upperWord(token) === 'DICTIONARY') {
      sawDictionary = true
    }
  }
  if (depth !== 0 || !attributes) return undefined
  return { attributes, primaryKey, clauses }
}

function trackPrimaryKey(
  tokens: SQLToken[],
  i: number,
  attributesEnd: number,
  primaryKey: { start: number; end: number } | undefined,
  endOfQuery: number
): { start: number; end: number } | undefined {
  const token = tokens[i]
  if (!token) return primaryKey
  if (i === attributesEnd + 2 && upperWord(token) === 'KEY' && upperWord(tokens[i - 1]) === 'PRIMARY') {
    return { start: token.end, end: endOfQuery }
  }
  if (primaryKey?.end === endOfQuery && startsClauseAfterPrimaryKey(tokens, i)) {
    return { start: primaryKey.start, end: token.start }
  }
  return primaryKey
}

function upperWord(token: SQLToken | undefined): string | undefined {
  return token?.kind === 'identifier' ? token.text.toUpperCase() : undefined
}

function startsClauseAfterPrimaryKey(tokens: SQLToken[], i: number): boolean {
  const word = upperWord(tokens[i])
  if (word === 'COMMENT' || tokens[i]?.text === ';') return true
  return word !== undefined && PAREN_CLAUSES.has(word) && tokens[i + 1]?.text === '('
}

export function parseAttributeListTextFromCreateDictionaryQuery(query: string | undefined): string | undefined {
  if (!query) return undefined
  const statement = locateDictionaryStatement(query)
  if (!statement) return undefined
  const body = query.slice(statement.attributes.open + 1, statement.attributes.close).trim()
  return body.length > 0 ? body : undefined
}

function extractKeywordParenBody(query: string, keyword: string): string | undefined {
  const group = findKeywordParenGroup(query, keyword)
  return group ? query.slice(group.open + 1, group.close).trim() : undefined
}

/** Undefined unless the statement has exactly one, so `SOURCE` is never masked in the wrong place. */
function findKeywordParenGroup(query: string, keyword: string): ParenGroup | undefined {
  const groups = locateDictionaryStatement(query)?.clauses.get(keyword)
  return groups?.length === 1 ? groups[0] : undefined
}

// Top level only: `Decimal(9, 2)` is part of the type.
function splitAttributeTypeAndModifiers(rest: string): { type: string; tail: string } {
  let depth = 0
  let inString = false
  let stringQuote = "'"
  for (let i = 0; i < rest.length; i += 1) {
    const char = rest[i]
    if (!char) continue
    if (inString) {
      if (char === stringQuote && rest[i - 1] !== '\\') inString = false
      continue
    }
    if (char === "'" || char === '"') {
      inString = true
      stringQuote = char
      continue
    }
    if (char === '(') {
      depth += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      continue
    }
    const prevChar = rest[i - 1]
    if (depth === 0 && /[A-Za-z_]/.test(char) && (i === 0 || /\s/.test(prevChar ?? ' '))) {
      const remainder = rest.slice(i)
      for (const keyword of MODIFIER_KEYWORDS) {
        if (new RegExp(`^${keyword}\\b`, 'i').test(remainder)) {
          return { type: rest.slice(0, i).trim(), tail: remainder.trim() }
        }
      }
    }
  }
  return { type: rest.trim(), tail: '' }
}

function consumeQuotedOrBareValue(text: string, isDefault = false): { value: string | number; rest: string } {
  const trimmed = text.trimStart()
  if (trimmed.startsWith("'")) {
    const token = tokenizeSQL(trimmed)[0]
    const value = token && stringLiteralValue(token)
    if (!token || value === undefined) throw new Error('Malformed dictionary literal')
    const rest = trimmed.slice(token.end)
    // Dictionary settings are rendered with backslashes as written.
    if (!isDefault) return { value: token.text.slice(1, -1).replace(/\\'|''/g, "'"), rest }
    // renderDefault would take a literal that starts with `fn:` for an expression.
    if (literalDefaultFingerprint(token.text) === undefined || value.startsWith('fn:')) {
      return { value: `fn:${token.text}`, rest }
    }
    return { value, rest }
  }
  const match = trimmed.match(/^\S+/)
  const token = match?.[0] ?? ''
  const rest = trimmed.slice(token.length)
  const num = Number(token)
  return { value: token !== '' && !Number.isNaN(num) ? num : token, rest }
}

function applyAttributeModifiers(attribute: ParsedDictionaryAttribute, tail: string): void {
  let remaining = tail.trim()
  while (remaining.length > 0) {
    if (/^DEFAULT\b/i.test(remaining)) {
      remaining = remaining.replace(/^DEFAULT\s+/i, '')
      const { value, rest } = consumeQuotedOrBareValue(remaining, true)
      attribute.default = value
      remaining = rest.trim()
      continue
    }
    if (/^EXPRESSION\b/i.test(remaining)) {
      remaining = remaining.replace(/^EXPRESSION\s+/i, '')
      const { type: expression, tail: exprRest } = splitAttributeTypeAndModifiers(remaining)
      attribute.expression = expression
      remaining = exprRest.trim()
      continue
    }
    if (/^HIERARCHICAL\b/i.test(remaining)) {
      attribute.hierarchical = true
      remaining = remaining.replace(/^HIERARCHICAL\b/i, '').trim()
      continue
    }
    if (/^BIDIRECTIONAL\b/i.test(remaining)) {
      attribute.bidirectional = true
      remaining = remaining.replace(/^BIDIRECTIONAL\b/i, '').trim()
      continue
    }
    if (/^INJECTIVE\b/i.test(remaining)) {
      attribute.injective = true
      remaining = remaining.replace(/^INJECTIVE\b/i, '').trim()
      continue
    }
    if (/^IS_OBJECT_ID\b/i.test(remaining)) {
      attribute.isObjectId = true
      remaining = remaining.replace(/^IS_OBJECT_ID\b/i, '').trim()
      continue
    }
    break
  }
}

export function parseDictionaryAttributesFromCreateDictionaryQuery(
  query: string | undefined
): ParsedDictionaryAttribute[] {
  const body = parseAttributeListTextFromCreateDictionaryQuery(query)
  if (!body) return []
  const attributes: ParsedDictionaryAttribute[] = []
  for (const part of splitTopLevelComma(body)) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const nameMatch = trimmed.match(/^(?:`([^`]+)`|([A-Za-z_]\w*))\s+([\s\S]+)$/)
    if (!nameMatch) continue
    const name = (nameMatch[1] ?? nameMatch[2] ?? '').trim()
    const rest = (nameMatch[3] ?? '').trim()
    if (!name || !rest) continue
    const { type, tail } = splitAttributeTypeAndModifiers(rest)
    if (!type) continue
    const attribute: ParsedDictionaryAttribute = { name, type }
    applyAttributeModifiers(attribute, tail)
    attributes.push(attribute)
  }
  return attributes
}

export function parseDictionaryPrimaryKeyFromCreateDictionaryQuery(
  query: string | undefined
): string[] {
  if (!query) return []
  const primaryKey = locateDictionaryStatement(query)?.primaryKey
  const raw = primaryKey ? query.slice(primaryKey.start, primaryKey.end).trim() : ''
  if (!raw) return []
  return splitTopLevelComma(raw)
    .map((part) => part.trim().replace(/^`|`$/g, ''))
    .filter(Boolean)
}

export function parseSourceFromCreateDictionaryQuery(query: string | undefined): string | undefined {
  if (!query) return undefined
  return extractKeywordParenBody(query, 'SOURCE')
}

export function replaceSourceInCreateDictionaryQuery(query: string, body: string): string | undefined {
  const group = findKeywordParenGroup(query, 'SOURCE')
  return group ? `${query.slice(0, group.open + 1)}${body}${query.slice(group.close)}` : undefined
}

export function parseLayoutFromCreateDictionaryQuery(query: string | undefined): string | undefined {
  if (!query) return undefined
  return extractKeywordParenBody(query, 'LAYOUT')
}

export function parseLifetimeFromCreateDictionaryQuery(query: string | undefined): string | undefined {
  if (!query) return undefined
  return extractKeywordParenBody(query, 'LIFETIME')
}

function stripBackticks(value: string): string {
  const trimmed = value.trim()
  return trimmed.startsWith('`') && trimmed.endsWith('`') ? trimmed.slice(1, -1) : trimmed
}

export function parseDictionaryRangeFromCreateDictionaryQuery(
  query: string | undefined
): { min: string; max: string } | undefined {
  if (!query) return undefined
  const body = extractKeywordParenBody(query, 'RANGE')
  if (!body) return undefined
  const match = /^MIN\s+(\S+)\s+MAX\s+(\S+)$/i.exec(body.trim())
  if (!match?.[1] || !match[2]) return undefined
  return { min: stripBackticks(match[1]), max: stripBackticks(match[2]) }
}

export function parseDictionarySettingsFromCreateDictionaryQuery(
  query: string | undefined
): Record<string, string | number> | undefined {
  if (!query) return undefined
  const body = extractKeywordParenBody(query, 'SETTINGS')
  if (!body) return undefined
  const out: Record<string, string | number> = {}
  for (const part of splitTopLevelComma(body)) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const key = part.slice(0, eq).trim()
    if (!key) continue
    const { value } = consumeQuotedOrBareValue(part.slice(eq + 1).trim())
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}
