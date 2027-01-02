# 对比度、选择控件与文案规范（电脑版 + 手机版）

> 状态：v1（2026-11-26）。适用于 `apps/desktop/src/renderer/src/styles.css` 与 `apps/mobile/web/src/styles.css` 的 `@theme` token，以及所有组件里的颜色写法。
> 起因：手机强光下看不清对话输入框边界——输入框底 `#242424`、底栏 `#1f1f1f`、边框 `#2e2e2e`，三者两两对比度都只有 1.06–1.3:1；电脑版输入框（`#1f1f1f` 底 + `#3a3a3a` 边）同样偏弱，次要文字 `#6b6b6b` 在卡片上不到 3:1。

## 1. 硬性指标

对比度按 WCAG 2.x 相对亮度公式计算（见 §4 脚本）。“所在表面”指元素实际压在上面的那一层颜色，不是页面底色。

| 元素 | 最低对比度 | 依据 |
|---|---|---|
| 正文、标题、按钮文字（`qn-text` / `qn-prose`） | **7:1** | WCAG AAA 正文 |
| 次要文字（`qn-muted`）：副标题、时间、说明、图标按钮 | **4.5:1**，在它出现的**所有**表面上（含输入框、卡片、浮层） | WCAG AA 正文 |
| 辅助文字（`qn-dim`）：占位符、禁用、计数、kbd | **4:1**（在输入框底上）；不得承载必须读懂的信息 | 占位符要能在强光下读出 |
| **表单类输入控件边界**（文本字段、复选框、电脑版搜索框） | **3:1**，与控件外侧表面相比 | WCAG 1.4.11 非文本对比 |
| 电脑版下拉选择 | 默认无外框，箭头与触发器填充、焦点环与相邻表面对比至少 **3:1** | 用填充和箭头识别入口 |
| 电脑版设置开关 | 默认无外框，滑块与轨道、焦点环与相邻表面对比至少 **3:1** | 用轨道填充和滑块位置识别状态 |
| 手机版搜索框 | 默认无外框，使用圆角填充、搜索图标和占位符。聚焦环与相邻表面对比至少 **3:1** | 参见 §2.2 |
| 对话输入框、划词批注卡片 | 边界靠底色与投影区分，桌面聚焦轮廓与页面底至少 **3:1** | 它是页面上最大、位置固定的控件 |
| 分隔线、卡片/芯片边框（`qn-border`） | **1.4:1** | 只做分组，不承担“这里能输入”的提示 |
| 控件次级边框（`qn-border-strong`）：描边按钮 | **1.8:1** | — |
| 分段控件选中底与轨道 | **1.3:1** | 用底色和加粗文字标出当前项 |
| 手机版卡片、列表组、弹层、按钮、标签 | 默认无外框，用底色和间距分层，卡片与浮层可用短投影。普通按钮用 `qn-control`，标签用同色 13% 浅填充 | 通过填充、文字和图标识别 |
| 键盘焦点态 | 外框或焦点环用 `qn-outline-hover`，对话输入框按各端约定 | 用 Tab 导航时应能辨认焦点。点按文本输入框时用光标指示编辑位置。点按聊天记录、文件预览等滚动区域（`role="region"`）后用方向键或翻页键滚动，不显示整块区域的焦点环 |

表单字段用 3:1 的外框标出输入区域。两端提问卡的自由回答用与选项不同的底色和间距标出输入区域，聚焦时改变填充，键盘导航时显示聚焦环。手机版「对话用量」的保留重点输入框不画外框，用 `qn-choice` 填充和 `qn-muted` 占位符识别，聚焦时底色变青。手机版搜索框靠填充、图标和占位符识别，使用 Tab 导航到搜索框时显示聚焦环。对话输入框按表中规定使用底色和投影。

## 2. 主题与对比度

### 2.1 电脑版主题（`html[data-theme]`）

在「设置 → 外观 → 主题」可选深色（默认）、灰色或浅色。设置和定时任务分组使用 `qn-card`，压在 `qn-grouped` 页面底上。浅色的设置内容区和定时任务管理页（`.qn-grouped-page`）把卡片改为白色、页面底用浅灰，深色和石墨灰的页面底与主区相同。菜单使用 `qn-float`，两者用间距和投影分层。当前会话和设置分类用 `qn-nav-selected` 标出，分段控件用 `qn-segment-track` 和 `qn-segment-thumb` 区分轨道与当前项。

