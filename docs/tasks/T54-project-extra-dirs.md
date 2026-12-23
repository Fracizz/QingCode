# T54 项目附加目录

主项目加附加目录的多项目方案。对话仍以主项目为工作目录，同一目标机上的其他目录以真实路径交给 Agent。QingCode 不建托管目录，也不创建 junction 或符号链接。参考 Paseo 透传 Claude `additionalDirectories` 与 Codex `writable_roots` 的做法，以及 Orca 用 `--skill` 和技能索引加载其他项目技能的做法。按物理父目录组织项目见 [T53](T53-project-groups.md)，两者可同时使用。

## 范围

- 电脑版项目菜单「附加目录…」打开对话框，可从项目所在主机选择或移除目录。附加目录保存在 `projects.json` 的 `extraDirs`，必须是绝对路径。重复目录和项目自身不保存，每个项目最多 16 个。
- 只有受信任的项目会把附加目录交给 Agent。电脑在连接目标、就绪之前，用 `projects.extraDirs.set` 把该目标全部项目的设置同步给 daemon。保存或移除项目时再同步一次。daemon 按 cwd 保存到 `<stateDir>/project-dirs.json`。桌面主聊、侧聊、手机和定时任务开启的会话都按会话 cwd 读取这份设置。旧版 daemon 不认识该方法时，电脑跳过同步。
- 会话启动时跳过已删除或不是目录的附加目录。
  - **Codex**：每轮把附加目录并入 `workspaceWrite` 的 `writableRoots`。只读和完全访问不变。注入后该对话按受管权限处理，之后普通发送先恢复基线再并入，设置清除后自动收回。`skills/list` 在每个 cwd 后追加附加目录，主项目的同名技能优先。选中附加目录里的技能时保留原技能项，再补一段文字让 Codex 先读该 `SKILL.md`。新建对话，以及能从列表得知 cwd 的恢复和分支，在 `developerInstructions` 末尾追加附加目录说明。
  - **Claude**：传入 `additionalDirectories`，并设置官方环境变量 `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`，同时读取附加目录里的 CLAUDE.md。SDK 对话另以本地插件加载附加目录的 `.agents/skills`。技能列表把附加目录的 `.claude/skills` 排在主项目之后、用户级之前。
  - **pi**：持久会话对附加目录下存在的 `.agents/skills` 和 `.pi/skills` 传 `--skill`，并用 `--append-system-prompt` 传入目录说明文件。临时侧聊无工具，不加载附加目录。
- 设置变化只影响之后启动的 Agent 进程。Codex 下一轮即生效。Claude 和 pi 在会话进程重启后生效。

## 不在范围

- 文件树、`@` 文件引用、Git 面板和终端仍只针对主项目，附加目录暂无界面入口。
- 跨主机的附加目录。
- 手机端编辑附加目录。手机开启的会话照常使用电脑同步到目标机的设置。

## 验收

- 本机 Windows 和 Linux SSH 目标各验证一次：给受信任项目添加一个附加目录，分别用 Codex、Claude、pi 新建对话，让 Agent 修改附加目录里的文件，并选用附加目录里的技能。Codex 在「请求批准」和「替我批准」下都能写入附加目录，不额外弹审批。
- 移除附加目录或取消信任后，新一轮 Codex 不能再写入。重新打开 Claude 和 pi 会话后，附加目录不再加载。
- 连接旧版 daemon 时，对话照常以主项目工作。从手机向同一项目发起对话，附加目录同样生效。
