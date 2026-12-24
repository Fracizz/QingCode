!ifdef BUILD_UNINSTALLER
  ; 删除应用数据时还要使用 Electron 实际使用的用户目录。
  !define /ifndef APP_PRODUCT_FILENAME "QingCode Next"
!else
  !define RUST_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\QingCode"
  !include FileFunc.nsh
  !include LogicLib.nsh
  Var RustInstallDir
  Var QingUpdateWindow

  !macro QingInstallError message
    ${If} $QingUpdateWindow == "1"
      HideWindow
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_SETFOREGROUND "${message}"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "${message}" /SD IDOK
    ${EndIf}
  !macroend

  ; 安装页创建前登记回调，应用内更新时在这里换成更新窗口。
  !macro customPageAfterChangeDir
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW QnUpdateWindowShow
  !macroend

  !macro customHeader
    !include "${BUILD_RESOURCES_DIR}\update-window.nsh"
    LangString qingRustDataFound 1033 "QingCode found data from an older version. Open the app after installation to import it."
    LangString qingRustDataFound 2052 "检测到旧版 QingCode 数据。安装完成后，可在应用中选择导入。"
    LangString qingRustUninstallFailed 1033 "Setup could not replace the older QingCode. Close the app and run setup again."
    LangString qingRustUninstallFailed 2052 "无法覆盖旧版 QingCode。请退出旧版后重新运行安装程序。"
    LangString qingUpdateFailed 1033 "The update could not be installed. Run the installer again."
    LangString qingUpdateFailed 2052 "更新安装失败，请重新运行安装程序。"

    Function .onInstFailed
      ${If} $QingUpdateWindow == "1"
        !insertmacro QingInstallError "$(qingUpdateFailed)"
      ${EndIf}
    FunctionEnd

    Function QingFindRustInstall
      StrCpy $RustInstallDir ""
      ReadRegStr $0 HKCU "${RUST_UNINSTALL_KEY}" "UninstallString"
      ${If} $0 != ""
        Push $0
        Call GetInQuotes
        Pop $0
        ${GetParent} "$0" $1
        ${If} $0 == "$1\uninstall.exe"
        ${AndIf} ${FileExists} "$0"
          StrCpy $RustInstallDir $1
        ${EndIf}
      ${EndIf}
    FunctionEnd

    Function QingUseRustInstallDir
      !insertmacro GetDParameter $0
      ${If} $0 == ""
        StrCpy $INSTDIR $RustInstallDir
      ${EndIf}
    FunctionEnd
  !macroend

  !macro customInit
    ${If} ${Silent}
    ${AndIf} ${isUpdated}
    ${AndIf} ${isForceRun}
      ${GetParameters} $0
      ${GetOptions} $0 "--qn-update-window" $1
      ${IfNot} ${Errors}
        ; 全用户安装在提权后的实例显示，避免出现两个进度窗口。
        ${If} $hasPerMachineInstallation != "1"
        ${OrIf} ${UAC_IsAdmin}
          StrCpy $QingUpdateWindow "1"
          ; 旧版应用固定带 /S 启动，在这里改回有界面的安装。未提权的外层实例保持静默，由模板负责提权。
          !insertmacro QnUpdateWindowInit
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Call QingFindRustInstall
    ${If} $hasPerUserInstallation == "0"
    ${AndIf} $hasPerMachineInstallation == "0"
      ${If} $RustInstallDir != ""
        Call QingUseRustInstallDir
      ${EndIf}
      ${IfNot} ${Silent}
      ${AndIf} $QingUpdateWindow != "1"
      ${AndIf} ${FileExists} "$APPDATA\com.qingcode.app\qingcode.db"
        MessageBox MB_OK|MB_ICONINFORMATION "$(qingRustDataFound)"
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customInstallMode
    ${If} $RustInstallDir != ""
    ${AndIf} $hasPerUserInstallation == "0"
    ${AndIf} $hasPerMachineInstallation == "0"
      !insertmacro setInstallModePerUser
      Call QingUseRustInstallDir
      Abort
    ${EndIf}
    ; 更新沿用原来的安装范围，不再询问。
    ${If} $QingUpdateWindow == "1"
      ${If} $hasPerMachineInstallation == "1"
        StrCpy $isForceMachineInstall "1"
      ${Else}
        StrCpy $isForceCurrentInstall "1"
      ${EndIf}
    ${EndIf}
  !macroend

  !macro customUnInstallCheck
    ${If} $R0 != 0
      !insertmacro QingInstallError "$(uninstallFailed): $R0"
      SetErrorLevel 2
      Quit
    ${EndIf}

    ; 在 Electron 安装器处理完已有 Next 后，请 Rust 安装器只卸载程序。
    ; Rust 的 /S 默认不选「删除应用数据」，也会清除旧快捷方式和启动项。
    Call QingFindRustInstall
    ${If} $RustInstallDir != ""
      ClearErrors
      CopyFiles /SILENT "$RustInstallDir\uninstall.exe" "$PLUGINSDIR\qingcode-rust-uninstall.exe"
      ${IfNot} ${Errors}
        ExecWait '"$PLUGINSDIR\qingcode-rust-uninstall.exe" /S _?=$RustInstallDir' $0
      ${EndIf}
      ${If} ${Errors}
      ${OrIf} $0 != 0
      ${OrIf} ${FileExists} "$RustInstallDir\qingcode.exe"
        !insertmacro QingInstallError "$(qingRustUninstallFailed)"
        SetErrorLevel 2
        Quit
      ${EndIf}
      ; 目录页会给不含产品名的路径补一层目录。迁移时沿用 Rust 的原路径。
      ${If} $hasPerUserInstallation == "0"
      ${AndIf} $hasPerMachineInstallation == "0"
      ${AndIf} $INSTDIR == "$RustInstallDir\${APP_FILENAME}"
        Call QingUseRustInstallDir
        StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${EndIf}
    ${EndIf}
    ${If} $QingUpdateWindow == "1"
      !insertmacro QnUpdateKeepTotalProgress
    ${EndIf}
  !macroend

  !macro customInstall
    ${If} $QingUpdateWindow == "1"
      ; 模板只在静默安装后自动启动，这里自行打开新版。先隐藏窗口，新版才能到前台。
      StrCpy $launchLink $appExe
      !insertmacro QnUpdateComplete
      Sleep 300
      HideWindow
      Call StartApp
      !insertmacro quitSuccess
    ${ElseIf} ${Silent}
    ${AndIf} ${isUpdated}
    ${AndIf} ${isForceRun}
      ; 保留 NSIS 的普通用户启动方式，直接打开本次安装的程序。
      StrCpy $launchLink $appExe
    ${EndIf}
  !macroend
!endif
