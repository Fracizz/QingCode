# QingCode Next 桌面端 UI 设计规范 v2

> 状态：v2（2026-11-25），2026-11-27 补充核心规范。替代 v1 外壳骨架方案。协议与业务以 `docs/mvp.md` 为准，本文只管界面结构、视觉语言与组件约定。
> **参考优先级：Codex 桌面版 > Orca > t3code > 旧版 QingCode。**

## 核心规范：前端交互是留住用户的关键

驱动 Agent 的后端各家趋同，用户最终留下来，看的是界面清晰、美观、好用。因此本节是产品的核心规范，桌面与手机通用。与功能数量冲突时，体验优先：宁可少做或晚做，也不把界面做乱。

**清晰**

1. **一眼看懂**：任何一屏都要能回答三件事——我在哪、Agent 在做什么、需要我做什么。运行中、待审批、失败这些状态，各自只在一个固定位置表达。
2. **信息分层**：正文优先，操作其次，元信息最弱。模型、时间、路径等元信息默认弱化，或悬停时再显示，不与正文抢眼。
3. **一处一事、一个主操作**：见 §2。
4. **克制加界面**：新能力优先放进对话流或可收起的停靠栏，不新开常驻栏，也不加状态栏。多个会话的状态集中在侧栏表达，不在每个面板各显示一份。

**美观**

5. **只用档位**：颜色、字号、圆角、尺寸按 §6 的 token 和档位取值，不写临时值。
6. **无边框优先**。品牌青只表示当前上下文，同一屏只突出一处。卡片、列表组、按钮和弹层默认用底色与间距分层。两端默认不使用侧边强调色竖线标记选中项。边线用于识别输入、焦点或区分内容。
7. **对齐与节奏**：同类元素高度、间距一致，按 4px 网格排布。
8. **动效只表达状态变化**：手机和电脑的启动页默认至少展示 750ms，界面就绪且达到最短展示时间后用 750ms 淡出。手机应用内整页转场默认 300ms。展开与点按等局部反馈保持短促。开启 `prefers-reduced-motion` 时减弱或关闭。

**易用**

9. **少一步**：常用操作不超过两次点击；高频操作配快捷键，在 Tip 和命令面板里显示。
10. **可恢复**：危险操作要二次确认或可撤销。失败时说明原因并给出下一步（重试、去设置），不只给错误码。
11. **不打断**：流式输出时贴底滚动；用户主动往上翻时不抢滚动。后台事件用徽标或 Toast 提示，不弹模态框。
12. **两端一致**：同一能力在桌面和手机上名称、图标、状态语义都相同。手机按单手操作设计，主要操作放在下半屏。
13. **中英文都排得下**：文案整句进 `t()`，关键信息不靠截断显示。

**验收**：改界面的提交要截图自查。桌面看 1080p 和窄窗口两种尺寸，手机用真机或手机视口。逐条对照本节和 [对比度规范](contrast.md)。

## 1. 借鉴来源与取舍

| 来源 | 借鉴 | 不照搬 |
|---|---|---|
| **Codex 桌面版（优先）** | 通栏标题栏（侧栏开关 + 右上角额度胶囊）；侧栏顶部工作区切换 + "新会话"；项目下直接缩进列会话、运行中转圈；主区顶栏只放会话标题；居中消息流，用户消息右侧灰色气泡、回复无边框；连续工具步骤折叠成一行；圆角大输入框 + 模型/推理强度/速度选择器 + 上下文占用环；新会话草稿态（发第一条消息才建会话） | 文件/编辑/视图菜单（已去掉系统菜单栏）、语音输入 |
| **Orca** | 输入框下方环境信息行（目标 · 目录）；"已运行 3 条命令 · 1 个失败"式摘要 | 多标签页、右侧文件面板、底部状态栏 |
| **t3code** | 项目 → 会话两级树；空态只给一个主操作 | — |
| **旧版 QingCode** | 品牌青、进场页 | IDE 式活动栏 |

## 2. 原则

