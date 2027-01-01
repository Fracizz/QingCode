# Android 原生桥协议（与 T11 约定）

页面加载地址：`https://appassets.androidplatform.net/assets/web/index.html`。原生层用 `shouldInterceptRequest` 把 `/assets/web/**` 映射到 APK 内 `assets/web/**`，所有其他请求返回 403；`http(s)` 外链交给系统浏览器。页面需使用 `viewport-fit=cover` 与 `env(safe-area-inset-*)`。

## 调用

`window.QnNative.request(json: string): string`

页面应在发起首个请求前定义 `window.__qnNativeCallback`。入参：`{id, method, params}`，`id` 原样回传。`request` 立即返回 JSON 字符串确认：

```json
{"id":1,"queued":true}
```

排队失败时返回 `{"id":1,"queued":false,"error":"..."}`。每个成功排队的请求都会异步收到一次 `window.__qnNativeCallback(json)`：

```json
{"id":1,"ok":true,"result":...}
{"id":1,"ok":false,"error":"可读错误","code":"network"}
```

`error` 是字符串，`code` 可选（`fingerprint`、`unauthorized`、`bad_request`、`network`、`protocol`、`storage`、`clipboard`、`server`、`gateway`、`internal` 等）。事件流不占请求 id，另行回调：

```json
{"stream":"s1","event":{"name":"target.state","payload":{...}}}
{"stream":"s1","closed":true,"error":null,"reason":"interrupted"}
{"stream":"s1","closed":true,"error":"事件流 60 秒无数据，已断开","reason":"heartbeat_timeout"}
```

`reason` 在新原生壳上区分 `peer_closed`（读到流结束）、`interrupted`（读失败或主动关闭）与 `heartbeat_timeout`。旧壳仍可能仅返回 `error`。线路用网关事件流响应的 `X-QingCode-Link-Route` 头，手机连接日志与 `mobile.linkDrop` 只使用固定枚举及时间。

## 启动主题

- `window.QnNative.systemLight()` 同步返回 Android 当前应用配置是否为浅色，与 `appearance.systemTheme` 一致。进场页和首次挂载使用同步值，旧壳和手机网页回退到媒体查询。
- `window.QnNative.setLaunchTheme(theme, followSystemDark)` 只保存手选的 `light`、`gray` 或 `dark` 和跟随开关，供下次启动使用。Android 12 起同时同步应用日夜模式。系统自动变色不改写手选值。

## 启动保护与系统分享

- `window.QnNative.launchSafeMode()` 同步返回是否在安全模式；旧壳省略此方法。Android 在前台加载前记录启动，到页面可见并在前台稳定 5 秒后清除本轮失败记录。主动退出或进入后台时撤销未崩溃的尝试。连续两次未完成时，页面打开工作台并提供「照常打开」。
- `window.QnNative.shareVersion()` 返回 1。前台解锁或收妥新分享后，原生发送 `qn-share-changed` 页面事件，页面可通过 `share.list` 查询。图片 URI 必须持有来源应用授予的读取权限，先限量读入再按文件内容校验。每张图片的源文件读取上限 16 MiB，压缩后共享图片总计 700 KiB、最多 20 张。文字最多 64 Ki UTF-16 字符。
- 原生最多暂存 8 次分享，每次保留 10 分钟。页面处理一条后接着展示下一条，成功加入草稿或取消后使用 `share.remove` 删除。外部 Intent 不能指定对话或发送消息。分享的正文、地址和图片不进入连接日志。

## 界面语言

`window.QnNative.setLocale(preference: string): void`

直接同步调用，不经 `request`，没有异步回调。`preference` 取 `'system'`、`'zh'`、`'en'`，其他值忽略。原生层将偏好保存到 SharedPreferences，未设置时按 `system`；`system` 只看系统首选语言，中文（含繁体地区）开头显示中文，否则英文。页面在启动时和用户切换语言后调用。

