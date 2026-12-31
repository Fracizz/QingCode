import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { finalReplyTurns, type ThreadView } from '@qn/codex-client'
import type { TranslationRequest } from '@qn/protocol'

type Request = TranslationRequest['translation.reply']
type Manual = { threadId: string; request: (params: Omit<Request['params'], 'agent'>) => Promise<Request['result']> }
const Register = createContext<((manual?: Manual) => void) | null>(null)
const Replies = createContext<(Manual & { turns: Map<string, string> }) | null>(null)

// Share the composer's existing settings subscription with the matching transcript.
export function ReplyTranslationScope({ view, children }: { view?: ThreadView; children: ReactNode }) {
  const [manual, setManual] = useState<Manual>()
  // Completed turn membership changes with turn metadata, not with every streaming text delta.
  const value = useMemo(() => manual && view?.id === manual.threadId
    ? { ...manual, turns: finalReplyTurns(view) } : null, [manual, view?.id, view?.turns, view?.activeTurnId])
  return <Register.Provider value={setManual}><Replies.Provider value={value}>{children}</Replies.Provider></Register.Provider>
}

export function useRegisterManualReply(threadId: string | undefined, request: Manual['request']) {
  const register = useContext(Register)
  useEffect(() => {
    if (!register || !threadId) return
    register({ threadId, request })
    return () => register()
  }, [register, threadId, request])
}

export function useManualReply() {
  return useContext(Replies)
}