| Token | 深色 | 石墨灰 | 浅色 |
|---|---|---|---|
| `qn-bg` / `qn-panel` | `#181818` / `#222222` | `#262626` / `#2d2d2d` | `#ffffff` / `#fafafa` |
| `qn-chrome` / `qn-sidebar`（标题栏与侧栏） | `#101010` | `#222222` | `#f5f5f7` |
| `qn-card` / `qn-composer` | `#232323` / `#222222` | `#2f2f2f` / `#323232` | `#eeeef1` / `#ffffff` |
| `qn-grouped`（设置页面底） | 同 `qn-bg` | 同 `qn-bg` | `#ededf0` |
| `qn-text` / `qn-muted` / `qn-dim` | `#f3f3f5` / `#a1a1aa` / `#8a8a8a` | `#d7d7d7` / `#a6a6a6` / `#949494` | `#1a1a1a` / `#555555` / `#666666` |
| `qn-outline` / `qn-outline-hover` | `#7a7a7a` / `#929292` | `#808080` / `#a4a4a4` | `#777777` / `#555555` |
| `qn-brand` / `qn-accent` | `#68dfc6` / `#4f8cff` | `#5fd0b8` / `#539bf5` | `#00584b` / `#2563eb` |

主题相关的非 Tailwind 颜色（语法色 `--qn-syn-*`、终端 16 色 `--qn-ansi-*`、浮层、滚动条、Codex 标识）同样在 `styles.css` 按主题定义；半透明叠加用 `qn-fg`（深色叠白、浅色叠黑），内嵌凹槽用 `qn-inset`，代码面用 `qn-code`，输入底用 `qn-field`。**不要再写 `bg-white/[..]`、`bg-black/20`、`bg-[#141414]` 这类只适合深色的写法。**

| 桌面对话输入框 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 聚焦轮廓 / 页面底 | 5.71 | 6.07 | 7.46 |
| 占位符 / 输入框底 | 4.61 | 4.23 | 5.74 |
| 次要文字 / 输入框底 | 6.21 | 5.27 | 7.46 |
| 图片引用 / 输入框底 | 9.81 | 6.84 | 8.41 |
| 工具按钮底 / 输入框底 | 1.51 | 1.42 | 1.22 |
| 工具按钮文字 / 展开填充 | 7.87 | 5.27 | 12.49 |
| 快捷标签底 / 页面底 | 1.69 | 1.68 | 1.22 |
| 快捷标签文字 / 标签底 | 9.50 | 6.26 | 14.24 |

| 桌面发送队列 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 正文 / 卡片底 | 14.18 | 9.30 | 15.03 |
| 次要文字 / 卡片底 | 6.13 | 5.50 | 6.44 |
| 编辑中标签文字 / 标签底 | 5.13 | 4.57 | 5.63 |
| 错误提示 / 卡片底 | 8.23 | 7.01 | 4.53 |
| 分隔线 / 卡片底 | 1.42 | 1.44 | 1.50 |

桌面对话图片预览用磨砂遮罩压低后方界面，标题栏和底部工具栏使用实色 `qn-panel`。图片在 `qn-code` 画布上用 `qn-border-strong` 描边，放大时只滚动图片区域。

| 桌面图片预览 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 图片描边 / 画布 | 2.25 | 2.13 | 1.78 |
| 页码和原始尺寸 / 面板 | 6.21 | 5.66 | 7.14 |
| 缩放比例 / 控件组填充 | 5.45 | 4.67 | 5.33 |
| 缩放模式文字 / 选中填充 | 9.07 | 6.61 | 17.40 |

| 桌面卡片、导航和分段控件 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 卡片底 / 页面底 | 1.13 | 1.13 | 1.16 |
| 行间分隔线 / 卡片底 | 1.42 | 1.44 | 1.50 |
| 次要文字 / 卡片底 | 6.13 | 5.50 | 6.44 |
| 设置卡片底 / 设置页面底 | 1.13 | 1.13 | 1.17 |
| 设置行间分隔线 / 设置卡片底 | 1.42 | 1.44 | 1.43 |
| 次要文字 / 设置页面底与设置卡片底（最小值） | 6.13 | 5.50 | 6.38 |
| 次要文字（浮层内用 `--qn-float-muted`）/ 浮层最深按压填充 | 4.58 | 4.63 | 5.97 |
| 主区底 / 侧栏与标题栏底 | 1.07 | 1.05 | 1.09 |
| 主区底 / 代码面 | 1.07 | 1.10 | 1.12 |
| 项目行主机标签与会话时间（`qn-dim`）/ 侧栏底 | 5.51 | 5.24 | 5.27 |
| 输入外框 / 卡片与浮层底（最小值） | 3.38 | 3.25 | 3.86 |
| 选中填充 / 侧栏底 | 1.55 | 1.58 | 1.28 |
| 选中导航图标 / 选中填充 | 7.57 | 5.36 | 6.04 |
| 分隔线 / 侧栏底 | 1.70 | 1.61 | 1.40 |
| 分段选中填充 / 轨道 | 1.39 | 1.46 | 1.34 |
| 分段选中文字 / 选中填充 | 9.07 | 6.61 | 17.40 |
| 分段未选中文字 / 轨道 | 5.45 | 4.67 | 5.56 |
| 分段焦点轮廓 / 轨道与选中填充（最小值） | 3.23 | 3.13 | 5.56 |

