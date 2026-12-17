// Claude 终端聊天的新会话默认模型与思考强度：电脑和手机共用。
// 新建终端时按新会话偏好传官方启动参数，会话里确认的切换写回偏好，与主聊天发送后记住选择一致。
import { TERMINAL_EFFORT_LEVELS } from '../../protocol/src/agentTerminal'
import { isTerminalModelId } from '../../protocol/src/terminalChat'
import { modelOverridesFor, type ModelOption } from './modelSelection'
import { claudeModelName } from './modelText'
import { terminalModelChoices } from './terminalChat'
import { matchModelOption, type ThreadModelPrefs } from './threadModel'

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

/** CLI 回报的模型与强度；字段为空表示这一刻没有读到。launchModel、switched 含义见 TerminalChatState。 */
export type TerminalReportedModel = { model?: string; effort?: string; launchModel?: string; switched?: boolean }

/**
 * 回报的模型转成列表里的模型 id，可能只回报显示名，解析规则同模型选择器。
 * 列表未加载时不解析：加载后同一模型可能解析成别名，会被误当成切换。
 */
function reportedModelId(models: readonly ModelOption[], model: string): string | undefined {
  return models.length ? terminalModelChoices([...models], model, true).selected : undefined
}

/**
 * `/model` 回执只有「Opus 5.5」这样的显示名。别名表没有解析后的 ID，按别名对应；
 * 有解析 ID 时版本必须一致。只有账号默认项能解析到该模型时记为 default。
 */
function switchedModelId(models: readonly ModelOption[], label: string): string | undefined {
  const exact = reportedModelId(models, label)
  if (exact) return exact
  const name = claudeModelName(label.replace(/^Claude /u, ''))
  const sameModel = (item: ModelOption) => !!item.resolvedModel && claudeModelName(item.resolvedModel) === name
  const alias = models.find((item) => item.model === matchModelOption(models, label))
  if (alias && (!alias.resolvedModel || sameModel(alias))) return alias.model
  return models.find((item) => item.model === 'default' && sameModel(item))?.model
}

/**
 * 跟踪同一终端会话里的回报，有切换时返回要记为新会话默认的当前模型与强度。
 * 第一次读到的是启动参数或旧会话原有的配置，只作基准；之后换成别的值才算用户切换。
 * 与主聊天发送后记下整份配置一致，只改强度也一并记下当前模型，否则强度可能不被默认模型支持。
 * 读不到的时刻（如换模型后强度重绘）不清空基准，避免把重新读到的同一档位当成切换。
 * 新会话在首条回复前通常不回报模型，只有启动参数：此时首次读到的若是 `/model` 回执，就是用户刚切换的，不能当成基准。
 */
export function createTerminalModelTracker(): (next: TerminalReportedModel, models: readonly ModelOption[]) => TerminalLaunchModel | undefined {
  let last: TerminalLaunchModel = {}
  let started = false
  // 已处理过的原始回报。同一条回执会随每次读取重复出现。
  let seen: string | undefined
  // 换模型时强度还没重新读到：先只记模型，读到档位后即使与之前相同也补记一次。
  let effortPending = false
  return (next, models) => {
    const receipt = started && !!next.switched && next.model !== seen
    const model = next.model ? (receipt ? switchedModelId : reportedModelId)(models, next.model) : undefined
    // 列表未加载时先留着回执，加载后再解析。
    if (next.model && !(receipt && !models.length)) seen = next.model
    if (next.model || next.launchModel) started = true
    const effort = next.effort && TERMINAL_EFFORT_LEVELS.includes(next.effort) ? next.effort : undefined
    const changed = (!!model && (last.model ? last.model !== model : receipt)) || (!!effort && !!last.effort && last.effort !== effort) ||
      (!!effort && effortPending)
    last = { model: model ?? last.model, effort: effort ?? last.effort }
    if (!changed) return undefined
    effortPending = !effort
    return { ...(last.model ? { model: last.model } : {}), ...(effort ? { effort } : {}) }
  }
}
