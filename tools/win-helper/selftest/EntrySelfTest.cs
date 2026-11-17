// The entry's self-test (Task WINSTOP), run by EjectSequenceSelfTest's Main: what the image's entry (Entry.cs) does with each console event and
// with its program, against a fake program, for the parts no test can raise at a real process. GenerateConsoleCtrlEvent sends only Ctrl+C and
// Ctrl+Break, so the console closing, a logoff and a shutdown (the event `docker stop` gives a Windows container) are proven here: the stop is
// asked once, the handler holds until the program is down and hands back its exit code, and a program that does not stop within the budget is
// ended and the stop is reported as cut. The real entry with Ctrl+Break over the real tree is scripts/start-entry.test.mjs.
using System;
using System.Collections.Generic;
using System.Threading;

namespace AimHelper
{
    internal sealed class FakeEntryChild : IEntryChild
    {
        public readonly List<string> Calls = new List<string>();
        public readonly ManualResetEvent Exited = new ManualResetEvent(false);
        public bool StopsWhenAsked = true;
        public bool PipeBroken;
        public int Code;

        public bool AskToStop(out string why)
        {
            lock (Calls)
            {
                Calls.Add("ask");
            }
            if (PipeBroken)
            {
                why = "the pipe is broken";
                return false;
            }
            why = null;
            if (StopsWhenAsked)
            {
                Exited.Set();
            }
            return true;
        }

        public bool WaitForExit(int ms)
        {
            return Exited.WaitOne(ms);
        }

        public int ExitCode
        {
            get { return Code; }
        }

        public void End()
        {
            lock (Calls)
            {
                Calls.Add("end");
            }
            Code = 1;
            Exited.Set();
        }
    }

    internal static class EntrySelfTest
    {
        private static int cases;
        private static int failures;

        private static void Check(string name, bool condition, string why)
        {
            cases++;
            if (condition)
            {
                Console.WriteLine("ok entry: " + name);
            }
            else
            {
                failures++;
                Console.WriteLine("FAIL entry: " + name + ": " + why);
            }
        }

        private static EntryStop NewStop(int budgetMs, List<string> lines)
        {
            return new EntryStop(budgetMs, delegate (string line) { lock (lines) { lines.Add(line); } }, delegate { return 0.0; });
        }

        private static string Joined(List<string> lines)
        {
            lock (lines)
            {
                return string.Join(" | ", lines.ToArray());
            }
        }

        private static bool Has(List<string> lines, string piece)
        {
            lock (lines)
            {
                foreach (string line in lines)
                {
                    if (line.Contains(piece))
                    {
                        return true;
                    }
                }
                return false;
            }
        }

