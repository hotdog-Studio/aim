import type { TransformerType } from '@aim/core/plugins';

/**
 * The transforms AIM ships, registered as built-ins by `builtinRegistry` the way `BUILTIN_EXPORTERS` are.
 * Empty until Sprint 14's Task 103 adds the first; each later transform adds one entry here.
 */
export const BUILTIN_TRANSFORMERS: TransformerType[] = [];
