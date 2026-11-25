// The types of scripts/listen-scan.mjs, for the desktop's vitest guard (apps/desktop/src/listen-hosts.test.ts), which is TypeScript.
export const LOOPBACK_LITERAL: string;
export function stringEnd(text: string, start: number): number;
export function commentEnd(text: string, at: number): number | undefined;
export function scan(
  text: string,
  isLoopbackLiteral?: (content: string) => boolean,
): { stripped: string; skeleton: string; strings: { text: string; line: number }[] };
export function lineAt(text: string, index: number): number;
export function listenSites(skeleton: string): { args: string; line: number }[];
export function listenCalls(skeleton: string): string[];
export function argumentsOf(args: string): string[];
export function objectMembers(argument: string): string[] | undefined;
