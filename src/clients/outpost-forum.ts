import type { Client } from './index.ts';

/** The forum's plugin has this path, and the service's `/auth`, `/token` and `/jwks`, built in. */
export const forum: Client = {
  id: 'outpost-forum',
  name: 'Outpost Forum',
  setting: 'FORUM',
  callback: '/auth/siwe/callback',
};
