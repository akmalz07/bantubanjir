// Usage: node scripts/evaluate.mjs [extractions.json]
// Scores a set of extractions against the labels and prints the tracker targets.
import { readFileSync, writeFileSync } from "node:fs";
import { fullReport } from "../js/evaluate.js";

const world = JSON.parse(readFileSync(new URL("../data/world.json", import.meta.url)));
const labels = JSON.parse(readFileSync(new URL("../data/labels.json", import.meta.url)));
const file = process.argv.slice(2).find((a) => !a.startsWith("--")) || new URL("../data/llm_extractions.json", import.meta.url);
const run = JSON.parse(readFileSync(file));
const exts = Object.fromEntries(run.extractions.map((e) => [e.id, e]));

const r = fullReport(world, labels, exts);
const pct = (x) => (x == null ? "n/a" : (x * 100).toFixed(1) + "%");
console.log("Extraction (place, people, needs, urgency):");
for (const k of ["dialect", "standard", "mixed_english", "all"]) {
  const s = r.extraction[k];
  console.log(`  ${k.padEnd(14)} n=${String(s.n).padStart(2)} overall ${pct(s.overall)}  place ${pct(s.place)}  people ${pct(s.people)}  needs ${pct(s.needs)}  urgency ${pct(s.urgency)}`);
}
const wrong = r.extraction.rows.filter((x) => !(x.place && x.people && x.needs && x.urgency));
console.log("  misses:", wrong.map((x) => `${x.id}[${["place", "people", "needs", "urgency"].filter((f) => !x[f]).join(",")}]`).join(" "));
console.log(`Duplicates: caught ${r.dup.caught}/${r.dup.true_pairs} (${pct(r.dup.recall)}), precision ${pct(r.dup.precision)}, hard negatives merged ${r.dup.hard_negatives_merged.length}/${r.dup.hard_negative_pairs}`);
console.log("  missed:", r.dup.missed.join(" "), " false:", r.dup.false_pairs.join(" "));
console.log(`Life-threatening: ${r.life.messages} messages, ${r.life.incidents} incidents, ranked low: ${r.life.ranked_low.length}, worst rank ${r.life.worst_rank}`);
console.log("FCFS vs smart:", JSON.stringify(r.cmp, null, 1));
console.log("\nTargets:");
for (const t of r.targets) console.log(`  ${t.pass ? "PASS" : "FAIL"}  ${t.name}: ${t.fmt === "pct" ? pct(t.value) : t.value} (target ${t.target})`);
if (process.argv.includes("--write")) writeFileSync(new URL("../data/eval_results.json", import.meta.url), JSON.stringify(r, null, 1));