偏好决定原生层直接显示的文字：通知渠道名、常驻通知和安装结果 Toast，资源位于 `res/values`（英文，默认）与 `res/values-zh`。调用后立即更新已创建的渠道名和运行中的通知。系统选择器与安装确认界面由 Android 按系统语言显示。

回传给页面的 `error` 与事件流提示始终为中文，由页面用 `translateMessage` 翻译。新增或修改提示时同步 `packages/codex-client/src/i18n/android.en.ts`，带变量的提示登记 `{name}` 模板键。电脑网关返回的错误正文原样透传。

## 对话通知

Android 桌面角标由系统管理。带地址的通知按原标签更新，每条设置 `setNumber(1)`。收到已读事件或手机成功标为已读时，仅撤下对应的完成和失败通知。后台连接与下载渠道创建时设置 `setShowBadge(false)`，不覆盖已有的系统偏好。桌面可能显示数字或圆点，实际显示还受通知权限、渠道和桌面设置影响。

原生桥提供同步的 `window.QnNative.notificationVersion()` 并返回 4。版本 4 支持单独打开后台连接通知设置。版本 2 支持对话定位和按地址撤下通知。没有此方法时，对话通知仅发送正文。Android 通知和常驻任务摘要受手机对话通知开关控制。网页浏览器的 Web Push 沿用单独的配置。

- `qn notify` 走已连接电脑的 `server.evt` 中的 `ui.notify`，不回放。应用内以纯文本展示标题与正文，后台在页面内存保留最近 32 条，回来后逐条查看。后台开启对话通知及「Agent 主动提醒」时调用 `notifications.show {body,category:'reminder'}`，正文固定为「你有一条新提醒」或对应译文，没有标题、去向和操作。版本 3 在后台只保留一条此类通知，更新时不重复响铃，回前台撤下。手机网页不为此事件发送 Web Push。
- 手机本机保存静音分类。审批、登录及其他待处理事项为 `action`，待回答为 `question`，失败为 `failed`，完成为 `done`，Agent 主动提醒为 `reminder`。默认全部允许，仍需开启总开关。静音只过滤系统提醒，保留应用内消息和常驻摘要。静音时撤下对应通知并废弃旧快捷操作，重新开启时不补发。
- `address` 为 `{desktopId,targetId,agent,threadId}`。终端使用 `{desktopId,targetId,projectId,termId,agent?,threadId?}`，只接回原终端，不从通知创建新进程。锁屏只显示固定提示和 Agent 名。路由存在应用内部的显式 Intent 中，系统通知使用不含原始标识的稳定标签。
- `revision` 是每条提醒新分配的随机编号。原生层不持有请求内容。Android 12 起，`buttons` 为 `approval` 时提供允许和拒绝，为 `reply` 时使用 RemoteInput。按钮需要系统解锁。更早的版本只提供打开。只有非导出的 `ChatNotificationActivity` 接收操作，导出的主 Activity 不接收通知参数。
- `operation` 可取 `open`、`accept`、`decline` 或 `reply`。只有手动回复带 `text`，最多 4096 个 UTF-16 字符。页面在启动、恢复和窗口获得焦点（`qn-notification-focus`）时读取内存队列。手机重新连接后可以恢复去向。冷启动、断线、请求变更、需要二次确认或无法核对时只打开对话。
- 提交沿用手机审批、回答和消息发送队列。复用网关已允许的 `thread.attention.list` 和 `codex.status {agent,notifications:true}`。后者按需返回进程实例标识、序号上限、正在运行的对话、最近结束和待响应的事件序号。网关支持保留响应校验字段时返回 `guardedNotifications:true`。通知审批和同步回答经 `codex.send` 携带 `msg.qingcodeNotification {instance,seq}`，目标在消费请求前重新核对并剥离校验字段。未升级的组件只支持打开。
- 核对非阻塞提问时，`codex.status` 额外携带 `notificationQuestion {threadId,id}`。仅当目标返回 `notifications.questionPending:true` 且对话里的问题内容仍一致、没有待发回答时，才走消息发送队列。
- Android 无额外推送服务。应用进程被系统回收后不保证新通知送达。已经发出的通知可冷启动应用，旧操作不会自动提交。