        public static int Run(out int count)
        {
            cases = 0;
            failures = 0;

            // ---- which events hold the handler ----
            Check("Ctrl+C and Ctrl+Break return at once (Windows lets the process live on)", !Entry.MustHold(Entry.CtrlC) && !Entry.MustHold(Entry.CtrlBreak), "one of them holds");
            Check("the console closing, a logoff and a shutdown hold until AIM is down (Windows ends the process when the handler returns)", Entry.MustHold(Entry.CtrlClose) && Entry.MustHold(Entry.CtrlLogoff) && Entry.MustHold(Entry.CtrlShutdown), "one of them returns at once");
            Check("the events have their names in the log", Entry.EventName(6) == "CTRL_SHUTDOWN_EVENT (6)" && Entry.EventName(2) == "CTRL_CLOSE_EVENT (2)" && Entry.EventName(5) == "CTRL_LOGOFF_EVENT (5)" && Entry.EventName(1) == "CTRL_BREAK_EVENT (1)" && Entry.EventName(0) == "CTRL_C_EVENT (0)" && Entry.EventName(9) == "console control event 9", Entry.EventName(6));
            Check("the entry asks to be shut down first: the top of the applications' range, above everyone's default 0x280", Entry.FirstShutdownLevel == 0x3FF, Entry.FirstShutdownLevel.ToString());

            // ---- the budget ----
            string why;
            Check("no budget variable gives 60 s, inside docker stop -t 90", Entry.BudgetOf(null, out why) == 60000 && why == null && Entry.BudgetOf("", out why) == 60000 && why == null, "not 60000");
            Check("a whole number of milliseconds is the budget", Entry.BudgetOf("1500", out why) == 1500 && why == null && Entry.BudgetOf("3600000", out why) == 3600000, "not taken");
            Check("anything else is said and the default used", Entry.BudgetOf("5s", out why) == 60000 && why != null && why.Contains("AIM_ENTRY_STOP_MS=5s") && Entry.BudgetOf("0", out why) == 60000 && Entry.BudgetOf("-1", out why) == 60000 && Entry.BudgetOf("3600001", out why) == 60000 && Entry.BudgetOf("1.5", out why) == 60000, "a bad budget was taken");

            // ---- the command line ----
            Check("a plain argument is not quoted", Entry.Quote("start.mjs") == "start.mjs" && Entry.Quote(@"C:\node\node.exe") == @"C:\node\node.exe", Entry.Quote("start.mjs"));
            Check("an argument with a space or nothing in it is quoted", Entry.Quote(@"C:\Program Files\x.exe") == "\"C:\\Program Files\\x.exe\"" && Entry.Quote("") == "\"\"", Entry.Quote(@"C:\Program Files\x.exe"));
            Check("quotes are escaped and backslashes doubled only before a quote, as CommandLineToArgvW reads them", Entry.Quote("a \"b\"") == "\"a \\\"b\\\"\"" && Entry.Quote(@"C:\a b\") == "\"C:\\a b\\\\\"", Entry.Quote(@"C:\a b\"));
            Check("the command line joins the quoted parts with one space", Entry.CommandLine(new string[] { @"C:\node\node.exe", "start.mjs" }) == @"C:\node\node.exe start.mjs" && Entry.CommandLine(new string[] { "n", "-e", "x y" }) == "n -e \"x y\"", Entry.CommandLine(new string[] { "n", "-e", "x y" }));

            // ---- the stop, against a fake program ----
            List<string> lines = new List<string>();
            EntryStop stop = NewStop(5000, lines);
            FakeEntryChild child = new FakeEntryChild();
            stop.Attach(child);
            stop.Begin(Entry.EventName(Entry.CtrlShutdown));
            int code = stop.Hold();
            Check("against a fake program (no test can raise CTRL_SHUTDOWN_EVENT at a real one): a shutdown asks AIM once, holds until it is down and hands back its exit code (0)", code == 0 && string.Join(",", child.Calls.ToArray()) == "ask", code + " " + string.Join(",", child.Calls.ToArray()));
            Check("the log names the event, the line written and how AIM ended", Has(lines, "CTRL_SHUTDOWN_EVENT (6) arrived: asking AIM to stop") && Has(lines, "the stop line was written") && Has(lines, "AIM exited with 0 (0x00000000), 0.0 s after the stop began; this entry exits 0 (0x00000000)"), Joined(lines));
            stop.Begin("WM_ENDSESSION");
            Check("a second event during the stop asks nothing again and is noted", string.Join(",", child.Calls.ToArray()) == "ask" && Has(lines, "WM_ENDSESSION arrived during the stop: still waiting for AIM"), Joined(lines));
            Check("the exit is said once, however many threads see it", stop.Finish() == 0 && CountOf(lines, "AIM exited with") == 1, Joined(lines));

            lines = new List<string>();
            stop = NewStop(5000, lines);
            child = new FakeEntryChild();
            child.Code = unchecked((int)3221225786u);
            stop.Attach(child);
            stop.Begin(Entry.EventName(Entry.CtrlClose));
            code = stop.Hold();
            Check("against a fake program: the console closing holds too, and AIM's own exit code is handed back as it is, written unsigned and in hex", code == unchecked((int)3221225786u) && Has(lines, "AIM exited with 3221225786 (0xC000013A),"), Joined(lines));

            lines = new List<string>();
            stop = NewStop(300, lines);
            child = new FakeEntryChild();
            child.StopsWhenAsked = false;
            stop.Attach(child);
            stop.Begin(Entry.EventName(Entry.CtrlShutdown));
            code = stop.Hold();
            Check("against a fake program: one that has not stopped within the budget is ended and the entry exits 1", code == EntryStop.CutExitCode && string.Join(",", child.Calls.ToArray()) == "ask,end", code + " " + string.Join(",", child.Calls.ToArray()));
            Check("the cut is said: when, and that the exit was after a cut", Has(lines, "CUT: AIM had not stopped 0.3 s after the stop began") && Has(lines, "the stop was CUT: AIM exited with 1 (0x00000001)"), Joined(lines));

            lines = new List<string>();
            stop = NewStop(300, lines);
            child = new FakeEntryChild();
            child.PipeBroken = true;
            stop.Attach(child);
            stop.Begin(Entry.EventName(Entry.CtrlShutdown));
            code = stop.Hold();
            Check("a stop line that cannot be written is said, and the budget still ends AIM", code == EntryStop.CutExitCode && Has(lines, "the stop line could not be written (the pipe is broken)") && string.Join(",", child.Calls.ToArray()) == "ask,end", Joined(lines));

            lines = new List<string>();
            stop = NewStop(5000, lines);
            child = new FakeEntryChild();
            stop.Begin(Entry.EventName(Entry.CtrlBreak));
            Check("a stop before AIM is started is held", child.Calls.Count == 0 && Has(lines, "AIM is not started yet: it is asked as soon as it is"), Joined(lines));
            stop.Attach(child);
            Check("and passed on as soon as it is", string.Join(",", child.Calls.ToArray()) == "ask" && stop.Hold() == 0, string.Join(",", child.Calls.ToArray()));

            lines = new List<string>();
            stop = NewStop(5000, lines);
            child = new FakeEntryChild();
            stop.Attach(child);
            child.Exited.Set();
            Check("a program that ends with 0 and no stop under way: its code, and nothing said", stop.Finish() == 0 && !stop.Begun && lines.Count == 0, Joined(lines));

            lines = new List<string>();
            stop = NewStop(5000, lines);
            child = new FakeEntryChild();
            child.Code = unchecked((int)3221225786u);
            stop.Attach(child);
            child.Exited.Set();
            Check("a program that ends with another code and no stop under way is said, in hex: something this entry never saw ended it", stop.Finish() == unchecked((int)3221225786u) && Has(lines, "AIM exited with 3221225786 (0xC000013A) and no stop event had reached this entry; this entry exits 3221225786 (0xC000013A)") && lines.Count == 1, Joined(lines));
            Check("exit codes are written unsigned with their hex", EntryStop.Code(0) == "0 (0x00000000)" && EntryStop.Code(1) == "1 (0x00000001)" && EntryStop.Code(unchecked((int)3221225786u)) == "3221225786 (0xC000013A)", EntryStop.Code(1));

            count = cases;
            return failures;
        }

        private static int CountOf(List<string> lines, string piece)
        {
            int n = 0;
            lock (lines)
            {
                foreach (string line in lines)
                {
                    if (line.Contains(piece))
                    {
                        n++;
                    }
                }
            }
            return n;
        }
    }
}
