// A worker that turns a passphrase into a key, and is then thrown away along
// with the memory it took.

import { Core } from './core';

self.onmessage = async (e: MessageEvent) => {
  try {
    const core = await Core.load(await (await fetch(e.data.wasm)).arrayBuffer());
    (self as any).postMessage({ seed: core.stretch(e.data.params, e.data.passphrase) });
  } catch (err: any) {
    (self as any).postMessage({ error: /memory|alloc/i.test(String(err)) ? 'This device doesn’t have enough memory for the passphrase step.' : String(err?.message || err) });
  }
};
