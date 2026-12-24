import { useId } from 'react'

/** 达到这个尺寸才画渐变底、边缘微光和圆环光晕；更小时微光会挤成 1px 灰框，光晕会让圆环发虚，改用扁平版。 */
const DETAILED_MIN_SIZE = 32

const TILE = 'M178.5 0L333.5 0C384.9 0 410.6 0 438.3 8.7C468.9 18.3 493.7 43.1 503.3 73.7C512 101.4 512 127.1 512 178.5L512 333.5C512 384.9 512 410.6 503.3 438.3C493.7 468.9 468.9 493.7 438.3 503.3C410.6 512 384.9 512 333.5 512L178.5 512C127.1 512 101.4 512 73.7 503.3C43.1 493.7 18.3 468.9 8.7 438.3C0 410.6 0 384.9 0 333.5L0 178.5C0 127.1 0 101.4 8.7 73.7C18.3 43.1 43.1 18.3 73.7 8.7C101.4 0 127.1 0 178.5 0Z'

/** 新月圆环，右下角的缺口留给光标条。 */
const RING = 'M256 405.44A159.5 159.5 0 1 1 388.08 314.6H312.33A99 99 0 1 0 256 329.94Z'
const CURSOR = { x: 278, y: 336.6, width: 165, height: 57.2, rx: 12 }

/** 边缘微光沿对角线的亮度：[位置, 不透明度]，颜色统一为浅薄荷色。 */
const RIM: ReadonlyArray<readonly [number, number]> = [
  [0, 0.63],
  [0.11, 0.66],
  [0.18, 0.6],
  [0.32, 0.31],
  [0.4, 0.13],
  [0.5, 0.08],
  [0.6, 0.13],
  [0.75, 0.48],
  [0.82, 0.7],
  [0.89, 0.8],
  [1, 0.78],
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
      {size >= DETAILED_MIN_SIZE ? <DetailedMark /> : (
        <>
          <rect width="512" height="512" rx="112" fill="#15191A" />
          <path fill="#4ECDB5" d={RING} />
          <rect {...CURSOR} fill="#FFFFFF" />
        </>
      )}
    </svg>
  )
}

function DetailedMark() {
  // 同一页面可能有多个 Logo，渐变和遮罩的 id 必须各自唯一；去掉 useId 里不适合写进 url() 的字符。
  const id = `qn-logo-${useId().replace(/\W/g, '')}`
  return (
    <>
      <defs>
        <path id={`${id}-tile`} d={TILE} />
        <clipPath id={`${id}-clip`}><use href={`#${id}-tile`} /></clipPath>
        <linearGradient id={`${id}-face`} x1="0" y1="0" x2="0" y2="512" gradientUnits="userSpaceOnUse">
          <stop offset="0.08" stopColor="#2E3336" />
          <stop offset="0.64" stopColor="#090B0C" />
        </linearGradient>
        <linearGradient id={`${id}-rim`} x1="0" y1="0" x2="512" y2="512" gradientUnits="userSpaceOnUse">
          {RIM.map(([offset, opacity]) => (
            <stop key={offset} offset={offset} stopColor="#D6FFF6" stopOpacity={opacity} />
          ))}
        </linearGradient>
        <mask id={`${id}-falloff`} x="0" y="0" width="512" height="512" maskUnits="userSpaceOnUse">
          {FALLOFF.map(([width, color]) => <use key={width} href={`#${id}-tile`} stroke={color} strokeWidth={width} />)}
        </mask>
        <linearGradient id={`${id}-moon`} x1="120" y1="400" x2="360" y2="110" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#A6FFEC" />
          <stop offset="0.45" stopColor="#55DBC2" />
          <stop offset="1" stopColor="#26A591" />
        </linearGradient>
        <linearGradient id={`${id}-cursor`} x1="0" y1="336" x2="0" y2="394" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FFFFFF" />
          <stop offset="1" stopColor="#C9D6D3" />
        </linearGradient>
        <radialGradient id={`${id}-ambient`} cx="215" cy="290" r="270" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#2FBFA6" stopOpacity="0.34" />
          <stop offset="1" stopColor="#2FBFA6" stopOpacity="0" />
        </radialGradient>
        <filter id={`${id}-glow`} x="-60" y="-60" width="632" height="632" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
          <feGaussianBlur stdDeviation="34" />
        </filter>
      </defs>
      <g clipPath={`url(#${id}-clip)`}>
        <rect width="512" height="512" fill={`url(#${id}-face)`} />
        <rect width="512" height="512" fill={`url(#${id}-ambient)`} />
        <path fill="#4ECDB5" opacity="0.5" filter={`url(#${id}-glow)`} d={RING} />
        <rect width="512" height="512" fill={`url(#${id}-rim)`} mask={`url(#${id}-falloff)`} />
      </g>
      <path fill={`url(#${id}-moon)`} d={RING} />
      <rect {...CURSOR} fill={`url(#${id}-cursor)`} />
    </>
  )
}
