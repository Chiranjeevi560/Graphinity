// Graphinity's own query language model (ADR 0035): how well it predicts titles it never saw, that it suggests only
// phrasing three questions share, and the route: off by default, public titles only, hidden questions never.
import { beforeAll, describe, expect, it } from 'vitest';
import { complete, MIN_ASKERS, perplexity, phraseAskers, tokens, trainQueryLm } from '../src/ml/query-lm.ts';
import { createCompleter } from '../src/search/completion.ts';
import { startApp, type TestApp } from './helpers/app.ts';
import { must } from './helpers/must.ts';

const places = ['Goa', 'Pune', 'Delhi', 'Kochi', 'Jaipur', 'Mysore'];
const things = ['a laptop', 'a drone', 'two phones', 'a camera', 'gold coins'];
const titles = places.flatMap(p => [
  ...things.map(t => `Customs duty on ${t} at ${p} airport?`),
  `Which ferry goes to the islands from ${p} on Sundays?`,
  `How long does a tourist visa take in ${p}?`,
]);

describe('the model', () => {
  it('predicts unseen titles far better than word frequency alone', () => {
    const train = titles.filter((_, i) => i % 5 !== 0);
    const held = titles.filter((_, i) => i % 5 === 0);
    const lm = trainQueryLm(train);
    // Word frequency alone: what the model would be with no context.
    const counts = new Map<string, number>();
    for (const w of train.flatMap(t => [...tokens(t), '</s>'])) counts.set(w, (counts.get(w) ?? 0) + 1);
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const words = held.flatMap(t => [...tokens(t), '</s>']);
    const unigram = Math.exp(
      -words.reduce((s, w) => s + Math.log(((counts.get(w) ?? 0) + 1) / (total + counts.size)), 0) / words.length,
    );
    expect(perplexity(lm, held)).toBeLessThan(unigram / 2);
  });

  it('finishes a partial word and the phrase after it, from phrasing many questions share', () => {
    const lm = trainQueryLm(titles);
    // Five things are equally likely after "on"; ties go alphabetically.
    expect(complete(lm, 'customs du')[0]).toMatch(/^customs duty on (a|two|gold) /);
    expect(complete(lm, 'which fe')[0]).toMatch(/^which ferry goes to the/);
    expect(complete(lm, '   ')).toEqual([]);
  });

  it('holds the floor for the whole phrase, not only for each three words of it', () => {
    // "alpha beta gamma" is in three titles and "beta gamma delta" in three others, but no title says
    // "alpha beta gamma delta": suggesting it would make up a phrase nobody asked.
    const lm = trainQueryLm([
      'alpha beta gamma one',
      'alpha beta gamma two',
      'alpha beta gamma three',
      'zeta beta gamma delta',
      'eta beta gamma delta',
      'theta beta gamma delta',
    ]);
    const got = complete(lm, 'alpha be');
    expect(got[0]).toBe('alpha beta gamma');
    expect(got.join(' ')).not.toContain('delta');
    expect(phraseAskers(lm, ['alpha', 'beta', 'gamma', 'delta'])).toBe(0);
    expect(phraseAskers(lm, ['beta', 'gamma', 'delta'])).toBe(3);
    expect(phraseAskers(lm, [])).toBe(0);
  });

  it('forgets its model when switched off, so nothing stale is served later', async () => {
    const c = createCompleter(h.t.database);
    await c.refresh();
    c.clear();
    expect(c.complete('which')).toEqual([]);
  });

  it('reads words the way people type them, and copes with what it never saw', () => {
    expect(tokens('Customs DUTY, on a “drone”?! ')).toEqual(['customs', 'duty', 'on', 'a', 'drone']);
    const lm = trainQueryLm(titles);
    // A trailing space means the word is finished: suggest what comes next.
    expect(complete(lm, 'customs duty ')[0]).toMatch(/^customs duty on /);
    expect(complete(lm, 'zzz qqq')).toEqual([]);
    expect(perplexity(lm, [])).toBe(Infinity);
    // Unseen words still get a small, positive probability.
    expect(perplexity(lm, ['Totally unseen words here'])).toBeGreaterThan(1);
    // A model trained on nothing has nothing to prefer: every word is certain, and nothing is suggested.
    expect(perplexity(trainQueryLm([]), ['anything'])).toBe(1);
    expect(complete(trainQueryLm([]), 'any')).toEqual([]);
  });

  it('never suggests wording fewer than three questions used', () => {
    const rare = ['Is my neighbour Ravi Kumar allowed to park here?', 'Is my neighbour Ravi Kumar a dentist?'];
    const lm = trainQueryLm([...titles, ...rare]);
    expect(complete(lm, 'is my nei')).toEqual([]);
    const thrice = trainQueryLm([...titles, ...rare, 'Is my neighbour Ravi Kumar moving away?']);
    expect(MIN_ASKERS).toBe(3);
    expect(complete(thrice, 'is my nei')[0]).toMatch(/^is my neighbour ravi kumar/);
  });
});

