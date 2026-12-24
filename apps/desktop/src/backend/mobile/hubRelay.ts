// 领取 Hub 上排队的手机连接并接到本机回环监听。桌面共享与账户节点共用。
import { setTimeout as delay } from 'node:timers/promises'
import { HubError, type HubClient } from './hubClient'

const MAX_STREAMS = 64

export type HubRelay = { client: HubClient; secret: string; port: number }

export type HubRelayEvents = {
  /** 建立监听并返回中继参数；返回 undefined 表示这次共享已被取消。 */
  prepare(): Promise<HubRelay | undefined>
  online(): void
  offline(error: unknown): void
  /** 账号或设备已撤销，不再重试。 */
  denied(): Promise<void>
}

function accessDenied(error: unknown): boolean {
  return error instanceof HubError && (error.status === 401 || error.status === 403 || error.status === 404)
}

export async function runHubRelay(signal: AbortSignal, events: HubRelayEvents): Promise<void> {
  // 每个独立 TCP 流都由同一个撤销信号控制，避免关闭共享后留下活动管道。
  const active = new Set<Promise<void>>()
  let backoff = 1000
  let relay: HubRelay | undefined
  while (!signal.aborted) {
    try {
      relay ??= await events.prepare()
      if (!relay || signal.aborted) return
      if (active.size >= MAX_STREAMS) await Promise.race(active)
      if (signal.aborted) return
      const streams = await relay.client.waitForStreams(relay.secret, signal)
      if (signal.aborted) return
      events.online()
      backoff = 1000
      const { client, secret, port } = relay
      // Hub 已为这批连接计时，全部立即领取，不再受上限阻塞。
      for (const stream of streams) {
        const task = client.forwardStream(secret, stream, port, signal).catch(() => undefined)
        active.add(task)
        void task.then(() => active.delete(task))
      }
    } catch (error) {
      if (signal.aborted) return
      if (accessDenied(error)) {
        await events.denied().catch(() => undefined)
        return
      }
      events.offline(error)
      await delay(backoff, undefined, { signal, ref: false }).catch(() => undefined)
      backoff = Math.min(backoff * 2, 30_000)
    }
  }
}
