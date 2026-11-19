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
