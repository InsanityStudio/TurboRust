# electron-builder generates temporary files then tells NSIS to generate the
# installer. These files will have unreliable modification times which NSIS
# will save by default, resulting in the installer changing each time it is
# generated. We disable that so that to improve reproducibility.
SetDateSave off

!include nsDialogs.nsh
!include LogicLib.nsh

!ifndef BUILD_UNINSTALLER
  ; Stream files directly from the installer into $INSTDIR instead of extracting
  ; app-64.7z + 7z-out (~480 MB) into $PLUGINSDIR on C:\Users\...\AppData\Local\Temp.
  ; This allows installing/upgrading to another drive (e.g. D:\) even when C: is low on space.
  !ifndef APP_BUILD_DIR
    !define APP_BUILD_DIR "${PROJECT_DIR}/dist/win-unpacked"
  !endif

  Var /GLOBAL TR_OptionsDialog
  Var /GLOBAL TR_DesktopShortcutCheckbox
  Var /GLOBAL TR_CreateDesktopShortcut

  !macro customPageAfterChangeDir
    Page custom trOptionsPageCreate trOptionsPageLeave

    Function trOptionsPageCreate
      !insertmacro MUI_HEADER_TEXT "Additional Options" "Choose optional shortcuts for ${PRODUCT_NAME}."
      nsDialogs::Create 1018
      Pop $TR_OptionsDialog
      ${If} $TR_OptionsDialog == error
        Abort
      ${EndIf}

      ; Default to checked on fresh install; preserve previous choice on upgrade
      StrCpy $TR_CreateDesktopShortcut "1"
      ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "CreateDesktopShortcut"
      ${If} $0 == "0"
        StrCpy $TR_CreateDesktopShortcut "0"
      ${EndIf}

      ${NSD_CreateCheckbox} 0 12u 100% 12u "Create a Desktop shortcut for ${PRODUCT_NAME}"
      Pop $TR_DesktopShortcutCheckbox
      ${If} $TR_CreateDesktopShortcut == "1"
        ${NSD_Check} $TR_DesktopShortcutCheckbox
      ${EndIf}

      nsDialogs::Show
    FunctionEnd

    Function trOptionsPageLeave
      ${NSD_GetState} $TR_DesktopShortcutCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $TR_CreateDesktopShortcut "1"
      ${Else}
        StrCpy $TR_CreateDesktopShortcut "0"
      ${EndIf}
    FunctionEnd
  !macroend

  !macro customInstall
    ; If silent / auto-update skipped the page, default to saved preference (or "1")
    ${If} $TR_CreateDesktopShortcut == ""
      StrCpy $TR_CreateDesktopShortcut "1"
      ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "CreateDesktopShortcut"
      ${If} $0 == "0"
        StrCpy $TR_CreateDesktopShortcut "0"
      ${EndIf}
    ${EndIf}

    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "CreateDesktopShortcut" "$TR_CreateDesktopShortcut"
    ${If} $TR_CreateDesktopShortcut == "1"
      CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${Else}
      Delete "$newDesktopLink"
      System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
    ${EndIf}
  !macroend
!else
  !macro customRemoveFiles
    ; Delete installed files in place instead of renaming them into $PLUGINSDIR\old-install
    ; on C:, which fails across drives (e.g. D:\ -> C:\) or when C: is low on free space.
    SetOutPath $TEMP
    RMDir /r $INSTDIR
  !macroend

  !macro customUnInstall
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  !macroend
!endif
