; scripts/install-check.ahk - the Windows lane's install check, the part that needs a desktop (AutoHotkey v2.0.19 on the Windows build agent; scripts/install-check.mjs starts it).
; It runs AIM's installer, finds its window by the installer's process, tells each page by the controls it holds, reads what they show, changes the two things a person would change, presses the
; buttons and writes what it read to a result file, one line a fact (kind, then tab-separated fields; scripts/install-check.mjs reads and judges them, scripts/install-check.test.mjs pins
; the kinds). It judges nothing itself.
;
;   mode=drive (the default)  installer=<setup exe> exe=<its file name> result=<file> pageWait=<s> installWait=<s> [untick=<line>] [tick=<line>] run=on|off signin=on|off
;   mode=close                exe=<its file name> result=<file>      closes every window of that program (the check's clean-up)
;   mode=dump                 exe=<names, comma separated> result=<file>   writes every window of those programs with every control's text and state (for a failure that is not the drive's own)
;   mode=watch                exe=<names, comma separated> result=<file> stop=<file> seconds=<n>   writes each window that shows, of those programs, once (a silent install shows none), until the stop file is there or the seconds have passed
;
; The installer's pages (apps/desktop/build/installer.nsh). The window's title is the same on every page ("AIM Setup "), so a page is told by its controls, never by its title:
;   components  a SysTreeView32 and the static text "Choose what AIM installs" (ten lines in the tree, a description box)
;   progress    an msctls_progress32 (NSIS's bar), waited through
;   finish      the two boxes, the buttons "Run AIM" and "Start when I sign in" (MUI's heading "Completing AIM Setup" is read and judged by the driver, never relied on here)
; The next button is the dialog item 1, Cancel 2, Back 3. The window is the installer's own top-level dialog (by the pid Run gave, else by the program's name). A button is pressed by its own command, posted to the dialog (Press), never by a posted mouse click.
; A step that is not needed to go on safely and fails (the tree reads no lines, a line cannot be unticked, a box cannot be set) writes a `problem` line and the drive goes on with what the
; installer offers; a step that cannot go on (no window, the Finish page never comes) throws, with the windows dumped, and the driver cleans up.
; An NSIS installer is a 32 bit program, so a tree line's text is read through its own process's memory (a tree view's text message carries a pointer), laid out as its bitness says; its
; state is read by a message that carries none. A state image of the tree: 1 unticked, 2 ticked, 3 partly, 4 unticked and greyed, 5 ticked and greyed (the check-box bitmap has these five).
; It shows nothing of its own (no dialog, no tray icon), never ends a program and never sends keys to the desktop: only to the installer's tree, to flip a box.
; Errors: the command line's /ErrorStdOut=UTF-8 (the driver always gives it) writes a LOAD-TIME error to the standard error, not into a dialog. A run-time error is kept off the desktop by the script itself:
; a try around the whole run writes it to the result file, and OnError(Uncaught) writes any other and ends the program (a run-time error, OnError and ExitApp: no dialog).
#Requires AutoHotkey v2.0
#SingleInstance Off
#NoTrayIcon
#Warn All, Off
#ErrorStdOut

SetTitleMatchMode 1
DetectHiddenWindows false
SetControlDelay -1


Uncaught(e, mode) {
    Out("error`tuncaught: " Flat(e.Message))
    ExitApp(1)
    return 1
}

; ---- the result file --------------------------------------------------------------------------------------------------------------

Out(line) {
    FileAppend(line "`n", ResultFile, "UTF-8-RAW")
}

; a text on one line with no tab: what the result file needs
Flat(text) {
    text := StrReplace(text, "`r", " ")
    text := StrReplace(text, "`n", " ")
    return StrReplace(text, "`t", " ")
}

; a step that failed and is not needed to go on: a `problem` line for the driver to list at the end, and the installer's windows dumped (once, while they are open)
Fail(label, err) {
    try {
        Out("problem`t" label " (" Flat(err.Message) ")")
    }
    try {
        DumpOnce()
    }
}

DumpOnce() {
    global Dumped
    if (Dumped)
        return
    DumpNow()
}

; the windows dumped now, whatever was dumped before (a window that hangs after Finish must be seen as it is then)
DumpNow() {
    global Dumped
    Dumped := true
    Dump()
}

; ---- the two modes ------------------------------------------------------------------------------------------------------------------

CloseWindows() {
    for hwnd in WinGetList("ahk_exe " ExeName) {
        ; a window of the list may be gone before its title is read: that one is skipped, the clean-up goes on
        try {
            title := WinGetTitle("ahk_id " hwnd)
            WinClose("ahk_id " hwnd)
        } catch {
            continue
        }
        ; the line about it comes after the close and has its own try: a result file that cannot be written must not leave a window open
        try Out("close`t" Flat(title))
    }
    Sleep(2000)
}

; The windows of the programs named in `exe` (names separated by commas), watched until the `stop` file exists or `seconds` have passed: every top-level window that SHOWS is written once, with its program,
; its class and its title (a window that is hidden is not seen: DetectHiddenWindows is off, and a silent installer's is hidden). It says first that it runs, and last how it ended (`stopped`: the stop file came; `limit`: its own bound came first, and what showed after
; that was not seen), so that a watch that never ran, or died, is not taken for a watch that saw nothing. It reads and writes nothing else: no window is pressed, closed or hidden.
Watch() {
    stopFile := Opts.Get("stop", "")
    limit := A_TickCount + Number(Opts.Get("seconds", "60")) * 1000
    seen := Map()
    Out("watching`t" ExeName)
    how := "limit"
    while (A_TickCount < limit) {
        stopped := stopFile != "" && FileExist(stopFile)
        for name in StrSplit(ExeName, ",") {
            try {
                for hwnd in WinGetList("ahk_exe " name) {
                    if (seen.Has(hwnd))
                        continue
                    seen[hwnd] := true
                    try Out("shown`t" name "`t" WinGetClass("ahk_id " hwnd) "`t" Flat(WinGetTitle("ahk_id " hwnd)))
                }
            }
        }
        ; one more look after the stop file came, so a window that showed in the last moment is seen
        if (stopped) {
            how := "stopped"
            break
        }
        Sleep(200)
    }
    Out("unwatched`t" how "`t" Round((A_TickCount - StartTick) / 1000, 1))
}

Drive() {
    global DrivePid, StartTick
    Run('"' Opts["installer"] '"', , , &pid)
    ; the installer's pid and the moment it started: a window dump also lists the windows of this pid, and a wait that ran out says whether the process still runs and how long it lived
    DrivePid := pid
    StartTick := A_TickCount
    Out("started`t" pid)

    win := 0
    try {
        win := WaitForPage(pid, "components", Number(Opts["pageWait"]))
        Out("page`tcomponents`t" Flat(WinGetTitle("ahk_id " win)))
        try {
            ComponentsPage(win)
        } catch Error as err1 {
            Fail("the components page", err1)
        }
    } catch Error as err2 {
        ; the page was not recognised: what the installer offers is still pressed (it is the installer this check started), after its window is dumped
        Fail("the components page was not recognised", err2)
        win := MainWindow(pid)
        if (!win || !CanInstall(win)) {
            Out("note`tnothing is pressed: the window's button 1 is not '&Install' and it holds no tree (an unknown page, or a message box)")
            DumpNow()
            throw err2
        }
    }
    Press(win, 1, "components")

    finish := 0
    try {
        finish := WaitForPage(pid, "finish", Number(Opts["installWait"]))
    } catch Error as err3 {
        Fail("the Finish page was not reached", err3)
        throw err3
    }
    Out("page`tfinish`t" Flat(WinGetTitle("ahk_id " finish)))
    try {
        FinishPage(finish)
    } catch Error as err4 {
        Fail("the Finish page", err4)
    }
    started := A_TickCount
    Press(finish, 1, "finish")

    if (!WinWaitClose("ahk_id " finish, , 90)) {
        ; an installer that hangs after Finish leaves a half-written install and a window nothing else may press: the drive stops here, with the window dumped as it is now
        DumpNow()
        throw Error("the installer window did not close within 90 seconds of Finish")
    }
    ; whether the installer's process still exists at the moment its window is gone: the driver tells a process that was gone at once from one that went on running by this fact of the script's own
    closedProc := ProcessExist(pid) ? 1 : 0
    Out("closed`t" Round((A_TickCount - started) / 1000, 1))
    Out("closedproc`t" closedProc)
}

; Whether the one window the installer shows may be pressed blind: its button 1 says Install, or it holds the components tree. A message box (OK is button 1) or the install-mode page (whose Next
; would ask for administrator rights) is neither.
CanInstall(win) {
    try {
        btn := DllCall("GetDlgItem", "Ptr", win, "Int", 1, "Ptr")
        if (btn && ControlGetText(btn) = "&Install")
            return true
        return FindCtl(win, "SysTreeView32", "") != 0
    } catch {
        return false
    }
}

; the components page: its texts and buttons, the tree's raw facts and lines, each line's description, the line to untick unticked and the line to tick ticked (either, both or none; the unticking first), the tree again
ComponentsPage(win) {
    Out("note`tthe components page is recognised by its SysTreeView32 and the heading text 'Choose what AIM installs'")
    Statics("components", win)
    Buttons("components", win)
    tree := FindCtl(win, "SysTreeView32", "")
    Out("treeinfo`thandle`tthe tree control is " Format("0x{:X}", tree))
    if (!tree)
        throw Error("the tree control was not found although the page was recognised by it")
    try {
        WaitLines(tree, 10)
    } catch Error as err5a {
        Fail("the tree's line count could not be read", err5a)
    }
    store := 0
    try {
        store := Remote(tree, 4096)
    } catch Error as err5 {
        Fail("the installer's memory could not be used to read the tree's text", err5)
    }
    try {
        items := ReadTree(tree, store, "before")
        if (items.Length = 0) {
            Fail("the components tree reads no line", Error("TVM_GETITEMSTATE and TVM_GETNEXTITEM found no item"))
        } else {
            try {
                Descriptions(win, tree, items)
            } catch Error as err6 {
                Fail("the description box", err6)
            }
            for change in [["untick", false], ["tick", true]] {
                name := Opts.Get(change[1], "")
                if (name != "") {
                    try {
                        SetTreeBox(tree, items[IndexOf(items, name)], change[2])
                    } catch Error as err7 {
                        Fail("the box of the line '" name "'", err7)
                    }
                }
            }
        }
        ReadTree(tree, store, "after")
    } finally {
        if (store)
            store.Free()
    }
}

; the Finish page: its texts and buttons, the two boxes as they open, each set as the plan says, and as they are left
FinishPage(win) {
    Out("note`tthe Finish page is recognised by the buttons 'Run AIM' and 'Start when I sign in'")
    Statics("finish", win)
    Buttons("finish", win)
    Boxes("before", win)
    try {
        SetBox(win, "Run AIM", Opts.Get("run", "on") = "on")
    } catch Error as err8 {
        Fail("the box 'Run AIM'", err8)
    }
    try {
        SetBox(win, "Start when I sign in", Opts.Get("signin", "off") = "on")
    } catch Error as err9 {
        Fail("the box 'Start when I sign in'", err9)
    }
    Boxes("after", win)
}

; ---- windows and controls -----------------------------------------------------------------------------------------------------

; The installer's window and the page it shows. The window is a visible top-level dialog of the installer's process, the pid Run gave and no other (a second installer of the same name must
; never be taken for it); with several, the one that shows a page we know is the window. A page is told by its controls: the title is the same on every page. "unreadable" is a window whose
; controls could not be read (it may be gone, or changing): not an unknown page.
PageOf(win) {
    hasTree := false
    hasBar := false
    hasHeading := false
    hasRun := false
    hasSign := false
    try {
        for h in WinGetControlsHwnd("ahk_id " win) {
            cls := WinGetClass("ahk_id " h)
            if (cls = "SysTreeView32") {
                hasTree := true
            } else if (cls = "msctls_progress32") {
                hasBar := true
            } else if (cls = "Static") {
                if (ControlGetText(h) = "Choose what AIM installs")
                    hasHeading := true
            } else if (cls = "Button") {
                text := ControlGetText(h)
                if (text = "Run AIM")
                    hasRun := true
                else if (text = "Start when I sign in")
                    hasSign := true
            }
        }
    } catch {
        return "unreadable"
    }
    if (hasRun && hasSign)
        return "finish"
    if (hasTree && hasHeading)
        return "components"
    if (hasBar)
        return "progress"
    return ""
}

MainWindow(pid) {
    found := 0
    for hwnd in WinGetList("ahk_pid " pid " ahk_class #32770") {
        kind := PageOf(hwnd)
        if (kind != "" && kind != "unreadable")
            return hwnd
        if (!found)
            found := hwnd
    }
    return found
}

; The installer's window showing the page `want` ("components" or "finish"), waited for up to `secs` seconds; the progress page is waited through (and written once). On a timeout it throws
; and says what the window showed last.
WaitForPage(pid, want, secs) {
    deadline := A_TickCount + secs * 1000
    last := "no window of the installer"
    sawBar := false
    goneAt := 0
    while (true) {
        if (!goneAt && !ProcessExist(pid))
            goneAt := A_TickCount
        ; a window of the installer's process that is no page known here is written the first time it is seen (once per window), whatever the wait ends in
        try {
            CaptureUnknown(pid)
        } catch Error as errc {
            NoteOnce("the capture of a window of the installer failed", errc)
        }
        try {
            win := MainWindow(pid)
            if (win) {
                kind := PageOf(win)
                if (kind = want)
                    return win
                if (kind = "progress" && !sawBar) {
                    sawBar := true
                    Out("page`tprogress`t" Flat(WinGetTitle("ahk_id " win)))
                    Out("note`tthe progress page is recognised by its msctls_progress32")
                }
                if (kind = "")
                    last := "a window of no page this script knows"
                else if (kind = "unreadable")
                    last := "a window whose controls could not be read (it may have been going away)"
                else
                    last := "the " kind " page"
            } else {
                last := "no window of the installer"
            }
        } catch {
            last := "a window that went away while it was read"
        }
        if (A_TickCount >= deadline)
            break
        Sleep(250)
    }
    if (!goneAt && !ProcessExist(pid))
        goneAt := A_TickCount
    throw Error("the installer's " want " page did not appear within " secs " seconds (the window showed: " last "; " ProcessWords(pid, goneAt) ")")
}

; a run-time error of the capture or of a dump, written once as a note (a line for each look would flood the result file): the capture is a diagnostic, and a failure of it must be seen, never swallowed
NoteOnce(what, err) {
    global NoteSaid
    if (NoteSaid.Has(what))
        return
    NoteSaid[what] := true
    try {
        Out("note`t" what " (" Flat(err.Message) " in " err.What ")")
    }
}

; whether the installer's process still runs, or how long after it started it was first seen gone (the time it ended is no later than that)
ProcessWords(pid, goneAt) {
    if (ProcessExist(pid))
        return "the installer's process (pid " pid ") still runs"
    if (!goneAt)
        goneAt := A_TickCount
    return "the installer's process (pid " pid ") ended, no later than " Round((goneAt - StartTick) / 1000, 1) " seconds after it started"
}

; Writes, once for each window, every window of the installer's process that no page here knows (a window of no page, or one whose controls could not be read): at the moment it is first seen, with every
; control's class, text and state, so that a window that is gone a moment later is still known. At most five windows in a drive, so that a window that changes can never flood the result file.
CaptureUnknown(pid) {
    global Captured
    for hwnd in WinGetList("ahk_pid " pid) {
        if (Captured.Has(hwnd) || Captured.Count >= 5)
            continue
        kind := PageOf(hwnd)
        if (kind != "" && kind != "unreadable")
            continue
        Captured[hwnd] := true
        Out("note`ta window of the installer's process that no page here knows (" (kind = "" ? "no page" : "unreadable") ") was written as it was first seen")
        DumpWindow(hwnd, Map())
    }
}

; the first control of the window with this class and (when text is not empty) exactly this text
FindCtl(win, cls, text) {
    for h in WinGetControlsHwnd("ahk_id " win) {
        if (WinGetClass("ahk_id " h) != cls)
            continue
        if (text = "" || ControlGetText(h) = text)
            return h
    }
    return 0
}

; every text the page shows (static controls), one line each
Statics(page, win) {
    for h in WinGetControlsHwnd("ahk_id " win) {
        if (WinGetClass("ahk_id " h) != "Static")
            continue
        text := ControlGetText(h)
        if (text != "")
            Out("static`t" page "`t" Flat(text))
    }
}

; the dialog's three buttons: next (1), Cancel (2), Back (3), with their texts and whether they are enabled
Buttons(page, win) {
    for id in [1, 2, 3] {
        btn := DllCall("GetDlgItem", "Ptr", win, "Int", id, "Ptr")
        if (btn)
            Out("button`t" page "`t" id "`t" Flat(ControlGetText(btn)) "`t" (ControlGetEnabled(btn) ? 1 : 0))
    }
}

; Presses a button of the dialog by the button's own command: WM_COMMAND (0x0111) with the button's id and its handle, posted to the dialog, which is what the button itself sends when a person clicks it.
; The installer looks the button up by the id and does nothing when it is disabled, as with a click. No posted mouse click: a click has to pass the button's own mouse handling (capture, focus, an active
; window) before the button sends this command, and it can be lost on the way. Posted, never sent: the Finish page's leave function holds the installer's window while it starts AIM, and the script must not wait in it.
Press(win, id, page) {
    btn := DllCall("GetDlgItem", "Ptr", win, "Int", id, "Ptr")
    if (!btn)
        throw Error("there is no button with the id " id " on the " page " page")
    Out("pressed`t" page "`t" id "`t" Flat(ControlGetText(btn)))
    PostMessage(0x0111, id, btn, win)
}

; the Finish page's two boxes, by their words
Boxes(phase, win) {
    for text in ["Run AIM", "Start when I sign in"] {
        for h in WinGetControlsHwnd("ahk_id " win) {
            if (WinGetClass("ahk_id " h) = "Button" && ControlGetText(h) = text)
                Out("box`t" phase "`t" text "`t" (ControlGetChecked(h) ? 1 : 0))
        }
    }
}

; makes a box the state wanted: one click, then a look for up to 1.5 seconds (a toggle that comes late must not be answered by a second one), then the box's own check message once; throws when it will not
SetBox(win, text, want) {
    h := FindCtl(win, "Button", text)
    if (!h)
        throw Error("the box '" text "' is not on the page")
    if (BoxIs(h, want))
        return
    ControlClick(h)
    if (WaitBox(h, want, 1500))
        return
    ControlSetChecked(want, h)
    if (WaitBox(h, want, 1500))
        return
    throw Error("the box '" text "' could not be set")
}

BoxIs(h, want) {
    return (ControlGetChecked(h) ? true : false) = want
}

WaitBox(h, want, ms) {
    deadline := A_TickCount + ms
    while (true) {
        if (BoxIs(h, want))
            return true
        if (A_TickCount >= deadline)
            return false
        Sleep(100)
    }
}

; ---- the description box ---------------------------------------------------------------------------------------------------------

; Selects each line in turn (the second first, so the first selection is a change) and reads the text of the control that changed: the description box. The box is the static control whose text
; differs from what it showed before the first selection. It is measured with the font of the control when its own process's font can be used, with the default GUI font when not.
Descriptions(win, tree, items) {
    before := Map()
    for h in WinGetControlsHwnd("ahk_id " win) {
        if (WinGetClass("ahk_id " h) = "Static")
            before[h] := ControlGetText(h)
    }
    order := [2, 1]
    Loop items.Length - 2
        order.Push(A_Index + 2)
    box := 0
    for idx in order {
        if (idx > items.Length)
            continue
        SendMessage(0x110B, 9, items[idx].h, tree)
        Sleep(250)
        if (!box)
            box := ChangedStatic(win, before)
        if (!box) {
            ; the selection by message did not fill the box: a key press on the tree does, and the line is then selected again
            PostMessage(0x100, 0x28, 0x01500001, tree)
            PostMessage(0x101, 0x28, 0xC1500001, tree)
            Sleep(250)
            box := ChangedStatic(win, before)
            SendMessage(0x110B, 9, items[idx].h, tree)
            Sleep(250)
        }
        if (!box)
            return
        text := ControlGetText(box)
        size := Measure(box, text)
        Out("desc`t" (idx - 1) "`t" size.needed "`t" size.height "`t" size.width "`t" size.font "`t" Flat(text))
    }
}

ChangedStatic(win, before) {
    for h in WinGetControlsHwnd("ahk_id " win) {
        if (WinGetClass("ahk_id " h) = "Static" && before.Has(h) && ControlGetText(h) != before[h])
            return h
    }
    return 0
}

; the height the text needs in the box's width, and the box's own size; needed is -1 when it could not be measured
Measure(ctl, text) {
    rc := Buffer(16, 0)
    DllCall("GetClientRect", "Ptr", ctl, "Ptr", rc)
    width := NumGet(rc, 8, "Int")
    height := NumGet(rc, 12, "Int")
    hdc := DllCall("GetDC", "Ptr", ctl, "Ptr")
    if (!hdc)
        return {needed: -1, height: height, width: width, font: "none"}
    kind := "control"
    old := 0
    font := SendMessage(0x31, 0, 0, ctl)
    if (font)
        old := DllCall("SelectObject", "Ptr", hdc, "Ptr", font, "Ptr")
    if (!old) {
        kind := "default"
        old := DllCall("SelectObject", "Ptr", hdc, "Ptr", DllCall("GetStockObject", "Int", 17, "Ptr"), "Ptr")
    }
    calc := Buffer(16, 0)
    NumPut("Int", width, calc, 8)
    ; DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX
    DllCall("DrawTextW", "Ptr", hdc, "Str", text, "Int", -1, "Ptr", calc, "UInt", 0x0C10)
    needed := NumGet(calc, 12, "Int")
    if (old)
        DllCall("SelectObject", "Ptr", hdc, "Ptr", old)
    DllCall("ReleaseDC", "Ptr", ctl, "Ptr", hdc)
    return {needed: needed, height: height, width: width, font: kind}
}

; ---- the components tree ----------------------------------------------------------------------------------------------------------

IndexOf(items, name) {
    for i, item in items {
        if (item.text = name)
            return i
    }
    throw Error("the page has no line '" name "'")
}

; the tree's item count (TVM_GETCOUNT) waited for to be above 0, up to `secs` seconds: the lines may be added a moment after the page is up
WaitLines(tree, secs) {
    deadline := A_TickCount + secs * 1000
    while (SendMessage(0x1105, 0, 0, tree) < 1) {
        if (A_TickCount >= deadline)
            return
        Sleep(250)
    }
}

; Every line of the tree, top level, in order: `{h, image, text}`. With `phase` "before" the raw facts are written first, so a tree that reads nothing says why: TVM_GETCOUNT, and for each line its
; handle, its state number, whether the installer's memory could be written and read (and the last error) and its text. Without a usable `store` the text is empty and the facts say so.
ReadTree(tree, store, phase) {
    count := SendMessage(0x1105, 0, 0, tree)
    if (phase = "before")
        Out("treeinfo`tcount`t" count)
    items := []
    h := SendMessage(0x110A, 0, 0, tree)
    while (h && items.Length < 200) {
        text := ""
        ok := "no memory"
        err := 0
        if (store) {
            line := store.Item(tree, h)
            text := line.text
            ok := line.ok ? "read" : "NOT read"
            err := line.err
        }
        state := TreeState(tree, h)
        items.Push({h: h, image: state, text: text})
        if (phase = "before")
            Out("treeinfo`titem`t" (items.Length - 1) "`t" Format("0x{:X}", h) "`tstate " state "`t" ok "`tlast error " err "`t" Flat(text))
        Out("tree`t" phase "`t" (items.Length - 1) "`t" state "`t" Flat(text))
        h := SendMessage(0x110A, 1, h, tree)
    }
    if (phase = "before" && items.Length != count)
        Out("treeinfo`tmismatch`tTVM_GETCOUNT says " count " and " items.Length " were found by TVM_GETNEXTITEM")
    return items
}

; The state image of a line (1 unticked, 2 ticked, 4 and 5 greyed): TVM_GETITEMSTATE answers the state in its return value, so no memory of the installer's is used.
TreeState(tree, h) {
    return (SendMessage(0x1127, h, 0xF000, tree) >> 12) & 0xF
}

; the line's state image waited for up to `ms` milliseconds; true when it is the one wanted
WaitState(tree, h, wanted, ms) {
    deadline := A_TickCount + ms
    while (true) {
        if (TreeState(tree, h) = wanted)
            return true
        if (A_TickCount >= deadline)
            return false
        Sleep(100)
    }
}

; Makes a line's box ticked or unticked by the keyboard (the installer decides a click by the real cursor, which a posted click does not move): the line is selected and the space bar goes
; down and up on the tree, ONCE. The state is polled for a second; if it did not change, it is read again (a toggle that came late must not be undone) and the space character is posted, once;
; it throws when that does not do it either.
SetTreeBox(tree, item, wantTicked) {
    wanted := wantTicked ? 2 : 1
    if (TreeState(tree, item.h) = wanted)
        return
    SendMessage(0x110B, 9, item.h, tree)
    Sleep(150)
    PostMessage(0x100, 0x20, 0x00390001, tree)
    PostMessage(0x101, 0x20, 0xC0390001, tree)
    if (WaitState(tree, item.h, wanted, 1000)) {
        Out("how`tkey`t0")
        return
    }
    if (TreeState(tree, item.h) = wanted) {
        Out("how`tkey`tlate")
        return
    }
    PostMessage(0x102, 0x20, 0x00390001, tree)
    if (WaitState(tree, item.h, wanted, 1000)) {
        Out("how`tchar`t0")
        return
    }
    throw Error("the box of '" item.text "' could not be set (state image " TreeState(tree, item.h) ")")
}

; A buffer in the installer's process, for the one message of a tree view that carries a pointer (TVM_GETITEMW, to read a line's text). Layout of a TVITEMW: 32 bit program 40 bytes
; (mask 0, item 4, text pointer 16, text size 20), 64 bit program 56 bytes (item 8, text pointer 24, text size 32). The text goes at +64. What it finds out is written (`treeinfo`).
class Remote {
    __New(hwnd, size) {
        pid := WinGetPID("ahk_id " hwnd)
        ; PROCESS_VM_OPERATION | VM_READ | VM_WRITE | QUERY_INFORMATION
        this.proc := DllCall("OpenProcess", "UInt", 0x0438, "Int", 0, "UInt", pid, "Ptr")
        openError := A_LastError
        Out("treeinfo`topen`tOpenProcess(pid " pid ") gave " Format("0x{:X}", this.proc) ", last error " openError)
        if (!this.proc)
            throw Error("the installer's process could not be opened (" openError ")")
        wow := 0
        DllCall("IsWow64Process", "Ptr", this.proc, "Int*", &wow)
        this.wow := wow
        Out("treeinfo`tbitness`tthe installer is a " (wow ? "32" : "64") " bit program")
        ; MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE
        this.addr := DllCall("VirtualAllocEx", "Ptr", this.proc, "Ptr", 0, "UPtr", size, "UInt", 0x3000, "UInt", 4, "Ptr")
        allocError := A_LastError
        Out("treeinfo`talloc`tVirtualAllocEx gave " Format("0x{:X}", this.addr) ", last error " allocError)
        if (!this.addr) {
            DllCall("CloseHandle", "Ptr", this.proc)
            throw Error("no memory could be taken in the installer's process (" allocError ")")
        }
    }

