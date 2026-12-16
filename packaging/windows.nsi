Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include nsDialogs.nsh
Name "TernTTY"
!ifndef VERSION
!define VERSION "0.7.0"
!endif
!ifdef LAYOUT_TEST
!define UNKEY "Software\TernTTY\InstallerLayoutTest"
!else
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TernTTY"
!endif
!ifdef LAYOUT_TEST
!define RUNKEY "${UNKEY}"
!define DESKLINK "$INSTDIR\Desktop.lnk"
!define MENULINK "$INSTDIR\Menu.lnk"
!else
!define RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define DESKLINK "$DESKTOP\TernTTY.lnk"
!define MENULINK "$SMPROGRAMS\TernTTY.lnk"
!endif
Var DesktopChoice
Var StartupChoice
Var DesktopBox
Var StartupBox
Var CanRegister
Var Rollback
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
!ifdef LAYOUT_TEST
OutFile "..\target\layout-test.exe"
!else
OutFile "..\release\TernTTY-${VERSION}-Windows-x64-Setup.exe"
!endif
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TEXT "安装程序会沿用上次的安装目录。点击安装后，正在运行的安装版会自动退出，并断开其中的 SSH 会话。请先保存未完成的工作。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\TernTTY.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
Page custom OptionsShow OptionsLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
 ReadRegStr $PreviousDir HKCU "${UNKEY}" "InstallLocation"
 StrCpy $DesktopChoice 1
 ${If} $PreviousDir != ""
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
FunctionEnd

Function OptionsShow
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

; Only stop copies from this user's install locations and Windows session.
; Use the same handle for image verification, termination and waiting.
Function StopInstalledCopies
 System::Call 'kernel32::GetCurrentProcessId() i.r8'
 System::Call 'kernel32::ProcessIdToSessionId(i r8, *i .r9) i.r8'
 StrCmp $8 0 failed
 System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p.r0'
 StrCmp $0 -1 failed
 ; Unicode NSIS uses the Win32 PROCESSENTRY32W layout, including on x64.
 System::Alloc 556
 Pop $1
 System::Call '*$1(i 556)'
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
 StrCmp $7 $9 0 next
 System::Call 'kernel32::OpenProcess(i 0x101001, i 0, i r2) p.r4'
 StrCmp $4 0 next
 System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w .r5, *i ${NSIS_MAX_STRLEN}) i.r8'
 StrCmp $8 0 close
 StrCmp $5 "$INSTDIR\TernTTY.exe" stop
 StrCmp $PreviousDir "" close
 StrCmp $5 "$PreviousDir\TernTTY.exe" 0 close
 IfFileExists "$PreviousDir\portable-data\*.*" close
 stop:
 System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\TernTTY.Work.$2") p.r6'
 ${If} $6 != 0
  System::Call 'kernel32::CloseHandle(p r6)'
  System::Call 'kernel32::CloseHandle(p r4)'
  System::Free $1
  System::Call 'kernel32::CloseHandle(p r0)'
  MessageBox MB_OK|MB_ICONEXCLAMATION "有未保存的文档或传输任务，请处理后再安装。" /SD IDOK
  SetErrorLevel 3
  Abort
 ${EndIf}
 DetailPrint "正在关闭 $5"
 System::Call 'kernel32::TerminateProcess(p r4, i 0)'
 System::Call 'kernel32::WaitForSingleObject(p r4, i 10000) i.r8'
 StrCmp $8 0 stopped
 System::Call 'kernel32::CloseHandle(p r4)'
 System::Free $1
 System::Call 'kernel32::CloseHandle(p r0)'
 Goto failed
 stopped:
 Call CloseRemainingSsh
 close:
 System::Call 'kernel32::CloseHandle(p r4)'
 Goto next
 done:
 System::Free $1
 System::Call 'kernel32::CloseHandle(p r0)'
 Return
 failed:
 MessageBox MB_OK|MB_ICONSTOP "无法关闭正在运行的 TernTTY，安装未继续。" /SD IDOK
 SetErrorLevel 2
 Abort
