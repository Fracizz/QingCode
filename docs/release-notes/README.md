# Android 发版兼容性声明

包含 Android APK 的 Beta 和正式发行版都在 `docs/release-notes/<标签>.md` 提供双语升级说明。例如标签 `next-v0.0.5-beta.45` 使用 `docs/release-notes/next-v0.0.5-beta.45.md`。在打标签前，将说明放入该标签指向的提交。发布工作流在打包前校验中英文声明。GitHub 发布页和 Android 应用内升级说明都显示这些内容，同步到 Gitee 时保留两段正文。

发版前用上一版已发布的电脑版本验证新版 Android 的配对、重连和本次受影响的功能。`无强关联` 表示本次更新可独立安装，原本受支持的电脑版仍可配合使用。有强关联时，写出最低、指定或受支持的电脑版版本范围，并说明影响范围、旧版电脑上的表现和升级顺序。两端使用同一发行标签时，仍按实际兼容性填写。

## 可以独立更新

```markdown
## 中文

**Android 与电脑版兼容性** 无强关联。可以单独升级 Android，当前受支持的电脑版可继续配合使用。

## English

**Android desktop compatibility** No strong dependency. Android can be updated independently and continues to work with supported desktop versions.
```

## 需要配套电脑版

以下版本号和功能仅用于演示填写方式。

```markdown
## 中文

**Android 与电脑版兼容性** 有强关联。新版会话恢复需要电脑版 `0.0.5-beta.45` 或更高版本。连接旧版电脑时仍可打开会话，但断线后需要手动重开。请先升级配对的电脑，再更新 Android。

## English

**Android desktop compatibility** Strong dependency. The new session recovery requires desktop `0.0.5-beta.45` or later. Sessions can still be opened with older desktops, but they must be reopened manually after a disconnect. Update the paired desktop before updating Android.
```

把各语言的其他更新内容写在兼容性声明之后。打标签前可在仓库根目录检查说明格式。

```sh
node scripts/validate-release-notes.mjs docs/release-notes/next-v0.0.5-beta.45.md
```
