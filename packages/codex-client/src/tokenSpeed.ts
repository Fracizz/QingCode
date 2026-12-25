import { t } from '../../protocol/src/i18n'
import type { TokenSpeed } from '../../protocol/src/tokenSpeed'
import { asRecord } from './conversationPayload'
import type { ThreadView } from './conversationState'
import { formatStepDuration } from './stepTiming'

export type { TokenSpeed }

export function parseTokenSpeed(value: unknown): TokenSpeed | undefined {
  const raw = asRecord(value)
  if (!raw) return
  const speed: TokenSpeed = {}
  for (const key of ['firstMs', 'input', 'cached', 'output', 'generationMs', 'samples', 'liveRate'] as const) {
    const n = raw[key]
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && (key === 'liveRate' || Number.isSafeInteger(n))) speed[key] = n
  }
  if (speed.firstMs || speed.liveRate || (speed.output && speed.generationMs)) return speed
}

function rate(value: number) {
  if (value < 0.1) return '<0.1 tok/s'
  return `≈${value >= 1000 ? (value / 1000).toFixed(1) + 'k' : value.toFixed(1)} tok/s`
}

export function outputSpeedLabel(speed?: TokenSpeed, compact = false) {
  const value = speed?.liveRate || (speed?.output && speed.generationMs && speed.output * 1000 / speed.generationMs)
  if (!value) return
  const formatted = rate(value)
  if (compact) return formatted
  return speed?.liveRate ? t('输出 {rate}', { rate: formatted }) : t('平均输出 {rate}', { rate: formatted })
}

function inputRate(speed?: TokenSpeed) {
  if (!speed?.firstMs || speed.firstMs < 250 || speed.input === undefined || speed.cached === undefined || speed.cached >= speed.input) return
  return rate((speed.input - speed.cached) * 1000 / speed.firstMs)
}

export function inputSpeedLabel(speed?: TokenSpeed) {
  const value = inputRate(speed)
  if (value) return t('首请求输入 {rate}', { rate: value })
}

/** 新一轮还没有采样时不沿用上轮速度。等待审批和输入时保留平均值供查阅，隐藏实时读数。 */
export function contextSpeed(thread?: ThreadView) {
  if (!thread) return
  const running = thread.status === 'running'
  const turn = running ? thread.turns?.findLast(({ id }) => id === thread.activeTurnId) : thread.turns?.at(-1)
  if (!turn?.tokenSpeed) return
  const active = running && thread.activity !== 'pending' && thread.activity !== 'input'
  const speed = active ? turn.tokenSpeed : { ...turn.tokenSpeed, liveRate: undefined }
  const value = outputSpeedLabel(speed, true)
  if (!value && !speed.firstMs) return
  const title = !value ? t('生成速度') : speed.liveRate ? t('实时输出') : running ? t('本轮平均输出') : t('最近一轮平均输出')
  return { title, value, active, sample: speed }
}

export function tokenSpeedDetails(speed: TokenSpeed, mode: 'work' | 'usage' = 'work') {
  const rows: { label: string; value: string }[] = []
  if (speed.firstMs) rows.push({ label: t('首个 Token 等待'), value: formatStepDuration(speed.firstMs) })
  if (speed.input && speed.cached !== undefined && speed.cached <= speed.input) {
    if (mode === 'work') rows.push({ label: t('首请求输入'), value: `${speed.input.toLocaleString('en-US')} tokens` })
    rows.push({ label: t('缓存命中率'), value: `${(100 * speed.cached / speed.input).toFixed(1)}%` })
    const value = inputRate(speed)
    if (value) rows.push({ label: t('首请求输入吞吐量'), value })
  }
  if (speed.output && speed.generationMs) {
    // 用量面板的标题已显示平均值，只有实时读数占用标题时才另列平均值。
    if (mode === 'work' || speed.liveRate) rows.push({ label: t('平均输出速度'), value: rate(speed.output * 1000 / speed.generationMs) })
    if (mode === 'usage') return rows
    rows.push({ label: t('计入的输出'), value: `${speed.output.toLocaleString('en-US')} tokens` })
    rows.push({ label: t('采样时长'), value: formatStepDuration(speed.generationMs) })
    if (speed.samples) rows.push({ label: t('采样段数'), value: String(speed.samples) })
  }
  return rows
}

export function tokenSpeedHint(speed: TokenSpeed) {
  return [
    inputRate(speed) && t('输入按未缓存的 Token 数和首个 Token 等待时间估算，含网络和排队时间。'),
    speed.output && t('输出仅统计有计数和计时的流式片段。'),
  ].filter(Boolean).join(' ')
}
