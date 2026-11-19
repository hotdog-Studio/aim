# AIM's installer and uninstaller step "is the app running" (design 6.10, Task 221), in place of electron-builder's own.
#
# The packager's stock step asks a running program to close once, waits about a second, then ends its whole process tree by force and goes on.
# For AIM that is a hard end in the middle of an import: the database is left mid-write and a copy half done. This step asks the installed program to
# stop the orderly way instead, and goes on only when it is gone:
#
#   AIM.exe --quit     asks the running AIM to quit (it stops the server in order, which lets a running import finish its file), waits until no instance
#                      is left, and exits with 0 (at once, with 0, when none was running) or with 1 when an instance is still there after about 90 seconds.
#
# Exit code 0 means go on. Anything else (1, or the program could not be started) tells the person and lets them retry or cancel: nothing here ends a
# process, and no other step of the installer does either (this macro replaces the only one that did). On a first install there is no installed
# program yet, and there is nothing to ask. The packager runs the step in the installer, before it replaces the files, and in the uninstaller, both
# for an uninstall and for the old version's uninstaller that an install over it starts; $INSTDIR is the installed folder in each.
#
# The messages are the packager's own, in every language it has: $(appClosing) "Closing running AIM..." and $(appCannotBeClosed) "AIM cannot be closed.
# Please close it manually and click Retry to continue." A silent run (/S) answers Cancel: it stops with exit code 1 and leaves the old version as it was.

!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Push $R0
    DetailPrint "$(appClosing)"

    aimAskToQuit:
    ClearErrors
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit' $R0
    ${if} ${Errors}
    ${orIf} $R0 != 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY aimAskToQuit
      SetErrorLevel 1
      Quit
    ${endIf}

    Pop $R0
  ${endIf}
!macroend

# The start entry of "Start when I sign in" goes with the program (design 6.6, Task 226).
#
# AIM writes one per-user start entry for itself through Electron: a value named AIM_START_ENTRY (the application id, the name Electron uses when none is given) under HKCU\...\Run, and its approval under
# HKCU\...\Explorer\StartupApproved\Run (the one Task Manager's "Startup apps" shows). Removing the program removes that entry, so nothing is left
# starting a program that is not there. The name is the constant ENTRY_NAME of src/autostart.ts (a test compares the two).
#
# Only a real uninstall removes it. An install over an existing version runs the old version's uninstaller first, with the packager's --updated
# argument, and the person's choice (on, off, or switched off in Task Manager) must survive that: ${isUpdated} is true then, and the guard below skips
# the removal, as the packager's own templates do for what must outlast an update. The Linux file lives in a user's home, which a package's removal
# does not touch: its TryExec line makes the leftover harmless.
!ifndef AIM_START_ENTRY
  !define AIM_START_ENTRY "io.github.hotdog-studio.aim"
!endif

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${AIM_START_ENTRY}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${AIM_START_ENTRY}"
  ${endIf}
!macroend
