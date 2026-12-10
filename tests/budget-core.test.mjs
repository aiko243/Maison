// Tests du module de budget. Lancer avec : node --test tests/
// Les relevés ci-dessous sont inventés (aucune donnée réelle).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitByIncome, sharePercents, deriveMonth, plannedTotals, byCategory, monthFlows, savingProgress,
  parseAmount, parseDate, parseCsv, readStatement, decodeBytes, looksLikeText,
  merchantKey, detectKind, guessCategory, classify, assignIds, markDuplicates, addMonthKey,
} from '../budget-core.js';

// ---------------------------------------------------------------------
//  Prorata
// ---------------------------------------------------------------------
test('prorata : exemple simple', () => {
  // 2 000 € et 3 000 € -> 40 % / 60 % de 2 500 €
  assert.deepEqual(splitByIncome(250000, 200000, 300000), [100000, 150000]);
});

test('prorata : la somme tombe toujours juste au centime (10 000 cas au hasard)', () => {
  let seed = 42;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 10000; i++) {
    const a = rnd(800000) + 1, b = rnd(800000) + 1, total = rnd(900000);
    const [pa, pb] = splitByIncome(total, a, b);
    assert.equal(pa + pb, total);
    assert.ok(Number.isInteger(pa) && Number.isInteger(pb));
    // Chaque part est à moins d'un centime de la part exacte
    assert.ok(Math.abs(pa - (total * a) / (a + b)) <= 0.5 + 1e-9);
    assert.ok(Math.abs(pb - (total * b) / (a + b)) <= 0.5 + 1e-9);
  }
});

test('prorata : même résultat que le calcul de la version 3', () => {
  const v3 = (total, a, b) => { const p0 = Math.round((total * a) / (a + b)); return [p0, total - p0]; };
  for (const [t, a, b] of [[123457, 175033, 241099], [1, 1, 1], [99999, 333333, 666667], [250000, 0, 300000]]) {
    if (a + b) assert.deepEqual(splitByIncome(t, a, b), v3(t, a, b));
  }
});

test('prorata : un salaire qui change recalcule les parts', () => {
  const before = splitByIncome(260000, 200000, 300000);
  const after = splitByIncome(260000, 250000, 300000);
  assert.notDeepEqual(before, after);
  assert.equal(after[0] + after[1], 260000);
});

test('prorata : revenus manquants -> rien à partager', () => {
  assert.deepEqual(splitByIncome(100000, 0, 0), [0, 0]);
});

test('pourcentages affichés : toujours 100 % au total', () => {
  for (const [a, b] of [[1, 1], [1, 2], [122500, 877500], [12345, 98765], [100, 0]]) {
    const [pa, pb] = sharePercents(a, b);
    assert.equal(Math.round((pa + pb) * 10) / 10, 100);
  }
});

// ---------------------------------------------------------------------
//  Mois, marge, prévisionnel / réel
// ---------------------------------------------------------------------
const settings = { incomes: { A: 200000, B: 300000 }, fixed: [{ id: 'f1', label: 'Loyer', amount: 120000 }], groceries: 60000 };

test('mois sans fiche : repris des réglages d\'avant (rien ne change pour vous)', () => {
  const m = deriveMonth('2026-12', {}, settings);
  assert.equal(m.source, 'legacy');
  const t = plannedTotals(m, []);
  assert.equal(t.toFund, 180000);
});

test('passage au mois suivant : seules les charges récurrentes sont reprises', () => {
  const months = {
    '2026-12': {
      incomes: { A: 200000, B: 300000 },
      fixed: [{ id: 'f1', label: 'Loyer', amount: 120000 }, { id: 'f2', label: 'Cadeau', amount: 5000, recurring: false }],
      groceries: 60000, margin: 10000, balance: 45000,
    },
  };
  const jan = deriveMonth('2027-01', months, settings);
  assert.equal(jan.source, 'carried');
  assert.deepEqual(jan.fixed.map((f) => f.label), ['Loyer']);
  assert.equal(jan.margin, 10000);
  assert.equal(jan.balance, null);
  // Le mois enregistré ne bouge pas
  assert.equal(deriveMonth('2026-12', months, settings).fixed.length, 2);
});

test('historique : changer un salaire en janvier ne modifie pas décembre', () => {
  const months = { '2026-12': { incomes: { A: 200000, B: 300000 }, fixed: [], groceries: 0 }, '2027-01': { incomes: { A: 250000, B: 300000 }, fixed: [], groceries: 0 } };
  assert.equal(deriveMonth('2026-12', months, settings).incomes.A, 200000);
  assert.equal(deriveMonth('2027-01', months, settings).incomes.A, 250000);
});

