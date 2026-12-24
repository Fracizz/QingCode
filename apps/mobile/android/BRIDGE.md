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
{"stream":"s1","closed":true,"error":null}
{"stream":"s1","closed":true,"error":"事件流 60 秒无数据，已断开"}
```

## 界面语言

`window.QnNative.setLocale(preference: string): void`

直接同步调用，不经 `request`，没有异步回调。`preference` 取 `'system'`、`'zh'`、`'en'`，其他值忽略。原生层将偏好保存到 SharedPreferences，未设置时按 `system`；`system` 只看系统首选语言，中文（含繁体地区）开头显示中文，否则英文。页面在启动时和用户切换语言后调用。

偏好决定原生层直接显示的文字：通知渠道名、常驻通知和安装结果 Toast，资源位于 `res/values`（英文，默认）与 `res/values-zh`。调用后立即更新已创建的渠道名和运行中的通知。系统选择器与安装确认界面由 Android 按系统语言显示。

回传给页面的 `error` 与事件流提示始终为中文，由页面用 `translateMessage` 翻译。新增或修改提示时同步 `packages/codex-client/src/i18n/android.en.ts`，带变量的提示登记 `{name}` 模板键。电脑网关返回的错误正文原样透传。

## 方法

| method | params | result |
| --- | --- | --- |
| `probe` | `{host, port?}` | `{fingerprint, name, version, desktopName?, protocol?}`，不校验证书，只返回叶子证书 DER 的 SHA-256（64 位小写 hex） |
| `pair` | `{host, port?, fp, code, deviceName?}` | `{token, desktopName}`；按 `fp` 固定证书。`deviceName` 留空时填写本机机型 |
| `camera.request` | `{}` | `{granted:true}`；扫配对码前申请系统相机权限，已授权时直接返回。拒绝授权返回 `camera_denied`，设备没有相机返回 `camera_unavailable`。页面随后用 `getUserMedia` 打开相机并在本机识别，WebView 只放行本应用页面的视频采集。 |
| `pair.pending` | `{}` | 读取并消费冷启动接到的配对链接。没有链接时返回 `null`。 |
| `rpc` | `{host, port?, fp, token, method, params?, agent?}` | 透传电脑网关 `/rpc` 的 `result`；`token` 只放 `Authorization` 头。同时带本 WebView 的 `X-QingCode-Event-Client` 编号。`/rpc` 和 `/events` 请求都带 `X-QingCode-Device-Name`（百分号编码的机型），电脑据此更新已配对设备的名称 |
| `events.open` | `{host, port?, fp, token}` | 字符串 stream id，例如 `"s1"`。成功回包先于该流的事件或断开回调。请求带与 `rpc` 相同的 `X-QingCode-Event-Client` 编号，网关只向这条流补发 `codex.attach` 回放；后台连接服务的流使用固定编号 `keepalive`，网关只向它发心跳。`rpc` 和事件流都接受 gzip 响应，由原生层解压 |
| `events.close` | `{stream}` | `{closed:true}`；`stream` 也接受 `{stream:"s1"}` |
| `hub.login` | `{code}` | `{endpoint}`；先通过证书指纹和设备列表检查登录码，再保存到本机 |
| `hub.status` | `{}` | `{endpoint?}`；读取本机保存的登录状态 |
| `hub.logout` | `{}` | `{}`；清除本机保存的登录信息 |
| `hub.devices` | `{}` | `{devices:[{id,name,host,port,fingerprint,online,lastSeenAt,bytes,user?}]}`；列出当前 Hub 账号可管理的电脑 |
| `hub.revoke` | `{id}` | `{ok:true}`；撤销 Hub 中的设备注册 |
| `account.identity` | `{}` | `{publicKey, deviceName}`，公钥为 SPKI DER 的 base64url（无填充），`deviceName` 为本机机型。首次调用时在 Android Keystore 生成不可导出的 P-256 密钥 |
| `account.sign` | `{data}` | `{signature}`，SHA256withECDSA 的 DER 签名（base64url）。只接受以 `qn-account-login-v1\n` 开头、UTF-8 1 KiB 以内的内容；不会生成密钥 |
| `account.verify` | `{publicKey, data, signature}` | `{ok}`。公钥或签名格式不对也返回 `ok:false`；`data` 上限 16 Ki UTF-16 字符 |
| `account.request` | `{host, port, fp, path, token?, body}` | 节点网关的响应对象。`path` 只允许 `/account/enroll`、`/account/challenge`、`/account/login`、`/account/roster`；`body` 为对象，解压后的响应上限 4 MiB |
| `account.reset` | `{}` | `{ok:true}`；删除本机账户密钥 |
| `background.get` | `{}` | 本机后台保持连接开关，默认 `true` |
| `background.set` | `{enabled}` | 保存并返回开关值 |
| `background.connection` | `{active}` | 同步当前是否有选中的电脑，返回 `active`。开关开启且有电脑时，由前台 Activity 启动连接服务。 |
| `battery.status` | `{}` | `{ignoring}`：本应用是否已在系统电池优化白名单中 |
| `battery.request` | `{}` | 在前台依次尝试打开电池优化豁免页、电池优化列表页、应用详情页，返回 `{opened:true}`；都不可用时报 `unsupported` |
| `notifications.request` | `{}` | 主动启用对话通知时请求 Android 13 及以上的通知权限，返回 `true` 表示已处理请求。 |
| `notifications.allowed` | `{}` | 返回系统和对话通知渠道是否允许通知，授权弹窗或系统设置返回后重新读取。 |
| `notifications.show` | `{body}` | 发送本机对话状态通知，正文限 160 字符。返回是否已提交通知。 |
| `screen.get` | `{}` | 本机屏幕常亮开关，默认 `false` |
| `screen.set` | `{enabled}` | 保存并返回屏幕常亮开关。应用窗口可见时生效。 |
| `appearance.systemTheme` | `{}` | 返回 Android 当前是否使用浅色主题。系统主题变化或应用回到前台时调用 `window.__qnSystemTheme(light)`。 |
| `appearance.systemBars` | `{light}` | 根据 WebView 当前配色设置系统栏，返回 `light`。浅色配色使用深色系统图标。 |
| `clipboard.read` | `{}` | 剪贴板文本字符串（无内容时 `""`） |
| `clipboard.write` | `{text}` | `{ok:true}`。文本上限 256 Ki UTF-16 字符。 |
| `table.saveCsv` | `{csv}` | 在本机系统保存界面选择位置，将已有表格保存为 UTF-8 的 `table.csv`。成功返回 `true`，取消返回 `false`。文本上限为 16 Mi UTF-16 字符。 |
| `images.pick` | `{maxCount?, maxBytes?, compression?}` | `{images:[{name,mime,dataUrl}], skipped, overLimit, heifUnsupported}`。系统选择器支持选取最多 20 张图，超出 `maxCount` 的张数计入 `overLimit`；返回的压缩后总字节数不超过 700 KiB。`compression` 取 `high`/`medium`（默认）/`low`，对应最长边 1080/1600/2048 与递减的 JPEG 质量；`low` 在体积允许时原样保留 PNG/JPEG/WebP，GIF 始终原样保留。HEIF/HEIC 解码后转成 sRGB JPEG，需 Android 9+，更低版本计入 `heifUnsupported`。 |
| `download.start` | `{host, port?, fp, token, projectId, targetId, path, name, size}` | 原生前台服务经网关 `mobile.files.read` 逐块拉取并直接写入目标文件，应用切后台或页面销毁后继续。Android 10+ 自动保存到「下载/QingCode」，Android 8/9 打开系统保存界面（取消时返回 `null`）。MIME 按扩展名取系统映射，避免文件提供方追加 `.bin`。同一时间只允许一个下载，文件最长 512 MiB。返回状态快照。 |
| `download.status` | `{id?}` | 状态快照 `{id,name,path,size,written,state,auto,error?,savedName?}`，`state` 为 `running`/`done`/`failed`/`cancelled`，`auto` 表示自动保存到下载目录。省略 `id` 时返回最近一次下载，没有时返回 `null`。 |
| `download.cancel` | `{id}` | 取消指定下载并清理未完成文件，返回 `{ok:true}`。通知栏也可取消。 |
| `updates.status` | `{}` | `{versionName,versionCode}`。 |
| `updates.releaseMetadata` | `{url}` | 读取 GitHub 或已配置 Gitee 发布仓库的发行版及附件信息，返回 JSON 字符串。 |
| `updates.releaseDownload` | `{version,url,source?,size?,sha256?}` | 下载官方发行版 APK，核对版本、包名、签名及提供的校验数据。返回 `{available,versionName,versionCode,id?}`，存在新版本时的 `id` 有效期为 15 分钟。 |
| `updates.progress` | `{}` | 返回当前下载的 `{received,total?}`，数值单位为字节。 |
| `updates.cancel` | `{}` | 取消正在进行的 APK 下载并删除临时文件；下载线程退出后 `updates.progress` 返回 `null`，可改从其他来源重新下载。 |
| `updates.install` | `{id?}` | 使用已检查更新的 `id`，或在缺省时打开系统选择器读取本地 APK。安装前再次核对包名、签名和更高版本，通过 Android 界面确认。返回 `{started}`。 |
| `storage.get` | `{key}` | 明文字符串或 `null` |
| `storage.set` | `{key, value?}` | `{ok:true}`；省略或 `value:null` 表示删除 |

`port` 缺省为 38500；`host` 支持域名、IPv4、裸 IPv6 或 `[IPv6]`（不支持 IPv6 zone id），也可内嵌端口；同时提供 `port` 参数时以该参数为准。`fp` 接受 64 位十六进制，可带冒号、大小写；`SHA256:` base64 形式不接受。HTTPS 的 `HostnameVerifier` 一律放行，身份只由证书指纹保证，以兼容 frp / IP / 域名。连接超时 8 秒；普通 JSON 请求读超时 30 秒；events 使用同一读超时，另外由 20 秒心跳与 60 秒无数据看门狗检查。已交给 WebView 但页面未执行完的回调超过约 24M 字符时，原生层丢弃该流后续的帧并断开，页面重连后按游标补齐。开启后台连接时，界面事件流断开后前台服务可按相同的证书指纹在后台重拨。返回前台后界面重新接入并补齐事件。关闭开关后，Activity 切后台会关闭原生事件流。

`storage.*` 的值用 Android Keystore AES/GCM 密钥加密后存 SharedPreferences；`token` 不会写入日志、URL 或错误正文。

Hub 登录信息使用原生专属的加密存储，登录、状态和退出只返回管理端点。设备管理的原生请求固定为 `GET /v1/devices` 和 `POST /v1/revoke`，账号密钥只经通过指纹校验的 HTTPS 请求头发送。要建立手机对话连接，仍需使用电脑生成的配对信息。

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