    Free() {
        DllCall("VirtualFreeEx", "Ptr", this.proc, "Ptr", this.addr, "UPtr", 0, "UInt", 0x8000)
        DllCall("CloseHandle", "Ptr", this.proc)
    }

    ; the call's own answer (nonzero when it worked)
    Write(buf, offset := 0) {
        return DllCall("WriteProcessMemory", "Ptr", this.proc, "Ptr", this.addr + offset, "Ptr", buf, "UPtr", buf.Size, "Ptr", 0)
    }

    Read(buf, offset := 0) {
        return DllCall("ReadProcessMemory", "Ptr", this.proc, "Ptr", this.addr + offset, "Ptr", buf, "UPtr", buf.Size, "Ptr", 0)
    }

    ; the line's text (read through the installer's memory), whether the write and the read worked (`ok`) and the last error of the first that did not
    Item(tree, h) {
        pw := this.wow ? 4 : 8
        ptr := this.wow ? "UInt" : "Ptr"
        buf := Buffer(64, 0)
        NumPut("UInt", 0x11, buf, 0)
        NumPut(ptr, h, buf, pw)
        NumPut(ptr, this.addr + 64, buf, pw + pw + 8)
        NumPut("Int", 512, buf, pw + pw + 8 + pw)
        wrote := this.Write(buf)
        err := wrote ? 0 : A_LastError
        SendMessage(0x113E, 0, this.addr, tree)
        text := Buffer(1024, 0)
        did := this.Read(text, 64)
        if (!did && !err)
            err := A_LastError
        return {h: h, text: StrGet(text, "UTF-16"), ok: (wrote && did), err: err}
    }
}

