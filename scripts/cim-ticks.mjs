// The one conversion of a Windows process's creation date to UTC ticks (moved out of scripts/start.mjs, which the fetch and the lane image's tag no longer have to load: the
// supervisor changes for reasons that are not the fetch's). scripts/start.mjs, scripts/test-processes.mjs and the worker's listing (apps/worker/src/sys.ts, pinned to this text by
// apps/worker/src/sys.test.ts) all use this text, so they cannot disagree.

/**
 * PowerShell that turns `$s`, the raw CIM creation date of a process (`yyyyMMddHHmmss.ffffff` + a signed offset in minutes, as WMI states it: `20261101015000.000000-240`), into
 * `$t`, its UTC ticks. The CIM cmdlets hand over a LOCAL `DateTime` with the offset dropped, so in the hour the clocks repeat in autumn a child started after the step back reads as
 * OLDER than its parent, and the creation-time rule (`olderThan`) would drop it from its own tree. The offset in the raw string tells the two apart. An empty date gives an empty `$t`
 * (a time that cannot be read decides nothing). Needs Windows PowerShell's `Get-WmiObject` (the 5.1 the listing runs under), the one cmdlet that returns the raw string.
 */
export const CIM_UTC_TICKS = "$t=''; if ($s) { $d=[DateTime]::ParseExact($s.Substring(0,21),'yyyyMMddHHmmss.ffffff',[Globalization.CultureInfo]::InvariantCulture); $t=$d.AddMinutes(-[int]$s.Substring(21)).Ticks }";
