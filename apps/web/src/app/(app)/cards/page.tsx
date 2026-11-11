import type { Metadata } from 'next';
import { parseRules } from '@aim/core/rules';
import { connection } from 'next/server.js';
import { CardRow } from '../../../components/cards/CardRow.tsx';
import { rulesContext } from '../../../lib/types.ts';
import { getDb } from '../../../server/db.ts';
import { timeZone } from '../../../server/env.ts';
import { listVolumes, readStoredSettings } from '../../../server/queries.ts';
import { requireSessionRSC } from '../../../server/session-rsc.ts';

export const metadata: Metadata = { title: 'Cards' };

/** Cards (`/cards`): every card ever seen, last seen first, each with its rules, history and actions. */
export default async function CardsPage() {
  await connection(); // never prerendered: reads SQLite
  await requireSessionRSC();
  const db = getDb();
  const settings = readStoredSettings(db);
  const volumes = listVolumes(db, settings);
  const context = rulesContext(settings); // never the settings themselves (R72)
  const tz = timeZone(); // last seen and job times show in TZ (R78)
  return (
    <>
      <h1 className="mb-2 font-semibold">Cards</h1>
      {volumes.length === 0 ? (
        <p className="text-zinc-600 dark:text-zinc-400">No cards seen yet.</p>
      ) : (
        <>
          <p className="mb-1 text-zinc-600 dark:text-zinc-400">{volumes.length === 1 ? '1 card' : `${volumes.length} cards`}</p>
          <ul className="space-y-2">
            {/* The raw rules text stays on the server: the row gets them parsed (R82). */}
            {volumes.map(({ rules, ...volume }) => (
              <CardRow key={volume.id} volume={volume} rules={parseRules(rules)} context={context} tz={tz} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
