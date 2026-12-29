'use client';

import { useId } from 'react';
import type { ReactElement } from 'react';
import { cardName } from '../../lib/settings-file-client.ts';
import type { ApplyAnswer } from '../../server/settings-file-apply.ts';
import type { FileList } from '../../server/settings-file-list.ts';
import { ERROR, WARNING } from '../ui/text.ts';

/** What a key of the answer stands for: an item's name, "General", or a card's name. */
function nameOf(list: FileList, key: string): string {
  if (key === 'general') return 'General';
  if (key.startsWith('cards:')) {
    const id = key.slice('cards:'.length);
    const card = list.cards.find((one) => one.id === id);
    return card === undefined ? id : cardName(card);
  }
  return list.items.find((item) => item.key === key)?.name ?? key;
}

function Lines({ title, lines }: Readonly<{ title: string; lines: readonly string[] }>): ReactElement | null {
  const id = useId();
  if (lines.length === 0) return null;
  return (
    <section aria-labelledby={id} className="space-y-1">
      <h4 id={id} className="font-semibold">
        {title}
      </h4>
      <ul className="list-disc pl-5">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}

/** What a load came to: what came in, what came in switched off and why, and what was left out and why. */
export function LoadSettingsResult({ answer, list }: Readonly<{ answer: ApplyAnswer; list: FileList }>): ReactElement {
  const off = new Set(answer.switched_off.map((one) => one.key));
  const cards = answer.cards.written ? answer.cards.count : 0;
  const cameIn = [...answer.came_in.filter((key) => !off.has(key)).map((key) => nameOf(list, key)), ...(cards === 0 ? [] : [`${cards} ${cards === 1 ? 'card' : 'cards'}`])];
  const switchedOff = answer.switched_off.map((one) => `${nameOf(list, one.key)}: ${one.why}`);
  const leftOut = answer.left_out.map((one) => `${nameOf(list, one.key)}: ${one.why}`);
  const nothing = cameIn.length + switchedOff.length + leftOut.length === 0;
  return (
    <div className="space-y-3">
      {answer.message !== undefined && (
        <p role="alert" className={ERROR}>
          {answer.message}
        </p>
      )}
      {!answer.reloaded && <p className={WARNING}>The worker did not reload; it picks the change up at its next start.</p>}
      {nothing && <p>Nothing came in.</p>}
      <Lines title="Came in" lines={cameIn} />
      <Lines title="Came in switched off" lines={switchedOff} />
      <Lines title="Left out" lines={leftOut} />
    </div>
  );
}