; ---- what an error leaves to read -----------------------------------------------------------------------------------------------------

; every window of each program named in `exe` (names separated by commas), with every control's class, text and state
Dump() {
    seen := Map()
    try {
        for name in StrSplit(ExeName, ",") {
            for hwnd in WinGetList("ahk_exe " name)
                DumpWindow(hwnd, seen)
        }
    }
    ; the windows of the drive's own installer process too (the program's name may not be found once the process is going away), each window only once
    if (DrivePid) {
        try {
            for hwnd in WinGetList("ahk_pid " DrivePid)
                DumpWindow(hwnd, seen)
        }
    }
}

; one window with every control's class, text and state; a window already in `seen` is not written again, and one that is gone while it is read does not stop the others
DumpWindow(hwnd, seen) {
    if (seen.Has(hwnd))
        return
    seen[hwnd] := true
    try {
        Out("dump`twindow`t" hwnd "`t" WinGetClass("ahk_id " hwnd) "`t" Flat(WinGetTitle("ahk_id " hwnd)))
        for h in WinGetControlsHwnd("ahk_id " hwnd) {
            cls := WinGetClass("ahk_id " h)
            checked := ""
            if (cls = "Button")
                try checked := ControlGetChecked(h)
            Out("dump`tcontrol`t" cls "`t" Flat(SubStr(ControlGetText(h), 1, 200)) "`tchecked=" checked "`tenabled=" ControlGetEnabled(h))
        }
    } catch Error as errd {
        NoteOnce("a window could not be written in full", errd)
    }
}

; ---- the run (last, so that every function and class above is defined before it starts) ------------------------------------------------

Opts := Map()
for arg in A_Args {
    pos := InStr(arg, "=")
    if (pos > 1)
        Opts[SubStr(arg, 1, pos - 1)] := SubStr(arg, pos + 1)
}
ResultFile := Opts.Get("result", "")
ExeName := Opts.Get("exe", "")
Dumped := false
DrivePid := 0
StartTick := A_TickCount
Captured := Map()
NoteSaid := Map()

OnError(Uncaught)

try {
    mode := Opts.Get("mode", "drive")
    if (mode = "close")
        CloseWindows()
    else if (mode = "dump")
        Dump()
    else if (mode = "watch")
        Watch()
    else
        Drive()
} catch Error as e {
    Out("error`t" Flat(e.Message " (" e.What ")"))
    DumpOnce()
    ExitApp(1)
}
ExitApp(0)
