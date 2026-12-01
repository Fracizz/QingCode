import { cn } from '../lib/cn'

// 四角星：四边内凹，旋转 90° 后与自身重合，动画旋转半圈即可无缝循环。
const STAR_PATH = 'M8 1.5C8.6 5.6 10.4 7.4 14.5 8C10.4 8.6 8.6 10.4 8 14.5C7.4 10.4 5.6 8.6 1.5 8C5.6 7.4 7.4 5.6 8 1.5Z'

/**
 * 对话「正在处理」「正在思考」专用的呼吸星芒；其余加载场景继续用 LoadingIcon。
 * paused 用于等待输入或审批：星芒静止，与处理中区分。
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
      <path className="qn-thinking-star" d={STAR_PATH} />
      <circle className="qn-thinking-spark" cx="13.5" cy="2.5" r="1.1" />
      <circle className="qn-thinking-spark" cx="2.5" cy="13.5" r="0.9" />
    </svg>
  )
}
