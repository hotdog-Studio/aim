// The helper's self-test (Task 194), compiled with the helper's own sources by apps/worker/test/helpers/win-helper-exe.ts
// (buildSelfTestExe, /main:AimHelper.EjectSequenceSelfTest) and never part of aim-helper.exe: the build script compiles only
// the .cs files directly inside tools/win-helper. It proves, against a scripted fake volume and a fake clock, the part of
// volume.eject that no machine without a card can show: what is sent to a volume, in what order, and what is never sent after
// a lock that fails, plus the refusal rule and the letter parser. No real volume is opened here.
// Prints "ok <case>" or "FAIL <case>: <why>" per case and "self-test: all N passed" at the end; exits 1 on any failure.
using System;
using System.Collections.Generic;

namespace AimHelper
{
    internal sealed class FakeVolume : IEjectTarget
    {
        public readonly List<string> Calls = new List<string>();
        public int LockFailsFirst; // how many Lock calls fail before one succeeds; -1 = never succeeds
        public int LockError = 5;  // what a failing Lock says: ERROR_ACCESS_DENIED by default, what Windows says when another program has a file open
        public int DismountError;
        public int AllowRemovalError;
        public int EjectError;
        private int locks;

        public int Lock()
        {
            Calls.Add("lock");
            locks++;
            if (LockFailsFirst < 0 || locks <= LockFailsFirst)
            {
                return LockError;
            }
            return 0;
        }

        public int Dismount()
        {
            Calls.Add("dismount");
            return DismountError;
        }

        public int AllowRemoval()
        {
            Calls.Add("allow-removal");
            return AllowRemovalError;
        }

        public int Eject()
        {
            Calls.Add("eject");
            return EjectError;
        }
    }

    internal static class EjectSequenceSelfTest
    {
        private static int cases;
        private static int failures;

        private static long clock;

        private static long Now()
        {
            return clock;
        }

        private static void Sleep(int ms)
        {
            clock += ms;
        }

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

        /// <summary>Runs the sequence; returns the exception code, or "done".</summary>
        private static string Run(FakeVolume volume)
        {
            clock = 0;
            try
            {
                EjectSequence.Run(volume, Now, Sleep);
                return "done";
            }
            catch (HelperException e)
            {
                return e.Code;
            }
        }

        private static string Joined(FakeVolume volume)
        {
            return string.Join(",", volume.Calls.ToArray());
        }

        private static string Never(char drive, string type, string bus, char[] system)
        {
            return EjectPolicy.Refusal(drive, type, system, delegate { return bus; });
        }

