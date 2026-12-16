Unicode true
!include MUI2.nsh
!include LogicLib.nsh
Name "TernTTY"
!ifndef VERSION
!define VERSION "0.6.1"
!endif
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TernTTY"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\TernTTY"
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
!define MUI_FINISHPAGE_RUN "$INSTDIR\TernTTY.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
!macro checkRunning
!ifndef LAYOUT_TEST
 System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\app.ssh-as.desktop") p.r0'
 ${If} $0 != 0
  System::Call 'kernel32::CloseHandle(p r0)'
  MessageBox MB_OK|MB_ICONEXCLAMATION "请先保存工作并从托盘退出 TernTTY，再继续操作。" /SD IDOK
  Abort
 ${EndIf}
!endif
!macroend
Section
 !insertmacro checkRunning
 SetOutPath "$INSTDIR"
 File /oname=TernTTY.exe "..\target\release\terntty.exe"
 File "..\target\release\WebView2Loader.dll"
 File "..\README.md"
 File "..\LICENSE"
 File "..\NOTICE"
 SetOutPath "$INSTDIR\extensions"
 File "..\extensions\*.tern"
 File "..\extensions\*.json"
 File "..\extensions\README.md"
 SetOutPath "$INSTDIR"
 WriteUninstaller "$INSTDIR\Uninstall.exe"
 !ifndef LAYOUT_TEST
 CreateShortcut "$SMPROGRAMS\TernTTY.lnk" "$INSTDIR\TernTTY.exe"
 CreateShortcut "$DESKTOP\TernTTY.lnk" "$INSTDIR\TernTTY.exe"
 WriteRegStr HKCU "${UNKEY}" "DisplayName" "TernTTY"
 WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
 WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\TernTTY.exe"
 WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
 WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
 WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
 WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
 !endif
SectionEnd
Section "Uninstall"
 !insertmacro checkRunning
 !ifndef LAYOUT_TEST
 Delete "$DESKTOP\TernTTY.lnk"
 Delete "$SMPROGRAMS\TernTTY.lnk"
 DeleteRegKey HKCU "${UNKEY}"
 ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "TernTTY"
 ${If} $0 == '"$INSTDIR\TernTTY.exe" --background'
 DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "TernTTY"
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