1. **对话优先**：侧栏 + 主区两栏；消息与输入框同宽 `max-w-3xl` 居中。
2. **一处一事**：同一错误只在最相关处出现一次（连接失败在目标切换器，Agent 打开失败在主区横幅）。
3. **一个主操作**：每屏只有一个实心主按钮；草稿页只在走不下去时给主操作（未连接 → 连接；无项目 → 添加项目）。
4. **青色克制**：`brand` 青用于 Logo、展开的项目图标和运行状态。主按钮用 `accent` 蓝，边框与焦点环用中性色。发送键用 Codex 式白色圆钮。

## 3. 布局

```
┌ TitleBar 38px（chrome）─────────────────────────────────────────────────┐
│ [⊟] [Logo QingCode Next]                     [⊙ 本机 · 5h 32% ▾] [─ □ ×]│
├ Sidebar 288（220–460）────┬ Main ──────────────────────────────────────┤
│ ● 本机 ▾      已就绪       │ 💬 会话标题  📁 项目   [运行中]   Codex  ⋯ │ ← MainHeader 44px
│ ✎ 新会话          Ctrl N   │                                            │
│ 项目                  [+]  │   用户消息 ─────────────► [灰色气泡]       │
│ 📂 QingCode         刚刚   │   回复正文（Markdown，代码块 shiki 高亮）   │
│    修复登录超时    ◌        │   ☰ 已运行 3 条命令 · 1 个失败  ›           │
│    重构部署脚本   3 小时   │                                            │
│ 📁 work            11/18   │  ╭ 和 Codex 一起工作 ───────────────────╮  │
│ [旧版数据导入卡片]          │  │ [Codex ▾]        ◔ 6.2 Sol High ▾ (↑)│  │
│ [手机连接][导入旧版]  v0.0.1│  ╰──────────────────────────────────────╯  │
│                            │   ● 本机   📁 D:\Code\QingCode             │
└────────────────────────────┴────────────────────────────────────────────┘
```

| 区域 | 尺寸 | 内容 | 组件 |
|---|---|---|---|
| 标题栏 | 38px，`chrome` 底，整条可拖窗 | 侧栏开关、品牌；右侧"目标 · 额度"胶囊（Popover 看详情）；最右系统按钮占位 | `shell/TitleBar.tsx` |
| 侧栏 | 默认 288，220–460，双击手柄复位，`Ctrl+B` 收起 | 新会话、工作区（多个目标同时铺开，每个目标下挂项目→会话树，可折叠）、旧版导入卡片、底部入口 + 版本号 | `shell/Sidebar.tsx` |
| 工作区目标 | — | 每个目标一个分组头（图标+状态点、名称、状态），悬停：添加项目 / 连接或断开 / "…"（编辑、忘记密码、从侧栏移除、删除）。点哪个目标下的项目，主区就切到那个目标（未连接则发起连接）。"工作区"右侧 + 打开可搜索的全部目标列表，点选即加入侧栏并连接，底部"添加 SSH 连接"。侧栏目标存 `localStorage['qn-sidebar-targets']`，折叠状态存 `qn-sidebar-collapsed-targets` | `shell/TargetSwitcher.tsx` |
| 项目树 | 行高 32 | 当前项目展开显示会话（默认 8 条）；当前会话用整行底色标出；运行中转圈、待审批琥珀标签；每条会话行尾显示 Agent 图标；悬停换成"新会话 / 移除项目" | `shell/ProjectTree.tsx` |
| 主区顶栏 | 44px | 会话标题、所在项目、运行中徽标、Agent、工具按钮组与会话菜单。对话区变窄时收紧工具按钮并简化辅助信息 | `shell/MainHeader.tsx` |
| 消息流 | `max-w-3xl` 居中 | 草稿页 / 消息；连续 ≥2 个工具步骤折叠成摘要行；错误横幅；"回到底部"居中悬浮 | `ChatPanel.tsx`、`MessageItem.tsx`、`shell/WelcomePane.tsx` |
| 输入框 | 圆角 12px，底色与短投影分层 | 自动增高（≤40% 视口）；聚焦时显示轮廓。左：Agent 选择（仅草稿态）；右：上下文占用环、模型选择器、发送/停止；下方环境行 | `Composer.tsx`、`AgentPicker.tsx`、`ModelPicker.tsx` |

