// =====================================================================
//  Maison — calculs du budget et lecture des relevés bancaires
//  Ce fichier ne parle pas à Firebase : il ne fait que calculer.
//  Il est testé à part (tests/budget-core.test.mjs).
//  Les montants sont toujours en centimes (nombres entiers).
// =====================================================================

// ---------- Catégories de dépenses ----------
export const BCATS = [
  ['logement', 'Logement'],
  ['energie', 'Factures et énergie'],
  ['telecom', 'Télécommunications'],
  ['abos', 'Abonnements'],
  ['courses', 'Courses alimentaires'],
  ['boucherie', 'Boucherie et alimentation spécialisée'],
  ['transport', 'Transport'],
  ['sante', 'Santé'],
  ['animaux', 'Animaux'],
  ['sorties', 'Restaurants et sorties'],
  ['shopping', 'Shopping'],
  ['loisirs', 'Loisirs'],
  ['epargne', 'Épargne'],
  ['revenus', 'Revenus'],
  ['autres', 'Autres dépenses'],
];
export const BCAT_KEYS = BCATS.map(([k]) => k);
export const bcatLabel = (k) => (BCATS.find(([c]) => c === k) || BCATS[BCATS.length - 1])[1];
// Catégories qui sont des dépenses de consommation (ni épargne, ni revenus)
export const SPEND_CATS = BCAT_KEYS.filter((k) => k !== 'epargne' && k !== 'revenus');

// Nature d'une opération : seules les dépenses et les remboursements comptent dans le « réel »
export const NATURES = [
  ['expense', 'Dépense'],
  ['refund', 'Remboursement'],
  ['income', 'Revenu'],
  ['internal', 'Entre nos comptes'],
  ['saving', 'Vers l\'épargne'],
];
export const NATURE_KEYS = NATURES.map(([k]) => k);
export const natureLabel = (k) => (NATURES.find(([c]) => c === k) || NATURES[0])[1];

// Type d'opération bancaire
export const KINDS = [['card', 'Carte'], ['debit', 'Prélèvement'], ['transfer', 'Virement'], ['withdrawal', 'Retrait'], ['other', 'Autre']];
export const KIND_KEYS = KINDS.map(([k]) => k);
export const kindLabel = (k) => (KINDS.find(([c]) => c === k) || KINDS[KINDS.length - 1])[1];

// ---------- Petits outils ----------
const isCents = (x) => Number.isInteger(x) && x >= 0;
export const centsOf = (x) => (isCents(x) ? x : 0);
const pad = (n) => String(n).padStart(2, '0');
export function monthKeyOf(y, m) { return `${y}-${pad(m)}`; }
export function addMonthKey(mk, n) {
  const [y, m] = mk.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return monthKeyOf(d.getFullYear(), d.getMonth() + 1);
}

// =====================================================================
//  Partage au prorata des revenus (logique d'origine, inchangée)
// =====================================================================
// La première personne verse l'arrondi de sa part, la seconde prend le reste :
// les deux montants tombent toujours pile sur le total, au centime près.
export function splitByIncome(total, incomeA, incomeB) {
  const a = centsOf(incomeA), b = centsOf(incomeB);
  const revenue = a + b;
  if (!revenue || !Number.isInteger(total)) return [0, 0];
  const pa = Math.round((total * a) / revenue);
  return [pa, total - pa];
}
// Pourcentages affichés (à 0,1 % près) : le second complète à 100, pour que l'affichage tombe juste lui aussi
export function sharePercents(incomeA, incomeB) {
  const a = centsOf(incomeA), b = centsOf(incomeB);
  const revenue = a + b;
  if (!revenue) return [0, 0];
  const pa = Math.round((a / revenue) * 1000) / 10;
  return [pa, Math.round((100 - pa) * 10) / 10];
}

// =====================================================================
//  Budget d'un mois
// =====================================================================
// Un mois enregistré a la forme :
//   { incomes: {uid: c}, fixed: [{id, label, amount, cat?, recurring?}], groceries: c,
//     plan: {categorie: c}, margin: c, balance: c|null }
// Un mois sans fiche est déduit du dernier mois enregistré avant lui
// (charges récurrentes seulement), ou à défaut des réglages d'avant la version 4.

