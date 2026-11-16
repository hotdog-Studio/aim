// aim-helper.exe: the small Windows program AIM's worker (and its supervisor) talk to over stdin and stdout.
// `aim-helper.exe entry <program> [args...]` is its other mode, the Windows image's entry (Entry.cs); everything below is the protocol mode.
//
// Protocol (docs/architecture.md, "The Windows helper"): UTF-8, one JSON object per line.
//   request  { "id": <n>, "cmd": "<name>", ...args }
//   reply    { "id": <n>, "ok": true, ...result }  or  { "id": <n>, "ok": false, "code": "<CODE>", "message": "<text>" }
// A line that is not a request is answered with "id": null and the code BAD_REQUEST; the helper stays alive. A command that
// streams sends { "id": <n>, "event": "<name>", ... } lines before its final reply. Requests are read and answered in order, except
// the background commands (the wpd.* commands that talk to a device, Dispatcher.cs): they run beside the reader, so a wpd.cancel can be
// read while a wpd.copy runs, and their replies and events may arrive between the replies of the commands that follow them.
// stdout carries protocol lines only; diagnostics go to stderr. The helper exits when its stdin closes, and the job handle
// closes with it.
//
// Built by scripts/build-win-helper.mjs with the C# 5 compiler in the .NET Framework that ships with Windows: no string
// interpolation, no ?., no expression-bodied members, no nameof, no out var.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace AimHelper
{
    /// <summary>The codes a reply's "code" holds.</summary>
    internal static class ErrorCodes
    {
        public const string BadRequest = "BAD_REQUEST";
        public const string UnknownCommand = "UNKNOWN_COMMAND";
        public const string NotFound = "NOT_FOUND";
        public const string Failed = "FAILED";
        /// <summary>volume.eject: Windows would not lock the volume, so another program has it open. Nothing else was sent.</summary>
        public const string InUse = "IN_USE";
        /// <summary>volume.eject: the volume is one the helper never ejects (the system drive, a fixed disk off USB/SD/MMC, network, RAM, optical).</summary>
        public const string Refused = "REFUSED";
        /// <summary>volume.eject: Windows would not open the volume for the eject (it needs rights this account lacks).</summary>
        public const string AccessDenied = "ACCESS_DENIED";
        /// <summary>wpd.*: the device is locked, or in use by another program, or shows no storage. Nothing was read or changed.</summary>
        public const string Busy = "BUSY";
        /// <summary>wpd.copy, wpd.files: the request was cancelled (wpd.cancel, or the helper was ending).</summary>
        public const string Cancelled = "CANCELLED";
        /// <summary>wpd.copy, wpd.files: the device went away while the request ran.</summary>
        public const string DeviceGone = "DEVICE_GONE";
    }

    /// <summary>A command that cannot be done: becomes { ok: false, code, message }.</summary>
    internal sealed class HelperException : Exception
    {
        public readonly string Code;

        public HelperException(string code, string message) : base(message)
        {
            Code = code;
        }
    }

    /// <summary>One parsed request line.</summary>
    internal sealed class Request
    {
        public long Id;
        public string Cmd;
        public Dictionary<string, object> Args;
        /// <summary>Set for a background command: how a wpd.cancel reaches it. Null for an inline command.</summary>
        public CancelToken Cancel;
        /// <summary>Writes one { id, event, ... } line for this request, before its reply.</summary>
        public Action<string, Dictionary<string, object>> Emit;

        public void Event(string name, Dictionary<string, object> fields)
        {
            Emit(name, fields);
        }

        /// <summary>A required whole-number argument within 1..max.</summary>
        public long RequirePositive(string name, long max)
        {
            object value;
            if (!Args.TryGetValue(name, out value) || !(value is long))
            {
                throw new HelperException(ErrorCodes.BadRequest, name + " must be a whole number");
            }
            long n = (long)value;
            if (n < 1 || n > max)
            {
                throw new HelperException(ErrorCodes.BadRequest, name + " must be between 1 and " + max);
            }
            return n;
        }
    }

    internal static class Program
    {
        private const string Version = "1.0.0";

        /// <summary>
        /// How long, once stdin closes or the pipe breaks, what still runs is given to stop and remove its half-written files. It is shorter
        /// than the 3 s after which the worker's client (WinHelper.stop) kills a helper that has not left, so the cleanup is done inside that
        /// window.
        /// </summary>
        internal const int ShutdownGraceMs = 2000;

        private const uint SemNoGpFaultErrorBox = 0x0002;

        [System.Runtime.InteropServices.DllImport("kernel32.dll")]
        private static extern uint SetErrorMode(uint mode);

        private delegate bool ConsoleCtrlHandler(uint controlType);

        [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetConsoleCtrlHandler(ConsoleCtrlHandler handler, bool add);

        // Kept in a field: the native side holds only a pointer to the delegate, and a collected delegate would crash the helper.
        private static ConsoleCtrlHandler ctrlHandler;

        /// <summary>
        /// Ctrl+C, Ctrl+Break and the console window closing (control types 0, 1 and 2) do not end the helper: it holds the job, and
        /// ending it ends the process that adopted it and everything under it at once, without the shutdown grace. It ends only when its
        /// stdin closes. Returning true says the event is handled; any other type (logoff, shutdown) takes the default.
        /// </summary>
        private static bool OnConsoleControl(uint controlType)
        {
            return controlType <= 2;
        }

        private static Dispatcher dispatcher;

        private static int Main(string[] args)
        {
            if (args.Length > 0 && args[0] == "entry")
            {
                // The Windows image's entry (Entry.cs): runs AIM's supervisor and turns docker stop's event into its orderly stop. No protocol.
                QuietCrashes();
                return Entry.Run(args);
            }
            try
            {
                QuietCrashes();
                VolumeTrace.Line("trace on"); // the first trace line: a test that finds none knows the trace is not on, not that nothing was opened
                ctrlHandler = OnConsoleControl;
                SetConsoleCtrlHandler(ctrlHandler, true);

                UTF8Encoding utf8 = new UTF8Encoding(false);
                StreamReader input = new StreamReader(Console.OpenStandardInput(), utf8);
                dispatcher = new Dispatcher(new StreamWriter(Console.OpenStandardOutput(), utf8));
                RegisterCommands(dispatcher);
                string line;
                while ((line = input.ReadLine()) != null)
                {
                    if (line.Trim().Length == 0)
                    {
                        continue;
                    }
                    dispatcher.HandleLine(line);
                }
                return 0;
            }
            catch (IOException)
            {
                return 0; // the pipe to the worker broke: it is gone, and the job goes with this process
            }
            catch (Exception e)
            {
                Console.Error.WriteLine("aim-helper: " + e);
                return 1;
            }
            finally
            {
                // stdin closed or the pipe broke: the worker is gone. What still runs is told to stop and given ShutdownGraceMs to remove its
                // half-written files, on either way out.
                if (dispatcher != null)
                {
                    dispatcher.Shutdown(ShutdownGraceMs);
                }
                Job.Close();
            }
        }

        /// <summary>Every command of the helper, and whether it runs on its own thread (Dispatcher.cs). The self-test registers the same way.</summary>
        internal static void RegisterCommands(Dispatcher target)
        {
            dispatcher = target;
            target.Register("hello", Hello, false);
            target.Register("job.adopt", JobAdopt, false);
            target.Register("job.release", JobRelease, false);
            target.Register("volume.info", Volumes.Info, false);
            target.Register("volume.eject", Volumes.Eject, false);
            Wpd.Register(target);
        }

        /// <summary>
        /// A crash must END the process, not put up a Windows error report box that keeps it alive: a helper that is hung on a dialog is
        /// never restarted. A managed exception nobody caught is logged and ends the process; a driver that crashes natively ends it too.
        /// </summary>
        internal static void QuietCrashes()
        {
            uint previous = SetErrorMode(0);
            SetErrorMode(previous | SemNoGpFaultErrorBox);
            AppDomain.CurrentDomain.UnhandledException += delegate (object sender, UnhandledExceptionEventArgs e)
            {
                Console.Error.WriteLine("aim-helper: unhandled exception: " + e.ExceptionObject);
            };
        }

        private static Dictionary<string, object> Hello(Request request)
        {
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["version"] = Version;
            result["commands"] = dispatcher.CommandNames;
            return result;
        }

        /// <summary>job.adopt { pid }: the process, and everything it starts from now on, ends when this helper exits.</summary>
        private static Dictionary<string, object> JobAdopt(Request request)
        {
            long pid = request.RequirePositive("pid", uint.MaxValue);
            Job.Adopt((uint)pid);
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["pid"] = pid;
            return result;
        }

        /// <summary>job.release: clears the kill-on-close flag so the adopted processes outlive this helper. Ends nothing.</summary>
        private static Dictionary<string, object> JobRelease(Request request)
        {
            Job.Release();
            return new Dictionary<string, object>();
        }
    }
}
