Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include nsDialogs.nsh
Name "TernTTY"
!ifndef VERSION
!define VERSION "0.7.1"
!endif
!ifndef UNKEY
!ifdef LAYOUT_TEST
!define UNKEY "Software\TernTTY\InstallerLayoutTest"
!else
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TernTTY"
!endif
!endif
!ifdef LAYOUT_TEST
!define RUNKEY "${UNKEY}"
!define DESKLINK "$INSTDIR\Desktop.lnk"
!define MENULINK "$INSTDIR\Menu.lnk"
!else
!ifndef RUNKEY
!define RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
!endif
!ifndef DESKLINK
!define DESKLINK "$DESKTOP\TernTTY.lnk"
!endif
!ifndef MENULINK
!define MENULINK "$SMPROGRAMS\TernTTY.lnk"
!endif
!endif
!ifndef APP_MUTEX
!define APP_MUTEX "Local\app.ssh-as.desktop"
!endif
!ifndef SOURCE_EXE
!define SOURCE_EXE "..\target\release\terntty.exe"
!endif
!ifndef SOURCE_DLL
!define SOURCE_DLL "..\target\release\WebView2Loader.dll"
!endif
!macro bundledExtensions action
 !insertmacro ${action} "index.json"
 !insertmacro ${action} "logs.tern"
 !insertmacro ${action} "clam.tern"
 !insertmacro ${action} "overview.tern"
 !insertmacro ${action} "docker.tern"
 !insertmacro ${action} "utc.json"
 !insertmacro ${action} "uptime.json"
 !insertmacro ${action} "sakura.json"
 !insertmacro ${action} "README.md"
!macroend
!macro installExtension name
 File "..\extensions\${name}"
!macroend
!macro uninstallExtension name
 Delete "$INSTDIR\extensions\${name}"
!macroend
!ifdef LAYOUT_TEST
!define TEST_HOOKS
!endif
Var DesktopChoice
Var StartupChoice
Var DesktopBox
Var StartupBox
Var CanRegister
Var Rollback
Var ExistingInstall
Var IsUpgrade
Var WasRunning
Var PrevBackground
Var RelaunchAfter
Var RelaunchArgs
Var SkipWizardPages
Var CheckWorkOnly
RequestExecutionLevel user
!ifdef LAYOUT_TEST
InstallDir "$TEMP\TernTTY-Layout-Test"
!else
InstallDir "$LOCALAPPDATA\Programs\TernTTY"
!endif
InstallDirRegKey HKCU "${UNKEY}" "InstallLocation"
Var PreviousDir
SetCompressor /SOLID lzma
Icon "..\icons\icon.ico"
UninstallIcon "..\icons\icon.ico"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "TernTTY"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "TernTTY Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "TernTTY Contributors"
!ifdef TEST_OUTFILE
OutFile "${TEST_OUTFILE}"
!else ifdef LAYOUT_TEST
OutFile "..\target\layout-test.exe"
!else
OutFile "..\release\TernTTY-${VERSION}-Windows-x64-Setup.exe"
!endif
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TEXT "安装程序会沿用上次的安装目录。点击安装后，正在运行的安装版会自动退出，并断开其中的 SSH 会话。请先保存未完成的工作。"
!define MUI_PAGE_CUSTOMFUNCTION_PRE WelcomePre
!define MUI_PAGE_CUSTOMFUNCTION_SHOW WelcomeShow
!define MUI_FINISHPAGE_RUN "$INSTDIR\TernTTY.exe"
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPre
!insertmacro MUI_PAGE_DIRECTORY
Page custom OptionsShow OptionsLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE InstFilesPre
!insertmacro MUI_PAGE_INSTFILES
!define MUI_PAGE_CUSTOMFUNCTION_PRE FinishPre
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; Matches the exact " --background " token (ignoring trailing whitespace).
Function HasBackgroundFlag
 StrCpy $R4 $9 1 -1
 ${If} $R4 != " "
  StrCpy $9 "$9 "
 ${EndIf}
 ClearErrors
 ${WordFind} " $9 " " --background " "E+1" $R3
 ${If} ${Errors}
  Push 0
 ${Else}
  Push 1
 ${EndIf}
