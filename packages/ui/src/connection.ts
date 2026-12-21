// Shared by the dependency-free launcher and the browser bundle.
export interface ConnectionFields {
  endpoint: string
  database: string
  user: string
  password: string
}

export function endpointUrl(value: string) {
  const url = new URL(value)
  if (
    url.username ||
    url.password ||
    value.includes('?') ||
    value.includes('#') ||
    !/^https?:\/\/[^/\\\s]/i.test(value) ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    )
  ) {
    throw new Error('Use HTTPS or local HTTP, without credentials or URL parameters.')
  }
  return url
}