## 方法

| method | params | result |
| --- | --- | --- |
| `probe` | `{host, port?}` | `{fingerprint, name, version, desktopName?, protocol?}`，不校验证书，只返回叶子证书 DER 的 SHA-256（64 位小写 hex） |
| `pair` | `{host, port?, fp, code, deviceName?}` | `{token, desktopName}`；按 `fp` 固定证书。`deviceName` 留空时填写本机机型 |
| `camera.request` | `{}` | `{granted:true}`；扫配对码前申请系统相机权限，已授权时直接返回。拒绝授权返回 `camera_denied`，设备没有相机返回 `camera_unavailable`。页面随后用 `getUserMedia` 打开相机并在本机识别，WebView 只放行本应用页面的视频采集。 |
| `pair.pending` | `{}` | 读取并消费冷启动接到的配对链接。没有链接时返回 `null`。 |
| `rpc` | `{host, port?, fp, token, method, params?, agent?}` | 透传电脑网关 `/rpc` 的 `result`；`token` 只放 `Authorization` 头。同时带本 WebView 的 `X-QingCode-Event-Client` 编号。`/rpc` 和 `/events` 请求都带 `X-QingCode-Device-Name`（百分号编码的机型），电脑据此更新已配对设备的名称 |
| `preview.show` | `{host, port, fp, id, targetId, address}` | 使用网关签发的临时预览 ID 建立固定证书的 TLS 隧道。独立 WebView 仅预览 HTTP 开发服务，不注入原生桥。关闭时完成调用并释放监听 |
| `preview.html` | `{id, title, html, sourceLabel, notice}` | 独立 WebView 显示已嵌入图片和样式的 HTML，执行内嵌脚本，不注入原生桥，不加载网络、文件和内容提供器资源。点「查看源码」返回 `source`，关闭或返回时返回 `close` |
| `preview.close` | `{id}` | 关闭匹配的预览窗口。过期调用不影响新窗口 |
| `events.open` | `{host, port?, fp, token, linkRoute?}` | 字符串 stream id，例如 `"s1"`。传 `linkRoute:true` 且网关返回线路头时，改为 `{stream,route}`，其中 `route` 为 `lan` 或 `hub`。成功回包先于该流的事件或断开回调。请求带与 `rpc` 相同的 `X-QingCode-Event-Client` 编号，网关只向这条流补发 `codex.attach` 回放；后台连接服务的流使用固定编号 `keepalive`，网关只向它发心跳。`rpc` 和事件流都接受 gzip 响应，由原生层解压 |
| `events.close` | `{stream}` | `{closed:true}`；`stream` 也接受 `{stream:"s1"}` |
| `launch.openNormally` | `{}` | 在前台已解锁时退出安全模式并重新加载工作台，重新尝试恢复上一次对话 |
| `share.list` | `{}` | 前台解锁后列出尚未过期的 `[{id,expiresAt,hasText,imageCount,issues}]`，保留入队顺序 |
| `share.read` | `{id}` | 前台解锁后读取该条分享的 `{id,expiresAt,text,images}`，图片使用选图接口的 `{name,mime,dataUrl}`。已过期或移除返回 `null` |
| `share.remove` | `{id}` | 从本机删除指定分享，返回该分享是否已不存在。前台解锁后调用 |
| `hub.login` | `{code}` | `{endpoint}`；先通过证书指纹和设备列表检查登录码，再保存到本机 |
| `hub.status` | `{}` | `{endpoint?}`；读取本机保存的登录状态 |
| `hub.logout` | `{}` | `{}`；清除本机保存的登录信息 |
| `hub.devices` | `{}` | `{devices:[{id,name,host,port,fingerprint,online,lastSeenAt,bytes,user?}]}`；列出当前 Hub 账号可管理的电脑 |
| `hub.revoke` | `{id}` | `{ok:true}`；撤销 Hub 中的设备注册 |
| `hub.proof` | `{data}` | `{proof}`，以 Hub 登录 key 计算的 HMAC-SHA256（base64url）。只接受以 `qn-account-join-v1-proof\n` 开头、1 KiB 以内的内容 |
| `account.identity` | `{}` | `{publicKey, deviceName}`，公钥为 SPKI DER 的 base64url（无填充），`deviceName` 为本机机型。首次调用时在 Android Keystore 生成不可导出的 P-256 密钥 |
| `account.sign` | `{data}` | `{signature}`，SHA256withECDSA 的 DER 签名（base64url）。只接受以 `qn-account-login-v1\n` 开头、UTF-8 1 KiB 以内的内容；不会生成密钥 |
| `account.verify` | `{publicKey, data, signature}` | `{ok}`。公钥或签名格式不对也返回 `ok:false`；`data` 上限 16 Ki UTF-16 字符 |
| `account.request` | `{host, port, fp, path, token?, body}` | 节点网关的响应对象。`path` 只允许 `/account/enroll`、`/account/request`、`/account/challenge`、`/account/login`、`/account/roster`；`body` 为对象，解压后的响应上限 4 MiB |
| `account.reset` | `{}` | `{ok:true}`；删除本机账户密钥 |
| `background.get` | `{}` | 本机后台保持连接开关，默认 `true` |
| `background.set` | `{enabled}` | 保存并返回开关值 |
| `background.connection` | `{active,enabled?}` | 同步当前是否有选中的电脑及是否允许后台连接，返回 `active`。`enabled` 省略时按 true 处理，传 false 停止服务并保留前台事件流端点。原生开关开启、页面允许且有电脑时，Activity 在 onPause 启动连接服务，onResume 停止服务并撤下常驻通知。 |
| `battery.status` | `{}` | `{ignoring}`：本应用是否已在系统电池优化白名单中 |
| `battery.request` | `{}` | 在前台依次尝试打开电池优化豁免页、电池优化列表页、应用详情页，返回 `{opened:true}`；都不可用时报 `unsupported` |
| `notifications.request` | `{}` | 主动启用对话通知时请求 Android 13 及以上的通知权限，返回 `true` 表示已处理请求。 |
| `notifications.allowed` | `{}` | 返回系统和对话通知渠道是否允许通知，授权弹窗或系统设置返回后重新读取。 |
| `notifications.settings` | `{channel?: "connection"}` | 版本 3 起默认打开对话通知设置。版本 4 可指定 `connection` 打开独立的后台连接通知设置，首次访问会创建该渠道。总权限关闭、渠道不存在或无法直达时回退到应用通知设置或应用详情页。 |
| `notifications.show` | `{body,category?,address?,revision?,buttons?}` | 发送本机对话状态通知，正文限 160 字符。同一地址替换上一条。版本 3 记录分类，`test` 为无去向、无操作的本机测试，重复测试只保留一条，60 秒后自动撤下。仅传正文时保持旧行为。 |
| `notifications.cancel` | `{address}`、`{category}` 或 `{all:true}` | 按地址、分类（版本 3）或全部撤下对话通知。不影响连接、下载和更新通知。 |
| `notifications.activity` | `{running,pending,address?}` | 连接服务常驻通知显示运行中与待处理的对话数量，优先打开一条待处理对话。只显示非零项，空闲时仅显示「回到 QingCode」。系统中隐藏后台连接通知也会隐藏数量摘要，不影响对话通知。 |
| `notifications.pending` | `{}` | 已解锁时取出下一次通知点按，返回 `{address,revision,operation,text?}`。无去向或未解锁时返回 `null`。 |
| `screen.get` | `{}` | 本机屏幕常亮开关，默认 `false` |
| `screen.set` | `{enabled}` | 保存并返回屏幕常亮开关。应用窗口可见时生效。 |
| `appearance.systemTheme` | `{}` | 返回 Android 当前是否使用浅色主题。系统主题变化或应用回到前台时调用 `window.__qnSystemTheme(light)`。 |
| `appearance.systemBars` | `{light}` | 根据 WebView 当前配色设置系统栏，返回 `light`。浅色配色使用深色系统图标。 |
| `clipboard.read` | `{}` | 剪贴板文本字符串（无内容时 `""`） |
| `clipboard.write` | `{text}` | `{ok:true}`。文本上限 256 Ki UTF-16 字符。 |
| `table.saveCsv` | `{csv}` | 在本机系统保存界面选择位置，将已有表格保存为 UTF-8 的 `table.csv`。成功返回 `true`，取消返回 `false`。文本上限为 16 Mi UTF-16 字符。 |
| `image.save` | `{name, mime, base64}` | 用系统保存界面另存已加载的 PNG、JPEG、GIF 或 WebP 图片。校验文件头与 MIME 一致，解码后最多 10 MiB。保存成功返回 `true`，取消返回 `false`。 |
| `images.pick` | `{maxCount?, maxBytes?, compression?}` | `{images:[{name,mime,dataUrl}], skipped, overLimit, heifUnsupported}`。优先打开系统照片选择器，点按即可连选。Android 13 起自带，Android 11、12 需系统模块已更新，没有时改用系统文件界面，长按后多选。最多 20 张，超出 `maxCount` 的张数计入 `overLimit`。多张图片并行压缩，平分 `maxBytes`，按选择顺序返回，总字节数不超过 700 KiB。照片选择器只提供数字编号时，名称改为 `image-1.jpg` 等。`compression` 取 `high`/`medium`（默认）/`low`，对应最长边 1080/1600/2048 与递减的 JPEG 质量；`low` 在体积允许时原样保留 PNG/JPEG/WebP，GIF 始终原样保留。HEIF/HEIC 解码后转成 sRGB JPEG，需 Android 9+，更低版本计入 `heifUnsupported`。 |
| `download.start` | `{host, port?, fp, token, projectId, targetId, path, name, size}` | 原生前台服务经网关 `mobile.files.read` 逐块拉取并直接写入目标文件，应用切后台或页面销毁后继续。Android 10+ 自动保存到「下载/QingCode」，Android 8/9 打开系统保存界面（取消时返回 `null`）。MIME 按扩展名取系统映射，避免文件提供方追加 `.bin`。同一时间只允许一个下载，文件最长 512 MiB。返回状态快照。 |
| `download.status` | `{id?}` | 状态快照 `{id,name,path,size,written,state,auto,error?,savedName?}`，`state` 为 `running`/`done`/`failed`/`cancelled`，`auto` 表示自动保存到下载目录。省略 `id` 时返回最近一次下载，没有时返回 `null`。 |
| `download.cancel` | `{id}` | 取消指定下载并清理未完成文件，返回 `{ok:true}`。通知栏也可取消。 |
| `updates.status` | `{}` | `{versionName,versionCode}`。 |
| `updates.releaseMetadata` | `{url}` | 读取 GitHub 或已配置的镜像仓库的发行版及附件信息，返回 JSON 字符串。 |
| `updates.releaseDownload` | `{version,url,source?,size?,sha256?}` | 下载官方发行版 APK，核对版本、包名、签名及提供的校验数据。返回 `{available,versionName,versionCode,id?}`，存在新版本时的 `id` 有效期为 15 分钟。 |
| `updates.progress` | `{}` | 返回当前下载的 `{received,total?}`，数值单位为字节。 |
| `updates.cancel` | `{}` | 取消正在进行的 APK 下载并删除临时文件；下载线程退出后 `updates.progress` 返回 `null`，可改从其他来源重新下载。 |
| `updates.install` | `{id?}` | 使用已检查更新的 `id`，或在缺省时打开系统选择器读取本地 APK。安装前再次核对包名、签名和更高版本，通过 Android 界面确认。返回 `{started}`。 |
| `storage.get` | `{key}` | 明文字符串或 `null` |
| `storage.set` | `{key, value?}` | `{ok:true}`；省略或 `value:null` 表示删除 |