FunctionEnd


; NSIS consumes /D= and removes it from $CMDLINE before script code runs, so
; ${GetOptions} cannot detect it. Check the raw Win32 command line instead.
Function HasExplicitDirArg
 System::Call 'kernel32::GetCommandLineW() w.r0'
 StrCpy $1 0
 loop_d:
  StrCpy $2 $0 3 $1
  StrCmp $2 "" notfound
  StrCmp $2 "/D=" found
  IntOp $1 $1 + 1
  Goto loop_d
 found:
  Push 1
  Return
 notfound:
  Push 0
FunctionEnd

Function .onInit
 StrCpy $ExistingInstall 0
 StrCpy $IsUpgrade 0
 StrCpy $WasRunning 0
 StrCpy $PrevBackground 0
 StrCpy $RelaunchAfter 0
 StrCpy $RelaunchArgs ""
 StrCpy $Rollback ""
 ReadRegStr $PreviousDir HKCU "${UNKEY}" "InstallLocation"
 StrCpy $DesktopChoice 1
 ${If} $PreviousDir != ""
  StrCpy $ExistingInstall 1
  Call HasExplicitDirArg
  Pop $R6
  ${If} $R6 == 0
   StrCpy $INSTDIR $PreviousDir
  ${EndIf}
  IfFileExists "$PreviousDir\TernTTY.exe" 0 +2
  StrCpy $IsUpgrade 1
  IfFileExists "${DESKLINK}" +2
  StrCpy $DesktopChoice 0
 ${EndIf}
 StrCpy $StartupChoice 0
 StrCpy $CanRegister 1
 ReadRegStr $0 HKCU "${RUNKEY}" "TernTTY"
 ${If} $0 != ""
  ${If} $0 == '"$PreviousDir\TernTTY.exe" --background'
  ${OrIf} $0 == '"$INSTDIR\TernTTY.exe" --background'
   StrCpy $StartupChoice 1
  ${Else}
   StrCpy $CanRegister 0
  ${EndIf}
 ${EndIf}
 ${GetParameters} $0
 ${GetOptions} $0 "/DESKTOP=" $1
 ${If} $1 == "0"
 ${OrIf} $1 == "1"
  StrCpy $DesktopChoice $1
 ${EndIf}
 ${GetOptions} $0 "/AUTOSTART=" $1
 ${If} $1 == "0"
 ${OrIf} $1 == "1"
  StrCpy $StartupChoice $1
 ${EndIf}
 ClearErrors
 ${GetOptions} $0 "/UPDATE" $1
 ${IfNot} ${Errors}
  StrCpy $RelaunchAfter 1
 ${EndIf}
 StrCpy $SkipWizardPages 0
 ${If} $ExistingInstall == 1
  StrCpy $SkipWizardPages 1
  Call HasExplicitDirArg
  Pop $R6
  ${If} $R6 == 1
   StrCpy $SkipWizardPages 0
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/DESKTOP=" $1
  ${IfNot} ${Errors}
   StrCpy $SkipWizardPages 0
  ${EndIf}
  ClearErrors
  ${GetOptions} $0 "/AUTOSTART=" $1
  ${IfNot} ${Errors}
   StrCpy $SkipWizardPages 0
  ${EndIf}
 ${EndIf}
FunctionEnd

; Interactive in-place upgrades go straight from the one-line welcome prompt
; to the progress page. Explicit /D= or /DESKTOP= /AUTOSTART= overrides or a
; fresh install still walk through directory and shortcut options.
Function DirectoryPre
 ${If} $SkipWizardPages == 1
  StrCpy $INSTDIR $PreviousDir
  Abort
 ${EndIf}
FunctionEnd

Function InstFilesPre
 ${If} $ExistingInstall == 1
 ${AndIfNot} ${Silent}
  SetAutoClose true
 ${EndIf}
FunctionEnd

