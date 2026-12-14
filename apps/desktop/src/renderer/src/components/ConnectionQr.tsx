export function ConnectionQr({ label, rows }: { label: string; rows: string[] }) {
  return (
    <svg role="img" aria-label={label} viewBox={`-4 -4 ${rows.length + 8} ${rows.length + 8}`}
      className="h-52 w-52 bg-white" shapeRendering="crispEdges">
      <path fill="#000" d={rows.map((row, y) => Array.from(row, (module, x) => module === '1' ? `M${x} ${y}h1v1h-1z` : '').join('')).join('')} />
    </svg>
  )
}
