// What Electron tells the app when one of Chromium's helper processes (the GPU process, the network service, a utility service) ends: `child-process-gone`. A crash of the network
// service is why a window's page can fail to load, and nothing else in the shell's files said it happened. The line goes to the shell's own log only (never to the standard error:
// a bare `--quit` launch prints nothing), and the smoke's recorder keeps the same facts with their time.

/** The parts of Electron's `child-process-gone` details the shell reads. */
export interface ChildGoneDetails {
  /** The kind of process: `Utility`, `GPU`, `Zygote` and the like. */
  type: string;
  /** Why it is gone: `crashed`, `killed`, `oom`, `abnormal-exit`, `launch-failed`, `clean-exit` and the like. */
  reason: string;
  exitCode: number;
  /** The name of the service a utility process runs (`network.mojom.NetworkService`), when it runs one. */
  serviceName?: string;
  /** The process's own name, when it has one. */
  name?: string;
}

/** The name the process goes by: its service name, else its own name, else none. */
export function childName(details: Pick<ChildGoneDetails, 'serviceName' | 'name'>): string {
  return details.serviceName ?? details.name ?? '';
}

/** The line for the shell's log, or `undefined` for a process that ended cleanly (that is how it is meant to end). */
export function childGoneLine(details: ChildGoneDetails): string | undefined {
  if (details.reason === 'clean-exit') return undefined;
  const name = childName(details);
  const named = name === '' ? '' : ` (${name})`;
  return `aim: Chromium's ${details.type} process${named} ended: ${details.reason}, exit code ${details.exitCode}`;
}
