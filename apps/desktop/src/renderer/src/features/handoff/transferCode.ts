import type { GitHandoffPackage, ManagedGitWorktree } from '@qn/protocol'
import type { Project } from '../../../../shared/backendApi'
import { serverCall } from '../workspace/serverCall'

export type CodeTransfer = { package: GitHandoffPackage; worktree: ManagedGitWorktree }

/** 经电脑把源仓库的增量包中转到目标，并在目标的新独立工作区还原。重试时沿用同一 id。 */
export async function transferCode({ id, source, dest, signal, onProgress }: {
  id: string
  source: Project
  dest: Project
  signal: AbortSignal
  onProgress: (step: 'pack' | 'copy' | 'restore', percent?: number) => void
}): Promise<CodeTransfer> {
  try {
    onProgress('pack')
    const { commits } = await serverCall(dest.targetId, 'git.handoff.refs', { cwd: dest.path })
    signal.throwIfAborted()
    const packed = await serverCall(source.targetId, 'git.handoff.export', { cwd: source.path, id, have: commits })
    for (let offset = 0; offset < packed.size;) {
      signal.throwIfAborted()
      onProgress('copy', Math.floor(offset / packed.size * 100))
      const { content, length } = await serverCall(source.targetId, 'git.handoff.read', { id, offset })
      // 数据包在传输中被清理时不能原地空转。
      if (length <= 0) break
      await serverCall(dest.targetId, 'git.handoff.write', { id, offset, content })
      offset += length
    }
    signal.throwIfAborted()
    onProgress('restore')
    const { sha256, head, snapshot } = packed
    const worktree = await serverCall(dest.targetId, 'git.handoff.import', { cwd: dest.path, id, sha256, head, snapshot })
    return { package: packed, worktree }
  } finally {
    // 只是释放磁盘，目标机一天后也会自行清理。
    for (const targetId of [source.targetId, dest.targetId]) void serverCall(targetId, 'git.handoff.drop', { id }).catch(() => undefined)
  }
}
