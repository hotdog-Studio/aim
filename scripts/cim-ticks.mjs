// The conversion of a Windows process's creation date to UTC ticks, for the files the fetch loads (scripts/test-processes.mjs, which the fetch lock uses): a small module of its
// own, so that the lane image's tag does not depend on scripts/start.mjs, the supervisor, which changes for reasons that are not the fetch's. The supervisor ships as ONE file
// (the build copies start.mjs alone into the build folder and the app, and many tests copy it into folders of their own), so it cannot import a sibling: scripts/start.mjs keeps
// its own copy of this text (the worker's listing, apps/worker/src/sys.ts, is pinned to that one by apps/worker/src/sys.test.ts), and scripts/lane-tools.test.mjs fails when the
// two texts differ.

/**
 * PowerShell that turns `$s`, the raw CIM creation date of a process (`yyyyMMddHHmmss.ffffff` + a signed offset in minutes, as WMI states it: `20261101015000.000000-240`), into
 * `$t`, its UTC ticks. The CIM cmdlets hand over a LOCAL `DateTime` with the offset dropped, so in the hour the clocks repeat in autumn a child started after the step back reads as
 * OLDER than its parent, and the creation-time rule (`olderThan`) would drop it from its own tree. The offset in the raw string tells the two apart. An empty date gives an empty `$t`
 * (a time that cannot be read decides nothing). Needs Windows PowerShell's `Get-WmiObject` (the 5.1 the listing runs under), the one cmdlet that returns the raw string.
 */
export const CIM_UTC_TICKS = "$t=''; if ($s) { $d=[DateTime]::ParseExact($s.Substring(0,21),'yyyyMMddHHmmss.ffffff',[Globalization.CultureInfo]::InvariantCulture); $t=$d.AddMinutes(-[int]$s.Substring(21)).Ticks }";
