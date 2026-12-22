import { Fragment, memo, useMemo } from 'react'
import { t } from '@qn/codex-client'
import { OutputLine } from '../features/run/OutputLine'
import { appendOutput, emptyOutput } from '../features/run/outputModel'
import { lineCount, tailLines } from '../lib/diff'

const MAX_LINES = 200

/** 命令输出：还原 ANSI 颜色，网址和带行号的文件位置可以点开。 */
export const CommandOutput = memo(function CommandOutput({ text, targetId, cwd }: { text: string; targetId: string; cwd: string }) {
  // 先截取末尾再解析，持续输出的命令每次更新只处理看得见的部分。
  const lines = useMemo(() => {
    const { lines, current } = appendOutput(emptyOutput(), tailLines(text, MAX_LINES), 'stdout')
    return [...lines.map(({ segments }) => segments), current]
  }, [text])
  return (
    <pre className="qn-scroll max-h-72 overflow-auto whitespace-pre rounded-lg bg-qn-code px-3 py-2 font-mono text-ui-sm leading-5 text-qn-text/85">
      {lineCount(text) > MAX_LINES && <span className="block text-qn-dim">{t('…（仅显示末尾 200 行）')}</span>}
      {lines.map((segments, index) => <Fragment key={index}>
        {index > 0 && '\n'}<OutputLine segments={segments} targetId={targetId} cwd={cwd} files />
      </Fragment>)}
    </pre>
  )
})
