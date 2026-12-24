import { expect, test } from 'bun:test'
import { quoteIdentifier } from './identifier.js'
import { ChxValidationError, createSnapshot, planDiff, samePartitionBy, table } from './index.js'

const events = (partitionBy: string) => table({
  database: 'app', name: 'events', engine: 'MergeTree', orderBy: ['id'],
  columns: [{ name: 'id', type: 'UInt32' }, { name: 's', type: 'String' }],
  partitionBy,
})

test('partition literals compare by bytes in either direction', () => {
  const groups = [
    ['a\\x09b', 'a\\tb'],
    ['a\\\\tb', 'a\\x5Ctb'],
    ['a\\nb', 'a\\x0Ab'],
    ['\\0', '\\x00'],
    ['\\xFF', '\\xff'],
    ['\\xFE'],
    ['�', '\\xEF\\xBF\\xBD'],
    ['ÿ', '\\xC3\\xBF'],
    ['☃', '\\xE2\\x98\\x83'],
    ["it''s", "it\\'s", "it\\x27s"],
  ]
  const cases = groups.flatMap(group => group.map(body => ({ group, def: events(`s = '${body}'`) })))
  for (const from of cases) {
    for (const to of cases) {
      const { operations } = planDiff([from.def], [to.def])
      if (from.group === to.group) {
        expect(operations).toEqual([])
      } else {
        expect(operations).toMatchObject([{ type: 'drop_table', risk: 'danger' }, { type: 'create_table' }])
        expect(operations[1]?.sql).toContain(`PARTITION BY ${to.def.partitionBy}`)
      }
    }
  }
})

test('the entire partition expression must match, including other literals and identifier case', () => {
  const before = events("if(s = '\\x09', 'a', 'b')")
  expect(planDiff([before], [events("if(s = '\\t', 'a', 'b')")]).operations).toEqual([])
  for (const after of ["if(s = '\\t', 'b', 'a')", "if(S = '\\t', 'a', 'b')", "if(s = '\\t', 'a', 'b') + 1"]) {
    expect(planDiff([before], [events(after)]).operations[0]).toMatchObject({ type: 'drop_table', risk: 'danger' })
  }
})

test('only the literal may change in a matching partition expression', () => {
  for (const expr of ["s = ? AND id > 0", "s = ? OR id > 0", "s NOT IN (?, 'z')", "length(concat(s, ?)) % 3"]) {
    const keyed = (body: string) => events(expr.replace('?', `'${body}'`))
    const old = keyed('a\\x09b')
    expect(planDiff([old], [keyed('a\\tb')]).operations).toEqual([])
    expect(planDiff([old], [keyed('a\\nb')]).operations[0]).toMatchObject({ type: 'drop_table', risk: 'danger' })
  }
  const compact = events("if(s!='a\\x09b',-1,0)")
  expect(planDiff([compact], [events("if(s != 'a\\tb', -1, 0)")]).operations).toEqual([])
  const old = events("s != 'a\\x09b'")
  for (const expr of ["s = 'a\\tb'", "s ! = 'a\\tb'", "S != 'a\\tb'", "(s != 'a\\tb') AND id > 0"]) {
    expect(planDiff([old], [events(expr)]).operations[0]?.risk).toBe('danger')
  }
})

