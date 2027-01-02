import { getLocale, t } from '../../protocol/src/i18n'

// 「稍后处理」菜单的时间选项。两类：从现在起一段时间，或某天的固定时刻。全部按设备本地时间计算。
export const LATER_DAYS = ['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
export type LaterDay = (typeof LATER_DAYS)[number]
export type LaterPreset =
  | { kind: 'after'; minutes: number }
  /** 星期几指今天之后最近的一天。 */
  | { kind: 'at'; day: LaterDay; time: string }

export const MAX_LATER_PRESETS = 8
export const MAX_LATER_MINUTES = 30 * 24 * 60
export const DEFAULT_LATER_PRESETS: readonly LaterPreset[] = [
  { kind: 'after', minutes: 60 },
  { kind: 'at', day: 'today', time: '20:00' },
  { kind: 'at', day: 'tomorrow', time: '09:00' },
]

export const laterPresetId = (preset: LaterPreset) =>
  preset.kind === 'after' ? `after:${preset.minutes}` : `at:${preset.day}:${preset.time}`

function readPreset(raw: unknown): LaterPreset | undefined {
  if (typeof raw !== 'object' || raw === null) return
  const { kind, minutes, day, time } = raw as Record<string, unknown>
  if (kind === 'after' && Number.isInteger(minutes) && (minutes as number) >= 1 && (minutes as number) <= MAX_LATER_MINUTES) {
    return { kind, minutes: minutes as number }
  }
  const known = LATER_DAYS.find((item) => item === day)
  if (kind === 'at' && known && typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { kind, day: known, time }
}

function comparePresets(a: LaterPreset, b: LaterPreset): number {
  if (a.kind === 'after') return b.kind === 'after' ? a.minutes - b.minutes : -1
  if (b.kind === 'after') return 1
  return LATER_DAYS.indexOf(a.day) - LATER_DAYS.indexOf(b.day) || a.time.localeCompare(b.time)
}

/** 丢弃无效和重复的选项并排好顺序。不是列表时返回 undefined，空列表有效，表示只用自定义时间。 */
export function sanitizeLaterPresets(raw: unknown): LaterPreset[] | undefined {
  if (!Array.isArray(raw)) return
  const presets = new Map<string, LaterPreset>()
  for (const item of raw) {
    const preset = readPreset(item)
    if (preset && presets.size < MAX_LATER_PRESETS) presets.set(laterPresetId(preset), preset)
  }
  return [...presets.values()].sort(comparePresets)
}

export function isDefaultLaterPresets(presets: readonly LaterPreset[]): boolean {
  return presets.map(laterPresetId).join() === DEFAULT_LATER_PRESETS.map(laterPresetId).join()
}

/** 设置文件只保存与默认不同的列表。 */
export function laterPresetsField(raw: unknown): { laterPresets?: LaterPreset[] } {
  const presets = sanitizeLaterPresets(raw)
  return presets && !isDefaultLaterPresets(presets) ? { laterPresets: presets } : {}
}

const format = (time: number | Date, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(getLocale() === 'en' ? 'en-US' : 'zh-CN', options).format(time)

export function laterDayLabel(day: LaterDay, short = false): string {
  if (day === 'today' || day === 'tomorrow') {
    const name = day === 'today' ? t('今天') : t('明天')
    return name.charAt(0).toUpperCase() + name.slice(1)
  }
  // 2024-01-01 是周一。
  return format(new Date(2024, 0, LATER_DAYS.indexOf(day) - 1), { weekday: getLocale() === 'en' && !short ? 'long' : 'short' })
}

export function laterPresetLabel(preset: LaterPreset): string {
  if (preset.kind === 'at') {
    const { day, time } = preset
    if (day === 'today') return time >= '18:00' ? t('今晚 {time}', { time }) : t('今天 {time}', { time })
    return day === 'tomorrow' ? t('明天 {time}', { time }) : `${laterDayLabel(day)} ${time}`
  }
  const { minutes } = preset
  if (minutes % 1440 === 0) return minutes === 1440 ? t('1 天后') : t('{count} 天后', { count: minutes / 1440 })
  if (minutes % 60 === 0) return minutes === 60 ? t('1 小时后') : t('{count} 小时后', { count: minutes / 60 })
  return t('{count} 分钟后', { count: minutes })
}

/** 选项对应的绝对时间。今天的时刻已过时返回 undefined。 */
export function resolveLaterPreset(preset: LaterPreset, now = Date.now()): number | undefined {
  if (preset.kind === 'after') return now + preset.minutes * 60_000
  const date = new Date(now)
  const weekday = LATER_DAYS.indexOf(preset.day) - 1
  const ahead = preset.day === 'today' ? 0 : preset.day === 'tomorrow' ? 1 : (weekday - date.getDay() + 6) % 7 + 1
  date.setDate(date.getDate() + ahead)
  date.setHours(Number(preset.time.slice(0, 2)), Number(preset.time.slice(3)), 0, 0)
  return date.getTime() > now ? date.getTime() : undefined
}

/** 名称没写明的部分：一段时间后的具体时刻，或星期几的日期。 */
function laterPresetHint(preset: LaterPreset, at: number, now: number): string {
  const day: Intl.DateTimeFormatOptions = { month: 'numeric', day: 'numeric' }
  if (preset.kind === 'at') return preset.day === 'today' || preset.day === 'tomorrow' ? '' : format(at, day)
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString()
  return format(at, { ...(sameDay ? {} : day), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

/** 菜单中的选项：按时间先后排列，略去今天已过的时刻，同一分钟只留一项。 */
export function laterOptions(now = Date.now(), presets: readonly LaterPreset[] = DEFAULT_LATER_PRESETS) {
  const seen = new Set<number>()
  return presets.flatMap((preset) => {
    const at = resolveLaterPreset(preset, now)
    return at === undefined ? [] : [{ preset, label: laterPresetLabel(preset), hint: laterPresetHint(preset, at, now), at }]
  }).sort((a, b) => a.at - b.at).filter(({ at }) => {
    const minute = Math.floor(at / 60_000)
    return !seen.has(minute) && !!seen.add(minute)
  })
}
