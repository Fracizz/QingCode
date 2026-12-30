import type { ServerResponse } from 'node:http'
import type { MobileTrafficRow } from '@qn/protocol'

const responses = new WeakMap<ServerResponse, MobileTrafficRow>()

/** 统计交给 HTTP 的正文，不含请求头、TLS 封装和 TCP 重传。 */
export function countResponse(res: ServerResponse, bytes: number): void {
  const row = responses.get(res)
  if (row) row.down += bytes
}

export class MobileTraffic {
  private readonly devices = new Map<string, MobileTrafficRow[]>()

  track(device: string, res: ServerResponse, hub: boolean, method: MobileTrafficRow['method'], up = 0): void {
    const rows = this.devices.get(device) ?? []
    const route = hub ? 'hub' : 'lan'
    let row = rows.find((entry) => entry.method === method && entry.route === route)
    if (!row) {
      row = { route, method, requests: 0, up: 0, down: 0 }
      rows.push(row)
      this.devices.set(device, rows)
    }
    row.requests++
    row.up += up
    responses.set(res, row)
  }

  read(device: string): MobileTrafficRow[] {
    return this.devices.get(device) ?? []
  }

  clear(device?: string): void {
    if (device === undefined) this.devices.clear()
    else this.devices.delete(device)
  }
}
