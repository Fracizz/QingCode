import { agentHandlers } from './agents/index'
import { fsHandlers } from './fs/index'
import { gitHandlers } from './git/index'
import { createRunHandlers } from './run/index'
import type { RunManager } from './run/manager'
import { terminalHandlers } from '../terminal/index'
import type { WorkspaceHandler, WorkspaceHandlers } from './registry'

export { WorkspaceError } from './registry'
export type { WorkspaceContext, WorkspaceHandler, WorkspaceHandlers } from './registry'
export function createWorkspaceHandlers(runs: RunManager, worktrees?: WorkspaceHandlers): ReadonlyMap<string, WorkspaceHandler> {
  return new Map(
    Object.entries({ ...fsHandlers, ...gitHandlers, ...worktrees, ...agentHandlers, ...createRunHandlers(runs), ...terminalHandlers }).filter(
      (entry): entry is [string, WorkspaceHandler] => typeof entry[1] === 'function',
    ),
  )
}