Function FinishPre
 ${If} $RelaunchAfter == 1
  Abort
 ${EndIf}
 ${If} $SkipWizardPages == 1
  Abort
 ${EndIf}
FunctionEnd

Function WelcomePre
 ${If} $SkipWizardPages == 1
  Abort
 ${EndIf}
FunctionEnd

Function WelcomeShow
 ${If} $ExistingInstall == 1
  ${NSD_SetText} $mui.WelcomePage.Text "将原地升级现有安装（$INSTDIR），保留快捷方式与开机自启设置。点击安装后，正在运行的安装版会自动退出，并断开其中的 SSH 会话，请先保存未完成的工作。"
 ${EndIf}
FunctionEnd

Function OptionsShow
 ${If} $SkipWizardPages == 1
  Abort
 ${EndIf}
 !insertmacro MUI_HEADER_TEXT "快捷方式与启动" "升级时沿用现有选择。"
 nsDialogs::Create 1018
 Pop $0
 ${If} $0 == error
  Abort
 ${EndIf}
 ${NSD_CreateCheckbox} 0 5u 100% 14u "创建桌面快捷方式"
 Pop $DesktopBox
 ${NSD_SetState} $DesktopBox $DesktopChoice
 ${NSD_CreateCheckbox} 0 30u 100% 14u "登录 Windows 时在后台启动 TernTTY"
 Pop $StartupBox
 ${NSD_SetState} $StartupBox $StartupChoice
 ${If} $CanRegister == 0
  EnableWindow $StartupBox 0
  ${NSD_CreateLabel} 0 49u 100% 16u "检测到其他位置的同名启动项，将保留原设置。"
  Pop $0
 ${EndIf}
 ${NSD_CreateLabel} 0 74u 100% 32u "开始菜单中始终保留启动入口。MCP 服务是否自动启动由应用设置独立控制。"
 Pop $0
FunctionEnd
Function OptionsLeave
 ${If} $SkipWizardPages == 1
  Return
 ${EndIf}
 ${NSD_GetState} $DesktopBox $DesktopChoice
 ${NSD_GetState} $StartupBox $StartupChoice
FunctionEnd

; $4 is the verified, exited app handle and $2 is its PID. Only reap direct
; ssh.exe children born during that process's lifetime (PIDs may be reused).
Function CloseRemainingSsh
 System::Call 'kernel32::GetProcessTimes(p r4, *l .R0, *l .R1, *l, *l) i.r8'
 StrCmp $8 0 finish
 System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.R2'
 StrCmp $R2 -1 finish
 System::Call 'kernel32::Process32FirstW(p R2, p r1) i.r8'
 Goto inspectChild
 nextChild:
 System::Call 'kernel32::Process32NextW(p R2, p r1) i.r8'
 inspectChild:
 StrCmp $8 0 cleanup
 System::Call '*$1(i, i, i .R3, i, i, i, i .R4, i, i, &w260 .R5)'
 StrCmp $R4 $2 0 nextChild
 StrCmp $R5 "ssh.exe" 0 nextChild
 System::Call 'kernel32::OpenProcess(i 0x101001, i 0, i R3) p.R6'
 StrCmp $R6 0 nextChild
 System::Call 'kernel32::GetProcessTimes(p R6, *l .R7, *l, *l, *l) i.r8'
 StrCmp $8 0 releaseChild
 System::Int64Op $R7 < $R0
 Pop $8
 StrCmp $8 0 0 releaseChild
 System::Int64Op $R7 > $R1
 Pop $8
 StrCmp $8 0 0 releaseChild
 System::Call 'kernel32::WaitForSingleObject(p R6, i 250) i.r8'
 StrCmp $8 258 0 releaseChild
 System::Call 'kernel32::TerminateProcess(p R6, i 0)'
 releaseChild:
 System::Call 'kernel32::CloseHandle(p R6)'
 Goto nextChild
 cleanup:
 System::Call 'kernel32::CloseHandle(p R2)'
 finish:
FunctionEnd

