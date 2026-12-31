import { t } from '../../protocol/src/i18n'

// The v2 suffix is public routing metadata, never a substitute for TLS trust.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const routePrefix = 'qn.hub.pin.v2.'
const hexPin = /^[0-9a-f]{64}$/

function encode(binary: string) {
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function decode(encoded: string) {
  return atob(encoded.replaceAll('-', '+').replaceAll('_', '/'))
}

export function hubRoute(host: string, port: number): string {
  const octets = host.split('.').map(Number)
  if (octets.length !== 4 || octets.join('.') !== host || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)
    || !Number.isInteger(port) || port < 1 || port > 65535) return ''
  const payload = encode(String.fromCharCode(...octets, port >> 8, port & 255))
  let check = 2
  for (const c of payload) check = (check * 33 + alphabet.indexOf(c)) % 64
  return '2' + payload + alphabet[check]
}

export function parseHubRoute(suffix: string) {
  if (!/^2[A-Za-z0-9_-]{9}$/.test(suffix)) return
  const bytes = decode(suffix.slice(1, 9))
  const host = Array.from(bytes.slice(0, 4), c => c.charCodeAt(0)).join('.')
  const port = bytes.charCodeAt(4) * 256 + bytes.charCodeAt(5)
  if (hubRoute(host, port) === suffix) return { host, port }
}

export function hubAccountLabel(endpoint?: string, member?: string) {
  const [host, port] = endpoint?.split(':') ?? []
  const route = hubRoute(host ?? '', Number(port))
  return member && route ? member + '@' + route : endpoint
}

// Only remember public pins after an authenticated login. No password or
// member name is retained here. Existing native sessions seed this cache too.
function pinStore() {
  return (globalThis as { localStorage?: {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
  } }).localStorage
}

export function rememberHub(status?: { endpoint?: string; hubFingerprint?: string } | null) {
  const [host, port] = status?.endpoint?.split(':') ?? []
  const route = hubRoute(host ?? '', Number(port))
  const pin = status?.hubFingerprint
  if (!route || !pin || !hexPin.test(pin)) return
  try { pinStore()?.setItem(routePrefix + route, pin) } catch { /* session remains valid */ }
}

function cachedPin(route: string) {
  try { return pinStore()?.getItem(routePrefix + route) ?? '' } catch { return '' }
}

export function presetRoute(server: string) {
  try {
    const raw = decode(server)
    if (raw.length > 34) return hubRoute(raw.slice(34), raw.charCodeAt(0) * 256 + raw.charCodeAt(1))
  } catch { /* malformed profile */ }
  return ''
}

type Lookup = (address: { host: string; port: number }) => Promise<{ fingerprint: string }>

export async function resolveHubLogin(code: string, pin: string, lookup: Lookup, preset = '') {
  const match = /^([a-z][a-z0-9_-]{0,39})@([A-Za-z0-9_-]{1,46}):(.+)$/.exec(code)
  if (!match) return code
  const [, user, suffix = '', password] = match
  const address = parseHubRoute(suffix)
  if (!address) throw new Error(t('Hub 短账号校验失败，请检查账号。'))
  if (presetRoute(preset) === suffix) return user + '@' + preset + ':' + password
  let fingerprint = pin.trim().toLowerCase().replace(/[:\s]/g, '') || cachedPin(suffix)
  if (!fingerprint) {
    // No credentials go to the system trust probe.
    fingerprint = (await lookup(address)).fingerprint
  }
  if (!hexPin.test(fingerprint)) throw new Error(t('请填写完整的 SHA-256 证书指纹。'))
  const rawPin = String.fromCharCode(...fingerprint.match(/../g)!.map(pair => parseInt(pair, 16)))
  const profile = encode(String.fromCharCode(address.port >> 8, address.port & 255) + rawPin + address.host)
  return user + '@' + profile + ':' + password
}
