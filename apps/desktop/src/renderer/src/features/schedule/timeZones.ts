import { getLocale, t } from '@qn/codex-client'
import type { SearchSelectOption } from '../../components/SearchSelect'

/** 本机系统时区，新建任务时的默认值。 */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function zonePart(locale: string, timeZone: string, timeZoneName: 'longOffset' | 'longGeneric', at: number): string {
  return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName }).formatToParts(at)
    .find(({ type }) => type === 'timeZoneName')?.value ?? ''
}

function describe(timeZone: string, at: number): string {
  try {
    const offset = zonePart('en', timeZone, 'longOffset', at)
    const name = zonePart(getLocale() === 'en' ? 'en-US' : 'zh-CN', timeZone, 'longGeneric', at)
    // 零偏移只返回 GMT，补成与其他时区一致的写法。
    return [offset === 'GMT' ? 'UTC+00:00' : offset.replace('GMT', 'UTC'), name].filter(Boolean).join(' · ')
  } catch {
    // 目标机支持而本机不认识的时区仍可保留，只是没有说明。
    return ''
  }
}

/** 系统时区排在最前，其余按名称排序；当前值不在列表里（如旧别名）时一并列出。偏移随夏令时变化，按 at 计算。 */
export function timeZoneOptions(current: string, at = Date.now()): SearchSelectOption[] {
  const system = systemTimeZone()
  // supportedValuesOf 不含 UTC，服务器上常用，单独补上。
  const rest = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC', ...(current ? [current] : [])])
  rest.delete(system)
  return [system, ...[...rest].sort()].map((value) => ({
    value,
    label: value,
    description: [value === system ? t('系统时区') : '', describe(value, at)].filter(Boolean).join(' · '),
  }))
}
