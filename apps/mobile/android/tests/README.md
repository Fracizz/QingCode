# Java 纯逻辑小测

`PureLogicTest.java` 只依赖 JDK，覆盖 JSON、gzip 响应与事件流解压、证书指纹、配对链接、Hub 登录码、文件名、分块限制、末块校验、丢弃残块、按原版本续传和收齐后断网、APK 响应长度与结束条件、图片签名、在线更新 URL 校验、界面语言判定、机型名称、屏幕圆角间距，以及账户接口路径、可签名内容和验签。在仓库根目录运行：

```powershell
$jdk = 'D:\code\.qn-toolchain\jdk'
New-Item -ItemType Directory -Force -Path apps/mobile/android/build/test-classes | Out-Null
& "$jdk\bin\javac.exe" --release 17 -encoding UTF-8 -d apps/mobile/android/build/test-classes `
  apps/mobile/android/src/com/qingcode/next/Json.java `
  apps/mobile/android/src/com/qingcode/next/EventLines.java `
  apps/mobile/android/src/com/qingcode/next/GzipBody.java `
  apps/mobile/android/src/com/qingcode/next/Fingerprints.java `
  apps/mobile/android/src/com/qingcode/next/HubLogin.java `
  apps/mobile/android/src/com/qingcode/next/BridgeException.java `
  apps/mobile/android/src/com/qingcode/next/NativeFileRules.java `
  apps/mobile/android/src/com/qingcode/next/ProjectFileTransfer.java `
  apps/mobile/android/src/com/qingcode/next/ApkTransfer.java `
  apps/mobile/android/src/com/qingcode/next/LanguageRules.java `
  apps/mobile/android/src/com/qingcode/next/DeviceNameRules.java `
  apps/mobile/android/src/com/qingcode/next/ScreenCorner.java `
  apps/mobile/android/src/com/qingcode/next/AccountRules.java `
  apps/mobile/android/tests/PureLogicTest.java
& "$jdk\bin\java.exe" -cp apps/mobile/android/build/test-classes com.qingcode.next.PureLogicTest
```

输出 `pure logic tests passed` 即通过。真机应覆盖首次扫码申请相机权限、允许后识别配对码、拒绝及永久拒绝后的提示、扫码时切后台和返回键关闭、冷启动深链、多图选择及取消（照片选择器中点按连选、达到上限和单张，返回顺序与选择一致，再在没有照片选择器的系统上测文件界面长按多选）、完整下载及取消（含切后台、划掉任务后继续下载，通知栏取消，常见扩展名不被追加 .bin）、中文键盘及旋转，以及 APK 签名不符和系统安装确认。语言方面覆盖系统首选语言为中文、其他语言（次选含中文）时的通知渠道名、常驻通知和安装 Toast，以及应用内切换后正在运行的通知随之更新。

分别从聊天附件和项目文件开始下载多分块文件，切到其他应用或锁屏，保持 QingCode 在后台直到收到结果通知。先用系统文件管理器打开「下载/QingCode」并核对文件大小和内容，再返回 QingCode。分别验证允许和拒绝通知权限，拒绝时直接核对文件。覆盖取消、最后一块版本冲突和写入失败，确保不会发布部分文件。用 `adb shell dumpsys power` 核对下载结束后已释放 `QingCode:Download` 唤醒锁。

Android 10 及以上从对话下载大文件，传输中确认「下载/QingCode」没有随网络进度增长的 `.pending-*` 文件。测试系统回收进程后重启服务和用户重开应用，核对续传进度、下载目录只生成一个完整文件。续传前在电脑上替换同名等长文件，确认提示版本冲突。另测最后本地复制期间中断、取消及剩余空间不足，确认未发布的条目被清理、已发布的文件保持完整。Android 8/9 验证系统选择位置仍能直接保存。

在普通和终端聊天把输入框拖到最小，打开中文键盘，插入截图并输入多行，确认末行及光标完整可见。继续输入到内部滚动，再删回短句，核对起始高度恢复。再点恢复默认高度重测，覆盖横屏和字号调大。

从更新弹层开始下载后点「后台下载」，分别测试亮屏切换应用、锁屏和划掉任务。允许通知时先在后台等到可安装提示，再打开「关于与更新」核对已校验的版本。安装仍需用户点按并通过系统确认。分别测试弱网、切换路由和 Android 13 及以上允许或拒绝通知权限。下载继续与否以应用内进度和已校验的结果为准。

账户互联要在真机上覆盖：首次加入时生成密钥、覆盖安装和重启手机后仍能登录、移除账户后重新加入得到新公钥、用系统相机扫加入链接的冷启动与运行中两种唤起，以及经局域网和 Hub 两种地址登录节点。

覆盖安装使用已发布的 Rust 0.1.23 APK 作基线。对两个 APK 执行 `aapt2 dump badging` 和 `apksigner verify --print-certs`，确认包名和证书 SHA-256 一致、新包的 `versionCode` 更大。真机先装 Rust 版，再安装新版，检查系统显示更新且桌面只有一个 QingCode 图标。再以更高版本号重复，确认新版可继续覆盖升级。

## Hub 单端口 TLS 测试

在仓库根目录用 Bash 和 JDK 17 运行回环 HTTPS 测试。测试服务器从真实握手读取 SNI，覆盖四个手机网关路径和四个账户路径、连续 RPC 的连接复用与到期更换、纯 IP 管理连接、错误设备地址和不受信任的证书。预览测试验证 TLS 升级和双向转发。真机经 Hub 打开 HTTP 开发端口，检查页面加载、热更新、关闭后重开、切换目标和撤销权限。

```bash
hub_test_dir=$(mktemp -d)
keytool -genkeypair -noprompt -alias local -keyalg EC -groupname secp256r1 \
  -dname CN=localhost -validity 1 -keystore "$hub_test_dir/server.p12" \
  -storetype PKCS12 -storepass test-only
javac --release 17 -encoding UTF-8 -d "$hub_test_dir" \
  apps/mobile/android/src/com/qingcode/next/{AccountRules,BridgeException,HubIpRoute,PinnedFactories,PreviewTunnel}.java \
  apps/mobile/android/tests/{HubIpRouteTest,PreviewTunnelTest}.java
java -cp "$hub_test_dir" com.qingcode.next.PreviewTunnelTest "$hub_test_dir/server.p12"
java -cp "$hub_test_dir" com.qingcode.next.HubIpRouteTest "$hub_test_dir/server.p12"
```
