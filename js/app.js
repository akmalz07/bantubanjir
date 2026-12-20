import { plan, fmtMin, normalizeExtraction, NON_STOCK, URGENCY_LEVEL, pairScore } from "./engine.js";
import { fullReport } from "./evaluate.js";
import { offlineExtract, GLOSSARY } from "./offline.js";
import { extractLive } from "./llm.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clone = (x) => JSON.parse(JSON.stringify(x));

const [world0, saved, labels] = await Promise.all(["data/world.json", "data/llm_extractions.json", "data/labels.json"].map((u) => fetch(u).then((r) => r.json())));
const savedExts = Object.fromEntries(saved.extractions.map((e) => [e.id, e]));
const nodes = world0.network.nodes;
const nodeById = Object.fromEntries(nodes.map((n) => [n.node_id, n]));
const itemName = Object.fromEntries(world0.items.map((i) => [i.item_id, i.name_en]));
itemName.rescue_referral = "Rescue referral"; itemName.special_medical = "Specialist medicine";
const VCOL = ["#0b5f73", "#c25e00", "#6b2fa3", "#2a86c9", "#3c6e47", "#b8336a", "#8a6d00", "#1d3557", "#d1495b"];
const vehName = { panel_van: "Panel van", pickup_4x4: "4×4 pickup", lorry_3t: "3-tonne lorry" };

// ---------- state ----------
let S;
function freshState() {
  return {
    world: clone(world0), exts: { ...savedExts }, emergencies: new Set(), decisions: {}, acks: {}, approved: null,
    selected: null, events: [], chaosUsed: new Set(), plan: null, prev: null, changed: new Set(),
  };
}
S = freshState();

function replan() {
  S.prev = S.plan;
  S.plan = plan(S.world, S.exts, { mode: "smart", emergencies: S.emergencies });
  S.fcfs = plan(S.world, S.exts, { mode: "fcfs" });
  S.approved = null;
  // decisions stay only for routes that did not change
  if (S.prev) {
    S.changed = diffPlans(S.prev, S.plan).changedIncidents;
    for (const r of S.plan.routes) {
      const old = S.prev.routes.find((x) => x.vehicle.vehicle_id === r.vehicle.vehicle_id);
      if (!old || routeSig(old) !== routeSig(r)) delete S.decisions[r.vehicle.vehicle_id];
    }
  }
}
const routeSig = (r) => r.trips.map((t) => t.stops.map((s) => s.inc + Object.entries(s.items).join()).join(">")).join("|");
const incKey = (inc) => inc.messages.map((m) => m.id).sort().join("+");

function diffPlans(a, b) {
  const lines = []; const changedIncidents = new Set();
  const where = (p) => {
    const m = {};
    for (const r of p.routes) for (const t of r.trips) for (const s of t.stops) {
      const inc = p.incidents.find((i) => i.id === s.inc);
      m[incKey(inc)] = { v: r.vehicle.vehicle_id, t: s.arrive, place: `${placeName(inc)} (${inc.messages.map((x) => x.id).join(", ")})` };
    }
    return m;
  };
  const wa = where(a), wb = where(b);
  for (const k of new Set([...Object.keys(wa), ...Object.keys(wb)])) {
    const x = wa[k], y = wb[k];
    if (x && !y) lines.push(`${x.place}: no longer reached today`);
    else if (!x && y) lines.push(`${y.place}: now served by ${y.v} at ${fmtMin(y.t)}`);
    else if (x.v !== y.v || Math.abs(x.t - y.t) >= 5) lines.push(`${y.place}: ${x.v} ${fmtMin(x.t)} → ${y.v} ${fmtMin(y.t)}`);
    else continue;
    const inc = b.incidents.find((i) => incKey(i) === k); if (inc) changedIncidents.add(inc.id);
  }
  return { lines, changedIncidents };
}

