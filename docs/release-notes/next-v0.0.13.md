## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，并继续连接受支持的旧版电脑版。新增的同一 Hub 内加入账户申请、跨设备项目管理和 Codex 异步提问跳过，需要更新处理这些请求的电脑版或目标节点。需要使用这些功能时，请先升级对应电脑和目标 Server，再升级 Android。

**QingCode Hub 服务器** Hub 服务端程序和部署协议没有变更，已部署的 Hub 无需先升级。账户新能力由客户端和目标节点提供。

- 同一账户中的电脑、手机与 SSH 节点可以通过 Hub 使用彼此共享的项目。登录同一个 Hub 的设备可以申请加入账户，双方核对数字后确认。
- 手机和平板改进了对话搜索、历史加载、设备切换和双栏布局。断线重连与切换网络时会继续核对待发消息的送达状态，减少误重发和草稿丢失。
- Claude 默认使用 SDK 对话，仍可按目标选择终端聊天或终端。桌面和手机补齐了权限、计划状态和文件预览入口，终端聊天改进了慢网发送和审批卡片。
- 新增存储与清理设置，支持查看分类占用和清理下载缓存。用量页面区分主机历史用量和账户额度，手动刷新 Codex 额度最短间隔为 5 分钟。
- 改进 Windows 和 Android 的应用内更新体验。目标 Server 更新失败时可回退，已配置发布签名的 Hub 或 TLS 连接支持验证并分发 Server 更新。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and can still connect to supported older desktop versions. New account join requests on the same Hub, cross-device project management, and skipping Codex asynchronous questions require updated desktops or target nodes for the requests they handle. To use these features, update the relevant desktop and target Server before updating Android.

**QingCode Hub server** The Hub server and its deployment protocol are unchanged. Existing Hub installations can stay on their current version. The new account features run on the clients and target nodes.

- Desktops, phones, and SSH nodes on the same account can use shared projects through the Hub. Devices signed in to the same Hub can request account access and confirm it by matching a number on both devices.
- Chat search, history loading, device switching, and tablet layouts have been improved. After a reconnect or network switch, the app checks delivery status to reduce duplicate sends and lost drafts.
- Claude now defaults to SDK chat. Terminal Chat and Terminal remain available per target. Desktop and mobile have improved access to permissions, plan status, and file previews. Terminal Chat handles slow sends and approval cards more reliably.
- Storage settings show disk usage by category and let you clear downloaded files and caches. Usage views distinguish host history from account limits. Manual Codex quota refreshes are spaced at least five minutes apart.
- Windows and Android app updates are easier to track. The target Server can roll back after an unsuccessful update. When release signing is configured, Hub and TLS connections can deliver verified Server updates.
