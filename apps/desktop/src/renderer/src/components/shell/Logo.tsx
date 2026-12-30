/** 带底图标按主题和实际显示尺寸选图，侧栏的 14 px 标记单独放大并分开折带。 */
export function Logo({ size = 16, className = '', markOnly = false }: {
  size?: number
  className?: string
  markOnly?: boolean
}) {
  if (!markOnly) {
    return (
      <svg
        className={`qn-app-logo shrink-0 ${className}`}
        width={size}
        height={size}
        aria-hidden="true"
      />
    )
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <g transform="translate(256 256) scale(1.24) translate(-256 -256)">
        <path fill="var(--color-qn-brand)" d="M224 431.75 A180 180 0 1 1 420.05 288 H337.25 A100 100 0 1 0 224 351.09 Z" />
        <path fill="var(--color-qn-text)" d="M264 432 C298 392 292 352 350 352 H454 C421 390 426 432 368 432 Z" />
      </g>
    </svg>
  )
}
