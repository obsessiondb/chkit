// Bare words ClickHouse reads as literals (any case), whatever the columns.
export const LITERAL_WORDS: ReadonlySet<string> = new Set(['false', 'inf', 'infinity', 'nan', 'null', 'true'])

// Clause words such as `left`, `format` or `settings` are not here: ClickHouse 26.3 reads a bare one as its column.
// `values` is: from 26.4, `(values(c))` is a subquery over SQL-standard VALUES.
export const EXPRESSION_KEYWORDS: ReadonlySet<string> = new Set([
  'all', 'and', 'any', 'array', 'as', 'asc', 'ascending', 'between', 'both', 'by', 'case', 'cast', 'collate',
  'columns', 'current', 'date', 'desc', 'descending', 'distinct', 'div', 'else', 'end', 'escape', 'except',
  'exists', 'extract', 'filter', 'first', 'following', 'for', 'from', 'global', 'ignore', 'ilike', 'in',
  'interval', 'is', 'lambda', 'last', 'leading', 'like', 'mod', 'not', 'nulls', 'or', 'order', 'over',
  'partition', 'position', 'preceding', 'range', 'regexp', 'replace', 'respect', 'row', 'rows', 'select',
  'substring', 'then', 'ties', 'timestamp', 'trailing', 'trim', 'unbounded', 'values', 'when', 'where', 'window',
  'with', 'within',
])

export const SPECIAL_ARGUMENT_FUNCTIONS: ReadonlySet<string> = new Set([
  'date_add', 'date_diff', 'date_part', 'date_sub', 'date_trunc', 'dateadd', 'datediff', 'datepart', 'datesub',
  'datetrunc', 'extract', 'timestamp_add', 'timestamp_diff', 'timestamp_sub', 'timestampadd', 'timestampdiff',
  'timestampsub',
])
