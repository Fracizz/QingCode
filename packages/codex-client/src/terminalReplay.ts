import type { TermAttachResult, TermOutputChunk } from '../../protocol/src/workspace'

export function planTerminalReplay(
  sinceSeq: number,
  replay: Pick<TermAttachResult, 'mode' | 'chunks' | 'lastSeq' | 'snapshot'>,
  live: TermOutputChunk[],
) {
  const snapshot = replay.mode === 'snapshot' ? replay.snapshot : undefined
  const reset = replay.mode !== 'replay'
  const historyLost = reset && !snapshot
  const baseSeq = snapshot?.seq ?? (reset ? (replay.chunks[0]?.seq ?? replay.lastSeq + 1) - 1 : sinceSeq)
  const chunks = new Map<number, TermOutputChunk>()
  // 实时事件可能已经在途，回放和实时流在接回时会覆盖部分相同 seq。
  for (const chunk of [...live, ...replay.chunks]) {
    if (chunk.seq > baseSeq) chunks.set(chunk.seq, chunk)
  }
  const ordered = [...chunks.values()].sort((left, right) => left.seq - right.seq)
  return { reset, historyLost, baseSeq, snapshot, chunks: ordered }
}
