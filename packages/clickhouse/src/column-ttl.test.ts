import { expect, test } from 'bun:test'
import { parseColumnTTLs } from './create-table-parser.js'

test('reads each column TTL and no name, default, index or table clause that looks like one', () => {
  const columns = [
    '`id` UInt64',
    '`ttl` DateTime DEFAULT ts',
    '`plain` DateTime DEFAULT ttl',
    '`own` DateTime DEFAULT ttl TTL ttl',
    '`both` UInt8 DEFAULT (ttl > ts) AND (ttl < ts) TTL ts + toIntervalDay(1)',
    '`like` UInt8 ALIAS \'a\' LIKE ttl',
    "`full` LowCardinality(String) DEFAULT 'TTL x' COMMENT 'a TTL b' CODEC(ZSTD(1)) TTL ts + toIntervalDay(if(id = 1, 2, 3)) SETTINGS (min_compress_block_size = 1000)",
    "`n.a` Array(UInt8) TTL ts + toIntervalDay(if(full = 'a  b', 1, 2))",
    '`index` UInt8',
  ]
  const query = `CREATE TABLE db.t (${columns.join(', ')}, INDEX index ttl TYPE minmax GRANULARITY 1) ENGINE = MergeTree ORDER BY id TTL ts`
  expect([...parseColumnTTLs(query, columns.length)]).toEqual([
    ['own', 'ttl'],
    ['both', 'ts + toIntervalDay(1)'],
    ['full', 'ts + toIntervalDay(if(id = 1, 2, 3))'],
    ['n.a', "ts + toIntervalDay(if(full = 'a\\x20\\x20b', 1, 2))"],
  ])
})
