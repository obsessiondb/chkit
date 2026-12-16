import { Data, Effect, Result, Schema, type SchemaIssue } from 'effect'
import { HttpClient, HttpClientRequest, type HttpClientError } from 'effect/http'

import { requestEffect } from './effect-request.js'
import { isOperationLabel } from './source-context.js'

export class JsonShapeError extends Data.TaggedError('JsonShapeError')<{
  path: readonly (string | number)[]
  label?: string
}> {
  override get message() {
    return `Unexpected JSON response at $${this.path.map((key) => `[${JSON.stringify(key)}]`).join('')}.`
  }
}

type Guard<S extends Schema.Constraint> =
  [S['Encoded'], S['Type']] extends [S['Type'], S['Encoded']] ? unknown : never

/** Check a parsed response without projecting it. Effect inputs must already produce JSON inside the attempt. */
export function json<S extends Schema.Constraint, E = never, R = never>(
  label: string,
  options: { replay: 'safe' | 'never'; schema: S & Guard<S> },
  input: HttpClientRequest.HttpClientRequest | Effect.Effect<unknown, E, R>,
) {
  if (!isOperationLabel(label)) {
    throw new TypeError('Sync.json requires a stable operation label such as issues.list.')
  }
  const { replay, schema } = options
  if (replay !== 'safe' && replay !== 'never') throw new TypeError("Sync.json requires replay 'safe' or 'never'.")
  const valid = Schema.is<S>(schema)
  const read: Effect.Effect<unknown, E | HttpClientError.HttpClientError, R | HttpClient.HttpClient> =
    HttpClientRequest.isHttpClientRequest(input)
      ? Effect.flatMap(HttpClient.execute(input), (response) => response.json)
      : input
  return Effect.flatMap(requestEffect(label, { replay }, read), (value) =>
    valid(value) ? Effect.succeed(value) : Effect.fail(new JsonShapeError({ label, path: failurePath(schema, value) })),
  )
}

function failurePath(schema: Schema.Constraint, value: unknown) {
  const result = Schema.decodeUnknownResult(Schema.toType(schema))(value)
  const path: (string | number)[] = []
  if (Result.isSuccess(result)) return path
  let issue: SchemaIssue.Issue = result.failure.issue
  // Only report declared fields and array positions. Record keys can contain provider data.
  while (issue._tag === 'Composite') {
    const { ast, issues } = issue
    const first: SchemaIssue.Issue = issues[0]
    if (first._tag !== 'Pointer' || first.path.length !== 1) break
    const key = first.path[0]
    if (ast._tag === 'Objects' && typeof key === 'string' && ast.propertySignatures.some((field) => field.name === key)) {
      path.push(key)
    } else if (ast._tag === 'Arrays' && typeof key === 'number') {
      path.push(key)
    } else break
    issue = first.issue
  }
  return path
}