const VLABEL = { elderly: ["elderly person", "elderly people"], infants: ["baby", "babies"], children: ["child", "children"], pregnant: ["pregnant woman", "pregnant women"], disabled: ["person with a disability", "people with disabilities"], chronic_ill: ["chronically ill person", "chronically ill people"] };
const vulText = (v) => Object.entries(v).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${VLABEL[k][n === 1 ? 0 : 1]}`).join(", ");
const peopleText = (n, stated) => `${n}${stated ? "" : "+"} ${n === 1 ? "person" : "people"}`;
const placeName = (inc) => {
  const n = inc.location && inc.location.node_id ? nodeById[inc.location.node_id] : null;
  return n ? n.name.replace("Kampung ", "Kg ") : "Unknown place";
};
const msgById = (id) => S.world.messages.find((m) => m.id === id);

// ---------- tabs ----------
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
function showTab(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
  if (name === "results" && !$("#results").dataset.done) renderResults();
  window.scrollTo({ top: 0 });
}
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2600); }

// ---------- plan tab ----------
function renderAll() { renderKpis(); renderQueue(); renderMap(); renderRoutes(); renderHandoffs(); renderShortages(); renderApprove(); renderInbox(); }

function renderKpis() {
  const p = S.plan, f = S.fcfs;
  const stops = p.routes.flatMap((r) => r.trips.flatMap((t) => t.stops));
  const reached = new Set(stops.map((s) => s.inc)).size;
  const needing = p.incidents.filter((i) => Object.keys(i.quantities).length && !i.unroutable).length;
  const crit = p.incidents.filter((i) => i.urgency === "critical").length;
  // urgent incidents (critical or high) that need a delivery, and whether each plan reaches them today
  const urgent = p.incidents.filter((i) => URGENCY_LEVEL[i.urgency] >= 2 && Object.keys(i.quantities).length && !i.unroutable);
  const fReached = new Set(f.incidents.filter((i) => i.arrive != null).flatMap((i) => i.messages.map((m) => m.id)));
  const uOurs = urgent.filter((i) => i.arrive != null).length;
  const uFcfs = urgent.filter((i) => i.messages.some((m) => fReached.has(m.id))).length;
  const kp = [
    { v: S.world.messages.length, l: "messages in", d: `${p.incidents.length} separate incidents after merging duplicates` },
    { v: crit, l: "critical incidents", d: `${p.handoffs.filter((h) => h.kind === "rescue").length} rescue referrals for a person`, cls: "bad" },
    { v: `${uOurs}/${urgent.length}`, l: "urgent deliveries reached today", d: `first come, first served would reach ${uFcfs}. All deliveries: ${reached} of ${needing}` },
    { v: p.routes.filter((r) => r.trips.length).length + "/" + p.routes.length, l: "vehicles in use", d: S.world.vehicles.filter((v) => v.status !== "available").map((v) => `${v.vehicle_id} ${v.status}`).join(", ") || "all available ones" },
    { v: p.shortages.length, l: "stock shortfalls", d: p.shortages.length ? [...new Set(p.shortages.map((s) => itemName[s.item]))].join(", ") : "none" },
  ];
  $("#kpis").innerHTML = kp.map((k) => `<div class="kpi"><div class="v ${k.cls || ""}">${k.v}</div><div class="l">${k.l}</div><div class="d muted">${esc(k.d)}</div></div>`).join("");
  $("#queue-note").textContent = `Ranked by urgency, risk to life and who is vulnerable. Plan made at ${p.start ? fmtMin(p.start) : ""}.`;
}

function vehicleFor(incId) {
  for (const r of S.plan.routes) for (const t of r.trips) for (const s of t.stops) if (s.inc === incId) return { r, s };
  return null;
}

function renderQueue() {
  const p = S.plan;
  $("#queue").innerHTML = p.incidents.map((inc) => {
    const hand = p.handoffs.filter((h) => h.inc === inc.id);
    const deliveries = [];
    for (const r of p.routes) for (const t of r.trips) for (const s of t.stops) if (s.inc === inc.id) deliveries.push({ r, s });
    const short = p.shortages.filter((s) => s.inc === inc.id);
    const msgs = inc.messages.map((m) => `<span class="chip ${m.role === "duplicate" ? "dup" : m.role === "update" ? "upd" : ""}" title="${esc(msgById(m.id)?.text)}">${m.id}${m.role !== "canonical" ? " · " + m.role : ""}</span>`).join("");
    const needs = inc.needs.filter((n) => !NON_STOCK.includes(n)).map((n) => `<span class="chip need">${esc(itemName[n])}${inc.quantities[n] ? " ×" + inc.quantities[n] : ""}</span>`).join("");
    const handChips = hand.map((h) => `<span class="chip handchip">${esc(h.kind === "rescue" ? "Rescue referral" : h.kind === "medical" ? "Specialist medicine" : h.kind === "callback" ? "Call back: no location" : h.kind === "boat" ? "No road in" : "Reply to sender")}</span>`).join("");
    let eta = "";
    if (deliveries.length) eta = deliveries.map((d) => `<span class="swatch" style="background:${VCOL[S.plan.routes.indexOf(d.r)]}"></span>${d.r.vehicle.vehicle_id} arrives ${fmtMin(d.s.arrive)}`).join(" · ");
    else if (Object.keys(inc.quantities).length && !inc.unroutable) eta = `<span class="bad">Not reached today${short.length ? " (stock short)" : ""}</span>`;
    const people = inc.people_total ? peopleText(inc.people_total, inc.people_stated) : "";
    const vul = vulText(inc.vulnerable);
    return `<div class="card ${inc.urgency} ${inc.emergency ? "emergency" : ""} ${S.changed.has(inc.id) ? "changed" : ""}" data-inc="${inc.id}">
      <div class="card-top"><div class="card-title"><span class="rank">#${inc.rank}</span>${esc(placeName(inc))}${inc.location?.landmark ? ` <span class="muted small">· ${esc(inc.location.landmark)}</span>` : ""}</div>
      <div>${inc.emergency ? '<span class="badge emg">Emergency</span> ' : ""}<span class="badge ${inc.urgency}">${inc.urgency}</span></div></div>
      <div class="meta">${[people, vul, inc.site !== "house" ? inc.site.replace("_", " ") : ""].filter(Boolean).map(esc).join(" · ")}</div>
      <div class="reason">${esc(inc.reasons[inc.reasons.length - 1])}</div>
      <div class="chips">${msgs}${needs}${handChips}</div>
      ${eta ? `<div class="eta">${eta}</div>` : ""}
      <div class="card-actions"><button class="small-btn ${inc.emergency ? "on" : "danger"}" data-emg="${inc.messages[0].id}">${inc.emergency ? "Emergency flag on: remove" : "Flag as emergency"}</button></div>
    </div>`;
  }).join("");
  $("#queue").querySelectorAll("[data-emg]").forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.emg;
    const inc = S.plan.incidents.find((i) => i.messages[0].id === id);
    if (S.emergencies.has(id)) { inc.messages.forEach((m) => S.emergencies.delete(m.id)); toast("Emergency flag removed"); }
    else { S.emergencies.add(id); toast(`${placeName(inc)} flagged as an emergency: moved to the top and re-planned`); }
    replan(); renderAll();
  }));
}

// map projection
const PX = (lon) => ((lon - 101.85) / 1.7) * 560 + 20;
const PY = (lat) => ((6.32 - lat) / 2.2) * 700 + 20;
function renderMap() {
  const net = S.world.network;
  const pos = (id) => { const n = nodeById[id]; return [PX(n.lon), PY(n.lat)]; };
  const edges = net.edges.map((e) => {
    const [x1, y1] = pos(e.from), [x2, y2] = pos(e.to);
    const st = e.status === "open" ? 'stroke="#9aa8ad" stroke-width="2.2"' : e.status === "flooded_shallow" ? 'stroke="#2a86c9" stroke-width="2.2" stroke-dasharray="6 4"' : 'stroke="#c0262d" stroke-width="2.4" stroke-dasharray="2 4"';
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${st}><title>${e.id} ${e.from} – ${e.to}: ${e.status.replace("_", " ")}${e.current_minutes ? ", " + e.current_minutes + " min" : ""}</title></line>`;
  }).join("");
  const routes = S.plan.routes.map((r, i) => r.trips.map((t) => {
    const pts = t.path.map((id) => pos(id).join(",")).join(" ");
    const sel = S.selected === r.vehicle.vehicle_id;
    const dim = S.selected && !sel;
    return `<polyline points="${pts}" fill="none" stroke="${VCOL[i]}" stroke-width="${sel ? 6 : 4}" stroke-opacity="${dim ? 0.12 : 0.75}" stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join("")).join("");
  const incByNode = {};
  for (const inc of S.plan.incidents) if (inc.location?.node_id) (incByNode[inc.location.node_id] = incByNode[inc.location.node_id] || []).push(inc);
  const col = { critical: "#c0262d", high: "#c25e00", medium: "#b89400", low: "#3c6e47" };
  const pts = nodes.map((n) => {
    const [x, y] = [PX(n.lon), PY(n.lat)];
    if (n.type === "depot") return `<rect x="${x - 7}" y="${y - 7}" width="14" height="14" rx="3" fill="#14232b"><title>${esc(n.name)}</title></rect><text x="${x}" y="${y + 20}" font-size="11" font-weight="700" fill="#14232b" text-anchor="middle" paint-order="stroke" stroke="#eef4f6" stroke-width="3">${esc(n.district)} depot</text>`;
    if (n.type === "town" && ["T-KOTABHARU", "T-KUALAKRAI", "T-KUALATERENGGANU", "T-DUNGUN"].includes(n.node_id)) return `<circle cx="${x}" cy="${y}" r="3.5" fill="#fff" stroke="#5d6e76" stroke-width="1.5"><title>${esc(n.name)}</title></circle>`;
    if (n.type === "town") return `<circle cx="${x}" cy="${y}" r="3.5" fill="#fff" stroke="#5d6e76" stroke-width="1.5"><title>${esc(n.name)}</title></circle><text x="${x + 6}" y="${y - 5}" font-size="10" fill="#5d6e76" paint-order="stroke" stroke="#eef4f6" stroke-width="3">${esc(n.name)}</text>`;
    const incs = incByNode[n.node_id] || [];
    if (!incs.length) return `<circle cx="${x}" cy="${y}" r="3" fill="#b8c4c8"><title>${esc(n.name)}</title></circle>`;
    const top = incs.reduce((a, b) => (URGENCY_LEVEL[b.urgency] > URGENCY_LEVEL[a.urgency] ? b : a));
    const ppl = incs.reduce((a, b) => a + (b.people_total || 1), 0);
    const r = 5 + Math.min(10, Math.sqrt(ppl) * 1.3);
    const emg = incs.some((i) => i.emergency);
    return `<circle cx="${x}" cy="${y}" r="${r}" fill="${col[top.urgency]}" fill-opacity=".85" stroke="${emg ? "#000" : "#fff"}" stroke-width="${emg ? 3 : 1.5}"><title>${esc(n.name)}: ${incs.length} incident(s), ${ppl} people, top urgency ${top.urgency}</title></circle>`;
  }).join("");
  $("#map").innerHTML = `<svg viewBox="0 0 600 740" role="img" aria-label="Map of depots, towns, kampung and roads with planned routes">
    <text x="24" y="40" font-size="13" fill="#5d6e76" font-weight="600">KELANTAN</text><text x="430" y="300" font-size="13" fill="#5d6e76" font-weight="600">TERENGGANU</text>
    <text x="560" y="140" font-size="12" fill="#7aa3b0" font-style="italic" text-anchor="end">South China Sea</text>
    ${edges}${routes}${pts}
    <text x="24" y="725" font-size="10" fill="#5d6e76">Rough positions, not to scale for navigation. Circles: incidents, sized by people, coloured by urgency.</text></svg>`;
}