| 电脑版设置开关 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 滑块 / 默认轨道（两种状态的最小值） | 3.68 | 3.60 | 3.44 |
| 滑块 / 悬停轨道（两种状态的最小值） | 3.08 | 3.14 | 3.83 |

每日分类用量的分类色在 `packages/codex-client/src/usageCharts.css` 按主题定义。手机版不用蓝和紫，在 `theme.css` 和 `shell.css` 里用 `qn-usage-*` 另定一组。分类色只标识类别，不用 `qn-warn` 和 `qn-danger`。浅色的缓存读取与图表底对比度为桌面 2.65、手机 2.75，低于 3:1，图例和日期说明同时给出数值。

| 分类色 | 桌面深色、石墨灰 | 桌面浅色 | 手机深色、石墨灰 | 手机浅色 |
|---|---|---|---|---|
| 未缓存输入 | `#3b74ee` | `#2563eb` | `#2aa58f` | `#0c7f6d` |
| 输出 | `#14a394` | `#0c9b8a` | `#e58a45` | `#cf6c20` |
| 缓存读取 | `#6f9fe8` | `#5b9bea` | `#8fdccb` | `#45a48f` |
| 缓存写入 | `#8b63f0` | `#7a5af8` | `#d66a8d` | `#c2557a` |

表格转图的数值列依次用 `qn-accent`、`qn-avatar-3`、85% `qn-avatar-11` 与 `qn-text` 的混合色、`qn-avatar-2`，并用形状作第二标识。已完成一轮的时间条用其中前三种表示命令、其他工具和子代理，思考用 `qn-outline`，展开后图例给出各项用时，步骤时间线的横条沿用同一组颜色并直接画在页面底上（灰色主题的面板底上不足 3:1）。这些颜色与桌面三套主题页面底的对比度均 ≥ 3:1。手机版表格转图的第三、第四列改用 85% `qn-avatar-5`、75% `qn-avatar-12` 与 `qn-text` 的混合色，与三套主题页面底的最低对比度为 3.08:1。

| 桌面 Agent 设置 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 次要文字 / 卡片、状态标签及悬停底（最小值） | 4.69 | 5.50 | 4.59 |
| 路径输入框边界 / 输入底及内嵌卡片（最小值） | 3.97 | 3.76 | 3.58 |

### 2.2 手机版主题

「应用设置 → 外观」可选深色、石墨灰或浅色，并可单独开启「跟随系统深色模式」。系统开启深色模式时应用使用深色，退出后恢复已选主题。主题对比度以手机版页面、面板、卡片、抬高表面、输入框和对话输入框的纯色 token 为取样范围。

| 主题 | 正文最小值 | 次要文字最小值 | 输入外框最小值 | 对话占位符 | 主按钮文字 |
|---|---:|---:|---:|---:|---:|
| 深色 | 13.11 | 6.55 | 3.20 | 5.29 | 6.98 |
| 石墨灰 | 9.19 | 5.25 | 3.64 | 4.50 | 6.98 |
| 浅色 | 15.04 | 6.20 | 3.80 | 5.51 | 6.98 |

Both clients use neutral greys for surfaces. The optional glass material adds a mint glow behind them, and mint actions on desktop (§2.3). Otherwise the desktop uses blue for actions and links and keeps teal for the brand. Mobile uses mint, in the hue of the logo, and has no blue or violet interface colours. The mobile dark theme keeps its near-black page `#0e1110`.

Mobile primary buttons use a borderless `qn-primary` fill with dark `qn-primary-text` labels and icons. The send button keeps a 36px circle inside a 44px touch target. The selected search scope uses semibold `qn-accent` text on a borderless pill that blends 16% `qn-primary` with `qn-search`. The light theme uses `qn-primary-edge` only for the active switch track. The standalone Hub pages (`apps/hub/portal.html`, `apps/hub/admin/admin.css`) keep the blue pair.

| Mobile mint | Dark | Graphite | Light |
|---|---:|---:|---:|
| `qn-primary` / `qn-accent` | `#4fd1b5` / `#6fd9c2` | `#4fd1b5` / `#84e0cb` | `#4fd1b5` / `#096b5c` |
| `qn-brand` | `#68dfc6` | `#5fd0b8` | `#00584b` |
| `qn-primary-text` / `qn-primary` | 6.98 | 6.98 | 6.98 |
| `qn-primary-edge` (`#2a9d87`) / white and grouped page (minimum) | — | — | 3.01 |
| `qn-accent` text / page background of grouped pages | 11.19 | 9.35 | 5.77 |
| `qn-accent` text / plain button fill | 6.81 | 5.60 | 4.92 |
| `qn-status-dock-accent` / status dock | 7.01 | 5.54 | 5.30 |
| `qn-accent` text / user bubble | 7.21 | 5.92 | 5.68 |

