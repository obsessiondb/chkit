// Bare words ClickHouse reads as literals (any case), whatever the columns.
export const LITERAL_WORDS: ReadonlySet<string> = new Set(['false', 'inf', 'infinity', 'nan', 'null', 'true'])

// Keywords of ClickHouse's expression grammar (operators, literals and the
// words of CASE, INTERVAL, DATE, CAST, EXTRACT, subqueries and windows): a
// bare one may not read a column of that name, so its expression is not
// plain, and neither is a call to one outside `KEYWORD_FUNCTIONS`. A quoted
// name reads such a column. Query clause and join words (`left`, `right`,
// `format`, `offset`, `settings`...) are not here: ClickHouse 26.3 reads a
// bare one as its column and a call to one as a function, and their clause
// uses (`... FORMAT JSON`, `LIMIT 1 OFFSET 2`) follow an operand, which is
// not plain anyway. `values` is: from 26.4, `(values(c))` is a subquery over
// SQL-standard VALUES, and so is `(values - 1)` before 26.4.3.
export const EXPRESSION_KEYWORDS: ReadonlySet<string> = new Set([
  'all', 'and', 'any', 'array', 'as', 'asc', 'ascending', 'between', 'both', 'by', 'case', 'cast', 'collate',
  'columns', 'current', 'date', 'desc', 'descending', 'distinct', 'div', 'else', 'end', 'escape', 'except',
  'exists', 'extract', 'filter', 'first', 'following', 'for', 'from', 'global', 'ignore', 'ilike', 'in',
  'interval', 'is', 'lambda', 'last', 'leading', 'like', 'mod', 'not', 'nulls', 'or', 'order', 'over',
  'partition', 'position', 'preceding', 'range', 'regexp', 'replace', 'respect', 'row', 'rows', 'select',
  'substring', 'then', 'ties', 'timestamp', 'trailing', 'trim', 'unbounded', 'values', 'when', 'where', 'window',
  'with', 'within',
])

// Functions whose arguments can be units or keywords (`date_add(day, 1, ts)`,
// `dateDiff(hour, a, b)`, `EXTRACT(day FROM ts)`): a call to one, in any
// case and with any arguments, is not plain.
export const SPECIAL_ARGUMENT_FUNCTIONS: ReadonlySet<string> = new Set([
  'date_add', 'date_diff', 'date_part', 'date_sub', 'date_trunc', 'dateadd', 'datediff', 'datepart', 'datesub',
  'datetrunc', 'extract', 'timestamp_add', 'timestamp_diff', 'timestamp_sub', 'timestampadd', 'timestampdiff',
  'timestampsub',
])
