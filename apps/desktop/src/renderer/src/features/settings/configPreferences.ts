// 界面偏好只存在 localStorage，随配置导出与导入时由这里收集和写回。
// 只处理下列键：会话级记录、额度缓存和最近使用等运行数据不属于配置。

const MAX_VALUE_LENGTH = 512 * 1024

/** 与连接、项目无关的偏好，按原文保存；读取方各自校验。 */
const PLAIN_KEYS = [
  'qn.locale',
  'qn-running-send',
  'qn-composer-shortcuts',
  'qn-layout',
  'qn-model-prefs',
  'qn-sidebar-workspace-layout',
  'qn-sidebar-project-sort',
]
const TARGET_LIST_KEYS = ['qn-sidebar-targets', 'qn-sidebar-target-order', 'qn-sidebar-collapsed-targets']
const PROJECT_LIST_KEYS = ['qn.projects.pinned', 'qn.projects.mixedOrder']
/** 后接目标 id，值为该目标的项目 id 列表 */
const PROJECT_ORDER_PREFIX = 'qn.projects.order.'

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>

export function collectPreferences(storage: PreferenceStorage = localStorage): Record<string, string> {
  const result: Record<string, string> = {}
  try {
    const orders = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '')
      .filter((key) => key.startsWith(PROJECT_ORDER_PREFIX))
    for (const key of [...PLAIN_KEYS, ...TARGET_LIST_KEYS, ...PROJECT_LIST_KEYS, ...orders]) {
      const value = storage.getItem(key)
      if (value !== null && value.length <= MAX_VALUE_LENGTH) result[key] = value
    }
  } catch {
    // 存储不可用时没有可导出的界面偏好。
  }
  return result
}

function readIds(text: string | null | undefined): string[] {
  try {
    const value: unknown = JSON.parse(text ?? '[]')
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** 写回偏好。列表里的 id 换算为导入后的 id，文件里没有的现有条目排在后面，不会丢失。 */
export function applyPreferences(
  preferences: Readonly<Record<string, string>>,
  targetIds: Readonly<Record<string, string>>,
  projectIds: Readonly<Record<string, string>>,
  storage: PreferenceStorage = localStorage,
): void {
  const mapId = (ids: Readonly<Record<string, string>>, id: string) => Object.hasOwn(ids, id) ? ids[id] : undefined
  const write = (key: string, value: string) => {
    try {
      storage.setItem(key, value)
    } catch {
      // 存储不可用或已满时保留现有偏好。
    }
  }
  const writeList = (key: string, text: string, ids: Readonly<Record<string, string>>) => {
    const imported = readIds(text).flatMap((id) => mapId(ids, id) ?? [])
    write(key, JSON.stringify([...new Set([...imported, ...readIds(storage.getItem(key))])]))
  }
  for (const [key, value] of Object.entries(preferences)) {
    if (value.length > MAX_VALUE_LENGTH) continue
    if (PLAIN_KEYS.includes(key)) write(key, value)
    else if (TARGET_LIST_KEYS.includes(key)) writeList(key, value, targetIds)
    else if (PROJECT_LIST_KEYS.includes(key)) writeList(key, value, projectIds)
    else if (key.startsWith(PROJECT_ORDER_PREFIX)) {
      const targetId = mapId(targetIds, key.slice(PROJECT_ORDER_PREFIX.length))
      if (targetId) writeList(`${PROJECT_ORDER_PREFIX}${targetId}`, value, projectIds)
    }
  }
}
