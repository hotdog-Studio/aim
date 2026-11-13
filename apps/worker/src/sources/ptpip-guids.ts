import type { Db } from '@aim/core/db';
import type { GuidStore } from './ptpip/transport.ts';

/*
 * Where the PTP/IP client's initiator GUID is kept (design §8.2, Task 202): `volumes.source_state` of the camera's own card, as
 * `{"ptpip":{"guid":"<32 hex digits>","port":"ptpip:<host>:<port>"}}`. The GUID names AIM to a camera; one that pairs remembers it, so it
 * must not change between connections or restarts. It is not a secret (it crosses the network in the clear). The card's row exists once
 * the camera has been listed; until then the client keeps the GUID in memory and saves it at its next connection.
 *
 * `source_state` is also a drop folder's fingerprint (a different card, a different shape): this module reads and writes only its own key,
 * and "Forget history" keeps it (`keepCameraState`), because forgetting what was imported is no reason for a camera to meet AIM as a stranger.
 */

const KEY = 'ptpip';

interface CameraState {
  guid: string;
  port: string;
}

/** The text as an object, or undefined for NULL, for text that is not JSON and for JSON that is not an object. */
function objectOf(text: string | null | undefined): Record<string, unknown> | undefined {
  if (text === null || text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The camera state a `source_state` holds, if it holds one. */
export function cameraStateOf(text: string | null | undefined): CameraState | undefined {
  const state = objectOf(text)?.[KEY];
  if (typeof state !== 'object' || state === null) return undefined;
  const { guid, port } = state as Partial<Record<keyof CameraState, unknown>>;
  return typeof guid === 'string' && typeof port === 'string' ? { guid, port } : undefined;
}

/** What "Forget history" leaves in `source_state`: the camera's GUID and nothing else (a drop folder's fingerprint goes), or NULL. */
export function keepCameraState(text: string | null | undefined): string | null {
  const state = cameraStateOf(text);
  return state === undefined ? null : JSON.stringify({ [KEY]: state });
}

/** The GUID store of the worker: the camera cards' `source_state`. */
export function dbGuids(db: Db): GuidStore {
  const candidates = db.sqlite.prepare<[], string>(`SELECT source_state FROM volumes WHERE source_state LIKE '%"${KEY}"%'`).pluck();
  const read = db.sqlite.prepare<[string], string | null>('SELECT source_state FROM volumes WHERE id = ?').pluck();
  const write = db.sqlite.prepare<[string, string]>('UPDATE volumes SET source_state = ? WHERE id = ?');
  return {
    lookup(portKey) {
      for (const text of candidates.all()) {
        const state = cameraStateOf(text);
        if (state?.port === portKey) return state.guid;
      }
      return undefined;
    },
    save(volumeId, portKey, guid) {
      const text = read.get(volumeId);
      // No row yet (the card is made when the camera is first listed): the client asks again at its next connection.
      if (text === undefined) return false;
      const current = cameraStateOf(text);
      if (current?.guid === guid && current.port === portKey) return true;
      write.run(JSON.stringify({ ...objectOf(text), [KEY]: { guid, port: portKey } }), volumeId);
      return true;
    },
  };
}
