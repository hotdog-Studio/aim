import { z } from 'zod';
import {
  FILE_REASONS,
  FILE_STATUSES,
  ImportCommandSchema,
  JOB_PHASES,
  JOB_STATUSES,
  JobFilesQuerySchema,
  JobsQuerySchema,
  LayoutPreviewBodySchema,
  MarkReadBodySchema,
  NotificationsQuerySchema,
  PluginTestBodySchema,
} from '@aim/core/events';
import { NOTIFY_EVENTS } from '@aim/core/notifications';
import { VolumePatchSchema } from '@aim/core/rules';
import { AppSettingsSchema } from '@aim/core/settings';
import { UploadManifestSchema } from '@aim/core/upload';
import { PluginTestRouteBodySchema } from './server/plugin-test.ts';
import { SettingsFileApplyBodySchema, SettingsFileReadBodySchema, SettingsFileSaveBodySchema } from './server/settings-file.ts';
import { TestCardBodySchema } from './server/test-hooks.ts';

/**
 * The zod schemas whose JSON Schema `docs/openapi.yaml` and `docs/openapi-worker.yaml` carry under
 * `components.schemas`: one source of truth, so the documents cannot drift from the
 * code that parses a request. `openapi.test.ts` compares each entry with its component, and
 * `OPENAPI_UPDATE=1 corepack pnpm exec vitest run apps/web/src/openapi.test.ts` rewrites them.
 *
 * Do not hand-edit these components in the YAML (a `description` added to one is erased by the next
 * update): put the prose on the operation or the parameter that uses them. The update runs while the
 * test file is collected, before any case.
 */
export const ZOD_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  AppSettings: AppSettingsSchema,
  ImportCommand: ImportCommandSchema,
  JobFilesQuery: JobFilesQuerySchema,
  JobsQuery: JobsQuerySchema,
  LayoutPreviewBody: LayoutPreviewBodySchema,
  MarkReadBody: MarkReadBodySchema,
  NotificationsQuery: NotificationsQuerySchema,
  PluginTestBody: PluginTestBodySchema,
  PluginTestRouteBody: PluginTestRouteBodySchema,
  SettingsFileApplyBody: SettingsFileApplyBodySchema,
  SettingsFileReadBody: SettingsFileReadBodySchema,
  SettingsFileSaveBody: SettingsFileSaveBodySchema,
  TestCardBody: TestCardBodySchema,
  UploadManifest: UploadManifestSchema,
  VolumePatch: VolumePatchSchema,
};

/** The enumerations the code keeps as constants; `components.schemas.<name>.enum` is written from them and compared with them. */
export const ENUMS: Readonly<Record<string, readonly string[]>> = {
  FileReason: FILE_REASONS,
  FileStatus: FILE_STATUSES,
  JobPhase: JOB_PHASES,
  JobStatus: JOB_STATUSES,
  NotifyEvent: NOTIFY_EVENTS,
};

/** The schema as a client sends it (`io: 'input'`: defaults are optional), without the `$schema` marker. */
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const generated = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return Object.fromEntries(Object.entries(generated).filter(([key]) => key !== '$schema'));
}
