import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createSecureContext, type SecureContext } from 'node:tls'
import type { HubDevice, HubWebStatus } from '../../shared/backendApi'

type HubWeb = { status: HubWebStatus; context?: SecureContext }

// HTTP works without certificate files. Preserve direct TLS for existing installations.
export async function loadHubWeb(directory: string, device: HubDevice): Promise<HubWeb | undefined> {
  const { host, port, id } = device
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
