; 应用内更新时的安装窗口：把 NSIS 自己的安装页改成无边框深色小窗。
; 只在旧版应用带 --qn-update-window 启动安装包时使用，手动运行安装包仍是普通向导。
; 颜色取桌面深色主题（styles.css 的 @theme），图标位图由 scripts/render-icons.cjs 生成。

!define QN_UPDATE_WIDTH 368
!define QN_UPDATE_HEIGHT 248
!define QN_UPDATE_BG 181818
!define QN_UPDATE_TEXT F3F3F5
!define QN_UPDATE_MUTED A1A1AA
; Win32 的 COLORREF 按 BGR 排列：进度用品牌青 #68DFC6，轨道和窗口描边 #3B3B3B。
!define QN_UPDATE_BAR 0xC6DF68
!define QN_UPDATE_TRACK 0x3B3B3B

; NSIS 的总进度上限固定为 30000。安装段开头的准备步骤一瞬间就走完约四分之一，从这里起算，进度条才从头开始。
!define QN_UPDATE_PROGRESS_MIN 7500
!define QN_UPDATE_PROGRESS_MAX 30000

Var QnUpdateDpi
Var QnUpdatePage
Var QnUpdateStatus
Var QnUpdateHintLabel
Var QnUpdateBar
Var QnUpdateDecoyBar

LangString qnUpdateFont 1033 "Segoe UI"
LangString qnUpdateFont 2052 "Microsoft YaHei UI"
LangString qnUpdateTitle 1033 "Updating to QingCode ${VERSION}"
LangString qnUpdateTitle 2052 "正在更新到 QingCode ${VERSION}"
LangString qnUpdatePreparing 1033 "Preparing update"
LangString qnUpdatePreparing 2052 "正在准备更新"
LangString qnUpdateInstalling 1033 "Installing update"
LangString qnUpdateInstalling 2052 "正在安装更新"
LangString qnUpdateDone 1033 "Update complete"
LangString qnUpdateDone 2052 "更新完成"
LangString qnUpdateHint 1033 "QingCode will reopen automatically."
LangString qnUpdateHint 2052 "完成后将自动打开新版"
LangString qnUpdateOpening 1033 "Opening QingCode…"
LangString qnUpdateOpening 2052 "正在打开 QingCode…"

; 逻辑像素换算为实际像素。
!macro QnPx OUT VALUE
  IntOp ${OUT} ${VALUE} * $QnUpdateDpi
  IntOp ${OUT} ${OUT} / 96
!macroend
!define QnPx "!insertmacro QnPx"

; 在 .onInit 调用。窗口此时还没创建，只给本线程开启 DPI 感知，不改动手动安装向导的缩放方式。
!macro QnUpdateWindowInit
  SetSilent normal
  SetAutoClose true
  System::Call 'user32::SetThreadDpiAwarenessContext(p -2)p'
!macroend

; 界面只显示 NSIS 按脚本推进的总进度。解压插件会按编号 1004 查找进度条并从零重写，
; 解压前把编号让给一条隐藏的进度条，总进度才不会倒退。NSIS 已记住原来的句柄，不受影响。
; 本宏在安装线程运行，该线程不处理窗口消息，不能在这里创建窗口，否则界面会死锁。
!macro QnUpdateKeepTotalProgress
  SendMessage $QnUpdateStatus ${WM_SETTEXT} 0 "STR:$(qnUpdateInstalling)"
  System::Call 'user32::SetWindowLongW(p $QnUpdateBar, i -12, i 1904)'
  System::Call 'user32::SetWindowLongW(p $QnUpdateDecoyBar, i -12, i 1004)'
!macroend

!macro QnUpdateComplete
  ; NSIS 在后续指令之间仍会写入脚本进度。收尾时缩小范围，让进度条保持满格直到窗口隐藏。
  SendMessage $QnUpdateBar ${PBM_SETRANGE32} 0 1
  SendMessage $QnUpdateBar ${PBM_SETPOS} 1 0
  SendMessage $QnUpdateStatus ${WM_SETTEXT} 0 "STR:$(qnUpdateDone)"
  SendMessage $QnUpdateHintLabel ${WM_SETTEXT} 0 "STR:$(qnUpdateOpening)"
!macroend

