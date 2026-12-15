// Claude 终端聊天的新会话默认模型与思考强度：电脑和手机共用。
// 新建终端时按新会话偏好传官方启动参数，会话里确认的切换写回偏好，与主聊天发送后记住选择一致。
import { TERMINAL_EFFORT_LEVELS } from '../../protocol/src/agentTerminal'
import { isTerminalModelId } from '../../protocol/src/terminalChat'
import { modelOverridesFor, type ModelOption } from './modelSelection'
import { terminalModelChoices } from './terminalChat'
import type { ThreadModelPrefs } from './threadModel'

export type TerminalLaunchModel = { model?: string; effort?: string }

/**
 * 与主聊天新会话相同的覆盖规则：未选择的项不传，交给 CLI 自身配置；列表未加载时按偏好原样传。
 * 用户已隐藏的模型不再用来启动新会话：输入框会因此只显示「模型」，改为不传 `--model`，由 CLI 按账号默认选择。
 */
export function terminalLaunchModel(prefs: ThreadModelPrefs, models: readonly ModelOption[],
  hidden?: readonly string[]): TerminalLaunchModel {
  if (prefs.model && hidden?.includes(prefs.model)) prefs = { ...prefs, model: null }
  const overrides = models.length ? modelOverridesFor('claude', models, prefs) : { model: prefs.model, effort: prefs.effort }
  // default 是“交给 Claude 选择”的别名，等同于不指定。
  const model = overrides.model && overrides.model !== 'default' && isTerminalModelId(overrides.model) ? overrides.model : undefined
  const effort = overrides.effort && TERMINAL_EFFORT_LEVELS.includes(overrides.effort) ? overrides.effort : undefined
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

/** CLI 回报的模型与强度；字段为空表示这一刻没有读到。 */
export type TerminalReportedModel = { model?: string; effort?: string }

/**
 * 回报的模型转成列表里的模型 id，可能只回报显示名，解析规则同模型选择器。
 * 列表未加载时不解析：加载后同一模型可能解析成别名，会被误当成切换。
 */
function reportedModelId(models: readonly ModelOption[], model: string): string | undefined {
  return models.length ? terminalModelChoices([...models], model, true, undefined).selected : undefined
}

/**
 * 跟踪同一终端会话里的回报，有切换时返回要记为新会话默认的当前模型与强度。
 * 第一次读到的是启动参数或旧会话原有的配置，只作基准；之后换成别的值才算用户切换。
 * 与主聊天发送后记下整份配置一致，只改强度也一并记下当前模型，否则强度可能不被默认模型支持。
 * 读不到的时刻（如换模型后强度重绘）不清空基准，避免把重新读到的同一档位当成切换。
 */
export function createTerminalModelTracker(): (next: TerminalReportedModel, models: readonly ModelOption[]) => TerminalLaunchModel | undefined {
  let last: TerminalReportedModel = {}
  // 换模型时强度还没重新读到：先只记模型，读到档位后即使与之前相同也补记一次。
  let effortPending = false
  return (next, models) => {
    const model = next.model ? reportedModelId(models, next.model) : undefined
    const effort = next.effort && TERMINAL_EFFORT_LEVELS.includes(next.effort) ? next.effort : undefined
    const changed = (!!model && !!last.model && last.model !== model) || (!!effort && !!last.effort && last.effort !== effort) ||
      (!!effort && effortPending)
    last = { model: model ?? last.model, effort: effort ?? last.effort }
    if (!changed) return undefined
    effortPending = !effort
    return { ...(last.model ? { model: last.model } : {}), ...(effort ? { effort } : {}) }
  }
}