常规页面和全屏弹窗使用 `qn-bg`。除对话页外的页面以及从这些页面打开的全屏弹窗加 `.qn-grouped`，浅色主题改用带一点青的浅底 `qn-grouped`（`#eef4f2`）和白卡片，弱文字 `qn-dim` 加深为 `#656567`，直接放在浅底上的筛选、收件箱和次要操作也用白底，深色与石墨灰不变。底部弹层使用 `qn-panel`，用遮罩和投影区分前后景。工作台列表、连接卡片和设置分组使用 `qn-card`，通过间距和短投影与页面底分层。

| 手机设置卡片 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 卡片底色 | `#1b1b1b` | `#313235` | `#ffffff` |
| 卡片底 / 页面底 | 1.10 | 1.13 | 1.11 |
| 正文 / 卡片底 | 15.85 | 10.85 | 17.59 |
| 次要文字 / 卡片底 | 7.92 | 6.20 | 7.25 |
| 次要文字 / 页面底 | 8.74 | 7.04 | 6.47 |
| 弱文字 / 页面底 | 6.16 | 5.59 | 5.22 |
| 关闭态开关滑块 / 轨道 | 4.81 | 3.73 | 3.57 |
| 开启态开关滑块 / 轨道 | 6.98 | 6.98 | 3.35 |

连接页右上角是缓慢流动的青色墨晕，依次换成四种相近的青绿，向卡片区域淡出。会话、项目和用量页顶部铺一层淡青 `--qn-mist`，约 300px 内淡出到主题底色：深色和石墨灰是左上角的径向渐变，浅色从上到下渐变。顶部对比度取四种色调在 390px 视口和带 30px 顶部安全区的 320px 视口的最低值。每台电脑用独立的无描边卡片，底色和短投影与会话分组相同，卡片底 / 页面底按下方「卡片层级统一标准」取值。当前电脑的卡片左上角加一处淡青，图标底取卡片底混入 16% 的 `qn-accent`，图标用 `qn-accent`，不加描边。连接状态直接用彩色文字显示。

| 手机连接页 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 顶部说明 / 光效背景 | 8.15 | 6.61 | 6.26 |
| 设备在线数 / 光效背景 | 4.78 | 4.71 | 5.62 |
| 页面标题 / 光效背景 | 10.92 | 8.97 | 14.12 |
| 顶部按钮图标 / 光效背景 | 9.48 | 8.22 | 13.73 |
| 卡片标题 / 卡片底 | 15.85 | 10.85 | 17.59 |
| 卡片次要文字 / 卡片底 | 7.92 | 6.20 | 7.25 |
| 当前电脑图标 / 图标底 | 7.12 | 5.63 | 5.05 |
| 当前电脑图标底 / 卡片底 | 1.43 | 1.46 | 1.27 |
| 当前电脑次要文字 / 淡青最深处 | 5.98 | 5.02 | 6.59 |
| 状态文字 / 卡片底（最小值） | 7.92 | 6.20 | 7.10 |

工作台顶部的淡青和待处理卡片按颜色最深处取值，实际文字都在更淡的位置：

| 工作台顶部与待处理卡片 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 次要文字 / 顶部淡青 | 5.82 | 5.31 | 5.95 |
| 强调色文字 / 顶部淡青 | 7.44 | 7.06 | 5.30 |
| 待审批、待回答 / 卡片左上角 | 7.18 | 6.51 | 5.40 |
| 次要文字 / 卡片左上角 | 5.13 | 4.89 | 5.51 |
| 对话行时间 / 卡片底 | 5.58 | 4.92 | 5.85 |

浅色主题分组页的卡片和列表组为白色，对话页内的卡片为 `#f3f3f6`。用量卡片内的额度窗口、统计块和图表用 `--qn-usage-surface`（浅色 `#f4f4f7`）。

卡片层级统一标准：卡片与所在底面的对比度在页面和底部弹层里保持接近，浅色分组页的白卡片靠带青的页面底和短投影分层。底部弹层内的卡片三套主题统一取「`qn-panel` + 5% `qn-text`」（浅色为 `#eeeef1`），不直接沿用页面卡片色。

| 卡片 / 所在底面 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 分组页卡片 / 页面底 | 1.10 | 1.13 | 1.11 |
| 对话页卡片 / 页面底 | 1.10 | 1.13 | 1.11 |
| 弹层内卡片 / 弹层底 | 1.14 | 1.15 | 1.10 |

会话分组使用无描边的圆角卡片，通过底色和短投影区分层级。后一组的顶部间距为 12px（深色和石墨灰 8px），组标题与列表间隔 2px。手机工作台和对话左栏的对话行靠行距区分，不画分隔线；额度弹层的重置卡条目用 1px 分隔线，颜色由 `qn-card` 混合 `qn-text` 得到。

