import { EXPECTED_SCHEMA_VERSION, schemaVersion } from '@aim/core/db';
import { getDb } from '../../../server/db.ts';
import { DatabaseNotReadyError } from '../../../server/errors.ts';
import { handle, json } from '../../../server/http.ts';

export const runtime = 'nodejs';

export const GET = handle(() => {
  let schema: number;
  try {
    schema = schemaVersion(getDb());
  } catch (err) {
    // The first start of a fresh install: the worker has not made the database's folder yet.
    if (err instanceof DatabaseNotReadyError) return json({ status: 'starting' }, { status: 503 });
    throw err;
  }
  if (schema !== EXPECTED_SCHEMA_VERSION) {
    return json(
      { status: 'migrating', schema, expected: EXPECTED_SCHEMA_VERSION },
      { status: 503 },
    );
  }
  return json({ status: 'ok', version: process.env.NEXT_PUBLIC_APP_VERSION || 'dev', schema });
});