> 去掉了 v1 的底部状态栏：目标状态在切换器与输入框环境行，额度在标题栏胶囊，Agent 状态在环境行与主区横幅，版本号在侧栏底部。
> 会话列表一次只加载一个 cwd（codex store 现状），同一时间只展开当前项目。

## 4. 交互约定

| 操作 | 方式 |
|---|---|
| 新会话 | 侧栏"新会话"、`Ctrl+N`、项目行悬停按钮、顶栏"…"菜单 → 进入**草稿态**，发第一条消息时才创建会话 |
| 选 Agent | 草稿态输入框左下 Agent 菜单；不可用的 Agent 置灰并显示原因；会话创建后 Agent 固定 |
| 选模型 | 输入框右下模型选择器：搜索模型 → 选模型 → 推理强度分段（Low/Med/High/XHigh/Max/极致，按模型支持项显示）→ 速度 Fast 开关（模型有加速档才显示）。偏好按 Agent 存 `localStorage['qn-model-prefs']`，发送时作为 `turn/start` 的 `model / effort / serviceTier` 覆盖；目标上没有该模型时回落默认。模型列表来自 `model/list`，为空（Claude 桥接）时不显示选择器 |
| 附件 | 粘贴、拖入主区或点输入框左下回形针添加，最多 50 个（图片最多 50 张，超出时提示并忽略多出的部分）。图片（png/jpg/gif/webp）读成 data URL 随消息发送，边长 >2048 或 >5 MB 时缩放转 WebP；其他文件 ≤10 MB：本机目标直接引用本机路径，SSH 目标先经 `fs.write` 上传到目标机 `~/.qingcode-next/uploads/<日期>/`，上传中/失败时不能发送。发送为 `turn/start` 的 `image` / `mention` 输入；Claude 桥接转成图片内容块与"附件文件"说明 |
| 斜杠菜单 | 桌面与手机在对话输入框输入 `/` 查看内置命令，↑↓ 选择、Enter/Tab 确认、Esc 关闭，也可以点击或触摸。用 `/help` 查看完整清单与不可用原因。桌面同一菜单还列出 Agent 技能，选中技能显示为标签并作为 `skill` 输入发送 |
| 上下文占用 | `thread/tokenUsage/updated` 的 `last.totalTokens / modelContextWindow`，≥75% 琥珀、≥90% 红。点占用环或用 `/context` 查看会话用量以及本轮或最近一轮的工具名称和次数，工具摘要最多六项。`/compact` 打开压缩确认。账号额度用 `/status`、`/usage` 或 `/quota` 查看 |
| 工具步骤 | 连续 ≥2 个命令/文件改动/思考折叠成"已运行 N 条命令 · M 个失败 · 编辑了 K 个文件"，运行中默认展开 |
| 代码块 | 顶部语言名 + 复制；生成结束后用 shiki 高亮（JS 正则引擎，按需加载语言，>60K 字符不高亮） |
| 回复操作 | 悬停回复显出：复制 Markdown、"…"（复制纯文本、从这里开始新会话） |
| 侧栏 | `Ctrl+B` / 标题栏按钮收起；右缘拖宽（`ResizeHandle`，见 §6 拖拽分隔条），双击复位；存 `localStorage['qn-layout']` |
| 终端 | 对话和文件视图共用标题栏「终端」按钮，`Ctrl+反引号` 和命令面板也可以打开和收起面板。启动时默认收起，打开时接回当前项目已有标签。「＋」和「新建终端」命令启动 shell。高度、最大化状态和最近标签按目标和项目保存。关闭标签需要确认，选中输出后可加入当前项目的对话草稿 |
| 项目行 | 图标为项目名首字母方块（按名字哈希取色，展开时加青色描边），不用文件夹图标 |
| 批量管理 | 从项目行的「…」菜单打开「批量管理」即进入多选。可逐项勾选或全选该项目内可归档的对话，弹窗显示已选数量和归档结果。仍在运行或有待处理请求的对话不可勾选。失败项保留勾选，行内显示原因。归档成功后可在对应主机的「已归档会话」中恢复 |
| 会话行 | 悬停显出置顶 / 归档；右键菜单：重命名 `R`、置顶 `P`、标记未读 `U`、创建聊天分支 `B`、复制（标题 / 会话 ID / 工作目录 / 恢复命令）、归档 `A`、永久删除（二次确认）。菜单打开时按字母直接触发。Codex 走 `thread/name/set`、`thread/fork`、`thread/archive`、`thread/delete`；Claude 桥接无对应 RPC，重命名/归档退化为本机记录，分支与删除置灰。置顶、未读、本地名称、本地归档存 `localStorage['qn-thread-prefs']`（按目标隔离），置顶会话排在最前 |
| 目标 | 本机启动自动连接；SSH 目标点选后按认证方式弹密码框或直接连接 |

