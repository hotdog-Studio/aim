// The portable-device commands (design 8.3, Task 204): wpd.list, wpd.files, wpd.copy and wpd.cancel, over Windows Portable Devices (WPD).
// C# 5, the compiler that ships with Windows; the COM interfaces are declared by hand, below, and checked against Windows's own type
// library by the helper's self-test (tools/win-helper/selftest/WpdSelfTest.cs).
//
// A CAMERA'S CARD IS READ-ONLY TO AIM. This file is the reader's half and, by construction, cannot change a device:
//   * The device is opened with the client information's desired access set to GENERIC_READ and nothing else. WPD's default, when
//     the property is left out, is read AND write, so it is always set. If a device refuses a read-only open, the answer is BUSY (or
//     the device's own error) and the helper NEVER asks again with write access. (Microsoft's own advice is to open read/write first
//     and fall back to read-only on E_ACCESSDENIED; this helper skips the first step.)
//   * Only the interfaces and methods that read are declared. A method the vtable needs a slot for but that this file must never call
//     is declared as ReservedN (a name that carries no meaning and cannot be called by mistake), and every method after the last one used
//     is not declared at all: so IPortableDeviceContent ends at Transfer (CreateObjectWith..., delete, move and copy come after it),
//     IPortableDeviceProperties at GetValues (its writers come after), IPortableDeviceResources at Cancel (its writers are Reserved).
//     No WPD command is ever sent (no SendCommand, no WPD_COMMAND_ constant): the typed interfaces below are the whole surface.
//   * A file's bytes are read from a resource stream opened with STGM_READ (0), and only Read and Stat are called on it.
//   * Nothing is written to the device, not even a "last connected" property. The only values set are two numbers and a string on
//     the client-information object, which lives in this process's memory.
//   * A source test (apps/worker/src/win-helper-wpd-source.test.ts) asserts that none of Delete, CreateObjectWith, SetValues,
//     WPD_COMMAND_..., SendCommand, IPortableDeviceContent2, QueueSetValues and the other mutating names of the SDK appear in this file.
//
// These are DEVICE commands (ruling R1076): they run in the second, job-less helper, and nothing here touches the job. Every
// failure is a { ok: false, code, message } reply. A COM call that crashes (an access violation in a driver) ends this process; the
// worker restarts it (restart once a minute), and a copy that was running leaves only "<name>.part" files, never a finished-looking one.
//
// THREADING. Every wpd.* command runs on its own thread in the MULTI-THREADED apartment (Dispatcher.cs starts it so), and the
// portable device is created from CLSID_PortableDeviceFTM, the free-threaded-marshaler class (Microsoft documents it for apartment-
// threaded clients; from the MTA it is simply called directly), so a call made from another thread is a direct call, with no message
// pump to wait on.
// IPortableDevice.Cancel, IPortableDeviceResources.Cancel, the object enumerator's Cancel and the data stream's Cancel are the
// calls WPD documents for breaking a read that blocks; when wpd.cancel arrives CancelToken runs them on a short-lived thread of their own
// (never on the thread that reads requests: a wedged driver may not return from them).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using ComStream = System.Runtime.InteropServices.ComTypes.IStream;

namespace AimHelper
{
    /// <summary>PROPERTYKEY: a property's group (fmtid) and number (pid).</summary>
    [StructLayout(LayoutKind.Sequential)]
    internal struct PropertyKey
    {
        public Guid Fmtid;
        public uint Pid;

        public PropertyKey(Guid fmtid, uint pid)
        {
            Fmtid = fmtid;
            Pid = pid;
        }
    }

    /// <summary>PROPVARIANT on 64-bit Windows (24 bytes): the type, then the value at offset 8. Only VT_DATE is read, as a double.</summary>
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    internal struct PropVariant
    {
        [FieldOffset(0)]
        public ushort Vt;
        [FieldOffset(8)]
        public double Date;
    }

    // ---- The COM interfaces. IIDs and vtable order are from the SDK's PortableDeviceApi.idl / portabledevicetypes.idl and are
    // checked against the type library inside PortableDeviceApi.dll by the self-test. A slot count is the number of methods declared. ----

