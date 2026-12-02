import { isRecord, type UnknownRecord } from './guards'

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/** 枚举支持标准 enum 和带标题的 oneOf / anyOf。 */
export function mcpFormChoices(schema: UnknownRecord): { label: string; value: string }[] | null {
  const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null
  const names = Array.isArray(schema.enumNames) ? schema.enumNames : []
  const list = titled
    ? titled.map((entry) => isRecord(entry) ? { value: text(entry.const), label: text(entry.title) } : { value: '', label: '' })
    : Array.isArray(schema.enum) ? schema.enum.map((value, index) => ({ value: text(value), label: text(names[index]) })) : null
  if (!list?.length || list.some((entry) => !entry.value)) return null
  const labels = list.map((entry) => entry.label || entry.value)
  const unique = new Set(labels).size === labels.length
  return list.map((entry, index) => ({ value: entry.value, label: unique ? labels[index]! : entry.value }))
}

/** 保留客户端能呈现的字段。未知必填字段使表单只能拒绝。 */
export function mcpFormFields(params: unknown): { key: string; schema: UnknownRecord; required: boolean }[] | null {
  if (!isRecord(params) || params.mode === 'url') return []
  if (params.mode != null && params.mode !== 'form' && params.mode !== 'openai/form' && params.mode !== 'openaiForm') return null
  const schema = params.requestedSchema
  if (!isRecord(schema) || !isRecord(schema.properties)) return null
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const fields: { key: string; schema: UnknownRecord; required: boolean }[] = []
  for (const [key, value] of Object.entries(schema.properties)) {
    if (isRecord(value) && (
      value.type === 'boolean' || value.type === 'number' || value.type === 'integer' || value.type === 'string' ||
      (value.type === 'array' && isRecord(value.items) && mcpFormChoices(value.items))
    )) fields.push({ key, schema: value, required: required.has(key) })
    else if (required.has(key)) return null
  }
  return fields
}
