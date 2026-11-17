// `aim-helper.exe entry <program> [args...]`: the Windows image's entry (Dockerfile.windows CMD). It starts AIM's supervisor (`node start.mjs`)
// and turns the stop Windows gives a container into AIM's orderly stop.
//
// Why it exists (Jenkins build 11, the start check of v1.18.4): `docker stop` of the Windows image ended node.exe with 0xC000013A
// (STATUS_CONTROL_C_EXIT) and none of the supervisor's stop ran. Docker stops a Windows container by shutting its compute system down
// (moby's libcontainerd, `hcsContainer.Shutdown()` for every signal but SIGKILL), and Windows then sends CTRL_SHUTDOWN_EVENT. libuv's console
// handler (src/win/signal.c) maps Ctrl+C to SIGINT, Ctrl+Break to SIGBREAK and the console closing to SIGHUP, and returns FALSE for
// CTRL_LOGOFF_EVENT and CTRL_SHUTDOWN_EVENT ("only sent to services"), so the default handler calls ExitProcess(STATUS_CONTROL_C_EXIT): Node
// cannot see the event, whatever start.mjs listens for.
//
// What this mode does about it:
//   - asks Windows to shut this process down FIRST (SetProcessShutdownParameters 0x3FF, the top of the applications' range; every other
//     process is at the default 0x280), once AIM is started (so the level cannot pass to AIM), so the event reaches this entry before AIM;
//   - registers a console control handler for every event AND a hidden top-level window for WM_QUERYENDSESSION/WM_ENDSESSION: Microsoft
//     documents that a console program that loads user32.dll (the .NET runtime does) is not called for CTRL_SHUTDOWN_EVENT and gets the
//     window messages instead (SetConsoleCtrlHandler, Remarks). Whichever arrives first starts the stop and the log names it;
//   - starts the program with a pipe as its stdin and this process's own stdout and stderr (so AIM's lines reach `docker logs` as they did, in
//     the order they are written), in a process group of its own, with AIM_HELPER_ENTRY=1, which tells start.mjs that a stop arrives as the line
//     "stop" on its stdin (or as its stdin closing, when this entry is gone);
//   - on a stop: writes "stop", then holds the handler (the system ends a process when its handler returns) until the supervisor has exited,
//     and exits with its exit code. A stop that has not finished after the budget (AIM_ENTRY_STOP_MS, default 60 s: inside `docker stop -t 90`; the arithmetic is at DefaultBudgetMs)
//     is cut: the supervisor is ended, which ends its helper's kill-on-close job and with it everything AIM started, and this entry exits 1
//     after saying so.
// When the stop plumbing cannot be set up (a pipe or a handle that cannot be made) it says so in one line and starts the program the plain
// way, as the image did before (with this entry's stdout and stderr): a stop is then a hard end again. The image REQUIRES this entry: an exec-form
// CMD has no fallback, so a base without the .NET Framework 4 CLR is refused by the base check (scripts/ci-images-base.mjs).
//
// Every line it writes goes to stderr as "aim-helper entry: +<seconds since it started> s: <what>".
using System;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace AimHelper
{
    /// <summary>The program the entry runs, as the stop sees it: a seam, so the self-test drives the stop without a process.</summary>
    internal interface IEntryChild
    {
        /// <summary>Writes the stop line to the program's stdin. False, with the reason, when it could not.</summary>
        bool AskToStop(out string why);

        /// <summary>Waits up to <paramref name="ms"/> for the program to exit; true once it has.</summary>
        bool WaitForExit(int ms);

        /// <summary>The program's exit code, once it has exited.</summary>
        int ExitCode { get; }

        /// <summary>Ends the program at once (its exit code is then 1).</summary>
        void End();
    }

    /// <summary>
    /// The stop, shared by the console handler's thread, the window's thread and the main thread: the first event starts it (once), a later one
    /// is only noted, and whoever sees the program end first says how it ended, once.
    /// </summary>
    internal sealed class EntryStop
    {
        /// <summary>The exit code of an entry whose stop was cut.</summary>
        public const int CutExitCode = 1;

        private readonly int budgetMs;
        private readonly Action<string> log;
        private readonly Func<double> seconds;
        private readonly object gate = new object();
        private IEntryChild child;
        private bool begun;
        private bool asked;
        private bool cut;
        private bool finished;
        private int finalCode;
        private double begunAt;

        public EntryStop(int budgetMs, Action<string> log, Func<double> seconds)
        {
            this.budgetMs = budgetMs;
            this.log = log;
            this.seconds = seconds;
        }

        public int BudgetMs
        {
            get { return budgetMs; }
        }

        public bool Begun
        {
            get
            {
                lock (gate)
                {
                    return begun;
                }
            }
        }

        /// <summary>The program has been started: a stop that came before it is passed on now.</summary>
        public void Attach(IEntryChild started)
        {
            bool pending;
            lock (gate)
            {
                child = started;
                pending = begun && !asked;
            }
            if (pending)
            {
                Ask();
            }
        }

        /// <summary>
        /// A stop event arrived (`what` names it). The first one asks the program to stop and starts the budget's watch; a later one is noted.
        /// </summary>
        public void Begin(string what)
        {
            bool first;
            bool ready;
            lock (gate)
            {
                first = !begun;
                if (first)
                {
                    begun = true;
                    begunAt = seconds();
                }
                ready = child != null;
            }
            if (!first)
            {
                log(what + " arrived during the stop: still waiting for AIM");
                return;
            }
            log(what + " arrived: asking AIM to stop (the line \"stop\" on the supervisor's stdin); waiting up to " + Seconds(budgetMs) + " s for it to exit");
            if (ready)
            {
                Ask();
            }
            else
            {
                log("AIM is not started yet: it is asked as soon as it is");
            }
            Thread watch = new Thread(Watch);
            watch.IsBackground = true;
            watch.Start();
        }

        private void Ask()
        {
            IEntryChild target;
            lock (gate)
            {
                if (asked || child == null)
                {
                    return;
                }
                asked = true;
                target = child;
            }
            string why;
            if (target.AskToStop(out why))
            {
                log("the stop line was written");
            }
            else
            {
                log("the stop line could not be written (" + why + "): waiting for AIM to end by itself");
            }
        }

        /// <summary>The budget: a program that has not exited by its end is ended, and the stop is reported as cut.</summary>
        private void Watch()
        {
            IEntryChild target = WaitForChild(budgetMs);
            if (target == null)
            {
                return;
            }
            double left = budgetMs - ((seconds() - begunAt) * 1000);
            if (target.WaitForExit(left > 0 ? (int)left : 0))
            {
                return;
            }
            lock (gate)
            {
                if (finished)
                {
                    return;
                }
                cut = true;
            }
            log("CUT: AIM had not stopped " + Seconds(budgetMs) + " s after the stop began; ending the supervisor (its helper's job ends everything it started)");
            target.End();
        }

        private IEntryChild WaitForChild(int ms)
        {
            Stopwatch waited = Stopwatch.StartNew();
            while (true)
            {
                lock (gate)
                {
                    if (child != null)
                    {
                        return child;
                    }
                }
                if (waited.ElapsedMilliseconds > ms)
                {
                    return null;
                }
                Thread.Sleep(50);
            }
        }

        /// <summary>
        /// The program has exited: the exit code this entry ends with (the program's, or CutExitCode after a cut), said once when a stop was under way,
        /// and also when the program ended with a code other than 0 while no stop had reached this entry (it was ended by something this entry never saw:
        /// at a shutdown, the event reaching node and not this entry).
        /// </summary>
        public int Finish()
        {
            lock (gate)
            {
                if (finished)
                {
                    return finalCode;
                }
                finished = true;
                finalCode = cut ? CutExitCode : child.ExitCode;
                if (begun)
                {
                    double took = seconds() - begunAt;
                    log((cut ? "the stop was CUT: " : "") + "AIM exited with " + Code(child.ExitCode) + ", " + took.ToString("0.0", CultureInfo.InvariantCulture) + " s after the stop began; this entry exits " + Code(finalCode));
                }
                else if (finalCode != 0)
                {
                    log("AIM exited with " + Code(finalCode) + " and no stop event had reached this entry; this entry exits " + Code(finalCode));
                }
                return finalCode;
            }
        }

        /// <summary>
        /// What a handler that must not return before AIM is down does (the console closing, a logoff, a shutdown, WM_ENDSESSION): waits for the
        /// program to exit (the budget and a few seconds for the cut to take effect), then hands back the code to exit with.
        /// </summary>
        public int Hold()
        {
            IEntryChild target = WaitForChild(budgetMs);
            if (target == null)
            {
                log("AIM was never started: exiting " + CutExitCode);
                return CutExitCode;
            }
            if (!target.WaitForExit(budgetMs + 5000))
            {
                log("AIM is still running after the stop's budget and its cut: exiting " + CutExitCode + "; Windows ends what is left");
                return CutExitCode;
            }
            return Finish();
        }

        /// <summary>An exit code as Windows prints it: unsigned, and in hex beside it (3221225786 (0xC000013A)).</summary>
        public static string Code(int code)
        {
            uint value = unchecked((uint)code);
            return value + " (0x" + value.ToString("X8", CultureInfo.InvariantCulture) + ")";
        }

        private static string Seconds(int ms)
        {
            return (ms / 1000.0).ToString("0.#", CultureInfo.InvariantCulture);
        }
    }

    internal static class Entry
    {
        /// <summary>The variable the supervisor reads (scripts/start.mjs, ENTRY_ENV): its stop arrives on stdin.</summary>
        public const string EntryVariable = "AIM_HELPER_ENTRY";

        /// <summary>
        /// The budget's variable and its default. The arithmetic (one place; Dockerfile.windows and scripts/ci-images.mjs STOP_TIMEOUT_S follow it):
        /// a stop the supervisor finishes takes at most its kill delay (38 s, after which it ends every child by force) + the job's release (5 s
        /// request + 5 s close) + the web's end (3 s by its handle) = 51 s, and an import's stop about 36 s (the worker's 30 s grace + 5 s for its
        /// notifications); so 60 s leaves 9 s over the worst stop that ends by itself and 24 s over an import's. Docker is told `-t 90`: 30 s over
        /// this budget for the compute system's shutdown to reach this entry and for the entry's own exit, so the cut is this entry's and is said.
        /// Windows' own wait is raised to 120 s in the image, past both, so neither is cut short by it.
        /// </summary>
        public const string BudgetVariable = "AIM_ENTRY_STOP_MS";
        public const int DefaultBudgetMs = 60000;
        public const int MaxBudgetMs = 3600000;

        /// <summary>The first-shutdown end of the applications' range (SetProcessShutdownParameters).</summary>
        public const uint FirstShutdownLevel = 0x3FF;

        public const uint CtrlC = 0;
        public const uint CtrlBreak = 1;
        public const uint CtrlClose = 2;
        public const uint CtrlLogoff = 5;
        public const uint CtrlShutdown = 6;

        private const uint ShutdownNoRetry = 0x1;
        private const int StdInput = -10;
        private const int StdOutput = -11;
        private const int StdError = -12;
        private const uint StartfUseStdHandles = 0x100;
        private const uint CreateNewProcessGroup = 0x200;
        private const uint HandleFlagInherit = 0x1;
        private const uint DuplicateSameAccess = 0x2;
        private const uint Infinite = 0xFFFFFFFF;
        private const uint WaitObject0 = 0;
        private const uint SpiGetWaitToKillTimeout = 0x007A;
        private const uint SpiGetWaitToKillServiceTimeout = 0x007C;
        private const uint WmQueryEndSession = 0x0011;
        private const uint WmEndSession = 0x0016;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInformation
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        private delegate IntPtr WindowProcedure(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct WindowClass
        {
            public uint cbSize;
            public uint style;
            public WindowProcedure lpfnWndProc;
            public int cbClsExtra;
            public int cbWndExtra;
            public IntPtr hInstance;
            public IntPtr hIcon;
            public IntPtr hCursor;
            public IntPtr hbrBackground;
            public string lpszMenuName;
            public string lpszClassName;
            public IntPtr hIconSm;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Message
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public int x;
            public int y;
        }

        private delegate bool ConsoleCtrlHandler(uint controlType);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetConsoleCtrlHandler(ConsoleCtrlHandler handler, bool add);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetProcessShutdownParameters(uint level, uint flags);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessShutdownParameters(out uint level, out uint flags);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation information);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SecurityAttributes attributes, uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int which);

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint ms);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool WriteFile(IntPtr handle, byte[] buffer, uint count, out uint written, IntPtr overlapped);

        [DllImport("kernel32.dll")]
        private static extern void ExitProcess(uint code);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SystemParametersInfoW(uint action, uint uiParam, ref uint value, uint winIni);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern ushort RegisterClassExW(ref WindowClass windowClass);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateWindowExW(uint exStyle, string className, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

        [DllImport("user32.dll")]
        private static extern int GetMessageW(out Message message, IntPtr window, uint min, uint max);

        [DllImport("user32.dll")]
        private static extern bool TranslateMessage(ref Message message);

        [DllImport("user32.dll")]
        private static extern IntPtr DispatchMessageW(ref Message message);

        [DllImport("user32.dll")]
        private static extern IntPtr DefWindowProcW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GetModuleHandleW(string name);

        // Kept in fields: the native side holds only pointers to these delegates, and a collected one would crash the entry.
        private static ConsoleCtrlHandler ctrlHandler;
        private static WindowProcedure windowProcedure;
        private static EntryStop stop;
        private static Stopwatch clock;
        private static readonly object writeGate = new object();

        /// <summary>The name of a console control event, for the log.</summary>
        public static string EventName(uint type)
        {
            switch (type)
            {
                case CtrlC:
                    return "CTRL_C_EVENT (0)";
                case CtrlBreak:
                    return "CTRL_BREAK_EVENT (1)";
                case CtrlClose:
                    return "CTRL_CLOSE_EVENT (2)";
                case CtrlLogoff:
                    return "CTRL_LOGOFF_EVENT (5)";
                case CtrlShutdown:
                    return "CTRL_SHUTDOWN_EVENT (6)";
                default:
                    return "console control event " + type;
            }
        }

        /// <summary>
        /// Whether a handler for this event must hold until AIM is down: Windows ends the process when the handler of the console closing, a
        /// logoff or a shutdown returns (HandlerRoutine, Remarks). Ctrl+C and Ctrl+Break have no time-out and the process lives on, so the
        /// handler returns at once and the main thread exits with AIM's code.
        /// </summary>
        public static bool MustHold(uint type)
        {
            return type != CtrlC && type != CtrlBreak;
        }

        /// <summary>The stop's budget in ms from the variable's text: a whole number 1..MaxBudgetMs, else the default (`why` says what was wrong).</summary>
        public static int BudgetOf(string raw, out string why)
        {
            why = null;
            if (string.IsNullOrEmpty(raw))
            {
                return DefaultBudgetMs;
            }
            int value;
            if (!int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out value) || value < 1 || value > MaxBudgetMs)
            {
                why = BudgetVariable + "=" + raw + " is not a whole number of milliseconds from 1 to " + MaxBudgetMs + "; using " + DefaultBudgetMs;
                return DefaultBudgetMs;
            }
            return value;
        }

        /// <summary>One argument quoted the way CommandLineToArgvW and the C runtime read it back (backslashes doubled only before a quote).</summary>
        public static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0)
            {
                return arg;
            }
            StringBuilder quoted = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    slashes++;
                    continue;
                }
                if (c == '"')
                {
                    quoted.Append('\\', (slashes * 2) + 1);
                }
                else
                {
                    quoted.Append('\\', slashes);
                }
                slashes = 0;
                quoted.Append(c);
            }
            quoted.Append('\\', slashes * 2);
            quoted.Append('"');
            return quoted.ToString();
        }

        /// <summary>The command line of `program args...`: each part quoted by Quote, separated by one space.</summary>
        public static string CommandLine(string[] parts)
        {
            StringBuilder line = new StringBuilder();
            for (int i = 0; i < parts.Length; i++)
            {
                if (i > 0)
                {
                    line.Append(' ');
                }
                line.Append(Quote(parts[i]));
            }
            return line.ToString();
        }

        private static void Log(string line)
        {
            double at = clock == null ? 0 : clock.Elapsed.TotalSeconds;
            lock (writeGate)
            {
                Console.Error.WriteLine("aim-helper entry: +" + at.ToString("0.0", CultureInfo.InvariantCulture) + " s: " + line);
                Console.Error.Flush();
            }
        }

        private static double Now()
        {
            return clock.Elapsed.TotalSeconds;
        }

        /// <summary>`aim-helper.exe entry <program> [args...]`: runs the program and turns a stop event into its orderly stop. Returns the exit code.</summary>
        public static int Run(string[] args)
        {
            clock = Stopwatch.StartNew();
            if (args.Length < 2)
            {
                Log("usage: aim-helper.exe entry <program> [args...]");
                return 2;
            }
            string[] program = new string[args.Length - 1];
            Array.Copy(args, 1, program, 0, program.Length);

            string why;
            int budget = BudgetOf(Environment.GetEnvironmentVariable(BudgetVariable), out why);
            if (why != null)
            {
                Log(why);
            }
            stop = new EntryStop(budget, Log, Now);
            Log("Windows waits " + TimeoutText(SpiGetWaitToKillServiceTimeout) + " for a service process (WaitToKillServiceTimeout) and " + TimeoutText(SpiGetWaitToKillTimeout) + " for an application (WaitToKillAppTimeout) at a shutdown; this entry gives a stop " + budget + " ms");

            ctrlHandler = OnControl;
            if (!SetConsoleCtrlHandler(ctrlHandler, true))
            {
                Log("could not register the console control handler (Win32 error " + Marshal.GetLastWin32Error() + "): only the window messages can start a stop");
            }
            Thread window = new Thread(WindowLoop);
            window.IsBackground = true;
            window.Start();

            IntPtr process;
            ProcessChild child = StartWithStopPipe(program, out process);
            if (child == null)
            {
                process = StartPlain(program);
                if (process == IntPtr.Zero)
                {
                    return 1;
                }
                child = new ProcessChild(process, IntPtr.Zero);
            }
            stop.Attach(child);
            TakeFirstShutdownLevel();
            WaitForSingleObject(process, Infinite);
            return stop.Finish();
        }

        /// <summary>
        /// Asks Windows to shut this process down before every other one, AFTER the program is started. Microsoft documents that "all processes start at
        /// shutdown level 0x280" and that the level is set "for the currently calling process", and says nothing about what CreateProcess hands a child;
        /// raised only once the program exists, the level cannot have reached the program or anything it starts, whatever csrss does with children. The
        /// level is read back (GetProcessShutdownParameters reads only the calling process's own) and said, so the log shows the order Windows holds.
        /// </summary>
        private static void TakeFirstShutdownLevel()
        {
            if (!SetProcessShutdownParameters(FirstShutdownLevel, ShutdownNoRetry))
            {
                Log("could not ask Windows to shut this process down first (Win32 error " + Marshal.GetLastWin32Error() + "): AIM may get a shutdown before this entry has asked it to stop");
                return;
            }
            uint level;
            uint flags;
            if (GetProcessShutdownParameters(out level, out flags))
            {
                Log("this entry shuts down at level 0x" + level.ToString("X3", CultureInfo.InvariantCulture) + " (set after AIM was started, which keeps the default 0x280): Windows tells it of a shutdown before AIM");
            }
            else
            {
                Log("this entry asked for shutdown level 0x" + FirstShutdownLevel.ToString("X3", CultureInfo.InvariantCulture) + " but could not read it back (Win32 error " + Marshal.GetLastWin32Error() + ")");
            }
        }

        private static string TimeoutText(uint action)
        {
            uint value = 0;
            try
            {
                if (SystemParametersInfoW(action, 0, ref value, 0))
                {
                    return value + " ms";
                }
                return "an unknown time (SystemParametersInfo failed, Win32 error " + Marshal.GetLastWin32Error() + ")";
            }
            catch (Exception e)
            {
                return "an unknown time (" + e.Message + ")";
            }
        }

        /// <summary>
        /// Starts the program with a pipe as its stdin (this entry keeps the write end) and this process's stdout and stderr, and AIM_HELPER_ENTRY=1.
        /// Null, after one line, when any part of that cannot be made: the caller starts it the plain way.
        /// </summary>
        private static ProcessChild StartWithStopPipe(string[] program, out IntPtr process)
        {
            process = IntPtr.Zero;
            IntPtr read = IntPtr.Zero;
            IntPtr write = IntPtr.Zero;
            IntPtr output = IntPtr.Zero;
            IntPtr error = IntPtr.Zero;
            try
            {
                SecurityAttributes inheritable = new SecurityAttributes();
                inheritable.nLength = Marshal.SizeOf(typeof(SecurityAttributes));
                inheritable.bInheritHandle = 1;
                if (!CreatePipe(out read, out write, ref inheritable, 0))
                {
                    throw Failure("CreatePipe");
                }
                if (!SetHandleInformation(write, HandleFlagInherit, 0))
                {
                    throw Failure("SetHandleInformation");
                }
                output = Inheritable(GetStdHandle(StdOutput));
                error = Inheritable(GetStdHandle(StdError));

                StartupInfo startup = new StartupInfo();
                startup.cb = Marshal.SizeOf(typeof(StartupInfo));
                startup.dwFlags = StartfUseStdHandles;
                startup.hStdInput = read;
                startup.hStdOutput = output;
                startup.hStdError = error;
                Environment.SetEnvironmentVariable(EntryVariable, "1");
                ProcessInformation information;
                // A process group of its own: a Ctrl+C or Ctrl+Break aimed at this entry's group (an interactive `docker run -it`, the tests) reaches the
                // supervisor only as the stop line, one path for every stop. It still shares this entry's console, if there is one.
                bool created = CreateProcessW(program[0], new StringBuilder(CommandLine(program)), IntPtr.Zero, IntPtr.Zero, true, CreateNewProcessGroup, IntPtr.Zero, null, ref startup, out information);
                if (!created)
                {
                    Exception failure = Failure("CreateProcess");
                    Environment.SetEnvironmentVariable(EntryVariable, null);
                    throw failure;
                }
                CloseHandle(information.hThread);
                process = information.hProcess;
                Log("started " + CommandLine(program) + " (pid " + information.dwProcessId + "); a stop reaches it as the line \"stop\" on its stdin");
                ProcessChild child = new ProcessChild(process, write);
                write = IntPtr.Zero;
                return child;
            }
            catch (Exception e)
            {
                Log("could not start " + CommandLine(program) + " with a stop pipe (" + e.Message + "): starting it the plain way; a docker stop then ends AIM hard");
                if (write != IntPtr.Zero)
                {
                    CloseHandle(write);
                }
                return null;
            }
            finally
            {
                // The program has its own copies now (or was never started): these ends are not this entry's to keep.
                if (read != IntPtr.Zero)
                {
                    CloseHandle(read);
                }
                if (output != IntPtr.Zero)
                {
                    CloseHandle(output);
                }
                if (error != IntPtr.Zero)
                {
                    CloseHandle(error);
                }
            }
        }

        /// <summary>
        /// The image's start before this entry existed: the program inherits this process's console, and this entry's stdin, stdout and stderr are handed
        /// down as they are (in a container without a TTY they are pipes, which a child gets only through STARTF_USESTDHANDLES, so AIM's lines still reach
        /// `docker logs`). Nothing is forwarded. A standard handle that cannot be copied is left out (the program then has none of that one).
        /// </summary>
        private static IntPtr StartPlain(string[] program)
        {
            StartupInfo startup = new StartupInfo();
            startup.cb = Marshal.SizeOf(typeof(StartupInfo));
            startup.dwFlags = StartfUseStdHandles;
            startup.hStdInput = InheritableOrZero(StdInput);
            startup.hStdOutput = InheritableOrZero(StdOutput);
            startup.hStdError = InheritableOrZero(StdError);
            try
            {
                ProcessInformation information;
                if (!CreateProcessW(program[0], new StringBuilder(CommandLine(program)), IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref startup, out information))
                {
                    Log("could not start " + CommandLine(program) + ": " + Failure("CreateProcess").Message);
                    return IntPtr.Zero;
                }
                CloseHandle(information.hThread);
                Log("started " + CommandLine(program) + " (pid " + information.dwProcessId + ") without a stop pipe");
                return information.hProcess;
            }
            finally
            {
                foreach (IntPtr handle in new IntPtr[] { startup.hStdInput, startup.hStdOutput, startup.hStdError })
                {
                    if (handle != IntPtr.Zero)
                    {
                        CloseHandle(handle);
                    }
                }
            }
        }

        private static IntPtr InheritableOrZero(int which)
        {
            try
            {
                return Inheritable(GetStdHandle(which));
            }
            catch (InvalidOperationException e)
            {
                Log("the plain start goes without standard handle " + which + " (" + e.Message + ")");
                return IntPtr.Zero;
            }
        }

        /// <summary>An inheritable copy of a standard handle; zero for a missing one (the program then has none either).</summary>
        private static IntPtr Inheritable(IntPtr handle)
        {
            if (handle == IntPtr.Zero || handle == new IntPtr(-1))
            {
                return IntPtr.Zero;
            }
            IntPtr copy;
            if (!DuplicateHandle(GetCurrentProcess(), handle, GetCurrentProcess(), out copy, 0, true, DuplicateSameAccess))
            {
                throw Failure("DuplicateHandle");
            }
            return copy;
        }

        private static Exception Failure(string api)
        {
            int error = Marshal.GetLastWin32Error();
            return new InvalidOperationException(api + " failed: " + new System.ComponentModel.Win32Exception(error).Message + " (Win32 error " + error + ")");
        }

        /// <summary>The console control handler: every event starts the stop; the ones Windows ends the process after hold until AIM is down.</summary>
        private static bool OnControl(uint type)
        {
            stop.Begin(EventName(type));
            if (!MustHold(type))
            {
                return true;
            }
            ExitWith(stop.Hold());
            return true;
        }

        private static void ExitWith(int code)
        {
            lock (writeGate)
            {
                Console.Error.Flush();
            }
            ExitProcess((uint)code);
        }

        /// <summary>The hidden window that gets WM_QUERYENDSESSION and WM_ENDSESSION when Windows treats this process as a windowed one.</summary>
        private static void WindowLoop()
        {
            try
            {
                windowProcedure = OnWindowMessage;
                WindowClass windowClass = new WindowClass();
                windowClass.cbSize = (uint)Marshal.SizeOf(typeof(WindowClass));
                windowClass.lpfnWndProc = windowProcedure;
                windowClass.hInstance = GetModuleHandleW(null);
                windowClass.lpszClassName = "AimHelperEntry";
                if (RegisterClassExW(ref windowClass) == 0)
                {
                    throw Failure("RegisterClassEx");
                }
                // A top-level window (no parent, not message-only), never shown: the end-session messages go to top-level windows.
                IntPtr window = CreateWindowExW(0, "AimHelperEntry", "aim-helper entry", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, windowClass.hInstance, IntPtr.Zero);
                if (window == IntPtr.Zero)
                {
                    throw Failure("CreateWindowEx");
                }
                Log("the hidden window for the end-session messages is ready");
                Message message;
                while (GetMessageW(out message, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref message);
                    DispatchMessageW(ref message);
                }
            }
            catch (Exception e)
            {
                Log("no hidden window for the end-session messages (" + e.Message + "): only the console control handler can start a stop");
            }
        }

        private static IntPtr OnWindowMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam)
        {
            if (message == WmQueryEndSession)
            {
                stop.Begin("WM_QUERYENDSESSION");
                return new IntPtr(1);
            }
            if (message == WmEndSession && wParam != IntPtr.Zero)
            {
                // The session ends when this returns: hold until AIM is down.
                stop.Begin("WM_ENDSESSION");
                ExitWith(stop.Hold());
                return IntPtr.Zero;
            }
            return DefWindowProcW(window, message, wParam, lParam);
        }

        /// <summary>The started program: its process handle and the write end of its stdin.</summary>
        private sealed class ProcessChild : IEntryChild
        {
            private readonly IntPtr process;
            private IntPtr stdin;
            private readonly object writeLock = new object();

            public ProcessChild(IntPtr process, IntPtr stdin)
            {
                this.process = process;
                this.stdin = stdin;
            }

            public bool AskToStop(out string why)
            {
                why = null;
                lock (writeLock)
                {
                    if (stdin == IntPtr.Zero)
                    {
                        why = "it was started without a stop pipe";
                        return false;
                    }
                    byte[] line = Encoding.ASCII.GetBytes("stop\n");
                    uint written;
                    if (!WriteFile(stdin, line, (uint)line.Length, out written, IntPtr.Zero) || written != line.Length)
                    {
                        why = Failure("WriteFile").Message;
                        return false;
                    }
                    return true;
                }
            }

            public bool WaitForExit(int ms)
            {
                return WaitForSingleObject(process, (uint)Math.Max(0, ms)) == WaitObject0;
            }

            public int ExitCode
            {
                get
                {
                    uint code;
                    return GetExitCodeProcess(process, out code) ? unchecked((int)code) : -1;
                }
            }

            public void End()
            {
                if (!TerminateProcess(process, EntryStop.CutExitCode))
                {
                    Log("could not end the supervisor: " + Failure("TerminateProcess").Message);
                }
            }
        }
    }
}
