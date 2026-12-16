# Scripts

- `evaluate.mjs`: scores a set of extractions against `data/labels.json` and prints the four tracker targets.
  `node scripts/evaluate.mjs` uses the saved Claude run. Pass another file to score it: `node scripts/evaluate.mjs my_run.json`. Add `--write` to save `data/eval_results.json`.
- `run_llm.mjs`: runs live extraction over all 50 messages with your own API key and writes a new run file you can score.
- `run_llm_planner.mjs`: asks Claude to plan everything alone, replays the plan on the real roads, stock and shifts, and scores it against the optimiser.
