import { parseHubRoute, presetRoute } from './hubRoute'

// A private build can supply the encoded endpoint and certificate pin. Never
// put a member name, password or a complete login code in the build settings.
declare const __QN_HUB_SERVER__: string

export function hubServer(): string {
  const value = typeof __QN_HUB_SERVER__ === 'string' ? __QN_HUB_SERVER__ : ''
  return /^[A-Za-z0-9_-]{47,400}$/.test(value) ? value : ''
}

export function hubSignIn(input: string, password: string, server = hubServer()) {
  const account = input.trim()
  const plain = !account.startsWith('qnacct1-') && /^[a-z][a-z0-9_-]{0,39}$/.test(account)
  const compact = /^[a-z][a-z0-9_-]{0,39}@[A-Za-z0-9_-]+$/.test(account)
  const legacy = !!account && !compact && !plain && /[:@]|^qnacct1-/.test(account)
  const suffix = compact ? account.split('@')[1] ?? '' : ''
  const short = !!suffix && suffix.length < 47
  const invalidRoute = short && !parseHubRoute(suffix)
  const offerPin = short && !invalidRoute && presetRoute(server) !== suffix
  const needsServer = plain && !server
  const member = compact ? account : plain && server ? account + '@' + server : ''
  const code = legacy ? account : member && password.trim() ? member + ':' + password.trim() : ''
  return { code: invalidRoute ? '' : code, legacy, needsServer, invalidRoute, offerPin }
}