| 列表分隔线 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 重置卡列表的正文色混合比例 | 13% | 13% | 20% |
| 重置卡分隔线 / 弹层内卡片底 | 1.48 | 1.44 | 1.51 |

底部导航的当前页用 `qn-text` 显示图标和加粗文字，文字下方加一条 14×4px 的 `qn-accent` 短横。其他页用 `qn-muted`。导航与页面同底，不画分隔线和投影，列表滚到导航上方 16px 内渐隐。

| 底部导航 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 当前页短横 / 导航底 | 11.19 | 9.35 | 5.77 |
| 默认文字 | 8.74 | 7.04 | 6.47 |
| 高亮文字 | 17.49 | 12.31 | 15.79 |

| 手机分段控件 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 页面选中文字 / 选中底 | 10.29 | 8.58 | 17.59 |
| 页面未选中文字 / 轨道（最小值） | 7.69 | 5.76 | 4.97 |
| 页面选中底 / 轨道 | 1.49 | 1.39 | 1.19 |
| 轨道 / 页面底 | 1.14 | 1.22 | 1.32 |
| 底部弹层选中文字 / 选中底 | 8.98 | 7.56 | 17.59 |
| 底部弹层未选中文字 / 轨道 | 7.00 | 5.17 | 5.85 |
| 底部弹层选中底 / 轨道 | 1.56 | 1.41 | 1.24 |
| 轨道 / 底部弹层底 | 1.13 | 1.23 | 1.18 |
| 焦点环 / 按钮底（页面、弹层最小值） | 3.15 | 3.38 | 4.97 |

页面和底部弹层分别用 `qn-segment-track` / `qn-segment-thumb` 和 `qn-segment-sheet-track` / `qn-segment-sheet-thumb`。手机版搜索框独立使用 `qn-search` 填充，图标和占位符用 `qn-muted`，聚焦环用 `qn-outline-hover`。

| 手机搜索框 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 图标和占位符 / 搜索框底（最小值） | 6.55 | 4.79 | 5.08 |
| 聚焦环 / 搜索框底（最小值） | 4.60 | 4.42 | 5.08 |
| 聚焦环 / 弹层底 | 5.57 | 5.90 | 6.92 |

Project icons use `qn-project-1` to `qn-project-9` as solid fills with white letters. The colours are medium-saturation red, orange, amber, grass, green, teal, sky, blue and pink, with the same values on desktop and mobile and in every theme. White on each fill is at least 4.5:1 (lowest 4.70:1).

两端子代理头像共用 `qn-avatar-1` 至 `qn-avatar-8` 配色。4、8、11 号在电脑版是紫色，手机版换成棕 `#7d6152`、橄榄 `#6b7326` 和砖红 `#b6433b`，其余与电脑版同值。头像底为 18% 色调，前景使用 52% 色调与 `qn-text` 混合。在列表和弹层的纯色表面上，图标与头像底的最低对比度为电脑版深色 4.53:1、手机版深色 4.88:1、石墨灰 3.30:1、浅色 5.97:1。

| 斜杠菜单（桌面与手机取较低值） | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 技能说明 / 行底 | 4.93 | 4.57 | 6.48 |
| 类型文字 / 胶囊底 | 6.26 | 4.51 | 8.02 |

| 行内标签文字 / 圆角底 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 两端输入框的文件引用 | 11.43 | 7.29 | 14.82 |
| 两端输入框和用户消息气泡的技能 | 5.56 | 4.54 | 5.47 |
| 手机版输入框的图片引用 | 7.82 | 5.30 | 7.16 |
| 电脑版输入框适配后的图片引用 | 8.04 | 5.13 | 7.26 |

手机版用户消息气泡使用青色调的 `qn-user-bubble`，与 Agent 回复区分。

| 手机用户消息气泡 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 气泡底色 | `#203a35` | `#364c47` | `#dff6ef` |
| 正文 / 气泡底 | 11.31 | 7.79 | 15.54 |
| 气泡底 / 对话底色 | 1.55 | 1.58 | 1.13 |

| 已发送消息的引用块（桌面与手机取较低值） | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 引用文字 / 引用块底色 | 5.97 | 4.88 | 6.86 |
| 引用内的行内代码 / 代码底色 | 7.04 | 5.49 | 10.15 |

手机版深色的对话输入框比页面底亮一档：底 `#202020`，占位符 `qn-dim` 5.29、`qn-muted` 7.51。靠底色与柔和投影（`--qn-composer-shadow`）从对话上浮起，用 Tab 导航到编辑区时投影略加深。

配对、登录和首次连接页的主按钮另加 `.qn-button-cta` 淡青投影，每页一个，对话里的发送等常用按钮不加。手机版的普通按钮使用 `qn-control` 填充，输入框工具和字号步进使用 `qn-control-soft`（浅色再浅一档），按下和展开时使用 `qn-control-active`。设置、项目列表、用量及额度弹层内卡片用底色、间距和短投影分层。待回答的选项使用独立的 `qn-choice` 填充，配合选择指示表达状态，键盘焦点使用独立的焦点环。

