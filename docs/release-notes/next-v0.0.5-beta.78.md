## 中文

**Android 与电脑版兼容性** 无强关联。Android 可单独升级，继续连接支持现有手机协议的电脑版。网关明确报告不支持的协议时，手机会显示两端版本并提示更新。

- 电脑版移除了标题栏固定的「侧边对话」按钮。侧聊可在自己的顶栏收起或结束，从主聊顶栏重新展开。
- 电脑和手机的「最近更新」排序会在后台保留项目位置。出现提示点时可点时钟应用新顺序。手机回到前台或收到会话活动后会补读会话列表，下拉刷新也可应用新顺序。
- 手机连接中断后可重新接回对话。删除远程目标后，电脑和手机会清理它的项目登记和列表缓存，目标机上的文件与会话历史保留。
- 电脑和手机的对话表格支持复制列数据、下载 CSV 和展开预览。内置浏览器的元素批注可逐条展开编辑，保留已填写的意见。

本版应用代码来自提交 `2bf8a9ae`。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to connect to desktops that support the current mobile protocol. If the gateway reports an unsupported protocol, Android shows both versions and prompts you to update.

- The desktop title bar no longer has a pinned Side Chat button. Hide or end a side chat from its own header, or reopen it from the main chat header.
- Recent Updates keeps projects in place as conversations update in the background. When a dot appears, select the clock to apply the new order. Mobile refreshes conversation lists when it returns to the foreground or receives conversation activity. Pulling down to refresh also applies the new order.
- Mobile can resume a conversation after losing its connection. Removing a remote target clears its project registrations and cached lists on desktop and mobile. Files and conversation history stay on the target host.
- Chat tables on desktop and mobile support copying column data, downloading CSV, and opening an expanded preview. Expand individual annotations in the built-in browser to edit them and keep the feedback already entered.

The app code for this release comes from commit `2bf8a9ae`.
