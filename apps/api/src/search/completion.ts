// Finishing what someone types into search (ADR 0035): Graphinity's own trigram model (ml/query-lm.ts), rebuilt
// hourly from the titles of questions anyone can see, by people who allow model training. Searches themselves are never read, so what one person typed
// can't be suggested to another; only phrasing three or more people used is.
import type { Database } from '../db.ts';
import { complete, trainQueryLm, type QueryLm } from '../ml/query-lm.ts';

/** Measured: 50,000 titles took 117 MB of heap, two at once ended a 512 MB server; 10,000 take 35 MB and 0.3 s. */
const MAX_TITLES = 10_000;

export interface Completer {
  refresh(): Promise<number>;
  /** Drops the model: while suggestions are off, nothing stale (from questions hidden since) waits to be served. */
  clear(): void;
  complete(typed: string): string[];
}

export function createCompleter(db: Pick<Database, 'asSystem'>): Completer {
  let model: QueryLm | null = null;
  return {
    async refresh() {
      const { rows } = await db.asSystem(q =>
        q.query<{ title: string; asker: string }>(
          `SELECT q.title, q.asker_id::text AS asker FROM app.questions q
           JOIN app.user_consent_settings s ON s.user_id = q.asker_id AND s.category = 'model_training' AND s.enabled
           WHERE NOT app.is_question_hidden(q.id) ORDER BY q.id DESC LIMIT ${String(MAX_TITLES)}`,
        ),
      );
      // The old model goes first, so two are never in memory.
      model = null;
      model = trainQueryLm(
        rows.map(r => r.title),
        rows.map(r => r.asker),
      );
      return rows.length;
    },
    clear() {
      model = null;
    },
    complete: typed => (model ? complete(model, typed) : []),
  };
}
