// Graphinity's own language model for finishing what someone types into search: a word trigram model with
// interpolated Kneser-Ney smoothing (Chen & Goodman 1998), trained only on public question titles. It completes
// phrasing people already used; it never writes an answer (CLAUDE.md: no AI-written answers) and it isn't a
// generative LLM (the owner's decision, 2026-10-26). A suggestion is shown only when its whole phrase, what was typed
// and what is added, is in questions by MIN_ASKERS different people, so one person's wording is never echoed however
// many questions they post.
export const MIN_ASKERS = 3;
const DISCOUNT = 0.75;
const START = '<s>';
const END = '</s>';

export interface QueryLm {
  /** Count of each trigram, keyed by words joined with a space. */
  tri: Map<string, number>;
  /** Up to MIN_ASKERS people whose questions hold each bigram and trigram: the floor for suggesting it. */
  askers: Map<string, Set<number>>;
  /** Kneser-Ney continuation counts: distinct words before a word, and distinct (before, word) pairs. */
  continuation: Map<string, number>;
  /** The same one level up: distinct words before a pair, and their total over the pair's first word. */
  pairContinuation: Map<string, number>;
  pairContexts: Map<string, number>;
  continuationTotal: number;
  /** Distinct words seen after a context, for the back-off weight. */
  followers: Map<string, Set<string>>;
  /** Total count of each context, for normalising. */
  contexts: Map<string, number>;
  /** Each title's words, and which titles hold each word: to check a whole phrase against the floor. */
  titles: string[][];
  /** Who wrote each title, as a number meaningful only inside this model. */
  writers: number[];
  postings: Map<string, number[]>;
}

export function tokens(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(' ')
    .filter(w => w.length > 0 && w.length <= 30);
}