export function cleanFixed(list) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && typeof f.label === 'string' && f.label.trim())
    .map((f) => ({
      id: typeof f.id === 'string' ? f.id : '',
      label: f.label,
      amount: centsOf(f.amount),
      ...(BCAT_KEYS.includes(f.cat) ? { cat: f.cat } : {}),
      recurring: f.recurring !== false,
    }));
}
export function cleanPlan(p) {
  const out = {};
  if (p && typeof p === 'object') for (const [k, v] of Object.entries(p)) if (SPEND_CATS.includes(k) && isCents(v) && v > 0) out[k] = v;
  return out;
}

export function deriveMonth(mk, months, settings) {
  const M = months || {};
  if (M[mk]) return { ...normalizeMonth(M[mk]), source: 'month' };
  const prev = Object.keys(M).filter((k) => k < mk).sort().pop();
  if (prev) {
    const p = normalizeMonth(M[prev]);
    return { ...p, fixed: p.fixed.filter((f) => f.recurring), balance: null, source: 'carried', from: prev };
  }
  return { ...normalizeMonth(settings || {}), balance: null, source: 'legacy' };
}
export function normalizeMonth(x) {
  const incomes = {};
  if (x.incomes && typeof x.incomes === 'object') for (const [u, v] of Object.entries(x.incomes)) if (isCents(v)) incomes[u] = v;
  return {
    incomes,
    fixed: cleanFixed(x.fixed),
    groceries: centsOf(x.groceries),
    plan: cleanPlan(x.plan),
    margin: centsOf(x.margin),
    balance: Number.isInteger(x.balance) ? x.balance : null,
  };
}

// Montant à financer sur le compte commun.
// Charges fixes + enveloppes (dont les courses) + dépenses ponctuelles + marge de sécurité.
export function plannedTotals(month, spendsOfMonth) {
  const sumFixed = month.fixed.reduce((n, f) => n + centsOf(f.amount), 0);
  const sumPlan = Object.values(month.plan).reduce((n, v) => n + centsOf(v), 0);
  const sumEnvelopes = centsOf(month.groceries) + sumPlan;
  const sumSpends = (spendsOfMonth || []).reduce((n, x) => n + centsOf(x.amount), 0);
  const expenses = sumFixed + sumEnvelopes + sumSpends;
  const margin = centsOf(month.margin);
  return { sumFixed, sumEnvelopes, sumSpends, expenses, margin, toFund: expenses + margin };
}

// =====================================================================
//  Prévisionnel et réel, par catégorie
// =====================================================================
// Le réel ne compte que les dépenses (et les remboursements, en moins).
// Virements entre nos comptes, épargne et revenus n'y entrent jamais.
export function realAmount(op) {
  if (!op || op.deleted) return 0;
  if (op.nature !== 'expense' && op.nature !== 'refund') return 0;
  return Number.isInteger(op.amount) ? -op.amount : 0;
}

export function byCategory(month, spendsOfMonth, opsOfMonth, guess = guessCategory) {
  const planned = {}, real = {};
  const add = (o, k, v) => { o[k] = (o[k] || 0) + v; };
  for (const f of month.fixed) add(planned, f.cat || guess(f.label) || 'logement', centsOf(f.amount));
  if (month.groceries) add(planned, 'courses', month.groceries);
  for (const [k, v] of Object.entries(month.plan)) add(planned, k, v);
  for (const x of spendsOfMonth || []) add(planned, guess(x.label) || 'autres', centsOf(x.amount));
  for (const op of opsOfMonth || []) {
    const v = realAmount(op);
    if (v) add(real, SPEND_CATS.includes(op.cat) ? op.cat : 'autres', v);
  }
  const rows = SPEND_CATS
    .filter((k) => planned[k] || real[k])
    .map((k) => {
      const p = planned[k] || 0, r = real[k] || 0;
      return { cat: k, planned: p, real: r, diff: p - r, pct: p ? Math.round((r / p) * 100) : null };
    });
  const totalPlanned = rows.reduce((n, x) => n + x.planned, 0);
  const totalReal = rows.reduce((n, x) => n + x.real, 0);
  return { rows, totalPlanned, totalReal };
}

