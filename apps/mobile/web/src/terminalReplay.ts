import { planTerminalReplay } from '@qn/codex-client'
import type { TermAttachResult, TermOutputChunk } from '@qn/protocol'

export function planMobileTerminalReplay(
  sinceSeq: number,
  replay: Pick<TermAttachResult, 'mode' | 'chunks' | 'lastSeq' | 'snapshot'>,
  pending: TermOutputChunk[],
) {
  const { chunks: sequence, ...plan } = planTerminalReplay(sinceSeq, replay, pending)
  const { baseSeq } = plan
  let offset = 0
  while (offset < sequence.length && sequence[offset]?.seq === baseSeq + offset + 1) offset++
  return {
    ...plan,
    gap: offset !== sequence.length || baseSeq + offset < replay.lastSeq,
    chunks: sequence.slice(0, offset),
  }
}

export function encodeTerminalInput(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let index = 0; index < bytes.length; index += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(index, index + 8192)))
  }
  return btoa(parts.join(''))
}

export function decodeTerminalOutput(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
}
