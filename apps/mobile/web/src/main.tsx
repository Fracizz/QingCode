import './i18n'
import { readInitialTheme } from './initialTheme'

document.documentElement.dataset.theme = readInitialTheme()

// 界面必须动态导入：打包后静态依赖会拆成公共分包，先于入口执行，
// 模块顶层的 t() 会在语言确定前取到中文。
void import('./bootstrap')
