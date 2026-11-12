import { useId } from 'react';
import type { ReactElement } from 'react';
import { formatTimestamp } from '../../lib/format.ts';
import type { KeptFolder } from '../../lib/upload/kept-folders.ts';
import { Button } from '../ui/Button.tsx';
import { HINT } from '../ui/text.ts';
import { MONO } from './text.ts';

const SEND_NEW = "Send what's new";

/** The folders kept in this browser: when each was kept and last sent, "Send what's new" and "Forget". */
export function KeptList({
  folders,
  onSend,
  onForget,
}: Readonly<{ folders: KeptFolder[]; onSend(folder: KeptFolder): void; onForget(folder: KeptFolder): void }>): ReactElement | null {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const headingId = useId();
  if (folders.length === 0) return null;
  return (
    <div>
      <h3 id={headingId} className="font-semibold">
        Kept folders
      </h3>
      <ul aria-labelledby={headingId} className="flex flex-col gap-1">
        {folders.map((folder) => (
          <li key={folder.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={MONO}>{folder.name}</span>
            <span className={HINT}>
              {'kept '}
              <span data-volatile>{formatTimestamp(folder.keptAt, tz)}</span>
              {' · last sent '}
              {folder.lastSent === null ? 'never' : <span data-volatile>{formatTimestamp(folder.lastSent, tz)}</span>}
            </span>
            <Button size="sm" aria-label={`Send what's new from ${folder.name}`} onClick={() => onSend(folder)}>
              {SEND_NEW}
            </Button>
            <Button size="sm" aria-label={`Forget ${folder.name}`} onClick={() => onForget(folder)}>
              Forget
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