test('marge de sécurité : ajoutée au montant à financer et partagée au prorata', () => {
  const m = deriveMonth('2026-12', { '2026-12': { incomes: { A: 200000, B: 300000 }, fixed: [{ label: 'Tout', amount: 250000 }], margin: 10000 } }, {});
  const t = plannedTotals(m, []);
  assert.equal(t.expenses, 250000);
  assert.equal(t.toFund, 260000);
  const [a, b] = splitByIncome(t.toFund, 200000, 300000);
  assert.deepEqual([a, b], [104000, 156000]);
});

test('prévisionnel et réel ne s\'additionnent jamais', () => {
  const m = deriveMonth('2026-12', { '2026-12': { incomes: {}, fixed: [], groceries: 80000 } }, {});
  const ops = [
    { amount: -50000, nature: 'expense', cat: 'courses' },
    { amount: -23500, nature: 'expense', cat: 'courses' },
    { amount: 70000, nature: 'internal', cat: 'autres' }, // versement sur le compte commun
    { amount: -10000, nature: 'saving', cat: 'epargne' }, // vers le livret
  ];
  const r = byCategory(m, [], ops);
  const c = r.rows.find((x) => x.cat === 'courses');
  assert.deepEqual([c.planned, c.real, c.diff], [80000, 73500, 6500]); // 800 € prévus, 735 € réels, 65 € d'économie
  assert.equal(r.totalPlanned, 80000);
  assert.equal(r.totalReal, 73500);
  assert.equal(c.pct, 92);
});

test('remboursement : vient en moins des dépenses de sa catégorie', () => {
  const m = deriveMonth('2026-12', { '2026-12': { incomes: {}, fixed: [] } }, {});
  const ops = [{ amount: -6000, nature: 'expense', cat: 'shopping' }, { amount: 2000, nature: 'refund', cat: 'shopping' }];
  assert.equal(byCategory(m, [], ops).rows.find((x) => x.cat === 'shopping').real, 4000);
});

test('virements internes et épargne : jamais comptés comme dépenses', () => {
  const f = monthFlows([
    { amount: 70000, nature: 'internal' }, { amount: -70000, nature: 'internal' },
    { amount: -15000, nature: 'saving' }, { amount: -3000, nature: 'expense' }, { amount: -999, nature: 'expense', deleted: true },
  ]);
  assert.deepEqual(f, { real: 3000, saving: 15000, internalIn: 70000, internalOut: 70000, income: 0 });
});

test('épargne : progression et mois restants', () => {
  assert.deepEqual(savingProgress({ target: 500000, saved: 120000, monthly: 20000 }), { target: 500000, saved: 120000, monthly: 20000, pct: 24, left: 380000, monthsLeft: 19 });
  assert.equal(savingProgress({ target: 1000, saved: 5000 }).pct, 100);
});

test('mois : calcul de clés', () => {
  assert.equal(addMonthKey('2026-12', 1), '2027-01');
  assert.equal(addMonthKey('2027-01', -2), '2026-11');
});

// ---------------------------------------------------------------------
//  Lecture des relevés
// ---------------------------------------------------------------------
test('montants français et autres formats', () => {
  const cases = { '-12,50': -1250, '1 234,56': 123456, '-1 234,56 €': -123456, '1234.5': 123450, '(12,30)': -1230, '12,30-': -1230, '+700,00': 70000, '1.234,56': 123456, '1,234.56': 123456, '−42,00': -4200, '': null, 'abc': null, '12': 1200 };
  for (const [s, c] of Object.entries(cases)) assert.equal(parseAmount(s), c, s);
});

test('dates', () => {
  assert.equal(parseDate('03/12/2026'), '2026-12-03');
  assert.equal(parseDate('03/12/26'), '2026-12-03');
  assert.equal(parseDate('2026-12-03'), '2026-12-03');
  assert.equal(parseDate('31/02/2026'), null);
  assert.equal(parseDate('Solde'), null);
});

test('CSV avec guillemets, point-virgule et texte contenant un point-virgule', () => {
  const { delimiter, rows } = parseCsv('Date;Libellé;Montant\n01/12/2026;"CB RESTO; LE ZINC";-23,00\n');
  assert.equal(delimiter, ';');
  assert.equal(rows[1][1], 'CB RESTO; LE ZINC');
});

