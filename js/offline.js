// Offline extractor: a word list and keyword rules, no LLM.
// Used in Loghat Mode when no API key is given, and as a baseline on the Results tab.
// It is deliberately simple, so the gap between it and the LLM run is visible.

export const GLOSSARY = {
  // Kelantan
  ambo: "saya", ado: "ada", kawe: "kami", oghe: "orang", ore: "orang", ghumoh: "rumah", aye: "air", doh: "sudah", dok: "duduk / tidak",
  make: "makan", beghah: "beras", nga: "dan", hanta: "hantar", tulong: "tolong", mitok: "minta", budok: "budak", kecik: "kecil",
  duo: "dua", tigo: "tiga", limo: "lima", ateh: "atas", dio: "dia", tuo: "tua", "tok leh": "tidak boleh", beghenang: "berenang",
  sakik: "sakit", jale: "jalan", aghi: "hari", takdok: "tiada", tokdok: "tiada", abih: "habis", sebeloh: "sebelah", deghah: "deras",
  "sapo-sapo": "sesiapa", jugok: "juga", jah: "sahaja", ubak: "ubat", nyamok: "nyamuk", mulo: "mula", loni: "sekarang", dado: "dada",
  keghing: "kering", kalu: "kalau", daghoh: "darah", terlepah: "terlepas", napah: "nafas", bawok: "bawa", beranok: "bersalin / beranak",
  bini: "isteri", putuh: "putus", kakok: "kakak", laki: "suami", kato: "kata", anok: "anak", panah: "panas", kluar: "keluar",
  sore: "seorang", ombok: "ombak", serentok: "serentak", kelate: "Kelantan", ayoh: "ayah", buleh: "boleh", taha: "tahan",
  // Terengganu
  kamik: "kami", oghang: "orang", kak: "di", ayer: "air", pong: "pun", ade: "ada", mung: "awak", lening: "sekarang", tue: "tua",
  makang: "makan", minung: "minum", selimuk: "selimut", rumoh: "rumah", "dop ade": "tiada", semalang: "semalam", jalang: "jalan",
  terkandah: "terkandas", bulang: "bulan", cepak: "cepat", gile: "sangat", die: "dia", imang: "imam", tidok: "tidur", bantuang: "bantuan",
  royak: "beritahu", tilang: "tilam", tido: "tidur", atah: "atas", dekak: "dekat", sekoloh: "sekolah", sape: "sesiapa", lapo: "lapar",
  nangih: "menangis", rendoh: "rendah", sunggoh: "sungguh", cume: "cuma", mintok: "minta", semue: "semua", jambatang: "jambatan",
  dalang: "dalam", nok: "hendak", kelua: "keluar",
};

const NUM = { satu: 1, se: 1, sorang: 1, seorang: 1, dua: 2, duo: 2, tiga: 3, tigo: 3, empat: 4, pat: 4, lima: 5, limo: 5, enam: 6, nam: 6, tujuh: 7, lapan: 8, sembilan: 9, sepuluh: 10 };

const NEED_RULES = [
  ["food_pack", /\b(make|makan|makang|makanan|beras|beghah|lapar|lapo)\b/],
  ["water_5l", /\b(air|aye|ayer)\s+(minum|minung|minuman|bersih)|drinking water|\bair minuman\b/],
  ["baby_milk", /\bsusu\b/],
  ["diapers", /\b(lampin|pampers|diaper)/],
  ["blanket", /\b(selimut|selimuk)\b/],
  ["clothing_pack", /\bbaju\b|pakaian/],
  ["sleeping_mat", /\b(tilam|tilang|tikar)\b/],
  ["hygiene_kit", /tuala wanita|kebersihan|ubat nyamuk|ubak nyamok/],
  ["candle_torch", /\b(lilin|lampu suluh|torch)\b/],
  ["special_medical", /insulin|dialisis|cuci da(r|gh)/],
  ["medical_kit", /\b(ubat|ubak)\b(?! nyamuk| nyamok)|ubat demam|ubak demam/],
];
const DANGER = [
  ["on_roof", /bumbung/], ["labour", /beranok|bersalin|nok beranok|sakit hendak bersalin/], ["dialysis", /dialisis|cuci da(r|gh)/],
  ["bedridden", /terlantar/], ["wheelchair_alone", /kerusi roda|\boku\b/], ["chest_deep", /paras (dada|dado)/],
  ["trapped_vehicle", /tersangkut|kereta.*dalang|kereta.*dalam/], ["unreachable", /(dok|tak|tidak) jawab/],
  ["sick_child", /demam panah|demam panas/],
];
const SITES = [["relief_centre", /\bpps\b/], ["surau", /\bsurau\b(?! .*rumah)/], ["mosque", /\bmasjid\b/], ["community_hall", /balai raya/], ["hostel", /asrama/], ["village", /seluruh kampung|terputus hubungan|belum ade (bantuang|sape)/]];