const bump = (m: Map<string, number>, k: string, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

/** `writers[i]` wrote `titles[i]`; without them, each title counts as a different person's. */
export function trainQueryLm(titles: readonly string[], writers?: readonly string[]): QueryLm {
  const lm: QueryLm = {
    tri: new Map(),
    askers: new Map(),
    continuation: new Map(),
    pairContinuation: new Map(),
    pairContexts: new Map(),
    continuationTotal: 0,
    followers: new Map(),
    contexts: new Map(),
    titles: [],
    writers: [],
    postings: new Map(),
  };
  const pairsBefore = new Map<string, Set<string>>();
  const numberOf = new Map<string, number>();
  for (const [position, title] of titles.entries()) {
    const own = tokens(title);
    const index = lm.titles.push(own) - 1;
    const name = writers?.[position] ?? `#${String(position)}`;
    const writer = numberOf.get(name) ?? numberOf.size;
    numberOf.set(name, writer);
    lm.writers.push(writer);
    for (const w of new Set(own)) {
      const list = lm.postings.get(w) ?? [];
      list.push(index);
      lm.postings.set(w, list);
    }
    const words = [START, START, ...own, END];
    const seen = new Set<string>();
    for (let i = 2; i < words.length; i++) {
      const [a, b, c] = [words[i - 2] ?? START, words[i - 1] ?? START, words[i] ?? END];
      if (!lm.tri.has(`${a} ${b} ${c}`)) {
        bump(lm.pairContinuation, `${b} ${c}`);
        bump(lm.pairContexts, b);
      }
      bump(lm.tri, `${a} ${b} ${c}`);
      bump(lm.contexts, `${a} ${b}`);
      const after2 = lm.followers.get(`${a} ${b}`) ?? new Set<string>();
      lm.followers.set(`${a} ${b}`, after2.add(c));
      const after1 = lm.followers.get(b) ?? new Set<string>();
      lm.followers.set(b, after1.add(c));
      const before = pairsBefore.get(c) ?? new Set<string>();
      pairsBefore.set(c, before.add(b));
      seen.add(`${b} ${c}`).add(`${a} ${b} ${c}`);
    }
    for (const k of seen) {
      const who = lm.askers.get(k) ?? new Set<number>();
      if (who.size < MIN_ASKERS) lm.askers.set(k, who.add(writer));
    }
  }
  for (const [word, before] of pairsBefore) lm.continuation.set(word, before.size);
  lm.continuationTotal = [...lm.continuation.values()].reduce((a, b) => a + b, 0);
  return lm;
}

/** P(word | a b), interpolated Kneser-Ney down to the continuation unigram. */
export function probability(lm: QueryLm, a: string, b: string, word: string): number {
  const vocabulary = Math.max(1, lm.continuation.size);
  const unigram = ((lm.continuation.get(word) ?? 0) + 1) / (lm.continuationTotal + vocabulary);
  const level = (context: string, count: number, total: number) => {
    if (!total) return null;
    const followers = lm.followers.get(context)?.size ?? 0;
    return { first: Math.max(count - DISCOUNT, 0) / total, weight: (DISCOUNT * followers) / total };
  };
  const bi = level(b, lm.pairContinuation.get(`${b} ${word}`) ?? 0, lm.pairContexts.get(b) ?? 0);
  const pBi = bi ? bi.first + bi.weight * unigram : unigram;
  const tri = level(`${a} ${b}`, lm.tri.get(`${a} ${b} ${word}`) ?? 0, lm.contexts.get(`${a} ${b}`) ?? 0);
  return tri ? tri.first + tri.weight * pBi : pBi;
}

/** Per-word perplexity of `titles` under the model: lower is better. */
export function perplexity(lm: QueryLm, titles: readonly string[]): number {
  let logSum = 0;
  let n = 0;
  for (const title of titles) {
    const words = [START, START, ...tokens(title), END];
    for (let i = 2; i < words.length; i++) {
      logSum += Math.log(probability(lm, words[i - 2] ?? START, words[i - 1] ?? START, words[i] ?? END));
      n += 1;
    }
  }
  return n ? Math.exp(-logSum / n) : Infinity;
}

/** How many different people's titles hold `phrase` as consecutive words, counting no further than `enough`. */
export function phraseAskers(lm: QueryLm, phrase: readonly string[], enough = MIN_ASKERS): number {
  if (!phrase.length) return 0;
  // Start from the rarest word's titles: the fewest to check.
  const lists = phrase.map(w => lm.postings.get(w) ?? []);
  const rarest = lists.reduce((a, b) => (b.length < a.length ? b : a));
  const found = new Set<number>();
  for (const i of rarest) {
    const t = lm.titles[i] ?? [];
    for (let s = 0; s + phrase.length <= t.length; s++)
      if (phrase.every((w, k) => t[s + k] === w)) {
        found.add(lm.writers[i] ?? -1);
        break;
      }
    if (found.size >= enough) break;
  }
  return found.size;
}

/**
 * Up to `k` ways to finish what was typed: the last word completed if it is partial, then up to `extra` more words,
 * each step the likeliest word whose sequence passed the floor. Nothing below the floor is ever suggested.
 */
export function complete(lm: QueryLm, typed: string, k = 5, extra = 3): string[] {
  const words = tokens(typed);
  if (!words.length) return [];
  const partial = /\s$/.test(typed) ? '' : (words.pop() ?? '');
  const context = [START, START, ...words];
  const allowed = (a: string, b: string, c: string) =>
    (lm.askers.get(`${a} ${b} ${c}`)?.size ?? 0) >= MIN_ASKERS ||
    (a === START && (lm.askers.get(`${b} ${c}`)?.size ?? 0) >= MIN_ASKERS);
  const next = (ctx: string[], prefix: string) => {
    const a = ctx[ctx.length - 2] ?? START;
    const b = ctx[ctx.length - 1] ?? START;
    return [...(lm.followers.get(`${a} ${b}`) ?? [])]
      .filter(w => w !== END && w.startsWith(prefix) && allowed(a, b, w))
      .map(w => ({ w, p: probability(lm, a, b, w) }))
      .sort((x, y) => y.p - x.p || (x.w < y.w ? -1 : 1));
  };
  const out: string[] = [];
  for (const { w } of next(context, partial).slice(0, k)) {
    const phrase = [...context, w];
    for (let step = 0; step < extra; step++) {
      const best = next(phrase, '')[0];
      if (!best) break;
      phrase.push(best.w);
    }
    // The whole phrase must clear the floor, not only each three words of it: shorten it until it does, and drop
    // it if even the typed words plus one don't.
    const words2 = phrase.slice(2);
    while (words2.length > context.length - 1 && phraseAskers(lm, words2) < MIN_ASKERS) words2.pop();
    if (words2.length < context.length - 1) continue;
    const text = words2.join(' ');
    if (!out.includes(text)) out.push(text);
  }
  return out;
}