// Sommes d'un mois pour la synthèse
export function monthFlows(opsOfMonth) {
  let real = 0, saving = 0, internalIn = 0, internalOut = 0, income = 0;
  for (const op of opsOfMonth || []) {
    if (!op || op.deleted || !Number.isInteger(op.amount)) continue;
    real += realAmount(op);
    if (op.nature === 'saving') saving += -op.amount;
    if (op.nature === 'internal') { if (op.amount > 0) internalIn += op.amount; else internalOut += -op.amount; }
    if (op.nature === 'income') income += op.amount;
  }
  return { real, saving, internalIn, internalOut, income };
}

// =====================================================================
//  Épargne
// =====================================================================
export function savingProgress(g) {
  const target = centsOf(g.target), saved = centsOf(g.saved), monthly = centsOf(g.monthly);
  const pct = target ? Math.min(100, Math.round((saved / target) * 100)) : 0;
  const left = Math.max(0, target - saved);
  const monthsLeft = monthly && left ? Math.ceil(left / monthly) : (left ? null : 0);
  return { target, saved, monthly, pct, left, monthsLeft };
}

// =====================================================================
//  Lecture des relevés bancaires (CSV)
// =====================================================================
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_OPS = 3000;

// Le texte arrive en UTF-8 ou en Windows-1252 (fréquent dans les banques françaises)
export function decodeBytes(buf) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('windows-1252').decode(buf); }
  return text.replace(/^﻿/, '');
}

// Vérifie qu'un fichier ressemble bien à du texte (pas un binaire renommé)
export function looksLikeText(text) {
  if (!text || /\u0000/.test(text.slice(0, 4000))) return false;
  const sample = text.slice(0, 4000);
  const odd = (sample.match(/[\u0001-\u0008\u000E-\u001F]/g) || []).length;
  return odd < 5;
}

function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 25);
  let best = ';', bestScore = -1;
  for (const d of [';', '\t', ',', '|']) {
    const counts = lines.map((l) => countOutsideQuotes(l, d));
    const used = counts.filter((c) => c > 0);
    if (!used.length) continue;
    // On préfère un séparateur présent sur beaucoup de lignes, avec un nombre stable
    const freq = {};
    for (const c of used) freq[c] = (freq[c] || 0) + 1;
    const stable = Math.max(...Object.values(freq));
    const score = stable * 10 + used.length + (d === ';' ? 1 : 0);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}
function countOutsideQuotes(line, d) {
  let n = 0, q = false;
  for (const ch of line) { if (ch === '"') q = !q; else if (ch === d && !q) n++; }
  return n;
}

export function parseCsv(text) {
  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delimiter) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return { delimiter, rows: rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c)) };
}

const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export function parseDate(s) {
  const t = String(s || '').trim();
  let y, m, d, x;
  if ((x = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})\b/))) {
    [d, m, y] = [+x[1], +x[2], +x[3]];
    if (y < 100) y += 2000;
  } else return null;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

