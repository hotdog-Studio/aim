import { EXPECTED_SCHEMA_VERSION, schemaVersion } from '@aim/core/db';
import { getDb } from '../../../server/db.ts';
import { handle, json } from '../../../server/http.ts';

export const runtime = 'nodejs';

export const GET = handle(() => {
  const schema = schemaVersion(getDb());
  if (schema !== EXPECTED_SCHEMA_VERSION) {
    return json(
      { status: 'migrating', schema, expected: EXPECTED_SCHEMA_VERSION },
      { status: 503 },
    );
  }
  return json({ status: 'ok', version: process.env.NEXT_PUBLIC_APP_VERSION || 'dev', schema });
});