; Reads the command line of an open process handle (pushed on stack) into $9.
; ProcessCommandLineInformation (60) from this 32-bit installer returns a 32-bit
; UNICODE_STRING header (length at +0, 4-byte Buffer pointer at +4) followed
; inline by the UTF-16 text at offset +8.
Function GetProcessCmdLine
 StrCpy $9 ""
 Pop $R1
 System::Alloc 2048
 Pop $R0
 System::Call "ntdll::NtQueryInformationProcess(p $R1, i 60, p $R0, i 2048, p 0) i.r8"
 ${If} $8 == 0
  System::Call "*$R0(&i2 .R4)"
  ${If} $R4 > 0
  ${AndIf} $R4 <= 2032
   IntOp $R1 $R0 + 8
   System::Call "*$R1(&w1024 .R6)"
   StrCpy $9 $R6
  ${EndIf}
 ${EndIf}
 System::Free $R0
FunctionEnd

Function LaunchUpdatedApp
 ${If} $RelaunchAfter != 1
  Return
 ${EndIf}
 ${If} $RelaunchArgs != ""
  Exec '"$INSTDIR\TernTTY.exe" $RelaunchArgs'
 ${Else}
  Exec '"$INSTDIR\TernTTY.exe"'
 ${EndIf}
FunctionEnd

; A named Work mutex exists only while the app has work pending.
; Treat access denied as busy too, since the mutex exists.
!macro checkUpgradeWork
 System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\TernTTY.Work.$2") p.r6 ?e'
 Pop $8
 ${If} $6 != 0
  System::Call 'kernel32::CloseHandle(p r6)'
  Goto busy
 ${ElseIf} $8 == 5
  Goto busy
 ${ElseIf} $8 != 2
  Goto closeFailed
 ${EndIf}
!macroend

