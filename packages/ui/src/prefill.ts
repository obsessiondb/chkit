import { type ConnectionFields, endpointUrl } from './connection.js'
import { find } from './dom.js'

export function setupPrefill(form: HTMLFormElement, signal: AbortSignal) {
  const endpoint = find<HTMLInputElement>(form, '#endpoint')
  const database = find<HTMLInputElement>(form, '#database')
  const user = find<HTMLInputElement>(form, '#user')
  const password = find<HTMLInputElement>(form, '#password')
  const notice = find(form, '#prefill')
  const error = find(form, '#login-error')
  let pending: ConnectionFields | undefined

  // Keep the environment password out of the DOM, including autofill and
  // form restoration. The placeholder only indicates a pending password.
  function clear() {
    pending = undefined
    password.removeAttribute('placeholder')
    notice.hidden = true
    find(notice, 'span').textContent = ''
  }
  form.oninput = (event) => {
    clear()
    if (event.target !== password) password.value = ''
  }
  form.onreset = clear
  signal.addEventListener(
    'abort',
    () => {
      clear()
      password.value = ''
    },
    { once: true }
  )

  if (location.hash.startsWith('#launch=')) void activate()

  async function activate() {
    const token = location.hash.slice('#launch='.length)
    window.history.replaceState(null, '', '/')
    form.inert = true
    try {
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error()
      const response = await fetch('/connection', {
        method: 'POST',
        mode: 'same-origin',
        referrerPolicy: 'same-origin',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      if (!response.ok) throw new Error()
      const fields: ConnectionFields = await response.json()
      signal.throwIfAborted()
      endpoint.value = endpointUrl(fields.endpoint).href
      database.value = fields.database
      user.value = fields.user
      password.value = ''
      if (fields.password) password.placeholder = '••••••••'
      pending = fields
      find(notice, 'span').textContent = `From environment · ${fields.endpoint}`
      notice.hidden = false
    } catch {
      error.textContent = 'Could not load the connection. Enter it manually or restart the workbench.'
    } finally {
      form.inert = false
    }
  }

  return function takePassword() {
    const fields = pending
    clear()
    const typed = password.value
    password.value = ''
    // Autofill and scripted changes need not fire input events.
    if (
      fields &&
      !typed &&
      fields.endpoint === endpoint.value &&
      fields.database === database.value &&
      fields.user === user.value
    )
      return fields.password
    return typed
  }
}
