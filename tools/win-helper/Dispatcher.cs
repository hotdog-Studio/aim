// The reader of the helper's requests (Task 204). It was a few methods of Program.cs; it is a class now so that the helper's self-test
// can drive it with a fake slow command and read what it writes, because a long portable-device copy can only be proven here.
//
// How requests are read. A command is either inline or a background command:
//   * An INLINE command (hello, job.adopt, job.release, volume.info, volume.eject and wpd.cancel) runs on the reader's own thread, one
//     at a time, in the order the lines arrived, exactly as before: its reply is written before the next line is read.
//   * A BACKGROUND command (the wpd.* commands that talk to a device) runs on a thread of its own, in the multi-threaded apartment,
//     and the reader goes straight on to the next line. That is what lets `wpd.cancel { request }` be read while a `wpd.copy` runs,
//     and keeps a device that hangs from holding up the card readers (volume.info) that share this helper.
// So replies are in order among inline commands, and a background command's reply and events may arrive between them: the client
// matches replies by id. A background request whose id is still running is refused (BAD_REQUEST).
// A request that is cancelled has its abort call (a call into a device driver) made on a thread of its own, never on the reader.
// A background request may carry a "tag" (a string): at most one running request has a given tag, so a cancel by tag names one request.
// `wpd.cancel` answers { cancelled: true } when a request with that id or tag was running and has been told to stop; that request's own
// reply (CANCELLED, or ok if it had already done its last step) is the outcome. { cancelled: false } means nothing was running under it.
// When stdin closes (or the pipe breaks) the helper cancels what runs and waits up to Program.ShutdownGraceMs for it to clean up (a
// half-copied .part is removed), then ends.
using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;

namespace AimHelper
{
    /// <summary>
    /// A request's way of being told to stop. Cancel() sets the flag at once and starts the one abort action the request registered (a
    /// call that breaks a read the device is holding) on a thread of its own: the abort is a call into a camera driver, and a wedged
    /// driver may never return from it, so it must not be made on the thread that reads requests (that thread would stop answering
    /// everything, volume.eject and the end of the helper included, and the restart rule does not fire for a process that is alive).
    /// The request checks IsCancelled between its steps.
    /// </summary>
    internal sealed class CancelToken
    {
        /// <summary>How long OnCancel(null) waits for an abort call that is still running before the request goes on and releases the device.</summary>
        public const int AbortWaitMs = 2000;

        private readonly object gate = new object();
        private volatile bool cancelled;
        private Action abort;
        private Thread abortThread;

        public bool IsCancelled
        {
            get { return cancelled; }
        }

        public void Cancel()
        {
            lock (gate)
            {
                cancelled = true;
                StartAbort();
            }
        }

        /// <summary>
        /// The call that breaks a blocked read; replaced (or cleared with null) as the request moves on. Starts at once if already
        /// cancelled. Clearing it waits, for at most AbortWaitMs, for an abort that is still running, so that the device is not released
        /// under a call that is inside it.
        /// </summary>
        public void OnCancel(Action action)
        {
            Thread running = null;
            lock (gate)
            {
                abort = action;
                if (action == null)
                {
                    running = abortThread;
                    abortThread = null;
                }
                else
                {
                    abortThread = null;
                    if (cancelled)
                    {
                        StartAbort();
                    }
                }
            }
            if (running != null)
            {
                running.Join(AbortWaitMs);
            }
        }

        private void StartAbort()
        {
            Action action = abort;
            if (action == null || abortThread != null)
            {
                return;
            }
            abortThread = new Thread(delegate ()
            {
                try
                {
                    action();
                }
                catch (Exception e)
                {
                    Console.Error.WriteLine("aim-helper: a cancel call threw " + e.GetType().Name + ": " + e.Message);
                }
            });
            abortThread.IsBackground = true;
            abortThread.Start();
        }
    }

    internal sealed class Dispatcher
    {
        private sealed class Running
        {
            public Thread Thread;
            public string Tag;
            public CancelToken Token;
        }

        private readonly TextWriter output;
        private readonly Dictionary<string, Func<Request, Dictionary<string, object>>> commands = new Dictionary<string, Func<Request, Dictionary<string, object>>>();
        private readonly HashSet<string> background = new HashSet<string>();
        private readonly Dictionary<long, Running> running = new Dictionary<long, Running>();
        private readonly object gate = new object();

        public Dispatcher(TextWriter output)
        {
            this.output = output;
        }

        /// <summary>Adds a command. A background command runs on its own thread (see the top of this file).</summary>
        public void Register(string name, Func<Request, Dictionary<string, object>> handler, bool inBackground)
        {
            commands[name] = handler;
            if (inBackground)
            {
                background.Add(name);
            }
        }

        /// <summary>Whether a registered command runs on its own thread (see the top of this file); false for an inline or unknown command.</summary>
        public bool IsBackground(string name)
        {
            return background.Contains(name);
        }

        /// <summary>The names of every registered command, sorted: what `hello` lists.</summary>
        public List<string> CommandNames
        {
            get
            {
                List<string> names = new List<string>(commands.Keys);
                names.Sort(StringComparer.Ordinal);
                return names;
            }
        }

        public void HandleLine(string line)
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
            request.Emit = delegate (string name, Dictionary<string, object> fields)
            {
                Dictionary<string, object> message = new Dictionary<string, object>();
                message["id"] = request.Id;
                message["event"] = name;
                foreach (KeyValuePair<string, object> pair in fields)
                {
                    message[pair.Key] = pair.Value;
                }
                Send(message);
            };
            if (background.Contains(request.Cmd))
            {
                StartBackground(request, handler);
                return;
            }
            Execute(request, handler);
        }