电脑版次要按钮以 `qn-active` 混合 4% 的 `qn-fg` 作为底色，悬停和按下分别提高至 8% 和 12%。键盘焦点使用独立轮廓，强制颜色模式使用系统边界色。

| 电脑次要按钮 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 默认填充 / `qn-panel` | 1.33 | 1.37 | 1.36 |
| 默认文字 / 按下填充 | 7.64 | 5.46 | 10.22 |

| 手机无边框控件 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 普通按钮填充 / 弹层内卡片底 | 1.32 | 1.32 | 1.12 |
| 普通按钮文字 / 按钮填充 | 10.57 | 7.37 | 13.53 |
| 对话搜索范围选中文字 / 分组页选中胶囊底色 | 5.94 | 4.74 | 5.81 |
| 对话搜索范围未选文字 / 搜索框底色 | 6.55 | 4.79 | 7.25 |
| 选中的状态筛选图标 / 高亮填充 | 7.12 | 5.78 | 4.58 |
| 代码块语言名和复制图标 / 代码块底色 | 7.67 | 5.96 | 6.43 |
| 用户气泡下的「继续」文字 / 对话底色 | 8.74 | 7.04 | 7.25 |
| 弹层菜单项文字 / 按下行底 | 13.85 | 9.58 | 15.20 |
| 弹层菜单项图标 / 图标底座 | 6.55 | 5.25 | 6.20 |
| 会话菜单归档文字 / 默认和按下填充（最小值） | 10.57 | 7.37 | 11.77 |
| 会话菜单归档图标 / 图标底座 | 13.11 | 9.19 | 15.04 |
| 权限、模型按钮填充 / 对话输入框底 | 1.42 | 1.35 | 1.22 |
| 红色权限图标 / 按钮填充 | 6.36 | 4.83 | 6.14 |
| 未选标记外框 / 选项填充 | 4.60 | 4.42 | 5.75 |

提问卡的选中标记用 `qn-accent` 实心填充，勾用 `qn-bg`。桌面选项底为 6% 的 `qn-fg`，选中为 16% 的 `qn-accent`，选项说明用 80% 的 `qn-text`。下表按固定问答面板上的默认状态实测，已填写题签的绿色勾选仍用 `qn-ok`。

| 提问卡 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 桌面未选标记 / 选项底 | 4.30 | 4.29 | 6.54 |
| 桌面选中标记 / 选中底 | 3.93 | 3.59 | 4.13 |
| 桌面已填写标记 / 自由回答底 | 5.52 | 5.59 | 5.17 |
| 桌面选项说明 / 选中底 | 7.88 | 5.19 | 7.90 |
| 桌面自由回答外框 / 面板底 | 3.70 | 3.25 | 4.48 |
| 桌面状态文字 / 面板底 | 8.33 | 6.72 | 5.43 |
| 手机选中标记 / 选中底 | 7.24 | 7.90 | 5.36 |
| 手机状态文字 / 面板底 | 10.24 | 7.55 | 7.10 |
| 手机已填写题签勾选 | 5.86 | 4.81 | 5.24 |

电脑版和手机版均用整行底色标出当前会话。深色和石墨灰主题下，手机版会话选中底使用实色填充。

手机版项目的运行状态点放在对话数胶囊左侧。`qn-status-dot-running` 与页面、侧栏及项目按压和拖动底色的最低对比度分别为深色 7.19:1、石墨灰 5.75:1、浅色 3.11:1。圆点外加一圈 25% 的同色光环，与绿色在线点区分。

两端的会话完全访问确认按钮使用 `qn-danger-button` 实心红底和 `qn-danger-button-text` 白字，三套主题使用相同配色。

| 「启用」文字对比度 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 文字 / 默认底色 | 5.99 | 5.99 | 5.99 |
| 文字 / 悬停和按下底色 | 5.28 | 5.28 | 5.28 |

电脑版对话停止键与发送键同为直径 32px 的 `qn-text` 实心圆底，用 `qn-bg` 绘制圆角方块。输入了新内容、旁边同时显示发送键时，停止键改用 12% 的 `qn-fg` 浅底和 `qn-text` 方块，悬停为 18%。手机版用 `qn-text` 绘制圆角方块，圆底由 `qn-accent` 与 `qn-composer` 混合，可见直径 36px，触控区为 44px。

| 停止按钮对比度 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 电脑版图标 / 实心圆底 | 16.02 | 10.51 | 17.40 |
| 电脑版实心圆底 / 输入框底 | 14.34 | 8.91 | 17.40 |
| 电脑版图标 / 浅底悬停 | 8.02 | 5.03 | 11.41 |
| 手机版图标 / 圆底 | 6.92 | 4.72 | 10.63 |
| 手机版图标 / 按下圆底 | 6.43 | 4.46 | 10.07 |
| 手机版圆底 / 输入框底 | 2.18 | 2.10 | 1.65 |

