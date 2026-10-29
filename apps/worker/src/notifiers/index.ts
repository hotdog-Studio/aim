import type { NotifierType } from '@aim/core/plugins';
import { gotifyNotifier } from './gotify.ts';
import { ntfyNotifier } from './ntfy.ts';
import { webhookNotifier } from './webhook.ts';

export const BUILTIN_NOTIFIERS: NotifierType[] = [ntfyNotifier, gotifyNotifier, webhookNotifier];