export function toStandard(text) {
  let out = text;
  const keys = Object.keys(GLOSSARY).sort((a, b) => b.length - a.length);
  const found = [];
  for (const k of keys) {
    const re = new RegExp(`(^|[^\\p{L}])(${k})(?=[^\\p{L}]|$)`, "giu");
    out = out.replace(re, (m, pre, w) => {
      found.push([w, GLOSSARY[k]]);
      const std = GLOSSARY[k].split(" / ")[0];
      return pre + (w[0] === w[0].toUpperCase() ? std[0].toUpperCase() + std.slice(1) : std);
    });
  }
  return { text: out, terms: dedupe(found) };
}
const dedupe = (pairs) => { const s = new Set(); return pairs.filter(([w]) => (s.has(w.toLowerCase()) ? false : s.add(w.toLowerCase()))); };

export function offlineExtract(text, nodes) {
  const t = text.toLowerCase();
  const std = toStandard(text);
  const s = std.text.toLowerCase();
  // place: match kampung names, with a few dialect spellings
  const norm = (x) => x.toLowerCase().replace(/^(kampung|kg\.?)\s+/, "").replace(/gh/g, "r").replace(/o\b/g, "a");
  const hay = " " + t.replace(/gh/g, "r").replace(/limo/g, "lima") + " ";
  let node = null;
  for (const n of nodes.filter((n) => n.type === "kampung")) if (hay.includes(norm(n.name))) { node = n; break; }
  // people
  let people = null;
  const m = s.match(/(\d+)\s*(lebih\s*)?(orang|mangsa|penduduk|beranak|pelajar)/) || s.match(/(anggaran|lebih kurang|lebih)\s+(\d+)/);
  if (m) people = Number(m[1] && /\d/.test(m[1]) ? m[1] : m[2]);
  if (people == null) for (const [w, n] of Object.entries(NUM)) if (new RegExp(`\\b${w}\\s+(orang|oghe|oghang)\\b`).test(t)) { people = n; break; }
  if (people == null && /laki bini|suami isteri|aku nga bini/.test(t)) people = 2;
  const stated = people != null;
  // needs
  const needs = NEED_RULES.filter(([, re]) => re.test(s) || re.test(t)).map(([k]) => k);
  const situation = (DANGER.find(([, re]) => re.test(t) || re.test(s)) || ["none"])[0];
  const lt = situation !== "none";
  if (lt && !needs.includes("rescue_referral")) needs.push("rescue_referral");
  const site = (SITES.find(([, re]) => re.test(t)) || ["house"])[0];
  // vulnerable
  const v = { elderly: 0, infants: 0, children: 0, pregnant: 0, disabled: 0, chronic_ill: 0 };
  if (/\b(tua|tuo|tue|warga emas|nenek|pakcik)\b|\btok (kawe|saya)/.test(t + " " + s)) v.elderly = 1;
  if (/\b(bayi|baby)\b|\d+\s*bulan/.test(s)) v.infants = 1;
  if (/\b(budak|budok|anak|anok|kanak)/.test(t + " " + s)) v.children = 1;
  if (/mengandung|bersalin|beranok/.test(t)) v.pregnant = 1;
  if (/\boku\b|kerusi roda|tak boleh (ber)?jalan|tidak boleh (ber)?jalan|tok leh jale|terlantar/.test(t + " " + s)) v.disabled = 1;
  if (/insulin|darah tinggi|kencing manis|dialisis/.test(t)) v.chronic_ill = 1;
  // urgency
  let urgency = "medium";
  if (lt) urgency = "critical";
  else if (/pinggang|peha|habis|abih|tiada makan|takdok|dop ade|terkandas|terkandah|terputus|terputuh|lapar|lapo|cepat/.test(t + " " + s)) urgency = "high";
  else if (/buku lali|kalau ada|kalu ado|ok lagi|masih ok/.test(t + " " + s)) urgency = "low";
  return {
    standard_malay: std.text,
    location: { node_id: node ? node.node_id : null, place: node ? node.name : null, district: node ? node.district : null, landmark: null },
    site, situation, people_total: people || 1, people_stated: stated, vulnerable: v, needs, explicit_quantities: {},
    urgency, life_threatening: lt,
    urgency_reason: lt ? `Danger words found (${situation.replace(/_/g, " ")}).` : "Keyword rules.",
    dialect_terms: std.terms, ambiguities: node ? [] : ["No known kampung name found."],
  };
}
