import { useId } from 'react'

/** 达到这个尺寸才画圆环的明暗渐变；更小时看不出层次，改用扁平版。 */
const DETAILED_MIN_SIZE = 32

const TILE = 'M178.5 0L333.5 0C384.9 0 410.6 0 438.3 8.7C468.9 18.3 493.7 43.1 503.3 73.7C512 101.4 512 127.1 512 178.5L512 333.5C512 384.9 512 410.6 503.3 438.3C493.7 468.9 468.9 493.7 438.3 503.3C410.6 512 384.9 512 333.5 512L178.5 512C127.1 512 101.4 512 73.7 503.3C43.1 493.7 18.3 468.9 8.7 438.3C0 410.6 0 384.9 0 333.5L0 178.5C0 127.1 0 101.4 8.7 73.7C18.3 43.1 43.1 18.3 73.7 8.7C101.4 0 127.1 0 178.5 0Z'

/** 只放大圆环和光标，底块尺寸保持不变。 */
const MARK_TRANSFORM = 'translate(256 256) scale(1.08) translate(-256 -256)'
const RING = 'M256 405.44A159.5 159.5 0 1 1 388.08 314.6H315.66A99 99 0 1 0 256 344.66Z'
const CURSOR = { x: 278, y: 336.6, width: 165, height: 57.2, rx: 12 }

/** 应用图标，内联渲染避免额外请求。大尺寸与 branding/icon-desktop.svg 一致，小尺寸与扁平版 branding/icon.svg 一致。 */
export function Logo({ size = 16, className = '', markOnly = false }: {
  size?: number
  className?: string
  markOnly?: boolean
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      {!markOnly && size >= DETAILED_MIN_SIZE ? <DetailedMark /> : (
        <>
          {!markOnly && <rect width="512" height="512" rx="112" fill="#0A1012" />}
          <g transform={MARK_TRANSFORM}>
            <path fill={markOnly ? 'var(--color-qn-brand)' : '#44E4B6'} d={RING} />
            <rect {...CURSOR} fill={markOnly ? 'var(--color-qn-text)' : '#F6FCFA'} />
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
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="133" y1="114" x2="365" y2="403">
          <stop offset="0" stopColor="#21D3A1" />
          <stop offset="0.5" stopColor="#42E4B4" />
          <stop offset="1" stopColor="#89F9D8" />
        </linearGradient>
        <radialGradient id={`${id}-halo`} gradientUnits="userSpaceOnUse" cx="246" cy="250" r="281">
          <stop offset="0" stopColor="#0E181A" />
          <stop offset="0.5" stopColor="#0D2523" />
          <stop offset="1" stopColor="#0A1012" />
        </radialGradient>
      </defs>
      <path fill="#0A1012" d={TILE} />
      <path fill={`url(#${id}-halo)`} d={TILE} />
      <g transform={MARK_TRANSFORM}>
        <path fill={`url(#${id})`} d={RING} />
        <rect {...CURSOR} fill="#F6FCFA" />
      </g>
    </>
  )
}
