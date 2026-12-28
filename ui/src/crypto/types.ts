/** Stands for a key (or another secret) inside the WebAssembly module. */
export type Handle = number;

export const RECOVERY = 1;
export const PASSPHRASE = 2;
export const DEVICE = 3;

export const HEAD = 112;
export const TAG = 32;
export const LB = 16;
export const BLOCK = 1 << LB;
/** Where stored block i starts. */
export const blockAt = (i: number, lb = LB) => HEAD + i * (2 ** lb + TAG);