## 5. 窗口外观与进场页

- `titleBarStyle: 'hidden'` + `titleBarOverlay`（颜色 `#141414` / 图标 `#a1a1aa` / 高 38，与 `--color-qn-chrome` 和标题栏高度同步）；非 macOS `Menu.setApplicationMenu(null)`；开发态补回 F12 / Ctrl+R。
- 标题栏 `qn-drag`，按钮等自动 `no-drag`；**所有 Radix 浮层与遮罩带 `qn-no-drag`**（它们 Portal 到 body，可能盖在拖动区上）。
- 系统按钮占位用 `env(titlebar-area-*)`，不支持时按 138px；macOS 左侧留 76px。
- 进场页静态写在 `index.html`，React 负责状态和淡出（`lib/splash.ts`、`hooks/useBootSplash.ts`）。启动检查最多等待 8 秒，初始化时间计入最短展示时间。减少动效时直接在检查完成或超时后淡出，时长为 500ms。

## 6. 视觉语言

### 边界与分层

- **默认无外框**。卡片、弹层、普通按钮、选项卡和标签优先用底色与间距区分。相邻表面接近时可用短投影，浮层用投影区分前后景。
- **状态用填充和标记表达**。按下与展开改变填充，选中用强调色填充或对勾。避免用等同描边的零偏移外圈阴影包住组件。
- **保留有功能的线条**。表单输入框、搜索框和选择指示需清晰可辨，键盘焦点应有独立的可见轮廓。列表行间线和表格线用于区分内容。浅色主题应单独核对分隔和按钮填充。 [对比度规范](contrast.md)

### 色彩（`styles.css` `@theme`）

> 所有颜色组合须满足 [`contrast.md`](contrast.md) 的对比度下限（两端共用）；改 token 前先跑其中的校验脚本。

| Token | 值 | 用途 |
|---|---|---|
| `qn-chrome` | `#141414` | 标题栏、进场页、窗口底色、系统按钮区 |
| `qn-bg` | `#181818` | 主区 |
| `qn-sidebar` | `#1b1b1b` | 侧栏 |
| `qn-panel` | `#1f1f1f` | 输入框、卡片、弹窗 |
| `qn-elevated` | `#242424` | 用户消息气泡等抬高块 |
| `qn-float` | `#262626` | 浮层底色（配合 `.qn-surface-float`，见下文“浮层”） |
| `qn-hover` / `qn-active` | `#262626` / `#2c2c2c` | 悬停 / 选中 |
| `qn-border` / `qn-border-strong` | `#383838` / `#4d4d4d` | 分隔线 / 控件与浮层边界 |
| `qn-outline` / `qn-outline-hover` | `#7a7a7a` / `#858585` | 可输入控件外框（≥ 3:1）/ 悬停·聚焦 |
| `qn-composer` | `#2a2a2a` | 对话输入框和排队卡片底色 |
| `qn-text` / `qn-muted` / `qn-dim` | `#e6e6e6` / `#a0a0a0` / `#8a8a8a` | 正文 / 次要 / 辅助 |
| `qn-brand` | `#4ecdb5` | Logo、当前上下文、运行中 |
| `qn-accent` | `#4f8cff` | 主按钮、链接 |
| `qn-ok` / `qn-warn` / `qn-danger` | `#6fcf8f` / `#e2b55d` / `#ff6b63` | 已就绪 / 连接中·待审批·Fast / 错误 |

代码块与输出底色 `#141414`，主题 `github-dark-default`。

### 字号（根字号保持 16px）

Tailwind 尺寸全是 rem，**根字号不得改小**（v1 用 14px 导致 `text-xs` 只有 10.5px，整体偏小）。

