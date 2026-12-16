// Live extraction with Claude, called straight from the visitor's browser with their own key.
// The key is kept in memory on this page only: it is never stored, logged, or sent anywhere but api.anthropic.com.

export const DEFAULT_MODEL = "claude-opus-5-5";
export const PROMPT_VERSION = "v1";

const VULN = { type: "object", additionalProperties: false, required: ["elderly", "infants", "children", "pregnant", "disabled", "chronic_ill"],
  properties: Object.fromEntries(["elderly", "infants", "children", "pregnant", "disabled", "chronic_ill"].map((k) => [k, { type: "integer" }])) };

export const SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["standard_malay", "location", "site", "situation", "people_total", "people_stated", "vulnerable", "needs", "explicit_quantities", "urgency", "life_threatening", "urgency_reason", "dialect_terms", "ambiguities"],
  properties: {
    standard_malay: { type: "string" },
    location: { type: "object", additionalProperties: false, required: ["node_id", "place", "district", "landmark"],
      properties: { node_id: { type: ["string", "null"] }, place: { type: ["string", "null"] }, district: { type: ["string", "null"] }, landmark: { type: ["string", "null"] } } },
    site: { type: "string", enum: ["house", "relief_centre", "surau", "mosque", "community_hall", "hostel", "village", "vehicle"] },
    situation: { type: "string", enum: ["none", "on_roof", "labour", "dialysis", "bedridden", "wheelchair_alone", "chest_deep", "trapped_vehicle", "unreachable", "sick_child", "infant_no_milk"] },
    people_total: { type: "integer" },
    people_stated: { type: "boolean" },
    vulnerable: VULN,
    needs: { type: "array", items: { type: "string", enum: ["food_pack", "water_5l", "baby_milk", "diapers", "blanket", "clothing_pack", "sleeping_mat", "hygiene_kit", "medical_kit", "candle_torch", "rescue_referral", "special_medical"] } },
    explicit_quantities: { type: "array", items: { type: "object", additionalProperties: false, required: ["item", "quantity"], properties: { item: { type: "string" }, quantity: { type: "integer" } } } },
    urgency: { type: "string", enum: ["critical", "high", "medium", "low"] },
    life_threatening: { type: "boolean" },
    urgency_reason: { type: "string" },
    dialect_terms: { type: "array", items: { type: "object", additionalProperties: false, required: ["dialect", "standard"], properties: { dialect: { type: "string" }, standard: { type: "string" } } } },
    ambiguities: { type: "array", items: { type: "string" } },
  },
};

export function systemPrompt(nodes) {
  const places = nodes.filter((n) => n.type !== "depot").map((n) => `${n.node_id}: ${n.name}, ${n.district}, ${n.state}`).join("\n");
  return `You read flood relief requests from Kelantan and Terengganu, Malaysia. Many are written in Kelantan or Terengganu dialect (loghat), some in standard Malay or mixed with English. Turn each message into one structured record for a relief coordinator. All data in this demo is simulated.

Rules:
- standard_malay: what the message means in standard Malay, keeping every fact.
- location.node_id: the id from the place list below, or null if the message names no place you can match. Never guess a place from a landmark alone ("dekat masjid" is not a place).
- site: where the people are. Use relief_centre for a PPS, village when the whole kampung is reported, vehicle for someone trapped in a car.
- situation: the specific danger, if any. Use infant_no_milk when a baby has run out of formula. Otherwise none.
- people_total: the head count. If it is not stated, give the smallest number the message implies and set people_stated to false. "20 lebih" means 20.
- vulnerable: counts of each group the message mentions. A mention without a number counts as 1.
- needs: item ids from the list. rescue_referral for any danger to life (someone on a roof, in labour, trapped, unable to move with water rising, unreachable and at risk, a sick child who cannot be taken out). special_medical for insulin, dialysis or other medicine no relief kit carries. medical_kit covers fever, cough, diarrhoea, blood pressure top-ups. hygiene_kit covers sanitary pads and mosquito coils. Leave needs empty if none is asked for.
- explicit_quantities: only numbers the message states for an item (for example "perlu 30 helai" selimut).
- urgency: critical when life is at risk; high when water is in the house at waist height or above, food or water has run out, a baby or medicine has run out, or people are cut off; medium for shortages at a shelter or rising water; low when people say they are coping.
- dialect_terms: the dialect words you translated, each with its standard Malay.
- ambiguities: anything you had to guess, in one short line each.

Places:
${places}`;
}

export async function extractLive(text, nodes, apiKey, model = DEFAULT_MODEL) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2026-10-21",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model,
      max_tokens: 4000,
      system: systemPrompt(nodes),
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: `Message:\n${text}` }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message || `HTTP ${res.status}`);
  if (body.stop_reason === "refusal") throw new Error("The model declined this message.");
  const block = (body.content || []).find((b) => b.type === "text");
  if (!block) throw new Error("No text in the response.");
  return JSON.parse(block.text);
}
