// 只能依赖语言核心与词典：main.tsx 首个导入它，保证其他模块求值时语言已确定。
import { initLocale } from '../../../../../../packages/codex-client/src/i18n/localeInit'
import components from './components.en'
import core from './core.en'
import features from './features.en'
import schedule from './schedule.en'
import plugins from './plugins.en'
import agentPlugins from './agentPlugins.en'
import browserPreview from '../features/browserPreview/browserPreview.en'
import delegation from '../features/delegation/delegation.en'

initLocale([core, components, features, schedule, plugins, agentPlugins, browserPreview, delegation])