function renderRoutes() {
  $("#routes").innerHTML = S.plan.routes.map((r, i) => {
    const v = r.vehicle, d = S.decisions[v.vehicle_id];
    const head = `<div class="route-head"><div><span class="swatch" style="background:${VCOL[i]}"></span><strong>${v.vehicle_id}</strong> ${vehName[v.type]} · ${v.depot_id.replace("DEP-", "Depot ")} ${v.high_clearance ? "· high clearance" : ""}</div>`;
    if (!r.trips.length) {
      const why = S.world.vehicles.find((x) => x.vehicle_id === v.vehicle_id)?.status !== "available" ? "" : "No job it can reach in time";
      return `<div class="route" data-v="${v.vehicle_id}">${head}<span class="idle">${why}</span></div></div>`;
    }
    const trips = r.trips.map((t, k) => `<div class="small muted" style="margin-top:6px">Trip ${k + 1}: load at ${t.depot.replace("DEP-", "Depot ")} · ${Math.round(t.kg)} kg · back ${fmtMin(t.back)}</div><ol class="stops">${t.stops.map((s) => {
      const inc = S.plan.incidents.find((x) => x.id === s.inc);
      return `<li><strong>${fmtMin(s.arrive)}</strong> ${esc(placeName(inc))} <span class="badge ${inc.urgency}">${inc.urgency}</span> <span class="muted">${Object.entries(s.items).map(([it, n]) => `${n} ${itemName[it].toLowerCase()}`).join(", ")}</span></li>`;
    }).join("")}</ol>`).join("");
    return `<div class="route ${S.selected === v.vehicle_id ? "sel" : ""}" data-v="${v.vehicle_id}">${head}
      <div class="decide"><button class="ok ${d === "ok" ? "on" : ""}" data-d="ok">Approve</button><button class="hold ${d === "hold" ? "on" : ""}" data-d="hold">Hold</button></div></div>${trips}</div>`;
  }).join("") + S.world.vehicles.filter((v) => v.status !== "available").map((v) => `<div class="route"><div class="route-head"><div><strong>${v.vehicle_id}</strong> ${vehName[v.type]} · ${v.depot_id.replace("DEP-", "Depot ")}</div><span class="idle">Not available: ${esc(v.status)}</span></div></div>`).join("");
  $("#routes").querySelectorAll(".route[data-v]").forEach((el) => {
    el.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-d]");
      const v = el.dataset.v;
      if (b) { S.decisions[v] = S.decisions[v] === b.dataset.d ? undefined : b.dataset.d; S.approved = null; renderRoutes(); renderApprove(); return; }
      S.selected = S.selected === v ? null : v; renderMap(); renderRoutes();
    });
  });
}

function renderHandoffs() {
  const p = S.plan;
  if (!p.handoffs.length) { $("#handoffs").innerHTML = '<p class="muted">Nothing.</p>'; return; }
  const order = { rescue: 0, medical: 1, callback: 2, boat: 3, reply: 4 };
  const hs = [...p.handoffs].sort((a, b) => order[a.kind] - order[b.kind] || p.incidents.find((i) => i.id === a.inc).rank - p.incidents.find((i) => i.id === b.inc).rank);
  $("#handoffs").innerHTML = hs.map((h) => {
    const inc = p.incidents.find((i) => i.id === h.inc);
    const key = h.kind + ":" + incKey(inc);
    return `<label class="hand"><input type="checkbox" data-k="${esc(key)}" ${S.acks[key] ? "checked" : ""}><div><span class="kind ${h.kind}">${h.kind}</span> <strong>${esc(placeName(inc))}</strong> <span class="muted">(${inc.messages.map((m) => m.id).join(", ")})</span><br>${esc(h.text)}. <span class="muted">${esc(inc.reasons[0])}</span></div></label>`;
  }).join("");
  $("#handoffs").querySelectorAll("input").forEach((c) => c.addEventListener("change", () => { S.acks[c.dataset.k] = c.checked; S.approved = null; renderApprove(); }));
}

