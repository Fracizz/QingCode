import type { ComponentPropsWithoutRef } from 'react'
import { Check } from 'lucide-react'
import type { ExtraProps } from 'react-markdown'
import { t } from '@qn/codex-client'

/** 文档和选项说明里的表格：网格与对话表格一致，省去工具栏，列多时横向滚动。 */
export function MarkdownTable({ node: _node, ...props }: ComponentPropsWithoutRef<'table'> & ExtraProps) {
  return <div className="qn-message-table">
    <div className="qn-message-table-scroll qn-scroll" tabIndex={0} role="region" aria-label={t('表格')}>
      <table {...props} />
    </div>
  </div>
}

/** 任务清单的只读复选框，用项目图标代替浏览器自带样式。 */
export function MarkdownTaskCheckbox({ checked }: ComponentPropsWithoutRef<'input'> & ExtraProps) {
  return <span role="checkbox" aria-checked={!!checked} aria-disabled="true"
    className={`inline-flex size-[1.1em] items-center justify-center rounded-sm border align-[-0.18em] ${
      checked ? 'border-qn-accent bg-qn-accent text-white' : 'border-qn-outline'}`}>
    {checked && <Check className="size-[0.85em]" strokeWidth={3} aria-hidden />}
  </span>
}
