import { cn } from '../lib/cn'

/*
 * 星群：大中小三颗内凹四角星。每颗星以自身中心缩放旋转，四角星转 90° 与自身重合，动画可无缝循环。
 * 用一组星而非单颗十字星，避免与常见 AI 产品的单星标识雷同。
 */
const STAR_PATHS = [
  'M6 4.9Q6.49 9.01 10.6 9.5Q6.49 9.99 6 14.1Q5.51 9.99 1.4 9.5Q5.51 9.01 6 4.9Z',
  'M12.3 1.4Q12.62 3.88 15.1 4.2Q12.62 4.52 12.3 7Q11.98 4.52 9.5 4.2Q11.98 3.88 12.3 1.4Z',
  'M12.8 10.7Q13.01 12.39 14.7 12.6Q13.01 12.81 12.8 14.5Q12.59 12.81 10.9 12.6Q12.59 12.39 12.8 10.7Z',
]

/**
 * 对话「正在处理」「正在思考」专用的星群；其余加载场景继续用 LoadingIcon。
 * paused 用于等待输入或审批：星群静止，与处理中区分。
 */
export function ThinkingIndicator({ size = 14, paused, className }: { size?: number; paused?: boolean; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      data-paused={paused ? '' : undefined}
      className={cn('qn-thinking-indicator shrink-0 text-qn-accent', className)}
    >
      {STAR_PATHS.map((d) => <path key={d} className="qn-thinking-star" d={d} />)}
    </svg>
  )
}