手机版看图区直接用页面底色，图片以圆角和 `--qn-float-shadow` 区分边界。

手机版终端输出跟随主题的 `qn-panel`，快捷键沿用 `qn-control`。命令输入外框与 `qn-composer` 卡片底色对比，输入内侧沿用 `qn-field`。

| 手机终端 | 深色 | 石墨灰 | 浅色 |
|---|---:|---:|---:|
| 默认终端文字 / 输出底色 | 15.85 | 11.17 | 16.78 |
| 命令输入外框 / 卡片底色 | 3.67 | 3.93 | 4.44 |
| 命令占位符 / 输入底色 | 6.16 | 5.81 | 5.51 |
| 快捷键文字 / 按钮底色 | 10.57 | 7.37 | 13.53 |

### 2.3 Glass material

Settings → Appearance → Material switches between solid fills and glass on both clients. Each client stores its own choice, separately from the theme. Transparency, filters and glow colours are shared in `packages/codex-client/browser/glass-material.css`. The surfaces are set in `apps/desktop/src/renderer/src/glass.css` and `apps/mobile/web/src/styles/glass.css`.

| Layer | Surfaces | Treatment |
|---|---|---|
| Glow | Window background, mobile pages | Static gradients in the mobile mint hue (`qn-ambient-*`). The only coloured surface on desktop. On mobile it fades to the page colour at the bottom, where the Android navigation bar continues it |
| Panes | Title bar, sidebar, side panels, chat, settings, cards, mobile message bubbles | Translucent over the glow, without a backdrop filter |
| Floating glass | Menus, dialogs, bottom sheets, message box, the cards stacked above it (run status, plan, queue, approvals, questions, quotes), chat header, floating cards and buttons, toasts | Translucent with a backdrop blur |
| Solid | Code, terminals, sticky table cells, overlay side chat | Unchanged |

Glass surfaces have no outlines, and the lines between panes are hidden. Fill and shadow separate them. Cards inside glass, such as quotes, answer options and notices, add a light tint (`--qn-glass-tile`), and text fields add a dark one (`--qn-glass-field`). Fields show an outline only on hover or focus on desktop and on focus on mobile. Outlines return when the system asks for more contrast or less transparency. A queue row being dragged is solid because it passes over other rows. Lines that carry meaning stay: setting rows, quotes, tables, diffs and terminal splits.

Content fades out where it scrolls out of view instead of ending at a straight line: under the chat header, above the message box, and at both ends of the sidebar, dialogs and mobile lists. On desktop the chat fades are narrow strips painted in the pane colour. A mask over the whole chat would be composited every frame and drops frames without a GPU.

Transparency runs from 0 to 100% in steps of 5, with a default of 80%. At 0% the solid material is used. Up to 80%, text on floating glass meets the contrast targets over any content, because the backdrop filter dims what is behind it in dark and gray and lightens it in light. Above 80% the filter fades out and legibility depends on the content behind, which the setting says. Panes are safe at every value because the glow colours are chosen for it.

Glass replaces the desktop blue with the mobile mint pair: `qn-accent` for links and markers, and `qn-primary` with `qn-primary-text` for solid buttons and checkboxes. The standard material keeps blue. Running dots get a halo, because mint is close to the green of online dots. Syntax, terminal and category colours do not change.

The first table assumes 80% transparency and the worst backdrop, solid white in dark and gray and solid black in light. The second assumes a fully transparent pane over the least favourable glow colour. `lib/glass.test.ts` recomputes both from the stylesheets and applies the same targets to the chat header and to the mobile surfaces.

| Minimum over floating glass at 80% | Dark | Gray | Light |
|---|---:|---:|---:|
| Text | 7.61 | 7.20 | 8.84 |
| Secondary text (`qn-muted`) | 5.44 | 5.61 | 5.57 |
| Auxiliary text (`qn-dim`) | 4.09 | 4.26 | 4.41 |
| Text / hovered menu row | 7.66 | 7.28 | 7.65 |
| Secondary text / pressed menu row | 5.01 | 5.17 | 4.52 |
| Text / card inside glass (quotes, answer options) | 6.43 | 6.07 | 7.81 |
| Secondary text / card inside glass | 4.60 | 4.73 | 4.92 |

| Minimum over the glow at 100% | Dark | Gray | Light |
|---|---:|---:|---:|
| Text | 9.61 | 7.17 | 13.27 |
| Text / selected row | 6.59 | 4.89 | 9.92 |
| Secondary text / hovered row | 4.52 | 4.61 | 5.76 |
| Auxiliary text | 4.72 | 4.76 | 5.64 |
| Auxiliary text / selected row | 3.24 | 3.24 | 4.22 |
| `qn-accent` | 6.28 | 6.63 | 4.90 |
| Status colours | 3.82 | 3.70 | 3.52 |

