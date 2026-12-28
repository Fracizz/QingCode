import type { WorkspaceHandlers } from '../registry'
import { fsCreateFile, fsDelete, fsMkdir, fsRead, fsRename, fsStat, fsWrite } from './ops'
import { fsSearch, fsSearchCancel } from './search'
import { cancelProjectSearch, listProjectFiles, previewProjectFile, previewTempHtml, previewTempImage, previewTempStyle, readProjectFile, searchProjectFiles } from './projectFiles'
import { fsFindRepos } from './repos'
import { fsWatch } from './watch'

export const fsHandlers: WorkspaceHandlers = {
  'fs.stat': fsStat,
  'fs.read': fsRead,
  'fs.write': fsWrite,
  'fs.mkdir': fsMkdir,
  'fs.createFile': fsCreateFile,
  'fs.rename': fsRename,
  'fs.delete': fsDelete,
  'fs.search': fsSearch,
  'fs.searchCancel': fsSearchCancel,
  'fs.project.list': listProjectFiles,
  'fs.project.search': searchProjectFiles,
  'fs.project.searchCancel': cancelProjectSearch,
  'fs.project.read': readProjectFile,
  'fs.project.preview': previewProjectFile,
  'fs.temp.imagePreview': previewTempImage,
  'fs.temp.htmlPreview': previewTempHtml,
  'fs.temp.stylePreview': previewTempStyle,
  'fs.watch': fsWatch,
  'fs.findRepos': fsFindRepos,
}
