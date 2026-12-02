import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'

type CapabilityGuidance = {
  label: string
  detail: string
  command?: string
  link?: { label: string; href: string }
}

export function agentCapabilityGuidance(agent: AgentKind): CapabilityGuidance[] {
  const capabilities = AGENT_CAPABILITIES[agent]
  const suggestions: CapabilityGuidance = {
    label: t('下一条提示词建议'),
    detail: t('回复结束后，如果空输入框里出现建议，点击建议或按 Tab 即可填入。你可以修改后再发送。'),
  }
  if (agent === 'pi') {
    suggestions.detail = t('在运行 pi 的目标机安装扩展，再到电脑端「设置 → Agent → pi」，将可执行文件路径设为带 {flag} 参数的启动脚本。生成建议会额外调用模型。', {
      flag: '--prompt-autocomplete-next-prompt',
    })
    suggestions.command = 'pi install npm:@kliebhan/pi-prompt-autocomplete'
    suggestions.link = {
      label: t('提示词建议扩展说明'),
      href: 'https://pi.dev/packages/@kliebhan/pi-prompt-autocomplete#next-prompt-for-rpc-hosts-t3-code',
    }
  } else if (agent === 'codex') {
    suggestions.detail = t('需要 Codex CLI 0.172.0 或更新版本。在电脑端为目标启用建议并重启 Codex 后生效。每次生成会额外调用模型。')
    suggestions.link = {
      label: t('查看 Codex 官方协议'),
      href: 'https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server-protocol/src/protocol/v2/thread_sample.rs',
    }
  }

  const approvals: CapabilityGuidance = {
    label: t('工具审批'),
    detail: t('在输入框底部的访问模式菜单中选择「请求批准」。遇到需要确认的操作（如运行命令或修改文件），可以在对话里允许或拒绝。'),
  }
  if (!capabilities.approvals) {
    approvals.detail = t('pi 默认直接执行工具。可在目标机把 {file} 放入 pi 扩展目录 {directory}，然后重启 pi。该示例只对命中规则的 Bash 命令弹出确认。', {
      file: 'permission-gate.ts',
      directory: '~/.pi/agent/extensions/',
    })
    approvals.link = {
      label: t('pi 官方命令确认示例'),
      href: 'https://github.com/earendil-works/pi/blob/v1.6.1/packages/coding-agent/examples/extensions/permission-gate.ts',
    }
  }
  return [suggestions, approvals]
}
