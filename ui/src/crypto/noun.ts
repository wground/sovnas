// Nouns, as far as our own commands need them: numbers, text, bytes and
// tuples in, jam out.  The ship cues them natively, so this is cheaper for it
// than JSON.

export type Noun = number | bigint | string | boolean | Uint8Array | Noun[];

/** A Hoon list. */
export const list = (xs: Noun[]): Noun => xs.reduceRight<Noun>((t, x) => [x, t], 0);
/** Bytes with their length, [p=@ud q=@]. */
export const octs = (b: Uint8Array): Noun => [b.length, b];
/** A path of cords. */
export const pax = (p: string): Noun => list(p.split('/').filter(Boolean));

const te = new TextEncoder();

class Bits {
  b = new Uint8Array(4096);
  at = 0;
  room(bits: number) {
    const need = ((this.at + bits) >> 3) + 9;
    if (need <= this.b.length) return;
    const n = new Uint8Array(Math.max(need, this.b.length * 2));
    n.set(this.b);
    this.b = n;
  }
  /** Bytes, low bit first, `n` bits of them. */
  put(v: Uint8Array, n: number) {
    this.room(n);
    const s = this.at & 7;
    let o = this.at >> 3;
    for (let i = 0; i < Math.ceil(n / 8); i++, o++) {
      const w = v[i] << s;
      this.b[o] |= w & 255;
      if (s) this.b[o + 1] |= w >> 8;
    }
    this.at += n;
  }
  bit(x: number) { this.put(Uint8Array.of(x), 1); }
}

const width = (b: Uint8Array): number => {
  let n = b.length;
  while (n > 0 && !b[n - 1]) n--;
  return n ? n * 8 - Math.clz32(b[n - 1]) + 24 : 0;
};

function atom(x: number | bigint | string | boolean | Uint8Array): Uint8Array {
  if (typeof x === 'string') return te.encode(x);
  if (x instanceof Uint8Array) return x;
  let v = typeof x === 'boolean' ? (x ? 0n : 1n) : BigInt(x);  // loobeans: 0 is yes
  const out: number[] = [];
  for (; v > 0n; v >>= 8n) out.push(Number(v & 255n));
  return Uint8Array.from(out);
}

export function jam(n: Noun): Uint8Array {
  const o = new Bits();
  const go = (n: Noun) => {
    // the tail in a loop, so long lists don't nest
    for (;;) {
      if (!Array.isArray(n)) break;
      if (n.length === 1) { n = n[0]; continue; }
      o.bit(1); o.bit(0);
      go(n[0]);
      n = n.length === 2 ? n[1] : n.slice(1);
    }
    const b = atom(n);
    const len = width(b);
    o.bit(0);
    if (!len) return o.bit(1);
    const c = 32 - Math.clz32(len);
    for (let i = 0; i < c; i++) o.bit(0);
    o.bit(1);
    for (let i = 0; i < c - 1; i++) o.bit((len >> i) & 1);
    o.put(b, len);
    // put() may have copied stray high bits of the last byte: there are none,
    // since len is the exact width
  };
  go(n);
  return o.b.slice(0, Math.ceil(o.at / 8));
}
