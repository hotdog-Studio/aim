import { z } from 'zod';

export default {
  pluginKind: 'exporter',
  typeId: 'good-drop-in',
  displayName: 'Good drop-in',
  config: z.object({ path: z.string() }),
  create: () => ({
    validate: async () => [],
    export: async function* () {},
  }),
};
