// Re-run the LLM extraction over every message, with your own key.
// Usage: ANTHROPIC_API_KEY=... node scripts/run_llm.mjs [model] > my_run.json
// Then: node scripts/evaluate.mjs my_run.json
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "node:fs";
import { SCHEMA, systemPrompt, DEFAULT_MODEL, PROMPT_VERSION } from "../js/llm.js";

const world = JSON.parse(readFileSync(new URL("../data/world.json", import.meta.url)));
const model = process.argv[2] || DEFAULT_MODEL;
const client = new Anthropic();
const system = systemPrompt(world.network.nodes);
const out = [];
for (const m of world.messages) {
  const res = await client.messages.create({
    model, max_tokens: 4000, system,
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content: `Message:\n${m.text}` }],
  });
  if (res.stop_reason === "refusal") { console.error(m.id, "refused"); continue; }
  const text = res.content.find((b) => b.type === "text")?.text;
  out.push({ id: m.id, ...JSON.parse(text) });
  console.error(m.id, "ok");
}
console.log(JSON.stringify({ meta: { model, prompt_version: PROMPT_VERSION, how: "scripts/run_llm.mjs", date: new Date().toISOString() }, extractions: out }, null, 1));
