import { createMemoryStore } from '../src/memory/index.ts';
import { runContract } from './contract.mjs';

runContract('memory', async ({ clock }) => {
  const store = createMemoryStore({ clock, claimPollMs: 20 });
  return { store, close: () => store.close(), seed: (items) => store.seedRows(items) };
});