    [ComImport, Guid("a1567595-4c2f-4574-a6fa-ecef917b9a40"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceManager
    {
        [PreserveSig] int GetDevices(IntPtr deviceIds, ref uint count);
        [PreserveSig] int RefreshDeviceList();
        [PreserveSig] int GetDeviceFriendlyName([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IntPtr name, ref uint chars);
        [PreserveSig] int Reserved3();
        [PreserveSig] int GetDeviceManufacturer([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IntPtr name, ref uint chars);
    }

    [ComImport, Guid("625e2df8-6392-4cf0-9ad1-3cfa5f17775c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDevice
    {
        [PreserveSig] int Open([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IPortableDeviceValues clientInfo);
        [PreserveSig] int Reserved1();
        [PreserveSig] int Content(out IPortableDeviceContent content);
        [PreserveSig] int Reserved3();
        [PreserveSig] int Cancel();
        [PreserveSig] int Close();
    }

    [ComImport, Guid("6a96ed84-7c73-4480-9938-bf5af477d426"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceContent
    {
        [PreserveSig] int EnumObjects(uint flags, [MarshalAs(UnmanagedType.LPWStr)] string parentId, IPortableDeviceValues filter, out IEnumPortableDeviceObjectIDs objectIds);
        [PreserveSig] int Properties(out IPortableDeviceProperties properties);
        [PreserveSig] int Transfer(out IPortableDeviceResources resources);
    }

    [ComImport, Guid("10ece955-cf41-4728-bfa0-41eedf1bbf19"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IEnumPortableDeviceObjectIDs
    {
        [PreserveSig] int Next(uint count, IntPtr objectIds, ref uint fetched);
        [PreserveSig] int Reserved1();
        [PreserveSig] int Reserved2();
        [PreserveSig] int Reserved3();
        [PreserveSig] int Cancel();
    }

    [ComImport, Guid("7f6d695c-03df-4439-a809-59266beee3a6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceProperties
    {
        [PreserveSig] int Reserved0();
        [PreserveSig] int Reserved1();
        [PreserveSig] int GetValues([MarshalAs(UnmanagedType.LPWStr)] string objectId, IPortableDeviceKeyCollection keys, out IPortableDeviceValues values);
    }

    [ComImport, Guid("fd8878ac-d841-4d17-891c-e6829cdb6934"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceResources
    {
        [PreserveSig] int Reserved0();
        [PreserveSig] int Reserved1();
        [PreserveSig] int GetStream([MarshalAs(UnmanagedType.LPWStr)] string objectId, ref PropertyKey key, uint mode, ref uint optimalBufferSize, out ComStream stream);
        [PreserveSig] int Reserved3();
        [PreserveSig] int Cancel();
    }

    /// <summary>
    /// The extra interface of a resource stream (IID and order from PortableDeviceApi.idl; it is in no type library that ships with
    /// Windows). Only its Cancel is called; the twelve slots before it are IStream's own thirteen-less-one methods and GetObjectID.
    /// </summary>
    [ComImport, Guid("88e04db3-1012-4d64-9996-f703a950d3f4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceDataStream
    {
        [PreserveSig] int Reserved0();
        [PreserveSig] int Reserved1();
        [PreserveSig] int Reserved2();
        [PreserveSig] int Reserved3();
        [PreserveSig] int Reserved4();
        [PreserveSig] int Reserved5();
        [PreserveSig] int Reserved6();
        [PreserveSig] int Reserved7();
        [PreserveSig] int Reserved8();
        [PreserveSig] int Reserved9();
        [PreserveSig] int Reserved10();
        [PreserveSig] int Reserved11();
        [PreserveSig] int Cancel();
    }

    [ComImport, Guid("6848f6f2-3155-4f86-b6f5-263eeeab3143"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceValues
    {
        [PreserveSig] int Reserved0();
        [PreserveSig] int Reserved1();
        [PreserveSig] int Reserved2();
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [PreserveSig] int SetStringValue(ref PropertyKey key, [MarshalAs(UnmanagedType.LPWStr)] string value);
        [PreserveSig] int GetStringValue(ref PropertyKey key, [MarshalAs(UnmanagedType.LPWStr)] out string value);
        [PreserveSig] int SetUnsignedIntegerValue(ref PropertyKey key, uint value);
        [PreserveSig] int GetUnsignedIntegerValue(ref PropertyKey key, out uint value);
        [PreserveSig] int Reserved8();
        [PreserveSig] int Reserved9();
        [PreserveSig] int Reserved10();
        [PreserveSig] int GetUnsignedLargeIntegerValue(ref PropertyKey key, out ulong value);
        [PreserveSig] int Reserved12();
        [PreserveSig] int Reserved13();
        [PreserveSig] int Reserved14();
        [PreserveSig] int Reserved15();
        [PreserveSig] int Reserved16();
        [PreserveSig] int Reserved17();
        [PreserveSig] int Reserved18();
        [PreserveSig] int Reserved19();
        [PreserveSig] int Reserved20();
        [PreserveSig] int Reserved21();
        [PreserveSig] int Reserved22();
        [PreserveSig] int Reserved23();
        [PreserveSig] int Reserved24();
        [PreserveSig] int GetGuidValue(ref PropertyKey key, out Guid value);
    }

    [ComImport, Guid("dada2357-e0ad-492e-98db-dd61c53ba353"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IPortableDeviceKeyCollection
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int Add(ref PropertyKey key);
    }

    /// <summary>What a camera is, as WPD names it: a protocol that starts MTP or PTP. Everything below needs no device but the one named.</summary>
    internal static class Wpd
    {
        private const uint GenericRead = 0x80000000;
        private const uint StgmRead = 0;
        private const uint SecurityImpersonation = 2;
        private const string DeviceObject = "DEVICE";
        private const int MaxDepth = 64;
        private const int MaxObjects = 1000000;
        private const uint SizeSentinel = 0xFFFFFFFF;

        // HRESULTs
        private const int EAccessDenied = unchecked((int)0x80070005);
        private const int ErrorBusy = unchecked((int)0x800700AA);
        private const int ErrorSharing = unchecked((int)0x80070020);
        private const int ErrorLock = unchecked((int)0x80070021);
        private const int ErrorNotReady = unchecked((int)0x80070015);
        private const int ErrorDeviceInUse = unchecked((int)0x80070964);
        private const int ErrorNotConnected = unchecked((int)0x8007048F);
        private const int ErrorInvalidDevice = unchecked((int)0x800701B1);
        private const int ErrorNotFound = unchecked((int)0x80070490);

        /// <summary>The interfaces this file declares, for the self-test to compare with Windows's type library.</summary>
        public static readonly Type[] DeclaredInterfaces = new Type[]
        {
            typeof(IPortableDeviceManager),
            typeof(IPortableDevice),
            typeof(IPortableDeviceContent),
            typeof(IEnumPortableDeviceObjectIDs),
            typeof(IPortableDeviceProperties),
            typeof(IPortableDeviceResources),
            typeof(IPortableDeviceDataStream),
            typeof(IPortableDeviceValues),
            typeof(IPortableDeviceKeyCollection),
        };

        /// <summary>The property keys and content-type GUIDs this file uses (PortableDevice.h).</summary>
        public static class Keys
        {
            private static readonly Guid Object = new Guid("ef6b490d-5cd8-437a-affc-da8b60ee4a3c");
            private static readonly Guid Category = new Guid("8f052d93-abca-4fc5-a5ac-b01df4dbe598");
            private static readonly Guid DeviceProps = new Guid("26d4979a-e643-4626-9e2b-736dc0c92fdc");
            private static readonly Guid Client = new Guid("204d9f0c-2292-4080-9f42-40664e70f859");
            private static readonly Guid Resource = new Guid("e81e79be-34f0-41bf-b53f-f1a06ae87842");

            public static readonly PropertyKey ParentId = new PropertyKey(Object, 3);
            public static readonly PropertyKey ObjectName = new PropertyKey(Object, 4);
            public static readonly PropertyKey ContentType = new PropertyKey(Object, 7);
            public static readonly PropertyKey ObjectSize = new PropertyKey(Object, 11);
            public static readonly PropertyKey OriginalFileName = new PropertyKey(Object, 12);
            public static readonly PropertyKey DateCreated = new PropertyKey(Object, 18);
            public static readonly PropertyKey DateModified = new PropertyKey(Object, 19);
            public static readonly PropertyKey FunctionalCategory = new PropertyKey(Category, 2);
            public static readonly PropertyKey DeviceProtocol = new PropertyKey(DeviceProps, 6);
            public static readonly PropertyKey DeviceManufacturer = new PropertyKey(DeviceProps, 7);
            public static readonly PropertyKey DeviceModel = new PropertyKey(DeviceProps, 8);
            public static readonly PropertyKey DeviceSerial = new PropertyKey(DeviceProps, 9);
            public static readonly PropertyKey DeviceFriendlyName = new PropertyKey(DeviceProps, 12);
            public static readonly PropertyKey ClientName = new PropertyKey(Client, 2);
            public static readonly PropertyKey ClientMajorVersion = new PropertyKey(Client, 3);
            public static readonly PropertyKey ClientMinorVersion = new PropertyKey(Client, 4);
            public static readonly PropertyKey ClientRevision = new PropertyKey(Client, 5);
            public static readonly PropertyKey ClientSecurityQuality = new PropertyKey(Client, 8);
            public static readonly PropertyKey ClientDesiredAccess = new PropertyKey(Client, 9);
            public static readonly PropertyKey ResourceDefault = new PropertyKey(Resource, 0);

            public static readonly Guid FolderContent = new Guid("27e2e392-a111-48e0-ab0c-e17705a05f85");
            public static readonly Guid FunctionalContent = new Guid("99ed0160-17ff-4c44-9d98-1d7a6f941921");
            public static readonly Guid StorageCategory = new Guid("23f05bbc-15de-4c2a-a55b-a9af5ce412ef");
            public static readonly Guid ImageAlbumContent = new Guid("75793148-15f5-4a30-a813-54ed8a37e226");
            public static readonly Guid VideoAlbumContent = new Guid("012b0db7-d4c1-45d6-b081-94b87779614f");
        }

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PropVariant value);

        public static void Register(Dispatcher dispatcher)
        {
            dispatcher.Register("wpd.list", List, true);
            dispatcher.Register("wpd.files", Files, true);
            dispatcher.Register("wpd.copy", RunCopy, true);
            dispatcher.Register("wpd.cancel", dispatcher.CancelCommand, false);
        }

        // ---- objects made from the classes WPD registers ----

        private static object New(string clsid)
        {
            if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA)
            {
                throw new InvalidOperationException("the portable-device calls run in the multi-threaded apartment");
            }
            return Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid(clsid), true));
        }

        public static IPortableDeviceValues NewValues()
        {
            return (IPortableDeviceValues)New("0c15d503-d017-47ce-9016-7b3f978721cc");
        }

        public static IPortableDeviceKeyCollection NewKeys()
        {
            return (IPortableDeviceKeyCollection)New("de2d022d-2480-43be-97f0-d1fa2cf98f4f");
        }

        public static IPortableDeviceManager NewManager()
        {
            return (IPortableDeviceManager)New("0af10cec-2ecd-4b92-9581-34f6ae0637f3");
        }

        public static IPortableDevice NewDevice()
        {
            return (IPortableDevice)New("f7c0039a-4762-488a-b4b3-760ef9a1ba9b"); // CLSID_PortableDeviceFTM
        }

        private static IPortableDeviceKeyCollection KeysOf(params PropertyKey[] keys)
        {
            IPortableDeviceKeyCollection collection = NewKeys();
            for (int i = 0; i < keys.Length; i++)
            {
                PropertyKey key = keys[i];
                collection.Add(ref key);
            }
            return collection;
        }

        /// <summary>
        /// What AIM tells Windows about itself when it opens a device: a name, a version, and the access it wants: GENERIC_READ and
        /// nothing else. The helper never asks for write access, not even as a second try.
        /// </summary>
        public static IPortableDeviceValues ClientInfo()
        {
            IPortableDeviceValues info = NewValues();
            PropertyKey key = Keys.ClientName;
            info.SetStringValue(ref key, "AIM");
            key = Keys.ClientMajorVersion;
            info.SetUnsignedIntegerValue(ref key, 1);
            key = Keys.ClientMinorVersion;
            info.SetUnsignedIntegerValue(ref key, 0);
            key = Keys.ClientRevision;
            info.SetUnsignedIntegerValue(ref key, 0);
            key = Keys.ClientSecurityQuality;
            info.SetUnsignedIntegerValue(ref key, SecurityImpersonation);
            key = Keys.ClientDesiredAccess;
            info.SetUnsignedIntegerValue(ref key, GenericRead);
            return info;
        }

        // ---- facts about what a device says ----

        /// <summary>A device is a camera for AIM when its protocol starts MTP or PTP. Mass storage (MSC) is the card-reader source's.</summary>
        public static bool IsCameraProtocol(string protocol)
        {
            return protocol != null && (protocol.StartsWith("MTP", StringComparison.OrdinalIgnoreCase) || protocol.StartsWith("PTP", StringComparison.OrdinalIgnoreCase));
        }

        /// <summary>
        /// The device's own clock as text, "2024-03-15T14:30:12" (tenths and milliseconds only when the device gave them), with no zone and
        /// no conversion: it is built from the parts of the date WPD hands over, never from the PC's zone or clock. null when there is
        /// no usable date. (Whether WPD's driver adds a zone before the date reaches us is the owner's hardware check.)
        /// </summary>
        public static string ClockText(double oleDate)
        {
            if (double.IsNaN(oleDate) || double.IsInfinity(oleDate) || oleDate <= 0 || oleDate >= 2958466)
            {
                return null;
            }
            DateTime date;
            try
            {
                date = DateTime.FromOADate(oleDate);
            }
            catch (ArgumentException)
            {
                return null;
            }
            string text = date.ToString("yyyy-MM-dd'T'HH:mm:ss", CultureInfo.InvariantCulture);
            if (date.Millisecond != 0)
            {
                text += "." + date.Millisecond.ToString("D3", CultureInfo.InvariantCulture).TrimEnd('0');
            }
            return text;
        }

        private static string StringOf(IPortableDeviceValues values, PropertyKey key)
        {
            string text;
            return values.GetStringValue(ref key, out text) == 0 ? text : null;
        }

        private static Guid? GuidOf(IPortableDeviceValues values, PropertyKey key)
        {
            Guid value;
            return values.GetGuidValue(ref key, out value) == 0 ? (Guid?)value : null;
        }

        private static ulong? SizeOf(IPortableDeviceValues values)
        {
            PropertyKey key = Keys.ObjectSize;
            ulong big;
            if (values.GetUnsignedLargeIntegerValue(ref key, out big) == 0)
            {
                return big;
            }
            uint small;
            return values.GetUnsignedIntegerValue(ref key, out small) == 0 ? (ulong?)small : null;
        }

        private static string DateOf(IPortableDeviceValues values, PropertyKey key)
        {
            PropVariant value;
            if (values.GetValue(ref key, out value) != 0)
            {
                return null;
            }
            try
            {
                return value.Vt == 7 ? ClockText(value.Date) : null; // VT_DATE
            }
            finally
            {
                PropVariantClear(ref value);
            }
        }

        // ---- errors ----

        private static string HResultText(int hr)
        {
            return "0x" + hr.ToString("X8", CultureInfo.InvariantCulture);
        }

        private static bool IsBusy(int hr)
        {
            return hr == EAccessDenied || hr == ErrorBusy || hr == ErrorSharing || hr == ErrorLock || hr == ErrorNotReady || hr == ErrorDeviceInUse;
        }

        private static bool IsGone(int hr)
        {
            return hr == ErrorNotConnected || hr == ErrorInvalidDevice || hr == ErrorNotFound;
        }

        /// <summary>BUSY (locked, or in use by another program), DEVICE_GONE (not connected) or FAILED, with the HRESULT in the words.</summary>
        private static HelperException Failure(int hr, string what)
        {
            if (IsBusy(hr))
            {
                return new HelperException(ErrorCodes.Busy, "The device is locked or in use by another program, so Windows would not let AIM read it (" + what + ", " + HResultText(hr) + ")");
            }
            if (IsGone(hr))
            {
                return new HelperException(ErrorCodes.DeviceGone, "The device is no longer connected (" + what + ", " + HResultText(hr) + ")");
            }
            return new HelperException(ErrorCodes.Failed, "Windows could not read the device (" + what + ", " + HResultText(hr) + ")");
        }

        // ---- the list of devices ----

        private static List<string> DeviceIds(IPortableDeviceManager manager)
        {
            manager.RefreshDeviceList();
            uint count = 0;
            int hr = manager.GetDevices(IntPtr.Zero, ref count);
            if (hr < 0)
            {
                throw Failure(hr, "listing devices");
            }
            List<string> ids = new List<string>();
            if (count == 0)
            {
                return ids;
            }
            uint capacity = count + 4;
            IntPtr buffer = AllocPointers(capacity);
            try
            {
                uint filled = capacity;
                hr = manager.GetDevices(buffer, ref filled);
                if (hr < 0)
                {
                    throw Failure(hr, "listing devices");
                }
                ids.AddRange(TakeStrings(buffer, UsableCount(filled, capacity)));
            }
            finally
            {
                Marshal.FreeCoTaskMem(buffer);
            }
            return ids;
        }

        /// <summary>How many strings of a buffer of the given capacity WPD filled: S_FALSE (buffer too small) still fills what fits, so the count is never trusted past the capacity.</summary>
        public static uint UsableCount(uint filled, uint capacity)
        {
            return filled < capacity ? filled : capacity;
        }

        /// <summary>A zeroed array of pointers for WPD to fill with strings it allocates.</summary>
        private static IntPtr AllocPointers(uint count)
        {
            IntPtr buffer = Marshal.AllocCoTaskMem((int)count * IntPtr.Size);
            for (int i = 0; i < count; i++)
            {
                Marshal.WriteIntPtr(buffer, i * IntPtr.Size, IntPtr.Zero);
            }
            return buffer;
        }

        /// <summary>The strings WPD put in the array (each freed with CoTaskMemFree, as WPD's documentation says the caller must).</summary>
        private static List<string> TakeStrings(IntPtr buffer, uint count)
        {
            List<string> strings = new List<string>();
            for (int i = 0; i < count; i++)
            {
                IntPtr pointer = Marshal.ReadIntPtr(buffer, i * IntPtr.Size);
                if (pointer != IntPtr.Zero)
                {
                    strings.Add(Marshal.PtrToStringUni(pointer));
                    Marshal.FreeCoTaskMem(pointer);
                }
            }
            return strings;
        }

        private delegate int NameCall(string deviceId, IntPtr buffer, ref uint chars);

        private static string NameFromManager(NameCall call, string id)
        {
            uint chars = 0;
            if (call(id, IntPtr.Zero, ref chars) != 0 || chars == 0)
            {
                return null;
            }
            IntPtr buffer = Marshal.AllocHGlobal((int)(chars + 1) * 2);
            try
            {
                Marshal.WriteInt16(buffer, 0, 0);
                uint capacity = chars;
                return call(id, buffer, ref capacity) == 0 ? Marshal.PtrToStringUni(buffer) : null;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        private static string FriendlyNameOf(IPortableDeviceManager manager, string id)
        {
            return NameFromManager(manager.GetDeviceFriendlyName, id);
        }

        private static string ManufacturerOf(IPortableDeviceManager manager, string id)
        {
            return NameFromManager(manager.GetDeviceManufacturer, id);
        }

        /// <summary>
        /// An identity is remembered only when the device told its protocol. A device that opened but gave none (not ready yet, locked) is
        /// asked again at the next list instead of being taken for a non-camera for the rest of the helper's life.
        /// </summary>
        public static bool RemembersIdentity(string protocol)
        {
            return protocol != null;
        }

        private sealed class Identity
        {
            public bool IsCamera;
            public string Protocol;
            public string Vendor;
            public string Model;
            public string Serial;
            public string Name;
        }

        /// <summary>
        /// Every device already identified since it was plugged in: an identity does not change while the device stays plugged in, and opening a
        /// device is not free. A device that is no longer in Windows's list is forgotten (ForgetUnplugged), so a different body that gets the same
        /// device id on the same port is asked who it is, not listed under the first body's serial.
        /// </summary>
        private static readonly Dictionary<string, Identity> Identities = new Dictionary<string, Identity>(StringComparer.OrdinalIgnoreCase);

        /// <summary>
        /// Devices whose Open is running on some thread now. An Open that never returns (a driver that hangs) pins its thread; a later list does
        /// not open that device again but answers BUSY for it, so one hung device costs one thread for as long as the call lasts, not one per list.
        /// </summary>
        private static readonly HashSet<string> Opening = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        /// <summary>A device Windows listed but would not let AIM identify, with the code and when (Environment.TickCount): asked again after RetryAfterMs.</summary>
        private sealed class Refusal
        {
            public string Code;
            public string Message;
            public int At;
        }

        private static readonly Dictionary<string, Refusal> Refusals = new Dictionary<string, Refusal>(StringComparer.OrdinalIgnoreCase);

        /// <summary>
        /// How long a device that refused to open (locked, in use) is left alone before it is opened again: the list is asked every few seconds,
        /// and a locked phone should not be opened at every one of them. A phone that is unlocked is noticed within this time and a poll.
        /// </summary>
        public const int RetryAfterMs = 10000;

        /// <summary>Whether a refusal made at `failedAt` may be tried again at `now` (both Environment.TickCount; the difference survives the counter's wrap).</summary>
        public static bool RetryDue(int failedAt, int now)
        {
            return unchecked(now - failedAt) >= RetryAfterMs || unchecked(now - failedAt) < 0;
        }

        /// <summary>The ids that are not in `present` are dropped from what is remembered about devices (identities and refusals).</summary>
        public static void ForgetUnplugged(IEnumerable<string> present)
        {
            lock (Identities)
            {
                Prune(Identities, present);
                Prune(Refusals, present);
            }
        }

        /// <summary>Removes from `remembered` every id that is not in `present` (compared without regard to case).</summary>
        public static void Prune<T>(Dictionary<string, T> remembered, IEnumerable<string> present)
        {
            HashSet<string> here = new HashSet<string>(present, StringComparer.OrdinalIgnoreCase);
            foreach (string id in new List<string>(remembered.Keys))
            {
                if (!here.Contains(id))
                {
                    remembered.Remove(id);
                }
            }
        }

        /// <summary>
        /// The identity of a device for wpd.list, the idle poll: a device that refused to open a moment ago is not opened again before RetryAfterMs.
        /// A user-started wpd.files or wpd.copy does not go through here (CameraId asks IdentityNow), so it is never held back by that wait.
        /// </summary>
        private static Identity IdentityOf(IPortableDeviceManager manager, string id)
        {
            lock (Identities)
            {
                Refusal refused;
                if (!Identities.ContainsKey(id) && Refusals.TryGetValue(id, out refused) && !RetryDue(refused.At, Environment.TickCount))
                {
                    throw new HelperException(refused.Code, refused.Message);
                }
            }
            return IdentityNow(manager, id);
        }

        /// <summary>The identity of a device: the remembered one, else opened now (once at a time per device; a refusal is remembered for the list's sake).</summary>
        private static Identity IdentityNow(IPortableDeviceManager manager, string id)
        {
            lock (Identities)
            {
                Identity known;
                if (Identities.TryGetValue(id, out known))
                {
                    return known;
                }
                if (!Opening.Add(id))
                {
                    throw new HelperException(ErrorCodes.Busy, "an earlier open of this device has not returned yet");
                }
            }
            try
            {
                return OpenForIdentity(manager, id);
            }
            catch (HelperException e)
            {
                lock (Identities)
                {
                    Refusal refused = new Refusal();
                    refused.Code = e.Code;
                    refused.Message = e.Message;
                    refused.At = Environment.TickCount;
                    Refusals[id] = refused;
                }
                throw;
            }
            finally
            {
                lock (Identities)
                {
                    Opening.Remove(id);
                }
            }
        }

        private static Identity OpenForIdentity(IPortableDeviceManager manager, string id)
        {
            Identity identity = new Identity();
            using (DeviceSession session = DeviceSession.Open(id))
            {
                IPortableDeviceKeyCollection keys = KeysOf(Keys.DeviceProtocol, Keys.DeviceManufacturer, Keys.DeviceModel, Keys.DeviceSerial, Keys.DeviceFriendlyName);
                IPortableDeviceValues values = session.Values(DeviceObject, keys);
                Marshal.ReleaseComObject(keys);
                identity.Protocol = StringOf(values, Keys.DeviceProtocol);
                identity.Vendor = StringOf(values, Keys.DeviceManufacturer) ?? ManufacturerOf(manager, id);
                identity.Model = StringOf(values, Keys.DeviceModel);
                identity.Serial = StringOf(values, Keys.DeviceSerial);
                identity.Name = StringOf(values, Keys.DeviceFriendlyName) ?? FriendlyNameOf(manager, id);
                Marshal.ReleaseComObject(values);
            }
            identity.IsCamera = IsCameraProtocol(identity.Protocol);
            if (RemembersIdentity(identity.Protocol))
            {
                lock (Identities)
                {
                    Identities[id] = identity;
                    Refusals.Remove(id);
                }
            }
            return identity;
        }

        /// <summary>
        /// wpd.list: the portable devices that speak MTP or PTP (never MSC), { id, vendor, model, serial, name, protocol }; and, apart,
        /// the devices Windows lists but would not let AIM identify (locked, or in use by another program) as { id, name, code }.
        /// Each device is opened once, read-only, to read its protocol; later lists answer from what was read.
        /// </summary>
        public static Dictionary<string, object> List(Request request)
        {
            List<object> devices = new List<object>();
            List<object> unreadable = new List<object>();
            IPortableDeviceManager manager = NewManager();
            try
            {
                List<string> present = DeviceIds(manager);
                ForgetUnplugged(present);
                foreach (string id in present)
                {
                    if (request.Cancel != null && request.Cancel.IsCancelled)
                    {
                        throw new HelperException(ErrorCodes.Cancelled, "cancelled");
                    }
                    Identity identity;
                    try
                    {
                        identity = IdentityOf(manager, id);
                    }
                    catch (HelperException e)
                    {
                        Dictionary<string, object> entry = new Dictionary<string, object>();
                        entry["id"] = id;
                        entry["name"] = FriendlyNameOf(manager, id);
                        entry["code"] = e.Code;
                        unreadable.Add(entry);
                        continue;
                    }
                    if (identity.IsCamera)
                    {
                        Dictionary<string, object> device = new Dictionary<string, object>();
                        device["id"] = id;
                        device["vendor"] = identity.Vendor;
                        device["model"] = identity.Model;
                        device["serial"] = identity.Serial;
                        device["name"] = identity.Name;
                        device["protocol"] = identity.Protocol;
                        devices.Add(device);
                    }
                }
            }
            finally
            {
                Marshal.ReleaseComObject(manager);
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["devices"] = devices;
            result["unreadable"] = unreadable;
            return result;
        }

        private static string RequireId(Request request)
        {
            object value;
            string id = request.Args.TryGetValue("device", out value) ? value as string : null;
            if (string.IsNullOrEmpty(id))
            {
                throw new HelperException(ErrorCodes.BadRequest, "device must be the id of a device from wpd.list");
            }
            return id;
        }

        /// <summary>The spelling Windows uses for a device id that is plugged in and is a camera; NOT_FOUND otherwise.</summary>
        private static string CameraId(string wanted)
        {
            IPortableDeviceManager manager = NewManager();
            try
            {
                foreach (string id in DeviceIds(manager))
                {
                    if (string.Equals(id, wanted, StringComparison.OrdinalIgnoreCase))
                    {
                        if (!IdentityNow(manager, id).IsCamera)
                        {
                            throw new HelperException(ErrorCodes.NotFound, "that device does not speak MTP or PTP; card readers and USB sticks are the card reader source's");
                        }
                        return id;
                    }
                }
            }
            finally
            {
                Marshal.ReleaseComObject(manager);
            }
            throw new HelperException(ErrorCodes.NotFound, "no portable device has that id");
        }

        private static bool IsPlugged(string id)
        {
            IPortableDeviceManager manager = NewManager();
            try
            {
                foreach (string candidate in DeviceIds(manager))
                {
                    if (string.Equals(candidate, id, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
                return false;
            }
            finally
            {
                Marshal.ReleaseComObject(manager);
            }
        }

        // ---- one open device ----

        /// <summary>A device opened read-only, with its content, property and resource interfaces; everything is released on Dispose.</summary>
        internal sealed class DeviceSession : IDisposable
        {
            public readonly string Id;
            private IPortableDevice device;
            private IPortableDeviceContent content;
            private IPortableDeviceProperties properties;
            private IPortableDeviceResources resources;
            private IPortableDeviceKeyCollection objectKeys;
            private volatile IEnumPortableDeviceObjectIDs currentEnum;
            private volatile IPortableDeviceDataStream currentStream;

            private DeviceSession(string id)
            {
                Id = id;
            }

            public static DeviceSession Open(string id)
            {
                DeviceSession session = new DeviceSession(id);
                IPortableDeviceValues info = ClientInfo();
                try
                {
                    session.device = NewDevice();
                    VolumeTrace.Line("wpd open " + id + " access=0x" + GenericRead.ToString("X", CultureInfo.InvariantCulture));
                    int hr = session.device.Open(id, info);
                    if (hr != 0)
                    {
                        Marshal.ReleaseComObject(session.device);
                        session.device = null;
                        throw Failure(hr, "opening the device");
                    }
                    hr = session.device.Content(out session.content);
                    if (hr == 0)
                    {
                        hr = session.content.Properties(out session.properties);
                    }
                    if (hr == 0)
                    {
                        hr = session.content.Transfer(out session.resources);
                    }
                    if (hr != 0)
                    {
                        session.Dispose();
                        throw Failure(hr, "reading the device's content");
                    }
                    return session;
                }
                finally
                {
                    Marshal.ReleaseComObject(info);
                }
            }

            /// <summary>The calls WPD documents for breaking a read that blocks. Called from the reader thread when wpd.cancel arrives.</summary>
            public void Abort()
            {
                IPortableDeviceDataStream stream = currentStream;
                IEnumPortableDeviceObjectIDs listing = currentEnum;
                IPortableDeviceResources transfer = resources;
                IPortableDevice open = device;
                if (stream != null)
                {
                    stream.Cancel();
                }
                if (listing != null)
                {
                    listing.Cancel();
                }
                if (transfer != null)
                {
                    transfer.Cancel();
                }
                if (open != null)
                {
                    open.Cancel();
                }
            }

            /// <summary>The values of the keys for one object (a read). Failures are BUSY, DEVICE_GONE or FAILED.</summary>
            public IPortableDeviceValues Values(string objectId, IPortableDeviceKeyCollection keys)
            {
                VolumeTrace.Line("wpd values " + objectId);
                IPortableDeviceValues values;
                int hr = properties.GetValues(objectId, keys, out values);
                if (hr < 0)
                {
                    throw Failure(hr, "reading an object's properties");
                }
                return values;
            }

            /// <summary>The keys every object read asks for, built once per open device (GetValues only reads it) and released with the session.</summary>
            public IPortableDeviceKeyCollection ObjectKeys()
            {
                if (objectKeys == null)
                {
                    objectKeys = KeysOf(Keys.ParentId, Keys.ObjectName, Keys.OriginalFileName, Keys.ContentType, Keys.FunctionalCategory, Keys.ObjectSize, Keys.DateModified, Keys.DateCreated);
                }
                return objectKeys;
            }

            /// <summary>The ids of an object's children, in the order the device gives them (a read, 32 at a time).</summary>
            public List<string> Children(string parentId)
            {
                VolumeTrace.Line("wpd enum " + parentId);
                IEnumPortableDeviceObjectIDs listing;
                int hr = content.EnumObjects(0, parentId, null, out listing);
                if (hr != 0)
                {
                    throw Failure(hr, "listing a folder");
                }
                currentEnum = listing;
                List<string> ids = new List<string>();
                try
                {
                    while (true)
                    {
                        IntPtr buffer = AllocPointers(32);
                        uint fetched = 0;
                        try
                        {
                            hr = listing.Next(32, buffer, ref fetched);
                            ids.AddRange(TakeStrings(buffer, fetched));
                        }
                        finally
                        {
                            Marshal.FreeCoTaskMem(buffer);
                        }
                        if (hr < 0)
                        {
                            throw Failure(hr, "listing a folder");
                        }
                        if (fetched == 0)
                        {
                            return ids;
                        }
                        if (ids.Count > MaxObjects)
                        {
                            throw new HelperException(ErrorCodes.Failed, "a folder holds more than " + MaxObjects + " objects");
                        }
                    }
                }
                finally
                {
                    currentEnum = null;
                    Marshal.ReleaseComObject(listing);
                }
            }

            /// <summary>Opens an object's bytes with STGM_READ; the stream is released by the returned source.</summary>
            public IByteSource OpenBytes(string objectId)
            {
                VolumeTrace.Line("wpd stream " + objectId + " STGM_READ");
                PropertyKey key = Keys.ResourceDefault;
                uint optimal = 0;
                ComStream stream;
                int hr = resources.GetStream(objectId, ref key, StgmRead, ref optimal, out stream);
                if (hr != 0)
                {
                    throw Failure(hr, "opening the file");
                }
                currentStream = stream as IPortableDeviceDataStream;
                return new DeviceBytes(this, stream);
            }

            internal void StreamClosed()
            {
                currentStream = null;
            }

            public void Dispose()
            {
                VolumeTrace.Line("wpd close " + Id);
                currentEnum = null;
                currentStream = null;
                if (device != null)
                {
                    device.Close();
                }
                ReleaseAll(objectKeys, resources, properties, content, device);
                objectKeys = null;
                resources = null;
                properties = null;
                content = null;
                device = null;
            }

            private static void ReleaseAll(params object[] objects)
            {
                foreach (object item in objects)
                {
                    if (item != null)
                    {
                        Marshal.ReleaseComObject(item);
                    }
                }
            }
        }

        /// <summary>One resource stream as IByteSource: Read and Stat are the only calls it ever makes on the device's stream.</summary>
        private sealed class DeviceBytes : IByteSource
        {
            private readonly DeviceSession owner;
            private ComStream stream;
            private IntPtr countBuffer = Marshal.AllocHGlobal(4);

            public DeviceBytes(DeviceSession owner, ComStream stream)
            {
                this.owner = owner;
                this.stream = stream;
            }

            public int Read(byte[] buffer, int count)
            {
                Marshal.WriteInt32(countBuffer, 0);
                try
                {
                    stream.Read(buffer, count, countBuffer);
                }
                catch (COMException e)
                {
                    throw new DeviceReadException(e.ErrorCode, e.Message);
                }
                return Marshal.ReadInt32(countBuffer);
            }

            public long Length
            {
                get
                {
                    try
                    {
                        System.Runtime.InteropServices.ComTypes.STATSTG stat;
                        stream.Stat(out stat, 1); // STATFLAG_NONAME
                        return stat.cbSize;
                    }
                    catch (COMException)
                    {
                        return -1;
                    }
                }
            }

            public void Dispose()
            {
                owner.StreamClosed();
                if (stream != null)
                {
                    Marshal.ReleaseComObject(stream);
                    stream = null;
                }
                if (countBuffer != IntPtr.Zero)
                {
                    Marshal.FreeHGlobal(countBuffer);
                    countBuffer = IntPtr.Zero;
                }
            }
        }

        // ---- one object ----

        private sealed class ObjectInfo
        {
            public string Id;
            public string ParentId;
            public string Name;
            public Guid? ContentType;
            public Guid? Category;
            public ulong? Size;
            public string Modified;

            public bool IsFolder
            {
                get { return ContentType.HasValue && ContentType.Value == Keys.FolderContent; }
            }

            public bool IsStorage
            {
                get { return ContentType.HasValue && ContentType.Value == Keys.FunctionalContent && Category.HasValue && Category.Value == Keys.StorageCategory; }
            }

            /// <summary>Anything that is not a folder, a functional object (a storage) or an album: the things with bytes.</summary>
            public bool IsFile
            {
                get
                {
                    if (!ContentType.HasValue)
                    {
                        return true;
                    }
                    Guid type = ContentType.Value;
                    return type != Keys.FolderContent && type != Keys.FunctionalContent && type != Keys.ImageAlbumContent && type != Keys.VideoAlbumContent;
                }
            }
        }

        private static ObjectInfo ReadObject(DeviceSession session, string id)
        {
            IPortableDeviceValues values = session.Values(id, session.ObjectKeys());
            try
            {
                ObjectInfo info = new ObjectInfo();
                info.Id = id;
                info.ParentId = StringOf(values, Keys.ParentId);
                info.Name = StringOf(values, Keys.OriginalFileName) ?? StringOf(values, Keys.ObjectName);
                info.ContentType = GuidOf(values, Keys.ContentType);
                info.Category = GuidOf(values, Keys.FunctionalCategory);
                info.Size = SizeOf(values);
                info.Modified = DateOf(values, Keys.DateModified) ?? DateOf(values, Keys.DateCreated);
                return info;
            }
            finally
            {
                Marshal.ReleaseComObject(values);
            }
        }

        // ---- wpd.files ----

        private sealed class Listing
        {
            public readonly List<object> Files = new List<object>();
            public readonly HashSet<string> Seen = new HashSet<string>();
            public int Objects;
        }

        /// <summary>
        /// wpd.files { device }: every file under each storage that has a top-level DCIM folder (any case) or, when NO storage of the device has
        /// one (a Sony in MTP mode lists date folders; a phone's card may have none), under every storage, as on Linux: the importer's camera-folder
        /// rule decides what is a camera's (D92). As { handle, relpath, store, size, modified }: relpath is the object names from the storage down joined by "/" (the storage's own name is dropped, as the
        /// worker drops gphoto2's store_ prefix); store is the token of the storage the file is on (StoreTokens: the same for every file of
        /// a storage, different for two storages of one listing, also for a device with one storage), the place wpd.copy puts it under the
        /// target folder: two card slots that hold the same relpath no longer collide; size is 64 bits (null when the device did not say); modified is the device's own
        /// clock as text (null when it gave none). Hidden and system folders are NOT filtered here. COST: one property read per
        /// object and one listing call per 32 objects of a folder, each a round trip to the device, so about ten thousand reads and
        /// five hundred listings for ten thousand objects, a few seconds to a few minutes with the device's speed: the bulk
        /// property interface would be faster but needs a COM callback that cannot be tried without a device, so it is not used.
        /// BUSY when the device shows no storage at all (a locked phone shows none, and so does a camera with no card: the helper cannot tell them
        /// apart, and BUSY walks the worker's back-off, so a phone that is unlocked is found again; the worker says which in its log). The reply
        /// also says how many storages the device showed (storageCount) and whether it was read whole (whole), so a device with storages and
        /// nothing in them is not mistaken for one with no storage.
        /// </summary>
        public static Dictionary<string, object> Files(Request request)
        {
            string id = CameraId(RequireId(request));
            CancelToken cancel = request.Cancel ?? new CancelToken();
            Listing listing = new Listing();
            int storages = 0;
            int withDcim = 0;
            bool whole = false;
            using (DeviceSession session = DeviceSession.Open(id))
            {
                cancel.OnCancel(session.Abort);
                try
                {
                    List<StoreInfo> stores = StoresOf(session);
                    storages = stores.Count;
                    if (storages == 0)
                    {
                        throw new HelperException(ErrorCodes.Busy, "The device shows no storage: it is locked, has no card, or is in use by another program");
                    }
                    bool[] hasDcim = new bool[stores.Count];
                    for (int i = 0; i < stores.Count; i++)
                    {
                        hasDcim[i] = HasDcim(session, stores[i].Id);
                        if (hasDcim[i])
                        {
                            withDcim++;
                        }
                    }
                    bool[] read = StoresToRead(hasDcim);
                    whole = withDcim == 0;
                    for (int i = 0; i < stores.Count; i++)
                    {
                        if (read[i])
                        {
                            Collect(session, cancel, stores[i].Id, stores[i].Token, new List<string>(), 0, listing);
                        }
                    }
                    ResolveLargeSizes(session, cancel, listing);
                }
                catch (HelperException)
                {
                    if (cancel.IsCancelled)
                    {
                        throw new HelperException(ErrorCodes.Cancelled, "cancelled");
                    }
                    throw;
                }
                finally
                {
                    cancel.OnCancel(null);
                }
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["files"] = listing.Files;
            result["storages"] = withDcim;
            result["storageCount"] = storages;
            result["whole"] = whole;
            return result;
        }

        /// <summary>
        /// Which storages wpd.files reads, given which have a top-level DCIM: those that do; and when none does, every one (D92), so a device
        /// whose card has no DCIM is read whole as on Linux, where the importer's camera-folder rule filters. No storage: nothing.
        /// </summary>
        public static bool[] StoresToRead(bool[] hasDcim)
        {
            bool any = false;
            foreach (bool has in hasDcim)
            {
                any = any || has;
            }
            bool[] read = new bool[hasDcim.Length];
            for (int i = 0; i < hasDcim.Length; i++)
            {
                read[i] = any ? hasDcim[i] : true;
            }
            return read;
        }

        /// <summary>A storage of the device with the token that tells it from the others (StoreTokens).</summary>
        private sealed class StoreInfo
        {
            public string Id;
            public string Token;
        }

        /// <summary>
        /// Every storage of the device, in the device's order, each with its token. The token is derived from the storage object's own name as
        /// the device gives it (StoreTokens: made safe by the file-name rule or replaced by its position, unique within this list). wpd.files and
        /// wpd.copy both ask this, so a file is copied into the store folder its listing showed (the device is asked again: a caller never
        /// names the folder). One read of the DEVICE object's children and one property read per storage.
        /// </summary>
        private static List<StoreInfo> StoresOf(DeviceSession session)
        {
            List<StoreInfo> stores = new List<StoreInfo>();
            List<string> names = new List<string>();
            foreach (string childId in session.Children(DeviceObject))
            {
                ObjectInfo candidate = ReadObject(session, childId);
                if (candidate.IsStorage)
                {
                    StoreInfo store = new StoreInfo();
                    store.Id = childId;
                    stores.Add(store);
                    names.Add(candidate.Name);
                }
            }
            string[] tokens = StoreTokens.Assign(names);
            for (int i = 0; i < stores.Count; i++)
            {
                stores[i].Token = tokens[i];
            }
            return stores;
        }

        private static bool HasDcim(DeviceSession session, string storageId)
        {
            foreach (string childId in session.Children(storageId))
            {
                ObjectInfo child = ReadObject(session, childId);
                if (child.IsFolder && string.Equals(child.Name, "DCIM", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        private static void Collect(DeviceSession session, CancelToken cancel, string folderId, string store, List<string> path, int depth, Listing listing)
        {
            if (depth > MaxDepth)
            {
                throw new HelperException(ErrorCodes.Failed, "the folders are nested deeper than " + MaxDepth);
            }
            foreach (string childId in session.Children(folderId))
            {
                if (cancel.IsCancelled)
                {
                    throw new HelperException(ErrorCodes.Cancelled, "cancelled");
                }
                if (!listing.Seen.Add(childId))
                {
                    continue; // the device listed an object twice, or a folder inside itself
                }
                if (++listing.Objects > MaxObjects)
                {
                    throw new HelperException(ErrorCodes.Failed, "the device holds more than " + MaxObjects + " objects");
                }
                ObjectInfo info = ReadObject(session, childId);
                string name = info.Name ?? childId;
                if (info.IsFolder)
                {
                    List<string> inside = new List<string>(path);
                    inside.Add(name);
                    Collect(session, cancel, childId, store, inside, depth + 1, listing);
                }
                else if (info.IsFile)
                {
                    List<string> parts = new List<string>(path);
                    parts.Add(name);
                    Dictionary<string, object> file = new Dictionary<string, object>();
                    file["handle"] = childId;
                    file["relpath"] = string.Join("/", parts.ToArray());
                    file["store"] = store;
                    file["size"] = info.Size.HasValue ? (object)(long)Math.Min(info.Size.Value, (ulong)long.MaxValue) : null;
                    file["modified"] = info.Modified;
                    listing.Files.Add(file);
                }
            }
        }

        /// <summary>
        /// A size field of 0xFFFFFFFF is MTP's "4 GiB or more": the true size is asked of the file's own stream (its Stat), which is
        /// opened read-only and closed at once. The few files this applies to are the long clips.
        /// </summary>
        private static void ResolveLargeSizes(DeviceSession session, CancelToken cancel, Listing listing)
        {
            foreach (object item in listing.Files)
            {
                Dictionary<string, object> file = (Dictionary<string, object>)item;
                if (!(file["size"] is long) || (long)file["size"] != SizeSentinel)
                {
                    continue;
                }
                if (cancel.IsCancelled)
                {
                    throw new HelperException(ErrorCodes.Cancelled, "cancelled");
                }
                file["size"] = LargeSizeOf(session, (string)file["handle"]);
            }
        }

        /// <summary>
        /// The size of a clip of 4 GiB or more from its own stream. A stream the device will not give is not allowed to hide the card:
        /// that one file's size is then null (unknown) rather than the sentinel, which would be a wrong size, and the listing goes on.
        /// </summary>
        private static object LargeSizeOf(DeviceSession session, string handle)
        {
            try
            {
                using (IByteSource bytes = session.OpenBytes(handle))
                {
                    long length = bytes.Length;
                    // A stream that passes the 32-bit "all ones" through as its length has not said the size either (I4).
                    return length > 0 && length != CopyEngine.SizeUnknown32 ? (object)length : null;
                }
            }
            catch (HelperException)
            {
                return null;
            }
        }

        // ---- wpd.copy ----

        private static int copying;

        /// <summary>The device as wpd.copy's batch sees it.</summary>
        private sealed class DeviceCopySession : ICopySession
        {
            private readonly DeviceSession session;
            private Dictionary<string, string> tokens;

            public DeviceCopySession(DeviceSession session)
            {
                this.session = session;
            }

            public CopyItem Describe(string handle)
            {
                ObjectInfo info = ReadObject(session, handle);
                if (!info.IsFile)
                {
                    throw new HelperException(ErrorCodes.BadRequest, "that object is a folder or a storage, not a file");
                }
                List<string> names = new List<string>();
                names.Add(info.Name ?? "");
                HashSet<string> seen = new HashSet<string>();
                string storageId = null;
                string parent = info.ParentId;
                while (!string.IsNullOrEmpty(parent) && parent != DeviceObject)
                {
                    if (names.Count > MaxDepth || !seen.Add(parent))
                    {
                        throw new HelperException(ErrorCodes.Failed, "the folders above that file are nested too deep or loop");
                    }
                    ObjectInfo folder = ReadObject(session, parent);
                    if (folder.IsStorage)
                    {
                        storageId = parent; // the storage's own name is not in the relpath: its token is the first folder of the target
                        break;
                    }
                    names.Insert(0, folder.Name ?? "");
                    parent = folder.ParentId;
                }
                long size = info.Size.HasValue && info.Size.Value != SizeSentinel && info.Size.Value <= long.MaxValue ? (long)info.Size.Value : -1;
                return new CopyItem(names.ToArray(), size, StoreOf(storageId));
            }

            /// <summary>The token of the storage a file is on, resolved from the device (asked once per copy), never from the request.</summary>
            private string StoreOf(string storageId)
            {
                if (storageId == null)
                {
                    throw new HelperException(ErrorCodes.Failed, "that file is not on a storage of the device");
                }
                if (tokens == null)
                {
                    tokens = new Dictionary<string, string>();
                    foreach (StoreInfo store in StoresOf(session))
                    {
                        tokens[store.Id] = store.Token;
                    }
                }
                string token;
                if (!tokens.TryGetValue(storageId, out token))
                {
                    throw new HelperException(ErrorCodes.Failed, "the storage of that file is not one the device lists");
                }
                return token;
            }

            public IByteSource Open(string handle)
            {
                return session.OpenBytes(handle);
            }

            /// <summary>
            /// What the device as a whole is doing, by two reads that touch nothing: whether Windows still lists it (a device-list query, no
            /// traffic to the device, it returns at once), and, when it is listed, a read of the DEVICE object's protocol property on the open
            /// session (one property read; it can wait on a driver like any call, and the cancel path covers that). Not listed, or a read that
            /// says not connected: Gone. A read that says locked or in use: Busy, which is how a locked or occupied DEVICE is told from one
            /// object that is merely access-denied (that device still answers). Anything else, or a probe that itself fails: Ok, so that
            /// when it cannot tell the failure stays that file's.
            /// </summary>
            public string Probe()
            {
                try
                {
                    if (!IsPlugged(session.Id))
                    {
                        return DeviceProbe.Gone;
                    }
                    IPortableDeviceKeyCollection keys = KeysOf(Keys.DeviceProtocol);
                    try
                    {
                        Marshal.ReleaseComObject(session.Values(DeviceObject, keys));
                        return DeviceProbe.Ok;
                    }
                    finally
                    {
                        Marshal.ReleaseComObject(keys);
                    }
                }
                catch (HelperException e)
                {
                    if (e.Code == ErrorCodes.Busy)
                    {
                        return DeviceProbe.Busy;
                    }
                    return e.Code == ErrorCodes.DeviceGone ? DeviceProbe.Gone : DeviceProbe.Ok;
                }
                catch (Exception)
                {
                    return DeviceProbe.Ok; // a probe that cannot tell leaves the failure to the file it came from (M8)
                }
            }
        }

        /// <summary>
        /// wpd.copy { device, handles, dir }: each object, in order, to "<dir>/<store>/<relpath>.part" (store: the token of the storage the device says the file is on, never a caller's text), renamed when whole (the path rule and the
        /// copy loop are in WpdCopy.cs). dir must be an absolute, existing folder: that is checked FIRST, before any device is looked
        /// up, and so are the handles. One { id, event: "file", handle, path, size } or { handle, error, detail?, gone? } line per file goes out before
        /// the reply { copied, failed }. A failed file's error is in plain words; detail is what Windows said (for the worker's log), and gone is true when the
        /// device-level probe found the device no longer connected (the copy then ends DEVICE_GONE). CANCELLED when wpd.cancel arrived (the files done so far have their events, the half file has
        /// none and no .part); DEVICE_GONE when the device was pulled; BUSY while another wpd.copy runs.
        /// </summary>
        public static Dictionary<string, object> RunCopy(Request request)
        {
            object rawHandles;
            List<string> handles = new List<string>();
            request.Args.TryGetValue("handles", out rawHandles);
            List<object> list = rawHandles as List<object>;
            if (list == null || list.Count == 0)
            {
                throw new HelperException(ErrorCodes.BadRequest, "handles must be a list of object handles from wpd.files");
            }
            foreach (object item in list)
            {
                string handle = item as string;
                if (string.IsNullOrEmpty(handle))
                {
                    throw new HelperException(ErrorCodes.BadRequest, "every handle is a non-empty string");
                }
                handles.Add(handle);
            }
            object rawDir;
            request.Args.TryGetValue("dir", out rawDir);
            string dir = PathRule.RequireDirectory(rawDir as string, Directory.Exists);
            string id = CameraId(RequireId(request));
            if (Interlocked.CompareExchange(ref copying, 1, 0) != 0)
            {
                throw new HelperException(ErrorCodes.Busy, "another wpd.copy is still running");
            }
            try
            {
                return CopyBatchOn(request, id, handles, dir);
            }
            finally
            {
                Interlocked.Exchange(ref copying, 0);
            }
        }

        private static Dictionary<string, object> CopyBatchOn(Request request, string id, List<string> handles, string dir)
        {
            CancelToken cancel = request.Cancel ?? new CancelToken();
            BatchResult batch;
            using (DeviceSession session = DeviceSession.Open(id))
            {
                cancel.OnCancel(session.Abort);
                try
                {
                    batch = CopyBatch.Run(new DeviceCopySession(session), handles, dir, new LocalFiles(), cancel, delegate (Dictionary<string, object> file)
                    {
                        request.Event("file", file);
                    });
                }
                finally
                {
                    cancel.OnCancel(null);
                }
            }
            string progress = batch.Copied + " copied and " + batch.Failed + " failed of " + handles.Count + " files";
            if (batch.Ended == CopyBatch.EndedCancelled)
            {
                throw new HelperException(ErrorCodes.Cancelled, "cancelled: " + progress);
            }
            if (batch.Ended == CopyBatch.EndedGone)
            {
                throw new HelperException(ErrorCodes.DeviceGone, "the device was disconnected: " + progress);
            }
            if (batch.Ended == CopyBatch.EndedBusy)
            {
                throw new HelperException(ErrorCodes.Busy, "the device became locked or in use by another program: " + progress);
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["copied"] = batch.Copied;
            result["failed"] = batch.Failed;
            return result;
        }
    }
}