test('partition keys ignore punctuation spacing and redundant outer parentheses', () => {
  for (const [source, pulled, changed] of [
    ['(id,s)', '(id, s)', '(s, id)'],
    ['(toYYYYMM(ts),id)', '(toYYYYMM(ts), id)', '(toYYYYMM(ts), ID)'],
    ['(toYYYYMM( ts ))', 'toYYYYMM(ts)', 'toYear(ts)'],
    ['(id)', 'id', 'ID'],
    ['(id % 4)', 'id % 4', 'id % 5'],
    ['((id % 4))', '(id % 4)', 'id % 3'],
    ['( ( (id) ) )', 'id', 'id + 1'],
    ["((s = 'a)'))", "s = 'a)'", "s = 'a'"],
    ['(if(id>=-1,-1,-2))', 'if(id >= -1, -1, -2)', 'if(id >= -1, -1, -3)'],
    ['((id % 4, id % 3))', '(id % 4, id % 3)', '(id % 3, id % 4)'],
    ['id%4', 'id % 4', 'id % 5'],
    ['id%4', 'id % 4', 'id + 4'],
    ['id!=4', 'id != 4', 'id ! = 4'],
    ['id>-1', 'id > -1', 'id > 1'],
    ['id%-4', 'id % -4', 'id % -5'],
    ['if(id=-1,0,1)', 'if(id = -1, 0, 1)', 'if(id = 1, 0, 1)'],
    ['(id!=-1,s)', '(id != -1, s)', '(id ! = -1, s)'],
    ['id IN(1,2)', 'id IN (1, 2)', 'idIN(1,2)'],
  ] as const) {
    expect(planDiff([events(source)], [events(pulled)]).operations).toEqual([])
    expect(planDiff([events(pulled)], [events(source)]).operations).toEqual([])
    expect(planDiff([events(source)], [events(changed)]).operations[0]?.risk).toBe('danger')
  }
})

test('partition wrappers preserve tuple boundaries, internal grouping and unsupported syntax', () => {
  for (const [left, right] of [
    ['()', ''], ['(())', '()'], ['(id, s)', 'id, s'], ['(id,)', 'id,'],
    ['(id + 1) * 2', 'id + 1 * 2'], ['(id) + (id)', 'id + id'],
    ['(id /* key */)', 'id /* key */'], ['(id::String)', 'id::String'],
    ["(s = '\\q')", "s = '\\q'"], ['((id)', '(id'], ['(id))', 'id)'],
  ] as const) {
    expect(samePartitionBy(left, right)).toBe(false)
  }
})

test('spacing can change a decimal point or become data in a ClickHouse shorthand cast', () => {
  for (const [left, right] of [
    ['1.-id', '1 .-id'],
    ['s = (1)::String', 's = ( 1 )::String'],
    ['s = [1]::String', 's = [ 1 ]::String'],
    ['s = (1,2)::String', 's = ( 1 , 2 )::String'],
  ] as const) {
    expect(planDiff([events(left)], [events(right)]).operations[0]?.risk).toBe('danger')
  }
})

test('quoted partition names compare by bytes and keep case', () => {
  for (const [raw, escaped] of [
    ['`d  t`', '`d\\x20\\x20t`'],
    ['`a\u00a0b`', '`a\\xc2\\xa0b`'],
    ['“用\u2003t”', '`用\\xe2\\x80\\x83t`'],
    ["`a''b`", '`a\\x27\\x27b`'],
    ['`a``b`', '`a\\`b`'],
    ['`a\\\\b`', '`a\\x5Cb`'],
  ]) {
    const before = events(`toYYYYMM(${raw})`)
    const after = events(`toYYYYMM(${escaped})`)
    expect(planDiff([before], [after]).operations).toEqual([])
    expect(planDiff([after], [before]).operations).toEqual([])
  }
  const old = events('`d  t`')
  for (const name of ['`d t`', '`D\\x20\\x20t`', "'d\\x20\\x20t'"]) {
    expect(planDiff([old], [events(name)]).operations[0]?.risk).toBe('danger')
  }
})

