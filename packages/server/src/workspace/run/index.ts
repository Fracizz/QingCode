import type { WorkspaceHandlers } from '../registry'
import { WorkspaceError } from '../registry'
import { parseStartParams } from './logic'
import type { RunManager } from './manager'

function requireRunId(p: Record<string, unknown>): string {
  if (typeof p.runId !== 'string' || !p.runId) throw new WorkspaceError('params', 'runId 必须是非空字符串')
  return p.runId
}

export function createRunHandlers(manager: RunManager): WorkspaceHandlers {
  return {
    'run.start': async (p, ctx) => {
      manager.subscribe(ctx)
      return manager.start(parseStartParams(p))
    },
    'run.stop': async (p, ctx) => {
      const runId = requireRunId(p)
      manager.subscribe(ctx)
      await manager.stop(runId)
      return {}
    },
    'run.list': async (_p, ctx) => {
      manager.subscribe(ctx)
      return { platform: manager.targetOs, runs: manager.list() }
    },
    'run.output': async (p, ctx) => {
      const runId = requireRunId(p)
      const since = p.sinceSeq
      if (since !== undefined && since !== null && (typeof since !== 'number' || !Number.isFinite(since))) {
        throw new WorkspaceError('params', 'sinceSeq 必须是数字')
      }
      manager.subscribe(ctx)
      return manager.output(runId, typeof since === 'number' ? since : 0)
    },
  }
}