function renderShortages() {
  const p = S.plan;
  if (!p.shortages.length) { $("#shortages").innerHTML = '<p class="muted">Every stocked item asked for is covered.</p>'; return; }
  $("#shortages").innerHTML = `<table><tr><th>Where</th><th>Item</th><th class="num">Asked</th><th class="num">Short</th></tr>${p.shortages.map((s) => {
    const inc = p.incidents.find((i) => i.id === s.inc);
    return `<tr><td>${esc(placeName(inc))} <span class="muted">#${inc.rank}</span></td><td>${esc(itemName[s.item])}</td><td class="num">${s.wanted}</td><td class="num bad">${s.short}</td></tr>`;
  }).join("")}</table><p class="small muted">Lower-priority incidents are short first, because stock is handed out in priority order.</p>`;
}

function approvalStatus() {
  const routes = S.plan.routes.filter((r) => r.trips.length);
  const decided = routes.filter((r) => S.decisions[r.vehicle.vehicle_id]).length;
  const rescues = S.plan.handoffs.filter((h) => h.kind === "rescue" || h.kind === "medical");
  const acked = rescues.filter((h) => S.acks[h.kind + ":" + incKey(S.plan.incidents.find((i) => i.id === h.inc))]).length;
  return { routes: routes.length, decided, rescues: rescues.length, acked, ready: decided === routes.length && acked === rescues.length };
}

function renderApprove() {
  const st = approvalStatus();
  const bar = $("#approve-bar");
  if (S.approved) {
    bar.className = "approve-bar done";
    bar.innerHTML = `<div><strong>Plan approved at ${S.approved}.</strong> <span class="muted">Nothing was sent: this is a demo. ${Object.values(S.decisions).filter((d) => d === "hold").length} route(s) on hold.</span></div><div class="row"><button class="ghost" id="dl">Download the approved plan (JSON)</button><button class="ghost" id="unapprove">Reopen</button></div>`;
    $("#dl").onclick = downloadPlan; $("#unapprove").onclick = () => { S.approved = null; renderApprove(); };
    return;
  }
  bar.className = "approve-bar";
  bar.innerHTML = `<div class="progress">Routes reviewed <strong>${st.decided}/${st.routes}</strong> · rescue and medical referrals passed on <strong>${st.acked}/${st.rescues}</strong> <span class="muted">· a person must review both before the plan can be approved</span></div>
    <div class="row"><button class="ghost" id="approve-all">Approve every route</button><button class="primary" id="approve" ${st.ready ? "" : "disabled"}>Approve plan</button></div>`;
  $("#approve-all").onclick = () => { for (const r of S.plan.routes) if (r.trips.length && !S.decisions[r.vehicle.vehicle_id]) S.decisions[r.vehicle.vehicle_id] = "ok"; renderRoutes(); renderApprove(); };
  $("#approve").onclick = () => { S.approved = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); renderApprove(); toast("Plan approved. In a real system this is where dispatch would start."); };
}

function downloadPlan() {
  const p = S.plan;
  const out = {
    approved_at: new Date().toISOString(), note: "Simulated demo plan. Not for real use.",
    routes: p.routes.filter((r) => r.trips.length).map((r) => ({ vehicle: r.vehicle.vehicle_id, decision: S.decisions[r.vehicle.vehicle_id], trips: r.trips.map((t) => ({ load_at: t.depot, stops: t.stops.map((s) => ({ place: placeName(p.incidents.find((i) => i.id === s.inc)), arrive: fmtMin(s.arrive), items: s.items })) })) })),
    handoffs: p.handoffs.map((h) => ({ ...h, place: placeName(p.incidents.find((i) => i.id === h.inc)) })),
    shortages: p.shortages,
  };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
  a.download = "bantubanjir-plan.json"; a.click();
}

// ---------- Chaos Button ----------
const CHAOS_MESSAGES = [
  { msg: { id: "C01", channel: "whatsapp", sender_id: "S901", text: "Tulong!! Aye naik laju sungguh, doh paras dado. Kawe 3 oghe, ado budok kecik sore. Kg Pantai Seri, ghumoh dekat kedai runcit." },
    ext: { standard_malay: "Tolong!! Air naik laju sungguh, sudah paras dada. Kami 3 orang, ada seorang budak kecil. Kg Pantai Seri, rumah dekat kedai runcit.", location: { node_id: "KG-PANTAISERI", place: "Kampung Pantai Seri", district: "Bachok", landmark: "dekat kedai runcit" }, site: "house", situation: "chest_deep", people_total: 3, people_stated: true, vulnerable: { elderly: 0, infants: 0, children: 1, pregnant: 0, disabled: 0, chronic_ill: 0 }, needs: ["rescue_referral"], explicit_quantities: {}, urgency: "critical", life_threatening: true, urgency_reason: "Chest-deep water rising fast with a small child.", dialect_terms: [["laju", "laju"], ["dado", "dada"], ["sore", "seorang"], ["ghumoh", "rumah"]], ambiguities: [] },
    say: "A new life-threatening message arrives from Kg Pantai Seri" },
  { msg: { id: "C02", channel: "sms", sender_id: "S902", text: "Kamik masih kak asrama Durian Mentega, 27 oghang. Makang doh abih lening, budok-budok lapo." },
    ext: { standard_malay: "Kami masih di asrama Durian Mentega, 27 orang. Makanan sudah habis sekarang, budak-budak lapar.", location: { node_id: "KG-DURIANMENTEGA", place: "Kampung Durian Mentega", district: "Kuala Terengganu", landmark: null }, site: "hostel", situation: "none", people_total: 27, people_stated: true, vulnerable: { elderly: 0, infants: 0, children: 25, pregnant: 0, disabled: 0, chronic_ill: 0 }, needs: ["food_pack"], explicit_quantities: {}, urgency: "high", life_threatening: false, urgency_reason: "Hostel food now finished.", dialect_terms: [["kamik", "kami"], ["kak", "di"], ["oghang", "orang"], ["lening", "sekarang"], ["lapo", "lapar"]], ambiguities: [] },
    say: "The Durian Mentega hostel writes again, in Terengganu dialect" },
  { msg: { id: "C03", channel: "whatsapp", sender_id: "S903", text: "Ambo dok Kg Getah Merah. Bini ambo kena kencing manis, insulin doh abih. Kawe 4 oghe. Aye doh masuk ghumoh." },
    ext: { standard_malay: "Saya tinggal di Kg Getah Merah. Isteri saya ada kencing manis, insulin sudah habis. Kami 4 orang. Air sudah masuk rumah.", location: { node_id: "KG-GETAHMERAH", place: "Kampung Getah Merah", district: "Tanah Merah", landmark: null }, site: "house", situation: "none", people_total: 4, people_stated: true, vulnerable: { elderly: 0, infants: 0, children: 0, pregnant: 0, disabled: 0, chronic_ill: 1 }, needs: ["special_medical"], explicit_quantities: {}, urgency: "high", life_threatening: false, urgency_reason: "Diabetic out of insulin, water in the house.", dialect_terms: [["ambo", "saya"], ["bini", "isteri"], ["abih", "habis"], ["kawe", "kami"]], ambiguities: [] },
    say: "A diabetic in Kg Getah Merah runs out of insulin" },
];

function chaos() {
  const w = S.world;
  const busy = S.plan.routes.filter((r) => r.trips.length);
  const options = [];
  // a road on a planned route floods further
  const used = new Set();
  for (const r of busy) for (const t of r.trips) for (let i = 0; i < t.path.length - 1; i++) used.add([t.path[i], t.path[i + 1]].sort().join("|"));
  const roads = w.network.edges.filter((e) => e.status !== "closed" && used.has([e.from, e.to].sort().join("|")) && !e.from.startsWith("DEP") && !e.to.startsWith("DEP"));
  if (roads.length) options.push(() => {
    const e = roads[Math.floor(Math.random() * roads.length)];
    const a = nodeById[e.from].name, b = nodeById[e.to].name;
    if (e.status === "open") { e.status = "flooded_shallow"; e.current_minutes = Math.round(e.dry_minutes * 2); e.passable_by = "high_clearance_only"; return `Water rises on the road ${a} – ${b}. Only 4×4s and lorries can pass now, at half speed.`; }
    e.status = "closed"; e.current_minutes = ""; e.passable_by = "none_boat_only"; return `The road ${a} – ${b} is now cut off. Boat only.`;
  });
  // a busy vehicle breaks down
  if (busy.length > 2) options.push(() => {
    const r = busy[Math.floor(Math.random() * busy.length)];
    w.vehicles.find((v) => v.vehicle_id === r.vehicle.vehicle_id).status = "breakdown";
    return `${r.vehicle.vehicle_id} (${vehName[r.vehicle.type]}, ${r.vehicle.depot_id.replace("DEP-", "Depot ")}) breaks down.`;
  });
  // the van in maintenance comes back
  const v09 = w.vehicles.find((v) => v.vehicle_id === "V09");
  if (v09 && v09.status === "maintenance") options.push(() => { v09.status = "available"; return "Good news for once: V09, the Dungun panel van, is back from maintenance."; });
  // a depot loses stock
  options.push(() => {
    const deps = Object.keys(w.stock).filter((d) => w.stock[d].water_5l > 10);
    if (!deps.length) return null;
    const d = deps[Math.floor(Math.random() * deps.length)];
    const lost = Math.ceil(w.stock[d].water_5l * 0.5);
    w.stock[d].water_5l -= lost;
    return `Water gets into ${d.replace("DEP-", "Depot ")}: ${lost} bottles of drinking water are spoiled.`;
  });
  // a new message
  const unused = CHAOS_MESSAGES.filter((c) => !S.chaosUsed.has(c.msg.id));
  if (unused.length) options.push(() => {
    const c = unused[0]; S.chaosUsed.add(c.msg.id);
    w.messages.push({ ...c.msg, received_at: "2026-12-20T12:4" + (S.chaosUsed.size) + ":00+08:00" });
    S.exts[c.msg.id] = c.ext;
    return `${c.say}: “${c.msg.text}”`;
  });
  let said = null;
  while (!said && options.length) said = options.splice(Math.floor(Math.random() * options.length), 1)[0]();
  const before = S.plan;
  replan();
  const diff = diffPlans(before, S.plan).lines;
  // explain merges for new messages
  const newMsg = S.world.messages[S.world.messages.length - 1];
  let extra = "";
  if (said && said.includes("“")) {
    const inc = S.plan.incidents.find((i) => i.messages.some((m) => m.id === newMsg.id));
    extra = inc.messages.length > 1 ? `Matched to ${inc.messages.filter((m) => m.id !== newMsg.id).map((m) => m.id).join(", ")} as the same incident, so it adds no new delivery of its own. It now ranks #${inc.rank}.` : `New incident, ranked #${inc.rank} of ${S.plan.incidents.length}.`;
  }
  S.events.unshift({ said, extra, diff });
  renderChaosLog(); renderAll();
  toast("Chaos! The plan was rebuilt. Approval reset for changed routes.");
}
function renderChaosLog() {
  $("#chaos-log").innerHTML = S.events.slice(0, 1).map((e) => `<div class="event"><strong>Chaos:</strong> ${esc(e.said)} ${e.extra ? "<br>" + esc(e.extra) : ""}
    ${e.diff.length ? `<ul>${e.diff.slice(0, 8).map((l) => `<li>${esc(l)}</li>`).join("")}${e.diff.length > 8 ? `<li>…and ${e.diff.length - 8} more</li>` : ""}</ul>` : "<br>No delivery changed."}</div>`).join("");
}
$("#chaos").addEventListener("click", () => { showTab("plan"); chaos(); });
$("#reset").addEventListener("click", () => { S = freshState(); replan(); S.changed = new Set(); renderChaosLog(); renderAll(); toast("Back to the original 50 messages"); });

