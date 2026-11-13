// The kill-on-close job (design 5.4). One job per helper process, created by the first job.adopt and held by this process: when the
// helper exits, because its stdin closed or because it was killed, Windows closes the handle and ends every process in the job.
// The helper itself is never in the job. A process can be in a job of another helper already (nested jobs, Windows 8 and later).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace AimHelper
{
    internal static class Job
    {
        private const uint ProcessTerminate = 0x0001;
        private const uint ProcessSetQuota = 0x0100;
        private const uint JobObjectLimitKillOnJobClose = 0x2000;
        private const int JobObjectBasicProcessIdList = 3;
        private const int JobObjectExtendedLimitInformation = 9;
        private const int ErrorInvalidParameter = 87;
        private const int ErrorMoreData = 234;

        private static IntPtr job = IntPtr.Zero;
        private static readonly List<uint> adopted = new List<uint>();

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimitInformation
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IoCounters
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimitInformation
        {
            public BasicLimitInformation BasicLimitInformation;
            public IoCounters IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint length);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, int informationClass, IntPtr information, uint length, IntPtr returned);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        /// <summary>Puts the process in the job, which ends it with everything it starts afterwards when this helper goes.</summary>
        public static void Adopt(uint pid)
        {
            if (adopted.Contains(pid))
            {
                return;
            }
            EnsureJob();
            IntPtr process = OpenProcess(ProcessSetQuota | ProcessTerminate, false, pid);
            if (process == IntPtr.Zero)
            {
                int error = Marshal.GetLastWin32Error();
                if (error == ErrorInvalidParameter)
                {
                    throw new HelperException(ErrorCodes.NotFound, "no process has the id " + pid);
                }
                throw Failed("OpenProcess", error);
            }
            try
            {
                if (!AssignProcessToJobObject(job, process))
                {
                    throw Failed("AssignProcessToJobObject", Marshal.GetLastWin32Error());
                }
                adopted.Add(pid);
            }
            finally
            {
                CloseHandle(process);
            }
        }

        /// <summary>
        /// The orderly end: terminates every process in the job except the adopted ones, then clears the kill-on-close flag so that
        /// the adopted processes outlive this helper. Returns how many it ended. Without a job it does nothing.
        /// </summary>
        public static int Release()
        {
            if (job == IntPtr.Zero)
            {
                return 0;
            }
            int ended = 0;
            foreach (uint pid in ProcessIds())
            {
                if (adopted.Contains(pid))
                {
                    continue;
                }
                IntPtr process = OpenProcess(ProcessTerminate, false, pid);
                if (process == IntPtr.Zero)
                {
                    continue; // already gone
                }
                try
                {
                    if (TerminateProcess(process, 1))
                    {
                        ended++;
                    }
                }
                finally
                {
                    CloseHandle(process);
                }
            }
            SetLimitFlags(0);
            return ended;
        }

        /// <summary>Closes the job handle; with the kill-on-close flag still set, that ends everything left in it.</summary>
        public static void Close()
        {
            if (job != IntPtr.Zero)
            {
                CloseHandle(job);
                job = IntPtr.Zero;
            }
        }

        private static void EnsureJob()
        {
            if (job != IntPtr.Zero)
            {
                return;
            }
            IntPtr handle = CreateJobObject(IntPtr.Zero, null);
            if (handle == IntPtr.Zero)
            {
                throw Failed("CreateJobObject", Marshal.GetLastWin32Error());
            }
            job = handle;
            try
            {
                SetLimitFlags(JobObjectLimitKillOnJobClose);
            }
            catch
            {
                Close();
                throw;
            }
        }

        private static void SetLimitFlags(uint flags)
        {
            ExtendedLimitInformation info = new ExtendedLimitInformation();
            info.BasicLimitInformation.LimitFlags = flags;
            int size = Marshal.SizeOf(typeof(ExtendedLimitInformation));
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(info, buffer, false);
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)size))
                {
                    throw Failed("SetInformationJobObject", Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        /// <summary>The ids of the processes in the job (JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORDs, then ULONG_PTR ids).</summary>
        private static List<uint> ProcessIds()
        {
            int capacity = 256;
            while (true)
            {
                int size = 8 + (capacity * IntPtr.Size);
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    if (QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, (uint)size, IntPtr.Zero))
                    {
                        int count = Marshal.ReadInt32(buffer, 4);
                        List<uint> ids = new List<uint>();
                        for (int i = 0; i < count; i++)
                        {
                            ids.Add((uint)Marshal.ReadIntPtr(buffer, 8 + (i * IntPtr.Size)).ToInt64());
                        }
                        return ids;
                    }
                    int error = Marshal.GetLastWin32Error();
                    if (error != ErrorMoreData)
                    {
                        throw Failed("QueryInformationJobObject", error);
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
                capacity *= 4;
            }
        }

        private static HelperException Failed(string api, int error)
        {
            return new HelperException(ErrorCodes.Failed, api + " failed: " + new Win32Exception(error).Message + " (Win32 error " + error + ")");
        }
    }
}
