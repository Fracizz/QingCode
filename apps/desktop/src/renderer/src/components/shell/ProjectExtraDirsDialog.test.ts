import { describe, expect, it } from 'vitest'
import { addExtraDir, parentDirectory } from './ProjectExtraDirsDialog'

describe('附加目录对话框', () => {
  it('从项目的上一级目录开始挑选', () => {
    expect(parentDirectory('/srv/app')).toBe('/srv')
    expect(parentDirectory('/srv')).toBe('/')
    expect(parentDirectory('/')).toBeUndefined()
    expect(parentDirectory('D:\\code\\app\\')).toBe('D:\\code')
    expect(parentDirectory('D:\\code')).toBe('D:\\')
    expect(parentDirectory('D:\\')).toBeUndefined()
  })

  it('不加入项目本身或重复目录，并给出原因', () => {
    expect(addExtraDir('/srv/app', [], '/srv/api')).toEqual({ dirs: ['/srv/api'] })
    expect(addExtraDir('/srv/app', [], '/srv/app/').error).toBeTruthy()
    expect(addExtraDir('D:\\code\\app', ['D:\\code\\api'], 'd:/code/API')).toMatchObject({ dirs: ['D:\\code\\api'], error: expect.any(String) })
  })
})
