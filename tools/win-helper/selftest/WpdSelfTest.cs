// The portable-device half of the helper's self-test (Task 204), compiled with the helper's own sources and run by
// EjectSequenceSelfTest.Main (it is never part of aim-helper.exe). No device, no card and no volume is touched here: the copy
// loop runs against a fake source and a fake local file system that only records what it was asked, and the COM declarations are
// checked against the type library that ships inside PortableDeviceApi.dll (a read of that DLL's resources) and against objects
// that live in memory (a values collection and a key collection), which need no device.
// Prints "ok <case>" or "FAIL <case>: <why>" per case, like the eject cases.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using CT = System.Runtime.InteropServices.ComTypes;

namespace AimHelper
{
    /// <summary>The local file system as the copy sees it, recorded: no byte reaches a disk.</summary>
    internal sealed class FakeFiles : ILocalFiles
    {
        public readonly List<string> Log = new List<string>();
        public readonly HashSet<string> Existing = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        public readonly Dictionary<string, long> Written = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        public bool Exists(string path)
        {
            return Existing.Contains(path);
        }

        public Stream CreateNew(string path)
        {
            Log.Add("create " + path);
            if (Existing.Contains(path))
            {
                throw new IOException("the file exists");
            }
            Existing.Add(path);
            Written[path] = 0;
            return new CountingStream(this, path);
        }

        public void Rename(string from, string to)
        {
            Log.Add("rename " + from + " -> " + to);
            if (Existing.Contains(to))
            {
                throw new IOException("the target exists");
            }
            Existing.Remove(from);
            Existing.Add(to);
            Written[to] = Written[from];
            Written.Remove(from);
        }

        public void Delete(string path)
        {
            Log.Add("delete " + path);
            Existing.Remove(path);
            Written.Remove(path);
        }

        public void EnsureDirectory(string path)
        {
            Log.Add("mkdir " + path);
        }

        public string Joined()
        {
            return string.Join("; ", Log.ToArray());
        }
    }

    /// <summary>A write-only stream that only counts.</summary>
    internal sealed class CountingStream : Stream
    {
        private readonly FakeFiles owner;
        private readonly string path;

        public CountingStream(FakeFiles owner, string path)
        {
            this.owner = owner;
            this.path = path;
        }

        public override bool CanRead { get { return false; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return true; } }
        public override long Length { get { return owner.Written[path]; } }
        public override long Position { get { return owner.Written[path]; } set { throw new NotSupportedException(); } }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }

