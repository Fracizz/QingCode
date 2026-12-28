## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，并继续连接受支持的旧版电脑版。新增的 Codex 换号检测、磁盘占用警告和 pi 的 OpenCode Go 额度需要更新电脑版或目标 Server 后使用。关闭 Android 的「是否通知消息」会同时暂停后台连接。需要使用这些功能时，请先升级对应的电脑和目标 Server，再升级 Android。

**QingCode Hub 服务器** Hub 服务端程序和部署协议没有变更，已部署的 Hub 无需先升级。

**重新发布** 已安装早期 `0.0.14` 的用户可下载本页的新安装包覆盖安装。应用内更新按版本号比较。

- pi 在新对话首次回复后生成标题。桌面和手机的模型选择器显示提供方，便于区分 OpenCode 与 OpenCode Go 的同名模型。活跃目标上的额度按 Codex 自动刷新间隔更新。
- 桌面内置浏览器会在匹配的登录表单上提示可用的已保存账号。用户选定账号后填入登录信息。
- Windows 和 Android 的更新下载支持取消后立即重试。
- 资源面板按 Windows 固定盘或 Linux 可写挂载点显示磁盘已用量、总量和使用率。任一磁盘超过 95% 时，主聊和终端底栏显示警告，悬停可查看所有超限盘。该信息需要更新后的桌面版和目标 Server。
- 桌面在打开用量详情或展开「设置 → 智能体 → Codex」时核对账号。检测到使用官方程序切换账号后，可重启空闲的 Codex，保留已保存的对话，关闭临时侧聊并暂停发送队列。手机收到换号重启事件后会清除该目标的旧额度缓存并暂停发送队列。
- 桌面和手机的用量详情支持 pi 的 OpenCode Go 额度，按当前模型显示 5 小时、每周和每月的已用与剩余比例及重置时间。需要目标机安装 pi 1.6 及以上和 curl 8.3 及以上版本。
- 定时任务可在集中管理页或项目面板的「更多操作」中把本次失败标记为已处理，保留运行记录和启停状态，再次失败时重新提醒。单次定时发送的入口改为发送按钮右键菜单中的「定时发送」，空白、仅有附件或编辑排队消息时不显示新建入口；已有待发任务时仍可查看、修改和取消。
- 桌面版不再显示应用图标角标，保留系统消息通知和应用内未读提示；「设置 → 关于」新增「允许获取 Beta 版」，默认跟随当前安装版本，可分别控制手动与自动检查。Android 关闭「是否通知消息」时会同时暂停后台连接并撤下常驻通知，之后仍可单独开启「后台保持连接」。
- 改进对话正文搜索结果，按标题、两行高亮片段和来源时间分层显示，并单独标出已归档记录。桌面端拖选链接文字后不再误打开链接，流式更新或回复收尾重排时保留原位置的选区和批注。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported older desktop versions. The new Codex account change detection, disk usage warnings, and pi OpenCode Go quota require an updated desktop or target Server. Turning off chat notifications on Android also pauses the background connection. To use these features, update the relevant desktop and target Server before updating Android.

**QingCode Hub server** The Hub server and its deployment protocol are unchanged. Existing Hub installations can stay on their current version.

**Re-release** If you already installed the earlier `0.0.14`, download the new installer from this page and install it over your existing copy. The in-app updater compares version numbers.

- pi generates a title after the first reply in a new chat. Desktop and mobile model pickers show the provider to distinguish identically named OpenCode and OpenCode Go models. Quotas for active targets refresh on the Codex refresh interval.
- The desktop browser suggests saved accounts on matching login forms. Selecting an account fills in its sign-in details.
- Windows and Android update downloads can be canceled and retried immediately.
- The resource panel shows disk used space, total capacity, and usage for Windows fixed drives or writable Linux mount points. When any disk exceeds 95%, the main chat and terminal status bars show a warning, and hovering lists every disk over the limit. This information requires the updated desktop and target Server.
- The desktop checks the Codex account when you open usage details or expand Settings → Agents → Codex. After the account is switched with the official program, you can restart an idle Codex. Saved chats are kept, temporary side chats close, and the send queue pauses. When the phone receives the account-changed restart event, it clears the target's cached quota and pauses its send queue.
- Usage details on desktop and mobile now show pi's OpenCode Go quota, with used and remaining percentages and reset times for the 5-hour, weekly, and monthly windows based on the current model. This requires pi 1.6 or later and curl 8.3 or later on the target.
- Failed scheduled tasks can be marked as handled from More actions in the schedule center or project panel, keeping run history and enabled state; another failure brings the reminder back. One-off scheduled sends now appear under Schedule send in the send button's context menu. The new entry is hidden for empty text, attachments only, or while editing a queued message; an existing scheduled send can still be viewed, edited, or canceled.
- The desktop no longer shows app icon badges, while keeping system notifications and in-app unread indicators. Settings → About adds Allow beta updates, which follows the installed version by default and applies to both manual and automatic checks. Turning off chat notifications on Android also pauses the background connection and removes the ongoing notification; the background connection can still be turned back on separately.
- Chat content search results now separate the title, two highlighted snippet lines, and source time, with archived records marked separately. On desktop, dragging across link text no longer opens the link, and selections and annotations stay in place while streaming replies update or finish formatting.
