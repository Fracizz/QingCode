import type { GitGraphLine, GitGraphRow } from '@qn/codex-client'

export const MAX_GRAPH_LANES = 8
const LANE_WIDTH = 11
const NODE_Y = 16
const TOP_HEIGHT = 30
const laneColor = ['text-qn-accent', 'text-qn-brand', 'text-qn-warn', 'text-qn-ok', 'text-qn-muted']

const laneX = (lane: number): number => lane * LANE_WIDTH + 6
const color = (lane: number): string => laneColor[lane % laneColor.length]!
const dash = (line: GitGraphLine): string | undefined => line.state === 'connected' ? undefined : '2 2'

export function GitHistoryGraph({ row, laneCount }: { row: GitGraphRow; laneCount: number }) {
  const width = Math.min(MAX_GRAPH_LANES, laneCount) * LANE_WIDTH + 4
  const visibleNode = row.lane < MAX_GRAPH_LANES
  const x = laneX(row.lane)
  const visibleThrough = row.through.filter(({ lane }) => lane < MAX_GRAPH_LANES)
  const visibleParents = row.parents.filter(({ lane }) => lane < MAX_GRAPH_LANES)
  // 展开文件列表时，轨道沿整行延伸，节点始终与提交标题对齐。
  const continuing = new Map(visibleThrough.map((line) => [line.lane, line]))
  for (const line of visibleParents) {
    if (line.state !== 'missing') continuing.set(line.lane, line)
  }

  return (
    <div aria-hidden="true" className="pointer-events-none relative shrink-0 overflow-hidden" style={{ width }}>
      <svg width={width} height={TOP_HEIGHT} className="absolute left-0 top-0" fill="none" stroke="currentColor" strokeWidth="1.5">
        {visibleThrough.map((line) => (
          <line key={line.lane} className={color(line.lane)} x1={laneX(line.lane)} x2={laneX(line.lane)} y1={0} y2={TOP_HEIGHT} strokeDasharray={dash(line)} />
        ))}
        {visibleNode && row.incoming && <line className={color(row.lane)} x1={x} x2={x} y1={0} y2={NODE_Y} />}
        {visibleParents.map((line) => {
          const parentX = laneX(line.lane)
          const endY = line.state === 'missing' ? TOP_HEIGHT - 3 : TOP_HEIGHT
          return (
            <path
              key={line.lane}
              className={color(line.lane)}
              d={x === parentX ? `M ${x} ${NODE_Y} V ${endY}` : `M ${x} ${NODE_Y} C ${x} 23 ${parentX} 23 ${parentX} ${endY}`}
              strokeDasharray={dash(line)}
            />
          )
        })}
        {visibleNode && <circle className={color(row.lane)} cx={x} cy={NODE_Y} r={row.parents.length > 1 ? 4 : 3} fill="currentColor" stroke="none" />}
      </svg>
      <div className="absolute inset-x-0 bottom-0" style={{ top: TOP_HEIGHT }}>
        <svg width={width} height="100%" className="block" stroke="currentColor" strokeWidth="1.5">
          {[...continuing.values()].map((line) => (
            <line key={line.lane} className={color(line.lane)} x1={laneX(line.lane)} x2={laneX(line.lane)} y1={0} y2="100%" strokeDasharray={dash(line)} />
          ))}
        </svg>
      </div>
    </div>
  )
}
