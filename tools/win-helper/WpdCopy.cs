// The copy loop of wpd.copy (Task 204): what a device file becomes on the PC. C# 5, the compiler that ships with Windows.
//
// This file holds NO COM and touches the disk only through ILocalFiles (WpdLocalFiles.cs), so the helper's self-test can run all of it
// against a fake device and a fake disk, and a source test (apps/worker/src/win-helper-wpd-source.test.ts) can assert that nothing
// here calls File, Directory or FileStream. The rules, each with a self-test case in tools/win-helper/selftest/WpdSelfTest.cs:
//   * A file's name comes from the DEVICE and is hostile. PathRule refuses a name that is empty, "." or "..", that holds a separator,
//     a colon (a drive, an alternate data stream), one of < > " | ? * or a control character, that ends in a dot or a space, that is a
//     reserved device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9 and their superscript forms, CONIN$, CONOUT$, with or without an
//     extension) or that is over 240 UTF-8 bytes (the worker's own cap, packages/core/src/layout/resolve.ts). A refused name is that
//     file's error event; nothing is written for it. The target is the folder plus the names, and is checked to stay inside the folder.
//   * Bytes go to "<target>.part", created with CreateNew (an existing file is never opened for writing), through a buffer of 1 MiB;
//     the size written is compared with the size the device gave; only then is the .part closed and renamed to the target. A rename
//     never replaces a file. Anything else (a short or long read, a cancel, a device error) deletes the .part this copy created.
//   * Sizes are 64 bits end to end.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace AimHelper
{
    /// <summary>The device's bytes of one file, read in order. Read returns 0 at the end; a device that fails throws DeviceReadException.</summary>
    internal interface IByteSource : IDisposable
    {
        int Read(byte[] buffer, int count);

        /// <summary>The length the stream itself reports, or -1 when it does not say.</summary>
        long Length { get; }
    }

    /// <summary>The device failed to give bytes (it was unplugged, it hung up, a cancel broke the read).</summary>
    internal sealed class DeviceReadException : Exception
    {
        public readonly int Code;

        public DeviceReadException(int code, string message) : base(message)
        {
            Code = code;
        }
    }

    /// <summary>A name that cannot be a file on the PC.</summary>
    internal sealed class UnsafePathException : Exception
    {
        public UnsafePathException(string message) : base(message)
        {
        }
    }

    /// <summary>The disk, as the copy sees it: only these five things, so a fake can stand in and a test can see every one.</summary>
    internal interface ILocalFiles
    {
        bool Exists(string path);
        /// <summary>Creates a new, empty ".part" file for writing; throws IOException when anything of that name exists.</summary>
        Stream CreateNew(string path);
        /// <summary>Renames a ".part" to its final name; throws IOException when the final name exists (never replaces).</summary>
        void Rename(string from, string to);
        /// <summary>Deletes a ".part" file (and only that).</summary>
        void Delete(string path);
        void EnsureDirectory(string path);
    }

    /// <summary>What a device says one object is: the names from the storage down, and its size (-1 when it did not say).</summary>
    internal sealed class CopyItem
    {
        public readonly string[] Segments;
        public readonly long Size;
        /// <summary>
        /// The token of the storage the file is on (see StoreTokens): the first folder under the target folder, so that two storages that hold
        /// the same relpath (two card slots, each with DCIM/100X/IMG_0001.JPG) land in two places. The device always gives one; null (no
        /// store folder) exists for the self-test's fake sessions only.
        /// </summary>
        public readonly string Store;

        public CopyItem(string[] segments, long size, string store = null)
        {
            Segments = segments;
            Size = size;
            Store = store;
        }

        /// <summary>The names of the target below the folder: the store, then the relpath.</summary>
        public string[] TargetSegments()
        {
            if (Store == null)
            {
                return Segments;
            }
            List<string> all = new List<string>();
            all.Add(Store);
            all.AddRange(Segments);
            return all.ToArray();
        }
    }

    /// <summary>
    /// The tokens that tell the storages of one listing apart, so a file can be put in a folder of its own storage. A storage's token is
    /// its own name as the device gives it when that name is usable, else its position: "store1", "store2", ... in the device's order.
    /// A name is usable when it is non-empty, at most MaxLength characters, passes the SAME rule as a file name (PathRule.RejectName: no
    /// separator, colon, "..", reserved device name, control character, trailing dot or space) and no other storage has the same name
    /// (compared without regard to case, as Windows compares). A name that fails is replaced by the positional token, never used raw and
    /// never cut. Two storages can never get the same token: after the first pass, any token shared by two storages (a name that equals
    /// another storage's positional token, say) is replaced by its positional token until none is, and positional tokens differ by
    /// construction. A device with ONE storage gets a token too. The token need not be the same on the next plug: the history keys use the
    /// store-less relpath.
    /// </summary>
    internal static class StoreTokens
    {
        public const int MaxLength = 64;

        public static string[] Assign(IList<string> names)
        {
            int count = names.Count;
            string[] tokens = new string[count];
            for (int i = 0; i < count; i++)
            {
                tokens[i] = Usable(names[i]) && Occurrences(names, names[i]) == 1 ? names[i] : Positional(i);
            }
            // A token two storages share is not allowed to stay a name: positional tokens differ by construction, so this ends.
            for (int pass = 0; pass <= count; pass++)
            {
                int clash = -1;
                for (int i = 0; i < count && clash < 0; i++)
                {
                    if (tokens[i] != Positional(i) && Occurrences(tokens, tokens[i]) > 1)
                    {
                        clash = i;
                    }
                }
                if (clash < 0)
                {
                    break;
                }
                tokens[clash] = Positional(clash);
            }
            return tokens;
        }

        public static string Positional(int index)
        {
            return "store" + (index + 1);
        }

        private static bool Usable(string name)
        {
            return !string.IsNullOrEmpty(name) && name.Length <= MaxLength && PathRule.RejectName(name) == null;
        }

        private static int Occurrences(IList<string> items, string wanted)
        {
            int found = 0;
            foreach (string item in items)
            {
                if (string.Equals(item, wanted, StringComparison.OrdinalIgnoreCase))
                {
                    found++;
                }
            }
            return found;
        }
    }

    /// <summary>The device as the batch sees it.</summary>
    internal interface ICopySession
    {
        /// <summary>The names and size of an object; throws HelperException (NOT_FOUND...) when it is no file.</summary>
        CopyItem Describe(string handle);
        /// <summary>Opens the object's bytes for reading only.</summary>
        IByteSource Open(string handle);
        /// <summary>
        /// What the device as a WHOLE is doing, asked after a file failed (never before): DeviceProbe.Ok when it is still connected and
        /// answers, Gone when it is no longer there, Busy when it is there but refuses even a device-level read. A failure of one object
        /// (a file deleted on the camera, a protected file) says nothing about the device: only this answer ends a copy.
        /// </summary>
        string Probe();
    }

    internal static class DeviceProbe
    {
        public const string Ok = "ok";
        public const string Gone = "gone";
        public const string Busy = "busy";
    }

    internal static class PathRule
    {
        public const int MaxNameBytes = 240;

        private static readonly char[] Forbidden = new char[] { '\\', '/', ':', '*', '?', '"', '<', '>', '|' };
        private static readonly string[] Reserved = new string[] { "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$" };

        /// <summary>null when every name may be a file or folder name on Windows, else why not.</summary>
        public static string Reject(IList<string> segments)
        {
            if (segments == null || segments.Count == 0)
            {
                return "the object has no name";
            }
            foreach (string name in segments)
            {
                string reason = RejectName(name);
                if (reason != null)
                {
                    return reason;
                }
            }
            return null;
        }

        public static string RejectName(string name)
        {
            if (string.IsNullOrEmpty(name))
            {
                return "a name is empty";
            }
            if (name == "." || name == "..")
            {
                return "a name is '" + name + "'";
            }
            foreach (char c in name)
            {
                if (c < 0x20 || c == 0x7f)
                {
                    return "a name holds a control character";
                }
                if (Array.IndexOf(Forbidden, c) >= 0)
                {
                    return "a name holds the character '" + c + "'";
                }
            }
            char last = name[name.Length - 1];
            if (last == '.' || last == ' ')
            {
                return "a name ends in a dot or a space";
            }
            if (Encoding.UTF8.GetByteCount(name) > MaxNameBytes)
            {
                return "a name is over " + MaxNameBytes + " bytes";
            }
            if (IsReservedDeviceName(name))
            {
                return "a name is a reserved device name";
            }
            return null;
        }

        /// <summary>CON.txt, nul, COM1, lpt9.jpg, COM and LPT with a superscript digit, CONIN$ and CONOUT$: Windows opens a device, not a file.</summary>
        private static bool IsReservedDeviceName(string name)
        {
            int dot = name.IndexOf('.');
            string stem = (dot < 0 ? name : name.Substring(0, dot)).TrimEnd(' ').ToUpperInvariant();
            if (Array.IndexOf(Reserved, stem) >= 0)
            {
                return true;
            }
            if (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")))
            {
                char digit = stem[3];
                return (digit >= '1' && digit <= '9') || digit == '\u00b9' || digit == '\u00b2' || digit == '\u00b3';
            }
            return false;
        }

        /// <summary>
        /// The full path of a file whose names are given, under a folder from RequireDirectory. Throws UnsafePathException for a refused
        /// name, and again if the joined path is not (after Windows normalises it) inside the folder: the second check is the belt for
        /// the braces of the first.
        /// </summary>
        public static string TargetOf(string dir, IList<string> segments)
        {
            string reason = Reject(segments);
            if (reason != null)
            {
                throw new UnsafePathException(reason);
            }
            // The folder is normalised once, the way Windows normalises every path (this also expands an 8.3 short name such as USER~1 in
            // the folder to its long name), and the target is built on THAT. Comparing a path built on the folder as it was spelled with the
            // normalised one would refuse every file of a folder that has a short-name component.
            string root;
            string full;
            string prefix;
            string joined;
            try
            {
                root = Path.GetFullPath(dir);
                prefix = root.EndsWith("\\") ? root : root + "\\";
                joined = prefix + string.Join("\\", new List<string>(segments).ToArray());
                full = Path.GetFullPath(joined);
            }
            catch (Exception e)
            {
                throw new UnsafePathException("the path is not usable (" + e.Message + ")");
            }
            if (!string.Equals(full, joined, StringComparison.OrdinalIgnoreCase) || !full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                throw new UnsafePathException("the path would leave the folder");
            }
            return joined;
        }

        /// <summary>The folder of a target, without a trailing separator.</summary>
        public static string ParentOf(string target)
        {
            return target.Substring(0, target.LastIndexOf('\\'));
        }

        /// <summary>
        /// The folder a copy writes under: an absolute path with a drive letter (C:\x) or a network share (\\server\share\x), with no
        /// "." or ".." and no device prefix (\\?\ or \\.\), that exists. Returned without a trailing separator (a drive root keeps it).
        /// BAD_REQUEST otherwise.
        /// </summary>
        public static string RequireDirectory(string dir, Func<string, bool> exists)
        {
            string prefix;
            string rest;
            bool share = false;
            if (dir == null || dir.Length < 3)
            {
                throw Bad("dir must be an absolute folder such as C:\\work");
            }
            if (dir[0] < 0x80 && char.IsLetter(dir[0]) && dir[1] == ':' && dir[2] == '\\')
            {
                prefix = dir.Substring(0, 3);
                rest = dir.Substring(3);
            }
            else if (dir.StartsWith("\\\\") && dir[2] != '?' && dir[2] != '.')
            {
                prefix = "\\\\";
                rest = dir.Substring(2);
                share = true;
            }
            else
            {
                throw Bad("dir must be an absolute folder such as C:\\work");
            }
            if (rest.EndsWith("\\"))
            {
                rest = rest.Substring(0, rest.Length - 1);
            }
            List<string> parts = new List<string>();
            if (rest.Length > 0)
            {
                parts.AddRange(rest.Split('\\'));
            }
            if (share && parts.Count < 2)
            {
                throw Bad("dir must name a server and a share");
            }
            foreach (string part in parts)
            {
                if (part.Length == 0 || part == "." || part == "..")
                {
                    throw Bad("dir must not hold '.', '..' or an empty folder name");
                }
                if (HasForbidden(part))
                {
                    throw Bad("dir holds a character a folder name cannot hold");
                }
            }
            string normalised = prefix + string.Join("\\", parts.ToArray());
            if (!exists(normalised))
            {
                throw Bad("dir must be an existing folder");
            }
            return normalised;
        }

        private static bool HasForbidden(string text)
        {
            foreach (char c in text)
            {
                if (c < 0x20 || c == 0x7f || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|' || c == '/')
                {
                    return true;
                }
            }
            return false;
        }

        private static HelperException Bad(string message)
        {
            return new HelperException(ErrorCodes.BadRequest, message);
        }
    }

    internal static class CopyKinds
    {
        public const string Done = "done";
        public const string Error = "error";
        public const string Cancelled = "cancelled";
        public const string Device = "device";
    }

    internal sealed class CopyResult
    {
        public readonly string Kind;
        public readonly string Message;
        public readonly long Size;

        /// <summary>The code of the device failure behind a Device result (DEVICE_GONE, BUSY), or null for a read error whose cause is not known.</summary>
        public readonly string Code;

        /// <summary>What Windows said about a Device result, for the worker's log only: Message is the plain words the page shows, and has none of it. Null when there is none.</summary>
        public readonly string Detail;

        public CopyResult(string kind, string message, long size, string code = null, string detail = null)
        {
            Kind = kind;
            Message = message;
            Size = size;
            Code = code;
            Detail = detail;
        }
    }

    internal static class CopyEngine
    {
        public const int BufferSize = 1048576;
        public const string PartSuffix = ".part";

        /// <summary>MTP's 32-bit "all ones": a size field that says "4 GiB or more", not a size. A stream may pass it through as its length too (I4).</summary>
        public const long SizeUnknown32 = 0xFFFFFFFFL;

        /// <summary>
        /// The size a copy is held to: the one the device described; when it described none (-1), the stream's own length, unless that is only the
        /// 32-bit marker (then -1: the bytes received are the file, as for a PTP/IP camera's clip of 4 GiB or more).
        /// </summary>
        public static long ExpectedSize(long described, long streamLength)
        {
            if (described >= 0)
            {
                return described;
            }
            return streamLength == SizeUnknown32 ? -1 : streamLength;
        }

        /// <summary>
        /// Copies one file's bytes to target through "target.part". expected is the size the device gave (-1: the stream's own length is
        /// used, and failing that the bytes received are trusted). Never throws: the result says done, error (this file only), cancelled
        /// or device (the device failed while giving bytes; the caller decides whether it is gone).
        /// </summary>
        public static CopyResult CopyOne(IByteSource source, long expected, string target, ILocalFiles files, CancelToken cancel, byte[] buffer)
        {
            if (cancel.IsCancelled)
            {
                return new CopyResult(CopyKinds.Cancelled, "cancelled", 0);
            }
            string part = target + PartSuffix;
            if (files.Exists(target))
            {
                return new CopyResult(CopyKinds.Error, "a file of that name is already in the folder; it was not replaced", 0);
            }
            if (files.Exists(part))
            {
                return new CopyResult(CopyKinds.Error, "a partial file of that name is already in the folder; it was left as it is", 0);
            }
            Stream output = null;
            bool created = false;
            bool renamed = false;
            CopyResult result;
            try
            {
                output = files.CreateNew(part);
                created = true;
                result = Pump(source, expected, output, cancel, buffer);
                if (result.Kind == CopyKinds.Done)
                {
                    output.Flush();
                    output.Dispose();
                    output = null;
                    files.Rename(part, target);
                    renamed = true;
                }
            }
            catch (Exception e)
            {
                result = new CopyResult(CopyKinds.Error, "could not write the file (" + e.Message + ")", 0);
            }
            finally
            {
                if (output != null)
                {
                    output.Dispose();
                }
                if (created && !renamed)
                {
                    DeleteQuietly(files, part);
                }
            }
            return result;
        }

        /// <summary>The loop. Done with the size written when the whole file was written; else why it was not.</summary>
        private static CopyResult Pump(IByteSource source, long expected, Stream output, CancelToken cancel, byte[] buffer)
        {
            long total = 0;
            if (expected < 0)
            {
                expected = ExpectedSize(expected, source.Length);
            }
            while (true)
            {
                if (cancel.IsCancelled)
                {
                    return new CopyResult(CopyKinds.Cancelled, "cancelled", total);
                }
                int n;
                try
                {
                    n = source.Read(buffer, buffer.Length);
                }
                catch (DeviceReadException e)
                {
                    if (cancel.IsCancelled)
                    {
                        return new CopyResult(CopyKinds.Cancelled, "cancelled", total);
                    }
                    return new CopyResult(CopyKinds.Device, "the camera stopped giving this file's data after " + total + " bytes", total, null, "the device stopped giving bytes after " + total + " (" + e.Message + ")");
                }
                if (n <= 0)
                {
                    break;
                }
                total += n;
                if (expected >= 0 && total > expected)
                {
                    return new CopyResult(CopyKinds.Error, "the device gave more bytes than the " + expected + " it said the file has", total);
                }
                output.Write(buffer, 0, n);
            }
            if (expected >= 0 && total != expected)
            {
                return new CopyResult(CopyKinds.Error, "the device gave only " + total + " of the " + expected + " bytes it said the file has", total);
            }
            return new CopyResult(CopyKinds.Done, null, total);
        }

        private static void DeleteQuietly(ILocalFiles files, string part)
        {
            try
            {
                files.Delete(part);
            }
            catch (Exception e)
            {
                Console.Error.WriteLine("aim-helper: could not remove " + part + ": " + e.Message);
            }
        }
    }

    internal sealed class BatchResult
    {
        public int Copied;
        public int Failed;
        public string Ended = CopyBatch.EndedDone;
    }

    internal static class CopyBatch
    {
        public const string EndedDone = "done";
        public const string EndedCancelled = "cancelled";
        public const string EndedGone = "gone";
        public const string EndedBusy = "busy";

        /// <summary>
        /// Copies the objects in order into dir, one event per file through emit ({ handle, path, size } or { handle, error }). A file
        /// that fails (a hostile name, a short read, a name that exists) is its own error and the batch goes on. A cancel ends the batch
        /// at once, with no event for the file it hit. A device that fails and is no longer connected ends it too.
        /// </summary>
        public static BatchResult Run(ICopySession session, IList<string> handles, string dir, ILocalFiles files, CancelToken cancel, Action<Dictionary<string, object>> emit)
        {
            BatchResult batch = new BatchResult();
            byte[] buffer = new byte[CopyEngine.BufferSize];
            foreach (string handle in handles)
            {
                if (cancel.IsCancelled)
                {
                    batch.Ended = EndedCancelled;
                    break;
                }
                CopyResult result = CopyFile(session, handle, dir, files, cancel, buffer);
                if (result.Kind == CopyKinds.Cancelled)
                {
                    batch.Ended = EndedCancelled;
                    break;
                }
                // A file that failed does not say the device did. Only the device-level probe decides that, and only for a failure that could
                // be the device's (a device error, a read that stopped): Gone and Busy end the copy; Ok (or a probe that cannot tell) makes it
                // that file's error and the copy goes on, because the next file will show a device that really is gone.
                string state = result.Kind == CopyKinds.Device ? ProbeOf(session) : DeviceProbe.Ok;
                Dictionary<string, object> ev = new Dictionary<string, object>();
                ev["handle"] = handle;
                if (result.Kind == CopyKinds.Done)
                {
                    ev["path"] = result.Message;
                    ev["size"] = result.Size;
                    batch.Copied++;
                }
                else
                {
                    // A Device result is in plain words; what Windows said is "detail", for the worker's log. "gone" is the probe's own answer
                    // that the device is no longer connected (the worker then says so in its own words, not with this file's).
                    bool onlyThisFile = result.Kind == CopyKinds.Device && result.Code != null && state == DeviceProbe.Ok;
                    // One file the camera refuses while it still answers: a BUSY answer here is that file (protected, or held by another program), so it does not say the whole camera is locked and then add that
                    // only this file failed. A camera that is locked or busy as a whole (the probe says so) keeps its words.
                    if (onlyThisFile && result.Code == ErrorCodes.Busy)
                    {
                        ev["error"] = "the camera would not give this file: it may be protected, or in use by another program";
                    }
                    else
                    {
                        ev["error"] = onlyThisFile ? result.Message + " (the device itself is still connected and answering, so only this file failed)" : result.Message;
                    }
                    if (result.Detail != null)
                    {
                        ev["detail"] = result.Detail;
                    }
                    if (state == DeviceProbe.Gone)
                    {
                        ev["gone"] = true;
                    }
                    batch.Failed++;
                }
                emit(ev);
                if (state == DeviceProbe.Gone)
                {
                    batch.Ended = EndedGone;
                    break;
                }
                if (state == DeviceProbe.Busy)
                {
                    batch.Ended = EndedBusy;
                    break;
                }
            }
            return batch;
        }

        /// <summary>The device-level probe, which never throws: a probe that cannot tell leaves the failure to the file it came from (M8).</summary>
        private static string ProbeOf(ICopySession session)
        {
            try
            {
                return session.Probe();
            }
            catch (Exception)
            {
                return DeviceProbe.Ok;
            }
        }

        /// <summary>One object; a Done result carries the final path in Message.</summary>
        private static CopyResult CopyFile(ICopySession session, string handle, string dir, ILocalFiles files, CancelToken cancel, byte[] buffer)
        {
            try
            {
                CopyItem item = session.Describe(handle);
                string target = PathRule.TargetOf(dir, item.TargetSegments());
                if (files.Exists(target) || files.Exists(target + CopyEngine.PartSuffix))
                {
                    return new CopyResult(CopyKinds.Error, "a file of that name is already in the folder; it was not replaced", 0);
                }
                files.EnsureDirectory(PathRule.ParentOf(target));
                CopyResult copied;
                using (IByteSource source = session.Open(handle))
                {
                    copied = CopyEngine.CopyOne(source, item.Size, target, files, cancel, buffer);
                }
                return copied.Kind == CopyKinds.Done ? new CopyResult(CopyKinds.Done, target, copied.Size) : copied;
            }
            catch (UnsafePathException e)
            {
                return new CopyResult(CopyKinds.Error, "unsafe name: " + e.Message, 0);
            }
            catch (HelperException e)
            {
                // A FAILED answer may be the device's too (an HRESULT that is neither gone nor busy, from a device that went away): the probe decides
                // (M8), and when the device answers it is this file's error as before.
                if (e.Code == ErrorCodes.DeviceGone || e.Code == ErrorCodes.Busy || e.Code == ErrorCodes.Failed)
                {
                    // BUSY is something a person can act on: its own plain words (another program has the camera, or it is locked).
                    string plain = e.Code == ErrorCodes.Busy ? "the camera is locked or in use by another program" : "the camera could not read this file";
                    return new CopyResult(CopyKinds.Device, plain, 0, e.Code, e.Message);
                }
                return new CopyResult(CopyKinds.Error, e.Message, 0);
            }
            catch (DeviceReadException e)
            {
                return cancel.IsCancelled ? new CopyResult(CopyKinds.Cancelled, "cancelled", 0) : new CopyResult(CopyKinds.Device, "the camera stopped answering for this file", 0, null, e.Message);
            }
            catch (Exception e)
            {
                return new CopyResult(CopyKinds.Device, "AIM could not read this file from the camera", 0, null, e.GetType().Name + ": " + e.Message);
            }
        }
    }
}
