import pkg from '../package.json'

// 构建时由 build.mjs 注入；直接执行源码时使用 Server 包的版本。
declare const __QN_RELEASE_VERSION__: string | undefined
declare const __QN_BUILD_ID__: string | undefined

const releaseVersion = typeof __QN_RELEASE_VERSION__ === 'string' ? __QN_RELEASE_VERSION__ : pkg.version

/**
 * 打包时由 esbuild 内联，远端/本机运行的是同一份版本常量。
 * 附带构建哈希：发行版本号不变时，ensure --replace 也能认出旧 daemon 并替换。
 */
export const VERSION: string =
  typeof __QN_BUILD_ID__ === 'string' && __QN_BUILD_ID__ ? `${releaseVersion}+${__QN_BUILD_ID__}` : releaseVersion
