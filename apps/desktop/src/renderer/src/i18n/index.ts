// 只能依赖语言核心与词典：main.tsx 只静态导入它，界面再动态导入，保证其他模块求值时语言已确定。
import { initLocale } from '../../../../../../packages/codex-client/src/i18n/localeInit'
import components from './components.en'
import configTransfer from './configTransfer.en'
import core from './core.en'
import features from './features.en'
import schedule from './schedule.en'
import plugins from './plugins.en'
import agentPlugins from './agentPlugins.en'
import browserPreview from '../features/browserPreview/browserPreview.en'

initLocale([core, components, configTransfer, features, schedule, plugins, agentPlugins, browserPreview])
