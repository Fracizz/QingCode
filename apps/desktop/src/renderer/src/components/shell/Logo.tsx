const TILE = 'M178.5 0L333.5 0C384.9 0 410.6 0 438.3 8.7C468.9 18.3 493.7 43.1 503.3 73.7C512 101.4 512 127.1 512 178.5L512 333.5C512 384.9 512 410.6 503.3 438.3C493.7 468.9 468.9 493.7 438.3 503.3C410.6 512 384.9 512 333.5 512L178.5 512C127.1 512 101.4 512 73.7 503.3C43.1 493.7 18.3 468.9 8.7 438.3C0 410.6 0 384.9 0 333.5L0 178.5C0 127.1 0 101.4 8.7 73.7C18.3 43.1 43.1 18.3 73.7 8.7C101.4 0 127.1 0 178.5 0Z'
const RING = 'M254 416.484 A164 164 0 1 1 393.63 313 H334.386 A111 111 0 1 0 254 363.236 Z'

/** 与 branding/icon-desktop.svg 同形。侧栏省略底块，使用当前主题的品牌色和正文色。 */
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
      {!markOnly && <path fill="var(--color-qn-logo-tile)" d={TILE} />}
      <path fill={markOnly ? 'var(--color-qn-brand)' : 'var(--color-qn-logo-ring)'} d={RING} />
      <rect x="284" y="343" width="150" height="48" rx="7" fill={markOnly ? 'var(--color-qn-text)' : 'var(--color-qn-logo-cursor)'} />
    </svg>
  )
}
