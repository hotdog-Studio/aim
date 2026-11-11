import type { NotifierType } from '@aim/core/plugins';
import { appriseNotifier } from './apprise.ts';
import { gotifyNotifier } from './gotify.ts';
import { ntfyNotifier } from './ntfy.ts';
import { webhookNotifier } from './webhook.ts';

export const BUILTIN_NOTIFIERS: NotifierType[] = [ntfyNotifier, gotifyNotifier, webhookNotifier, appriseNotifier];
