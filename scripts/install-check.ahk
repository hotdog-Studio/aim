; scripts/install-check.ahk - the Windows lane's install check, the part that needs a desktop (AutoHotkey v2.0.19 on the build agent the-windows-agent; scripts/install-check.mjs starts it).
; It runs AIM's installer, finds its pages by their words, reads what they show, changes the two things a person would change, presses the buttons and writes what it read to a result
; file, one line a fact (kind, then tab-separated fields; scripts/install-check.mjs reads and judges them, scripts/install-check.test.mjs pins the kinds). It judges nothing itself.
;
;   mode=drive (the default)  installer=<setup exe> exe=<its file name> result=<file> pageWait=<s> installWait=<s> [untick=<line>|tick=<line>] run=on|off signin=on|off
;   mode=close                exe=<its file name> result=<file>      closes every window of that program (the check's clean-up)
;   mode=dump                 exe=<names, comma separated> result=<file>   writes every window of those programs with every control's text and state (for a failure that is not the drive's own)
;
; The installer's pages (apps/desktop/build/installer.nsh): the main window's title is `AIM Setup: <page>`; the components page ("Installation Options") has a tree of nine lines (class
; SysTreeView32) and a description box; the Finish page ("Completed") has two boxes, "Run AIM" and "Start when I sign in". The next button is the dialog item 1, Cancel 2, Back 3.
; An NSIS installer is a 32 bit program, so a tree line's text and state are read through its own process's memory (a tree view's messages carry pointers), laid out as its bitness says.
; A state image of the tree: 1 unticked, 2 ticked, 3 partly, 4 unticked and greyed, 5 ticked and greyed (the check-box bitmap has these five).
; It shows nothing of its own (no dialog, no tray icon), never ends a program and never sends keys to the desktop: only to the installer's tree, as a last way to flip a box.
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

Drive() {
    Run('"' Opts["installer"] '"', , , &pid)
    Out("started`t" pid)

    main := WaitPage("Installation Options", Number(Opts["pageWait"]))
    Out("page`tcomponents`t" Flat(WinGetTitle("ahk_id " main)))
    tree := WaitCtl(main, "SysTreeView32", "", 10)
    Statics("components", main)
    Buttons("components", main)
    store := Remote(tree, 4096)
    try {
        items := store.Items(tree)
        for i, item in items
            Out("tree`tbefore`t" (i - 1) "`t" item.image "`t" Flat(item.text))
        Descriptions(main, tree, items)
        name := Opts.Get("untick", "")
        wantTicked := false
        if (name = "") {
            name := Opts.Get("tick", "")
            wantTicked := true
        }
        if (name != "")
            SetTreeBox(tree, items[IndexOf(items, name)], wantTicked)
        for i, item in store.Items(tree)
            Out("tree`tafter`t" (i - 1) "`t" item.image "`t" Flat(item.text))
    } finally {
        store.Free()
    }
    Press(main, 1, "components")

    finish := WaitPage("Completed", Number(Opts["installWait"]))
    Out("page`tfinish`t" Flat(WinGetTitle("ahk_id " finish)))
    WaitCtl(finish, "Button", "Run AIM", 10)
    Statics("finish", finish)
    Buttons("finish", finish)
    Boxes("before", finish)
    SetBox(finish, "Run AIM", Opts.Get("run", "on") = "on")
    SetBox(finish, "Start when I sign in", Opts.Get("signin", "off") = "on")
    Boxes("after", finish)
    Press(finish, 1, "finish")

    started := A_TickCount
    if (!WinWaitClose("ahk_id " finish, , 90))
        throw Error("the installer window did not close within 90 seconds of Finish")
    Out("closed`t" Round((A_TickCount - started) / 1000, 1))
}

; ---- windows and controls -----------------------------------------------------------------------------------------------------

; the installer's main window whose title holds `part`, waited for up to `secs` seconds
WaitPage(part, secs) {
    deadline := A_TickCount + secs * 1000
    while (A_TickCount < deadline) {
        for hwnd in WinGetList("ahk_exe " ExeName " ahk_class #32770") {
            if (InStr(WinGetTitle("ahk_id " hwnd), part))
                return hwnd
        }
        Sleep(250)
    }
    throw Error("no installer window with '" part "' in its title within " secs " seconds")
}

; the page's own control, waited for up to `secs` seconds after the page's title matched (the installer sets the caption of a page before its controls exist)
WaitCtl(win, cls, text, secs) {
    deadline := A_TickCount + secs * 1000
    while (true) {
        h := FindCtl(win, cls, text)
        if (h)
            return h
        if (A_TickCount >= deadline)
            break
        Sleep(250)
    }
    throw Error("no control of class '" cls "'" (text = "" ? "" : " with the text '" text "'") " appeared on the page within " secs " seconds")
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

Press(win, id, page) {
    btn := DllCall("GetDlgItem", "Ptr", win, "Int", id, "Ptr")
    if (!btn)
        throw Error("there is no button with the id " id " on the " page " page")
    Out("pressed`t" page "`t" id "`t" Flat(ControlGetText(btn)))
    ControlClick(btn)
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
; (mask 0, item 4, text pointer 16, text size 20), 64 bit program 56 bytes (item 8, text pointer 24, text size 32). The text goes at +64.
class Remote {
    __New(hwnd, size) {
        pid := WinGetPID("ahk_id " hwnd)
        ; PROCESS_VM_OPERATION | VM_READ | VM_WRITE | QUERY_INFORMATION
        this.proc := DllCall("OpenProcess", "UInt", 0x0438, "Int", 0, "UInt", pid, "Ptr")
        if (!this.proc)
            throw Error("the installer's process could not be opened (" A_LastError ")")
        wow := 0
        DllCall("IsWow64Process", "Ptr", this.proc, "Int*", &wow)
        this.wow := wow
        ; MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE
        this.addr := DllCall("VirtualAllocEx", "Ptr", this.proc, "Ptr", 0, "UPtr", size, "UInt", 0x3000, "UInt", 4, "Ptr")
        if (!this.addr) {
            DllCall("CloseHandle", "Ptr", this.proc)
            throw Error("no memory could be taken in the installer's process (" A_LastError ")")
        }
    }

    Free() {
        DllCall("VirtualFreeEx", "Ptr", this.proc, "Ptr", this.addr, "UPtr", 0, "UInt", 0x8000)
        DllCall("CloseHandle", "Ptr", this.proc)
    }

    Write(buf, offset := 0) {
        DllCall("WriteProcessMemory", "Ptr", this.proc, "Ptr", this.addr + offset, "Ptr", buf, "UPtr", buf.Size, "Ptr", 0)
    }

    Read(buf, offset := 0) {
        DllCall("ReadProcessMemory", "Ptr", this.proc, "Ptr", this.addr + offset, "Ptr", buf, "UPtr", buf.Size, "Ptr", 0)
    }

    ; the line's text (read through the installer's memory) and its state image (by message)
    Item(tree, h) {
        pw := this.wow ? 4 : 8
        ptr := this.wow ? "UInt" : "Ptr"
        buf := Buffer(64, 0)
        NumPut("UInt", 0x11, buf, 0)
        NumPut(ptr, h, buf, pw)
        NumPut(ptr, this.addr + 64, buf, pw + pw + 8)
        NumPut("Int", 512, buf, pw + pw + 8 + pw)
        this.Write(buf)
        SendMessage(0x113E, 0, this.addr, tree)
        text := Buffer(1024, 0)
        this.Read(text, 64)
        return {h: h, image: TreeState(tree, h), text: StrGet(text, "UTF-16")}
    }

    ; every line of the tree, top level, in order
    Items(tree) {
        found := []
        h := SendMessage(0x110A, 0, 0, tree)
        while (h && found.Length < 200) {
            found.Push(this.Item(tree, h))
            h := SendMessage(0x110A, 1, h, tree)
        }
        return found
    }

}

; ---- what an error leaves to read -----------------------------------------------------------------------------------------------------

; every window of each program named in `exe` (names separated by commas), with every control's class, text and state
Dump() {
    try {
        for name in StrSplit(ExeName, ",") {
            for hwnd in WinGetList("ahk_exe " name) {
                Out("dump`twindow`t" hwnd "`t" WinGetClass("ahk_id " hwnd) "`t" Flat(WinGetTitle("ahk_id " hwnd)))
                for h in WinGetControlsHwnd("ahk_id " hwnd) {
                    cls := WinGetClass("ahk_id " h)
                    checked := ""
                    if (cls = "Button")
                        try checked := ControlGetChecked(h)
                    Out("dump`tcontrol`t" cls "`t" Flat(SubStr(ControlGetText(h), 1, 200)) "`tchecked=" checked "`tenabled=" ControlGetEnabled(h))
                }
            }
        }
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

OnError(Uncaught)

try {
    mode := Opts.Get("mode", "drive")
    if (mode = "close")
        CloseWindows()
    else if (mode = "dump")
        Dump()
    else
        Drive()
} catch Error as e {
    Out("error`t" Flat(e.Message " (" e.What ")"))
    Dump()
    ExitApp(1)
}
ExitApp(0)
