import type { GitCommit } from '../../protocol/src/workspace'

export type GitGraphLine = {
  lane: number
  state: 'connected' | 'pending' | 'missing'
}

export type GitGraphRow = {
  lane: number
  incoming: boolean
  through: GitGraphLine[]
  parents: GitGraphLine[]
}

type ActiveLane = { hash: string; line: GitGraphLine }

export function buildGitGraph(
  commits: readonly Pick<GitCommit, 'hash' | 'parents'>[],
  { hasMore = false, path }: { hasMore?: boolean; path?: string } = {},
): { rows: GitGraphRow[]; laneCount: number } | null {
  // 路径筛选可能省略中间节点或改写父链，不能用来展示仓库拓扑。
  if (path !== undefined) return null

  const positions = new Map(commits.map((commit, index) => [commit.hash, index]))
  const active: (ActiveLane | null)[] = []
  let laneCount = 0

  const freeLane = (): number => {
    const index = active.indexOf(null)
    return index < 0 ? active.length : index
  }

  const rows = commits.map((commit, index): GitGraphRow => {
    const incomingLane = active.findIndex((entry) => entry?.hash === commit.hash)
    const incoming = incomingLane >= 0
    const lane = incoming ? incomingLane : freeLane()
    active[lane] = null
    laneCount = Math.max(laneCount, lane + 1)
    const through = active.flatMap((entry) => entry ? [entry.line] : [])
    const parents: GitGraphLine[] = []

    for (const hash of new Set(commit.parents)) {
      if (hash === commit.hash) continue
      const existing = active.find((entry) => entry?.hash === hash)
      if (existing) {
        parents.push(existing.line)
        continue
      }

      const position = positions.get(hash)
      // 缺失或已经显示在上方的父提交用短虚线收尾，避免接到无关节点。
      const state = position === undefined
        ? (hasMore ? 'pending' : 'missing')
        : (position > index ? 'connected' : 'missing')
      // 首父尽量沿用节点位置，其余父提交占用空轨道或接到已经在等待它的轨道。
      const parentLane = parents.length === 0 ? lane : freeLane()
      const line: GitGraphLine = { lane: parentLane, state }
      active[parentLane] = { hash, line }
      parents.push(line)
      laneCount = Math.max(laneCount, parentLane + 1)
    }

    for (const line of parents) {
      if (line.state === 'missing') active[line.lane] = null
    }
    while (active.length > 0 && active.at(-1) === null) active.pop()

    return { lane, incoming, through, parents }
  })

  return { rows, laneCount }
}
