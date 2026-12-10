// 单独成模块并由 terminalGpu 动态导入：插件按需加载，单测注入替身时也不会解析这个依赖。
export { WebglAddon } from '@xterm/addon-webgl'