test('pull can remove redundant quotes from an ordinary partition column', () => {
  for (const [source, pulled] of [
    ['`s`', 's'], ['(`id`, s)', '(id, s)'], ['(`id` % 4)', 'id % 4'],
    ['toYYYYMM(`ts`)', 'toYYYYMM(ts)'], ['toYYYYMM("ts")', 'toYYYYMM(ts)'],
    ['toYYYYMM(`date`)', 'toYYYYMM(date)'], ['(`date`, id)', '(date, id)'],
    ['toYYYYMM("timestamp")', 'toYYYYMM(timestamp)'], ['tuple(`Date`, id)', '(Date, id)'],
    ['length(`\\x73`)', 'length(s)'], ['if(`id`>0,-1,0)', 'if(id > 0, -1, 0)'],
  ] as const) {
    expect(planDiff([events(source)], [events(pulled)]).operations).toEqual([])
    expect(planDiff([events(pulled)], [events(source)]).operations).toEqual([])
  }
})

test('partition quote removal keeps literal words, syntax and genuine changes distinct', () => {
  for (const word of ['true', 'FALSE', 'NULL', 'Inf', 'infinity', 'NaN', 'not', 'interval', 'case', 'select']) {
    expect(samePartitionBy(quoteIdentifier(word), word)).toBe(false)
    expect(planDiff([events(quoteIdentifier(word))], [events(word)]).operations[0]?.risk).toBe('danger')
  }
  for (const word of ['DATE', 'timestamp']) {
    for (const space of ['', ' ']) {
      const literal = `${space}'2024-01-01'`
      expect(samePartitionBy(word + literal, quoteIdentifier(word) + literal)).toBe(false)
    }
  }
  for (const caller of ['dateDiff', '`dateDiff`', '"date_add"', '`timestampAdd`', '`\\x64ateDiff`']) {
    const unit = events(`${caller}(day, a, b)`)
    const column = events(`${caller}(\`day\`, a, b)`)
    expect(planDiff([unit], [column]).operations[0]?.risk).toBe('danger')
    expect(planDiff([column], [unit]).operations[0]?.risk).toBe('danger')
  }
  for (const [source, changed] of [
    ['`s`', 'S'], ['`id`', "'id'"], ['`a.b`', 'a.b'], ['`id`', 'id + 1'],
    ['`length`(s)', 'length(s)'], ['toYYYYMM(`ts`)', 'toYear(ts)'],
    ['`not` + 1', 'not + 1'],
    ['`id`::String', 'id::String'],
  ] as const) {
    expect(planDiff([events(source)], [events(changed)]).operations[0]?.risk, source).toBe('danger')
    expect(samePartitionBy(changed, source)).toBe(false)
  }
  expect(samePartitionBy('`id` /* key */', 'id /* key */')).toBe(false)
})