// ---------- inbox ----------
function highlight(text, terms) {
  let html = esc(text);
  const sorted = [...terms].sort((a, b) => b[0].length - a[0].length);
  for (const [w, m] of sorted) {
    if (!w) continue;
    const re = new RegExp(`(^|[^\\p{L}>])(${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=[^\\p{L}]|$)`, "giu");
    html = html.replace(re, (all, pre, word) => `${pre}<span class="term" title="${esc(m)}">${word}</span>`);
  }
  return html;
}
function extractionDl(e) {
  const n = e.location.node_id ? nodeById[e.location.node_id] : null;
  const vul = vulText(e.vulnerable) || "none mentioned";
  const qs = Object.entries(e.explicit_quantities || {}).map(([k, v]) => `${v} ${itemName[k]}`).join(", ");
  return `<dl class="kv">
    <dt>Place</dt><dd>${n ? `${esc(n.name)}, ${esc(n.district)}` : '<span class="bad">not found</span>'}${e.location.landmark ? ` · ${esc(e.location.landmark)}` : ""}</dd>
    <dt>People</dt><dd>${e.people_total ?? "?"}${e.people_stated ? "" : " (not stated, minimum implied)"}</dd>
    <dt>Vulnerable</dt><dd>${esc(vul)}</dd>
    <dt>Needs</dt><dd>${e.needs.length ? e.needs.map((x) => esc(itemName[x] || x)).join(", ") : "none stated"}${qs ? ` <span class="muted">(${esc(qs)})</span>` : ""}</dd>
    <dt>Urgency</dt><dd><span class="badge ${e.urgency}">${e.urgency}</span> ${e.life_threatening ? '<span class="bad small">life-threatening</span>' : ""} <span class="muted">${esc(e.urgency_reason)}</span></dd>
    ${e.situation !== "none" || e.site !== "house" ? `<dt>Tagged</dt><dd>${esc([e.situation !== "none" ? e.situation : "", e.site !== "house" ? e.site : ""].filter(Boolean).join(" · ").replace(/_/g, " "))}</dd>` : ""}
    ${e.ambiguities.length ? `<dt>Guessed</dt><dd class="muted">${e.ambiguities.map(esc).join(" ")}</dd>` : ""}
  </dl>`;
}
function renderInbox() {
  const f = $("#inbox-filter").value;
  const role = {}; for (const inc of S.plan.incidents) for (const m of inc.messages) role[m.id] = { role: m.role, inc, n: inc.messages.length };
  const variety = Object.fromEntries(labels.map((l) => [l.id, l.variety]));
  const rows = [...S.world.messages].filter((m) => f === "all" || (f === "dup" ? role[m.id]?.n > 1 : variety[m.id] === f));
  $("#inbox-note").textContent = `${rows.length} shown · hover a dotted word for its standard Malay`;
  $("#inbox").innerHTML = rows.map((m) => {
    const e = normalizeExtraction(S.exts[m.id]);
    const r = role[m.id];
    const v = variety[m.id] || "new";
    return `<div class="msg"><div><div class="small muted">${m.id} · ${m.received_at.slice(11, 16)} · ${esc(m.channel.replace("_", " "))} · ${esc(v.replace("_", " "))}</div>
      <div class="orig">${highlight(m.text, e.dialect_terms)}</div><div class="std">${esc(e.standard_malay)}</div>
      ${r && r.n > 1 ? `<div class="chips"><span class="chip ${r.role === "duplicate" ? "dup" : r.role === "update" ? "upd" : ""}">${r.role} in a group of ${r.n}: ${r.inc.messages.map((x) => x.id).join(", ")}</span></div>` : ""}</div>
      <div>${extractionDl(e)}</div></div>`;
  }).join("");
}
$("#inbox-filter").addEventListener("change", renderInbox);