; Only stop copies from this user's install locations and Windows session.
; Use the same handle for image verification, termination and waiting.
Function StopInstalledCopies
 System::Store "s"
 System::Call 'kernel32::GetCurrentProcessId() i.r8'
 System::Call 'kernel32::ProcessIdToSessionId(i r8, *i .R9) i.r8'
 StrCmp $8 0 failed
 System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r0'
 StrCmp $0 -1 failed
 ; Unicode NSIS uses the Win32 PROCESSENTRY32W layout, including on x64.
 System::Alloc 556
 Pop $1
 System::Call '*$1(i 556)'
 StrCpy $CheckWorkOnly 1
 first:
 System::Call 'kernel32::Process32FirstW(p r0, p r1) i.r8'
 Goto inspect
 next:
 System::Call 'kernel32::Process32NextW(p r0, p r1) i.r8'
 inspect:
 StrCmp $8 0 done
 System::Call '*$1(i, i, i .r2, i, i, i, i, i, i, &w260 .r3)'
 StrCmp $3 "TernTTY.exe" 0 next
 System::Call 'kernel32::ProcessIdToSessionId(i r2, *i .r7) i.r8'
 StrCmp $8 0 next
 StrCmp $7 $R9 0 next
 System::Call 'kernel32::OpenProcess(i 0x101001, i 0, i r2) p.r4'
 StrCmp $4 0 next
 System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w .r5, *i ${NSIS_MAX_STRLEN}) i.r8'
 StrCmp $8 0 close
 StrCmp $5 "$INSTDIR\TernTTY.exe" stop
 StrCmp $PreviousDir "" close
 StrCmp $5 "$PreviousDir\TernTTY.exe" 0 close
 IfFileExists "$PreviousDir\portable-data" close
 stop:
 StrCpy $R8 0
 !insertmacro checkUpgradeWork
 StrCmp $CheckWorkOnly 1 close
 StrCpy $WasRunning 1
 StrCpy $RelaunchAfter 1
 StrCpy $RelaunchArgs ""
 Push $4
 Call GetProcessCmdLine
 DetailPrint "原进程命令行: $9"
 StrCmp $9 "" checkStartupForRelaunch
 Call HasBackgroundFlag
 Pop $R3
 ${If} $R3 == 1
  StrCpy $PrevBackground 1
  StrCpy $RelaunchArgs "--background"
 ${EndIf}
 Goto relaunchChecked
 checkStartupForRelaunch:
 ReadRegStr $6 HKCU "${RUNKEY}" "TernTTY"
 ${If} $6 == '"$INSTDIR\TernTTY.exe" --background'
  StrCpy $PrevBackground 1
  StrCpy $RelaunchArgs "--background"
 ${ElseIf} $PreviousDir != ""
  ${If} $6 == '"$PreviousDir\TernTTY.exe" --background'
   StrCpy $PrevBackground 1
   StrCpy $RelaunchArgs "--background"
  ${EndIf}
 ${EndIf}
 relaunchChecked:
 DetailPrint "正在关闭 $5"
 System::Call 'kernel32::CreateEventW(p 0, i 1, i 1, w "Local\TernTTY.Upgrade.$2") p.R8'
 StrCmp $R8 0 closeFailed
 System::Call 'kernel32::SetEvent(p R8) i.r8'
 StrCmp $8 0 closeFailed

 ; The title identifies the main window. PID checks exclude unrelated windows,
 ; including a second window with the same title. Hidden windows are included.
 StrCpy $3 0
 findWindow:
 System::Call 'user32::FindWindowExW(p 0, p r3, p 0, w "TernTTY") p.r3'
 StrCmp $3 0 waitGracefully
 System::Call 'user32::GetWindowThreadProcessId(p r3, *i .r6) i.r8'
 StrCmp $8 0 findWindow
 StrCmp $6 $2 0 findWindow
 !insertmacro checkUpgradeWork
 System::Call 'user32::GetWindowThreadProcessId(p r3, *i .r6) i.r8'
 StrCmp $8 0 waitGracefully
 StrCmp $6 $2 0 waitGracefully
 System::Call 'user32::PostMessageW(p r3, i 0x0010, p 0, p 0)'

 waitGracefully:
 StrCpy $7 30
 waitSlice:
 System::Call 'kernel32::WaitForSingleObject(p r4, i 100) i.r8'
 StrCmp $8 0 stopped
 StrCmp $8 258 0 closeFailed
 !insertmacro checkUpgradeWork
 IntOp $7 $7 - 1
 StrCmp $7 0 0 waitSlice

 ; A timed-out old or unresponsive app can be stopped only after revalidation.
 System::Call 'kernel32::GetProcessId(p r4) i.r6'
 StrCmp $6 $2 0 closeFailed
 System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w .r6, *i ${NSIS_MAX_STRLEN}) i.r8'
 StrCmp $8 0 checkExited
 StrCmp $6 $5 0 closeFailed
 StrCmp $6 "$INSTDIR\TernTTY.exe" validateInstallDir
 StrCmp $6 "$PreviousDir\TernTTY.exe" 0 closeFailed
 IfFileExists "$PreviousDir\portable-data" closeFailed safeToStop
 validateInstallDir:
 IfFileExists "$INSTDIR\portable-data" closeFailed
 safeToStop:
 !insertmacro checkUpgradeWork
 System::Call 'kernel32::TerminateProcess(p r4, i 0) i.r8'
 StrCmp $8 0 checkExited
 System::Call 'kernel32::WaitForSingleObject(p r4, i 10000) i.r8'
 StrCmp $8 0 stopped closeFailed
 checkExited:
 System::Call 'kernel32::WaitForSingleObject(p r4, i 0) i.r8'
 StrCmp $8 0 stopped closeFailed
 stopped:
 System::Call 'kernel32::CloseHandle(p R8)'
 Call CloseRemainingSsh
 close:
 System::Call 'kernel32::CloseHandle(p r4)'
 Goto next
 done:
 ${If} $CheckWorkOnly == 1
  StrCpy $CheckWorkOnly 0
  Goto first
 ${EndIf}
 System::Free $1
 System::Call 'kernel32::CloseHandle(p r0)'
 System::Store "l"
 Return
 busy:
 StrCpy $R7 3
 Goto releaseFailed
 closeFailed:
 StrCpy $R7 2
 releaseFailed:
 ${If} $R8 != 0
  System::Call 'kernel32::CloseHandle(p R8)'
 ${EndIf}
 System::Call 'kernel32::CloseHandle(p r4)'
 System::Free $1
 System::Call 'kernel32::CloseHandle(p r0)'
 StrCmp $R7 2 failed
 System::Store "l"
 MessageBox MB_OK|MB_ICONEXCLAMATION "有未保存的文档或传输任务，请处理后再安装。" /SD IDOK
 SetErrorLevel 3
 Abort
 failed:
 System::Store "l"
 MessageBox MB_OK|MB_ICONSTOP "无法关闭正在运行的 TernTTY，安装未继续。" /SD IDOK
 SetErrorLevel 2
 Abort
