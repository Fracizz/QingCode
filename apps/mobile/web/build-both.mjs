import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const configFile = fileURLToPath(new URL('./vite.config.ts', import.meta.url))

async function buildStyles(mode) {
  const result = await build({ configFile, mode })
  const bundles = Array.isArray(result) ? result : [result]
  return new Map(bundles.flatMap(({ output }) => output
    .filter((entry) => entry.type === 'asset' && entry.fileName.endsWith('.css'))
    .map(({ fileName, source }) => [fileName, Buffer.from(source)])))
}

const android = await buildStyles('production')
const browser = await buildStyles('browser')

// 两端入口和资源路径不同，但共用的 CSS 必须一致。
if (android.size === 0 || android.size !== browser.size || [...android].some(([name, source]) => {
  const browserSource = browser.get(name)
  return !browserSource || !source.equals(browserSource)
})) {
  throw new Error('Android 与手机网页版生成的 CSS 不一致')
}

console.log(`Android 与手机网页版的 ${android.size} 个 CSS 产物一致。`)