FunctionEnd
!macro checkRunning
!ifndef LAYOUT_TEST
 System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\app.ssh-as.desktop") p.r0'
 ${If} $0 != 0
  System::Call 'kernel32::CloseHandle(p r0)'
  MessageBox MB_OK|MB_ICONEXCLAMATION "其他目录或权限下的 TernTTY 仍在运行，请先退出该实例。" /SD IDOK
  SetErrorLevel 2
  Abort
 ${EndIf}
!endif
!macroend
Section
 IfFileExists "$INSTDIR\portable-data\*.*" 0 +4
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
 File /oname=next.exe "..\target\release\terntty.exe"
 File /oname=next.dll "..\target\release\WebView2Loader.dll"
 IfErrors stagingFailed
 IfFileExists "$Rollback\next.exe" 0 stagingFailed
 IfFileExists "$Rollback\next.dll" 0 stagingFailed
 !ifdef LAYOUT_TEST
 ${GetParameters} $0
 ${GetOptions} $0 "/FAILSTAGE" $1
 IfErrors +2
 Goto stagingFailed
 !endif
 SetOutPath "$INSTDIR"
 Call StopInstalledCopies
 !insertmacro checkRunning
 ClearErrors
 IfFileExists "$INSTDIR\TernTTY.exe" 0 +2
 Rename "$INSTDIR\TernTTY.exe" "$Rollback\old.exe"
 IfErrors stagingFailed
 IfFileExists "$INSTDIR\WebView2Loader.dll" 0 +2
 Rename "$INSTDIR\WebView2Loader.dll" "$Rollback\old.dll"
 IfErrors restore
 !ifdef LAYOUT_TEST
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
 File "..\extensions\*.tern"
 File "..\extensions\*.json"
 File "..\extensions\README.md"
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
 !ifndef LAYOUT_TEST
 ${GetParameters} $0
 ClearErrors
 ${GetOptions} $0 "/UPDATE" $1
 IfErrors +2
 Exec '"$INSTDIR\TernTTY.exe"'
 !endif
 Goto installed
 restore:
 IfFileExists "$Rollback\old.exe" 0 +2
 Rename "$Rollback\old.exe" "$INSTDIR\TernTTY.exe"
 IfFileExists "$Rollback\old.dll" 0 +3
 Delete "$INSTDIR\WebView2Loader.dll"
 Rename "$Rollback\old.dll" "$INSTDIR\WebView2Loader.dll"
 stagingFailed:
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
 Delete "$DESKTOP\TernTTY.lnk"
 Delete "$SMPROGRAMS\TernTTY.lnk"
 DeleteRegKey HKCU "${UNKEY}"
 ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "TernTTY"
 ${If} $0 == '"$INSTDIR\TernTTY.exe" --background'
 DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "TernTTY"
 ${EndIf}
 ${EndIf}
 !endif
 Delete "$INSTDIR\TernTTY.exe"
 Delete "$INSTDIR\WebView2Loader.dll"
 Delete "$INSTDIR\README.md"
 Delete "$INSTDIR\LICENSE"
 Delete "$INSTDIR\NOTICE"
 Delete "$INSTDIR\Uninstall.exe"
 Delete "$INSTDIR\extensions\index.json"
 Delete "$INSTDIR\extensions\logs.tern"
 Delete "$INSTDIR\extensions\clam.tern"
 Delete "$INSTDIR\extensions\overview.tern"
 Delete "$INSTDIR\extensions\docker.tern"
 Delete "$INSTDIR\extensions\utc.json"
 Delete "$INSTDIR\extensions\uptime.json"
 Delete "$INSTDIR\extensions\sakura.json"
 Delete "$INSTDIR\extensions\README.md"
 RMDir "$INSTDIR\extensions"
 RMDir "$INSTDIR"
SectionEnd
