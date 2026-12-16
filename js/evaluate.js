// Scores a set of extractions against the hand labels, using the four tracker targets.
import { plan, scorePlan, normalizeExtraction, URGENCY_LEVEL, NON_STOCK } from "./engine.js";

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const DIALECT = ["kelantan", "terengganu"];

export function evaluateExtraction(labels, exts) {
  const fields = ["place", "people", "needs", "urgency"];
  const buckets = { dialect: [], standard: [], mixed_english: [] };
  const rows = [];
  for (const L of labels) {
    const e = exts[L.id] && normalizeExtraction(exts[L.id]);
    if (!e) continue;
    const r = {
      id: L.id, variety: L.variety,
      place: (e.location.node_id || null) === (L.location.node_id || null),
      people: Number(e.people_total || 0) === Number(L.people_total || 0) || (!L.people_stated && !e.people_stated),
      needs: sameSet(e.needs, L.needs),
      urgency: e.urgency === L.urgency,
    };
    rows.push(r);
    const b = DIALECT.includes(L.variety) ? "dialect" : L.variety === "standard" ? "standard" : "mixed_english";
    buckets[b].push(r);
  }
  const summarise = (rs) => {
    const out = { n: rs.length };
    let ok = 0;
    for (const f of fields) { const c = rs.filter((r) => r[f]).length; out[f] = rs.length ? c / rs.length : null; ok += c; }
    out.overall = rs.length ? ok / (rs.length * fields.length) : null;
    return out;
  };
  return { all: summarise(rows), dialect: summarise(buckets.dialect), standard: summarise(buckets.standard), mixed_english: summarise(buckets.mixed_english), rows };
}

function pairsFrom(groups) {
  const s = new Set();
  for (const g of groups) for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) s.add([g[i], g[j]].sort().join("-"));
  return s;
}

export function labelGroups(labels) {
  const m = {};
  for (const L of labels) if (L.duplicate_group) (m[L.duplicate_group] = m[L.duplicate_group] || []).push(L.id);
  return Object.values(m);
}

export function evaluateDuplicates(labels, p) {
  const truth = pairsFrom(labelGroups(labels));
  const predicted = pairsFrom(p.incidents.map((i) => i.messages.map((m) => m.id)));
  const hit = [...truth].filter((x) => predicted.has(x));
  const falsePos = [...predicted].filter((x) => !truth.has(x));
  const hardNeg = new Set();
  for (const L of labels) for (const h of L.hard_negative_of || []) hardNeg.add([L.id, h].sort().join("-"));
  const hardHits = [...predicted].filter((x) => hardNeg.has(x));
  return {
    true_pairs: truth.size, caught: hit.length, recall: truth.size ? hit.length / truth.size : null,
    predicted_pairs: predicted.size, precision: predicted.size ? hit.length / predicted.size : null,
    false_pairs: falsePos, hard_negative_pairs: hardNeg.size, hard_negatives_merged: hardHits,
    missed: [...truth].filter((x) => !predicted.has(x)),
  };
}

export function evaluateLifeThreat(labels, p) {
  const lt = labels.filter((L) => L.life_threatening).map((L) => L.id);
  const rows = lt.map((id) => {
    const inc = p.incidents.find((i) => i.messages.some((m) => m.id === id));
    return { id, incident: inc.id, urgency: inc.urgency, rank: inc.rank };
  });
  const ltIncidents = new Set(rows.map((r) => r.incident));
  return {
    messages: lt.length, incidents: ltIncidents.size,
    ranked_low: rows.filter((r) => URGENCY_LEVEL[r.urgency] < URGENCY_LEVEL.high).map((r) => r.id),
    worst_rank: Math.max(...rows.map((r) => r.rank)), rows,
  };
}

export function truthMaps(labels) {
  const incidentOf = {}, labelUrgency = {};
  for (const L of labels) {
    const k = L.duplicate_group || L.id;
    incidentOf[L.id] = k;
    if (!labelUrgency[k] || URGENCY_LEVEL[L.urgency] > URGENCY_LEVEL[labelUrgency[k]]) labelUrgency[k] = L.urgency;
  }
  return { incidentOf, labelUrgency };
}

export function compareWithFcfs(world, labels, exts) {
  const { incidentOf, labelUrgency } = truthMaps(labels);
  const smart = plan(world, exts, { mode: "smart" });
  const fcfs = plan(world, exts, { mode: "fcfs" });
  const ranked = plan(world, exts, { mode: "ranked" });
  return { smart: scorePlan(smart, incidentOf, labelUrgency), fcfs: scorePlan(fcfs, incidentOf, labelUrgency), ranked: scorePlan(ranked, incidentOf, labelUrgency), smartPlan: smart, fcfsPlan: fcfs };
}

export function fullReport(world, labels, exts) {
  const extraction = evaluateExtraction(labels, exts);
  const cmp = compareWithFcfs(world, labels, exts);
  const dup = evaluateDuplicates(labels, cmp.smartPlan);
  const life = evaluateLifeThreat(labels, cmp.smartPlan);
  const targets = [
    { name: "Key details correct on dialect requests", target: "≥ 85%", value: extraction.dialect.overall, pass: extraction.dialect.overall >= 0.85, fmt: "pct" },
    { name: "Duplicates caught", target: "≥ 85%", value: dup.recall, pass: dup.recall >= 0.85, fmt: "pct" },
    { name: "Life-threatening cases ranked low", target: "0", value: life.ranked_low.length, pass: life.ranked_low.length === 0, fmt: "int" },
    { name: "Weighted wait vs first come, first served", target: "shorter", value: `${cmp.smart.weighted_avg_wait_min} vs ${cmp.fcfs.weighted_avg_wait_min} min`, pass: cmp.smart.weighted_avg_wait_min < cmp.fcfs.weighted_avg_wait_min, fmt: "text" },
  ];
  return { extraction, dup, life, cmp: { smart: cmp.smart, fcfs: cmp.fcfs, ranked: cmp.ranked }, targets };
}

export { NON_STOCK };
