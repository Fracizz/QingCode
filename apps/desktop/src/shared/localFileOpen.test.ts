import { expect, it } from 'vitest'
import { isExecutableLocalPath } from './localFileOpen'

it('识别会被系统直接运行的文件，含 Windows 忽略的末尾点和空格', () => {
  expect(isExecutableLocalPath('C:\\Users\\me\\Downloads\\setup.EXE')).toBe(true)
  expect(isExecutableLocalPath('C:\\tmp\\run.bat. .')).toBe(true)
  expect(isExecutableLocalPath('/Users/me/Tool.app')).toBe(true)
  expect(isExecutableLocalPath('/home/me/install.sh')).toBe(true)
})

it('普通文档、无扩展名与点开头的文件不算', () => {
  expect(isExecutableLocalPath('C:\\Temp\\preview.html')).toBe(false)
  expect(isExecutableLocalPath('/home/me/report.pdf')).toBe(false)
  expect(isExecutableLocalPath('/home/me/Makefile')).toBe(false)
  expect(isExecutableLocalPath('/home/me/.bashrc')).toBe(false)
})