`port` 缺省为 38500；`host` 支持域名、IPv4、裸 IPv6 或 `[IPv6]`（不支持 IPv6 zone id），也可内嵌端口；同时提供 `port` 参数时以该参数为准。`fp` 接受 64 位十六进制，可带冒号、大小写；`SHA256:` base64 形式不接受。HTTPS 的 `HostnameVerifier` 一律放行，身份只由证书指纹保证，以兼容 frp / IP / 域名。连接超时 8 秒；普通 JSON 请求读超时 30 秒；events 使用同一读超时，另外由 20 秒心跳与 60 秒无数据看门狗检查。已交给 WebView 但页面未执行完的回调超过约 24M 字符时，原生层丢弃该流后续的帧并断开，页面重连后按游标补齐。开启后台连接时，界面事件流断开后前台服务可按相同的证书指纹在后台重拨。返回前台后界面重新接入并补齐事件。关闭开关后，Activity 切后台会关闭原生事件流。

`storage.*` 的值用 Android Keystore AES/GCM 密钥加密后存 SharedPreferences；`token` 不会写入日志、URL 或错误正文。

Hub 登录信息使用原生专属的加密存储，登录、状态和退出只返回管理端点。设备管理的原生请求固定为 `GET /v1/devices` 和 `POST /v1/revoke`，账号密钥只经通过指纹校验的 HTTPS 请求头发送。登录 key 不交给页面，申请加入账户时由 `hub.proof` 计算证明。登录 Hub 本身不能建立对话连接，要由电脑允许加入账户，或使用电脑生成的配对信息。