let h: TestApp;
let on = false;
const completer = { current: null as ReturnType<typeof createCompleter> | null };

beforeAll(async () => {
  h = await startApp(() => Date.now(), {
    completionEnabled: () => on,
    completer: {
      refresh: () => must(completer.current).refresh(),
      clear: () => {
        must(completer.current).clear();
      },
      complete: q => must(completer.current).complete(q),
    },
  });
  completer.current = createCompleter(h.t.database);
  return h.close;
});

describe('GET /search/complete', () => {
  it('is off by default', async () => {
    const res = await h.call('POST', '/search/complete', undefined, { q: 'customs' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'completion_off' });
  });

  it('suggests from visible questions only, and refuses odd input', async () => {
    const askers: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const id = (await h.person()).id;
      askers.push(id);
      await h.t.owner.query('BEGIN');
      await h.t.owner.query(
        "INSERT INTO app.profiles (id, handle, country, adult_confirmed_at) VALUES ($1, $2, 'IN', now())",
        [id, `lm.asker${String(n)}`],
      );
      await h.t.owner.query("INSERT INTO app.profile_fields (profile_id, field) VALUES ($1, 'travel')", [id]);
      await h.t.owner.query('COMMIT');
      // An established account: new ones may post only three questions on their first day.
      await h.t.owner.query("UPDATE app.profiles SET created_at = now() - interval '60 days' WHERE id = $1", [id]);
      // The fourth says no to training.
      await h.t.owner.query(
        `INSERT INTO app.user_consent_settings (user_id, category, enabled, policy_version)
         SELECT $1, 'model_training', $2, policy_version FROM app.consent_categories WHERE name = 'model_training'`,
        [id, n !== 4],
      );
    }
    const asker = must(askers[0]);
    const ask = (who: string, title: string) =>
      h.t.owner.query("INSERT INTO app.questions (asker_id, field, title) VALUES ($1, 'travel', $2)", [who, title]);
    // One account, three titles with the same accusation: never anyone's suggestion.
    for (const p of ['court', 'bank', 'shop']) await ask(asker, `Who says Ravi Example cheated at the ${p}?`);
    // Two who allow training and one who doesn't: two, so under the floor.
    for (const who of [askers[0], askers[1], askers[3]])
      await ask(must(who), 'Where can penguins be seen near Cape Town?');
    for (const [i, p] of ['Goa', 'Pune', 'Delhi'].entries())
      await ask(must(askers[i]), `Which ferry goes to the islands from ${p}?`);
    // Three more, all hidden by moderators: their words must never come back.
    for (const p of ['Goa', 'Pune', 'Delhi']) {
      const id = must(
        (
          await h.t.owner.query<{ id: string }>(
            "INSERT INTO app.questions (asker_id, field, title) VALUES ($1, 'travel', $2) RETURNING id::text",
            [asker, `Which forger makes fake passports in ${p}?`],
          )
        ).rows[0],
      ).id;
      await h.t.owner.query("INSERT INTO app.decisions (question_id, decision) VALUES ($1, 'remove')", [id]);
    }
    on = true;
    try {
      expect(await must(completer.current).refresh()).toBe(8);
      const ok = await h.call('POST', '/search/complete', undefined, { q: 'which f' });
      expect(ok.statusCode).toBe(200);
      const { suggestions } = ok.json<{ suggestions: string[] }>();
      expect(suggestions[0]).toBe('which ferry goes to the');
      expect(suggestions.join(' ')).not.toMatch(/forger|passport/);
      const none = async (q: string) =>
        (await h.call('POST', '/search/complete', undefined, { q })).json<{ suggestions: string[] }>().suggestions;
      expect(await none('who says ra')).toEqual([]);
      expect(await none('where can pen')).toEqual([]);
      expect(ok.headers['cache-control']).toBe('no-store');
      // Never in an address.
      expect((await h.call('GET', '/search/complete?q=which')).statusCode).toBe(404);
      expect((await h.call('POST', '/search/complete', undefined, {})).statusCode).toBe(400);
      expect((await h.call('POST', '/search/complete', undefined, { q: 'a'.repeat(151) })).statusCode).toBe(400);
    } finally {
      on = false;
    }
  });
});
