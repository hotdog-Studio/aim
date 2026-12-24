# AIM's installer and uninstaller step "is the app running", in place of electron-builder's own.
#
# The packager's stock step asks a running program to close once, waits about a second, then ends its whole process tree by force and goes on.
# For AIM that is a hard end in the middle of an import: the database is left mid-write and a copy half done. This step asks the installed program to
# stop the orderly way instead, and goes on only when it is gone:
#
#   AIM.exe --quit     asks the running AIM to quit (it stops the server in order, which lets a running import finish the file it is copying, however long that takes),
#                      waits until no instance is left, and exits with 0 (at once, with 0, when none was running) or with 1 when an instance is still there.
#                      It waits for as long as the running AIM says it is finishing a file (its window then shows which file and offers Quit now), and about 90 seconds otherwise.
#   AIM.exe --quit --bounded
#                      the same, but never longer than about 90 seconds: a silent run (/S), which nobody watches, does not wait without end.
#
# Exit code 0 means go on. Anything else (1, or the program could not be started) tells the person and lets them retry or cancel: nothing here ends a
# process, and no other step of the installer does either (this macro replaces the only one that did). On a first install there is no installed
# program yet, and there is nothing to ask. The packager runs the step in the installer, before it replaces the files, and in the uninstaller, both
# for an uninstall and for the old version's uninstaller that an install over it starts; $INSTDIR is the installed folder in each.
#
# What the person reads. The packager hides the installer's details list while the assisted installer runs (`SetDetailsPrint none` in its installSection.nsh, `ShowInstDetails nevershow` in
# common.nsh), so a plain DetailPrint is never seen: the one status text above the progress bar is the only place, and it holds the last line printed in `textonly` mode. The line (AIM's own, in English,
# in place of the packager's "Closing running AIM...") says both things: AIM is being closed, and if it is finishing a file the installer waits and goes on by itself. The mode is put back (`lastused`) right
# after the line, and the wait runs in `none`: ExecWait prints its own "Execute: ...AIM.exe --quit" in the mode it runs in, and in `textonly` that wrote over the line at once (seen in
# 1.19.25); in `none` it prints nothing and the line stays. The wait sets `none` itself because the interactive uninstaller sets no mode of its own (the default prints to the status text
# too); in the installer the packager's mode is `none` already. When AIM has gone a second line, "AIM is closed.", printed the same way, takes its place, so the status does not still
# say AIM is being closed while the files are replaced. A Retry says the first line again. Every change is a pair, set and put back before the next: `lastused` gives back only the mode before the
# last change, so a second change before it would leave the first one on. The macro runs in the uninstaller too (the packager's uninstaller.nsh): a silent uninstall runs it in `un.onInit`, before any page exists, so the line has
# no place there; the assisted, interactive uninstaller runs it inside its Uninstall section "to show progress", where the line is shown as it is in the installer, which is why it says "setup" and not "installer". The stopping window brought to the front is what the person sees in both. The failure box is AIM's too. A silent run (/S) answers Cancel: it stops with
# exit code 1 and leaves the old version as it was. This script is not compiled or run until the build on Jenkins makes the installer.
#
# The status text says what the installer is doing: in order, "AIM is being closed. ...", "AIM is closed." (the macro above), "Removing the old version…" (the end of that macro, only when an
# older AIM is installed: its uninstall entry holds an UninstallString), "Installing AIM…" (customUnInstallCheck below: it runs when the old uninstaller has returned, or at once when there was none,
# and the packager then unpacks the app), "Installing <tool>…" for each ticked optional tool (the generated aimInstallTools, run from customInstall after the app's files) and "Creating shortcuts…"
# (aimApplyDesktopShortcut). Every line is printed the way the first two are (`textonly`, then `lastused`), and each is its own pair.