        public override void Write(byte[] buffer, int offset, int count)
        {
            owner.Written[path] += count;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                owner.Log.Add("close " + path);
            }
            base.Dispose(disposing);
        }
    }

    /// <summary>A device stream of a given length that never touches the buffer, with scripted faults.</summary>
    internal sealed class FakeSource : IByteSource
    {
        public long Total;
        public long GivesOnly = -1;     // the stream ends after this many bytes although Total were promised
        public long FailAt = -1;        // Read throws a DeviceReadException once this many bytes were given
        public long CancelAt = -1;      // the token is cancelled once this many bytes were given
        public CancelToken Token;
        public bool Disposed;
        public int Reads;
        private long given;

        public int Read(byte[] buffer, int count)
        {
            Reads++;
            long limit = GivesOnly >= 0 ? GivesOnly : Total;
            if (FailAt >= 0 && given >= FailAt)
            {
                throw new DeviceReadException(unchecked((int)0x8007048F), "the device is not connected");
            }
            long n = Math.Min((long)count, limit - given);
            if (FailAt >= 0)
            {
                n = Math.Min(n, FailAt - given);
            }
            given += n;
            if (CancelAt >= 0 && given >= CancelAt && Token != null)
            {
                Token.Cancel();
            }
            return (int)n;
        }

        public long Length
        {
            get { return -1; }
        }

        public void Dispose()
        {
            Disposed = true;
        }
    }

    internal sealed class FakeSession : ICopySession
    {
        public readonly Dictionary<string, CopyItem> Items = new Dictionary<string, CopyItem>();
        public readonly Dictionary<string, FakeSource> Sources = new Dictionary<string, FakeSource>();
        public readonly List<string> Opened = new List<string>();
        public bool Present = true;

        public CopyItem Describe(string handle)
        {
            CopyItem item;
            if (!Items.TryGetValue(handle, out item))
            {
                throw new HelperException(ErrorCodes.NotFound, "no object " + handle);
            }
            return item;
        }

        public IByteSource Open(string handle)
        {
            Opened.Add(handle);
            return Sources[handle];
        }

        public bool DevicePresent()
        {
            return Present;
        }

        public void Add(string handle, string[] segments, long size, FakeSource source)
        {
            Items[handle] = new CopyItem(segments, size);
            Sources[handle] = source;
        }
    }

    internal static class WpdSelfTest
    {
        private static int cases;
        private static int failures;

        private static void Check(string name, bool condition, string why)
        {
            cases++;
            if (condition)
            {
                Console.WriteLine("ok " + name);
            }
            else
            {
                failures++;
                Console.WriteLine("FAIL " + name + ": " + why);
            }
        }

        private static string[] P(params string[] parts)
        {
            return parts;
        }

        private static string Reject(params string[] parts)
        {
            return PathRule.Reject(parts);
        }

        private static CopyResult CopyOne(FakeFiles files, FakeSource source, long expected, string target, CancelToken token)
        {
            return CopyEngine.CopyOne(source, expected, target, files, token, new byte[CopyEngine.BufferSize]);
        }

        private const string Work = "C:\\aim\\work\\1";

        public static int Run(out int ran)
        {
            Names();
            Targets();
            Directories();
            OneFile();
            Batches();
            RealFiles();
            Dispatching();
            Json4Gib();
            Protocols();
            Interfaces();
            ran = cases;
            return failures;
        }

        // ---- the path rule: a name comes from the device and is hostile ----
        private static void Names()
        {
            Check("an ordinary camera path is accepted", Reject("DCIM", "100CANON", "IMG_0001.JPG") == null, Reject("DCIM", "100CANON", "IMG_0001.JPG"));
            Check("a name with a space, a dash and non-ASCII letters is accepted", Reject("DCIM", "Mon Vid\u00e9o-1", "clip 2.MP4") == null, "refused");
            Check("a name of exactly 240 UTF-8 bytes is accepted and one of 241 is refused", Reject(new string('a', 240)) == null && Reject(new string('a', 241)) != null, "the byte cap is not 240");
            Check("a name of 121 two-byte letters (242 bytes) is refused by bytes, not characters", Reject(new string('\u00e9', 121)) != null && Reject(new string('\u00e9', 120)) == null, "bytes were not counted");
            Check("an empty segment is refused", Reject("DCIM", "", "a.jpg") != null && Reject() != null, "empty segment taken");
            Check(". and .. are refused", Reject("DCIM", "..", "a.jpg") != null && Reject(".", "a.jpg") != null && Reject("..") != null, "dot segment taken");
            Check("a name that holds a separator is refused (it would be two segments)", Reject("a/b") != null && Reject("a\\b") != null && Reject("..\\..\\x") != null && Reject("/etc") != null && Reject("\\\\server\\share") != null, "separator taken");
            Check("a colon is refused: a drive letter, an alternate data stream and a rooted path in one rule", Reject("C:") != null && Reject("C:\\x") != null && Reject("a.jpg:stream") != null && Reject("a.jpg::$DATA") != null, "colon taken");
            Check("the characters Windows forbids are refused", Reject("a<b") != null && Reject("a>b") != null && Reject("a\"b") != null && Reject("a|b") != null && Reject("a?b") != null && Reject("a*b") != null, "forbidden character taken");
            Check("control characters are refused", Reject("a\u0001b") != null && Reject("a\nb") != null && Reject("a\u007fb") != null && Reject("a\0b") != null, "control character taken");
            Check("a trailing dot or space is refused (Windows would strip it and name another file)", Reject("name.") != null && Reject("name ") != null && Reject("name. .") != null, "trailing junk taken");
            Check("the reserved device names are refused, with or without an extension and in any case", Reject("CON") != null && Reject("con.txt") != null && Reject("PRN") != null && Reject("Aux.JPG") != null && Reject("NUL") != null && Reject("COM1") != null && Reject("com9.mp4") != null && Reject("LPT1") != null && Reject("lpt9.x") != null && Reject("CONIN$") != null && Reject("CONOUT$") != null, "reserved name taken");
            Check("the superscript-digit device names are refused", Reject("COM\u00b9") != null && Reject("LPT\u00b2.txt") != null && Reject("COM\u00b3") != null, "superscript name taken");
            Check("names that only look reserved are accepted", Reject("CONSOLE.TXT") == null && Reject("COM10") == null && Reject("COM0") == null && Reject("NULL") == null && Reject("AUXILIARY") == null && Reject("IMG_CON.JPG") == null, "a harmless name refused");
            Check("a reserved name hides nowhere in the path", Reject("DCIM", "CON", "a.jpg") != null && Reject("DCIM", "100", "nul.jpg") != null, "reserved folder taken");
        }

        private static string TargetOrError(string dir, params string[] parts)
        {
            try
            {
                return PathRule.TargetOf(dir, parts);
            }
            catch (UnsafePathException e)
            {
                return "ERROR " + e.Message;
            }
        }

        private static void Targets()
        {
            Check("a target is the folder, then each segment", TargetOrError(Work, "DCIM", "100CANON", "IMG_0001.JPG") == "C:\\aim\\work\\1\\DCIM\\100CANON\\IMG_0001.JPG", TargetOrError(Work, "DCIM", "100CANON", "IMG_0001.JPG"));
            Check("a folder given with a trailing separator gives the same target", TargetOrError(Work + "\\", "a.jpg") == "C:\\aim\\work\\1\\a.jpg" && TargetOrError("C:\\", "a.jpg") == "C:\\a.jpg", TargetOrError(Work + "\\", "a.jpg") + " / " + TargetOrError("C:\\", "a.jpg"));
            Check("a UNC folder is a folder", TargetOrError("\\\\nas\\share\\work", "a.jpg") == "\\\\nas\\share\\work\\a.jpg", TargetOrError("\\\\nas\\share\\work", "a.jpg"));
            Check("every hostile name is an error from TargetOrError, never a path outside the folder", TargetOrError(Work, "..", "evil.jpg").StartsWith("ERROR") && TargetOrError(Work, "DCIM", "..\\..\\evil.jpg").StartsWith("ERROR") && TargetOrError(Work, "C:\\Windows\\evil.jpg").StartsWith("ERROR") && TargetOrError(Work, "a.jpg:x").StartsWith("ERROR") && TargetOrError(Work, "NUL").StartsWith("ERROR"), "a hostile name gave a path");
            Check("a target needs at least one segment", TargetOrError(Work).StartsWith("ERROR"), "an empty path gave a target");
        }

        private static string DirOrError(string dir, bool exists)
        {
            try
            {
                return PathRule.RequireDirectory(dir, delegate { return exists; });
            }
            catch (HelperException e)
            {
                return e.Code;
            }
        }

        private static void Directories()
        {
            Check("an absolute existing folder is taken as it is, without its trailing separator", DirOrError("C:\\aim\\work\\1", true) == "C:\\aim\\work\\1" && DirOrError("C:\\aim\\work\\1\\", true) == "C:\\aim\\work\\1" && DirOrError("\\\\nas\\share\\w", true) == "\\\\nas\\share\\w", "a good folder was changed or refused");
            Check("a drive root keeps its separator", DirOrError("D:\\", true) == "D:\\", DirOrError("D:\\", true));
            Check("a folder that does not exist is BAD_REQUEST", DirOrError("C:\\aim\\work\\1", false) == "BAD_REQUEST", DirOrError("C:\\aim\\work\\1", false));
            foreach (string bad in new string[] { null, "", "work", ".\\work", "..\\work", "\\work", "C:work", "C:", "C:\\a\\..\\b", "C:\\a\\.\\b", "\\\\?\\C:\\a", "\\\\.\\C:\\a", "C:\\a:b", "C:\\a?b", "C:\\a\0b", "/tmp/x", "C:/aim/work", "\\\\server" })
            {
                Check("the folder " + (bad == null ? "(null)" : "'" + bad.Replace("\0", "\\0") + "'") + " is BAD_REQUEST even if it exists", DirOrError(bad, true) == "BAD_REQUEST", DirOrError(bad, true));
            }
        }

        // ---- one file: part, then rename ----
        private static void OneFile()
        {
            string target = Work + "\\DCIM\\IMG_0001.JPG";
            FakeFiles files = new FakeFiles();
            FakeSource source = new FakeSource();
            source.Total = 3000000;
            CopyResult r = CopyOne(files, source, 3000000, target, new CancelToken());
            Check("a whole file is written to .part, closed, then renamed, and nothing is deleted", r.Kind == CopyKinds.Done && r.Size == 3000000 && files.Joined() == "create " + target + ".part; close " + target + ".part; rename " + target + ".part -> " + target && files.Written[target] == 3000000, r.Kind + " " + r.Message + " " + files.Joined());

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 3000000;
            source.GivesOnly = 2999999;
            r = CopyOne(files, source, 3000000, target, new CancelToken());
            Check("a short read is an error for that file, the .part is removed and nothing is renamed", r.Kind == CopyKinds.Error && r.Message.Contains("2999999") && !files.Joined().Contains("rename") && files.Joined().EndsWith("delete " + target + ".part") && !files.Exists(target) && !files.Exists(target + ".part"), r.Kind + " " + r.Message + " | " + files.Joined());

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 3000001;
            r = CopyOne(files, source, 3000000, target, new CancelToken());
            Check("a stream that gives more than the device said is an error, the .part is removed", r.Kind == CopyKinds.Error && !files.Joined().Contains("rename") && !files.Exists(target + ".part"), r.Kind + " " + r.Message + " | " + files.Joined());

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 0;
            r = CopyOne(files, source, 0, target, new CancelToken());
            Check("a file of no bytes is an empty file, still through .part", r.Kind == CopyKinds.Done && r.Size == 0 && files.Joined().Contains("rename"), r.Kind + " " + r.Message);

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 12345;
            r = CopyOne(files, source, -1, target, new CancelToken());
            Check("an unknown size is accepted and the size written is reported", r.Kind == CopyKinds.Done && r.Size == 12345 && files.Written[target] == 12345, r.Kind + " " + r.Message + " " + r.Size);

            CancelToken token = new CancelToken();
            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 50000000;
            source.CancelAt = 3000000;
            source.Token = token;
            r = CopyOne(files, source, 50000000, target, token);
            Check("a cancel in the middle of a file removes its .part and renames nothing", r.Kind == CopyKinds.Cancelled && !files.Joined().Contains("rename") && files.Joined().EndsWith("delete " + target + ".part") && files.Written.Count == 0, r.Kind + " " + files.Joined());
            Check("a cancel is seen within one buffer", source.Reads <= 5, source.Reads + " reads");

            token = new CancelToken();
            token.Cancel();
            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 10;
            r = CopyOne(files, source, 10, target, token);
            Check("a cancel before the file starts creates nothing", r.Kind == CopyKinds.Cancelled && files.Log.Count == 0, r.Kind + " " + files.Joined());

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 50000000;
            source.FailAt = 3000000;
            r = CopyOne(files, source, 50000000, target, new CancelToken());
            Check("a device that fails in the middle of a file ends it as a device error, the .part is removed and nothing is renamed", r.Kind == CopyKinds.Device && !files.Joined().Contains("rename") && files.Joined().EndsWith("delete " + target + ".part"), r.Kind + " " + r.Message + " " + files.Joined());

            files = new FakeFiles();
            files.Existing.Add(target);
            source = new FakeSource();
            source.Total = 10;
            r = CopyOne(files, source, 10, target, new CancelToken());
            Check("a target that exists is never overwritten: that file is an error and nothing is created or deleted", r.Kind == CopyKinds.Error && files.Log.Count == 0 && files.Exists(target), r.Kind + " " + files.Joined());

            files = new FakeFiles();
            files.Existing.Add(target + ".part");
            source = new FakeSource();
            source.Total = 10;
            r = CopyOne(files, source, 10, target, new CancelToken());
            Check("a .part that exists is not ours: that file is an error and the .part is neither written nor deleted", r.Kind == CopyKinds.Error && !files.Joined().Contains("delete") && files.Exists(target + ".part") && files.Written.Count == 0, r.Kind + " " + files.Joined());

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 4294967297L;
            r = CopyOne(files, source, 4294967297L, target, new CancelToken());
            Check("4 GiB + 1 byte arrive whole: sizes are 64 bits end to end", r.Kind == CopyKinds.Done && r.Size == 4294967297L && files.Written[target] == 4294967297L, r.Kind + " " + r.Message + " " + r.Size);
            Check("a buffer of 1 MiB at most carries it", source.Reads == (int)((4294967297L + CopyEngine.BufferSize - 1) / CopyEngine.BufferSize) + 1 && CopyEngine.BufferSize == 1048576, source.Reads + " reads");

            files = new FakeFiles();
            source = new FakeSource();
            source.Total = 4294967296L;
            r = CopyOne(files, source, 4294967297L, target, new CancelToken());
            Check("exactly 4 GiB when 4 GiB + 1 were promised is a short read", r.Kind == CopyKinds.Error && !files.Joined().Contains("rename"), r.Kind + " " + r.Message);
        }

        // ---- a batch ----
        private static Dictionary<string, object> Last(List<Dictionary<string, object>> events)
        {
            return events[events.Count - 1];
        }

        private static FakeSource Src(long total)
        {
            FakeSource s = new FakeSource();
            s.Total = total;
            return s;
        }

        private static void Batches()
        {
            FakeFiles files = new FakeFiles();
            FakeSession session = new FakeSession();
            session.Add("o1", P("DCIM", "100CANON", "IMG_0001.JPG"), 100, Src(100));
            session.Add("o2", P("DCIM", "..", "evil.jpg"), 100, Src(100));
            session.Add("o3", P("DCIM", "100CANON", "IMG_0003.JPG"), 100, Src(99));
            session.Add("o4", P("DCIM", "100CANON", "IMG_0004.JPG"), 100, Src(100));
            List<Dictionary<string, object>> events = new List<Dictionary<string, object>>();
            BatchResult result = CopyBatch.Run(session, new string[] { "o1", "o2", "o3", "o4", "nope" }, Work, files, new CancelToken(), delegate (Dictionary<string, object> e) { events.Add(e); });
            Check("a batch gives one event per file, in order", events.Count == 5 && (string)events[0]["handle"] == "o1" && (string)events[1]["handle"] == "o2" && (string)events[2]["handle"] == "o3" && (string)events[3]["handle"] == "o4" && (string)events[4]["handle"] == "nope", events.Count + " events");
            Check("a good file's event has its path and size and no error", events[0].ContainsKey("path") && (string)events[0]["path"] == Work + "\\DCIM\\100CANON\\IMG_0001.JPG" && (long)events[0]["size"] == 100 && !events[0].ContainsKey("error"), "event 1 is wrong");
            Check("a hostile name is that file's error event and nothing is written outside the folder", events[1].ContainsKey("error") && !events[1].ContainsKey("path") && !files.Joined().Contains("evil") && !session.Opened.Contains("o2"), events[1].ContainsKey("error") + " " + files.Joined());
            Check("a short file is its error event and the batch goes on", events[2].ContainsKey("error") && events[3].ContainsKey("path"), "events 3 and 4 are wrong");
            Check("an object the device does not have is its error event", events[4].ContainsKey("error") && !events[4].ContainsKey("path"), "event 5 is wrong");
            Check("the batch says how many were copied and how many failed", result.Copied == 2 && result.Failed == 3 && result.Ended == CopyBatch.EndedDone, result.Copied + "/" + result.Failed + " " + result.Ended);
            Check("every device stream of the batch was released", session.Sources["o1"].Disposed && session.Sources["o3"].Disposed && session.Sources["o4"].Disposed, "a stream was not released");
            Check("parent folders are made under the folder only", files.Log.Contains("mkdir " + Work + "\\DCIM\\100CANON") && !files.Joined().Contains("mkdir C:\\aim\\work\\DCIM"), files.Joined());

            // a cancel in the middle of the second of four files
            files = new FakeFiles();
            session = new FakeSession();
            CancelToken token = new CancelToken();
            FakeSource second = Src(50000000);
            second.CancelAt = 2000000;
            second.Token = token;
            session.Add("a", P("DCIM", "a.jpg"), 100, Src(100));
            session.Add("b", P("DCIM", "b.mp4"), 50000000, second);
            session.Add("c", P("DCIM", "c.jpg"), 100, Src(100));
            session.Add("d", P("DCIM", "d.jpg"), 100, Src(100));
            events = new List<Dictionary<string, object>>();
            result = CopyBatch.Run(session, new string[] { "a", "b", "c", "d" }, Work, files, token, delegate (Dictionary<string, object> e) { events.Add(e); });
            Check("a cancel ends the batch at the file it hit", result.Ended == CopyBatch.EndedCancelled && result.Copied == 1 && !session.Opened.Contains("c") && !session.Opened.Contains("d"), result.Ended + " " + result.Copied + " " + string.Join(",", session.Opened.ToArray()));
            Check("the files done before the cancel have their events and the cancelled one has none", events.Count == 1 && (string)events[0]["handle"] == "a" && events[0].ContainsKey("path"), events.Count + " events");
            Check("after a cancel only the finished file is left on disk and the half one's .part is gone", files.Existing.Count == 1 && files.Existing.Contains(Work + "\\DCIM\\a.jpg"), string.Join(",", new List<string>(files.Existing).ToArray()));

            // the device is pulled in the middle of the second file
            files = new FakeFiles();
            session = new FakeSession();
            FakeSource pulled = Src(50000000);
            pulled.FailAt = 1000000;
            session.Add("a", P("DCIM", "a.jpg"), 100, Src(100));
            session.Add("b", P("DCIM", "b.mp4"), 50000000, pulled);
            session.Add("c", P("DCIM", "c.jpg"), 100, Src(100));
            session.Present = false;
            events = new List<Dictionary<string, object>>();
            result = CopyBatch.Run(session, new string[] { "a", "b", "c" }, Work, files, new CancelToken(), delegate (Dictionary<string, object> e) { events.Add(e); });
            Check("a device that is gone ends the batch with its files so far and no rename of the half file", result.Ended == CopyBatch.EndedGone && result.Copied == 1 && events.Count == 2 && events[1].ContainsKey("error") && !session.Opened.Contains("c") && files.Existing.Count == 1, result.Ended + " " + events.Count + " " + files.Joined());

            // a read error on one file of a device that is still there is that file's error only
            files = new FakeFiles();
            session = new FakeSession();
            FakeSource bad = Src(50000000);
            bad.FailAt = 1000000;
            session.Add("a", P("DCIM", "a.jpg"), 100, bad);
            session.Add("b", P("DCIM", "b.jpg"), 100, Src(100));
            events = new List<Dictionary<string, object>>();
            result = CopyBatch.Run(session, new string[] { "a", "b" }, Work, files, new CancelToken(), delegate (Dictionary<string, object> e) { events.Add(e); });
            Check("a read error on a device that is still there is that file's error and the next file is copied", result.Ended == CopyBatch.EndedDone && result.Copied == 1 && result.Failed == 1 && events[0].ContainsKey("error") && events[1].ContainsKey("path"), result.Ended + " " + result.Copied);

            // an existing target in the folder is left as it is
            files = new FakeFiles();
            files.Existing.Add(Work + "\\DCIM\\a.jpg");
            session = new FakeSession();
            session.Add("a", P("DCIM", "a.jpg"), 100, Src(100));
            events = new List<Dictionary<string, object>>();
            result = CopyBatch.Run(session, new string[] { "a" }, Work, files, new CancelToken(), delegate (Dictionary<string, object> e) { events.Add(e); });
            Check("a file that is already in the folder is that file's error and is never replaced", result.Failed == 1 && events[0].ContainsKey("error") && !files.Joined().Contains("create") && !session.Opened.Contains("a"), files.Joined());
        }

        // ---- the real local files, in a folder of this test's own under the temp folder ----
        private static bool Throws<T>(Action action) where T : Exception
        {
            try
            {
                action();
                return false;
            }
            catch (T)
            {
                return true;
            }
        }

        private static void RealFiles()
        {
            string dir = Path.Combine(Path.GetTempPath(), "aim-wpd-selftest-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            try
            {
                LocalFiles files = new LocalFiles();
                string part = Path.Combine(dir, "a.jpg.part");
                string final = Path.Combine(dir, "a.jpg");
                using (Stream s = files.CreateNew(part))
                {
                    s.WriteByte(7);
                }
                Check("the real files create a .part that did not exist", files.Exists(part) && !files.Exists(final), "the .part is not there");
                Check("the real files refuse to create a .part that exists, and leave it as it was", Throws<IOException>(delegate { files.CreateNew(part); }) && new FileInfo(part).Length == 1, "an existing .part was opened");
                files.Rename(part, final);
                Check("the real files rename a .part to its name", files.Exists(final) && !files.Exists(part) && new FileInfo(final).Length == 1, "the rename did not happen");
                string second = Path.Combine(dir, "a.jpg.part");
                using (Stream s = files.CreateNew(second))
                {
                    s.WriteByte(1);
                    s.WriteByte(2);
                }
                Check("the real files refuse a rename onto a file that exists, and both files are as they were", Throws<IOException>(delegate { files.Rename(second, final); }) && new FileInfo(final).Length == 1 && new FileInfo(second).Length == 2, "a file was replaced");
                Check("the real files refuse to delete anything that is not a .part", Throws<ArgumentException>(delegate { files.Delete(final); }) && files.Exists(final), "a finished file was deleted");
                Check("the real files refuse to rename a file that is not a .part", Throws<ArgumentException>(delegate { files.Rename(final, Path.Combine(dir, "b.jpg")); }) && files.Exists(final), "a finished file was renamed");
                files.Delete(second);
                Check("the real files delete a .part", !files.Exists(second), "the .part is still there");
                string nested = Path.Combine(dir, "DCIM", "100CANON");
                files.EnsureDirectory(nested);
                Check("the real files make a folder and its parents", Directory.Exists(nested), "no folder");
            }
            finally
            {
                Directory.Delete(dir, true);
            }
        }

        // ---- the reader: a cancel arrives while a request runs ----
        private static List<string> Lines(StringWriter output)
        {
            string text;
            lock (output)
            {
                text = output.ToString();
            }
            return new List<string>(text.Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries));
        }

        private static bool WaitFor(Func<bool> condition)
        {
            for (int i = 0; i < 1000; i++)
            {
                if (condition())
                {
                    return true;
                }
                Thread.Sleep(5);
            }
            return false;
        }

        private static bool Has(StringWriter output, string fragment)
        {
            foreach (string line in Lines(output))
            {
                if (line.Contains(fragment))
                {
                    return true;
                }
            }
            return false;
        }

        private static void Dispatching()
        {
            StringWriter output = new StringWriter();
            Dispatcher d = new Dispatcher(output);
            ManualResetEvent started = new ManualResetEvent(false);
            d.Register("hello", delegate (Request r) { Dictionary<string, object> hi = new Dictionary<string, object>(); hi["commands"] = d.CommandNames; return hi; }, false);
            d.Register("wpd.cancel", d.CancelCommand, false);
            d.Register("test.slow", delegate (Request r)
            {
                started.Set();
                r.Event("tick", new Dictionary<string, object>());
                for (int i = 0; i < 1000; i++)
                {
                    if (r.Cancel.IsCancelled)
                    {
                        throw new HelperException(ErrorCodes.Cancelled, "cancelled");
                    }
                    Thread.Sleep(5);
                }
                return new Dictionary<string, object>();
            }, true);
            d.Register("test.boom", delegate (Request r) { throw new InvalidOperationException("boom"); }, true);

            d.HandleLine("{\"id\":1,\"cmd\":\"test.slow\",\"tag\":\"t1\"}");
            bool began = started.WaitOne(5000);
            d.HandleLine("{\"id\":2,\"cmd\":\"hello\"}");
            Check("a background request does not hold the reader: hello is answered while it runs", began && Has(output, "\"id\":2,\"ok\":true") && !Has(output, "\"id\":1,\"ok\""), string.Join(" | ", Lines(output).ToArray()));
            Check("a background request's events are whole lines carrying its id", Has(output, "{\"id\":1,\"event\":\"tick\"}"), string.Join(" | ", Lines(output).ToArray()));
            d.HandleLine("{\"id\":3,\"cmd\":\"wpd.cancel\",\"request\":1}");
            Check("a cancel is read while the request runs and is answered at once", Has(output, "\"id\":3,\"ok\":true,\"cancelled\":true"), string.Join(" | ", Lines(output).ToArray()));
            Check("the cancelled request answers CANCELLED", WaitFor(delegate { return Has(output, "\"id\":1,\"ok\":false,\"code\":\"CANCELLED\""); }), string.Join(" | ", Lines(output).ToArray()));

            d.HandleLine("{\"id\":4,\"cmd\":\"wpd.cancel\",\"request\":1}");
            Check("a cancel for a request that has finished says nothing was cancelled", Has(output, "\"id\":4,\"ok\":true,\"cancelled\":false"), string.Join(" | ", Lines(output).ToArray()));
            d.HandleLine("{\"id\":5,\"cmd\":\"wpd.cancel\",\"request\":99}");
            d.HandleLine("{\"id\":6,\"cmd\":\"wpd.cancel\"}");
            Check("a cancel for an unknown request is ok and cancels nothing, and one without a request is BAD_REQUEST", Has(output, "\"id\":5,\"ok\":true,\"cancelled\":false") && Has(output, "\"id\":6,\"ok\":false,\"code\":\"BAD_REQUEST\""), string.Join(" | ", Lines(output).ToArray()));

            started.Reset();
            d.HandleLine("{\"id\":7,\"cmd\":\"test.slow\",\"tag\":\"my-tag\"}");
            started.WaitOne(5000);
            d.HandleLine("{\"id\":8,\"cmd\":\"test.slow\"}");
            d.HandleLine("{\"id\":7,\"cmd\":\"test.slow\"}");
            Check("a request id that is still running is refused, the first goes on", WaitFor(delegate { return Has(output, "\"id\":7,\"ok\":false,\"code\":\"BAD_REQUEST\""); }), string.Join(" | ", Lines(output).ToArray()));
            d.HandleLine("{\"id\":9,\"cmd\":\"wpd.cancel\",\"tag\":\"my-tag\"}");
            Check("a request can be cancelled by the tag it was started with", Has(output, "\"id\":9,\"ok\":true,\"cancelled\":true") && WaitFor(delegate { return Has(output, "\"id\":7,\"ok\":false,\"code\":\"CANCELLED\""); }), string.Join(" | ", Lines(output).ToArray()));

            d.HandleLine("{\"id\":10,\"cmd\":\"test.boom\"}");
            Check("a background request that throws is a FAILED reply and the helper goes on", WaitFor(delegate { return Has(output, "\"id\":10,\"ok\":false,\"code\":\"FAILED\""); }), string.Join(" | ", Lines(output).ToArray()));

            d.HandleLine("not json");
            d.HandleLine("{\"id\":11,\"cmd\":\"hello\"}");
            Check("a line that is not a request is still BAD_REQUEST with id null", Has(output, "{\"id\":null,\"ok\":false,\"code\":\"BAD_REQUEST\"") && Has(output, "\"id\":11,\"ok\":true"), string.Join(" | ", Lines(output).ToArray()));

            started.Reset();
            d.HandleLine("{\"id\":12,\"cmd\":\"test.slow\"}");
            started.WaitOne(5000);
            d.Shutdown(5000);
            Check("shutting down cancels what runs and waits for it", Has(output, "\"id\":12,\"ok\":false,\"code\":\"CANCELLED\""), string.Join(" | ", Lines(output).ToArray()));
            List<string> bad = new List<string>();
            foreach (string line in Lines(output))
            {
                if (!line.StartsWith("{") || !line.EndsWith("}"))
                {
                    bad.Add(line);
                }
            }
            Check("every output line is one whole JSON object", bad.Count == 0, string.Join(" | ", bad.ToArray()));
        }

        // ---- 64-bit sizes through Json.cs ----
        private static void Json4Gib()
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["size"] = 4294967297L;
            map["big"] = 9007199254740993L;
            string text = Json.Write(map);
            Check("Json.cs writes a size over 4 GiB as a plain integer", text == "{\"size\":4294967297,\"big\":9007199254740993}", text);
            Dictionary<string, object> back = (Dictionary<string, object>)Json.Parse(text);
            Check("Json.cs reads it back exactly", (long)back["size"] == 4294967297L && (long)back["big"] == 9007199254740993L, "not exact");
        }

        // ---- what counts as a camera, and the device's clock as text ----
        private static void Protocols()
        {
            Check("MTP and PTP protocols are cameras, MSC never is", Wpd.IsCameraProtocol("MTP: 1.00") && Wpd.IsCameraProtocol("PTP: 1.0") && Wpd.IsCameraProtocol("mtp") && Wpd.IsCameraProtocol("PTP") && !Wpd.IsCameraProtocol("MSC: 1.0") && !Wpd.IsCameraProtocol("msc") && !Wpd.IsCameraProtocol("") && !Wpd.IsCameraProtocol(null) && !Wpd.IsCameraProtocol("XMTP") && !Wpd.IsCameraProtocol(" MTP") && !Wpd.IsCameraProtocol("WIA"), "a protocol was classified wrongly");
            Check("the device's date is its wall clock text without a zone", Wpd.ClockText(new DateTime(2024, 3, 15, 14, 30, 12, DateTimeKind.Unspecified).ToOADate()) == "2024-03-15T14:30:12", Wpd.ClockText(new DateTime(2024, 3, 15, 14, 30, 12).ToOADate()));
            Check("a date with tenths keeps them and one without has none", Wpd.ClockText(new DateTime(2024, 3, 15, 14, 30, 12, 300).ToOADate()) == "2024-03-15T14:30:12.3" && Wpd.ClockText(new DateTime(2024, 12, 31, 23, 59, 59).ToOADate()) == "2024-12-31T23:59:59", Wpd.ClockText(new DateTime(2024, 3, 15, 14, 30, 12, 300).ToOADate()));
            Check("a date that cannot be read is no text", Wpd.ClockText(double.NaN) == null && Wpd.ClockText(1e300) == null && Wpd.ClockText(0) == null, "a bad date gave text");
            Check("a zone change of the PC cannot move the text (it is built from the date's own parts)", Wpd.ClockText(new DateTime(2024, 3, 31, 2, 30, 0, DateTimeKind.Utc).ToOADate()) == "2024-03-31T02:30:00" && Wpd.ClockText(new DateTime(2024, 10, 27, 2, 30, 0, DateTimeKind.Local).ToOADate()) == "2024-10-27T02:30:00", "a time inside a daylight-saving gap moved");
        }

        // ---- the COM declarations against what Windows says ----
        [DllImport("oleaut32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern void LoadTypeLibEx(string file, int regkind, out CT.ITypeLib lib);

        private static CT.ITypeInfo FindInterface(CT.ITypeLib lib, Guid iid)
        {
            int count = lib.GetTypeInfoCount();
            for (int i = 0; i < count; i++)
            {
                CT.ITypeInfo info;
                lib.GetTypeInfo(i, out info);
                IntPtr attrPointer;
                info.GetTypeAttr(out attrPointer);
                CT.TYPEATTR attr = (CT.TYPEATTR)Marshal.PtrToStructure(attrPointer, typeof(CT.TYPEATTR));
                info.ReleaseTypeAttr(attrPointer);
                if (attr.typekind == CT.TYPEKIND.TKIND_INTERFACE && attr.guid == iid)
                {
                    return info;
                }
            }
            return null;
        }

        private static string SlotName(CT.ITypeInfo info, int slot, int funcs)
        {
            for (int f = 0; f < funcs; f++)
            {
                IntPtr fp;
                info.GetFuncDesc(f, out fp);
                CT.FUNCDESC fd = (CT.FUNCDESC)Marshal.PtrToStructure(fp, typeof(CT.FUNCDESC));
                string[] names = new string[1];
                int got;
                info.GetNames(fd.memid, names, 1, out got);
                info.ReleaseFuncDesc(fp);
                if (fd.oVft / IntPtr.Size == slot)
                {
                    return names[0];
                }
            }
            return null;
        }

        private static void Interfaces()
        {
            CT.ITypeLib lib;
            LoadTypeLibEx(Path.Combine(Environment.SystemDirectory, "PortableDeviceApi.dll"), 2, out lib);
            foreach (Type type in Wpd.DeclaredInterfaces)
            {
                Guid iid = type.GUID;
                CT.ITypeInfo info = FindInterface(lib, iid);
                if (info == null)
                {
                    // IPortableDeviceDataStream is in the SDK's IDL but in no type library that ships with Windows.
                    Check(type.Name + " has IID " + iid + " (declared from the SDK's PortableDeviceApi.idl: not in the Windows type library)", type == typeof(IPortableDeviceDataStream), "its IID is in no type library of Windows");
                    continue;
                }
                IntPtr attrPointer;
                info.GetTypeAttr(out attrPointer);
                CT.TYPEATTR attr = (CT.TYPEATTR)Marshal.PtrToStructure(attrPointer, typeof(CT.TYPEATTR));
                info.ReleaseTypeAttr(attrPointer);
                System.Reflection.MethodInfo[] methods = type.GetMethods();
                Array.Sort(methods, delegate (System.Reflection.MethodInfo a, System.Reflection.MethodInfo b) { return a.MetadataToken.CompareTo(b.MetadataToken); });
                List<string> wrong = new List<string>();
                for (int i = 0; i < methods.Length; i++)
                {
                    string real = SlotName(info, i + 3, attr.cFuncs);
                    if (real == null)
                    {
                        wrong.Add(methods[i].Name + " is slot " + (i + 3) + ", beyond the " + attr.cFuncs + " methods Windows has");
                    }
                    else if (!methods[i].Name.StartsWith("Reserved") && methods[i].Name != real)
                    {
                        wrong.Add("slot " + (i + 3) + " is " + real + " in Windows but " + methods[i].Name + " here");
                    }
                }
                Check(type.Name + " has Windows's IID and its methods in Windows's vtable order", wrong.Count == 0, string.Join("; ", wrong.ToArray()));
            }

            // Objects that live in memory need no device: they prove the by-hand vtables answer.
            IPortableDeviceValues values = Wpd.NewValues();
            PropertyKey key = Wpd.Keys.ObjectName;
            int hr = values.SetStringValue(ref key, "DCIM");
            string text;
            int hr2 = values.GetStringValue(ref key, out text);
            Check("an in-memory values object keeps a string through the declared vtable", hr == 0 && hr2 == 0 && text == "DCIM", hr + " " + hr2 + " " + text);
            PropertyKey count = Wpd.Keys.ClientMajorVersion;
            uint number;
            values.SetUnsignedIntegerValue(ref count, 7);
            hr = values.GetUnsignedIntegerValue(ref count, out number);
            Check("an in-memory values object keeps a number through the declared vtable", hr == 0 && number == 7, hr + " " + number);
            ulong big;
            PropertyKey absent = Wpd.Keys.ObjectSize;
            hr = values.GetUnsignedLargeIntegerValue(ref absent, out big);
            Check("a value that is not there is an HRESULT failure, not a crash", hr != 0, "hr=" + hr);
            Marshal.ReleaseComObject(values);

            IPortableDeviceValues info2 = Wpd.ClientInfo();
            PropertyKey access = Wpd.Keys.ClientDesiredAccess;
            uint granted;
            hr = info2.GetUnsignedIntegerValue(ref access, out granted);
            Check("the client information asks for read access only (GENERIC_READ and nothing else)", hr == 0 && granted == 0x80000000u, hr + " 0x" + granted.ToString("X"));
            PropertyKey qos = Wpd.Keys.ClientSecurityQuality;
            hr = info2.GetUnsignedIntegerValue(ref qos, out granted);
            Check("the client information names AIM and sets the security quality of service", hr == 0 && granted == 2, hr + " " + granted);
            Marshal.ReleaseComObject(info2);

            IPortableDeviceKeyCollection keys = Wpd.NewKeys();
            PropertyKey one = Wpd.Keys.ObjectName;
            PropertyKey two = Wpd.Keys.ObjectSize;
            keys.Add(ref one);
            keys.Add(ref two);
            uint n;
            keys.GetCount(out n);
            PropertyKey second;
            keys.GetAt(1, out second);
            Check("an in-memory key collection holds the keys it was given, in order", n == 2 && second.Pid == two.Pid && second.Fmtid == two.Fmtid, n + " " + second.Pid);
            Marshal.ReleaseComObject(keys);

            IPortableDevice unopened = Wpd.NewDevice();
            Check("the free-threaded portable device object (CLSID_PortableDeviceFTM) can be made, and none is opened here", unopened != null, "no object");
            Marshal.ReleaseComObject(unopened);

            IPortableDeviceManager manager = Wpd.NewManager();
            uint devices = 0;
            hr = manager.GetDevices(IntPtr.Zero, ref devices);
            Check("the device manager answers a count of devices through the declared vtable (any number, no device is opened)", hr == 0, "hr=0x" + hr.ToString("X"));
            Marshal.ReleaseComObject(manager);
        }
    }
}
