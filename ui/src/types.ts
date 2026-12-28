import type { VOffer, VShare } from './crypto/session';
import type { VFile } from './crypto/vault';

/** 'share' is an encrypted share from another ship, at /<sid>/… */
export type Vol = 'ship' | 'host' | 'share';
export type Role = 'viewer' | 'editor';
export type Perm = 'owner' | Role;

/** A place in some ship's drive. `ship` is always ~-prefixed. */
export interface Loc {
  ship: string;
  vol: Vol;
  path: string; // '/a/b'
}

export interface Entry {
  name: string;
  dir: boolean;
  size: number;
  mod: number; // unix ms
  mime: string;
  /** On an encrypted disk: what it takes to open it. */
  v?: VFile;
}

export interface Share {
  vol: Vol;
  path: string;
  dir: boolean;
  who: { ship: string; role: Role }[];
  link: string | null;
}

export interface Offer {
  host: string;
  vol: Vol;
  path: string;
  role: Role;
  dir: boolean;
  name: string;
}

export interface Trashed {
  id: string;
  vol: Vol;
  path: string;
  name: string;
  dir: boolean;
  when: number;
}

export interface HostInfo {
  live: boolean;
  root: string;
  free: number;
  total: number;
  ver: string;
  port: number;
  token: string;
}

/** The daemon, encrypting files that were already there. */
export interface Sealing { done: number; total: number; left: number; bad: number; msg: string; fin: boolean }

/** Encryption of the host disk (docs/encryption.md). */
export interface VaultInfo {
  on: boolean;          // the host disk is encrypted
  problem: string;      // why it can't be used, or ''
  ok: boolean;          // the daemon is new enough (2.0+)
  seal: Sealing | null;
}

/** Our keyring, as far as the ship can tell: fingerprints of sealed bytes. */
export interface KeysInfo { on: boolean; ring: string; epoch: number; book: string }

export type { VOffer, VShare };

export interface DriveState {
  our: string;
  version: string;
  desk: string;
  publisher: string | null;
  used: number;
  blobs: number;
  settings: { quota: number; maxFile: number; compress: boolean; default: Vol; big: number };
  host: HostInfo;
  shares: Share[];
  offers: Offer[];
  peers: Record<string, boolean>;
  trash: Trashed[];
  jobs: Job[];
  vault: VaultInfo;
  keys: KeysInfo;
  vshares: VShare[];
  voffers: VOffer[];
}

/** A background move between My Drive and the host disk. */
export interface Job {
  id: string;
  from: { vol: Vol; path: string };
  to: { vol: Vol; path: string };
  name: string;
  dir: boolean;
  done: number;
  total: number;
  step: string; // 'done' | 'fail' | in progress
  msg: string;
  when: number;
}

export interface Listing {
  ok: boolean;
  role?: Perm;
  entries?: Entry[];
  msg?: string;
  /** Encrypted disks: things that aren't encrypted, and things that are gone. */
  plain?: number;
  missing?: number;
}

export interface SearchHit extends Entry {
  vol: Vol;
  path: string;
}

export type View =
  | { kind: 'drive'; loc: Loc }
  | { kind: 'shared' }
  | { kind: 'sharing' }
  | { kind: 'trash' }
  | { kind: 'search'; vol: Vol; q: string };
