// The volume commands (design 5.8, 6.1, 6.2): volume.info and volume.eject. C# 5, the compiler that ships with Windows.
//
// These are DEVICE commands (ruling R1076): the worker runs them in a second instance of aim-helper.exe that holds no job, so
// nothing in this file touches the job, and every failure is a reply { ok: false, code, message }, never the end of the process.
// The unsafe surface is kept small on purpose: every control code goes through one DeviceIoControl declaration with plain byte
// arrays (no struct is marshalled), and every other Win32 call takes strings and out values only.
//
// CARD SAFETY, the rules this file keeps (each has a test in apps/worker/src/win-helper-volumes.windows.test.ts or in the
// helper's self-test, tools/win-helper/selftest):
//   * volume.info opens the volume (and, for an NTFS serial, the volume's root folder) asking for NO access rights (desired access 0:
//     it is still an open, a handle that can be asked questions and cannot read or write a byte) and sends only
//     IOCTL_STORAGE_QUERY_PROPERTY and FSCTL_GET_NTFS_VOLUME_DATA, which ask and change nothing.
//   * volume.eject refuses before it opens anything: the system drive, a network, RAM, optical or unknown drive, and a fixed
//     disk whose bus is not USB, SD or MMC. Only then does it open the volume, and then it sends, in this order and only in this
//     order: FSCTL_LOCK_VOLUME (retried for 2 s) and, ONLY IF the lock succeeded, FSCTL_DISMOUNT_VOLUME,
//     IOCTL_STORAGE_MEDIA_REMOVAL (allow) and IOCTL_STORAGE_EJECT_MEDIA. A lock that fails is IN_USE and nothing else is sent.
//   * It never ejects a device (no CM_Request_Device_Eject, no handle to the disk or to the reader): the request is for the
//     volume, so the other cards of a multi-slot reader stay.
//   * AIM_HELPER_TRACE=1 makes the helper write every open and every control code to stderr, which is how the tests (and the
//     owner's hardware check) see exactly what reached a volume.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace AimHelper
{
    /// <summary>With AIM_HELPER_TRACE=1: one line on stderr for every open of a volume and every control code sent to it.</summary>
    internal static class VolumeTrace
    {
        private static readonly bool Enabled = Environment.GetEnvironmentVariable("AIM_HELPER_TRACE") == "1";

        public static void Line(string text)
        {
            if (Enabled)
            {
                Console.Error.WriteLine("aim-helper: trace: " + text);
            }
        }
    }

    /// <summary>What an eject may be asked of, as a rule that needs no volume: it decides before anything is opened.</summary>
    internal static class EjectPolicy
    {
        /// <summary>
        /// null when the drive may be ejected, or the reason it never is. The system drive is refused whatever its type; a removable
        /// drive is allowed; a fixed drive only on a USB, SD or MMC bus (an external disk or a card reader's own bay), and the bus is
        /// asked only for a fixed drive; a network, RAM, optical or unknown drive is refused. A fixed drive whose bus cannot be read
        /// is refused: when in doubt a volume is left alone.
        /// </summary>
        public static string Refusal(char letter, string driveType, IEnumerable<char> systemLetters, Func<string> bus)
        {
            foreach (char system in systemLetters)
            {
                if (system == letter)
                {
                    return "the system drive is never ejected";
                }
            }
            if (driveType == "removable")
            {
                return null;
            }
            if (driveType == "fixed")
            {
                string name = bus();
                if (name == "usb" || name == "sd" || name == "mmc")
                {
                    return null;
                }
                return "a fixed disk that is not on a USB, SD or MMC bus is never ejected (its bus is " + (name ?? "unknown") + ")";
            }
            return "a " + driveType + " drive is never ejected";
        }
    }

    /// <summary>What the eject sequence sends to one open volume. Each call returns 0 when it worked, else the Win32 error.</summary>
    internal interface IEjectTarget
    {
        int Lock();
        int Dismount();
        int AllowRemoval();
        int Eject();
    }

    /// <summary>
    /// The only order in which anything is sent to a volume to eject it: lock (retried for 2 s), and only if the lock succeeded,
    /// dismount, allow removal, eject. A lock that never succeeds is IN_USE and ends the sequence with nothing else sent; a lock that fails
    /// because the slot holds no media (NOT_READY, NO_MEDIA) is not another program's doing: it is not retried, nothing else is sent, and
    /// the caller's check of the volume answers (a slot with no media counts as ejected). The clock and the sleep are parameters so that the
    /// self-test runs it without waiting.
    /// </summary>
    internal static class EjectSequence
    {
        public const int ErrorNotReady = 21;
        public const int ErrorNoMediaInDevice = 1112;

        /// <summary>The Win32 errors that say the slot holds no media.</summary>
        public static bool IsNoMedia(int error)
        {
            return error == ErrorNotReady || error == ErrorNoMediaInDevice;
        }

        public const int LockWindowMs = 2000;
        public const int LockRetryMs = 100;
        public const int VerifyWindowMs = 3000;
        public const int VerifyPollMs = 100;

        /// <summary>Throws HelperException (IN_USE or FAILED) when the volume was not ejected; returns when the eject call succeeded.</summary>
        public static void Run(IEjectTarget target, Func<long> now, Action<int> sleep)
        {
            long deadline = now() + LockWindowMs;
            int lockError = target.Lock();
            while (lockError != 0)
            {
                if (IsNoMedia(lockError))
                {
                    return;
                }
                if (now() >= deadline)
                {
                    throw new HelperException(ErrorCodes.InUse, "Another program is using this volume, so Windows would not lock it (" + Describe(lockError) + ")");
                }
                sleep(LockRetryMs);
                lockError = target.Lock();
            }
            int error = target.Dismount();
            if (error != 0)
            {
                throw new HelperException(ErrorCodes.Failed, "Windows would not dismount the locked volume (" + Describe(error) + ")");
            }
            // Many readers do not implement the prevent-removal request; the eject below says whether it mattered.
            target.AllowRemoval();
            error = target.Eject();
            if (error != 0)
            {
                throw new HelperException(ErrorCodes.Failed, "Windows would not eject the media (" + Describe(error) + ")");
            }
        }

        /// <summary>After the eject call: true as soon as the volume has no media or no letter, false when it is still there after 3 s.</summary>
        public static bool Verify(Func<bool> mediaGone, Func<long> now, Action<int> sleep)
        {
            long deadline = now() + VerifyWindowMs;
            while (true)
            {
                if (mediaGone())
                {
                    return true;
                }
                if (now() >= deadline)
                {
                    return false;
                }
                sleep(VerifyPollMs);
            }
        }

        public static string Describe(int error)
        {
            return new Win32Exception(error).Message + ", Win32 error " + error;
        }
    }

    /// <summary>One handle to a volume (\\.\E:), opened with the access its caller names, and the control codes the helper may send it.</summary>
    internal sealed class VolumeHandle : IEjectTarget, IDisposable
    {
        private const uint GenericRead = 0x80000000;
        private const uint GenericWrite = 0x40000000;
        private const uint ShareAll = 0x7; // read, write and delete: the handle never keeps another program out
        private const uint OpenExisting = 3;
        private const uint FileFlagBackupSemantics = 0x02000000;
        private const uint FsctlLockVolume = 0x00090018;
        private const uint FsctlDismountVolume = 0x00090020;
        private const uint FsctlGetNtfsVolumeData = 0x00090064;
        private const uint IoctlStorageQueryProperty = 0x002D1400;
        private const uint IoctlStorageMediaRemoval = 0x002D4804;
        private const uint IoctlStorageEjectMedia = 0x002D4808;

        /// <summary>No access at all: enough to ask the volume questions, not to read or write a byte of it.</summary>
        public const uint QueryAccess = 0;
        /// <summary>What the lock, dismount and eject of an eject need (the documented recipe); the helper never reads or writes data with it.</summary>
        public const uint EjectAccess = GenericRead | GenericWrite;

        private static readonly IntPtr InvalidHandle = new IntPtr(-1);

        private readonly char letter;
        private IntPtr handle;

        private VolumeHandle(char letter, IntPtr handle)
        {
            this.letter = letter;
            this.handle = handle;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DeviceIoControl(IntPtr handle, uint code, byte[] input, uint inputSize, byte[] output, uint outputSize, out uint returned, IntPtr overlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        /// <summary>Opens the volume (\\.\E:); null with the Win32 error when Windows would not.</summary>
        public static VolumeHandle Open(char letter, uint access, out int error)
        {
            return OpenPath(letter, "\\\\.\\" + letter + ":", access, 0, out error);
        }

        /// <summary>
        /// Opens the root folder of the volume (E:\) with the access the caller names (QueryAccess: none), as a folder (backup
        /// semantics). NTFS answers FSCTL_GET_NTFS_VOLUME_DATA on this handle without administrator rights, which it does not on a
        /// no-access volume handle (Win32 error 1).
        /// </summary>
        public static VolumeHandle OpenRoot(char letter, uint access, out int error)
        {
            return OpenPath(letter, letter + ":\\", access, FileFlagBackupSemantics, out error);
        }

        private static VolumeHandle OpenPath(char letter, string path, uint access, uint flags, out int error)
        {
            VolumeTrace.Line("open " + path + " access=0x" + access.ToString("X"));
            IntPtr handle = CreateFile(path, access, ShareAll, IntPtr.Zero, OpenExisting, flags, IntPtr.Zero);
            if (handle == InvalidHandle || handle == IntPtr.Zero)
            {
                error = Marshal.GetLastWin32Error();
                VolumeTrace.Line("failed open " + path + " error=" + error);
                return null;
            }
            error = 0;
            return new VolumeHandle(letter, handle);
        }

        public void Dispose()
        {
            if (handle != IntPtr.Zero)
            {
                CloseHandle(handle);
                handle = IntPtr.Zero;
                VolumeTrace.Line("close " + letter + ":");
            }
        }

        public int Lock()
        {
            return Control("LOCK_VOLUME", FsctlLockVolume, null, null);
        }

        public int Dismount()
        {
            return Control("DISMOUNT_VOLUME", FsctlDismountVolume, null, null);
        }

        /// <summary>IOCTL_STORAGE_MEDIA_REMOVAL with PreventMediaRemoval = FALSE: nothing is locked in, removal is allowed.</summary>
        public int AllowRemoval()
        {
            return Control("MEDIA_REMOVAL", IoctlStorageMediaRemoval, new byte[] { 0 }, null);
        }

        public int Eject()
        {
            return Control("EJECT_MEDIA", IoctlStorageEjectMedia, null, null);
        }

        /// <summary>The bus of the disk under the volume ("usb", "sd", "sata", ...), or null when it cannot be asked.</summary>
        public string Bus()
        {
            // STORAGE_PROPERTY_QUERY { PropertyId = StorageDeviceProperty (0), QueryType = PropertyStandardQuery (0), 1 byte, padded }.
            byte[] query = new byte[12];
            byte[] reply = new byte[1024];
            uint returned;
            if (Control("QUERY_PROPERTY", IoctlStorageQueryProperty, query, reply, out returned) != 0 || returned < 32)
            {
                return null;
            }
            // STORAGE_DEVICE_DESCRIPTOR.BusType is the 4 bytes at offset 28.
            return BusName(BitConverter.ToUInt32(reply, 28));
        }

        /// <summary>
        /// The 64-bit serial of an NTFS volume (NTFS_VOLUME_DATA_BUFFER.VolumeSerialNumber, offset 0), or false when Windows would not
        /// say. Ask it of a root-folder handle (OpenRoot): a volume handle opened with no access answers error 1 to this request.
        /// </summary>
        public bool NtfsSerial(out ulong serial)
        {
            byte[] reply = new byte[512];
            uint returned;
            serial = 0;
            if (Control("GET_NTFS_VOLUME_DATA", FsctlGetNtfsVolumeData, null, reply, out returned) != 0 || returned < 8)
            {
                return false;
            }
            serial = BitConverter.ToUInt64(reply, 0);
            return true;
        }

        private int Control(string name, uint code, byte[] input, byte[] output)
        {
            uint returned;
            return Control(name, code, input, output, out returned);
        }

        private int Control(string name, uint code, byte[] input, byte[] output, out uint returned)
        {
            VolumeTrace.Line("ioctl " + letter + ": " + name);
            uint inputSize = input == null ? 0 : (uint)input.Length;
            uint outputSize = output == null ? 0 : (uint)output.Length;
            if (DeviceIoControl(handle, code, input, inputSize, output, outputSize, out returned, IntPtr.Zero))
            {
                return 0;
            }
            int error = Marshal.GetLastWin32Error();
            VolumeTrace.Line("failed ioctl " + letter + ": " + name + " error=" + error);
            return error;
        }

        public static string BusName(uint busType)
        {
            switch (busType)
            {
                case 1: return "scsi";
                case 2: return "atapi";
                case 3: return "ata";
                case 4: return "1394";
                case 5: return "ssa";
                case 6: return "fibre";
                case 7: return "usb";
                case 8: return "raid";
                case 9: return "iscsi";
                case 10: return "sas";
                case 11: return "sata";
                case 12: return "sd";
                case 13: return "mmc";
                case 14: return "virtual";
                case 15: return "filebackedvirtual";
                case 16: return "spaces";
                case 17: return "nvme";
                case 18: return "scm";
                case 19: return "ufs";
                default: return "unknown";
            }
        }
    }

    internal static class Volumes
    {
        private const int ErrorNotReady = EjectSequence.ErrorNotReady;
        private const int ErrorFileNotFound = 2;
        private const int ErrorPathNotFound = 3;
        private const int ErrorAccessDenied = 5;
        private const int ErrorSharingViolation = 32;
        private const int ErrorUnrecognizedVolume = 1005;
        private const int ErrorNoMediaInDevice = EjectSequence.ErrorNoMediaInDevice;
        private const int ErrorDeviceNotConnected = 1167;

        private static readonly Stopwatch Clock = Stopwatch.StartNew();

        [DllImport("kernel32.dll")]
        private static extern uint GetLogicalDrives();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetDriveType(string root);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool GetVolumeInformation(string root, StringBuilder label, uint labelSize, out uint serial, out uint maxComponentLength, out uint flags, StringBuilder fileSystem, uint fileSystemSize);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool GetDiskFreeSpaceEx(string root, out ulong freeToCaller, out ulong total, out ulong totalFree);

        [DllImport("kernel32.dll")]
        private static extern uint SetErrorMode(uint mode);

        /// <summary>
        /// A reader slot with no card must answer "not ready", not put a "insert a disk" box on the screen of the person at the PC.
        /// Called once, before the first volume is asked.
        /// </summary>
        private static void FailCriticalErrorsQuietly()
        {
            uint previous = SetErrorMode(0);
            SetErrorMode(previous | 0x0001);
        }

        private static bool quiet;

        private static void EnsureQuiet()
        {
            if (!quiet)
            {
                FailCriticalErrorsQuietly();
                quiet = true;
            }
        }

        /// <summary>The drive letter of a request's "letter": "E", "e", "E:" or "e:" give 'E'; anything else is a BAD_REQUEST.</summary>
        public static char RequireLetter(Request request)
        {
            object value;
            request.Args.TryGetValue("letter", out value);
            char letter = ParseLetter(value as string);
            if (letter == '\0')
            {
                throw new HelperException(ErrorCodes.BadRequest, "letter must be a drive letter such as \"E\" or \"E:\"");
            }
            return letter;
        }

        /// <summary>'A'..'Z' for one ASCII letter with an optional colon, in either case; '\0' for anything else.</summary>
        public static char ParseLetter(string text)
        {
            if (text == null || text.Length == 0 || text.Length > 2 || (text.Length == 2 && text[1] != ':'))
            {
                return '\0';
            }
            char c = text[0];
            if (c >= 'a' && c <= 'z')
            {
                return (char)(c - 'a' + 'A');
            }
            return c >= 'A' && c <= 'Z' ? c : '\0';
        }

        /// <summary>volume.info { letter }: the drive type, bus, file system, label, serial, size and whether there is media.</summary>
        public static Dictionary<string, object> Info(Request request)
        {
            EnsureQuiet();
            char letter = RequireLetter(request);
            string driveType = DriveTypeOf(letter);
            Dictionary<string, object> reply = new Dictionary<string, object>();
            reply["driveType"] = driveType;
            reply["bus"] = null;
            reply["fstype"] = null;
            reply["label"] = null;
            reply["serial"] = null;
            reply["size"] = null;
            reply["hasMedia"] = true;
            // A network share is not asked: a dead one would hold the helper for its whole timeout, and it is never a card. Nor is RAM.
            if (driveType == "network" || driveType == "ramdisk")
            {
                return reply;
            }
            string label;
            string fileSystem;
            uint serial32;
            int error = ReadVolumeInformation(letter, out label, out fileSystem, out serial32);
            if (error == ErrorNotReady || error == ErrorNoMediaInDevice)
            {
                reply["hasMedia"] = false; // a reader slot or optical drive with nothing in it
                return reply;
            }
            bool recognised = error == 0;
            if (!recognised && error != ErrorUnrecognizedVolume)
            {
                throw Failed("GetVolumeInformation", error);
            }
            ulong total;
            ulong ignoredFree;
            ulong ignoredFreeToCaller;
            if (GetDiskFreeSpaceEx(letter + ":\\", out ignoredFreeToCaller, out total, out ignoredFree))
            {
                reply["size"] = (long)total;
            }
            // A volume Windows does not recognise (RAW) has no free-space answer: its size stays null, like its label and serial.
            reply["bus"] = BusOf(letter);
            if (recognised)
            {
                reply["fstype"] = fileSystem;
                reply["label"] = label;
                // The 32-bit serial is what Linux prints for FAT and exFAT (8 digits). For NTFS Linux prints the 64-bit one (16 digits).
                string serial64 = fileSystem == "NTFS" ? NtfsSerialOf(letter) : null;
                if (serial64 != null)
                {
                    reply["serial"] = serial64;
                }
                else
                {
                    reply["serial"] = serial32.ToString("X8");
                    if (fileSystem == "NTFS")
                    {
                        reply["serialBits"] = 32; // the 64-bit serial was not available: the id is the short one
                    }
                }
            }
            return reply;
        }

        /// <summary>The 16 hex digits of the NTFS serial of a letter, asked of its root folder with no access; null when NTFS would not say.</summary>
        private static string NtfsSerialOf(char letter)
        {
            int ignored;
            using (VolumeHandle root = VolumeHandle.OpenRoot(letter, VolumeHandle.QueryAccess, out ignored))
            {
                ulong serial;
                if (root != null && root.NtfsSerial(out serial))
                {
                    return serial.ToString("X16");
                }
                return null;
            }
        }

        /// <summary>
        /// volume.eject { letter }: refuses what the policy says before opening anything; otherwise locks the volume (2 s of retries),
        /// and only if that worked dismounts it, allows removal and ejects the media; then checks that the volume has no media or no
        /// letter. IN_USE when the lock fails; ACCESS_DENIED when Windows would not open the volume for it; FAILED when the call
        /// worked but the media is still there afterwards.
        /// </summary>
        public static Dictionary<string, object> Eject(Request request)
        {
            EnsureQuiet();
            char letter = RequireLetter(request);
            string driveType = DriveTypeOf(letter);
            string refusal = EjectPolicy.Refusal(letter, driveType, SystemLetters(), delegate { return BusOf(letter); });
            if (refusal != null)
            {
                throw new HelperException(ErrorCodes.Refused, refusal);
            }
            int error;
            using (VolumeHandle volume = VolumeHandle.Open(letter, VolumeHandle.EjectAccess, out error))
            {
                if (volume == null)
                {
                    if (!IsNoMedia(error) && !IsGone(error))
                    {
                        // A sharing violation is another program holding the volume: IN_USE, as a lock that does not succeed.
                        string code = error == ErrorAccessDenied ? ErrorCodes.AccessDenied : (error == ErrorSharingViolation ? ErrorCodes.InUse : ErrorCodes.Failed);
                        throw new HelperException(code, "Windows would not open the volume to eject it (" + EjectSequence.Describe(error) + ")");
                    }
                    // Nothing is mounted in the slot (or the letter went between the two questions): nothing is sent anywhere.
                }
                else
                {
                    EjectSequence.Run(volume, Now, Thread.Sleep);
                }
            }
            // The handle is closed here: the lock is released, and the volume is judged as Windows now has it.
            if (!EjectSequence.Verify(delegate { return MediaGone(letter); }, Now, Thread.Sleep))
            {
                throw new HelperException(ErrorCodes.Failed, "The eject was accepted but the volume still has media in it");
            }
            return new Dictionary<string, object>();
        }

        private static long Now()
        {
            return Clock.ElapsedMilliseconds;
        }

        private static bool IsNoMedia(int error)
        {
            return error == ErrorNotReady || error == ErrorNoMediaInDevice;
        }

        private static bool IsGone(int error)
        {
            return error == ErrorFileNotFound || error == ErrorPathNotFound || error == ErrorDeviceNotConnected;
        }

        /// <summary>The letters of the system drive: %SystemDrive% and the drive of the system folder. Neither is ever ejected.</summary>
        private static List<char> SystemLetters()
        {
            List<char> letters = new List<char>();
            AddLetterOf(letters, Environment.GetEnvironmentVariable("SystemDrive"));
            AddLetterOf(letters, Environment.SystemDirectory);
            return letters;
        }

        private static void AddLetterOf(List<char> letters, string path)
        {
            if (path != null && path.Length >= 2 && path[1] == ':')
            {
                char letter = ParseLetter(path.Substring(0, 1));
                if (letter != '\0')
                {
                    letters.Add(letter);
                }
            }
        }

        /// <summary>The kind of drive a letter is, or NOT_FOUND when no drive has the letter.</summary>
        private static string DriveTypeOf(char letter)
        {
            if (((GetLogicalDrives() >> (letter - 'A')) & 1) == 0)
            {
                throw new HelperException(ErrorCodes.NotFound, "no volume has the letter " + letter);
            }
            switch (GetDriveType(letter + ":\\"))
            {
                case 1: throw new HelperException(ErrorCodes.NotFound, "no volume has the letter " + letter);
                case 2: return "removable";
                case 3: return "fixed";
                case 4: return "network";
                case 5: return "cdrom";
                case 6: return "ramdisk";
                default: return "unknown";
            }
        }

        /// <summary>The bus under a letter, asked with a no-access handle; null when it cannot be told.</summary>
        private static string BusOf(char letter)
        {
            int ignored;
            using (VolumeHandle query = VolumeHandle.Open(letter, VolumeHandle.QueryAccess, out ignored))
            {
                return query == null ? null : query.Bus();
            }
        }

        /// <summary>0 with the label, file system and 32-bit serial, or the Win32 error.</summary>
        private static int ReadVolumeInformation(char letter, out string label, out string fileSystem, out uint serial)
        {
            StringBuilder labelBuffer = new StringBuilder(261);
            StringBuilder fileSystemBuffer = new StringBuilder(261);
            uint maxComponentLength;
            uint flags;
            label = null;
            fileSystem = null;
            if (!GetVolumeInformation(letter + ":\\", labelBuffer, (uint)labelBuffer.Capacity, out serial, out maxComponentLength, out flags, fileSystemBuffer, (uint)fileSystemBuffer.Capacity))
            {
                return Marshal.GetLastWin32Error();
            }
            label = labelBuffer.ToString();
            fileSystem = fileSystemBuffer.ToString();
            return 0;
        }

        /// <summary>True when the volume has no media or no letter: the two outcomes that count as ejected.</summary>
        private static bool MediaGone(char letter)
        {
            if (((GetLogicalDrives() >> (letter - 'A')) & 1) == 0)
            {
                return true;
            }
            string label;
            string fileSystem;
            uint serial;
            int error = ReadVolumeInformation(letter, out label, out fileSystem, out serial);
            return IsNoMedia(error) || IsGone(error);
        }

        private static HelperException Failed(string api, int error)
        {
            return new HelperException(ErrorCodes.Failed, api + " failed (" + EjectSequence.Describe(error) + ")");
        }
    }
}