const STATEMENTS = {
  // En-tête simple, une colonne montant
  simple: 'Date;Libellé;Montant\n01/12/2026;CB CARREFOUR CITY 30/11;-42,10\n02/12/2026;VIR SEPA RECU DE ALEX COMPTE COMMUN;700,00\n',
  // Lignes d'introduction avant l'en-tête, détails en deux colonnes
  preamble: '"Numéro de compte : XXXX"\n"Solde au 01/12/2026 : 1 250,00"\n\nDate de l\'opération;Libellé;Détail de l\'écriture;Montant de l\'opération;Devise\n03/12/2026;PRLV SEPA FREE MOBILE;FREE MOBILE FACTURE DECEMBRE;-19,99;EUR\n',
  // Débit et crédit séparés
  debitCredit: 'Date;Numéro d\'opération;Libellé;Débit;Crédit;Détail\n05/12/2026;123;RETRAIT DAB MASSY;-40,00;;\n06/12/2026;124;REMBOURSEMENT AMAZON;;15,99;\n',
  // Virgule comme séparateur et point décimal
  comma: 'dateOp,dateVal,label,category,amount\n2026-12-07,2026-12-07,"CARTE 06/12 PHARMACIE DU CENTRE",Santé,-8.90\n',
  // Sans en-tête
  noHeader: '08/12/2026;-12,50;CB;;CB BOULANGERIE PAUL 07/12\n09/12/2026;-60,00;Virement;;VIR LIVRET A\n',
};

test('relevés de formats différents : tous lus', () => {
  const expect = {
    simple: [['2026-12-01', -4210], ['2026-12-02', 70000]],
    preamble: [['2026-12-03', -1999]],
    debitCredit: [['2026-12-05', -4000], ['2026-12-06', 1599]],
    comma: [['2026-12-07', -890]],
    noHeader: [['2026-12-08', -1250], ['2026-12-09', -6000]],
  };
  for (const [name, text] of Object.entries(STATEMENTS)) {
    const r = readStatement(text);
    assert.ok(!r.error, `${name}: ${r.error}`);
    assert.deepEqual(r.ops.map((o) => [o.date, o.amount]), expect[name], name);
  }
  // Les deux libellés sont réunis sans répétition
  assert.match(readStatement(STATEMENTS.preamble).ops[0].label, /FREE MOBILE FACTURE DECEMBRE/);
});

test('relevé illisible : erreur claire, rien d\'inventé', () => {
  assert.equal(readStatement('bonjour\nceci n\'est pas un relevé').error, 'columns');
  assert.equal(readStatement('\u0000\u0001binaire').error, 'not-text');
});

test('encodage Windows-1252 (fréquent dans les banques) : accents corrects', () => {
  const bytes = new Uint8Array([0x44, 0x61, 0x74, 0x65, 0x3b, 0x4c, 0x69, 0x62, 0x65, 0x6c, 0x6c, 0xe9]); // « Date;Libellé »
  assert.equal(decodeBytes(bytes), 'Date;Libellé');
  assert.ok(looksLikeText('Date;Libellé'));
});

// ---------------------------------------------------------------------
//  Reconnaissance des opérations
// ---------------------------------------------------------------------
test('type d\'opération : carte, prélèvement, virement, retrait', () => {
  assert.equal(detectKind('CB CARREFOUR 12/11'), 'card');
  assert.equal(detectKind('PRLV SEPA EDF'), 'debit');
  assert.equal(detectKind('VIR SEPA LOYER'), 'transfer');
  assert.equal(detectKind('RETRAIT DAB 12/11'), 'withdrawal');
});

test('commerçant : le même pour des libellés qui varient', () => {
  assert.equal(merchantKey('CB CARREFOUR CITY 30/11'), merchantKey('PAIEMENT PAR CARTE X1234 CARREFOUR CITY 02/12'));
  assert.equal(merchantKey('PRLV SEPA FREE MOBILE 123456'), 'FREE MOBILE');
});

test('catégories proposées', () => {
  assert.equal(guessCategory('CB CARREFOUR CITY'), 'courses');
  assert.equal(guessCategory('CB BOUCHERIE DU MARCHE'), 'boucherie');
  assert.equal(guessCategory('PRLV SEPA EDF CLIENTS'), 'energie');
  assert.equal(guessCategory('PRLV NETFLIX.COM'), 'abos');
  assert.equal(guessCategory('CB PHARMACIE DU CENTRE'), 'sante');
  assert.equal(guessCategory('CB ZOOPLUS'), 'animaux');
  assert.equal(guessCategory('CB UBER EATS'), 'sorties');
  assert.equal(guessCategory('XYZ INCONNU'), null);
});

test('virement reçu d\'un de vous sur le compte commun : virement interne, pas un revenu', () => {
  const r = classify({ label: 'VIR SEPA RECU DE ALEX', amount: 70000 }, { names: ['Alex', 'Sam'] });
  assert.equal(r.nature, 'internal');
  assert.equal(r.doubt, false);
});

test('virement reçu inconnu : interne par défaut, mais à vérifier', () => {
  const r = classify({ label: 'VIR SEPA RECU DE M DUPONT', amount: 5000 }, { names: ['Alex', 'Sam'] });
  assert.equal(r.nature, 'internal');
  assert.equal(r.doubt, true);
});

