import type { Client } from './index.ts';

const once = [
  { name: 'nonce', type: 'bytes32' },
  { name: 'expiry', type: 'uint48' },
];

/** What the wiki relies on: docs/contract.md. The messages are also in contracts/outpost-wiki.json. */
export const wiki: Client = {
  id: 'outpost-wiki',
  name: 'Outpost Wiki',
  setting: 'WIKI',
  callback: '/auth/callback',
  required: true,
  namesVisitors: true,
  signs: {
    domain: { name: 'Society Protocol Wiki', version: '1' },
    messages: {
      SubmitProposal: [
        { name: 'repo', type: 'string' },
        { name: 'proposal', type: 'string' },
        { name: 'baseCommit', type: 'string' },
        { name: 'filesHash', type: 'bytes32' },
        ...once,
      ],
      MergeProposal: [
        { name: 'repo', type: 'string' },
        { name: 'proposal', type: 'string' },
        { name: 'headCommit', type: 'string' },
        { name: 'resultHash', type: 'bytes32' },
        ...once,
      ],
      AdminAction: [
        { name: 'action', type: 'string' },
        { name: 'details', type: 'string' },
        ...once,
      ],
    },
  },
};