// « -1 234,56 € », « 1234.56 », « (12,30) », « 12,30- » -> centimes signés
export function parseAmount(s) {
  let t = String(s || '').replace(/[\s\u00a0\u202f']/g, '').replace(/€|EUR/gi, '').replace(/\u2212/g, '-');
  if (!t) return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  if (t.endsWith('-')) { neg = !neg; t = t.slice(0, -1); }
  if (t.startsWith('-')) { neg = !neg; t = t.slice(1); } else if (t.startsWith('+')) t = t.slice(1);
  if (!/^\d[\d.,]*$/.test(t)) return null;
  // Le séparateur décimal est le dernier , ou . suivi d'un ou deux chiffres ; les autres sont des milliers
  let intPart = t, frac = '';
  const m = t.match(/^(.*)[.,](\d{1,2})$/);
  if (m) { intPart = m[1]; frac = m[2]; }
  if (!/^\d{1,3}([.,]?\d{3})*$|^\d+$/.test(intPart)) return null;
  intPart = intPart.replace(/[.,]/g, '');
  const c = Number(intPart) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isFinite(c) || c > 100000000) return null;
  return neg ? -c : c;
}

// Repère la ligne d'en-tête et le rôle de chaque colonne
export function detectColumns(rows) {
  const isDateH = (c) => /date/.test(c) && !/valeur|value/.test(c);
  const isLabelH = (c) => /libell|label|description|intitul|detail|objet|beneficiaire|motif|nature de l/.test(c) && !/categ|devise|currency|account|compte/.test(c);
  const isAmountH = (c) => /montant|amount|somme/.test(c) && !/devise|currency/.test(c);
  const isDebitH = (c) => /^debit|debit\b/.test(c);
  const isCreditH = (c) => /^credit|credit\b/.test(c);
  const isTypeH = (c) => /^type|type d.?operation|type operation|moyen de paiement/.test(c);
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const h = rows[i].map(norm);
    let date = h.findIndex(isDateH);
    if (date < 0) date = h.findIndex((c) => /date/.test(c));
    const amount = h.findIndex(isAmountH);
    const debit = h.findIndex(isDebitH), credit = h.findIndex(isCreditH);
    if (date < 0 || (amount < 0 && (debit < 0 || credit < 0))) continue;
    const labels = h.map((c, j) => (isLabelH(c) && j !== date ? j : -1)).filter((j) => j >= 0);
    const type = h.findIndex((c, j) => isTypeH(c) && !labels.includes(j));
    if (!labels.length) {
      // Pas de libellé nommé : la plus longue colonne de texte fera l'affaire
      const sample = rows.slice(i + 1, i + 6);
      const lens = h.map((_, j) => (j === date || j === amount || j === debit || j === credit ? -1 : sample.reduce((n, r) => n + (r[j] || '').length, 0)));
      const best = lens.indexOf(Math.max(...lens));
      if (best >= 0 && lens[best] > 0) labels.push(best);
    }
    if (!labels.length) continue;
    return { header: i, date, labels, amount: amount >= 0 ? amount : -1, debit: amount >= 0 ? -1 : debit, credit: amount >= 0 ? -1 : credit, type };
  }
  // Sans en-tête (certaines banques) : on devine à partir des premières lignes
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const r = rows[i];
    const date = r.findIndex((c) => parseDate(c));
    if (date < 0) continue;
    const amount = r.findIndex((c, j) => j !== date && /[.,]\d{2}\b/.test(c) && parseAmount(c) !== null);
    if (amount < 0) continue;
    const texts = r.map((c, j) => (j !== date && j !== amount && c && parseAmount(c) === null && !parseDate(c) ? j : -1)).filter((j) => j >= 0);
    if (!texts.length) continue;
    const longest = texts.sort((a, b) => (r[b] || '').length - (r[a] || '').length);
    return { header: i - 1, date, labels: [longest[0]], amount, debit: -1, credit: -1, type: longest.length > 1 && (r[longest[1]] || '').length < 20 ? longest[1] : -1 };
  }
  return null;
}

function joinLabels(parts) {
  const out = [];
  for (const p of parts.map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean)) {
    if (out.some((o) => norm(o).includes(norm(p)))) continue;
    for (let k = out.length - 1; k >= 0; k--) if (norm(p).includes(norm(out[k]))) out.splice(k, 1);
    out.push(p);
  }
  return out.join(' · ');
}

// Lit le texte d'un relevé. Rend { ops, skipped, cols } ou { error }.
export function readStatement(text, forcedCols) {
  if (!looksLikeText(text)) return { error: 'not-text' };
  const { rows } = parseCsv(text);
  if (!rows.length) return { error: 'empty' };
  const cols = forcedCols || detectColumns(rows);
  if (!cols) return { error: 'columns', rows: rows.slice(0, 8) };
  const ops = [];
  let skipped = 0;
  for (let i = cols.header + 1; i < rows.length; i++) {
    const r = rows[i];
    const date = parseDate(r[cols.date]);
    let amount = null;
    if (cols.amount >= 0) amount = parseAmount(r[cols.amount]);
    else {
      const de = parseAmount(r[cols.debit]), cr = parseAmount(r[cols.credit]);
      if (de) amount = -Math.abs(de);
      else if (cr) amount = Math.abs(cr);
    }
    const label = joinLabels(cols.labels.map((j) => r[j])).slice(0, 140);
    if (!date || !amount || !label) { skipped++; continue; }
    ops.push({ date, amount, label, type: cols.type >= 0 ? String(r[cols.type] || '').slice(0, 40) : '' });
    if (ops.length >= MAX_OPS) break;
  }
  if (!ops.length) return { error: 'no-ops', rows: rows.slice(0, 8) };
  return { ops, skipped, cols };
}

