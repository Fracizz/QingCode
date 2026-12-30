import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { createSecureContext, type SecureContext } from 'node:tls'
import type { HubDevice, HubWebStatus } from '../../shared/backendApi'
import { publicHubHost } from './hubClient'
import { formatAddress } from './link'

type HubWeb = { status: HubWebStatus; context?: SecureContext }

// HTTP works without certificate files. Preserve direct TLS for existing installations.
export async function loadHubWeb(directory: string, device: HubDevice): Promise<HubWeb | undefined> {
  const { host, port, id } = device
  const publicHost = publicHubHost(device)
  if (isIP(publicHost.replace(/^\[|\]$/g, ''))) {
    const origin = new URL(`http://${formatAddress(publicHost, port)}`).origin
    return { status: { origin, httpOrigin: origin, ip: true } }
  }
  if (host.endsWith('.qnhub.invalid') || !/^[a-f0-9]{32}$/.test(id) || !host.startsWith(id + '.') ||
      host.length > 251 || !/^[a-z0-9.-]+$/.test(host)) return
  const hostname = 'w-' + host
  const httpOrigin = new URL('http://' + hostname + ':' + port).origin
  const proxyOrigin = 'https://' + hostname
  const certFile = join(directory, 'hub-web-cert.pem')
  const keyFile = join(directory, 'hub-web-key.pem')
  const status = { origin: httpOrigin, httpOrigin, proxyOrigin }
  try {
    const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)])
    const leaf = new X509Certificate(cert)
    if (leaf.checkHost(hostname, { wildcards: false, subject: 'never' }) !== hostname ||
        Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) return { status }
    const context = createSecureContext({ cert, key, minVersion: 'TLSv1.2' })
    return { status: { ...status, origin: new URL('https://' + hostname + ':' + port).origin }, context }
  } catch {
    return { status }
  }
}
