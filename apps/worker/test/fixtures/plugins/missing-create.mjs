import { z } from 'zod';

export default {
  pluginKind: 'exporter',
  typeId: 'missing-create',
  displayName: 'Missing create',
  config: z.object({}),
};
