# ADR 0035: Graphinity's own language model, for finishing search queries only

Date: 2026-11-04. Status: accepted at the owner's request to build a self-trained language model; off by default.

## Context

The report lists a self-trained language model as not built. The owner decided against generative LLMs (2026-10-26),
and CLAUDE.md forbids AI-written answers. A language model can still help without writing anything: finishing what
someone types into search, from wording people already used in public questions.

## Decision

- **The model:** word trigrams with interpolated Kneser-Ney smoothing (Chen & Goodman 1998), in
  `apps/api/src/ml/query-lm.ts`. No neural network, no downloaded weights, nothing to host.
- **Trained on public titles only:** the titles of questions anyone can see, by people who allow model training, at most 10,000 (a memory
  limit, measured), rebuilt hourly while the
  switch is on. Searches are never read, so nothing one person typed reaches another.
- **A floor:** a suggestion is shown only when its whole phrase, what was typed and what is added, was used by three or
  more people (questions were counted until 2026-12-02, and one account posting three times could pass); a longer one is shortened until it does. So one person's unusual wording (a name, a place) is never
  echoed, and no phrase nobody asked is made up from pieces of others (found by the independent review).
- **Off means gone:** while the switch is off the model is dropped, so turning it back on never serves wording from
  questions hidden in the meantime.
- **It completes, never writes:** the last word typed and up to three after it. No answers, no summaries.
- **Served:** `POST /search/complete { q }` behind the switch `query_completion` (off). A POST that nothing caches, so typing is
  never in an address. Wording hidden or withdrawn since the last hourly rebuild can be suggested until the next.

## Measured

On synthetic titles held out from training, perplexity is under half that of word frequency alone (the test asserts
it). Real titles are too few to measure yet.

## Not done

- **No screen:** the Search screen doesn't call it yet; that costs script budget, which is full.
- **The model is in memory:** each server instance builds its own; nothing is stored.

## Turning it on

`UPDATE app.feature_flags SET enabled = true WHERE name = 'query_completion';` Suggestions start within the hour, after
the first rebuild.