test('whole partition tuples can lose the constructor on pull', () => {
  for (const [source, pulled] of [
    ['tuple(id, s)', '(id, s)'],
    ['tuple(`id`, `s`)', '(id, s)'],
    ['tuple("id", s, S)', '(id,s,S)'],
    ['tuple(toYYYYMM(ts), id)', '(toYYYYMM(ts), id)'],
    ['tuple(id % 4, s)', '(id % 4, s)'],
    ['tuple(toDate(ts), id, s)', '(toDate(ts), id, s)'],
    ['tuple(length(s), id)', '(length(s), id)'],
    ['tuple(toYYYYMM(ts), id % 16)', '(toYYYYMM(ts), id % 16)'],
    ['tuple(toYYYYMM(ts), toDate(ts))', '(toYYYYMM(ts), toDate(ts))'],
    ['tuple(id % 4, length(s))', '(id % 4, length(s))'],
  ] as const) {
    expect(planDiff([events(source)], [events(pulled)]).operations).toEqual([])
    expect(planDiff([events(pulled)], [events(source)]).operations).toEqual([])
    expect(createSnapshot([events(source)]).definitions).toMatchObject([{ partitionBy: source }])
  }
  for (const args of [
    '', 'id', 'id,', 'id,s,', 'id,,s', '[id,s]', '(id,s)', '(id),s', 'id, (s)',
    '1,2', "'a,b'", 'id, true', 'id, s::String', 'id, /* key */ s', 'id, CAST(s AS String)',
    'id,tuple(s)', 'id,Tuple(id,s)', 'id,(id,s)', 'id,f((s))', 'id,f(g(s))', 'id,f(1)',
    'id, f(s),', 'id, id %', 'id, id % 0', 'id, id % -4', 'length(s)', 'id % 4', 'id,(id % 4)',
  ]) {
    expect(samePartitionBy(`tuple(${args})`, `(${args})`)).toBe(false)
  }
  for (const [source, changed] of [
    ['tuple(id,s)', '(s,id)'], ['tuple(id,s)', '(id,S)'], ['tuple(id,s)', 'id,s'],
    ['tuple(id,s)', '(id,s) + 1'], ['tuple(id,s) + 1', '(id,s) + 1'],
    ['f(tuple(id,s))', 'f((id,s))'], ['tuple(id,s)::String', '(id,s)::String'],
    ['Tuple(id,s)', '(id,s)'], ['`tuple`(id,s)', '(id,s)'],
    ['tuple(toYYYYMM(ts), id)', '(toYear(ts), id)'], ['tuple(id % 4, s)', '(id % 5, s)'],
    ['tuple(toDate(ts), id, s)', '(toDate(ts), s, id)'], ['tuple(length(s), id)', '(length(S), id)'],
    ['tuple(toYYYYMM(ts), id % 16)', '(toYYYYMM(ts), id % 8)'],
    ['tuple(toYYYYMM(ts), toDate(ts))', '(toDate(ts), toYYYYMM(ts))'],
    ['tuple(id % 4, length(s))', '(id % 4, length(S))'],
  ] as const) {
    expect(planDiff([events(source)], [events(changed)]).operations[0]?.risk).toBe('danger')
    expect(samePartitionBy(changed, source)).toBe(false)
  }
})

test('partition text must be representable in UTF-8 before planning', () => {
  const old = events('toYYYYMM(`d�`)')
  for (const sql of ['toYYYYMM(`d\ud800`)', "s = '\udfff'", "s = '\\t\ud800'"]) {
    expect(() => planDiff([old], [events(sql)])).toThrow(ChxValidationError)
  }
  for (const sql of ['toYYYYMM(`d😀`)', 'toYYYYMM(`d�`)', "s = '\\xFF'"]) {
    expect(planDiff([], [events(sql)]).operations.at(-1)?.sql).toContain(`PARTITION BY ${sql}`)
  }
})

test('unsupported or malformed partition expressions fall back to exact comparison', () => {
  for (const sql of [
    "s = '\\t", "s = '\\t\\x0'", "s = '\\t\\xZZ'", "s = '\\t\\q'", "s = '\\t\\u0041'",
    "s = '\\t' 'suffix'", "s = '\\t' $", "s = b'\\t'", "s = '\\t'name", "s IN ('\\t', 'z']", "if(s = '\\t', '\\xQQ', 'z')",
    "s = $$\\t$$", "s = ‘\\t’", "s = x'\\t'", "(s = '\\t'", "s = '\\t';",
    "`a\\xZZ` = '\\t'", "`a\\q` = '\\t'", "`a\\N` = '\\t'", "`a\\ b` = '\\t'",
  ]) {
    const old = events(sql)
    expect(planDiff([old], [old]).operations).toEqual([])
    expect(planDiff([old], [events(sql.replace('\\t', '\\x09'))]).operations[0]).toMatchObject({
      type: 'drop_table', risk: 'danger',
    })
  }
})