# The installer does not check its own file before it starts.
#
# NSIS checks its installer file against a CRC32 before it runs, and when that takes longer than a second it shows a small "verifying installer" window with a percentage, in a silent run (/S) too:
# the silent switch hides the pages, not this window. AIM's installer is large, so the window showed whenever the file was read from a slow disk: in the update that runs by itself, and in a person's
# own install. `CRCCheck off` turns the check off, and the window with it. It is safe enough: the check is a CRC32 against damage, not a security check; the updater checks each update's SHA-512
# before it runs the installer; manual downloads come over HTTPS; and the archive inside the installer checks its own CRCs when it is unpacked. The cost is that a damaged manual download fails
# while it unpacks, instead of with NSIS's own "installer is damaged" message. The packager includes this file above its template, and none of its templates but the portable one's (AIM builds none)
# sets the check, so nothing turns it back on (a test reads the packager).
CRCCheck off

!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Push $R0

    aimAskToQuit:
    ClearErrors
    SetDetailsPrint textonly
    DetailPrint "AIM is being closed. If it is finishing a file, setup waits for it and goes on by itself."
    SetDetailsPrint lastused
    SetDetailsPrint none
    ${if} ${Silent}
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit --bounded' $R0
    ${else}
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit' $R0
    ${endif}
    SetDetailsPrint lastused
    ${if} ${Errors}
    ${orIf} $R0 != 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "AIM did not close.$\n$\nClose AIM yourself: choose Quit AIM in its tray menu, then wait until its window has gone. AIM finishes the file it is copying first, which can take a while.$\n$\nClick Retry when AIM has gone, or Cancel to stop the installation." /SD IDCANCEL IDRETRY aimAskToQuit
      SetErrorLevel 1
      Quit
    ${endIf}
    SetDetailsPrint textonly
    DetailPrint "AIM is closed."
    SetDetailsPrint lastused

    Pop $R0
  ${endIf}

  # The old version is removed next (the packager's uninstallOldVersion runs right after this step): say so when there is one, in the installer only (the uninstaller runs this macro too).
  !ifndef BUILD_UNINSTALLER
    Push $R0
    ReadRegStr $R0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${if} $R0 != ""
      SetDetailsPrint textonly
      DetailPrint "Removing the old version…"
      SetDetailsPrint lastused
    ${endIf}
    Pop $R0
  !endif
!macroend

# The start entry of "Start when I sign in" goes with the program.
#
# AIM writes one per-user start entry for itself through Electron: a value named AIM_START_ENTRY (the application id, the name Electron uses when none is given) under HKCU\...\Run, and its approval under
# HKCU\...\Explorer\StartupApproved\Run (the one Task Manager's "Startup apps" shows). Removing the program removes that entry, so nothing is left
# starting a program that is not there. The name is the constant ENTRY_NAME of src/autostart.ts (a test compares the two).
#
# Only a real uninstall removes it (and the desktop shortcut: see the macro). An install over an existing version runs the old version's uninstaller first, with the packager's --updated
# argument, and the person's choice (on, off, or switched off in Task Manager) must survive that: ${isUpdated} is true then, and the guard below skips
# the removal, as the packager's own templates do for what must outlast an update.
!ifndef AIM_START_ENTRY
  !define AIM_START_ENTRY "io.github.hotdog-studio.aim"
!endif

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AIM_START_ENTRY}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AIM_START_ENTRY}"
    # The desktop shortcut the installer's "Desktop shortcut" line makes goes with the program too: the packager's uninstaller removes it only when it made it itself (it is not told to: createDesktopShortcut
    # is false in electron-builder.config.mjs). `$oldDesktopLink` is set by the packager's setLinkVars just before this macro.
    WinShell::UninstShortcut "$oldDesktopLink"
    Delete "$oldDesktopLink"
  ${endIf}
!macroend