| 档位 | 用途 |
|---|---|
| 26px semibold | 草稿页大标题 |
| 16px semibold | 目标切换器名称 |
| 15px semibold | 弹窗标题 |
| 14px | 消息正文（行高 1.7）、侧栏项目、输入框、主区标题 |
| 13px | 侧栏会话、按钮、菜单项、表单、工具步骤、弹窗正文 |
| 12px | 辅助说明、时间、徽标、环境行、代码（12–12.5px 等宽） |
| 11px | 最小档：Badge、kbd、版本号 |

### 尺寸

- 圆角统一使用下表的档位，电脑与手机一致（两端 `@theme` 的 `--radius-*`；手机 `--qn-radius` = 8px、`--qn-float-radius` = 12px）。

| 档位 | 用途 |
|---|---|
| `rounded-sm` 4px | 嵌在文字里的元素：划词框、搜索命中、行内文件链接、技能标记、光标；复选框 |
| `rounded-md` 6px | 矮元素（≤30px）或套在别的框里：Badge、标签/chip、状态条、kbd、行内代码、`IconButton size="sm"`、桌面分段控件内项 |
| `rounded-lg` 8px | 贴在页面上的内容与控件：按钮（含带文字的操作）、输入框（`.qn-input`）、菜单项、标签页、列表行、代码块、卡片（含排队消息面板）、消息气泡、缩略图、Tooltip |
| `rounded-xl` 12px（上限） | 浮在内容上面或承载输入：对话输入框、菜单、Popover、斜杠菜单、划词工具条、右键菜单、Toast、弹窗、底部弹层顶角、拖放遮罩 |
| `rounded-full` | 状态点、纯图标的圆形按钮与按钮组、开关、进度条、数字角标、[手机版分段控件](contrast.md#4-选择控件形态) |

- 嵌套时内圆角 ≈ 外圆角 − 间距，取最近的档位。不使用 `rounded-2xl` 和临时像素值。
- 控件高度：图标按钮 32（`IconButton` 默认）/ 24（`size="sm"`）；列表行 32；菜单项 ≥32。
- 图标：12–13（徽标/环境行）、14–15（列表/工具条/菜单）、16（标题与主按钮）。

### 拖拽分隔条（`components/ResizeHandle.tsx`）

所有可拖动调整尺寸的地方（侧栏宽度、后续的面板/终端高度等）**只用 `ResizeHandle`**，不再手写 `col-resize` 手柄；外观与手感沿用旧版 QingCode 的 PanelResizer：

- 光标：竖条 `ew-resize`、横条 `ns-resize`（双向箭头），不用 `col-resize` / `row-resize`；拖动期间 `body.qn-resizing` 锁定全局光标并禁止选中文字，指针划过其它元素光标也不变。
- 外观：平时不可见；悬停显示 1px 细线 + 三点握把；拖动或键盘聚焦时细线变 2px 青色（`qn-brand`）。热区 8px。
- 交互：指针捕获拖动；双击或聚焦后 `Enter` 复位；方向键按 `step` 调整（`Shift` 五倍），`Home/End` 到最小/最大；带 `role="separator"` 与 `aria-value*`。
- 用法：`orientation` 指分隔条走向（`vertical` 改宽度、`horizontal` 改高度）；右侧/底部面板传 `direction={-1}`；定位由调用方给 `className`（如侧栏 `absolute inset-y-0 -right-1`），不传时默认 `relative`，可直接放进 flex 布局。

### 桌面浮层（`.qn-surface-float`）

浮层压在正文上，必须一眼分出前后景：`qn-float` 底色 + 10% 白描边 + 1px 外圈暗边 + 大投影，圆角 12px。
类内把 `--color-qn-hover / -active / -border` 重定向到更亮的值，所以浮层里照常写 `hover:bg-qn-hover` 就能看清高亮。
Radix 浮层经 `primitives.tsx` 自动带上；非 Radix 浮层（斜杠菜单、划词工具条、Toast、文件树右键菜单）直接加这个类。
对话菜单、模型面板和划词工具条加 `qn-chat-float`，用填充和投影区分前后景。对话模态框使用 `Modal` 的 `borderless` 样式。系统强制颜色模式下保留边界。
划词工具条以选区上沿为锚点向上展开（`translateY(-100%)`），切到评论输入态变高也不会压住选中文字。

### 提示（Tooltip）

- 按钮、图标按钮的说明一律用 `Tip`（`IconButton` 传 `label` 自带），不用原生 `title`：原生提示延迟长、样式不可控。
- 例外：密集列表/行内文本（会话行、文件树路径、Git 状态字母、消息里的文件链接）的“全文/路径”补充可保留原生 `title`，避免成百上千个 Tooltip 实例。
- 提示文案用中文；服务端返回的英文说明（模型、推理强度）在 `lib/models.ts` 统一转中文（`localizeModelDescription`、`effortHint`）。

### 图标约定

刷新 / 重新检测 / 重试统一用 `RotateCw`（加载中加 `animate-spin`）；`RotateCcw` 只表示“放弃/撤销更改”。

### 状态语义（`lib/targetStatus.ts` 统一）

未连接 灰点 · 连接中/部署中 琥珀点闪烁 · 已就绪 绿点 · 连接失败 红点。

## 7. 组件库与技术栈

**不使用成套组件库**，采用"无样式原语 + 自有 token"：

| 层 | 选型 | 说明 |
|---|---|---|
| 原语 | **Radix Primitives**（`radix-ui` 统一包） | Dialog / DropdownMenu / Popover / Tooltip / Tabs；焦点锁定、键盘导航、Esc/外点关闭、读屏语义由 Radix 负责 |
| 封装 | `components/primitives.tsx`、`components/ui.tsx` | `Menu*`、`Popover*`、`Tip`、`Tabs*`、`Select`（Radix Select，支持分组/说明）；`Checkbox`（Radix Checkbox）；`Modal`（Radix Dialog，高度封顶 `min(680px, 100vh-80px)`，只滚正文）、`IconButton`（自带 Tooltip）、`Badge`、`ErrorNote`、`Checkbox` |
| 样式 | Tailwind 4 + `@theme` token；`cn()` = `clsx` + `tailwind-merge` | `.qn-input / .qn-button / .qn-button-subtle` 在 `@layer components`，调用处工具类可覆盖 |
| 高亮 | **shiki**（`shiki/core` + JS 正则引擎） | 不需要 WASM，CSP 不放开 `wasm-unsafe-eval` |
| 图标 / 状态 | lucide-react / zustand | — |

新增浮层一律用 `primitives.tsx` 的封装，不再手写 `absolute` 弹层 + document 监听。

**禁用原生表单浮层控件**：不写 `<select>`、`<input type="checkbox|radio">`（Windows 下是系统白底高亮，圆角、字号、配色都不受控），分别用 `Select`、`Checkbox`；需要单选组时用分段按钮（参考模型选择器的推理强度）。

## 8. 代码结构

```
renderer/src/App.tsx                    外壳装配、TooltipProvider、全局快捷键、对话框
renderer/src/components/primitives.tsx  Radix 封装
renderer/src/components/ui.tsx          Modal / IconButton / Badge / ErrorNote / Checkbox …
renderer/src/components/shell/          TitleBar / Sidebar / TargetSwitcher / ProjectTree / MainHeader / WelcomePane / Logo
renderer/src/components/                ChatPanel / Composer / AgentPicker / ModelPicker / MessageItem / CodeBlock / …
renderer/src/store/models.ts            模型列表（按 agent+目标缓存）与模型偏好
renderer/src/lib/                       models / turnGroups / highlight / shiki / cn / splash / layout / targetStatus / time（纯逻辑均有单测）
```

## 9. 后续

- 多项目同时展开（需要 codex store 按 cwd 缓存会话列表），实现后侧栏与 Codex 一致地列出所有项目的最近会话。
- 长会话虚拟列表（`@tanstack/react-virtual`），需处理流式输出时的贴底滚动。
- 浅色主题（token 已集中，按 `html[data-theme]` 覆盖）。`@` 文件引用、访问模式选择器、命令面板（`Ctrl+Shift+P` / `F1`）、设置页已实现。
- Claude 会话里的 `<command-message>`、ANSI 转义等原始标记应在 conversation 层清洗。