// =====================================================================
//  Reconnaître une opération
// =====================================================================
export function normLabel(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

const PREFIXES = /^(PAIEMENT PAR CARTE|PAIEMENT CARTE|PAIEMENT CB|PAIEMENT|ACHAT CB|CARTE|FACTURE CARTE|CB|PRLV SEPA|PRELEVEMENT EUROPEEN|PRELEVEMENT SEPA|PRELEVEMENT|PRLV|ECHEANCE|VIR SEPA INST|VIR SEPA RECU|VIR SEPA EMIS|VIR SEPA|VIR INST|VIREMENT SEPA|VIREMENT INSTANTANE|VIREMENT RECU|VIREMENT EMIS|VIREMENT|VIR|AVOIR|REMBOURSEMENT|RETRAIT DAB|RETRAIT|DE|DU|LE|EMIS|RECU|SEPA|INST|X)\b ?/;
// Le « commerçant » d'un libellé : sert à reconnaître une opération et à mémoriser vos choix
export function merchantKey(label) {
  let t = normLabel(label);
  for (let k = 0; k < 6; k++) { const n = t.replace(PREFIXES, ''); if (n === t) break; t = n; }
  const words = t.split(' ').filter((w) => w && !/\d/.test(w) && w.length > 1);
  return (words.slice(0, 3).join(' ') || normLabel(label).slice(0, 24)).slice(0, 40);
}

// Une expression par liste de mots, préparée une seule fois
const REGEX_CACHE = new Map();
function has(t, words) {
  let re = REGEX_CACHE.get(words);
  if (!re) {
    re = new RegExp(`(^| )(${words.map((w) => w.replace(/[^A-Z0-9 ]/g, '')).join('|')})( |$)`);
    if (words.length > 3 && REGEX_CACHE.size < 200) REGEX_CACHE.set(words, re);
  }
  return re.test(t);
}

const WITHDRAW_W = ['RETRAIT', 'DAB', 'RET DAB', 'RETRAIT DAB', 'GAB'];
const DEBIT_W = ['PRLV', 'PRELEVEMENT', 'PRELEV', 'ECHEANCE', 'ECH PRET', 'PRELEVEMENT SEPA'];
const TRANSFER_W = ['VIR', 'VIREMENT', 'VIRT', 'VIR SEPA', 'VIR INST'];
const CARD_W = ['CB', 'CARTE', 'PAIEMENT', 'FACTURE CARTE', 'ACHAT', 'CARTE BANCAIRE'];
const SURE_INTERNAL_W = ['COMPTE COMMUN', 'CPTE COMMUN', 'VIREMENT INTERNE', 'VIR INTERNE'];

export function detectKind(label, type) {
  const t = normLabel(`${type || ''} ${label}`);
  if (has(t, WITHDRAW_W)) return 'withdrawal';
  if (has(t, DEBIT_W)) return 'debit';
  if (has(t, TRANSFER_W)) return 'transfer';
  if (has(t, CARD_W)) return 'card';
  return 'other';
}

// Mots-clés -> catégorie. Les plus précis d'abord.
const KEYWORDS = [
  ['boucherie', ['BOUCHERIE', 'BOUCHER', 'BOULANGERIE', 'BOULANGER', 'PATISSERIE', 'FROMAGERIE', 'FROMAGER', 'PRIMEUR', 'POISSONNERIE', 'TRAITEUR', 'CHARCUTERIE', 'CAVISTE', 'EPICERIE FINE', 'HALLES', 'MARCHE']],
  ['courses', ['CARREFOUR', 'CARREFOUR MARKET', 'CARREFOUR CITY', 'LECLERC', 'E LECLERC', 'AUCHAN', 'INTERMARCHE', 'LIDL', 'ALDI', 'MONOPRIX', 'FRANPRIX', 'CASINO', 'SUPER U', 'HYPER U', 'U EXPRESS', 'PICARD', 'GRAND FRAIS', 'BIOCOOP', 'NATURALIA', 'CORA', 'MATCH', 'NETTO', 'LEADER PRICE', 'G20', 'SPAR', 'PROXI', 'LA VIE CLAIRE', 'THIRIET', 'SUPERMARCHE', 'HYPERMARCHE', 'DRIVE', 'TANG FRERES', 'PARIS STORE']],
  ['logement', ['LOYER', 'FONCIA', 'NEXITY', 'CITYA', 'SYNDIC', 'ORPI', 'CENTURY', 'IMMOBILIER', 'HABITATION', 'BAILLEUR', 'OPH', 'HLM', 'CDC HABITAT', 'ICF', 'PARIS HABITAT', 'MAIF', 'MACIF', 'MATMUT', 'GMF', 'MAAF', 'AXA', 'ALLIANZ', 'LUKO', 'ASSURANCE HABITATION', 'TAXE FONCIERE', 'CREDIT IMMOBILIER', 'ECH PRET']],
  ['energie', ['EDF', 'ENGIE', 'TOTALENERGIES', 'TOTAL ENERGIES', 'TOTAL DIRECT ENERGIE', 'EKWATEUR', 'MINT ENERGIE', 'OHM ENERGIE', 'ENI', 'VATTENFALL', 'GRDF', 'ENEDIS', 'VEOLIA', 'SUEZ', 'SAUR', 'EAU DE PARIS', 'SEDIF', 'EAU', 'GAZ', 'ELECTRICITE', 'DGFIP', 'IMPOTS', 'TAXE']],
  ['telecom', ['FREE', 'FREE MOBILE', 'FREEBOX', 'ORANGE', 'SOSH', 'SFR', 'RED BY SFR', 'BOUYGUES', 'BOUYGUES TELECOM', 'B YOU', 'PRIXTEL', 'SYMA', 'NRJ MOBILE', 'LA POSTE MOBILE', 'CORIOLIS']],
  ['abos', ['NETFLIX', 'SPOTIFY', 'DEEZER', 'DISNEY', 'DISNEY PLUS', 'AMAZON PRIME', 'PRIME VIDEO', 'CANAL', 'CANAL PLUS', 'MYCANAL', 'YOUTUBE', 'APPLE COM BILL', 'APPLE COM', 'ICLOUD', 'GOOGLE STORAGE', 'GOOGLE ONE', 'MICROSOFT', 'ADOBE', 'OPENAI', 'ANTHROPIC', 'CLAUDE AI', 'DAZN', 'MAX', 'PARAMOUNT', 'AUDIBLE', 'KINDLE', 'ABONNEMENT', 'CRUNCHYROLL', 'MOLOTOV']],
  ['sorties', ['RESTAURANT', 'RESTO', 'MCDONALD', 'MCDONALDS', 'MC DONALD', 'MCDO', 'BURGER KING', 'KFC', 'QUICK', 'SUBWAY', 'FIVE GUYS', 'UBER EATS', 'UBEREATS', 'DELIVEROO', 'JUST EAT', 'STARBUCKS', 'BRASSERIE', 'BISTROT', 'BISTRO', 'CAFE', 'BAR', 'PUB', 'PIZZA', 'PIZZERIA', 'SUSHI', 'KEBAB', 'TACOS', 'CREPERIE', 'COLUMBUS', 'PAUL', 'BRIOCHE DOREE', 'LA MIE CALINE', 'POKAWA', 'BOUILLON', 'TRATTORIA', 'CANTINE']],
  ['transport', ['SNCF', 'SNCF CONNECT', 'OUIGO', 'TGV', 'RATP', 'NAVIGO', 'TRANSILIEN', 'IDF MOBILITES', 'UBER', 'BOLT', 'HEETCH', 'G7', 'TAXI', 'BLABLACAR', 'FLIXBUS', 'ESSO', 'SHELL', 'BP', 'AVIA', 'STATION', 'TOTAL', 'TOTAL ACCESS', 'AUTOROUTE', 'VINCI AUTOROUTES', 'SANEF', 'APRR', 'PEAGE', 'PARKING', 'INDIGO', 'SAEMES', 'ONEPARK', 'AIR FRANCE', 'TRANSAVIA', 'EASYJET', 'RYANAIR', 'VUELOS', 'LIME', 'DOTT', 'VELIB', 'NORAUTO', 'FEU VERT', 'MIDAS', 'SPEEDY', 'AUTO ECOLE', 'ECF', 'ASSURANCE AUTO', 'LEASYS', 'EUROPCAR', 'HERTZ', 'SIXT', 'AVIS', 'GETAROUND']],
  ['sante', ['PHARMACIE', 'PHARMA', 'PHIE', 'DOCTEUR', 'DR', 'MEDECIN', 'MEDICAL', 'LABORATOIRE', 'LABO', 'BIOGROUP', 'CERBALLIANCE', 'SYNLAB', 'DENTISTE', 'DENTAIRE', 'ORTHODONTISTE', 'OPTICIEN', 'OPTIQUE', 'AFFLELOU', 'KRYS', 'OPTIC', 'DOCTOLIB', 'KINE', 'KINESITHERAPEUTE', 'OSTEOPATHE', 'HOPITAL', 'CLINIQUE', 'MUTUELLE', 'HARMONIE', 'MGEN', 'ALAN', 'CPAM', 'AMELI', 'PSYCHOLOGUE', 'INFIRMIER']],
  ['animaux', ['VETERINAIRE', 'VETO', 'CLINIQUE VETERINAIRE', 'ZOOPLUS', 'ANIMALIS', 'MAXI ZOO', 'TRUFFAUT', 'JARDILAND', 'BOTANIC', 'WANIMO', 'ANIMAL', 'CROQUETTES', 'TOILETTAGE', 'MEDOR']],
  ['loisirs', ['CINEMA', 'UGC', 'PATHE', 'GAUMONT', 'MK2', 'DECATHLON', 'GO SPORT', 'INTERSPORT', 'STEAM', 'PLAYSTATION', 'NINTENDO', 'XBOX', 'FNAC SPECTACLES', 'TICKETMASTER', 'BILLETREDUC', 'MUSEE', 'THEATRE', 'CONCERT', 'BASIC FIT', 'FITNESS PARK', 'ON AIR', 'NEONESS', 'KEEP COOL', 'SALLE DE SPORT', 'PHILIBERT', 'CULTURA', 'LIBRAIRIE', 'GIBERT', 'ESCAPE', 'BOWLING', 'PISCINE', 'AIRBNB', 'BOOKING', 'HOTEL', 'HOTELS', 'CLUB MED', 'PARC']],
  ['shopping', ['AMAZON', 'AMZN', 'AMAZON MKTP', 'FNAC', 'DARTY', 'BOULANGER', 'ZARA', 'H M', 'HM', 'UNIQLO', 'PRIMARK', 'KIABI', 'CELIO', 'JULES', 'MANGO', 'IKEA', 'LEROY MERLIN', 'CASTORAMA', 'BRICO DEPOT', 'MR BRICOLAGE', 'BRICORAMA', 'ACTION', 'GIFI', 'MAISONS DU MONDE', 'CONFORAMA', 'BUT', 'SEPHORA', 'NOCIBE', 'MARIONNAUD', 'YVES ROCHER', 'VINTED', 'CDISCOUNT', 'ALIEXPRESS', 'SHEIN', 'TEMU', 'ZALANDO', 'GALERIES LAFAYETTE', 'PRINTEMPS', 'NORMAL', 'HEMA', 'FLYING TIGER', 'LA REDOUTE', 'APPLE STORE', 'BACK MARKET', 'LDLC', 'CULTURE']],
];
const SAVING_WORDS = ['LIVRET', 'LIVRET A', 'LDDS', 'LDD', 'LEP', 'PEL', 'CEL', 'EPARGNE', 'ASSURANCE VIE', 'ASS VIE', 'PEA', 'PER', 'COMPTE EPARGNE', 'BOOSTER', 'YOMONI', 'NALO', 'LINXEA'];
const INTERNAL_WORDS = ['COMPTE COMMUN', 'CPTE COMMUN', 'CPT COMMUN', 'CPT JOINT', 'COMPTE JOINT', 'CPTE JOINT', 'COMMUN', 'JOINT', 'VIREMENT INTERNE', 'VIR INTERNE', 'INTERNE', 'ENTRE COMPTES', 'MES COMPTES', 'VERSEMENT', 'ALIMENTATION', 'APPROVISIONNEMENT', 'VIR PERMANENT', 'VIREMENT PERMANENT'];
const INCOME_WORDS = ['SALAIRE', 'SALAIRES', 'PAIE', 'PAYE', 'REMUNERATION', 'CAF', 'ALLOCATION', 'ALLOCATIONS', 'POLE EMPLOI', 'FRANCE TRAVAIL', 'PENSION', 'RETRAITE', 'PRIME', 'INDEMNITE', 'INDEMNITES', 'DIVIDENDE', 'INTERETS'];
const REFUND_WORDS = ['REMBOURSEMENT', 'REMBT', 'REMB', 'RBT', 'AVOIR', 'ANNULATION', 'ANNUL', 'RETOUR', 'RESTITUTION', 'REMISE', 'CASHBACK', 'REMBOURS'];

export function guessCategory(label) {
  const t = normLabel(label);
  if (!t) return null;
  for (const [cat, words] of KEYWORDS) if (has(t, words)) return cat;
  return null;
}

// Propose une nature et une catégorie. `doubt` = à confirmer par vous.
//   ctx.rules : vos choix mémorisés { commerçant: 'categorie|nature' }
//   ctx.names : vos prénoms (saisis dans l'appli), pour reconnaître vos virements
export function classify(op, ctx = {}) {
  const key = merchantKey(op.label);
  const kind = detectKind(op.label, op.type);
  const rule = ctx.rules && typeof ctx.rules[key] === 'string' ? ctx.rules[key].split('|') : null;
  if (rule && BCAT_KEYS.includes(rule[0]) && NATURE_KEYS.includes(rule[1])) {
    // Un choix mémorisé pour une dépense ne s'applique pas à un remboursement du même commerçant
    let nature = rule[1];
    if (nature === 'expense' && op.amount > 0) nature = 'refund';
    if (nature === 'refund' && op.amount < 0) nature = 'expense';
    return { key, kind, nature, cat: rule[0], doubt: false, learned: true };
  }
  const t = normLabel(`${op.type || ''} ${op.label}`);
  const names = (ctx.names || []).map(normLabel).filter((n) => n.length >= 2);
  const mentionsUs = names.length > 0 && has(t, names);
  const isSaving = has(t, SAVING_WORDS);
  const isInternal = has(t, INTERNAL_WORDS) || mentionsUs;
  const cat = guessCategory(op.label);

  if (op.amount < 0) {
    if (kind === 'withdrawal') return { key, kind, nature: 'expense', cat: 'autres', doubt: false };
    if (isSaving) return { key, kind, nature: 'saving', cat: 'epargne', doubt: kind !== 'transfer' };
    if (kind === 'transfer' && isInternal) return { key, kind, nature: 'internal', cat: 'autres', doubt: !mentionsUs && !has(t, SURE_INTERNAL_W) };
    if (kind === 'transfer') return { key, kind, nature: 'expense', cat: cat || 'autres', doubt: true };
    return { key, kind, nature: 'expense', cat: cat || 'autres', doubt: !cat };
  }
  // Argent qui arrive
  if (has(t, INCOME_WORDS) && !has(t, REFUND_WORDS)) return { key, kind, nature: 'income', cat: 'revenus', doubt: false };
  if (kind === 'transfer') {
    if (isSaving) return { key, kind, nature: 'internal', cat: 'epargne', doubt: true };
    // Sur le compte commun, un virement reçu est presque toujours le versement de l'un de vous
    return { key, kind, nature: 'internal', cat: 'autres', doubt: !mentionsUs && !isInternal };
  }
  if (has(t, REFUND_WORDS) || kind === 'card') return { key, kind, nature: 'refund', cat: cat || 'autres', doubt: !cat };
  return { key, kind, nature: 'income', cat: 'revenus', doubt: true };
}

// =====================================================================
//  Doublons
// =====================================================================
// Chaque opération reçoit un identifiant tiré de son compte, sa date, son montant et son libellé.
// Deux opérations identiques le même jour (deux cafés…) sont numérotées 1, 2…
// Le même relevé importé deux fois, ou deux relevés qui se chevauchent, donnent donc les mêmes identifiants.
function cyrb53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
export function opBase(op, account = 'commun') {
  return `${account}|${op.date}|${op.amount}|${normLabel(op.label)}`;
}
export function assignIds(ops, account = 'commun') {
  const seen = new Map();
  return ops.map((op) => {
    const base = opBase(op, account);
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    const s = `${base}|${n}`;
    return { ...op, id: `o${cyrb53(s).toString(36)}${cyrb53(s, 7).toString(36)}` };
  });
}
// Doublons à l'intérieur d'un même lot déjà identifié + avec ce qui est déjà enregistré
export function markDuplicates(ops, existingIds) {
  const known = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  return ops.map((op) => ({ ...op, already: known.has(op.id) }));
}
