import { useId } from 'react'

/** 达到这个尺寸才画渐变底和边缘微光；更小时微光会挤成 1px 灰框，改用扁平版。 */
const DETAILED_MIN_SIZE = 32

const TILE = 'M178.5 0L333.5 0C384.9 0 410.6 0 438.3 8.7C468.9 18.3 493.7 43.1 503.3 73.7C512 101.4 512 127.1 512 178.5L512 333.5C512 384.9 512 410.6 503.3 438.3C493.7 468.9 468.9 493.7 438.3 503.3C410.6 512 384.9 512 333.5 512L178.5 512C127.1 512 101.4 512 73.7 503.3C43.1 493.7 18.3 468.9 8.7 438.3C0 410.6 0 384.9 0 333.5L0 178.5C0 127.1 0 101.4 8.7 73.7C18.3 43.1 43.1 18.3 73.7 8.7C101.4 0 127.1 0 178.5 0Z'

/** 边缘微光沿对角线的亮度：[位置, 颜色, 不透明度]，左上白、右下品牌青。 */
const RIM: ReadonlyArray<readonly [number, string, number]> = [
  [0, '#FFFFFF', 0.62],
  [0.11, '#FFFFFF', 0.66],
  [0.18, '#FFFFFF', 0.6],
  [0.32, '#FFFFFF', 0.31],
  [0.4, '#FFFFFF', 0.13],
  [0.5, '#FFFFFF', 0.08],
  [0.6, '#4ECDB5', 0.1],
  [0.75, '#4ECDB5', 0.38],
  [0.82, '#4ECDB5', 0.56],
  [0.89, '#4ECDB5', 0.64],
  [1, '#4ECDB5', 0.62],
]

/** 微光从边缘向内的衰减：[描边宽度, 灰度]，由宽到窄逐层覆盖。 */
const FALLOFF: ReadonlyArray<readonly [number, string]> = [
  [22.6, '#202020'],
  [19.8, '#404040'],
  [17.0, '#606060'],
  [14.1, '#808080'],
  [11.3, '#9f9f9f'],
  [8.5, '#bfbfbf'],
  [5.7, '#dfdfdf'],
  [2.8, '#ffffff'],
]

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
      {size >= DETAILED_MIN_SIZE ? <DetailedTile /> : <rect width="512" height="512" rx="112" fill="#0E0F11" />}
      <path fill="#4ECDB5" d="M256 391.58A145 145 0 1 1 376.08 309H310.24A90 90 0 1 0 256 336.33Z" />
      <rect x="276" y="329" width="150" height="52" rx="11" fill="#FFFFFF" />
    </svg>
  )
}

function DetailedTile() {
  // 同一页面可能有多个 Logo，渐变和遮罩的 id 必须各自唯一；去掉 useId 里不适合写进 url() 的字符。
  const id = `qn-logo-${useId().replace(/\W/g, '')}`
  return (
    <>
      <defs>
        <path id={`${id}-tile`} d={TILE} />
        <clipPath id={`${id}-clip`}><use href={`#${id}-tile`} /></clipPath>
        <linearGradient id={`${id}-face`} x1="0" y1="0" x2="0" y2="512" gradientUnits="userSpaceOnUse">
          <stop offset="0.08" stopColor="#333437" />
          <stop offset="0.64" stopColor="#020203" />
        </linearGradient>
        <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="512" y2="512" gradientUnits="userSpaceOnUse">
          {RIM.map(([offset, color, opacity]) => (
            <stop key={offset} offset={offset} stopColor={color} stopOpacity={opacity} />
          ))}
        </linearGradient>
        <mask id={`${id}-falloff`} x="0" y="0" width="512" height="512" maskUnits="userSpaceOnUse">
          {FALLOFF.map(([width, color]) => <use key={width} href={`#${id}-tile`} stroke={color} strokeWidth={width} />)}
        </mask>
      </defs>
      <g clipPath={`url(#${id}-clip)`}>
        <rect width="512" height="512" fill={`url(#${id}-face)`} />
        <rect width="512" height="512" fill={`url(#${id}-rim)`} mask={`url(#${id}-falloff)`} />
      </g>
    </>
  )
}
