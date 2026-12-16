// Tracker stage 4: "Test the LLM alone against the LLM plus optimiser".
// Gives Claude the raw messages, stock, vehicles and road table, asks it for the whole plan on its own,
// then replays that plan on the real roads, stock and shifts and scores it like the optimiser's plan.
// Usage: npm install @anthropic-ai/sdk && ANTHROPIC_API_KEY=... node scripts/run_llm_planner.mjs [model]
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { plan, executePlan, scorePlan, PLAN_START } from "../js/engine.js";
import { truthMaps } from "../js/evaluate.js";
import { DEFAULT_MODEL } from "../js/llm.js";

const read = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const world = read("../data/world.json");
const labels = read("../data/labels.json");
const exts = Object.fromEntries(read("../data/llm_extractions.json").extractions.map((e) => [e.id, e]));
const model = process.argv[2] || DEFAULT_MODEL;

const ITEMS = { type: "array", items: { type: "object", additionalProperties: false, required: ["item", "quantity"], properties: { item: { type: "string", enum: world.items.map((i) => i.item_id) }, quantity: { type: "integer" } } } };
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["routes", "handoffs"],
  properties: {
    routes: { type: "array", items: { type: "object", additionalProperties: false, required: ["vehicle_id", "trips"], properties: {
      vehicle_id: { type: "string" },
      trips: { type: "array", items: { type: "object", additionalProperties: false, required: ["load_at", "stops"], properties: {
        load_at: { type: "string" },
        stops: { type: "array", items: { type: "object", additionalProperties: false, required: ["message_ids", "node_id", "items"], properties: {
          message_ids: { type: "array", items: { type: "string" } }, node_id: { type: "string" }, items: ITEMS } } } } } } } } },
    handoffs: { type: "array", items: { type: "object", additionalProperties: false, required: ["message_ids", "reason"], properties: { message_ids: { type: "array", items: { type: "string" } }, reason: { type: "string" } } } },
  },
};

const prompt = `You are planning flood relief deliveries for one round starting at ${PLAN_START}. All data is simulated.
Plan which vehicle carries what, from which depot, to whom, in what order. Serve the most urgent first. Several messages may report the same family: serve each family once. Messages about danger to life, or needing medicine no kit carries, go in handoffs for a person, not on a vehicle.
Rules: panel vans use only "open" roads; 4×4s and lorries can also use "flooded_shallow" roads; "closed" roads are boat only. A vehicle can load at any depot. Loading takes 20 minutes and each stop 15. Each vehicle must be back at its home depot by the end of its shift. Respect vehicle capacity (kg and litres) and depot stock.
Default amounts: 1 food pack, 1 water bottle, 1 blanket, 1 clothing pack per person; 1 hygiene kit, 1 medical kit, 1 candle set per 5 people; 1 formula tin and 1 diaper pack per baby.

Messages:
${world.messages.map((m) => `${m.id} ${m.received_at.slice(11, 16)}: ${m.text}`).join("\n")}

Places (node_id, name, district): ${world.network.nodes.map((n) => `${n.node_id} ${n.name}`).join("; ")}
Roads (from, to, status, minutes): ${world.network.edges.map((e) => `${e.from}-${e.to} ${e.status} ${e.current_minutes || "-"}`).join("; ")}
Items (id, kg, litres): ${world.items.map((i) => `${i.item_id} ${i.weight_kg} ${i.volume_l}`).join("; ")}
Stock: ${JSON.stringify(world.stock)}
Vehicles: ${world.vehicles.map((v) => `${v.vehicle_id} ${v.type} home ${v.depot_id} ${v.capacity_kg}kg ${v.capacity_l}L high_clearance=${v.high_clearance} ${v.available_from}-${v.available_to} ${v.status}`).join("; ")}`;

const client = new Anthropic();
const stream = client.messages.stream({ model, max_tokens: 32000, output_config: { effort: "high", format: { type: "json_schema", schema: SCHEMA } }, messages: [{ role: "user", content: prompt }] });
const res = await stream.finalMessage();
if (res.stop_reason === "refusal") throw new Error("Model declined");
const raw = JSON.parse(res.content.find((b) => b.type === "text").text);
for (const r of raw.routes) for (const t of r.trips) for (const s of t.stops) s.items = Object.fromEntries(s.items.map((x) => [x.item, x.quantity]));
writeFileSync(new URL("../data/llm_alone_plan.json", import.meta.url), JSON.stringify({ model, date: new Date().toISOString(), plan: raw }, null, 1));

const { incidentOf, labelUrgency } = truthMaps(labels);
const alone = executePlan(world, exts, raw);
const both = plan(world, exts, { mode: "smart" });
console.log("LLM alone:", scorePlan(alone, incidentOf, labelUrgency));
console.log("Rule breaks in the LLM-alone plan:", alone.violations.length, alone.violations.slice(0, 20));
console.log("LLM + optimiser:", scorePlan(both, incidentOf, labelUrgency));
