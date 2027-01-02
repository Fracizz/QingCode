import { useEffect, useState } from 'react'
import { isCollaborationAgent, type AgentKind, type CollaborationState } from '@qn/protocol'
import { call, on } from '../../lib/backend'
import { useTargets } from '../../store/targets'

export type Chat = { targetId: string; agent: AgentKind; threadId: string }

/** Follows one chat. Returns null while it is unknown, and for target services without this feature. */
export function useCollaboration(chat: Chat | null): CollaborationState | null {
  const { targetId, agent, threadId } = chat ?? {}
  const ready = useTargets((state) => !!targetId && state.states[targetId]?.state === 'ready')
  const [read, setRead] = useState<{ key: string; state: CollaborationState } | null>(null)
  const key = JSON.stringify([targetId, agent, threadId])
  useEffect(() => {
    if (!ready || !targetId || !threadId || !isCollaborationAgent(agent)) return
    let latest = 0
    const refresh = () => {
      const request = ++latest
      call('server.req', { targetId, method: 'collaboration.get', params: { agent, threadId } }).then((value) => {
        if (request === latest) setRead({ key, state: value as CollaborationState })
      }, () => { if (request === latest) setRead(null) })
    }
    refresh()
    // A change names the starting chat. The started chat shows it too, so both refresh.
    const off = on('server.evt', (event) => {
      if (event.targetId === targetId && event.name === 'collaboration.changed') refresh()
    })
    return () => {
      latest = -1
      off()
    }
  }, [ready, targetId, agent, threadId, key])
  return ready && read?.key === key ? read.state : null
}