FunctionEnd
!macro checkRunning
!ifndef LAYOUT_TEST
 System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "${APP_MUTEX}") p.r0'
 ${If} $0 != 0
  System::Call 'kernel32::CloseHandle(p r0)'
  MessageBox MB_OK|MB_ICONEXCLAMATION "其他目录或权限下的 TernTTY 仍在运行，请先退出该实例。" /SD IDOK
  SetErrorLevel 2
  Abort
 ${EndIf}
!endif
!macroend
Section
 ClearErrors
 ${GetParameters} $0
 ${GetOptions} $0 "/UPDATE" $1
 ${IfNot} ${Errors}
  StrCpy $RelaunchAfter 1
 ${EndIf}
 IfFileExists "$INSTDIR\portable-data" 0 +4
 MessageBox MB_OK|MB_ICONSTOP "此目录包含绿色版，请另选安装目录。" /SD IDOK
 SetErrorLevel 2
 Abort
 ReadRegStr $PreviousDir HKCU "${UNKEY}" "InstallLocation"
 ClearErrors
 SetOutPath "$INSTDIR"
 IfErrors stagingFailed
 GetTempFileName $Rollback "$INSTDIR"
 IfErrors stagingFailed
 Delete "$Rollback"
 IfErrors stagingFailed
 CreateDirectory "$Rollback"
 IfErrors stagingFailed
 SetOutPath "$Rollback"
 IfErrors stagingFailed
 SetOverwrite try
 File /oname=next.exe "${SOURCE_EXE}"
 File /oname=next.dll "${SOURCE_DLL}"
 IfErrors stagingFailed
 IfFileExists "$Rollback\next.exe" 0 stagingFailed
 IfFileExists "$Rollback\next.dll" 0 stagingFailed
 !ifdef TEST_HOOKS
 ${GetParameters} $0
 ${GetOptions} $0 "/FAILSTAGE" $1
 IfErrors +2
 Goto stagingFailed
 !endif
 SetOutPath "$INSTDIR"
 StrCpy $IsUpgrade 0
 IfFileExists "$INSTDIR\TernTTY.exe" 0 +2
 StrCpy $IsUpgrade 1
 Call StopInstalledCopies
 !insertmacro checkRunning
 ClearErrors
 IfFileExists "$INSTDIR\TernTTY.exe" 0 +2
 Rename "$INSTDIR\TernTTY.exe" "$Rollback\old.exe"
 IfErrors stagingFailed
 IfFileExists "$INSTDIR\WebView2Loader.dll" 0 +2
 Rename "$INSTDIR\WebView2Loader.dll" "$Rollback\old.dll"
 IfErrors restore
 !ifdef TEST_HOOKS
 ${GetParameters} $0
 ${GetOptions} $0 "/FAILSWAP" $1
 IfErrors +2
 Goto restore
 ClearErrors
 !endif
 Rename "$Rollback\next.dll" "$INSTDIR\WebView2Loader.dll"
 IfErrors restore
 Rename "$Rollback\next.exe" "$INSTDIR\TernTTY.exe"
 IfErrors restore
 SetOverwrite on
 File "..\README.md"
 File "..\LICENSE"
 File "..\NOTICE"
 SetOutPath "$INSTDIR\extensions"
 !insertmacro bundledExtensions installExtension
 SetOutPath "$INSTDIR"
 WriteUninstaller "$INSTDIR\Uninstall.exe"
 Delete "$Rollback\old.exe"
 Delete "$Rollback\old.dll"
 RMDir "$Rollback"
 ${If} $CanRegister == 1
  ReadRegStr $0 HKCU "${RUNKEY}" "TernTTY"
  ${If} $0 == ""
  ${OrIf} $0 == '"$PreviousDir\TernTTY.exe" --background'
  ${OrIf} $0 == '"$INSTDIR\TernTTY.exe" --background'
  ${If} $StartupChoice == 1
   WriteRegStr HKCU "${RUNKEY}" "TernTTY" '"$INSTDIR\TernTTY.exe" --background'
  ${Else}
   DeleteRegValue HKCU "${RUNKEY}" "TernTTY"
  ${EndIf}
 ${EndIf}
 ${EndIf}
 CreateShortcut "${MENULINK}" "$INSTDIR\TernTTY.exe"
 ${If} $DesktopChoice == 1
  CreateShortcut "${DESKLINK}" "$INSTDIR\TernTTY.exe"
 ${Else}
  Delete "${DESKLINK}"
 ${EndIf}
 WriteRegStr HKCU "${UNKEY}" "DisplayName" "TernTTY"
 WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
 WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\TernTTY.exe"
 WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
 WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
 WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
 WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
 ${GetParameters} $0
 ClearErrors
 ${GetOptions} $0 "/NORUN" $1
 ${If} ${Errors}
  ${If} $IsUpgrade == 1
   StrCpy $RelaunchAfter 1
  ${EndIf}
 ${Else}
  StrCpy $RelaunchAfter 0
 ${EndIf}
 Call LaunchUpdatedApp
 StrCpy $RelaunchAfter 0
 Goto installed
 restore:
 IfFileExists "$Rollback\old.exe" 0 +2
 Rename "$Rollback\old.exe" "$INSTDIR\TernTTY.exe"
 IfFileExists "$Rollback\old.dll" 0 +3
 Delete "$INSTDIR\WebView2Loader.dll"
 Rename "$Rollback\old.dll" "$INSTDIR\WebView2Loader.dll"
 stagingFailed:
 SetOutPath "$TEMP"
 Delete "$Rollback\next.exe"
 Delete "$Rollback\next.dll"
 Delete "$Rollback\old.exe"
 Delete "$Rollback\old.dll"
 RMDir "$Rollback"
 MessageBox MB_OK|MB_ICONSTOP "安装未完成，请检查磁盘空间与目录权限。" /SD IDOK
 SetErrorLevel 4
 Abort
 installed:
