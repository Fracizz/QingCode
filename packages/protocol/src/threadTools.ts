import type { AgentKind } from './messages'

export type PullRequest = {
  number: number; title: string; url: string; state: string; mergeable: string; review?: string
  ci: 'passed' | 'failed' | 'pending' | 'none' | 'unknown'; running: boolean
  failures: Array<{ name: string; url: string }>
}
export type PullStatus = { pr?: PullRequest; checkedAt?: number; error?: 'network' | 'unavailable' }

export type BranchPullStatus = { branch: string; linked: boolean; pull: PullStatus }

export type LandedStatus = {
  state: 'dirty' | 'ahead' | 'landed'
  count: number
  branch: string
  base: string
  remote?: boolean
  updatedAt?: number
  linked: boolean
}

export type LaterEntry = { agent: AgentKind; threadId: string; at: number }
export type ThreadTools = { later: LaterEntry[]; revision: number; instance: string; search: boolean; landed: boolean }

export type ContentHit = {
  agent: AgentKind
  threadId: string
  cwd: string
  title: string
  archived: boolean
  updatedAt: number
  role: 'user' | 'assistant'
  snippet: string
  occurrence: number
  child?: string
}
export type ContentPage = { hits: ContentHit[]; scanned: number; total: number; done: boolean; limited?: boolean }
export type ContentQuery = { searchId: string; query: string; cwds: string[]; next?: boolean }
