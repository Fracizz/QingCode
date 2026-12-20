import { expect, it } from 'vitest'
import { parseAsyncQuestions } from './asyncQuestions'
import { recommendedOptions } from './recommendedOption'

const names = ['业务管家', '业务运维', '智造管家']

it.each([
  ['我推荐「业务管家」，四个字能涵盖租户、数据、SQL 和配置，也能和已有的「运维中心」区分开。', names, ['业务管家']],
  ['用哪个？推荐使用业务运维。', names, ['业务运维']],
  ['推荐：只改电脑和手机', ['只改电脑', '只改电脑和手机'], ['只改电脑和手机']],
  ['Which one? I recommend using "Redis".', ['Memcached', 'Redis'], ['Redis']],
  ['Recommended option: B', ['A', 'B'], ['B']],
])('识别题目里写明的推荐项：%s', (question, labels, expected) => {
  expect(recommendedOptions(question, labels, false)).toEqual(expected)
})

it.each([
  ['两个平台统一用哪个？', names],
  ['不推荐「业务运维」，你选哪个？', names],
  ["I don't recommend Redis. Which one?", ['Memcached', 'Redis']],
  ['推荐「业务管家」还是「业务运维」？', names],
  ['推荐 Astra', ['A', 'B']],
  ['推荐「甲」', ['甲（推荐）', '甲']],
])('没有明确推荐或已有标记时不加：%s', (question, labels) => {
  expect(recommendedOptions(question, labels, false)).toEqual([])
})

it('多选题可以有多个推荐项', () => {
  expect(recommendedOptions('推荐「业务管家」和「智造管家」', names, true)).toEqual(['业务管家', '智造管家'])
})

it('异步提问带上推荐标记，选项原文不变', () => {
  const [question] = parseAsyncQuestions('m', [{ title: '我推荐「业务管家」。统一用哪个？', options: names }])
  expect(question!.options.map(({ label, recommended }) => [label, recommended])).toEqual([
    ['业务管家', true], ['业务运维', undefined], ['智造管家', undefined],
  ])
})