        private static int Main()
        {
            // ---- the sequence ----
            FakeVolume volume = new FakeVolume();
            string result = Run(volume);
            Check("a lock that works is followed by dismount, allow removal and eject, in that order", result == "done" && Joined(volume) == "lock,dismount,allow-removal,eject", result + " " + Joined(volume));

            volume = new FakeVolume();
            volume.LockFailsFirst = 3;
            result = Run(volume);
            Check("a lock that works on the fourth try sends nothing else before it", result == "done" && Joined(volume) == "lock,lock,lock,lock,dismount,allow-removal,eject", result + " " + Joined(volume));

            volume = new FakeVolume();
            volume.LockFailsFirst = -1;
            result = Run(volume);
            Check("a lock that never works is IN_USE", result == "IN_USE", result);
            Check("a lock that never works sends NOTHING but lock requests (no dismount, no removal, no eject)", volume.Calls.Count > 1 && Joined(volume).Replace("lock", "").Replace(",", "") == "", Joined(volume));
            Check("a lock that never works is retried for 2 s and not much longer", clock >= EjectSequence.LockWindowMs && clock <= EjectSequence.LockWindowMs + EjectSequence.LockRetryMs, "waited " + clock + " ms");
            Check("a lock that never works is tried every 100 ms", volume.Calls.Count == (EjectSequence.LockWindowMs / EjectSequence.LockRetryMs) + 1, volume.Calls.Count + " lock calls");

            foreach (int noMedia in new int[] { 21, 1112 })
            {
                volume = new FakeVolume();
                volume.LockFailsFirst = -1;
                volume.LockError = noMedia;
                result = Run(volume);
                Check("a lock that fails because the slot holds no media (error " + noMedia + ") is not retried and not IN_USE: nothing else is sent, the check that follows answers", result == "done" && Joined(volume) == "lock" && clock == 0, result + " " + Joined(volume) + " " + clock + " ms");
            }

            volume = new FakeVolume();
            volume.DismountError = 5;
            result = Run(volume);
            Check("a dismount that fails is FAILED and neither allows removal nor ejects", result == "FAILED" && Joined(volume) == "lock,dismount", result + " " + Joined(volume));

            volume = new FakeVolume();
            volume.AllowRemovalError = 1;
            result = Run(volume);
            Check("a reader that cannot allow removal is still ejected", result == "done" && Joined(volume) == "lock,dismount,allow-removal,eject", result + " " + Joined(volume));

            volume = new FakeVolume();
            volume.EjectError = 1117;
            result = Run(volume);
            Check("an eject that fails is FAILED", result == "FAILED" && Joined(volume) == "lock,dismount,allow-removal,eject", result + " " + Joined(volume));

            // ---- the check that follows ----
            int polls = 0;
            clock = 0;
            bool gone = EjectSequence.Verify(delegate { polls++; return polls >= 3; }, Now, Sleep);
            Check("the volume is judged ejected as soon as it has no media or no letter", gone && polls == 3 && clock == 2 * EjectSequence.VerifyPollMs, gone + " after " + polls + " polls, " + clock + " ms");

            polls = 0;
            clock = 0;
            gone = EjectSequence.Verify(delegate { polls++; return false; }, Now, Sleep);
            Check("a volume that still has media after 3 s is not ejected", !gone && clock >= EjectSequence.VerifyWindowMs && clock <= EjectSequence.VerifyWindowMs + EjectSequence.VerifyPollMs, gone + " after " + clock + " ms");

            // ---- the refusal rule ----
            char[] system = new char[] { 'C' };
            Check("the system drive is refused", Never('C', "fixed", "usb", system) != null, "C: on usb was allowed");
            Check("the system drive is refused whatever its type", Never('C', "removable", "usb", system) != null, "C: removable was allowed");
            Check("the system drive of either source is refused", Never('D', "fixed", "usb", new char[] { 'C', 'D' }) != null, "D: as a second system letter was allowed");
            Check("a removable drive on any bus is allowed", Never('E', "removable", "usb", system) == null && Never('E', "removable", null, system) == null, "a removable drive was refused");
            Check("a fixed disk on a USB bus is allowed", Never('F', "fixed", "usb", system) == null, "fixed usb was refused");
            Check("a fixed disk on an SD bus is allowed", Never('F', "fixed", "sd", system) == null, "fixed sd was refused");
            Check("a fixed disk on an MMC bus is allowed", Never('F', "fixed", "mmc", system) == null, "fixed mmc was refused");
            Check("a fixed disk on SATA is refused", Never('D', "fixed", "sata", system) != null, "fixed sata was allowed");
            Check("a fixed disk on NVMe is refused", Never('D', "fixed", "nvme", system) != null, "fixed nvme was allowed");
            Check("a fixed disk whose bus is unknown is refused", Never('D', "fixed", null, system) != null && Never('D', "fixed", "unknown", system) != null, "fixed with no bus was allowed");
            Check("a network drive is refused", Never('Z', "network", null, system) != null, "network was allowed");
            Check("a RAM drive is refused", Never('R', "ramdisk", null, system) != null, "ramdisk was allowed");
            Check("an optical drive is refused", Never('E', "cdrom", null, system) != null, "cdrom was allowed");
            Check("an unknown drive type is refused", Never('E', "unknown", "usb", system) != null, "unknown was allowed");

            bool asked = false;
            EjectPolicy.Refusal('C', "fixed", system, delegate { asked = true; return "usb"; });
            Check("the system drive is refused without asking for a bus", !asked, "the bus was asked for the system drive");
            asked = false;
            EjectPolicy.Refusal('E', "removable", system, delegate { asked = true; return "usb"; });
            Check("a removable drive is allowed without asking for a bus", !asked, "the bus was asked for a removable drive");
            asked = false;
            EjectPolicy.Refusal('Z', "network", system, delegate { asked = true; return "usb"; });
            Check("a network drive is refused without asking for a bus", !asked, "the bus was asked for a network drive");

            // ---- the letter ----
            Check("E, e, E: and e: are the letter E", Volumes.ParseLetter("E") == 'E' && Volumes.ParseLetter("e") == 'E' && Volumes.ParseLetter("E:") == 'E' && Volumes.ParseLetter("e:") == 'E', "a spelling of E was not taken");
            Check("A and Z are letters", Volumes.ParseLetter("a") == 'A' && Volumes.ParseLetter("Z:") == 'Z', "an end of the alphabet was not taken");
            Check("anything else is no letter", Volumes.ParseLetter(null) == '\0' && Volumes.ParseLetter("") == '\0' && Volumes.ParseLetter("EF") == '\0' && Volumes.ParseLetter("1") == '\0' && Volumes.ParseLetter(":") == '\0' && Volumes.ParseLetter("E\\") == '\0' && Volumes.ParseLetter("E:\\") == '\0' && Volumes.ParseLetter("\u00e9") == '\0' && Volumes.ParseLetter("\u0131") == '\0', "a bad letter was taken");

            // ---- the bus names ----
            Check("the bus types of a card reader have their names", VolumeHandle.BusName(7) == "usb" && VolumeHandle.BusName(12) == "sd" && VolumeHandle.BusName(13) == "mmc" && VolumeHandle.BusName(11) == "sata" && VolumeHandle.BusName(17) == "nvme" && VolumeHandle.BusName(0) == "unknown" && VolumeHandle.BusName(99) == "unknown", "a bus name is wrong");

            // ---- the portable-device commands (Task 204) ----
            int wpdCases;
            failures += WpdSelfTest.Run(out wpdCases);
            cases += wpdCases;

            // ---- the image's entry (Task WINSTOP) ----
            int entryCases;
            failures += EntrySelfTest.Run(out entryCases);
            cases += entryCases;

            Console.WriteLine(failures == 0 ? "self-test: all " + cases + " passed" : "self-test: " + failures + " of " + cases + " FAILED");
            return failures == 0 ? 0 : 1;
        }
    }
}
