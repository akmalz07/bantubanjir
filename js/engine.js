// BantuBanjir engine: duplicate detection, urgency ranking, stock allocation and van routing.
// Pure functions only, so the same code runs in the browser and in Node (scripts/evaluate.mjs).

export const URGENCY_LEVEL = { low: 0, medium: 1, high: 2, critical: 3 };
export const URGENCY_NAMES = ["low", "medium", "high", "critical"];
export const NON_STOCK = ["rescue_referral", "special_medical"];
export const VULN_KEYS = ["elderly", "infants", "children", "pregnant", "disabled", "chronic_ill"];
const INSTITUTIONS = new Set(["relief_centre", "surau", "mosque", "community_hall", "hostel", "village", "vehicle"]);

export const PLAN_START = "12:45"; // one planning round after the last message (12:38)
const LOAD_MIN = 20;   // loading at the depot before each trip
const SERVICE_MIN = 15; // handing over at each stop

export const toMin = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
export const fmtMin = (min) => { const h = Math.floor(min / 60), m = Math.round(min % 60); return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`; };
// an incident not reached today counts as waiting until 08:00 the next day
export const UNSERVED_WAIT = 32 * 60 - toMin(PLAN_START);
const clone = (x) => JSON.parse(JSON.stringify(x));

// ---------- extraction normalising ----------
// Saved runs store explicit_quantities as {item: n} and dialect_terms as [word, meaning];
// the live LLM returns arrays of objects. Accept both.
export function normalizeExtraction(e) {
  const x = clone(e);
  if (Array.isArray(x.explicit_quantities)) {
    const o = {}; for (const q of x.explicit_quantities) o[q.item] = q.quantity; x.explicit_quantities = o;
  }
  x.explicit_quantities = x.explicit_quantities || {};
  x.dialect_terms = (x.dialect_terms || []).map((t) => Array.isArray(t) ? t : [t.dialect, t.standard]);
  x.vulnerable = Object.fromEntries(VULN_KEYS.map((k) => [k, Number((x.vulnerable || {})[k] || 0)]));
  x.needs = [...new Set(x.needs || [])];
  x.location = x.location || { node_id: null };
  if (x.location.node_id === "" || x.location.node_id === "null") x.location.node_id = null;
  x.site = x.site || "house";
  x.situation = x.situation || "none";
  x.ambiguities = x.ambiguities || [];
  return x;
}

// ---------- quantities ----------
export function quantitiesFor(inc, items) {
  const people = Math.max(1, inc.people_total || 1);
  const q = {};
  for (const need of inc.needs) {
    if (NON_STOCK.includes(need)) continue;
    const item = items.find((i) => i.item_id === need);
    if (!item) continue;
    let n;
    if (item.default_rule === "people") n = people;
    else if (item.default_rule === "households") n = Math.ceil(people / 5);
    else if (item.default_rule === "infants") n = Math.max(1, inc.vulnerable.infants || 0);
    else n = 1;
    if (inc.explicit_quantities && inc.explicit_quantities[need] != null) n = inc.explicit_quantities[need];
    q[need] = n;
  }
  return q;
}

// ---------- duplicate detection ----------
// Two messages can only be the same incident if they resolve to the same place.
// Then evidence is added up: head count, who is vulnerable, the situation and site
// the LLM tagged, and overlap in needs. A score of 3 or more links them.
export function pairScore(a, b) {
  const na = a.ext.location.node_id, nb = b.ext.location.node_id;
  if (!na || !nb || na !== nb) return { score: -99, why: ["different or unknown place"] };
  let s = 0; const why = [];
  const pa = a.ext.people_stated ? a.ext.people_total : null, pb = b.ext.people_stated ? b.ext.people_total : null;
  if (pa != null && pb != null) {
    const diff = Math.abs(pa - pb) / Math.max(pa, pb);
    if (diff <= 0.15) { s += 2; why.push(`head count matches (${pa} / ${pb})`); }
    else { s -= 2; why.push(`head count differs (${pa} / ${pb})`); }
  } else { s += 1; why.push("head count not stated in one message"); }

  const sa = a.ext.situation, sb = b.ext.situation;
  if (sa !== "none" && sb !== "none") {
    if (sa === sb) { s += 3; why.push(`same situation: ${sa.replace(/_/g, " ")}`); }
    else { s -= 3; why.push(`different situations (${sa} / ${sb})`); }
  }
  if (a.ext.site === b.ext.site) {
    if (INSTITUTIONS.has(a.ext.site)) { s += 3; why.push(`same site: ${a.ext.site.replace(/_/g, " ")}`); }
    else { s += 1; why.push("both private houses"); }
  } else if (INSTITUTIONS.has(a.ext.site) || INSTITUTIONS.has(b.ext.site)) { s -= 3; why.push(`different sites (${a.ext.site} / ${b.ext.site})`); }

  const special = ["pregnant", "disabled", "chronic_ill", "infants"];
  const shared = special.filter((k) => a.ext.vulnerable[k] > 0 && b.ext.vulnerable[k] > 0);
  if (shared.length) { s += 2; why.push(`both mention ${shared.join(", ").replace("_", " ")}`); }

  const ka = a.ext.needs.filter((n) => !NON_STOCK.includes(n)), kb = b.ext.needs.filter((n) => !NON_STOCK.includes(n));
  if (ka.length && kb.length) {
    const overlap = ka.filter((n) => kb.includes(n)).length;
    if (overlap) { s += 1; why.push("overlapping needs"); } else { s -= 1; why.push("no needs in common"); }
  }
  return { score: s, why };
}

export function detectDuplicates(msgs) {
  const parent = msgs.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const links = [];
  for (let i = 0; i < msgs.length; i++) for (let j = i + 1; j < msgs.length; j++) {
    const r = pairScore(msgs[i], msgs[j]);
    if (r.score >= 3) { parent[find(j)] = find(i); links.push({ a: msgs[i].id, b: msgs[j].id, ...r }); }
  }
  const groups = new Map();
  msgs.forEach((m, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(m); });
  return { groups: [...groups.values()], links };
}

function mergeIncident(group, idx) {
  const sorted = [...group].sort((a, b) => a.received_at.localeCompare(b.received_at));
  const inc = {
    id: `I${String(idx + 1).padStart(2, "0")}`, messages: [], needs: [], vulnerable: {}, explicit_quantities: {},
    urgency: "low", life_threatening: false, situation: "none", site: "house", location: null,
    people_total: null, people_stated: false, reasons: [], ambiguities: [], first_received: sorted[0].received_at, emergency: false,
  };
  VULN_KEYS.forEach((k) => (inc.vulnerable[k] = 0));
  for (const [i, m] of sorted.entries()) {
    const e = m.ext;
    let role = i === 0 ? "canonical" : "duplicate";
    if (i > 0) {
      const newNeed = e.needs.some((n) => !inc.needs.includes(n));
      const higher = URGENCY_LEVEL[e.urgency] > URGENCY_LEVEL[inc.urgency];
      const newCount = e.people_stated && inc.people_stated && e.people_total !== inc.people_total;
      if (newNeed || higher || newCount) role = "update";
    }
    inc.messages.push({ id: m.id, role, received_at: m.received_at });
    if (!inc.location && e.location.node_id) inc.location = e.location;
    if (e.people_stated) { inc.people_total = e.people_total; inc.people_stated = true; }
    else if (!inc.people_stated) inc.people_total = Math.max(inc.people_total || 0, e.people_total || 1);
    VULN_KEYS.forEach((k) => (inc.vulnerable[k] = Math.max(inc.vulnerable[k], e.vulnerable[k])));
    e.needs.forEach((n) => { if (!inc.needs.includes(n)) inc.needs.push(n); });
    for (const [k, v] of Object.entries(e.explicit_quantities)) inc.explicit_quantities[k] = Math.max(inc.explicit_quantities[k] || 0, v);
    if (URGENCY_LEVEL[e.urgency] > URGENCY_LEVEL[inc.urgency]) inc.urgency = e.urgency;
    inc.life_threatening = inc.life_threatening || e.life_threatening;
    if (inc.situation === "none") inc.situation = e.situation;
    if (INSTITUTIONS.has(e.site)) inc.site = e.site;
    inc.reasons.push(e.urgency_reason);
    inc.ambiguities.push(...e.ambiguities);
  }
  if (!inc.location) inc.location = sorted[0].ext.location;
  return inc;
}

// ---------- urgency ranking ----------
export function priorityScore(inc) {
  let s = [10, 30, 60, 100][URGENCY_LEVEL[inc.urgency]];
  if (inc.life_threatening) s += 40;
  const w = { infants: 5, elderly: 3, pregnant: 8, disabled: 5, chronic_ill: 5, children: 1 };
  for (const [k, wt] of Object.entries(w)) s += Math.min(15, (inc.vulnerable[k] || 0) * wt);
  s += Math.min(10, Math.log2((inc.people_total || 1) + 1) * 2);
  if (inc.emergency) s += 1000;
  return Math.round(s * 10) / 10;
}

// ---------- road network ----------
export function buildGraph(network) {
  const ids = network.nodes.map((n) => n.node_id);
  const index = Object.fromEntries(ids.map((id, i) => [id, i]));
  const N = ids.length;
  const make = () => {
    const d = Array.from({ length: N }, () => Array(N).fill(Infinity));
    const nx = Array.from({ length: N }, () => Array(N).fill(-1));
    for (let i = 0; i < N; i++) { d[i][i] = 0; nx[i][i] = i; }
    return { d, nx };
  };
  const cls = { van: make(), high: make() };
  for (const e of network.edges) {
    if (e.status === "closed") continue;
    const a = index[e.from], b = index[e.to], t = Number(e.current_minutes);
    for (const c of e.status === "open" ? ["van", "high"] : ["high"]) {
      if (t < cls[c].d[a][b]) { cls[c].d[a][b] = cls[c].d[b][a] = t; cls[c].nx[a][b] = b; cls[c].nx[b][a] = a; }
    }
  }
  for (const c of ["van", "high"]) {
    const { d, nx } = cls[c];
    for (let k = 0; k < N; k++) for (let i = 0; i < N; i++) for (let j = 0; j < N; j++)
      if (d[i][k] + d[k][j] < d[i][j]) { d[i][j] = d[i][k] + d[k][j]; nx[i][j] = nx[i][k]; }
  }
  const time = (c, a, b) => cls[c].d[index[a]][index[b]];
  const path = (c, a, b) => {
    let i = index[a]; const j = index[b];
    if (cls[c].nx[i][j] === -1) return [];
    const p = [ids[i]];
    while (i !== j) { i = cls[c].nx[i][j]; p.push(ids[i]); }
    return p;
  };
  return { time, path };
}

const vClass = (v) => (v.high_clearance ? "high" : "van");

// ---------- the planner ----------
// world: {messages, network, items, stock, vehicles}; exts: {id: extraction}
// opts.mode: "smart" (merge + rank), "ranked" (rank only, no duplicate merge) or "fcfs" (neither); opts.emergencies: Set of message ids
export function plan(world, exts, opts = {}) {
  const mode = opts.mode || "smart";
  const emergencies = opts.emergencies || new Set();
  const items = world.items;
  const g = buildGraph(world.network);
  const msgs = world.messages.filter((m) => exts[m.id]).map((m) => ({ ...m, ext: normalizeExtraction(exts[m.id]) }));

  // 1. incidents
  let incidents, links = [];
  if (mode === "smart") {
    const d = detectDuplicates(msgs); links = d.links;
    incidents = d.groups.map((grp, i) => mergeIncident(grp, i));
  } else {
    incidents = msgs.map((m, i) => mergeIncident([m], i));
  }
  for (const inc of incidents) {
    inc.emergency = inc.messages.some((m) => emergencies.has(m.id));
    inc.quantities = quantitiesFor(inc, items);
    inc.score = priorityScore(inc);
  }
  // 2. order
  if (mode !== "fcfs") incidents.sort((a, b) => b.score - a.score || a.first_received.localeCompare(b.first_received));
  else incidents.sort((a, b) => a.first_received.localeCompare(b.first_received));
  incidents.forEach((inc, i) => (inc.rank = i + 1));

  // 3. hand-offs to people
  const handoffs = [];
  const vehicles = world.vehicles.filter((v) => v.status === "available");
  const depots = world.network.nodes.filter((n) => n.type === "depot").map((n) => n.node_id);
  for (const inc of incidents) {
    const node = inc.location && inc.location.node_id;
    if (inc.needs.includes("rescue_referral")) handoffs.push({ inc: inc.id, kind: "rescue", text: "Refer to rescue services (simulated, nothing is sent)" });
    if (inc.needs.includes("special_medical")) handoffs.push({ inc: inc.id, kind: "medical", text: "Specialist medicine or treatment: refer to clinic or hospital" });
    if (!node) { handoffs.push({ inc: inc.id, kind: "callback", text: "No usable location: call the sender back" }); inc.unroutable = "no location"; continue; }
    const reachable = depots.some((dp) => isFinite(g.time("high", dp, node)));
    if (!reachable) { inc.unroutable = "no road in"; if (Object.keys(inc.quantities).length) handoffs.push({ inc: inc.id, kind: "boat", text: "No road in: needs a boat or a local team" }); }
    if (!Object.keys(inc.quantities).length && !inc.needs.length) handoffs.push({ inc: inc.id, kind: "reply", text: "No need stated: reply to the sender" });
  }

  // 4. stock allocation in priority order
  const stock = clone(world.stock);
  const jobs = []; const shortages = [];
  const depotReach = (dp, node) => {
    const vs = vehicles.filter((v) => v.depot_id === dp);
    let best = Infinity, cls = null;
    for (const v of vs) { const t = g.time(vClass(v), dp, node); if (t < best) { best = t; cls = vClass(v); } }
    return { t: best, cls };
  };
  for (const inc of incidents) {
    if (inc.unroutable) continue;
    const node = inc.location.node_id;
    const cands = depots.map((dp) => ({ dp, ...depotReach(dp, node) })).filter((c) => isFinite(c.t)).sort((a, b) => a.t - b.t);
    const byDepot = {};
    for (const [item, qty] of Object.entries(inc.quantities)) {
      let left = qty;
      for (const c of cands) {
        if (left <= 0) break;
        const have = stock[c.dp][item] || 0;
        const take = Math.min(have, left);
        if (take > 0) { stock[c.dp][item] -= take; left -= take; (byDepot[c.dp] = byDepot[c.dp] || {})[item] = take; }
      }
      if (left > 0) shortages.push({ inc: inc.id, item, short: left, wanted: qty });
    }
    for (const [dp, its] of Object.entries(byDepot)) {
      let kg = 0, l = 0;
      for (const [it, n] of Object.entries(its)) { const m = items.find((x) => x.item_id === it); kg += m.weight_kg * n; l += m.volume_l * n; }
      jobs.push({ inc: inc.id, node, depot: dp, items: its, kg, l, score: inc.score, rank: inc.rank, urgency: inc.urgency });
    }
  }

  // 5. routing: each job goes to whichever vehicle at its depot can reach it soonest,
  //    either at the end of its current trip or on a new trip after reloading.
  const start = toMin(PLAN_START);
  const vs = vehicles.map((v) => ({ v, cls: vClass(v), at: v.depot_id, clock: Math.max(start, toMin(v.available_from)), end: toMin(v.available_to), trips: [], cur: null }));
  const unassigned = [];
  for (const job of jobs) {
    let best = null;
    for (const s of vs) {
      if (job.kg > s.v.capacity_kg || job.l > s.v.capacity_l) continue;
      const opts2 = [];
      // carry on with the current trip if it was loaded at the same depot and has room
      if (s.cur && s.cur.depot === job.depot && s.cur.kg + job.kg <= s.v.capacity_kg && s.cur.l + job.l <= s.v.capacity_l) {
        const t = g.time(s.cls, s.at, job.node);
        if (isFinite(t)) opts2.push({ kind: "append", arrive: s.clock + t });
      }
      // or drive to the job's depot (any depot, not only home), load, and go
      const toDepot = g.time(s.cls, s.at, job.depot);
      const out = g.time(s.cls, job.depot, job.node);
      if (isFinite(toDepot) && isFinite(out)) opts2.push({ kind: "new", arrive: s.clock + toDepot + LOAD_MIN + out, toDepot });
      for (const o of opts2) {
        const home = o.arrive + SERVICE_MIN + g.time(s.cls, job.node, s.v.depot_id);
        if (home > s.end) continue;
        if (!best || o.arrive < best.arrive) best = { s, ...o };
      }
    }
    if (!best) { unassigned.push(job); continue; }
    const s = best.s;
    if (best.kind === "new") {
      if (s.cur) s.trips.push(s.cur);
      s.cur = { depot: job.depot, from: s.at, kg: 0, l: 0, stops: [], depart: s.clock };
    }
    s.cur.kg += job.kg; s.cur.l += job.l;
    s.cur.stops.push({ ...job, arrive: best.arrive });
    s.clock = best.arrive + SERVICE_MIN; s.at = job.node;
  }
  const routes = vs.map((s) => {
    if (s.cur) s.trips.push(s.cur);
    const trips = s.trips.map((t) => {
      const last = t.stops[t.stops.length - 1];
      const ret = last.arrive + SERVICE_MIN + g.time(s.cls, last.node, s.v.depot_id);
      const nodes = [t.from, t.depot, ...t.stops.map((x) => x.node)].filter((n, i, a) => i === 0 || n !== a[i - 1]);
      const pathNodes = [];
      for (let i = 0; i < nodes.length - 1; i++) { const p = g.path(s.cls, nodes[i], nodes[i + 1]); pathNodes.push(...(i ? p.slice(1) : p)); }
      return { ...t, back: ret, path: pathNodes };
    });
    // time spent: from leaving for the first trip to getting home after the last
    const busy = trips.length ? trips[trips.length - 1].back - trips[0].depart : 0;
    return { vehicle: s.v, cls: s.cls, trips, busy_min: busy };
  });

  // 6. delivery time per incident (first stop that reaches it)
  const arrival = {};
  for (const r of routes) for (const t of r.trips) for (const st of t.stops)
    arrival[st.inc] = Math.min(arrival[st.inc] ?? Infinity, st.arrive);
  for (const inc of incidents) inc.arrive = arrival[inc.id] ?? null;

  const leftover = stock;
  return { mode, incidents, links, handoffs, jobs, shortages, routes, unassigned, leftover, start };
}

// ---------- comparison metrics ----------
// incidentOf maps message id -> true incident key (from labels), so both plans are scored on the same incidents.
export function scorePlan(p, incidentOf, labelUrgency) {
  const W = { critical: 8, high: 4, medium: 2, low: 1 };
  const firstArrive = {};
  for (const inc of p.incidents) {
    if (inc.arrive == null) continue;
    for (const m of inc.messages) {
      const k = incidentOf[m.id];
      firstArrive[k] = Math.min(firstArrive[k] ?? Infinity, inc.arrive);
    }
  }
  // stock sent to an incident that already got the same item from another message = wasted
  const gotItem = {}; let wasted = 0;
  const stops = p.routes.flatMap((r) => r.trips.flatMap((t) => t.stops)).sort((a, b) => a.arrive - b.arrive);
  for (const st of stops) {
    const inc = p.incidents.find((i) => i.id === st.inc);
    const key = incidentOf[inc.messages[0].id];
    for (const [it, n] of Object.entries(st.items)) {
      const k2 = key + "|" + it;
      if (gotItem[k2] && gotItem[k2] !== st.inc) wasted += n; else gotItem[k2] = st.inc;
    }
  }
  let wsum = 0, wtot = 0, served = 0, servedHigh = 0;
  const needsDelivery = new Set();
  for (const inc of p.incidents) if (Object.keys(inc.quantities).length && !inc.unroutable) for (const m of inc.messages) needsDelivery.add(incidentOf[m.id]);
  const urgentKeys = [...needsDelivery].filter((k) => ["critical", "high"].includes(labelUrgency[k]));
  // an incident nobody reaches today is counted as waiting until the next morning
  const wait = (k) => (firstArrive[k] == null ? UNSERVED_WAIT : firstArrive[k] - p.start);
  for (const k of needsDelivery) {
    if (firstArrive[k] != null) { served++; if (["critical", "high"].includes(labelUrgency[k])) servedHigh++; }
    wsum += W[labelUrgency[k]] * wait(k); wtot += W[labelUrgency[k]];
  }
  const urgentTimes = urgentKeys.map(wait);
  return {
    incidents_needing_delivery: needsDelivery.size,
    served, urgent_total: urgentKeys.length, urgent_served: servedHigh,
    weighted_avg_wait_min: wtot ? Math.round(wsum / wtot) : null,
    avg_urgent_wait_min: urgentTimes.length ? Math.round(urgentTimes.reduce((a, b) => a + b, 0) / urgentTimes.length) : null,
    vehicle_minutes: Math.round(p.routes.reduce((a, r) => a + r.busy_min, 0)),
    wasted_items_on_duplicates: wasted,
    stops: stops.length,
  };
}

// ---------- checking a plan written by someone else (for example an LLM on its own) ----------
// ext: {routes:[{vehicle_id, trips:[{load_at, stops:[{message_ids, node_id, items:{item:n}}]}]}]}
// Replays it on the real roads, stock and shifts, and reports every rule it breaks.
export function executePlan(world, exts, ext) {
  const g = buildGraph(world.network);
  const stock = clone(world.stock);
  const items = Object.fromEntries(world.items.map((i) => [i.item_id, i]));
  const start = toMin(PLAN_START);
  const violations = [];
  const covered = new Set();
  const incidents = []; const routes = [];
  for (const r of ext.routes || []) {
    const v = world.vehicles.find((x) => x.vehicle_id === r.vehicle_id);
    if (!v || v.status !== "available") { violations.push(`${r.vehicle_id}: vehicle not available`); continue; }
    const cls = vClass(v);
    let at = v.depot_id, clock = Math.max(start, toMin(v.available_from));
    const trips = [];
    for (const t of r.trips || []) {
      const toDepot = g.time(cls, at, t.load_at);
      if (!isFinite(toDepot)) { violations.push(`${v.vehicle_id}: cannot reach ${t.load_at}`); continue; }
      const trip = { depot: t.load_at, from: at, kg: 0, l: 0, stops: [], depart: clock };
      clock += toDepot + LOAD_MIN; at = t.load_at;
      for (const s of t.stops || []) {
        const leg = g.time(cls, at, s.node_id);
        if (!isFinite(leg)) { violations.push(`${v.vehicle_id}: no road for a ${cls === "van" ? "panel van" : "4×4"} to ${s.node_id}`); continue; }
        const got = {};
        for (const [it, n] of Object.entries(s.items || {})) {
          const have = stock[t.load_at]?.[it] || 0;
          if (have < n) violations.push(`${v.vehicle_id}: ${t.load_at} has only ${have} ${it}, plan takes ${n}`);
          const take = Math.min(have, n); if (take > 0) { stock[t.load_at][it] -= take; got[it] = take; }
          trip.kg += (items[it]?.weight_kg || 0) * take; trip.l += (items[it]?.volume_l || 0) * take;
        }
        clock += leg; at = s.node_id;
        if (clock + SERVICE_MIN + g.time(cls, at, v.depot_id) > toMin(v.available_to)) violations.push(`${v.vehicle_id}: back after the shift ends`);
        const id = `X${incidents.length + 1}`;
        const msgs = (s.message_ids || []).filter((m) => exts[m]);
        msgs.forEach((m) => covered.add(m));
        incidents.push({ id, messages: msgs.map((m) => ({ id: m })), quantities: got, arrive: clock, location: { node_id: s.node_id } });
        trip.stops.push({ inc: id, node: s.node_id, items: got, arrive: clock });
        clock += SERVICE_MIN;
      }
      if (trip.kg > v.capacity_kg || trip.l > v.capacity_l) violations.push(`${v.vehicle_id}: trip over capacity (${Math.round(trip.kg)} kg)`);
      if (trip.stops.length) trips.push({ ...trip, back: clock + g.time(cls, at, v.depot_id), path: [] });
    }
    routes.push({ vehicle: v, cls, trips, busy_min: trips.length ? trips[trips.length - 1].back - trips[0].depart : 0 });
  }
  // messages the plan left out still count as incidents waiting
  for (const m of world.messages) if (!covered.has(m.id) && exts[m.id]) {
    const e = normalizeExtraction(exts[m.id]);
    const inc = { id: `U${m.id}`, messages: [{ id: m.id }], needs: e.needs, vulnerable: e.vulnerable, people_total: e.people_total, explicit_quantities: e.explicit_quantities, arrive: null, location: e.location };
    inc.quantities = quantitiesFor(inc, world.items);
    if (!e.location.node_id || !depotsReach(g, world, e.location.node_id)) inc.unroutable = true;
    incidents.push(inc);
  }
  return { mode: "external", incidents, routes, start, violations };
}
const depotsReach = (g, world, node) => world.network.nodes.filter((n) => n.type === "depot").some((d) => isFinite(g.time("high", d.node_id, node)));

// the planner's own output, in the same format an outside planner would use
export function toPlanJson(p) {
  return { routes: p.routes.filter((r) => r.trips.length).map((r) => ({ vehicle_id: r.vehicle.vehicle_id, trips: r.trips.map((t) => ({ load_at: t.depot, stops: t.stops.map((s) => ({ message_ids: p.incidents.find((i) => i.id === s.inc).messages.map((m) => m.id), node_id: s.node, items: s.items })) })) })) };
}
