import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RouterError } from '../router'
import { MobileOperationReceipts, mobileOperationKey } from './operationReceipts'

const request = mobileOperationKey({ method: 'thread/start', args: { cwd: '/project' } })
const scope = mobileOperationKey(['local', 'project', '/project', 'codex'])
const reply = { id: 1, result: { thread: { id: 'remote-thread', cwd: '/project' } } }
const prepare = async () => ({ scope, params: {} })

describe('手机待发操作回执', () => {
  let directory: string
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'qn-mobile-operation-')) })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('同一操作共享在途派发，设备和请求内容独立，重启后还可核对回执', async () => {
    const ledger = new MobileOperationReceipts(directory)
    const id = randomUUID()
    let complete!: (value: typeof reply) => void
    const delayed = new Promise<typeof reply>((resolve) => { complete = resolve })
    const dispatch = vi.fn(() => delayed)
    const first = ledger.run('phone-a', id, request, prepare, dispatch)
    const duplicate = ledger.run('phone-a', id, request, prepare, dispatch)
    await expect(ledger.get('phone-a', id)).resolves.toEqual({ state: 'pending' })
    await expect(ledger.get('phone-b', id)).resolves.toEqual({ state: 'missing' })
    await expect(ledger.run('phone-a', id, mobileOperationKey('different'), prepare, dispatch))
      .rejects.toMatchObject({ code: 'operation_conflict' })
    complete(reply)
    await expect(Promise.all([first, duplicate])).resolves.toEqual([reply, reply])

    const restarted = new MobileOperationReceipts(directory)
    await expect(restarted.get('phone-a', id)).resolves.toEqual({ state: 'confirmed', reply })
    await expect(restarted.run('phone-a', id, request, prepare, dispatch)).resolves.toEqual(reply)
    await expect(restarted.getCreation('phone-a', id, scope, 'remote-thread')).resolves.toBeUndefined()
    await expect(restarted.getCreation('phone-b', id, scope, 'remote-thread')).rejects.toMatchObject({ code: 'operation_conflict' })
    await expect(restarted.getCreation('phone-a', id, mobileOperationKey('other project'), 'remote-thread'))
      .rejects.toMatchObject({ code: 'operation_conflict' })
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('派发后失去回包以及损坏的回执不会触发新派发', async () => {
    const ledger = new MobileOperationReceipts(directory)
    const id = randomUUID()
    const dispatch = vi.fn(async () => { throw new RouterError('timeout', '已派发但等待响应超时') })
    await expect(ledger.run('phone-a', id, request, prepare, dispatch)).rejects.toMatchObject({ code: 'operation_unknown' })
    const restarted = new MobileOperationReceipts(directory)
    await expect(restarted.get('phone-a', id)).resolves.toEqual({ state: 'unknown' })
    await expect(restarted.run('phone-a', id, request, prepare, dispatch)).rejects.toMatchObject({ code: 'operation_unknown' })

    await writeFile(join(directory, mobileOperationKey('phone-a'), `${id}.json`), '{broken')
    await expect(restarted.get('phone-a', id)).rejects.toMatchObject({ code: 'operation_storage_unavailable' })
    await expect(restarted.run('phone-a', id, request, prepare, dispatch)).rejects.toMatchObject({ code: 'operation_storage_unavailable' })
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('确定未派发可续跑，回执过期后同一 ID 仍被占用', async () => {
    let now = 1000
    const ledger = new MobileOperationReceipts(directory, () => now)
    const id = randomUUID()
    await expect(ledger.run('phone-a', id, request, prepare, async () => {
      throw new RouterError('not_connected', '目标未连接')
    })).rejects.toMatchObject({ code: 'not_connected' })
    await expect(ledger.get('phone-a', id)).resolves.toEqual({ state: 'missing' })
    const dispatch = vi.fn(async () => reply)
    await expect(ledger.run('phone-a', id, request, prepare, dispatch)).resolves.toEqual(reply)
    now += 31 * 24 * 60 * 60 * 1000
    await expect(ledger.get('phone-a', id)).resolves.toEqual({ state: 'unknown' })
    await expect(ledger.run('phone-a', id, request, prepare, dispatch)).rejects.toMatchObject({ code: 'operation_unknown' })
    expect(dispatch).toHaveBeenCalledOnce()
  })
})
