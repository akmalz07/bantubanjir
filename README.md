# BantuBanjir

**A flood relief planner built for Kelantan and Terengganu dialect requests.** It reads messy relief requests with an LLM, merges duplicate reports, ranks them by urgency, and plans stock, vehicles and routes for a person to approve.

**Live demo: https://akmalz07.github.io/bantubanjir/**

> **Simulated data only.** Every sender, kampung, head count and the flood itself are invented. District towns are real but positions and road times are rough. There is no real dispatch and nothing is sent anywhere. A person approves every plan.

## Why

Flood relief often fails on coordination. Some families get the same aid three times while others are missed, and requests written in Kelantan or Terengganu dialect can be misread by tools built for standard Malay. BantuBanjir is a working demo of one way to fix that: an LLM to read the messages, and an optimiser to decide who gets what, on which vehicle, by which road.

I found no existing relief system that handles Kelantan or Terengganu dialect. Systems such as SOSync and ReliefNet (India) already pair LLM extraction with triage and approval, and ResQConnect (Sri Lanka) pairs an LLM with vehicle routing, so the new part here is the dialect and the Malaysian setting, not the pipeline itself.

## What the demo does

| Feature | Where |
|---|---|
| **LLM extraction.** Each message becomes a record: standard Malay meaning, place, head count, who is vulnerable, needs, urgency, and the dialect words that were translated. | Inbox tab |
| **Duplicate detection.** Reports of the same family from a relative, a neighbour and an official are merged into one incident. Later messages that add a need, a new head count or higher urgency are kept as updates. Other families in the same kampung are kept apart. | Plan and Inbox tabs |
| **Urgency ranking.** Life-threatening cases go first, then by urgency and who is vulnerable. | Plan tab |
| **Optimiser.** Hands out scarce stock in priority order from the nearest depot that has it, then assigns each delivery to the vehicle that can get there soonest. Panel vans need open roads; 4×4s and lorries can use shallow-flooded ones; closed roads need a boat. | Plan tab, map and routes |
| **Human approval and the emergency flag.** A person approves or holds each route and ticks off every rescue and medical referral before the plan can be approved. Any incident can be flagged as an emergency, which moves it to the top and re-plans. | Plan tab |
| **Loghat Mode.** Paste a dialect request and see its standard Malay meaning, the extracted details, and where it lands in today's plan, including whether it matches an earlier report. | Loghat Mode tab |
| **Chaos Button.** One random problem: a road floods or closes, a vehicle breaks down, a depot loses stock, the spare van returns, or a new message arrives. The plan is rebuilt and the changes are listed. | Top bar |

Rescues, specialist medicine, places with no road in, and messages with no location are never routed. They go to a list for a person to handle.

## Results

On the 50 labelled messages, using the saved Claude run (`node scripts/evaluate.mjs`):

| Tracker target | Goal | Result |
|---|---|---|
| Key details correct on dialect requests (place, people, needs, urgency) | ≥ 85% | **94.1%** (38 messages) |
| Duplicates caught | ≥ 85% | **15 of 15 pairs**, 0 wrong merges, 0 of 31 hard negatives merged |
| Life-threatening cases ranked low | 0 | **0** (all 9 such incidents are in the top 9) |
| Shorter delivery time than first come, first served | shorter | **394 vs 505 min** urgency-weighted average wait |

Against first come, first served with the same vehicles, stock and roads, BantuBanjir reaches 12 of 15 critical and high incidents today (against 10), sends nothing twice to the same family (against 22 duplicate items), and drives 16 stops instead of 21.

Taking the pieces apart shows where the gain comes from. Ranking by urgency *without* merging duplicates does no better than first come, first served (504 min weighted wait, 9 of 15 urgent incidents reached, 45 items sent twice), because an urgent family reported three times takes three places near the top. Merging and ranking together is what helps.

An offline word list with keyword rules, with no LLM, scores 87.5% on the dialect messages, against 94.1% for Claude.

### Read these numbers with care

- **The dialect messages have not been checked by a native speaker yet.** `data/dialect_review.csv` is ready for a reviewer.
- **There is no held-out test set.** The duplicate rules and the offline word list were written while looking at these same 50 messages, so the duplicate score in particular is optimistic.
- **The saved run is not an API run.** Claude (Opus 5.5) filled in the 50 records inside a Claude Code session, reading only each message and the place list and following the same rules as the prompt in `js/llm.js`. The same model family helped write the dataset. `scripts/run_llm.mjs` re-runs the extraction through the API so the numbers can be checked with a different model.
- Most extraction misses are needs the labels add by implication, such as drinking water for a family that is cut off, when the message did not ask for it.
- The plan is one planning round at 12:45 with all messages known. An incident not reached today counts as waiting until 08:00 the next morning.