系统选择器可等待最多五分钟。图片仅访问系统选择器返回的内容 URI。更新服务器使用系统 HTTPS 证书验证，地址由用户配置，重定向会提示填写直达地址。授权安装前会打开 Android 对应设置，用户返回后可重试。

Activity 返回前台时通过 `window.__qnResume(awayMs)` 传递离开时长。丢失当前默认网络或建立新默认网络时分别调用 `window.__qnNetworkLost()` 和 `window.__qnNetworkAvailable()`。运行中收到配对深链时调用 `window.__qnPairLink(link)`，返回严格 `true` 后清除待处理链接。页面初始化时调用 `pair.pending` 读取冷启动收到的链接，配对仍由用户确认并核对证书指纹。

## 账户互联

`account.*` 的密钥与 `storage.*` 的加密密钥相互独立，私钥不离开 Android Keystore。密钥操作按调用顺序串行执行，`account.request` 与其他网络请求并行。

`account.request` 固定节点证书指纹，`token` 只放 `Authorization` 头。失败时节点返回的 `error.code`（如 `forbidden`）原样放在回调的 `code` 里，`error` 为节点给出的说明；指纹不符为 `fingerprint`，连不上或超时为 `network`。密钥库不可用、密钥不存在或失效为 `storage`，此时页面应引导用户 `account.reset` 后重新加入账户。

节点地址经 Hub 时形如 `<设备 id>.<IPv4>.qnhub.invalid`，`/account/*` 与 `/rpc` 一样拨 IP、用完整主机名做 SNI。

加入链接 `qingcode-next://account?…` 与配对链接共用 `pair.pending` 和 `window.__qnPairLink(link)`，页面按链接开头区分。

## 页面返回键

`window.__qnBack()` 返回严格 `true` 时由页面处理，其他返回值或未定义均退出 Activity；JS 无响应时 1 秒兜底退出。

## 占位页面

T11 的 Vite 产物尚未生成时，`assets/web/index.html` 是构建流程占位页。T11 的 Vite 产物同样输出到 `assets/web/`，构建脚本会递归打包整个目录。
