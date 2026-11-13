// aim-helper.exe: the small Windows program AIM's worker (and its supervisor) talk to over stdin and stdout.
//
// Protocol (docs/architecture.md, "The Windows helper"): UTF-8, one JSON object per line.
//   request  { "id": <n>, "cmd": "<name>", ...args }
//   reply    { "id": <n>, "ok": true, ...result }  or  { "id": <n>, "ok": false, "code": "<CODE>", "message": "<text>" }
// A line that is not a request is answered with "id": null and the code BAD_REQUEST; the helper stays alive. A command that
// streams sends { "id": <n>, "event": "<name>", ... } lines before its final reply. Requests are answered in order.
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
    /// <summary>The codes a reply's "code" holds. Later waves add BUSY.</summary>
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

        private static readonly object WriteLock = new object();
        private static TextWriter output;
        private static Dictionary<string, Func<Request, Dictionary<string, object>>> commands;

        private static int Main(string[] args)
        {
            try
            {
                ctrlHandler = OnConsoleControl;
                SetConsoleCtrlHandler(ctrlHandler, true);
                commands = new Dictionary<string, Func<Request, Dictionary<string, object>>>();
                commands["hello"] = Hello;
                commands["job.adopt"] = JobAdopt;
                commands["job.release"] = JobRelease;
                commands["volume.info"] = Volumes.Info;
                commands["volume.eject"] = Volumes.Eject;

                UTF8Encoding utf8 = new UTF8Encoding(false);
                StreamReader input = new StreamReader(Console.OpenStandardInput(), utf8);
                output = new StreamWriter(Console.OpenStandardOutput(), utf8);
                string line;
                while ((line = input.ReadLine()) != null)
                {
                    if (line.Trim().Length == 0)
                    {
                        continue;
                    }
                    HandleLine(line);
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
                Job.Close();
            }
        }

        private static void HandleLine(string line)
        {
            Dictionary<string, object> body;
            try
            {
                body = Json.Parse(line) as Dictionary<string, object>;
            }
            catch (JsonFormatException e)
            {
                Send(ErrorReply(null, ErrorCodes.BadRequest, e.Message));
                return;
            }
            if (body == null)
            {
                Send(ErrorReply(null, ErrorCodes.BadRequest, "a request is a JSON object"));
                return;
            }
            object id;
            if (!body.TryGetValue("id", out id) || !(id is long))
            {
                Send(ErrorReply(null, ErrorCodes.BadRequest, "a request has a whole-number id"));
                return;
            }
            object cmd;
            if (!body.TryGetValue("cmd", out cmd) || !(cmd is string))
            {
                Send(ErrorReply(id, ErrorCodes.BadRequest, "a request has a cmd"));
                return;
            }
            Func<Request, Dictionary<string, object>> handler;
            if (!commands.TryGetValue((string)cmd, out handler))
            {
                Send(ErrorReply(id, ErrorCodes.UnknownCommand, "unknown command: " + (string)cmd));
                return;
            }
            Request request = new Request();
            request.Id = (long)id;
            request.Cmd = (string)cmd;
            request.Args = body;
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["id"] = id;
            try
            {
                Dictionary<string, object> result = handler(request);
                reply["ok"] = true;
                foreach (KeyValuePair<string, object> pair in result)
                {
                    reply[pair.Key] = pair.Value;
                }
            }
            catch (HelperException e)
            {
                reply = ErrorReply(id, e.Code, e.Message);
            }
            catch (Exception e)
            {
                Console.Error.WriteLine("aim-helper: " + request.Cmd + " threw " + e);
                reply = ErrorReply(id, ErrorCodes.Failed, e.GetType().Name + ": " + e.Message);
            }
            Send(reply);
        }

        private static Dictionary<string, object> ErrorReply(object id, string code, string message)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["id"] = id;
            reply["ok"] = false;
            reply["code"] = code;
            reply["message"] = message;
            return reply;
        }

        /// <summary>
        /// One line on stdout, whole: replies and (later) events from other threads never interleave. A message that cannot be
        /// written as JSON (an unsupported type, NaN) is answered with a FAILED reply for the same id instead: no reply path ends
        /// the helper. Only a broken pipe (IOException) does, and then the worker is gone.
        /// </summary>
        private static void Send(Dictionary<string, object> message)
        {
            string line;
            try
            {
                line = Json.Write(message);
            }
            catch (InvalidOperationException e)
            {
                object id;
                message.TryGetValue("id", out id);
                Console.Error.WriteLine("aim-helper: a reply could not be written: " + e.Message);
                line = Json.Write(ErrorReply(id, ErrorCodes.Failed, "the reply could not be written: " + e.Message));
            }
            lock (WriteLock)
            {
                output.Write(line);
                output.Write('\n');
                output.Flush();
            }
        }

        private static Dictionary<string, object> Hello(Request request)
        {
            List<string> names = new List<string>(commands.Keys);
            names.Sort(StringComparer.Ordinal);
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["version"] = Version;
            result["commands"] = names;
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