// ---------- Loghat Mode ----------
const ex = $("#lg-example");
for (const m of world0.messages) { const L = labels.find((l) => l.id === m.id); if (L.variety === "standard") continue; ex.insertAdjacentHTML("beforeend", `<option value="${m.id}">${m.id} (${L.variety.replace("_", " ")}): ${esc(m.text.slice(0, 70))}…</option>`); }
ex.addEventListener("change", () => { const m = world0.messages.find((x) => x.id === ex.value); if (m) $("#lg-text").value = m.text; });
let loghatCount = 0;

// ---------- requests from NilaiRumah (house damage from photos) ----------
// NilaiRumah puts the request in the link (?nr=base64url JSON). It is untrusted input: only known fields are read,
// text is length-capped and everything shown goes through esc().
const NR_LEVELS = { 0: "Terjejas / Affected", 1: "Rosak ringan / Minor", 2: "Rosak teruk / Major", 3: "Musnah / Destroyed" };
let fromNR = null;
function readNR() {
  const raw = new URLSearchParams(location.search).get("nr");
  if (!raw || raw.length > 4000) return null;
  try {
    const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    const level = Number(p.level);
    if (p.v !== 1 || !(level in NR_LEVELS) || typeof p.text !== "string") return null;
    return {
      level, text: p.text.slice(0, 600), place: String(p.place || "").slice(0, 80),
      waterline_cm: Number.isFinite(p.waterline_cm) ? Math.round(p.waterline_cm) : null,
      confidence: ["high", "medium", "low"].includes(p.confidence) ? p.confidence : null,
    };
  } catch { return null; }
}
fromNR = readNR();
if (fromNR) {
  $("#lg-text").value = fromNR.text;
  const box = $("#lg-from"); box.hidden = false;
  box.innerHTML = `<strong>Request from NilaiRumah.</strong> A photo check rated this house <strong>${esc(NR_LEVELS[fromNR.level])}</strong>${fromNR.waterline_cm != null ? `, waterline about ${fromNR.waterline_cm} cm` : ""}${fromNR.confidence ? ` (${esc(fromNR.confidence)} confidence)` : ""}. Not yet checked by an officer. Press <em>Read it</em> to see where it lands in today's plan.`;
}
const nrApplies = (text) => fromNR && text === fromNR.text.trim();
$("#lg-run").addEventListener("click", async () => {
  const text = $("#lg-text").value.trim();
  if (!text) { toast("Type or choose a message first"); return; }
  const key = $("#lg-key").value.trim();
  const match = world0.messages.find((m) => m.text.trim() === text);
  let ext, source, sourceCls = "";
  $("#lg-status").textContent = "Reading…";
  try {
    if (key) { ext = await extractLive(text, nodes, key, $("#lg-model").value); source = `Live: ${$("#lg-model").selectedOptions[0].text}`; sourceCls = "live"; }
    else if (match) { ext = savedExts[match.id]; source = "Saved Claude run (no key needed)"; }
    else { ext = offlineExtract(text, nodes); source = "Offline word list and rules (add a key for live Claude)"; sourceCls = "offline"; }
  } catch (err) {
    $("#lg-status").textContent = "";
    ext = offlineExtract(text, nodes); source = `Live call failed (${err.message}). Showing the offline reading instead`; sourceCls = "offline";
  }
  $("#lg-status").textContent = "";
  const e = normalizeExtraction(ext);
  // where it lands: an inbox message is already in the plan; a new one is added to a copy of today's world
  const inInbox = match && S.world.messages.some((m) => m.id === match.id) && !key;
  const id = inInbox ? match.id : `L${String(++loghatCount).padStart(2, "0")}`;
  let p2 = S.plan;
  if (!inInbox) {
    const w2 = clone(S.world);
    w2.messages.push({ id, received_at: "2026-12-20T12:44:00+08:00", channel: nrApplies(text) ? "nilairumah" : "loghat_mode", sender_id: "you", text });
    p2 = plan(w2, { ...S.exts, [id]: e }, { mode: "smart", emergencies: S.emergencies });
  }
  const inc = p2.incidents.find((i) => i.messages.some((m) => m.id === id));
  const others = inc.messages.filter((m) => m.id !== id).map((m) => m.id);
  const stops = []; for (const r of p2.routes) for (const t of r.trips) for (const s of t.stops) if (s.inc === inc.id) stops.push({ r, s });
  const hand = p2.handoffs.filter((h) => h.inc === inc.id);
  let whyMatch = "";
  if (others.length) {
    const sc = pairScore({ ext: e }, { ext: normalizeExtraction(S.exts[others[0]]) });
    whyMatch = ` Why: ${sc.why.join("; ")}.`;
  }
  $("#lg-out").innerHTML = `<span class="source ${sourceCls}">${esc(source)}</span>
    <h3>Message</h3><div class="big-text">${highlight(text, e.dialect_terms)}</div>
    ${e.dialect_terms.length ? `<div class="chips">${e.dialect_terms.map(([w, m]) => `<span class="chip">${esc(w)} → ${esc(m)}</span>`).join("")}</div>` : ""}
    <h3>Standard Malay</h3><div class="big-text">${esc(e.standard_malay)}</div>
    <h3>Extracted</h3>${extractionDl(e)}
    ${nrApplies(text) ? `<h3>House damage</h3><p>${esc(NR_LEVELS[fromNR.level])}, from a NilaiRumah photo check. It does not change the ranking: relief goes by urgency and risk to life, and the damage level is passed on for the repair-aid claim.</p>` : ""}
    <h3>Where it lands in today's plan</h3><div class="landing">
      ${inInbox ? `<p>This is inbox message <strong>${id}</strong>, already in today's plan.</p>` : ""}
      ${others.length ? `<p><strong>Same incident as ${others.join(", ")}.</strong> They are merged, not served twice.${esc(whyMatch)}</p>` : inInbox ? "" : `<p><strong>New incident.</strong></p>`}
      <p>Ranked <strong>#${inc.rank} of ${p2.incidents.length}</strong> (${inc.urgency}${inc.life_threatening ? ", life-threatening" : ""}).</p>
      ${stops.length ? `<p>${stops.map((d) => `${d.r.vehicle.vehicle_id} (${vehName[d.r.vehicle.type]}) arrives at ${fmtMin(d.s.arrive)} with ${Object.entries(d.s.items).map(([it, n]) => `${n} ${itemName[it].toLowerCase()}`).join(", ")}`).join("; ")}.</p>` : ""}
      ${hand.length ? `<p>For a person: ${hand.map((h) => esc(h.text)).join("; ")}.</p>` : ""}
      ${!stops.length && !hand.length ? `<p>${Object.keys(inc.quantities).length ? "No vehicle can reach it before the end of the shift with the stock left." : "No delivery needed."}</p>` : ""}
    </div>
    ${inInbox ? "" : `<div class="row" style="margin-top:12px"><button class="primary" id="lg-add">Add to today's queue</button><span class="muted small">Adds it to the Plan tab for this visit only.</span></div>`}`;
  if (!inInbox) $("#lg-add").onclick = () => {
    S.world.messages.push({ id, received_at: "2026-12-20T12:44:00+08:00", channel: nrApplies(text) ? "nilairumah" : "loghat_mode", sender_id: "you", text });
    S.exts[id] = e; replan(); renderAll(); showTab("plan"); toast(`${id} added and the plan rebuilt`);
  };
});

// ---------- results ----------
function pct(x) { return x == null ? "n/a" : (x * 100).toFixed(1) + "%"; }
function renderResults() {
  const r = fullReport(world0, labels, savedExts);
  const offExts = Object.fromEntries(world0.messages.map((m) => [m.id, offlineExtract(m.text, nodes)]));
  const o = fullReport(world0, labels, offExts);
  const varietyRow = (name, a, b) => `<tr><td>${name}</td><td class="num">${a.n}</td><td class="num">${pct(a.overall)}</td><td class="num">${pct(a.place)}</td><td class="num">${pct(a.people)}</td><td class="num">${pct(a.needs)}</td><td class="num">${pct(a.urgency)}</td><td class="num muted">${pct(b.overall)}</td></tr>`;
  const c = r.cmp;
  const cmpRow = (label, k, better = "lower") => {
    const a = c.smart[k], b = c.fcfs[k], m = c.ranked[k];
    const win = better === "lower" ? a < Math.min(b, m) : a > Math.max(b, m);
    return `<tr><td>${label}</td><td class="num ${win ? "good" : ""}">${a}</td><td class="num">${m}</td><td class="num">${b}</td></tr>`;
  };
  $("#results").innerHTML = `
  <div class="panel"><div class="panel-head"><h2>Tracker targets</h2><span class="muted">Saved Claude run, 50 labelled messages. Re-run any time with <code>node scripts/evaluate.mjs</code></span></div>
    <table class="targets"><tr><th>Target</th><th>Goal</th><th>Result</th><th></th></tr>
    ${r.targets.map((t) => `<tr><td>${t.name}</td><td>${t.target}</td><td>${t.fmt === "pct" ? pct(t.value) : esc(t.value)}</td><td class="${t.pass ? "pass" : "fail"}">${t.pass ? "Pass" : "Not yet"}</td></tr>`).join("")}</table>
    <p class="note" style="margin-top:12px"><strong>Read these with care.</strong> The dialect messages have not been checked by a native speaker yet. The duplicate rules and the offline word list were written while looking at these same 50 messages, so there is no held-out test set, and the saved run came from the same model family that helped write the data. Expect lower numbers on new, real messages.</p></div>
  <div class="panel"><div class="panel-head"><h2>Key details correct</h2><span class="muted">Place, head count, needs and urgency, each compared with the label</span></div>
    <table><tr><th>Messages</th><th class="num">n</th><th class="num">All four</th><th class="num">Place</th><th class="num">People</th><th class="num">Needs</th><th class="num">Urgency</th><th class="num">Offline rules</th></tr>
    ${varietyRow("Kelantan and Terengganu dialect", r.extraction.dialect, o.extraction.dialect)}${varietyRow("Standard Malay", r.extraction.standard, o.extraction.standard)}${varietyRow("Mixed with English", r.extraction.mixed_english, o.extraction.mixed_english)}${varietyRow("All", r.extraction.all, o.extraction.all)}</table>
    <p class="small muted">Misses in the Claude run: ${r.extraction.rows.filter((x) => !(x.place && x.people && x.needs && x.urgency)).map((x) => `${x.id} (${["place", "people", "needs", "urgency"].filter((f) => !x[f]).join(", ")})`).join("; ")}. Most misses are needs the labels add by implication, such as drinking water for a family that is cut off, when the message itself did not ask for it.</p></div>
  <div class="panel"><div class="panel-head"><h2>Duplicates</h2></div>
    <p>Caught <strong>${r.dup.caught} of ${r.dup.true_pairs}</strong> duplicate pairs (${pct(r.dup.recall)}), with ${r.dup.false_pairs.length} wrong merges. Of ${r.dup.hard_negative_pairs} hard negatives (other families in the same kampung), ${r.dup.hard_negatives_merged.length} were merged by mistake. The 50 messages become ${fullPlanCount()} incidents.</p></div>
  <div class="panel"><div class="panel-head"><h2>Life-threatening cases</h2></div>
    <p>${r.life.messages} messages about ${r.life.incidents} incidents. Ranked low: <strong>${r.life.ranked_low.length}</strong>. All of them sit in the top ${r.life.worst_rank} of the queue, and each goes to the rescue referral list for a person to pass on.</p></div>
  <div class="panel"><div class="panel-head"><h2>Where the gain comes from</h2><span class="muted">Same vehicles, stock and roads. One planning round at 12:45.</span></div>
    <table><tr><th>Measure</th><th class="num">BantuBanjir (merge + rank + plan)</th><th class="num">Rank only, no merging</th><th class="num">First come, first served</th></tr>
    ${cmpRow("Urgency-weighted average wait (min)", "weighted_avg_wait_min")}
    ${cmpRow("Average wait, critical and high incidents (min)", "avg_urgent_wait_min")}
    ${cmpRow("Critical and high incidents reached today (of " + c.smart.urgent_total + ")", "urgent_served", "higher")}
    ${cmpRow("Items sent twice to the same incident", "wasted_items_on_duplicates")}
    ${cmpRow("Stops driven", "stops")}
    ${cmpRow("Vehicle minutes", "vehicle_minutes")}</table>
    <p><strong>What the middle column shows:</strong> ranking by urgency without merging duplicates is no better than first come, first served. Urgent families are reported several times, so their duplicates jump the queue too and use up ${c.ranked.wasted_items_on_duplicates} items and van time. The gain comes from merging and ranking together.</p>
    <p class="small muted">Not yet tested: an LLM planning everything on its own, with no optimiser. <code>scripts/run_llm_planner.mjs</code> asks Claude for the whole plan, replays it on the real roads, stock and shifts, lists every rule it breaks, and scores it the same way. It needs an API key, so it has not been run yet.</p>
    <p class="small muted">An incident not reached today is counted as waiting until 08:00 the next morning. Weights: critical 8, high 4, medium 2, low 1. First come, first served treats every message as its own job, so duplicate reports use up stock and van time.</p></div>`;
  $("#results").dataset.done = "1";
}
function fullPlanCount() { return plan(world0, savedExts, { mode: "smart" }).incidents.length; }

// ---------- about ----------
$("#about").innerHTML = `
<h2>What this is</h2>
<p>BantuBanjir turns messy flood relief requests, many in Kelantan or Terengganu dialect, into one delivery plan that a person checks and approves. It pairs an LLM, which reads the messages, with an optimiser, which decides who gets what, from which depot, on which vehicle, by which road.</p>
<p>Everything here is simulated: the senders, kampung names, head counts and the flood itself are invented. District towns are real but positions and road times are rough. Nothing is sent anywhere.</p>
<h2>The steps</h2>
<ol>
<li><strong>Read.</strong> The LLM turns each message into a record: standard Malay meaning, place (matched to a list of known places), head count, who is vulnerable, needs, urgency and the dialect words it translated. The site shows a saved Claude run of all 50 messages so it works without a key. Loghat Mode can call Claude live with your own key, or fall back to an offline word list.</li>
<li><strong>Merge duplicates.</strong> Messages about the same place are compared on head count, the situation (someone on a roof, a woman in labour), the site (a surau, a relief centre), who is vulnerable and needs. Strong matches become one incident. Later messages with new needs, a new count or higher urgency are kept as updates, not thrown away.</li>
<li><strong>Rank.</strong> Each incident gets a score from its urgency, any risk to life, and vulnerable people. A person can flag any incident as an emergency, which puts it first.</li>
<li><strong>Hand off what a van can't do.</strong> Rescues, specialist medicine, places with no road in and messages with no location go to a list for a person. Nothing is dispatched automatically.</li>
<li><strong>Plan.</strong> Stock is given out in priority order from the nearest depot that has it. Each delivery then goes to whichever vehicle can get there soonest, given road flooding (panel vans need open roads; 4×4s and lorries can use shallow-flooded ones), capacity and shift end. Vehicles can load at any depot.</li>
<li><strong>Approve.</strong> A person approves or holds each route and ticks off each referral. Only then can the plan be approved, and even then nothing is sent.</li>
</ol>
<h2>Requests from NilaiRumah</h2>
<p><a href="https://akmalz07.github.io/nilairumah/">NilaiRumah</a> estimates how badly a flooded house is damaged from photos. Its result page can open BantuBanjir with a relief request already written in standard Malay, carried in the link itself. Loghat Mode reads it like any other message and shows the damage level beside it. The level does not change the ranking, which stays on urgency and risk to life.</p>
<h2>Chaos Button</h2>
<p>Throws one random problem at the plan: a road floods or closes, a vehicle breaks down, a depot loses stock, the spare van comes back, or a new message arrives (sometimes a duplicate, to show it being merged). The plan is rebuilt and the changes are listed. Routes that changed need approval again.</p>
<h2>Limits</h2>
<ul>
<li>The dialect messages still need checking by native speakers.</li>
<li>The duplicate rules and offline word list were tuned on the same 50 messages they are scored on.</li>
<li>One planning round, at 12:45, with all messages known. A real system would re-plan as messages arrive.</li>
<li>The router is a priority-first greedy method, not an exact optimiser. It is fast and easy to explain, but it can miss better routes.</li>
</ul>
<p><a href="https://github.com/akmalz07/bantubanjir">Code and README on GitHub</a></p>`;

replan(); S.changed = new Set();
renderAll();
if (fromNR) showTab("loghat");
