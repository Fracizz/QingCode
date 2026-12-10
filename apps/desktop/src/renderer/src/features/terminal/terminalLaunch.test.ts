import { afterEach, describe, expect, it, vi } from 'vitest'
import { TERMINAL_LAUNCH_TIMEOUT, useTerminalDock } from './dockState'
import { launchElapsedSeconds } from './TerminalLaunchOverlay'

const fields = { targetId: 't1', cwd: '/repo', scope: '["t1","/repo"]', agent: 'claude' as const }

describe('终端启动动效状态', () => {
  afterEach(() => {
    vi.useRealTimers()
    useTerminalDock.setState({ launches: [] })
  })

  it('登记、绑定终端后结束', () => {
    const dock = useTerminalDock.getState()
    const id = dock.startLaunch(fields)
    expect(useTerminalDock.getState().launches).toMatchObject([{ id, agent: 'claude' }])
    dock.bindLaunch(id, 'term-1')
    expect(useTerminalDock.getState().launches[0]?.termId).toBe('term-1')
    dock.finishLaunch(id)
    expect(useTerminalDock.getState().launches).toEqual([])
  })

  it('迟迟没有输出时超时自动结束', () => {
    vi.useFakeTimers()
    useTerminalDock.getState().startLaunch(fields)
    vi.advanceTimersByTime(TERMINAL_LAUNCH_TIMEOUT - 1)
    expect(useTerminalDock.getState().launches).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(useTerminalDock.getState().launches).toEqual([])
  })

  it('结束未知或空的启动时不改状态', () => {
    const before = useTerminalDock.getState().launches
    useTerminalDock.getState().finishLaunch(undefined)
    useTerminalDock.getState().finishLaunch('missing')
    expect(useTerminalDock.getState().launches).toBe(before)
  })
})

describe('launchElapsedSeconds', () => {
  it('三秒内不显示，之后按整秒显示', () => {
    expect(launchElapsedSeconds(0, 2_999)).toBeNull()
    expect(launchElapsedSeconds(0, 3_000)).toBe(3)
    expect(launchElapsedSeconds(0, 7_900)).toBe(7)
  })
})
