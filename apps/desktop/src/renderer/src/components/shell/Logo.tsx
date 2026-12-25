import { useId } from 'react'

/** 达到这个尺寸才画圆环的明暗渐变；更小时看不出层次，改用扁平版。 */
const DETAILED_MIN_SIZE = 32

const TILE = 'M178.5 0L333.5 0C384.9 0 410.6 0 438.3 8.7C468.9 18.3 493.7 43.1 503.3 73.7C512 101.4 512 127.1 512 178.5L512 333.5C512 384.9 512 410.6 503.3 438.3C493.7 468.9 468.9 493.7 438.3 503.3C410.6 512 384.9 512 333.5 512L178.5 512C127.1 512 101.4 512 73.7 503.3C43.1 493.7 18.3 468.9 8.7 438.3C0 410.6 0 384.9 0 333.5L0 178.5C0 127.1 0 101.4 8.7 73.7C18.3 43.1 43.1 18.3 73.7 8.7C101.4 0 127.1 0 178.5 0Z'

/** 只放大圆环、光标和光晕，底块尺寸保持不变。 */
const MARK_TRANSFORM = 'translate(256 256) scale(1.08) translate(-256 -256)'
const RING = 'M256 405.44A159.5 159.5 0 1 1 388.08 314.6H315.66A99 99 0 1 0 256 344.66Z'
const CURSOR = { x: 278, y: 336.6, width: 165, height: 57.2, rx: 12 }

/** 圆环颜色：[离光标条的距离, 颜色]。明暗以光标条为光源，越近越亮。 */
const RING_LIGHT: ReadonlyArray<readonly [number, string]> = [
  [0, '#F2FFFC'],
  [0.13, '#B4FBEB'],
  [0.34, '#74EDD7'],
  [0.62, '#52D3BC'],
  [1, '#45BFAB'],
]

/** 圆环外的微弱光晕，与圆环同心：[离圆心的距离, 不透明度]。 */
const HALO: ReadonlyArray<readonly [number, number]> = [
  [0, 0.06],
  [0.275, 0.1],
  [0.443, 0.15],
  [0.62, 0.095],
  [0.8, 0.04],
  [1, 0],
]

/** 圆环内侧的浅色细边：外圈左上受光、往右下淡出，内圈只留很弱的一点。stops 为 [位置, 不透明度]。 */
const EDGES = [
  { name: 'outer', d: 'M256 403.69A157.75 157.75 0 1 1 386.15 314.6', stops: [[0, 0.8], [0.45, 0.38], [0.9, 0]] },
  { name: 'inner', d: 'M256 346.42A100.75 100.75 0 1 1 318.06 314.6', stops: [[0, 0.32], [0.5, 0.2], [1, 0.1]] },
] as const

/** 应用图标，内联渲染避免额外请求。大尺寸与 branding/icon-desktop.svg 一致，小尺寸与扁平版 branding/icon.svg 一致。 */
export function Logo({ size = 16, className = '' }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      {size >= DETAILED_MIN_SIZE ? <DetailedMark /> : (
        <>
          <rect width="512" height="512" rx="112" fill="#0B0F12" />
          <g transform={MARK_TRANSFORM}>
            <path fill="#5CDCC5" d={RING} />
            <rect {...CURSOR} fill="#FFFFFF" />
          </g>
        </>
      )}
    </svg>
  )
}

function DetailedMark() {
  // 同一页面可能有多个 Logo，渐变的 id 必须各自唯一；去掉 useId 里不适合写进 url() 的字符。
  const id = `qn-logo-${useId().replace(/\W/g, '')}`
  return (
    <>
      <defs>
        <radialGradient id={id} cx="318" cy="352" r="330" gradientUnits="userSpaceOnUse">
          {RING_LIGHT.map(([offset, color]) => <stop key={offset} offset={offset} stopColor={color} />)}
        </radialGradient>
        <radialGradient id={`${id}-halo`} gradientTransform={MARK_TRANSFORM} cx="243.9" cy="246.4" r="360" gradientUnits="userSpaceOnUse">
          {HALO.map(([offset, opacity]) => <stop key={offset} offset={offset} stopColor="#2FD9BC" stopOpacity={opacity} />)}
        </radialGradient>
        {EDGES.map(({ name, stops }) => (
          <linearGradient key={name} id={`${id}-${name}`} x1="125" y1="135" x2="345" y2="345" gradientUnits="userSpaceOnUse">
            {stops.map(([offset, opacity]) => <stop key={offset} offset={offset} stopColor="#E2FFF8" stopOpacity={opacity} />)}
          </linearGradient>
        ))}
      </defs>
      <path fill="#0B0F12" d={TILE} />
      <path fill={`url(#${id}-halo)`} d={TILE} />
      <g transform={MARK_TRANSFORM}>
        <path fill={`url(#${id})`} d={RING} />
        {EDGES.map(({ name, d }) => <path key={name} stroke={`url(#${id}-${name})`} strokeWidth="3.5" d={d} />)}
        <rect {...CURSOR} fill="#FFFFFF" />
      </g>
    </>
  )
}