Solid fills and pane lines return when the system asks for reduced transparency, higher contrast or forced colours. The glass of the message box and header is drawn on `::before`, because a `backdrop-filter` on the element itself would stop the menus inside it from sampling the messages. For the same reason the dialog scrim fades its colour instead of its opacity. Messages scroll behind the message box only when nothing sits directly above it. With a shortcut bar, queue, run status or notice there, they end above that row. The main process paints the window buttons in solid `qn-chrome`, so the title bar fades back to that colour next to them.

## 3. 写法约定

1. **不写裸色值**。新增颜色先进 `@theme`，组件里用 token；需要更亮的局部变体时像 `.qn-surface-float` 那样在子树里重定向 token。
2. **表单输入外框用 `qn-outline`**。手机版 `.qn-search` 采用圆角填充，键盘导航到输入区时显示 `qn-outline-hover` 聚焦环。点击或点按进入编辑时使用原有边界。
3. **对话输入框**两端用 `qn-composer` 底色加柔和投影。键盘导航到桌面输入区时用 `qn-outline-hover` 显示轮廓。桌面工具按钮通过填充区分悬停、按下和展开。
4. **占位符**默认用 `qn-dim`（手机版全局 `::placeholder`，电脑版 `placeholder:text-qn-dim`）。手机版搜索框用 `qn-muted`，保证占位符在填充底上的对比度。
5. **优先无外框**。相邻表面对比度低于 1.3:1 时，优先增加间距或用柔和投影分层。可输入控件按 §1 保留清晰的边界。
6. **改色前后都跑 §6 的脚本**，把新的组合补进 §2 表格。手机版还要在亮度拉满的真机上看一眼对话页输入框、搜索框、底部按钮。

## 4. 选择控件形态

| 场景 | 控件 | 形状 |
|---|---|---|
| 固定 2–7 项的单选（推理强度、速度、会话范围） | **分段控件**。两端使用 `.qn-segment`，按钮用 `role="radio" aria-checked` 或 `aria-pressed` 标记选中状态 | 轨道四周留 4px，轨道和选中项用实色填充。选中项用加粗的 `qn-segment-text` 文字，焦点环单独显示。电脑版轨道圆角 12px、内项 8px，模型推理档位在空间不足时可换行。 |
| 开关型选项 | 分段控件的“关 / 开”两项、`Checkbox` 或电脑版设置 `Switch` | `Switch` 使用圆角填充轨道和圆形滑块，键盘焦点单独显示 |
| 横向滚动的筛选、标签、已选项 | 芯片 `.qn-chip`（6px 圆角） | 高度 ≤ 32px，文字单行 |
| 带说明的列表选项（模型） | 整行卡片 `qn-row` + `rounded-lg` | 说明文字可换行（`whitespace-normal` + `overflow-wrap:anywhere`），不得溢出到右侧勾选图标 |

- **手机版分段控件共用 `.qn-segment`**。按钮高 40px，窄屏标签可换行，内圆角为按钮高度的一半，外圆角再加 4px。
- 手机版对话搜索框内的「标题 / 正文」和下方工具栏均保留 44px 高的触控区。选中的搜索范围用半粗体 `qn-accent` 文字和无描边、无阴影的浅青色胶囊。胶囊随选中项滑动，启用减少动态效果时直接切换。正文的项目或主机范围用短下划线标出当前项。工具栏用图标和文字显示排序，强调色表示「最近更新」已启用，提示点表示有待应用的新顺序。选中状态筛选后，左侧显示状态名，右侧筛选图标用 `qn-nav-selected` 底色和强调色。
- 当前选项的说明放在分段控件下方一行 `.qn-hint`（手机）或 `Tip`（电脑），不塞进按钮里。

## 5. 文案

- 界面上的模型说明、推理强度说明一律中文：服务端 `model/list` 只给英文，统一用 `@qn/codex-client` 的 `localizeModelDescription`、`effortHint`（`packages/codex-client/src/modelText.ts`，两端共用；新增译文只改这一处）。
- 推理强度档位名用 `effortLabel`：低 / 中 / 高 / 超高 / 极高 / 极致。

## 6. 校验脚本

`packages/codex-client/src/conventions.test.ts` 随 `pnpm check` 检查主题 token 的正文、次要文字和输入外框对比度，并拦截主题外颜色、手形光标和电脑版原生选择控件。确需例外时在规则的 `allow` 里登记原因。其他颜色组合用下面的脚本核对。

```js
// node contrast.mjs '#181818:#6b6b6b' '#2a2a2a:#8a8a8a'
const L = (h) => {
  const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
for (const pair of process.argv.slice(2)) {
  const [a, b] = pair.split(':').map(L)
  console.log(pair, ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2))
}
```