SectionEnd
Function .onInstFailed
 StrCmp $Rollback "" 0 +2
 Return
 SetOutPath "$TEMP"
 Delete "$Rollback\next.exe"
 Delete "$Rollback\next.dll"
 RMDir "$Rollback"
FunctionEnd
Section "Uninstall"
 !ifndef LAYOUT_TEST
 ReadRegStr $PreviousDir HKCU "${UNKEY}" "InstallLocation"
 ${If} $PreviousDir == $INSTDIR
 !insertmacro checkRunning
 Delete "${DESKLINK}"
 Delete "${MENULINK}"
 DeleteRegKey HKCU "${UNKEY}"
 ReadRegStr $0 HKCU "${RUNKEY}" "TernTTY"
 ${If} $0 == '"$INSTDIR\TernTTY.exe" --background'
 DeleteRegValue HKCU "${RUNKEY}" "TernTTY"
 ${EndIf}
 ${EndIf}
 !endif
 Delete "$INSTDIR\TernTTY.exe"
 Delete "$INSTDIR\WebView2Loader.dll"
 Delete "$INSTDIR\README.md"
 Delete "$INSTDIR\LICENSE"
 Delete "$INSTDIR\NOTICE"
 Delete "$INSTDIR\Uninstall.exe"
 !insertmacro bundledExtensions uninstallExtension
 RMDir "$INSTDIR\extensions"
 RMDir "$INSTDIR"
SectionEnd