test('partition comparisons preserve spaces and read heredocs and curly quotes literally', () => {
  const two = events("s = 'A  B'")
  const single = events("s = 'A B'")
  const escaped = events(String.raw`s = 'A\x20\x20B'`)
  expect(createSnapshot([two]).definitions).toMatchObject([{ partitionBy: two.partitionBy }])
  expect(planDiff([], [two]).operations.at(-1)?.sql).toContain("PARTITION BY s = 'A  B'")
  expect(planDiff([single], [escaped]).operations[0]?.risk).toBe('danger')
  expect(() => planDiff([single], [two])).toThrow(ChxValidationError)
  for (const sql of ["'A  B'", '‘A  B’', '$$A  B$$', '$tag$A  B$tag$']) {
    const raw = events(`s = ${sql}`)
    expect(planDiff([raw], [escaped]).operations).toEqual([])
    expect(planDiff([raw], [single]).operations[0]?.risk).toBe('danger')
  }
  for (const sql of ["'\t'", '‘\t’', '$$\t$$', '$tag$\t$tag$']) {
    expect(planDiff([events(`s = ${sql}`)], [events("s = '\\t'")]).operations).toEqual([])
  }
  for (const sql of ['‘\\t’', '$$\\t$$', '$tag$\\t$tag$']) {
    const raw = events(`s = ${sql}`)
    expect(planDiff([raw], [events("s = '\\\\t'")]).operations).toEqual([])
    expect(planDiff([raw], [events("s = '\\t'")]).operations[0]?.risk).toBe('danger')
  }
})

test('a surrounding edit cannot hide a legacy partition correction', () => {
  const before = events("s = 'A B'")
  const after = events("if(s = 'A  B', 1, 0)")
  expect(() => planDiff([before], [after])).toThrow(ChxValidationError)

  const explicit = events("if(s = 'A\\x20\\x20B', 1, 0)")
  expect(planDiff([before], [explicit]).operations[0]?.risk).toBe('danger')

  const escaped = events("if(s = 'A B', 'A\\x20\\x20B', 'other')")
  const raw = events("if(s = 'A B', 'A  B', 'other')")
  expect(planDiff([escaped], [raw]).operations).toEqual([])
})

test('only bare partition operands adopt literal spellings from ClickHouse', () => {
  for (const [left, right] of [
    ['if(flag = TRUE, toYYYYMM(ts), 0)', 'if(flag = true, toYYYYMM(ts), 0)'],
    ['if(f = NaN, 0, 1)', 'if(f = nan, 0, 1)'],
    ['cityHash64(id, -Inf)', 'cityHash64(id, -inf)'],
    ['id + Inf', 'id + inf'],
  ] as const) {
    expect(samePartitionBy(left, right)).toBe(true)
    expect(samePartitionBy(right, left)).toBe(true)
  }
  const key = (arg: string) => events(`cityHash64(id, ${arg})`)
  for (const [source, pulled] of [
    ['Inf', 'inf'], ['TRUE', 'true'], ['FALSE', 'false'], ['NaN', 'nan'],
    ['Infinity', 'inf'], ['INFINITY', 'inf'], ['infinity', 'inf'],
  ] as const) {
    expect(planDiff([key(source)], [key(pulled)]).operations).toEqual([])
    expect(planDiff([key(pulled)], [key(source)]).operations).toEqual([])
    expect(planDiff([key(source)], [key(`\`${pulled}\``)]).operations[0]?.risk).toBe('danger')
  }
  for (const [left, right] of [
    ['true', 'false'], ['inf', 'nan'], ['ID', 'id'], ['`Inf`', '`inf`'],
    ['x.Inf', 'x.inf'], ['Inf.x', 'inf.x'], ['Inf(id)', 'inf(id)'],
    ['id AS Inf', 'id AS inf'], ['Inf::String', 'inf::String'], ['id = Inf', 'id = nan'],
    ['id = Inf', 'id = (inf)'], ['id = Inf', 'id = `inf`'], ['id = Inf(x)', 'id = inf(x)'],
    ['id = Inf::String', 'id = inf::String'], ['(id = Inf', '(id = inf'], ["Inf + 'x", "inf + 'x"],
  ] as const) {
    expect(planDiff([key(left)], [key(right)]).operations[0]?.risk).toBe('danger')
  }
})