## How the LLM is used safely

The demo is a static site, so there is no server to hide an API key on. Instead:

- **No key is needed to use the demo.** The 50 inbox messages use the saved Claude run in `data/llm_extractions.json`. New messages typed into Loghat Mode are read by an offline word list (`js/offline.js`).
- **Live Claude is optional and uses the visitor's own key.** In Loghat Mode, a visitor can paste their own Anthropic API key. The page then calls the Claude API directly from their browser. The key is kept in that tab's memory only: it is not saved, not logged, and not sent anywhere except `api.anthropic.com`. No key is stored in this repository.
- The model's answer is constrained to a JSON schema (`SCHEMA` in `js/llm.js`), so a malformed reply cannot break the planner. If the live call fails, the page falls back to the offline reading and says so.

### LLM alone vs LLM plus optimiser

The tracker asks for a test of the LLM planning everything on its own. `scripts/run_llm_planner.mjs` gives Claude the raw messages, stock, vehicles and road table, asks for the whole plan, then replays that plan on the real roads, stock and shifts (`executePlan` in `js/engine.js`), lists every rule it breaks (wrong road for a van, stock it doesn't have, over capacity, back after the shift), and scores it the same way as the optimiser. **It has not been run yet**, because it needs an API key.

## Run it locally

No build step. Any static file server works:

```bash
python3 -m http.server 8000
# open http://localhost:8000
```

Score a run against the labels (Node 18 or later):

```bash
node scripts/evaluate.mjs                 # the saved Claude run
node scripts/evaluate.mjs my_run.json     # any other run
```

Re-run the extraction through the API, or test the LLM planning alone, with your own key (neither has been run yet; each costs a little):

```bash
npm install @anthropic-ai/sdk
ANTHROPIC_API_KEY=... node scripts/run_llm.mjs claude-opus-5-5 > my_run.json
node scripts/evaluate.mjs my_run.json
ANTHROPIC_API_KEY=... node scripts/run_llm_planner.mjs
```

## How it works

```
messages ──LLM──▶ records ──▶ duplicate merge ──▶ incidents ──▶ ranking
                                                            │
                         hand-offs for a person ◀───────────┤ rescues, specialist medicine,
                                                            │ no road in, no location
                                                            ▼
                     stock allocation (priority order, nearest depot with stock)
                                                            ▼
                     vehicle routing (soonest arrival, road flooding, capacity, shift end)
                                                            ▼
                               a person approves each route ──▶ plan approved (nothing sent)
```

- **Duplicate merge** (`pairScore` in `js/engine.js`): two messages can only match if they resolve to the same place. Then evidence is added up: matching head count, the same specific situation (on a roof, in labour, on dialysis), the same site (a surau, a relief centre, a hostel), the same vulnerable people, and shared needs. A different situation, site or head count counts against a match.
- **Ranking** (`priorityScore`): urgency level, plus a bonus for risk to life and for babies, pregnant women, disabled, chronically ill and elderly people, plus a little for group size. A person's emergency flag outranks everything.
- **Routing**: shortest paths are worked out separately for panel vans (open roads only) and high-clearance vehicles (open and shallow-flooded roads). Each delivery goes to the vehicle that can reach it soonest, either by carrying on with its current trip or by going to load at the right depot. It is a priority-first greedy method: fast and easy to explain, but not guaranteed to find the best possible routes.

## Files

| Path | What |
|---|---|
| `index.html`, `css/`, `js/app.js` | The web page |
| `js/engine.js` | Duplicate detection, ranking, stock allocation and routing (runs in the browser and in Node) |
| `js/evaluate.js` | Scores a run against the labels and the tracker targets |
| `js/llm.js` | The extraction prompt, the JSON schema and the browser API call |
| `js/offline.js` | The offline word list and keyword rules |
| `data/world.json` | The 50 messages, the road network, stock and vehicles |
| `data/labels.json` | Hand labels for every message (used only for scoring) |
| `data/llm_extractions.json` | The saved Claude run |
| `data/dialect_review.csv` | Sheet for a native speaker to check the dialect messages |
| `scripts/` | Evaluation and re-run scripts |

## Scope

Simulated text requests only. No rescue dispatch, no real victim data, no automatic sending. A person approves every plan.

## Next steps

- Native speaker review of the dialect messages, then re-score.
- A fresh, held-out set of messages to test the duplicate rules honestly.
- Re-plan as messages arrive instead of one round.
- Run `scripts/run_llm_planner.mjs` to compare the LLM alone against the LLM plus the optimiser.
- Record a short demo video.