; 创建居中文字，返回控件句柄以便更新阶段文案。TOP、HEIGHT、SIZE 均为逻辑像素。
!macro QnUpdateLabel OUT TEXT TOP HEIGHT SIZE WEIGHT COLOR
  ${QnPx} $1 ${TOP}
  ${QnPx} $2 ${QN_UPDATE_WIDTH}
  ${QnPx} $3 ${HEIGHT}
  ${QnPx} $4 ${SIZE}
  ; 负值表示字符高度，与 CSS 的 px 字号一致。
  IntOp $4 0 - $4
  ; WS_CHILD | WS_VISIBLE | SS_CENTER | SS_NOPREFIX
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "${TEXT}", i 0x50000081, i 0, i r1, i r2, i r3, p $QnUpdatePage, p 0, p 0, p 0)p.r5'
  System::Call 'gdi32::CreateFontW(i r4, i 0, i 0, i 0, i ${WEIGHT}, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w "$(qnUpdateFont)")p.r6'
  SendMessage $5 ${WM_SETFONT} $6 1
  SetCtlColors $5 ${COLOR} ${QN_UPDATE_BG}
  StrCpy ${OUT} $5
!macroend

; 安装页的 SHOW 回调。窗口显示前隐藏向导控件并重新布局。
Function QnUpdateWindowShow
  ${If} $QingUpdateWindow != "1"
    Return
  ${EndIf}
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6

  System::Call 'user32::GetDpiForSystem()i.r0'
  ${If} $0 < 96
    StrCpy $0 96
  ${EndIf}
  StrCpy $QnUpdateDpi $0
  FindWindow $QnUpdatePage "#32770" "" $HWNDPARENT

  ; 隐藏向导的标题区、按钮、分隔线和品牌文字，再隐藏安装页自带控件。
  FindWindow $0 "" "" $HWNDPARENT
  ${DoWhile} $0 <> 0
    ${If} $0 <> $QnUpdatePage
      ShowWindow $0 ${SW_HIDE}
    ${EndIf}
    FindWindow $0 "" "" $HWNDPARENT $0
  ${Loop}
  FindWindow $0 "" "" $QnUpdatePage
  ${DoWhile} $0 <> 0
    ShowWindow $0 ${SW_HIDE}
    FindWindow $0 "" "" $QnUpdatePage $0
  ${Loop}

  ; WS_POPUP | WS_CLIPCHILDREN | WS_SYSMENU | WS_MINIMIZEBOX
  System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -16, i 0x820A0000)'
  System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -20, i 0x00040000)'
  SendMessage $HWNDPARENT ${WM_SETTEXT} 0 "STR:$(qnUpdateTitle)"
  SetCtlColors $HWNDPARENT "" ${QN_UPDATE_BG}
  SetCtlColors $QnUpdatePage "" ${QN_UPDATE_BG}

  ; Windows 11 使用系统圆角和描边，旧系统会忽略这两个属性。
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 33, *i 2, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 34, *i ${QN_UPDATE_TRACK}, i 4)'

  ; 在主显示器工作区居中。
  ${QnPx} $2 ${QN_UPDATE_WIDTH}
  ${QnPx} $3 ${QN_UPDATE_HEIGHT}
  System::Call 'user32::GetSystemMetrics(i 0)i.r0'
  System::Call 'user32::GetSystemMetrics(i 1)i.r1'
  IntOp $0 $0 - $2
  IntOp $0 $0 / 2
  IntOp $1 $1 - $3
  IntOp $1 $1 / 2
  ; SWP_NOZORDER | SWP_FRAMECHANGED
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r0, i r1, i r2, i r3, i 0x24)'
  System::Call 'user32::SetWindowPos(p $QnUpdatePage, p 0, i 0, i 0, i r2, i r3, i 0x24)'

  ; 图标取不小于当前缩放的位图，超出时由 LoadImage 缩放。
  InitPluginsDir
  ${If} $QnUpdateDpi <= 96
    File "/oname=$PLUGINSDIR\qn-logo.bmp" "${BUILD_RESOURCES_DIR}\update-window\logo-100.bmp"
  ${ElseIf} $QnUpdateDpi <= 120
    File "/oname=$PLUGINSDIR\qn-logo.bmp" "${BUILD_RESOURCES_DIR}\update-window\logo-125.bmp"
  ${ElseIf} $QnUpdateDpi <= 144
    File "/oname=$PLUGINSDIR\qn-logo.bmp" "${BUILD_RESOURCES_DIR}\update-window\logo-150.bmp"
  ${ElseIf} $QnUpdateDpi <= 168
    File "/oname=$PLUGINSDIR\qn-logo.bmp" "${BUILD_RESOURCES_DIR}\update-window\logo-175.bmp"
  ${ElseIf} $QnUpdateDpi <= 192
    File "/oname=$PLUGINSDIR\qn-logo.bmp" "${BUILD_RESOURCES_DIR}\update-window\logo-200.bmp"
  ${Else}
    File "/oname=$PLUGINSDIR\qn-logo.bmp" "${BUILD_RESOURCES_DIR}\update-window\logo-300.bmp"
  ${EndIf}
  ${QnPx} $3 96
  IntOp $0 $2 - $3
  IntOp $0 $0 / 2
  ${QnPx} $1 16
  ; WS_CHILD | WS_VISIBLE | SS_BITMAP
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w "", i 0x5000000E, i r0, i r1, i r3, i r3, p $QnUpdatePage, p 0, p 0, p 0)p.r4'
  System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\qn-logo.bmp", i 0, i r3, i r3, i 0x10)p.r5'
  SendMessage $4 0x172 0 $5

  ; 版本号单独一行，长 Beta 版本也不会挤占状态标题。
  !insertmacro QnUpdateLabel $QnUpdateStatus "$(qnUpdatePreparing)" 112 32 18 600 ${QN_UPDATE_TEXT}
  !insertmacro QnUpdateLabel $0 "QingCode ${VERSION}" 144 24 14 400 ${QN_UPDATE_MUTED}
  !insertmacro QnUpdateLabel $QnUpdateHintLabel "$(qnUpdateHint)" 200 24 13 400 ${QN_UPDATE_MUTED}

  ${QnPx} $1 36
  ${QnPx} $2 180
  ${QnPx} $3 296
  ; 控件会在四周留 1px 边，上下左右各多画 1px，再用圆角区域裁掉。
  ${QnPx} $4 6
  IntOp $1 $1 - 1
  IntOp $2 $2 - 1
  IntOp $3 $3 + 2
  IntOp $4 $4 + 2
  GetDlgItem $5 $QnUpdatePage 1004
  StrCpy $QnUpdateBar $5
  ; 去掉系统主题后才能自定颜色。WS_CHILD | WS_VISIBLE | PBS_SMOOTH
  System::Call 'uxtheme::SetWindowTheme(p r5, w " ", w " ")'
  System::Call 'user32::SetWindowLongW(p r5, i -16, i 0x50000001)'
  System::Call 'user32::SetWindowLongW(p r5, i -20, i 0)'
  ; SWP_NOZORDER | SWP_FRAMECHANGED
  System::Call 'user32::SetWindowPos(p r5, p 0, i r1, i r2, i r3, i r4, i 0x24)'
  System::Call 'gdi32::CreateRoundRectRgn(i 1, i 1, i r3, i r4, i r4, i r4)p.r6'
  System::Call 'user32::SetWindowRgn(p r5, p r6, i 1)'
  SendMessage $5 0x409 0 ${QN_UPDATE_BAR}
  SendMessage $5 0x2001 0 ${QN_UPDATE_TRACK}
  SendMessage $5 ${PBM_SETRANGE32} ${QN_UPDATE_PROGRESS_MIN} ${QN_UPDATE_PROGRESS_MAX}

  ; 供解压插件改写的隐藏进度条，见 QnUpdateKeepTotalProgress。WS_CHILD
  System::Call 'user32::CreateWindowExW(i 0, w "msctls_progress32", w "", i 0x40000000, i 0, i 0, i 0, i 0, p $QnUpdatePage, p 1905, p 0, p 0)p.r5'
  StrCpy $QnUpdateDecoyBar $5

  ; 上面改写窗口样式时去掉了可见标志，布局完成后再显示，避免闪出原来的向导。
  ShowWindow $QnUpdatePage ${SW_SHOW}
  ShowWindow $HWNDPARENT ${SW_SHOW}
  BringToFront

  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd
