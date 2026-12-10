## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。

- 优化手机的项目主机筛选弹层。主机列表铺满内容区，主机较多时可按名称或地址搜索，再次打开时会定位到当前选项。
- 手机加载项目对话时，找不到 Codex、Claude 或 Pi 可执行文件会直接跳过对应 Agent，列表读取超时仍可重试。
- 修复电脑版全选快捷键会选中整个窗口的问题。焦点在输入框时，全选只作用于当前编辑区域。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions.

- The mobile project host picker uses the full sheet width, supports searching longer lists by host name or address, and scrolls to the current selection when reopened.
- When loading project chats on mobile, the list skips Codex, Claude, or Pi if its executable is missing. List requests that time out can still be retried.
- Fixed desktop Select All highlighting the whole window. With a text field focused, the shortcut selects only that field's text.
