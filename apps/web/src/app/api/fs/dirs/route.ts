import { forward } from '../../../../server/worker-client.ts';

export const runtime = 'nodejs';

export const GET = forward({
  method: 'GET',
  path: (_params, url) => {
    const dir = url.searchParams.get('path');
    return dir === null ? '/fs/dirs' : `/fs/dirs?path=${encodeURIComponent(dir)}`;
  },
});
