import {
  asRecord,
  commandExecutionItem,
  dynamicToolCallItem,
  fileChangeItem,
  mcpToolCallItem,
  scalarText,
  summarizeInput,
  type Json,
  type V2Item,
} from '../agentV2'
import { unifiedDiff } from '../agentToolDiff'

const FILE_EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
const BASH_TOOLS = new Set(['Bash', 'PowerShell'])

export function isFileEditTool(name: string): boolean {
  return FILE_EDIT_TOOLS.has(name)
}

export function isBashTool(name: string): boolean {
  return BASH_TOOLS.has(name)
}

export function fileChangesFromTool(name: string, input: unknown): Json[] {
  const record = asRecord(input) ?? {}
  const path = scalarText(record.file_path) || scalarText(record.notebook_path) || '(unknown)'
  const kind: Json = { type: 'update', move_path: null }
  if (name === 'Write') {
    return [
      {
        path,
        kind: { type: 'add' },
        diff: unifiedDiff(path, '', scalarText(record.content)),
      },
    ]
  }
  if (name === 'Edit') {
    return [
      {
        path,
        kind,
        diff: unifiedDiff(path, scalarText(record.old_string), scalarText(record.new_string)),
      },
    ]
  }
  if (name === 'MultiEdit') {
    const edits = Array.isArray(record.edits) ? record.edits : []
    const diff = edits
      .map((entry) => {
        const edit = asRecord(entry) ?? {}
        return unifiedDiff(path, scalarText(edit.old_string), scalarText(edit.new_string))
      })
      .join('\n')
    return [{ path, kind, diff }]
  }
  if (name === 'NotebookEdit') {
    return [
      {
        path,
        kind,
        diff: unifiedDiff(path, scalarText(record.old_source), scalarText(record.new_source)),
      },
    ]
  }
  return []
}

export function toolUseItem(
  id: string,
  name: string,
  input: unknown,
  cwd: string,
): V2Item {
  if (isBashTool(name)) {
    const record = asRecord(input) ?? {}
    return commandExecutionItem(id, {
      command: scalarText(record.command) || `${name} ${summarizeInput(input)}`,
      cwd: scalarText(record.cwd) || cwd,
    })
  }
  if (isFileEditTool(name)) {
    return fileChangeItem(id, fileChangesFromTool(name, input))
  }
  if (name.startsWith('mcp__')) return mcpToolCallItem(id, name, input)
  const item = dynamicToolCallItem(id, name, input)
  if (name === 'Agent' || name === 'Task') item.namespace = 'claude'
  return item
}

export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((entry) => {
      const record = asRecord(entry)
      return record?.type === 'text' ? scalarText(record.text) : ''
    })
    .filter(Boolean)
    .join('\n')
}
