import type { ScheduleSummary } from '@qn/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useProjects } from '../../store/projects'

const call = vi.hoisted(() => vi.fn())
vi.mock('../../lib/backend', () => {
  class BackendCallError extends Error {
    constructor(readonly code: string, message: string) { super(message) }
  }
  return { call, BackendCallError }
})
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {} }))

const { BackendCallError } = await import('../../lib/backend')
const { listTargetSchedules, useSchedules } = await import('./scheduleStore')

const task = (id: string, cwd: string) => ({ id, cwd, name: id }) as ScheduleSummary
const project = (id: string, path: string) => ({ id, targetId: 'remote', path, name: id, trusted: true, lastOpenedAt: 0 })

afterEach(() => {
  call.mockReset()
  useSchedules.setState({ byTarget: {} })
})

describe('定时任务数据', () => {
  it('新目标一次读取全部任务', async () => {
    call.mockResolvedValue([task('a', '/a')])
    await expect(listTargetSchedules('remote')).resolves.toEqual([task('a', '/a')])
    expect(call).toHaveBeenCalledWith('server.req', { targetId: 'remote', method: 'schedule.list', params: {} })
  })

  it('旧目标要求项目路径时逐项目读取并去重', async () => {
    useProjects.setState({ byTarget: { remote: { projects: [project('a', '/a'), project('b', '/b'), project('c', '/c')], loading: false, error: null } } })
    call.mockImplementation(async (_: string, { params }: { params: { cwd?: string } }) => {
      if (!params.cwd) throw new (BackendCallError as never as new (code: string, message: string) => Error)('params', '项目路径无效')
      if (params.cwd === '/c') throw new Error('定时任务的项目目录不可用')
      return [task(params.cwd, params.cwd), task('shared', params.cwd)]
    })
    const tasks = await listTargetSchedules('remote')
    expect(tasks.map(({ id }) => id).sort()).toEqual(['/a', '/b', 'shared'])
  })

  it('其他错误直接上报，断开目标后丢弃迟到的结果', async () => {
    call.mockRejectedValueOnce(new Error('定时任务存储不可用'))
    await useSchedules.getState().load('remote')
    expect(useSchedules.getState().byTarget.remote).toMatchObject({ tasks: null, error: '定时任务存储不可用', loading: false })

    let resolve!: (value: ScheduleSummary[]) => void
    call.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    const pending = useSchedules.getState().load('remote')
    useSchedules.getState().clear('remote')
    resolve([task('late', '/a')])
    await pending
    expect(useSchedules.getState().byTarget.remote).toBeUndefined()
  })
})