        private void StartBackground(Request request, Func<Request, Dictionary<string, object>> handler)
        {
            object tag;
            request.Args.TryGetValue("tag", out tag);
            if (tag != null && !(tag is string))
            {
                Send(ErrorReply(request.Id, ErrorCodes.BadRequest, "tag must be a string"));
                return;
            }
            Running entry = new Running();
            entry.Token = new CancelToken();
            entry.Tag = tag as string;
            request.Cancel = entry.Token;
            entry.Thread = new Thread(delegate () { RunBackground(request, handler, entry); });
            entry.Thread.IsBackground = true;
            entry.Thread.SetApartmentState(ApartmentState.MTA);
            lock (gate)
            {
                if (running.ContainsKey(request.Id))
                {
                    Send(ErrorReply(request.Id, ErrorCodes.BadRequest, "a request with this id is still running"));
                    return;
                }
                foreach (Running other in running.Values)
                {
                    if (entry.Tag != null && other.Tag == entry.Tag)
                    {
                        Send(ErrorReply(request.Id, ErrorCodes.BadRequest, "a running request already has this tag, so a cancel by tag could not name one request"));
                        return;
                    }
                }
                running[request.Id] = entry;
            }
            entry.Thread.Start();
        }

        /// <summary>Takes a finished request out of the table, if the entry under its id is still its own (a client may reuse an id).</summary>
        private void Forget(long id, Running entry)
        {
            lock (gate)
            {
                Running current;
                if (running.TryGetValue(id, out current) && current == entry)
                {
                    running.Remove(id);
                }
            }
        }

        /// <summary>
        /// The whole body of a background thread. Nothing may escape it: an exception that nobody catches on a thread ends the process, and
        /// this exe is also the helper whose death ends AIM. A failure becomes that request's FAILED reply (or, if even that cannot be
        /// written, a line on stderr).
        /// </summary>
        private void RunBackground(Request request, Func<Request, Dictionary<string, object>> handler, Running entry)
        {
            try
            {
                Dictionary<string, object> reply = Compose(request, handler);
                // Out of the table before the reply is written, so a cancel that follows the reply finds nothing running.
                Forget(request.Id, entry);
                Send(reply);
            }
            catch (IOException)
            {
                // the pipe to the worker broke: the worker is gone, and so is the reason to go on
            }
            catch (Exception e)
            {
                try
                {
                    Console.Error.WriteLine("aim-helper: " + request.Cmd + " could not be answered: " + e);
                    Send(ErrorReply(request.Id, ErrorCodes.Failed, e.GetType().Name + ": " + e.Message));
                }
                catch (Exception)
                {
                    // nothing more can be done for this request
                }
            }
            finally
            {
                Forget(request.Id, entry);
            }
        }

        private void Execute(Request request, Func<Request, Dictionary<string, object>> handler)
        {
            Send(Compose(request, handler));
        }

        private static Dictionary<string, object> Compose(Request request, Func<Request, Dictionary<string, object>> handler)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["id"] = request.Id;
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
                reply = ErrorReply(request.Id, e.Code, e.Message);
            }
            catch (Exception e)
            {
                Console.Error.WriteLine("aim-helper: " + request.Cmd + " threw " + e);
                reply = ErrorReply(request.Id, ErrorCodes.Failed, e.GetType().Name + ": " + e.Message);
            }
            return reply;
        }

        /// <summary>
        /// wpd.cancel { request } or { tag }: tells a running background request to stop. { cancelled: true } when one was running, else
        /// { cancelled: false } (it had finished, which is no error: a cancel and a reply can cross). It answers at once; the cancelled
        /// request answers for itself (CANCELLED).
        /// </summary>
        public Dictionary<string, object> CancelCommand(Request request)
        {
            object byId;
            object byTag;
            request.Args.TryGetValue("request", out byId);
            request.Args.TryGetValue("tag", out byTag);
            Running target = null;
            if (byId is long)
            {
                lock (gate)
                {
                    running.TryGetValue((long)byId, out target);
                }
            }
            else if (byTag is string && byId == null)
            {
                lock (gate)
                {
                    foreach (Running candidate in running.Values)
                    {
                        if (candidate.Tag == (string)byTag)
                        {
                            target = candidate;
                            break;
                        }
                    }
                }
            }
            else
            {
                throw new HelperException(ErrorCodes.BadRequest, "request must be a whole number, or tag a string");
            }
            if (target != null)
            {
                target.Token.Cancel();
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["cancelled"] = target != null;
            return result;
        }

        /// <summary>The end of the helper: cancels every request that runs and waits up to waitMs for them to clean up.</summary>
        public void Shutdown(int waitMs)
        {
            List<Running> all;
            lock (gate)
            {
                all = new List<Running>(running.Values);
            }
            foreach (Running entry in all)
            {
                entry.Token.Cancel();
            }
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(waitMs);
            foreach (Running entry in all)
            {
                int left = (int)Math.Max(0, (deadline - DateTime.UtcNow).TotalMilliseconds);
                entry.Thread.Join(left);
            }
        }

        public static Dictionary<string, object> ErrorReply(object id, string code, string message)
        {
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["id"] = id;
            reply["ok"] = false;
            reply["code"] = code;
            reply["message"] = message;
            return reply;
        }

        /// <summary>
        /// One line on the output, whole: replies and events from different threads never interleave. A message that cannot be written
        /// as JSON (an unsupported type, NaN) is answered with a FAILED reply for the same id instead: no reply path ends the helper.
        /// Only a broken pipe (IOException) does, and then the worker is gone.
        /// </summary>
        public void Send(Dictionary<string, object> message)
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
            lock (output)
            {
                output.Write(line);
                output.Write('\n');
                output.Flush();
            }
        }
    }
}