# ── The short wizard ───────────────────────────────────────────────────────────────────────────────────
#
# The installer is an assisted one for the signed-in user, in three pages: "Choose what AIM installs" (a components page: everything the app installs, the
# optional tools with a box each), the progress page, and a Finish page with two boxes, "Run AIM" and "Start when I sign in". It never asks for administrator
# rights, and it has no welcome, licence or folder page. The list of lines is GENERATED at build time (scripts/installer-components.mjs writes
# build/installer-components.nsh from the tools manifest, the Electron pin and the ExifTool package: nothing is typed twice); this file holds what is done with it.
#
# Who it installs for. The packager's install-mode page asks "all users or only me"; its pre-function sets $isForceCurrentInstall to 0, inserts the macro below and
# skips the page when the flag is 1, so the page never shows. The packager's guard (`!ifmacrodef`) is spelled customInstallmode and its insert customInstallMode:
# both spellings are defined with the same body, so the page is skipped whichever way NSIS compares the names (it compares them without regard to case, and then the
# second definition is not made).
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
!ifmacrondef customInstallmode
  !macro customInstallmode
    StrCpy $isForceCurrentInstall "1"
  !macroend
!endif

# Everything below belongs to the installer: the uninstaller is compiled from the same header and has none of these pages and sections.
!ifndef BUILD_UNINSTALLER
  !include "installer-components.nsh"

  # "1" when AIM's start entry is there and switched on (not switched off in Task Manager) at the start of an install over an existing AIM, else "0": the Finish
  # page offers "Start when I sign in" ticked then, and unticking it removes the entry.
  Var aimStartWasOn

  # "1" when AIM's desktop shortcut is there at the start of an install over an existing AIM, else "0": the "Desktop shortcut" line opens ticked then, and unticking it removes the shortcut.
  Var aimDesktopWasOn

  # The old uninstaller has returned (or there was none): the packager's own result handling (what handleUninstallResult does without this macro: an uninstaller that could not be started is
  # noted and the install goes on, a non-zero exit code of it stops the install) is repeated here word for word, because defining this macro replaces it, and then the app is unpacked:
  # say so. scripts/desktop-config.test.mjs compares the repeated part with the packager's own text.
  !macro customUnInstallCheck
    ${if} ${Errors}
      DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    ${elseIf} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      SetErrorLevel 2
      Quit
    ${endIf}
    SetDetailsPrint textonly
    DetailPrint "Installing AIM…"
    SetDetailsPrint lastused
  !macroend

  # The page's lines are the sections of the generated include, numbered 0 up; the packager's own section (the files) is declared after them, so its index is
  # ${AIM_SECTION_COUNT}. It is not a line of the page: its text is emptied (an empty section is not listed) and its size is what the lines leave. That is done only when the
  # section at that index really is the packager's ("install"): were a Section ever added before it, the index would name another line, and blanking that would drop a tool
  # from the page while the packager's section showed as a box.
  !macro customInit
    Push $0
    SectionGetText ${AIM_SECTION_COUNT} $0
    ${if} $0 == "install"
      SectionSetText ${AIM_SECTION_COUNT} ""
      !insertmacro aimSectionSizes
    ${endif}
    Pop $0
    Call aimInitChoices
  !macroend

  # /allusers would make the packager's start-up take the all-users path (and a silent run elevate): AIM installs for the signed-in user only, so it is refused here, first,
  # with a message. (A silent install over a per-machine install found in the machine's registry is left alone: AIM never installs per machine, so there is none.)
  !macro preInit
    Push $R0
    Push $R1
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/allusers" $R1
    ${ifNot} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "AIM installs for the signed-in user only. Run the installer without /allusers." /SD IDOK
      SetErrorLevel 1
      Quit
    ${endif}
    Pop $R1
    Pop $R0
  !macroend

  # After the files are written (the old version has gone by then): the ticked tools are unpacked, the folder of each unticked tool is removed and the record is written, then the desktop shortcut is
  # made or removed as its line says; silent runs too.
  !macro customInstall
    Call aimApplyChoices
    Call aimApplyDesktopShortcut
  !macroend

  # Between the install-mode page (skipped) and the progress page: the components page, on every install, an update too.
  !macro customPageAfterChangeDir
    !define MUI_PAGE_HEADER_TEXT "Choose what AIM installs"
    !define MUI_PAGE_HEADER_SUBTEXT "AIM and every program it installs are listed here."
    !define MUI_COMPONENTSPAGE_TEXT_TOP "Ticked, greyed lines are always installed. Untick a tool you do not want; installing again can add it back. Full licences: resources\THIRD-PARTY-NOTICES.md in the install folder."
    !define MUI_COMPONENTSPAGE_TEXT_DESCRIPTION_INFO "Point at a line to read what it is for, its licence and who built it."
    !insertmacro MUI_PAGE_COMPONENTS
  !macroend

  # The packager's Finish page is replaced as a whole. "Run AIM" is ticked; "Start when I sign in" is the page's second box (the Modern UI's "show readme" box with other
  # words and no program to open), not ticked until aimFinishShow ticks it on an upgrade whose entry was on. The page's leave function writes the entry; it runs before the
  # box that starts AIM is read, and aimRunApp calls it again first, so the entry is right before AIM reads it whichever way the order goes.
  !macro customFinishPage
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_TEXT "Run AIM"
    !define MUI_FINISHPAGE_RUN_FUNCTION aimRunApp
    !define MUI_FINISHPAGE_SHOWREADME
    !define MUI_FINISHPAGE_SHOWREADME_TEXT "Start when I sign in"
    !define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
    !define MUI_FINISHPAGE_SHOWREADME_FUNCTION aimFinishNoop
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW aimFinishShow
    !define MUI_PAGE_CUSTOMFUNCTION_LEAVE aimApplyStartChoice
    !insertmacro MUI_PAGE_FINISH
  !macroend

  # The functions come after the packager's pages and before its .onInit (customHeader), where the Modern UI's variables and the generated sections exist.
  !macro customHeader
    !insertmacro aimComponentDescriptions

    # At the start (before the first page): which tools an install over an existing AIM left out (the record in the installed folder; no record means all were installed),
    # and whether AIM's start entry is there and on. Nothing is changed. The old version is removed later, inside the install section.
    Function aimInitChoices
      Push $0
      Push $1
      Push $2
      Push $3
      StrCpy $aimStartWasOn "0"
      StrCpy $aimDesktopWasOn "0"
      ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ClearErrors
        FileOpen $0 "$INSTDIR\${AIM_RECORD_PATH}" r
        ${ifNot} ${Errors}
          ${do}
            ClearErrors
            FileRead $0 $1
            ${if} ${Errors}
              ${break}
            ${endif}
            # the line without its line end
            ${do}
              StrCpy $2 $1 1 -1
              ${if} $2 == "$\r"
              ${orIf} $2 == "$\n"
                StrCpy $1 $1 -1
              ${else}
                ${break}
              ${endif}
            ${loop}
            !insertmacro aimUnselectLeftOut
          ${loop}
          FileClose $0
        ${endif}

        # AIM's desktop shortcut is there: the page opens with the Desktop shortcut line ticked (a first install has none: unticked), so an install over it keeps the shortcut.
        ${if} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
          StrCpy $aimDesktopWasOn "1"
          SectionGetFlags ${AIM_SEC_DESKTOP} $1
          IntOp $1 $1 | 1
          SectionSetFlags ${AIM_SEC_DESKTOP} $1
        ${endif}

        ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AIM_START_ENTRY}"
        ${if} $1 != ""
          StrCpy $aimStartWasOn "1"
          # Task Manager's switch is the entry's value under StartupApproved: a first byte that is odd (3) is "off"; no value or an even byte (2, 6) is "on".
          System::Alloc 16
          Pop $0
          System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run", i 0, i 0x20119, *p .r1) i .r2'
          ${if} $2 == 0
            System::Call 'advapi32::RegQueryValueExW(p r1, w "${AIM_START_ENTRY}", p 0, p 0, p r0, *i 16) i .r2'
            ${if} $2 == 0
              System::Call '*$0(&i1 .r3)'
              IntOp $3 $3 & 1
              ${if} $3 == 1
                StrCpy $aimStartWasOn "0"
              ${endif}
            ${endif}
            System::Call 'advapi32::RegCloseKey(p r1)'
          ${endif}
          System::Free $0
        ${endif}
      ${endif}
      Pop $3
      Pop $2
      Pop $1
      Pop $0
    FunctionEnd

    # Inside the install section, after the files: unpacks the tool of each box that is ticked (generated: aimInstallTools, which says "Installing <tool>…" for each), removes the folder of each tool whose
    # box was unticked and writes the record (generated: aimWriteLeftOut). A tool whose unpacking failed is unticked by aimInstallTools, so the record names it.
    Function aimApplyChoices
      Push $0
      Push $1
      Push $R8
      Push $R9
      !insertmacro aimInstallTools
      !insertmacro aimWriteLeftOut
      Pop $R9
      Pop $R8
      Pop $1
      Pop $0
    FunctionEnd

    # The "Desktop shortcut" line (unticked on a first install). Ticked: the shortcut is made as the packager's own would be (its addDesktopLink: the link, the application's id, a refresh of the desktop).
    # Unticked, and AIM's shortcut was there at the start: it is removed. A real uninstall removes it (customUnInstall); an update keeps it. $newDesktopLink and $appExe are the packager's
    # (setLinkVars, the install section). "Creating shortcuts…" is said whenever this runs: the Start menu entry, which the packager made a moment ago, is among them.
    Function aimApplyDesktopShortcut
      Push $0
      SetDetailsPrint textonly
      DetailPrint "Creating shortcuts…"
      SetDetailsPrint lastused
      SectionGetFlags ${AIM_SEC_DESKTOP} $0
      IntOp $0 $0 & 1
      ${if} $0 == 1
        ${ifNot} ${isNoDesktopShortcut}
          CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
          ClearErrors
          WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
          System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
        ${endIf}
      ${elseIf} $aimDesktopWasOn == "1"
        WinShell::UninstShortcut "$newDesktopLink"
        Delete "$newDesktopLink"
        System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
      ${endIf}
      Pop $0
    FunctionEnd

    # The Finish page: "Start when I sign in" starts ticked on an upgrade whose entry was on.
    Function aimFinishShow
      ${if} $aimStartWasOn == "1"
        SendMessage $mui.FinishPage.ShowReadme ${BM_SETCHECK} ${BST_CHECKED} 0
      ${endif}
      # The window's X is greyed here (SC_CLOSE of the system menu, 0xF060, MF_GRAYED): closing it would skip this page's leave function, and a ticked "Start when I sign in"
      # would be lost. Finish is the one way out of this page; Cancel is already disabled on it.
      Push $0
      System::Call 'user32::GetSystemMenu(p $HWNDPARENT, i 0) p .r0'
      System::Call 'user32::EnableMenuItem(p r0, i 0xF060, i 1)'
      Pop $0
    FunctionEnd

    # The second box has no program to open: the Modern UI wants a function there, and this is it.
    Function aimFinishNoop
    FunctionEnd

    # "Start when I sign in" as the box says. The Run value is the one the app writes (src/autostart.ts: the program in quotes and --hidden under HKCU Run, named by the application id;
    # the app reads it as its own by Electron's exact comparison with that text). The approval is not: the app (Electron) deletes the approval value for "on" (no value reads as
    # enabled); this script writes the value Windows itself keeps under StartupApproved\Run for "on" (the one Task Manager shows, 02 and eleven zero bytes),
    # which Electron reads as enabled too (a first byte of 0 or 2). Ticked: written. Unticked: removed,
    # but only when the entry was on at the start; one the person switched off in Task Manager is left as they made it. Called when the page is left and again by aimRunApp
    # (the second call changes nothing). Silent runs show no page and never come here.
    Function aimApplyStartChoice
      Push $0
      SendMessage $mui.FinishPage.ShowReadme ${BM_GETCHECK} 0 0 $0
      ${if} $0 == ${BST_CHECKED}
        WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AIM_START_ENTRY}" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --hidden'
        WriteRegBin HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AIM_START_ENTRY}" 020000000000000000000000
      ${elseIf} $aimStartWasOn == "1"
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AIM_START_ENTRY}"
        DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AIM_START_ENTRY}"
      ${endif}
      Pop $0
    FunctionEnd

    # "Run AIM": the entry first, then AIM as the packager's own StartApp does (as the user, through the Start menu link or the program; --updated on an update).
    Function aimRunApp
      Call aimApplyStartChoice
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
  !macroend
!endif
