## 中文

**Android 与电脑版兼容性** 无强关联。本版改动集中在电脑版对话界面，Android 可单独更新。

- 对话里 Agent 给出的沙箱文件链接（如 `sandbox:/mnt/data/` 下的 PDF、ZIP）现在显示为可点击的下载链接，单击即可另存到本机，HTML 文件在应用内预览。右键可下载到本机、下载并打开、在应用内打开或复制路径。
- 对话中的图片新增右键菜单：查看大图、复制图片、图片另存为。沙箱图片另存为时按目标机上的原文件下载，并可复制路径。
- 图片预览默认尺寸调大，报告类长图打开后即可看清正文。

本版应用代码来自提交 `ffb01880`。

## English

**Android desktop compatibility** No strong dependency. This release mainly changes the desktop chat view, so Android can be updated on its own.

- Sandbox file links from agents in chat (such as PDF and ZIP files under `sandbox:/mnt/data/`) now appear as clickable download links. Click one to save it to this computer; HTML files open in the in-app preview. Right-click to download, download and open, open in the app, or copy the path.
- Images in chat have a new context menu: View larger, Copy image, and Save image as. Saving a sandbox image downloads the original file from the target, and you can also copy its path.
- Image previews open larger by default, so long report pages are readable right away.

The app code for this release comes from commit `ffb01880`.
