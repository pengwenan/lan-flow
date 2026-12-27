!include MUI2.nsh

!ifndef VERSION
  !error "Pass /DVERSION=x.y.z to makensis"
!endif
!ifndef SOURCE
  !define SOURCE "..\.build\publish-stage\lan-flow"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\dist\publish\lan-flow-${VERSION}-setup.exe"
!endif

Name "LAN Flow ${VERSION}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\LAN Flow"
InstallDirRegKey HKCU "Software\LAN Flow" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show
BrandingText "LAN Flow"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\lan-flow.exe"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LAN Flow"

Section "LAN Flow" SEC_MAIN
  SectionIn RO
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${SOURCE}\*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortCut "$SMPROGRAMS\LAN Flow\LAN Flow.lnk" "$INSTDIR\lan-flow.exe"
  CreateShortCut "$SMPROGRAMS\LAN Flow\Uninstall LAN Flow.lnk" "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "Software\LAN Flow" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "LAN Flow"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "LAN Flow"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\lan-flow.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Section "Desktop shortcut" SEC_DESKTOP
  SetShellVarContext current
  CreateShortCut "$DESKTOP\LAN Flow.lnk" "$INSTDIR\lan-flow.exe"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\LAN Flow\LAN Flow.lnk"
  Delete "$SMPROGRAMS\LAN Flow\Uninstall LAN Flow.lnk"
  RmDir "$SMPROGRAMS\LAN Flow"
  Delete "$DESKTOP\LAN Flow.lnk"
  RmDir /r "$INSTDIR"

  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "Software\LAN Flow"
SectionEnd