test('virement vers un livret : épargne, pas une dépense', () => {
  const r = classify({ label: 'VIR LIVRET A', amount: -6000 });
  assert.equal(r.nature, 'saving');
  assert.equal(r.cat, 'epargne');
});

test('remboursement par carte : remboursement', () => {
  const r = classify({ label: 'AVOIR CB DECATHLON', amount: 2999 });
  assert.equal(r.nature, 'refund');
  assert.equal(r.cat, 'loisirs');
});

test('salaire reçu : revenu', () => {
  assert.equal(classify({ label: 'VIR SALAIRE DECEMBRE', amount: 210000 }).nature, 'income');
});

test('vos corrections sont retenues pour le même commerçant', () => {
  const rules = { [merchantKey('CB LE ZINC 01/12')]: 'sorties|expense' };
  const r = classify({ label: 'CB LE ZINC 15/12', amount: -2300 }, { rules });
  assert.deepEqual([r.cat, r.nature, r.learned], ['sorties', 'expense', true]);
  // Un remboursement du même commerçant reste un remboursement
  assert.equal(classify({ label: 'CB LE ZINC 16/12', amount: 500 }, { rules }).nature, 'refund');
});

// ---------------------------------------------------------------------
//  Doublons
// ---------------------------------------------------------------------
test('même relevé importé deux fois : tout est reconnu comme déjà importé', () => {
  const a = assignIds(readStatement(STATEMENTS.simple).ops);
  const b = markDuplicates(assignIds(readStatement(STATEMENTS.simple).ops), a.map((o) => o.id));
  assert.ok(b.every((o) => o.already));
});

test('deux relevés qui se chevauchent : seules les nouvelles opérations sont proposées', () => {
  const nov = 'Date;Libellé;Montant\n29/11/2026;CB CAFE;-2,50\n30/11/2026;CB CAFE;-2,50\n30/11/2026;CB CAFE;-2,50\n';
  const dec = 'Date;Libellé;Montant\n30/11/2026;CB CAFE;-2,50\n30/11/2026;CB CAFE;-2,50\n01/12/2026;CB CAFE;-2,50\n';
  const first = assignIds(readStatement(nov).ops);
  const second = markDuplicates(assignIds(readStatement(dec).ops), first.map((o) => o.id));
  assert.deepEqual(second.map((o) => o.already), [true, true, false]);
});

test('deux cafés identiques le même jour : deux opérations distinctes', () => {
  const ops = assignIds([{ date: '2026-12-01', amount: -250, label: 'CB CAFE' }, { date: '2026-12-01', amount: -250, label: 'CB CAFE' }]);
  assert.notEqual(ops[0].id, ops[1].id);
  assert.match(ops[0].id, /^o[a-z0-9]{6,30}$/);
});

test('rapidité : 3 000 opérations reconnues en moins d\'une seconde', () => {
  const lines = ['Date;Libellé;Montant'];
  for (let i = 0; i < 3000; i++) lines.push(`${String((i % 28) + 1).padStart(2, '0')}/12/2026;CB MAGASIN ${i % 50} ${i};-${(i % 90) + 1},${String(i % 100).padStart(2, '0')}`);
  const t0 = Date.now();
  const r = readStatement(lines.join('\n'));
  const ids = assignIds(r.ops);
  ids.forEach((o) => classify(o, { names: ['Alex', 'Sam'] }));
  assert.equal(ids.length, 3000);
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
});

test('export CSV BoursoBank : libellé seul, sans le nom du compte ni la catégorie de la banque', () => {
  const text = 'dateOp;dateVal;label;category;categoryParent;supplierFound;amount;comment;accountNum;accountLabel;accountbalance\n'
    + '2026-12-02;2026-12-02;"CARTE 01/12/26 CARREFOUR CITY CB*1234";"Alimentation";"Vie quotidienne";"carrefour city";"-42,10";"";"00012345678";"Compte joint";"1250,00"\n'
    + '2026-12-03;2026-12-03;"VIR SEPA ALEX";"Virements reçus";"Virements";"";"700,00";"";"00012345678";"Compte joint";"1950,00"\n';
  const r = readStatement(text);
  assert.ok(!r.error, r.error);
  assert.deepEqual(r.ops.map((o) => [o.date, o.amount, o.label]), [
    ['2026-12-02', -4210, 'CARTE 01/12/26 CARREFOUR CITY CB*1234'],
    ['2026-12-03', 70000, 'VIR SEPA ALEX'],
  ]);
  assert.equal(classify(r.ops[0]).cat, 'courses');
  assert.equal(classify(r.ops[1], { names: ['Alex', 'Sam'] }).nature, 'internal');
});
