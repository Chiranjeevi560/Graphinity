# Security audit report

Covers the charter run on branch `change/20261025-own-learning-platform`. **Passing these reviews doesn't make Graphinity unhackable.** Each round found real problems in code that had already passed tests, so more may exist.

## How it was done

| Round | Who | Scope | Outcome |
|---|---|---|---|
| First review | Six independent reviewers | The whole charter build | Findings fixed with attack tests, in commits recorded in `project report.md` |
| Three re-audits | Independent reviewers | Each round's fixes | Each smaller than the last |
| Fourth review | One independent reviewer | Everything from `f965e92`, including the second pass | 14 findings: 2 high, 5 medium, 7 low |
| Fifth review | One independent reviewer, across the 12 roles in the checklist | The fourth review's fixes | No critical or high. 10 of the 14 closed, 4 partly, and 8 new low or informational points, one of which is medium once the push is on |

The later reviews were one reviewer working through several roles, not 12 separate people. Reviews read the code and ran what they could locally. None touched production.

## Fourth review: findings and fixes

| Severity | Finding | Fix |
|---|---|---|
| High | The partner push would send health, immigration and legal topics | Those topics are excluded, with a test |
| High | The push relied on a consent that described something else | Its own consent, `ads_partner_cohorts` (migration 0065), also requiring personalized ads |
| Medium | One id per month let a partner join lists into a profile | Ids differ per partner, topic and day |
| Medium | One search met "high intent" | A decayed score of 5 |
| Medium | Experiments enrolled people without consent, in everything, on a GET | Read-only GET, enrolment by name, deletion on withdrawal (0066) |
| Medium | Cost per person summed mismatched periods | One finished month on both sides |
| Medium | Lifetime value counted cohorts wrongly | Weeks with nobody active count. The figure is still labelled rough |
| Low | Memory preference could outlive withdrawal | Takes the consent lock |
| Low | New search route used rare journeys another route hides | The same floor of 5 steps |
| Low | Experiment covariate and outcome were invalid | Fixed window, refreshed hourly |
| Low | Diversified searches logged as the plain ranker | Logged with their arm |
| Low | A vector failure broke search | Falls back to plain order |
| Low | The moderator queue could wrongly say "None waiting" | Steps back a page |
| Low | Failed pushes were invisible to the owner | Shown on the owner page |

## Fifth review: findings and fixes

| Severity | Finding | Fix |
|---|---|---|
| Medium once on | List order linked ids across days | Ids are sorted before sending |
| Low to medium | An experiment row could outlive a withdrawal in a race | Enrolling holds the consent row (0068) |
| Low | `created_at` stood in for an experiment's start | `started_at`, stamped on running (0068) |
| Low | Cost per person could still read high | Finished months only, and every cohort's size |
| Low | Silent vector failure dulled the experiment | Logged |
| Low | The purity rule skipped one file | That file gets both rule sets |
| Low | Wording cut from the owner form without saying so | Restored |
| Information | The forecast route lacked 90 days, and `port` was dropped from claims | Both returned |

## Sixth review (2026-12-02): three independent reviewers of PR 25

Access and database; privacy, money and statistics; infrastructure, frontend and reliability. Each worked alone. No critical finding.
Everything below was checked against the code, then fixed with a test, in migration 0074 and the same commit.

| Found | Severity | Now |
|---|---|---|
| Nothing outside the API noticed it was down, for weeks | High | `uptime.yml` checks from GitHub twice a day |
| An unreachable database ended the process, over and over | High | It waits, answering 503 at once; only an unsafe login exits. Render still restarts it every minute of a long outage, and each start tries again |
| Nightly backups would have been downloadable from a public repository | High | The workflow runs only while private; local backups documented |
| The documented recovery command couldn't read the backups | High | `db-restore.mjs --decrypt-to`, tried with a wrong passphrase and a changed file |
| Search suggestions trained on people who hadn't agreed (off) | High | Only `model_training` consent |
| One account could put its phrase into everyone's suggestions (off) | Medium | Three different people, not three questions |
| Typed text in an address and shared caches (off) | Medium | A POST nothing caches |
| Shadow numbers silenced the daily evaluations; scored people who declined | Medium | Counted apart; consenting people, over ten results |
| Evaluations blocked the main thread for seconds | Medium | On a worker, with a time limit |
| The suggestion model could end a 512 MB server (off) | Medium | 10,000 titles, one model in memory |
| Rollout alerts were dropped by the service worker | Medium | Accepted; a test shares the keys |
| A failure after a job could end the process | Medium | Caught |
| Affiliate measuring ignored GPC at "Accept all", the named shop, and 13 months; tokens unbounded; a program couldn't be stopped (off) | Medium | All in the database too |
| Payments: suspended or blocked could be charged; test keys counted as money; deletion didn't unlink; unlimited open links (off) | Low to medium | Refused, refused, unlinked, five |
| The language model's back-off wasn't Kneser-Ney | Low | Continuation counts |

Not fixed, on purpose: hidden wording can be suggested until the next hourly rebuild; old unpaid payment records are kept. Keep-awake uses 744
of Render's 750 free hours in a 31-day month, so a second service or overlapping deploys can suspend the API: the owner's setting.

### Re-audit of those fixes

A fresh reviewer read only the fix commit: nothing critical or high, two medium and nine low. Fixed: the false claim above, the backup
workflow reading a field scheduled runs don't have, preflight during a wait, a dead connection hanging the wait, early SIGTERM, the
two-owners and late-link races, a daily payment cap, decrypting through an existing file. Accepted: the click-token cap is shared by a
link's readers; a program's old signed report could count again after 13 months; a deleted business's open Razorpay link isn't cancelled.
These last fixes were tested but not reviewed again.

## Scanners

CodeQL reports three alerts I judge false positives, on the sign-in hook and the local sign-in stand-in, with reasons in the pull request. They need the owner's dismissal. Semgrep's one finding was a real, if unexploitable, gap, and is fixed. Dependency scanning skips one medium advisory until 2026-11-15, as exception E2.

## Still open

- The partner push can't see a browser's GPC signal. It's off, and that must be solved before it's on.
- Its consent wording promises partners delete within 30 days, which needs a real contract and a lawyer.
- Partners get no removal signal: this relies on ids being useless the next day.
- A schema owner could rewrite the audit log: it's unkeyed. See `SECURITY.md`.
- Step-up sign-in is off until the owner turns it on. Passkeys aren't built.
- Nothing has been tested against production.
