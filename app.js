// =====================================================================
//  Maison — le quotidien à deux
//  Connexion, accueil, calendrier, listes, éléments privés, sauvegardes.
// =====================================================================

import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.14.0/firebase-app.js';
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence,
  onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail,
  EmailAuthProvider, reauthenticateWithCredential, updatePassword,
} from 'https://www.gstatic.com/firebasejs/12.14.0/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, onSnapshot, setDoc, updateDoc, getDocs, getDocsFromServer, getDocFromServer,
  query, where, orderBy, limit, serverTimestamp, deleteField, FieldPath, writeBatch, Timestamp, runTransaction,
} from 'https://www.gstatic.com/firebasejs/12.14.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';
import {
  BCATS, BCAT_KEYS, SPEND_CATS, bcatLabel, NATURES, NATURE_KEYS, KIND_KEYS,
  splitByIncome, sharePercents, deriveMonth, plannedTotals, byCategory, monthFlows, savingProgress, addMonthKey,
  MAX_FILE_BYTES, decodeBytes, parseCsv, parseDate, parseAmount, readStatement,
  merchantKey, guessCategory, classify, assignIds, markDuplicates,
} from './budget-core.js?v=4.0.0';

const APP_VERSION = '4.0.0';
const DATA_VERSION = 1;          // version du format des données (on ne fait qu'ajouter, jamais effacer)
const BACKUP_KEEP_DAYS = 35;     // copies en ligne conservées ~5 semaines
const MAX_BACKUP_CHARS = 900000; // limite Firestore : 1 Mo par document
// Couleurs des personnes : des tons d'encre sobres, qui vont avec le papier
const COLORS = ['#3F5F7A', '#A86A2C', '#5F7A55', '#8A4B3C', '#6B5B8A', '#4F7F7A'];
// Anciennes couleurs -> nouvelles, pour que les profils déjà créés suivent le style du carnet
const OLD_COLORS = {
  '#E2557F': '#8A4B3C', '#7A68DB': '#6B5B8A', '#24A07F': '#5F7A55', '#E5862E': '#A86A2C', '#3384D6': '#3F5F7A', '#B8932A': '#A86A2C',
  '#C0654B': '#8A4B3C', '#7D9A6C': '#5F7A55', '#C99050': '#A86A2C', '#B5727E': '#8A4B3C', '#6683A1': '#3F5F7A', '#8C6E91': '#6B5B8A',
};
const tone = (c) => OLD_COLORS[(c || '').toUpperCase()] || c;

// Catégories du quotidien
const CATS = [
  ['menage', 'Ménage'], ['rdv', 'Rendez-vous'], ['admin', 'Administratif'],
  ['budget', 'Budget'], ['sport', 'Sport'], ['courses', 'Courses'],
];
const CAT_KEYS = CATS.map(([k]) => k);
const catLabel = (k) => (CATS.find(([c]) => c === k) || CATS[0])[1];
// Les tâches d'avant la version 3 n'ont pas de catégorie : c'était du ménage
function catOf(t) { return CAT_KEYS.includes(t.category) ? t.category : 'menage'; }
function timeOf(t) { return typeof t.time === 'string' && /^\d{2}:\d{2}$/.test(t.time) ? t.time : ''; }
const PRIVATE_TITLE = 'Privé';

// ---------- État ----------
const S = {
  uid: null,
  members: {},          // uid -> { name, color }
  membersReady: false,
  tasks: new Map(),     // id -> tâche
  weekStart: mondayOf(new Date()),
  view: 'home',         // l'app s'ouvre toujours sur l'accueil
  notes: new Map(),     // notes partagées et rappels
  shopping: new Map(),  // liste de courses
  stores: null,         // magasins, dans l'ordre choisi
  // Onglet choisi dans les courses : '*' = tous, '' = sans magasin, sinon l'id du magasin
  shopStore: (() => { try { const v = localStorage.getItem('shopTab'); return v === null ? '*' : (v === '-' ? '' : v); } catch { return '*'; } })(),
  actions: null,        // liste des actions (icône + nom), null = liste par défaut
  pend: {},             // écritures en attente, par liste
  openDays: new Set(),  // jours ouverts dans la vue semaine
  filter: 'all',        // calendrier : tout le monde, une personne ou « Nous deux »
  closedToday: false,
  showDone: new Set(),  // listes où les tâches faites sont affichées
  monthStart: firstOfMonth(new Date()),
  selDay: ymd(new Date()),   // jour sélectionné dans la vue mois
  online: navigator.onLine,
  synced: false,        // données reçues du serveur
  snapPending: false,   // modifications pas encore confirmées par le serveur
  writing: 0,           // écritures en cours
  lastSaved: null,
  error: null,
  editing: null,        // tâche en cours de modification
  lastBackupAt: null,
  secrets: new Map(),   // mes éléments privés : id de la tâche -> { title, comment }
  budget: null,         // revenus, charges fixes, enveloppe courses
  spends: new Map(),    // dépenses ponctuelles
  budgetMonth: null,    // mois affiché dans le budget
  budgetReady: false,   // réglages du budget reçus du serveur
  months: {},           // budget de chaque mois : 'AAAA-MM' -> fiche
  monthsReady: false,
  ops: new Map(),       // opérations bancaires des 6 mois affichés
  opsWindow: '',
  merchants: {},        // vos choix de catégorie par commerçant
  savings: new Map(),   // projets d'épargne
  budgetTab: (() => { try { return localStorage.getItem('budgetTab') || 'mois'; } catch { return 'mois'; } })(),
  showOps: false,
  manualReal: false,
  editSaving: null,
  imp: null,            // import en cours (gardé en mémoire seulement)
};
let auth, db;
let unsubs = [];

// ---------- Petits outils ----------
const $ = (s) => document.querySelector(s);
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'vars') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
function pad(n) { return String(n).padStart(2, '0'); }
function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function addDays(d, n) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; }
function firstOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function addMonths(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1); }
function mondayOf(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); return addDays(x, -((x.getDay() + 6) % 7)); }
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const fWeekday = new Intl.DateTimeFormat('fr-FR', { weekday: 'long' });
const fDayMonth = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
const fFull = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
const fTime = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' });
function fmtRange(start) {
  const end = addDays(start, 6);
  if (start.getMonth() === end.getMonth()) {
    return `${start.getDate()} – ${end.getDate()} ${new Intl.DateTimeFormat('fr-FR', { month: 'short' }).format(end)}`;
  }
  return `${fDayMonth.format(start)} – ${fDayMonth.format(end)}`;
}
function toMillis(v) {
  if (v instanceof Timestamp) return v.toMillis();
  if (typeof v === 'number') return v;
  return null;
}
// Convertit les données Firestore en JSON simple (dates -> nombres)
function plain(v) {
  if (v instanceof Timestamp) return v.toMillis();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = plain(x); return o; }
  return v;
}

// ---------- Écrans ----------
const SCREENS = ['loading', 'config', 'login', 'denied', 'profile', 'main'];
function show(name) {
  for (const s of SCREENS) $(`#screen-${s}`).hidden = s !== name;
}

// ---------- Thème ----------
function themePref() { try { return localStorage.getItem('theme') || 'auto'; } catch { return 'auto'; } }
function isDark() {
  const p = themePref();
  return p === 'dark' || (p === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
}
function applyTheme(pref) {
  const root = document.documentElement;
  if (pref === 'auto') delete root.dataset.theme; else root.dataset.theme = pref;
  try { localStorage.setItem('theme', pref); } catch { /* rien */ }
  // En mode « auto », on force l'attribut selon le téléphone pour que les icônes suivent
  $('meta[name="theme-color"]').setAttribute('content', isDark() ? '#161210' : '#EEE9E2');
  const tb = $('#theme-btn');
  if (tb) {
    tb.dataset.dark = String(isDark());
    tb.setAttribute('aria-label', isDark() ? 'Passer en mode clair' : 'Passer en mode sombre');
  }
  renderThemeSeg();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => applyTheme(themePref()));

// ---------- Messages ----------
let toastTimer;
function toast(msg, action) {
  const t = $('#toast');
  $('#toast-text').textContent = msg;
  const btn = $('#toast-action');
  btn.hidden = !action;
  if (action) {
    btn.textContent = action.label;
    btn.onclick = () => { t.hidden = true; action.run(); };
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, action ? 6000 : 3500);
}
function confirmDialog(title, text, okLabel = 'OK', danger = false, infoOnly = false) {
  return new Promise((resolve) => {
    const d = $('#confirm-dialog');
    $('#confirm-title').textContent = title;
    $('#confirm-text').textContent = text;
    const ok = $('#confirm-ok');
    ok.textContent = okLabel;
    ok.classList.toggle('danger-bg', danger);
    $('#confirm-cancel').hidden = infoOnly;
    const done = (v) => { d.close(); resolve(v); };
    ok.onclick = () => done(true);
    $('#confirm-cancel').onclick = () => done(false);
    d.oncancel = () => resolve(false);
    d.showModal();
  });
}

// ---------- Statut : en ligne / sauvegardé ----------
function track(promise) {
  S.writing++;
  renderStatus();
  return promise
    .then(() => { S.lastSaved = new Date(); S.error = null; })
    .catch((e) => {
      console.error(e);
      S.error = e;
      toast(e?.code === 'permission-denied'
        ? 'Modification refusée par la sécurité. Rien d\'autre n\'est perdu.'
        : 'L\'enregistrement a échoué. Réessaie.');
    })
    .finally(() => { S.writing--; renderStatus(); });
}
function renderStatus() {
  const el = $('#status');
  if (!el) return;
  const pending = S.writing > 0 || S.snapPending;
  let state, text;
  if (S.error) { state = 'error'; text = 'Échec de l\'enregistrement'; }
  else if (!S.online && pending) { state = 'pending'; text = 'Hors ligne · en attente d\'envoi'; }
  else if (!S.online) { state = 'offline'; text = 'Hors ligne'; }
  else if (pending) { state = 'pending'; text = 'Enregistrement…'; }
  else if (!S.synced) { state = 'offline'; text = 'Connexion…'; }
  else { state = 'ok'; text = S.lastSaved ? `Sauvegardé à ${fTime.format(S.lastSaved)}` : 'À jour'; }
  el.dataset.state = state;
  el.dataset.net = S.online ? 'on' : 'off';
  el.setAttribute('aria-label', `${S.online ? 'En ligne' : 'Hors ligne'}. ${text}. Toucher pour le détail.`);
  $('#status-text').textContent = text;
}
function statusDetails() {
  const lines = [];
  lines.push(S.online ? 'Connecté à internet.' : 'Pas de connexion : tes modifications sont gardées sur ce téléphone et partiront toutes seules au retour du réseau.');
  if (S.lastSaved) lines.push(`Dernier enregistrement en ligne : ${fTime.format(S.lastSaved)}.`);
  if (S.lastBackupAt) lines.push(`Copie du jour : faite (${fFull.format(S.lastBackupAt)}).`);
  if (S.error) lines.push(`Dernière erreur : ${S.error.code || S.error.message}.`);
  confirmDialog('État de la sauvegarde', lines.join('\n\n'), 'OK', false, true).then(() => {
    S.error = null; renderStatus();
  });
}
window.addEventListener('online', () => { S.online = true; renderStatus(); });
window.addEventListener('offline', () => { S.online = false; renderStatus(); });

// =====================================================================
//  Démarrage
// =====================================================================
function isConfigured() {
  return firebaseConfig && typeof firebaseConfig.apiKey === 'string' && !firebaseConfig.apiKey.includes('A_REMPLIR');
}

function start() {
  bindUi();
  applyTheme(themePref());
  if ('serviceWorker' in navigator) {
    // Quand une nouvelle version de l'app est installée, on recharge une fois pour l'afficher
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        reg.update().catch(() => {});
        // Vérifie aussi les mises à jour quand on revient sur l'app
        document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
      })
      .catch(() => {});
  }
  if (!isConfigured()) { show('config'); return; }

  const app = initializeApp(firebaseConfig);
  // Session gardée sur l'appareil (pas besoin de se reconnecter chaque jour)
  auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
  // Cache local : l'app marche hors ligne et renvoie tout dès le retour du réseau
  db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });

  onAuthStateChanged(auth, (user) => { if (user) onLogin(user); else onLogout(); });
}

function onLogout() {
  unsubs.forEach((u) => u()); unsubs = [];
  Object.assign(S, { uid: null, members: {}, membersReady: false, tasks: new Map(), notes: new Map(), shopping: new Map(), stores: null, actions: null, pend: {}, synced: false, lastBackupAt: null, view: 'home', secrets: new Map(), filter: 'all', budget: null, spends: new Map(), budgetMonth: null, budgetReady: false, months: {}, monthsReady: false, ops: new Map(), opsWindow: '', merchants: {}, savings: new Map(), imp: null, editSaving: null });
  stopOps();
  if ($('#import-sheet')?.open) $('#import-sheet').close();
  mainStarted = false;
  $('#login-password').value = '';
  show('login');
}

function onLogin(user) {
  S.uid = user.uid;
  show('loading');
  $('#loading-text').textContent = 'Connexion…';

  unsubs.push(onSnapshot(collection(db, 'members'), { includeMetadataChanges: true }, (snap) => {
    const m = {};
    snap.forEach((d) => { const x = d.data(); m[d.id] = { name: x.name, color: tone(x.color) }; });
    S.members = m;
    const decided = snap.metadata.fromCache === false || m[S.uid];
    if (!S.membersReady && decided) {
      S.membersReady = true;
      if (m[S.uid]) enterMain(); else openProfileScreen();
    } else if (S.membersReady) {
      if (!$('#screen-main').hidden) render();
      if (!$('#screen-profile').hidden) renderProfileColors('#profile-colors', $('#profile-colors').dataset.value);
    }
  }, onListenError));
}

// Notes et actions : si les règles de sécurité n'ont pas encore été mises à jour,
// le reste de l'app continue de marcher et on prévient une seule fois.
let rulesWarned = false;
function softListenError(e) {
  console.error(e);
  if (e.code === 'permission-denied' && !rulesWarned) {
    rulesWarned = true;
    confirmDialog('Règles de sécurité à mettre à jour',
      'Certaines parties de l\'app (notes, courses, éléments privés…) ont besoin des nouvelles règles de sécurité. Copie le fichier firestore.rules du dépôt dans Firebase (Firestore → Règles), avec vos deux UID, puis Publier.',
      'OK', false, true);
  }
}

function onListenError(e) {
  console.error(e);
  if (e.code === 'permission-denied') { unsubs.forEach((u) => u()); unsubs = []; show('denied'); }
  else toast('Problème de connexion aux données. Réessaie plus tard.');
}

// ---------- Profil (prénom + couleur) ----------
function otherUid() { return Object.keys(S.members).find((u) => u !== S.uid) || null; }

function renderProfileColors(sel, current) {
  const box = $(sel);
  const taken = S.members[otherUid()]?.color;
  box.dataset.value = current || '';
  box.replaceChildren(...COLORS.map((c) => h('button', {
    type: 'button', class: 'swatch', role: 'radio', vars: { '--c': c },
    'aria-checked': String(c === current), 'aria-label': `Couleur ${c}`,
    disabled: c === taken && c !== current,
    onclick: () => {
      renderProfileColors(sel, c);
      if (sel === '#menu-colors') saveProfile(null, c);
    },
  })));
}

function openProfileScreen() {
  const taken = S.members[otherUid()]?.color;
  renderProfileColors('#profile-colors', COLORS.find((c) => c !== taken));
  show('profile');
  setTimeout(() => $('#profile-name').focus(), 50);
}

function saveProfile(name, color) {
  const me = S.members[S.uid] || {};
  const data = {
    name: (name ?? me.name ?? '').trim().slice(0, 30),
    color: color ?? me.color ?? COLORS[0],
    updatedAt: serverTimestamp(),
  };
  if (!data.name) return;
  S.members[S.uid] = { name: data.name, color: data.color };
  track(setDoc(doc(db, 'members', S.uid), data));
  if (!$('#screen-main').hidden) render();
}

// =====================================================================
//  Écran principal
// =====================================================================
// Suit l'état « en attente d'envoi » de chaque liste pour l'indicateur de sauvegarde
function onMeta(key, meta) {
  const wasPending = S.snapPending;
  S.pend[key] = meta.hasPendingWrites;
  S.snapPending = Object.values(S.pend).some(Boolean);
  if (key === 'tasks') S.synced = !meta.fromCache;
  if (wasPending && !S.snapPending && S.synced) S.lastSaved = new Date();
}

let mainStarted = false;
function enterMain() {
  show('main');
  render();
  renderStatus();
  if (mainStarted) return;
  mainStarted = true;

  unsubs.push(onSnapshot(
    query(collection(db, 'tasks'), where('deleted', '==', false)),
    { includeMetadataChanges: true },
    (snap) => {
      S.tasks = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      onMeta('tasks', snap.metadata);
      render();
      renderStatus();
      if (S.synced) dailyBackup();
    },
    onListenError,
  ));
  unsubs.push(onSnapshot(
    query(collection(db, 'notes'), where('deleted', '==', false)),
    { includeMetadataChanges: true },
    (snap) => {
      S.notes = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      onMeta('notes', snap.metadata);
      if (S.view === 'home') renderHome();
      renderStatus();
    },
    softListenError,
  ));
  unsubs.push(onSnapshot(doc(db, 'config', 'actions'), { includeMetadataChanges: true }, (snap) => {
    const items = snap.exists() ? snap.data().items : null;
    S.actions = Array.isArray(items) ? items.filter((a) => a && typeof a.e === 'string' && typeof a.label === 'string') : null;
    onMeta('config', snap.metadata);
    if ($('#actions-dialog').open) renderActionsManager();
    if ($('#task-sheet').open) renderShortcuts();
    renderStatus();
  }, softListenError));
  unsubs.push(onSnapshot(
    query(collection(db, 'shopping'), where('deleted', '==', false)),
    { includeMetadataChanges: true },
    (snap) => {
      S.shopping = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      onMeta('shopping', snap.metadata);
      if (S.view === 'shop') renderShopping();
      renderStatus();
    },
    softListenError,
  ));
  // Mes éléments privés : les règles ne laissent lire que les siens
  unsubs.push(onSnapshot(
    query(collection(db, 'secrets'), where('owner', '==', S.uid)),
    { includeMetadataChanges: true },
    (snap) => {
      S.secrets = new Map(snap.docs.map((d) => [d.id, d.data()]));
      onMeta('secrets', snap.metadata);
      renderView();
      renderStatus();
    },
    softListenError,
  ));
  // Budget : un document de réglages, et les dépenses ponctuelles
  unsubs.push(onSnapshot(doc(db, 'budget', 'settings'), { includeMetadataChanges: true }, (snap) => {
    S.budget = snap.exists() ? snap.data() : {};
    if (!snap.metadata.fromCache) S.budgetReady = true;
    onMeta('budget', snap.metadata);
    ensureCurrentMonth();
    if (S.view === 'budget') renderBudgetSafe();
    renderStatus();
  }, softListenError));
  // Budget de chaque mois (une fiche par mois : peu de documents)
  unsubs.push(onSnapshot(collection(db, 'budgetMonths'), { includeMetadataChanges: true }, (snap) => {
    S.months = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
    if (!snap.metadata.fromCache) S.monthsReady = true;
    onMeta('months', snap.metadata);
    ensureCurrentMonth();
    if (S.view === 'budget') renderBudgetSafe();
    renderStatus();
  }, softListenError));
  // Vos choix de catégorie par commerçant
  unsubs.push(onSnapshot(doc(db, 'config', 'merchants'), { includeMetadataChanges: true }, (snap) => {
    const r = snap.exists() ? snap.data().rules : null;
    S.merchants = r && typeof r === 'object' ? r : {};
    onMeta('merchants', snap.metadata);
  }, softListenError));
  // Projets d'épargne
  unsubs.push(onSnapshot(
    query(collection(db, 'savings'), where('deleted', '==', false)),
    { includeMetadataChanges: true },
    (snap) => {
      S.savings = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      onMeta('savings', snap.metadata);
      if (S.view === 'budget') renderBudgetSafe();
      renderStatus();
    },
    softListenError,
  ));
  unsubs.push(onSnapshot(
    query(collection(db, 'spends'), where('deleted', '==', false)),
    { includeMetadataChanges: true },
    (snap) => {
      S.spends = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
      onMeta('spends', snap.metadata);
      if (S.view === 'budget') renderBudgetSafe();
      renderStatus();
    },
    softListenError,
  ));
  unsubs.push(onSnapshot(doc(db, 'config', 'stores'), { includeMetadataChanges: true }, (snap) => {
    const items = snap.exists() ? snap.data().items : null;
    S.stores = Array.isArray(items) ? items.filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string') : [];
    onMeta('stores', snap.metadata);
    if ($('#stores-dialog').open) renderStoresManager();
    if (S.view === 'shop') renderShopping();
    renderStatus();
  }, softListenError));
}

function render() {
  renderLegend();
  renderView();
}

// ---------- Vues : accueil, calendrier (semaine / mois), listes, budget ----------
const TAB_OF = { home: 'home', week: 'cal', month: 'cal', shop: 'shop', budget: 'budget' };
function renderView() {
  const v = S.view;
  for (const name of ['home', 'week', 'month', 'shop', 'budget']) $(`#${name}`).hidden = v !== name;
  const cal = v === 'week' || v === 'month';
  $('#calbar').hidden = !cal;
  $('#fab').hidden = v === 'shop' || v === 'budget';
  for (const t of ['home', 'cal', 'shop', 'budget']) {
    const b = $(`#tab-${t}`);
    if (TAB_OF[v] === t) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('#view-week').setAttribute('aria-pressed', String(v === 'week'));
  $('#view-month').setAttribute('aria-pressed', String(v === 'month'));
  $('#prev-btn').setAttribute('aria-label', v === 'month' ? 'Mois précédent' : 'Semaine précédente');
  $('#next-btn').setAttribute('aria-label', v === 'month' ? 'Mois suivant' : 'Semaine suivante');
  if (v === 'home') renderHome();
  else if (v === 'shop') renderShopping();
  else if (v === 'budget') renderBudget();
  else if (v === 'month') renderMonth();
  else renderWeek();
}

function setView(v) {
  if (v === S.view) return;
  // Entre semaine et mois, on garde le même moment ; en arrivant au calendrier, on part d'aujourd'hui
  const today = new Date();
  if (S.view !== 'week' && S.view !== 'month') {
    S.weekStart = mondayOf(today); S.monthStart = firstOfMonth(today); S.selDay = ymd(today);
  } else if (v === 'month') {
    const inWeek = ymd(mondayOf(today)) === ymd(S.weekStart);
    const ref = inWeek ? today : S.weekStart;
    S.monthStart = firstOfMonth(ref);
    S.selDay = ymd(ref);
  } else if (v === 'week') {
    S.weekStart = mondayOf(parseYmd(S.selDay));
  }
  S.view = v;
  if (v === 'week' || v === 'month') S.calView = v;
  window.scrollTo(0, 0);
  renderView();
}

function goStep(n) {
  if (S.view === 'month') {
    S.monthStart = addMonths(S.monthStart, n);
    const today = new Date();
    S.selDay = ymd(firstOfMonth(today).getTime() === S.monthStart.getTime() ? today : S.monthStart);
  } else {
    S.weekStart = addDays(S.weekStart, 7 * n);
  }
  renderView();
}

function goToday() {
  const today = new Date();
  S.weekStart = mondayOf(today);
  S.monthStart = firstOfMonth(today);
  S.selDay = ymd(today);
  renderView();
}

// Tâches regroupées par jour, entre deux dates
// Filtre du calendrier : tout le monde, ou une personne (avec ce qu'elle fait à deux)
function passesFilter(t) {
  return S.filter === 'all' || t.assignee === S.filter || t.assignee === 'both';
}
function tasksByDay(from, to, filtered = false) {
  const byDay = new Map();
  for (const t of S.tasks.values()) {
    if (filtered && !passesFilter(t)) continue;
    for (const d of occurrences(t, from, to)) {
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(t);
    }
  }
  // Dans la journée : d'abord ce qui a une heure, dans l'ordre, puis le reste
  for (const list of byDay.values()) list.sort(byTime);
  return byDay;
}

function byTime(a, b) {
  const ta = timeOf(a), tb = timeOf(b);
  if (ta && tb && ta !== tb) return ta < tb ? -1 : 1;
  if (!!ta !== !!tb) return ta ? -1 : 1;
  return (a.createdAt || 0) - (b.createdAt || 0);
}

const fMonthOnly = new Intl.DateTimeFormat('fr-FR', { month: 'long' });
const fMonthShort = new Intl.DateTimeFormat('fr-FR', { month: 'short', year: 'numeric' });
const WEEKDAY_LETTERS = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];

function renderMonth() {
  const first = S.monthStart;
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const gridStart = mondayOf(first);
  const gridEnd = addDays(mondayOf(last), 6);
  const today = ymd(new Date());
  const byDay = tasksByDay(ymd(gridStart), ymd(gridEnd), true);

  $('#period').textContent = fMonthOnly.format(first);
  $('#period-year').textContent = first.getFullYear();
  $('#today-btn').hidden = first.getTime() === firstOfMonth(new Date()).getTime() && S.selDay === today;

  const cells = [];
  for (let d = gridStart; d <= gridEnd; d = addDays(d, 1)) {
    const ds = ymd(d);
    const list = byDay.get(ds) || [];
    const out = d.getMonth() !== first.getMonth();
    cells.push(h('button', {
      type: 'button',
      class: `mcell${out ? ' is-out' : ''}${ds === today ? ' is-now' : ''}${ds === S.selDay ? ' is-sel' : ''}`,
      'aria-label': `${fFull.format(d)} : ${list.length ? `${list.length} élément${list.length > 1 ? 's' : ''}` : 'rien de prévu'}`,
      'aria-pressed': String(ds === S.selDay),
      onclick: () => {
        S.selDay = ds;
        if (out) S.monthStart = firstOfMonth(d);
        renderMonth();
      },
    },
    h('span', { class: 'mnum', text: d.getDate() }),
    h('span', { class: 'mdots', 'aria-hidden': 'true' },
      list.slice(0, 3).map((t) => h('i', { class: t.assignee === 'both' ? 'both' : null, vars: whoVars(t.assignee) })),
      list.length > 3 ? h('span', { class: 'mmore', text: '+' }) : null)));
  }

  // Détail du jour choisi, sous le calendrier
  const sel = parseYmd(S.selDay);
  const selList = byDay.get(S.selDay) || [];
  const detail = h('section', { class: `day mdetail${S.selDay < today ? ' is-past' : ''}` },
    dayHead(`${cap(fWeekday.format(sel))} ${sel.getDate()} ${fMonthOnly.format(sel)}`, S.selDay, false),
    selList.length
      ? h('ul', { class: 'bullets' }, selList.map((t) => bulletRow(t, S.selDay)))
      : h('p', { class: 'empty-line', text: 'rien de prévu ce jour-là' }));

  // Répartition du mois : combien pour chacun, et combien sont faits
  const inMonth = tasksByDay(ymd(first), ymd(last));
  const stats = [...orderedUids(), 'both'].map((k) => {
    let total = 0, done = 0;
    for (const [ds, list] of inMonth) for (const t of list) if (t.assignee === k) { total++; if (isDone(t, ds)) done++; }
    return { k, total, done };
  }).filter((x) => x.total);
  const summary = stats.length ? h('section', { class: 'block' },
    h('div', { class: 'block-head' }, h('h2', { class: 'label', text: `En ${fMonthOnly.format(first)}` })),
    h('div', { class: 'block-body' }, recapList(stats))) : null;

  $('#month').replaceChildren(
    h('div', { class: 'mweek', 'aria-hidden': 'true' }, WEEKDAY_LETTERS.map((l) => h('span', { text: l }))),
    h('div', { class: 'mgrid' }, cells),
    detail,
    summary,
  );
}

// Titre de jour façon carnet : « LUN. 30 ———— + »
function dayHead(text, ds, isToday) {
  return h('button', {
    type: 'button', class: 'day-head',
    'aria-label': `Ajouter quelque chose ${text}`,
    onclick: () => openTask(null, ds),
  },
  h('span', { class: 'label', text }),
  h('span', { class: 'dline', 'aria-hidden': 'true' }),
  isToday ? h('span', { class: 'today-tag', text: 'Aujourd\'hui' }) : null,
  h('span', { class: 'dplus', 'aria-hidden': 'true', text: '+' }));
}

function recapList(stats) {
  return h('ul', { class: 'recap' }, stats.map(({ k, total, done }) => h('li', {},
    k === 'both' ? h('span', { class: 'dots' }, ...orderedUids().map((u) => h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } })))
      : h('i', { class: 'dot-p', vars: { '--c': colorOf(k) } }),
    h('span', { class: 'r-name', text: k === S.uid ? `${nameOf(k)} (toi)` : whoLabel(k) }),
    h('span', { class: 'r-bar' }, h('b', { vars: { '--p': `${total ? Math.round((done / total) * 100) : 0}%` } })),
    h('span', { class: 'r-count', text: `${done}/${total}` }))));
}

function colorOf(uid) { return tone(S.members[uid]?.color) || '#A99887'; }
function nameOf(uid) { return S.members[uid]?.name || '…'; }
function orderedUids() {
  const o = otherUid();
  return o ? [S.uid, o] : [S.uid];
}
function whoVars(assignee) {
  if (assignee === 'both') {
    const [a, b] = orderedUids();
    return { '--c1': colorOf(a), '--c2': colorOf(b || a), '--c': colorOf(a) };
  }
  return { '--c': colorOf(assignee) };
}
function whoLabel(assignee) { return assignee === 'both' ? 'Ensemble' : nameOf(assignee); }

// Filtre du calendrier : Tous, ou le calendrier d'une personne
function renderLegend() {
  const keys = orderedUids();
  if (S.filter !== 'all' && !keys.includes(S.filter)) S.filter = 'all';
  $('#legend').replaceChildren(
    ...[['all', 'Tous'], ...keys.map((k) => [k, nameOf(k)])].map(([k, label]) => h('button', {
      type: 'button', 'aria-pressed': String(S.filter === k),
      onclick: () => { S.filter = k; renderLegend(); renderView(); },
    }, k === 'all' ? h('i', { class: 'dot-p both' }) : h('i', { class: 'dot-p', vars: { '--c': colorOf(k) } }), label)));
}

// Jours où une tâche apparaît dans [from, to] (prêt pour les tâches récurrentes)
// ---------- Répétition ----------
// La tâche garde sa date de départ (t.date) ; la répétition en découle :
//  - chaque semaine / toutes les 2 semaines : même jour de la semaine
//  - chaque mois / tous les 3 mois : même « n-ième jour » du mois (ex. 2e samedi)
const REPEATS = [
  ['', 'Une fois'], ['daily', 'Chaque jour'], ['weekly', 'Chaque semaine'],
  ['biweekly', 'Toutes les 2 semaines'], ['monthly', 'Chaque mois'], ['quarterly', 'Tous les 3 mois'],
];
const ORD = ['1er', '2e', '3e', '4e', 'dernier'];
function freqOf(t) { return t.repeat && typeof t.repeat === 'object' && REPEATS.some(([k]) => k && k === t.repeat.freq) ? t.repeat.freq : ''; }
function nthOf(d) {
  // 1 à 4, ou 5 = « dernier » du mois
  const n = Math.ceil(d.getDate() / 7);
  return n >= 5 ? 5 : n;
}
function isLastOfMonth(d) { return addDays(d, 7).getMonth() !== d.getMonth(); }
function sameNth(d, s) {
  if (d.getDay() !== s.getDay()) return false;
  const ns = nthOf(s);
  return ns === 5 ? isLastOfMonth(d) : nthOf(d) === ns;
}
function matchesRepeat(freq, start, d) {
  const diffDays = Math.round((d - start) / 86400000);
  if (diffDays < 0) return false;
  switch (freq) {
    case 'daily': return true;
    case 'weekly': return diffDays % 7 === 0;
    case 'biweekly': return diffDays % 14 === 0;
    case 'monthly': return sameNth(d, start);
    case 'quarterly': {
      const months = (d.getFullYear() - start.getFullYear()) * 12 + d.getMonth() - start.getMonth();
      return months % 3 === 0 && sameNth(d, start);
    }
    default: return false;
  }
}
function repeatLabel(freq, dateStr) {
  if (!freq) return '';
  const d = parseYmd(dateStr);
  const wd = fWeekday.format(d);
  const nth = ORD[nthOf(d) - 1];
  switch (freq) {
    case 'daily': return 'Tous les jours';
    case 'weekly': return `Tous les ${wd}s`;
    case 'biweekly': return `Un ${wd} sur deux`;
    case 'monthly': return `Le ${nth} ${wd} de chaque mois`;
    case 'quarterly': return `Le ${nth} ${wd} du mois, tous les 3 mois`;
    default: return '';
  }
}

// Jours où une tâche apparaît entre deux dates (incluses)
function occurrences(t, from, to) {
  const freq = freqOf(t);
  if (!freq) return t.date >= from && t.date <= to ? [t.date] : [];
  const start = parseYmd(t.date);
  const out = [];
  let d = parseYmd(from > t.date ? from : t.date);
  const end = parseYmd(to);
  for (let i = 0; d <= end && i < 800; i++, d = addDays(d, 1)) {
    if (matchesRepeat(freq, start, d)) out.push(ymd(d));
  }
  return out;
}

function renderWeek() {
  const start = S.weekStart;
  const from = ymd(start), to = ymd(addDays(start, 6));
  const today = ymd(new Date());
  $('#period').textContent = fmtRange(start);
  $('#period-year').textContent = addDays(start, 6).getFullYear();
  $('#today-btn').hidden = from === ymd(mondayOf(new Date()));

  const byDay = tasksByDay(from, to, true);
  const days = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(start, i);
    const ds = ymd(date);
    const list = byDay.get(ds) || [];
    days.push(h('section', { class: `day${ds === today ? ' is-today' : ''}${ds < today ? ' is-past' : ''}` },
      dayHead(`${cap(fWeekday.format(date))} ${date.getDate()}`, ds, ds === today),
      list.length
        ? h('ul', { class: 'bullets' }, list.map((t) => bulletRow(t, ds)))
        : h('p', { class: 'empty-line', text: 'rien de prévu' })));
  }
  $('#week').replaceChildren(...days);
}
const fWeekShort = new Intl.DateTimeFormat('fr-FR', { weekday: 'short' });

// ---------- Éléments privés ----------
function isPrivate(t) { return t.private === true; }
function isMine(t) { return t.assignee === S.uid || t.assignee === 'both'; }
// Un élément privé n'est modifiable que par la personne à qui il appartient
function canEdit(t) { return !isPrivate(t) || t.assignee === S.uid; }
function titleOf(t) {
  if (isPrivate(t)) return t.assignee === S.uid ? (S.secrets.get(t.id)?.title || PRIVATE_TITLE) : PRIVATE_TITLE;
  return splitTitle(t.title).text;
}
function commentOf(t) {
  const c = isPrivate(t) ? (t.assignee === S.uid ? S.secrets.get(t.id)?.comment : '') : t.comment;
  return typeof c === 'string' ? c.trim() : '';
}
function lockIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '11'); svg.setAttribute('height', '11');
  svg.setAttribute('class', 'lock-ic'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'privé');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M6 11h12v10H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3');
  p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2');
  svg.append(p);
  return svg;
}
function whoDots(assignee) {
  const list = assignee === 'both' ? orderedUids() : [assignee];
  return h('span', { class: 'dots', 'aria-hidden': 'true' }, list.map((u) => h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } })));
}
function openOrExplain(t) {
  if (canEdit(t)) openTask(t);
  else toast(`Élément privé de ${nameOf(t.assignee)}.`);
}

// Une ligne du calendrier, façon bullet journal : • à faire, × fait, ○ rendez-vous
function bulletRow(t, ds) {
  const done = isDone(t, ds);
  const other = isPrivate(t) && t.assignee !== S.uid;
  const title = titleOf(t);
  return h('li', { class: `bl${done ? ' is-done' : ''}${other ? ' is-private' : ''}` },
    h('button', {
      type: 'button', class: `bl-mark${t.assignee === 'both' ? ' both' : ''}`, role: 'checkbox',
      vars: whoVars(t.assignee), 'aria-checked': String(done), disabled: !canEdit(t),
      'aria-label': `${title} : ${done ? 'fait' : 'à faire'}`,
      onclick: () => toggleDone(t, ds),
    }),
    h('button', { type: 'button', class: 'bl-main', onclick: () => openOrExplain(t) },
      h('span', { class: 'bl-title' }, title, isPrivate(t) && !other ? lockIcon() : null),
      timeOf(t) ? h('span', { class: 'bl-time', text: timeOf(t) }) : null));
}

function isDone(t, ds) { return !!(t.completions && t.completions[ds]); }

// Liste à cocher où ce qui est déjà fait se replie sous « n faits »
function taskList(list, ds, key, opts) {
  const todo = list.filter((t) => !isDone(t, ds));
  const done = list.filter((t) => isDone(t, ds));
  const open = S.showDone.has(key);
  return [
    todo.length ? h('ul', { class: 'rows' }, todo.map((t) => taskRow(t, ds, opts?.(t)))) : null,
    done.length ? h('button', {
      type: 'button', class: 'done-toggle', 'aria-expanded': String(open),
      onclick: () => { if (open) S.showDone.delete(key); else S.showDone.add(key); renderView(); },
      text: open ? 'Masquer ce qui est fait' : `Afficher ce qui est fait (${done.length})`,
    }) : null,
    done.length && open ? h('ul', { class: 'rows' }, done.map((t) => taskRow(t, ds, opts?.(t)))) : null,
  ];
}

// Une ligne à cocher (accueil). opts.late : « pas fait mardi » pour ce qui est en retard
function taskRow(t, ds, opts = {}) {
  const done = isDone(t, ds);
  const other = isPrivate(t) && t.assignee !== S.uid;
  const title = titleOf(t);
  const comment = commentOf(t);
  return h('li', { class: `row${done ? ' is-done' : ''}${other ? ' is-private' : ''}` },
    h('button', {
      type: 'button', class: `check${t.assignee === 'both' ? ' both' : ''}`, role: 'checkbox', vars: whoVars(t.assignee),
      'aria-checked': String(done), disabled: !canEdit(t),
      'aria-label': `${title} : ${done ? 'fait' : 'à faire'}`,
      onclick: () => toggleDone(t, ds),
    }),
    h('button', { type: 'button', class: 'row-main', onclick: () => openOrExplain(t) },
      h('span', { class: 'row-title' }, title, isPrivate(t) && !other ? lockIcon() : null),
      h('span', { class: 'row-meta' }, h('span', { class: 'cat', vars: { '--cc': `var(--c-${catOf(t)})` }, text: catLabel(catOf(t)) }),
        freqOf(t) ? `, ${repeatLabel(freqOf(t), t.date).toLowerCase()}` : '',
        opts.late ? h('span', { class: 'late', text: `, ${opts.late}` }) : null),
      comment ? h('span', { class: 'row-comment', text: comment }) : null),
    timeOf(t) ? h('span', { class: 'row-time', text: timeOf(t) }) : null,
    whoDots(t.assignee));
}

function renderRepeat(selected) {
  const sel = $('#task-repeat');
  sel.replaceChildren(...REPEATS.map(([v, label]) => h('option', { value: v, text: label })));
  sel.value = selected;
  updateRepeatHint();
}
function currentRepeat() { return $('#task-repeat').value || ''; }
function updateRepeatHint() {
  const freq = currentRepeat();
  const date = $('#task-date').value;
  $('#task-date-label').textContent = freq ? 'À partir du' : 'Jour';
  const hint = $('#task-repeat-hint');
  hint.textContent = freq && /^\d{4}-\d{2}-\d{2}$/.test(date) ? repeatLabel(freq, date) : '';
  hint.hidden = !hint.textContent;
}

// ---------- Actions sur les tâches ----------
function toggleDone(t, ds) {
  if (!canEdit(t)) return;
  const done = isDone(t, ds);
  const value = done ? deleteField() : { by: S.uid, at: Date.now() };
  // Affichage immédiat, l'enregistrement suit (même hors ligne)
  t.completions = { ...(t.completions || {}) };
  if (done) delete t.completions[ds]; else t.completions[ds] = value;
  renderView();
  if (!done) celebrateIfAllDone(ds);
  track(updateDoc(doc(db, 'tasks', t.id),
    new FieldPath('completions', ds), value,
    'updatedAt', serverTimestamp(),
    'updatedBy', S.uid));
}

// Choix « Pour » et « Catégorie » de la fiche : des mots soulignés, pas des boutons ronds
function renderOpts(box, options, selected, onPick) {
  $(box).dataset.value = selected;
  $(box).replaceChildren(...options.map((o) => h('button', {
    type: 'button', role: 'radio', 'aria-checked': String(o.v === selected),
    onclick: () => { renderOpts(box, options, o.v, onPick); onPick?.(o.v); },
  }, o.dots || null, o.label)));
}
function renderWho(selected) {
  const options = [
    ...orderedUids().map((u) => ({ v: u, label: nameOf(u), dots: h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }) })),
    { v: 'both', label: 'Ensemble', dots: whoDots('both') },
  ];
  renderOpts('#task-who', options, selected, () => renderLock());
}
function renderCats(selected) {
  renderOpts('#task-cat', CATS.map(([v, label]) => ({ v, label })), selected, () => renderShortcuts());
}
const pickedWho = () => $('#task-who').dataset.value || S.uid;
const pickedCat = () => $('#task-cat').dataset.value || 'menage';

// Cadenas : un élément privé n'est visible que par soi ; l'autre voit seulement « Privé » et l'heure
function renderLock() {
  const btn = $('#task-lock');
  const who = pickedWho();
  const allowed = who === S.uid;
  const on = allowed && S.lockOn;
  btn.disabled = !allowed;
  btn.setAttribute('aria-pressed', String(on));
  btn.setAttribute('aria-label', on ? 'Privé, toucher pour partager' : 'Partagé, toucher pour rendre privé');
  let note = 'Visible par vous deux.';
  if (who === 'both') note = 'À deux, c\'est forcément partagé.';
  else if (!allowed) note = 'Seul ce qui est pour toi peut être privé.';
  else if (on) note = `Privé : ${otherUid() ? nameOf(otherUid()) : 'l\'autre'} verra seulement « Privé »${$('#task-time').value ? ` à ${$('#task-time').value}` : ' ce jour-là'}.`;
  $('#task-lock-note').textContent = note;
}

// ---------- Actions (icône + nom) ----------
// Liste par défaut : uniquement le ménage de l'appartement, des plus fréquentes aux plus rares.
// Elle est partagée et modifiable (Réglages → Actions) : ajout, suppression, changement de rang.
const DEFAULT_ACTIONS = [
  { e: '🍽️', label: 'Vaisselle' },
  { e: '🧽', label: 'Plan de travail' },
  { e: '🚰', label: 'Évier' },
  { e: '🍳', label: 'Plaques de cuisson' },
  { e: '🗑️', label: 'Poubelles' },
  { e: '🧹', label: 'Aspirateur' },
  { e: '🪶', label: 'Poussière' },
  { e: '🧺', label: 'Linge' },
  { e: '♻️', label: 'Tri' },
  { e: '🧼', label: 'Cuisine' },
  { e: '♨️', label: 'Micro-ondes' },
  { e: '🚽', label: 'Toilettes' },
  { e: '🛁', label: 'Salle de bain' },
  { e: '🪣', label: 'Serpillière' },
  { e: '🛏️', label: 'Draps' },
  { e: '👕', label: 'Repassage' },
  { e: '🔥', label: 'Four' },
  { e: '🧊', label: 'Frigo' },
  { e: '📦', label: 'Rangement' },
  { e: '🪟', label: 'Vitres' },
];
// Mots reconnus pour deviner l'icône en tapant le nom (les plus précis d'abord)
const KEYWORDS = [
  ['♨️', ['micro-onde', 'micro onde', 'microonde']],
  ['🔥', ['four']],
  ['🍳', ['plaque', 'plaques de cuisson', 'gaziniere', 'hotte', 'induction']],
  ['🚰', ['evier', 'robinet']],
  ['🧽', ['plan de travail', 'plans de travail', 'eponge', 'table']],
  ['🧊', ['frigo', 'refrigerateur', 'congelateur', 'degivrer']],
  ['🍽️', ['vaisselle', 'assiette', 'lave-vaisselle']],
  ['🗑️', ['poubelle', 'ordure', 'dechet']],
  ['♻️', ['tri', 'recyclage', 'recycler', 'verre', 'carton']],
  ['🪶', ['poussiere', 'depoussierer', 'plumeau']],
  ['🧹', ['aspirateur', 'aspirer', 'balai', 'balayer']],
  ['🪣', ['serpillere', 'serpilliere', 'laver le sol', 'sol']],
  ['🧺', ['linge', 'lessive', 'machine', 'etendre', 'plier', 'seche-linge']],
  ['👕', ['repassage', 'repasser']],
  ['🛏️', ['lit', 'drap', 'housse', 'couette']],
  ['🚽', ['toilette', 'wc']],
  ['🛁', ['salle de bain', 'sdb', 'douche', 'baignoire', 'lavabo', 'bain']],
  ['🪟', ['vitre', 'fenetre', 'miroir']],
  ['📦', ['rangement', 'ranger', 'placard', 'armoire']],
  ['🧼', ['cuisine', 'nettoyer', 'nettoyage', 'menage']],
];
const EMOJI_RE = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s*/u;
const ONE_EMOJI_RE = /^\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*$/u;

function actions() { return S.actions && S.actions.length ? S.actions : DEFAULT_ACTIONS; }

function splitTitle(title) {
  const m = (title || '').match(EMOJI_RE);
  return m ? { emoji: m[1], text: title.slice(m[0].length) } : { emoji: '', text: title || '' };
}

const normalize = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function hasWord(norm, kw) {
  // Mot entier (avec pluriel en -s ou -x) : « sol » ne reconnaît pas « solde »
  const k = normalize(kw).replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${k}[sx]?(?![a-z])`).test(norm);
}
const STOP = new Set(['les', 'des', 'une', 'pour', 'avec', 'dans', 'sur', 'faire', 'passer', 'laver', 'nettoyer']);

function suggestEmoji(text) {
  const norm = normalize(text);
  if (!norm.trim()) return '';
  const labelMatch = (a) => normalize(a.label).split(/[^a-z]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w)).some((w) => hasWord(norm, w));
  const defaults = new Set(DEFAULT_ACTIONS.map((a) => normalize(a.label)));
  // 1. Actions ajoutées par vous : prioritaires, on cherche les mots de leur nom
  for (const a of actions()) if (!defaults.has(normalize(a.label)) && labelMatch(a)) return a.e;
  // 2. Mots-clés connus pour les actions de départ
  const available = new Set(actions().map((a) => a.e));
  for (const [e, kws] of KEYWORDS) {
    if (available.has(e) && kws.some((kw) => hasWord(norm, kw))) return e;
  }
  // 3. Nom des autres actions
  for (const a of actions()) if (labelMatch(a)) return a.e;
  return '';
}

// Raccourcis de ménage : un mot touché remplit le titre
function renderShortcuts() {
  const box = $('#task-shortcuts');
  box.hidden = pickedCat() !== 'menage' || S.lockOn;
  box.replaceChildren(...actions().map((a) => h('button', {
    type: 'button', 'aria-pressed': String(!!a.label && $('#task-title').value.trim() === a.label),
    onclick: () => pickAction(a),
  }, a.label)));
}

function pickAction(a) {
  const input = $('#task-title');
  if (input.value.trim() === a.label) { input.value = ''; S.pickedEmoji = ''; }
  else { input.value = a.label; S.pickedEmoji = a.e || ''; }
  S.emojiManual = true;
  renderShortcuts();
}

function openTask(t, dateStr) {
  if (t && !canEdit(t)) { openOrExplain(t); return; }
  S.editing = t;
  $('#task-sheet-title').textContent = t ? 'Modifier' : 'Nouvelle entrée';
  const priv = !!t && isPrivate(t);
  const parts = priv ? { emoji: '', text: titleOf(t) } : splitTitle(t ? t.title : '');
  $('#task-title').value = parts.text;
  $('#task-comment').value = t ? commentOf(t) : '';
  // L'icône d'origine (anciennes tâches) est gardée telle quelle dans les données
  S.pickedEmoji = parts.emoji;
  S.emojiManual = !!parts.emoji;
  S.lockOn = priv;
  $('#task-date').value = t ? t.date : (dateStr || ymd(new Date()));
  $('#task-time').value = t ? timeOf(t) : '';
  renderCats(t ? catOf(t) : (S.view === 'shop' ? 'courses' : 'menage'));
  renderWho(t ? t.assignee : S.uid);
  renderRepeat(t ? freqOf(t) : '');
  renderLock();
  renderShortcuts();
  $('#task-shortcuts').scrollLeft = 0;
  const hasComment = !!$('#task-comment').value.trim();
  $('#task-comment-field').hidden = !hasComment;
  $('#task-comment-toggle').hidden = hasComment;
  $('#task-delete').hidden = !t;
  $('#task-error').hidden = true;
  $('#task-sheet').showModal();
}

function saveTask(e) {
  e.preventDefault();
  const text = $('#task-title').value.trim().slice(0, 80);
  const comment = $('#task-comment').value.trim().slice(0, 500);
  const date = $('#task-date').value;
  const time = /^\d{2}:\d{2}$/.test($('#task-time').value) ? $('#task-time').value : '';
  const assignee = pickedWho();
  const category = pickedCat();
  const priv = S.lockOn && assignee === S.uid;
  const freq = currentRepeat();
  const repeat = freq ? { freq } : null;
  const err = $('#task-error');
  if (!text) { err.textContent = 'Écris de quoi il s\'agit.'; err.hidden = false; return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { err.textContent = 'Choisis un jour.'; err.hidden = false; return; }

  // Privé : le vrai titre et le commentaire partent dans « secrets », que seul le propriétaire peut lire.
  // La tâche partagée ne garde que « Privé », le jour et l'heure.
  const title = priv ? PRIVATE_TITLE : (S.pickedEmoji ? `${S.pickedEmoji} ${text}` : text);
  const shared = { title, date, time, category, assignee, comment: priv ? '' : comment, repeat, private: priv };
  const t = S.editing;
  const ref = t ? doc(db, 'tasks', t.id) : doc(collection(db, 'tasks'));
  if (priv) {
    S.secrets.set(ref.id, { owner: S.uid, title: text, comment });
    track(setDoc(doc(db, 'secrets', ref.id), { owner: S.uid, title: text, comment, updatedAt: serverTimestamp(), v: DATA_VERSION }));
  } else if (t && isPrivate(t)) {
    // Redevient partagé : on vide la fiche privée (jamais effacée, pour rester récupérable)
    track(setDoc(doc(db, 'secrets', ref.id), { owner: S.uid, title: titleOf(t), comment: '', updatedAt: serverTimestamp(), v: DATA_VERSION }));
  }
  if (t) {
    track(updateDoc(ref, { ...shared, updatedAt: serverTimestamp(), updatedBy: S.uid }));
  } else {
    track(setDoc(ref, {
      ...shared, completions: {}, deleted: false,
      createdBy: S.uid, createdAt: Date.now(),
      updatedAt: serverTimestamp(), updatedBy: S.uid,
      v: DATA_VERSION,
    }));
  }
  $('#task-sheet').close();
  // Le calendrier se place sur le jour choisi (l'accueil reste l'accueil)
  S.weekStart = mondayOf(parseYmd(date));
  S.monthStart = firstOfMonth(parseYmd(date));
  S.selDay = date;
  renderView();
  if (S.view === 'home' && !t) {
    if (freq) toast(`Ajouté : ${repeatLabel(freq, date).toLowerCase()}`);
    else if (date !== ymd(new Date())) toast(`Ajouté pour ${fFull.format(parseYmd(date))}`);
  }
}

// ---------- Tâches de ménage de départ (choisies et réparties ensemble) ----------
// [titre, fréquence, détail, qui] — qui : 'me' = la personne qui touche le bouton (celle qui a fait le choix),
// 'other' = l'autre, 'both' = Nous deux.
// Détail — semaine : jour (0 = dimanche … 6 = samedi) ; mois : [n-ième, jour] ;
// 3 mois : [mois du trimestre 0-2 (0 = janv/avr/juil/oct), n-ième, jour]
const STARTER = [
  ['🍽️ Vaisselle', 'daily', null, 'both'], ['🍽️ Lave-vaisselle', 'daily', null, 'both'],
  ['🧽 Essuyer le plan de travail', 'daily', null, 'both'], ['🍳 Essuyer les plaques de cuisson', 'daily', null, 'both'],
  ['🗑️ Sortir la poubelle', 'daily', null, 'other'], ['🪟 Aérer l\'appartement', 'daily', null, 'me'],
  ['📦 Ranger le salon', 'daily', null, 'both'], ['🐾 Litière', 'daily', null, 'both'],
  ['🧽 Nettoyer la table basse', 'daily', null, 'both'], ['🧹 Aspirateur rapide', 'daily', null, 'me'],
  ['🧺 Lessive', 'weekly', 1, 'me'], ['🪶 Poussière', 'weekly', 2, 'other'], ['🚽 Toilettes', 'weekly', 3, 'both'],
  ['👕 Plier ou repasser le linge', 'weekly', 4, 'me'], ['🧼 Poignées et interrupteurs', 'weekly', 5, 'both'],
  ['🧹 Aspirateur', 'weekly', 6, 'other'], ['🪣 Serpillière', 'weekly', 6, 'me'], ['🛁 Salle de bain', 'weekly', 0, 'both'],
  ['🍽️ Filtre du lave-vaisselle', 'monthly', [1, 6], 'both'], ['🗑️ Laver la poubelle', 'monthly', [2, 6], 'other'],
  ['🧼 Cuisine à fond', 'monthly', [3, 6], 'both'], ['🛋️ Aspirer le canapé et le matelas', 'monthly', [4, 6], 'other'],
  ['🧊 Nettoyer le frigo', 'quarterly', [0, 1, 6], 'other'], ['♨️ Nettoyer le micro-ondes', 'quarterly', [0, 1, 0], 'me'],
  ['🔥 Nettoyer le four', 'quarterly', [1, 2, 6], 'other'], ['🪟 Laver les vitres', 'quarterly', [1, 3, 6], 'me'],
  ['🪶 Plinthes et luminaires', 'quarterly', [2, 2, 6], 'other'],
];

// Première date à partir d'aujourd'hui qui correspond au rythme voulu
function starterDate(freq, spec) {
  let d = new Date(); d = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  for (let i = 0; i < 400; i++, d = addDays(d, 1)) {
    if (freq === 'daily') return ymd(d);
    if (freq === 'weekly' && d.getDay() === spec) return ymd(d);
    if (freq === 'monthly' && d.getDay() === spec[1] && nthOf(d) === spec[0]) return ymd(d);
    if (freq === 'quarterly' && d.getMonth() % 3 === spec[0] && d.getDay() === spec[2] && nthOf(d) === spec[1]) return ymd(d);
  }
  return ymd(new Date());
}

function starterAssignee(who) {
  if (who === 'me') return S.uid;
  if (who === 'other') return otherUid();
  return 'both';
}
function repartitionDone() { try { return localStorage.getItem('repartitionApplied') === '1'; } catch { return false; } }

// Ce qu'il reste à faire : tâches à créer, et tâches déjà créées (à « Nous deux ») à attribuer
function starterPlan() {
  const byTitle = new Map([...S.tasks.values()].map((t) => [t.title, t]));
  const create = [], assign = [];
  for (const item of STARTER) {
    const t = byTitle.get(item[0]);
    if (!t) create.push(item);
    else if (!repartitionDone() && item[3] !== 'both' && t.assignee === 'both') assign.push([t, item]);
  }
  return { create, assign, count: create.length + assign.length };
}

async function addStarterTasks() {
  const { create, assign, count } = starterPlan();
  if (!count) { toast('Votre répartition est déjà en place.'); return; }
  if (!otherUid()) {
    confirmDialog('Il manque l\'autre compte',
      'Pour attribuer des tâches à l\'autre personne, elle doit d\'abord se connecter une fois sur son téléphone et choisir son prénom. Réessaie ensuite.',
      'OK', false, true);
    return;
  }
  const items = [...create, ...assign.map(([, it]) => it)];
  const n = (w) => items.filter((x) => x[3] === w).length;
  const ok = await confirmDialog('Mettre en place votre répartition ?',
    `${n('me')} tâches pour ${nameOf(S.uid)} (toi), ${n('other')} pour ${nameOf(otherUid())}, ${n('both')} à vous deux.\n\n${create.length ? `${create.length} tâches seront ajoutées. ` : ''}${assign.length ? `${assign.length} tâches déjà dans l'app seront attribuées. ` : ''}Tu pourras tout changer ensuite en touchant une tâche.`,
    'Valider');
  if (!ok) return;
  const b = writeBatch(db);
  const now = Date.now();
  create.forEach(([title, freq, spec, who], i) => {
    b.set(doc(collection(db, 'tasks')), {
      title, date: starterDate(freq, spec), assignee: starterAssignee(who), comment: '',
      completions: {}, repeat: { freq }, deleted: false,
      createdBy: S.uid, createdAt: now + i, updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
    });
  });
  for (const [t, item] of assign) {
    b.update(doc(db, 'tasks', t.id), { assignee: starterAssignee(item[3]), updatedAt: serverTimestamp(), updatedBy: S.uid });
  }
  track(b.commit());
  try { localStorage.setItem('repartitionApplied', '1'); } catch { /* rien */ }
  $('#menu-sheet').close();
  setView('month');
  toast('Répartition en place.');
}

// ---------- Gestion des actions (Réglages) ----------
function saveActions(items) {
  S.actions = items;
  track(setDoc(doc(db, 'config', 'actions'), { items, updatedAt: serverTimestamp(), updatedBy: S.uid }));
  renderActionsManager();
}

function renderActionsManager() {
  const list = actions();
  $('#actions-list').replaceChildren(...list.map((a, i) => h('li', {},
    h('span', { class: 'act-rank', text: i + 1 }),
    h('span', { class: 'act-label', text: a.label }),
    h('button', {
      type: 'button', class: 'icon-btn small', 'aria-label': `Monter ${a.label}`, disabled: i === 0,
      onclick: () => { const l = [...list]; [l[i - 1], l[i]] = [l[i], l[i - 1]]; saveActions(l); },
    }, svgArrow('up')),
    h('button', {
      type: 'button', class: 'icon-btn small', 'aria-label': `Descendre ${a.label}`, disabled: i === list.length - 1,
      onclick: () => { const l = [...list]; [l[i + 1], l[i]] = [l[i], l[i + 1]]; saveActions(l); },
    }, svgArrow('down')),
    h('button', {
      type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${a.label}`,
      onclick: () => {
        const l = list.filter((_, j) => j !== i);
        saveActions(l);
        toast(`« ${a.label} » retirée`, { label: 'Annuler', run: () => saveActions(list) });
      },
    }, svgArrow('x')))));
  // Rang proposé pour une nouvelle action
  const sel = $('#act-rank');
  const keep = sel.value;
  sel.replaceChildren(...Array.from({ length: list.length + 1 }, (_, i) => h('option', { value: i, text: i === list.length ? `${i + 1} (en dernier)` : String(i + 1) })));
  sel.value = keep !== '' && Number(keep) <= list.length ? keep : String(list.length);
}

function svgArrow(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '18'); svg.setAttribute('height', '18'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', kind === 'up' ? 'M6 15l6-6 6 6' : kind === 'down' ? 'M6 9l6 6 6-6' : 'M7 7l10 10M17 7L7 17');
  p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2');
  p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
  svg.append(p);
  return svg;
}

function addAction(e) {
  e.preventDefault();
  const err = $('#act-error');
  const label = $('#act-label').value.trim().slice(0, 30);
  const rank = Number($('#act-rank').value);
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  err.hidden = true;
  if (!label) return fail('Donne un nom au raccourci.');
  const list = actions();
  if (list.some((a) => normalize(a.label) === normalize(label))) return fail('Ce raccourci existe déjà.');
  if (list.length >= 60) return fail('60 raccourcis maximum.');
  const l = [...list];
  l.splice(Number.isFinite(rank) ? rank : l.length, 0, { e: '', label });
  saveActions(l);
  $('#act-label').value = '';
  toast(`« ${label} » ajoutée en position ${l.findIndex((a) => a.label === label) + 1}`);
}

function openActions() {
  $('#act-error').hidden = true;
  $('#act-rank').value = '';
  renderActionsManager();
  $('#actions-dialog').showModal();
}

function deleteTask() {
  const t = S.editing;
  if (!t || !canEdit(t)) return;
  $('#task-sheet').close();
  // Jamais d'effacement définitif : la tâche est seulement masquée (récupérable)
  track(updateDoc(doc(db, 'tasks', t.id), {
    deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid,
  }));
  toast('Supprimé', {
    label: 'Annuler',
    run: () => track(updateDoc(doc(db, 'tasks', t.id), {
      deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid,
    })),
  });
}

// =====================================================================
//  Accueil : ma journée, récap de la semaine, rappels, notes partagées
// =====================================================================
const fLongDay = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
const fShortDay = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric' });

function celebrateIfAllDone(ds) {
  if (ds !== ymd(new Date())) return;
  const mine = (tasksByDay(ds, ds).get(ds) || []).filter(isMine);
  if (mine.length && mine.every((t) => isDone(t, ds))) toast('Tout est fait pour aujourd\'hui.');
}

function block(title, side, ...body) {
  return h('section', { class: 'block' },
    h('div', { class: 'block-head' }, h('h2', { class: 'label', text: title }), side || null),
    h('div', { class: 'block-body' }, ...body));
}

function renderHome() {
  const now = new Date();
  const today = ymd(now);
  const me = S.members[S.uid];

  // --- Ma journée (moi + ce qu'on fait à deux) ---
  const todayList = (tasksByDay(today, today).get(today) || []).filter(isMine);
  const doneToday = todayList.filter((t) => isDone(t, today)).length;
  const yesterday = ymd(addDays(now, -1));
  const overdue = [];
  const lastMissed = new Map();
  const past = tasksByDay(ymd(addDays(now, -14)), yesterday);
  for (const [ds, list] of [...past.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const t of list) {
      if (!isMine(t) || isDone(t, ds) || !canEdit(t)) continue;
      const freq = freqOf(t);
      if (!freq) overdue.push([t, ds]);
      // Ce qui se répète : seulement le dernier oubli, et pas le quotidien (ça revient demain)
      else if (freq !== 'daily') lastMissed.set(t.id, [t, ds]);
    }
  }
  const todayIds = new Set(todayList.map((t) => t.id));
  for (const [id, pair] of lastMissed) if (!todayIds.has(id)) overdue.push(pair);
  overdue.sort((a, b) => (a[1] < b[1] ? -1 : 1));
  const lateText = (ds) => (ds === yesterday ? 'pas fait hier' : `pas fait ${fWeekday.format(parseYmd(ds))}`);

  const left = todayList.length - doneToday;
  const next = todayList.find((t) => !isDone(t, today) && timeOf(t));
  let summary;
  if (!todayList.length) summary = 'rien de prévu pour toi aujourd\'hui.';
  else if (!left) summary = 'tout est fait pour aujourd\'hui.';
  else summary = `encore ${left} chose${left > 1 ? 's' : ''} à faire.${next ? ` Prochain : ${titleOf(next)} à ${timeOf(next)}.` : ''}`;

  const monday = mondayOf(now);
  const head = h('div', { class: 'home-head' },
    h('h1', { class: 'hh-day', text: cap(fLongDay.format(now)) }),
    h('div', { class: 'hh-week', 'aria-hidden': 'true' },
      WEEKDAY_LETTERS.map((l, i) => {
        const d = addDays(monday, i);
        return h('span', { class: ymd(d) === today ? 'is-today' : null }, h('small', { text: l }), h('b', { text: d.getDate() }));
      })));
  const greet = h('p', { class: 'greet', text: `${me?.name ? `Bonjour ${me.name}` : 'Bonjour'}, ${summary}` });

  const myDay = block('Aujourd\'hui',
    todayList.length ? h('span', { class: 'count', text: `${doneToday} / ${todayList.length}` }) : null,
    todayList.length ? taskList(todayList, today, 'home') : h('p', { class: 'empty', text: 'Rien de prévu. Profite.' }),
    overdue.length ? h('ul', { class: 'rows' }, overdue.map(([t, ds]) => taskRow(t, ds, { late: lateText(ds) }))) : null);

  // --- Côté de l'autre ---
  const other = otherUid();
  let otherBlock = null;
  if (other) {
    const list = (tasksByDay(today, today).get(today) || []).filter((t) => t.assignee === other);
    otherBlock = block(`Côté ${nameOf(other)}`, h('i', { class: 'dot-p', vars: { '--c': colorOf(other) } }),
      list.length ? h('ul', { class: 'rows' }, list.map((t) => {
        const done = isDone(t, today);
        return h('li', { class: `row simple${done ? ' is-done' : ''}${isPrivate(t) ? ' is-private' : ''}` },
          h('button', { type: 'button', class: 'row-main', onclick: () => openOrExplain(t) },
            h('span', { class: 'row-title', text: titleOf(t) })),
          timeOf(t) ? h('span', { class: 'row-time', text: timeOf(t) }) : null);
      })) : h('p', { class: 'empty', text: 'Rien de prévu aujourd\'hui.' }));
  }

  // --- Répartition de la semaine ---
  const wStart = mondayOf(now);
  const week = tasksByDay(ymd(wStart), ymd(addDays(wStart, 6)));
  const stats = [...orderedUids(), 'both'].map((k) => {
    let total = 0, done = 0;
    for (const [ds, list] of week) for (const t of list) if (t.assignee === k) { total++; if (isDone(t, ds)) done++; }
    return { k, total, done };
  }).filter((x) => x.k !== 'both' || x.total);
  const recap = block('Cette semaine', null, recapList(stats));

  // --- Rappels ---
  const notes = [...S.notes.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const reminders = notes.filter((n) => n.kind === 'reminder').sort((a, b) => Number(a.done) - Number(b.done));
  const doneCount = reminders.filter((n) => n.done).length;
  const reminderBlock = block('Rappels',
    doneCount ? h('button', { type: 'button', class: 'link-btn', onclick: clearDoneReminders, text: 'Effacer les faits' }) : null,
    reminders.length ? h('ul', { class: 'rows' }, reminders.map((n) => h('li', { class: `row simple${n.done ? ' is-done' : ''}` },
      h('button', {
        type: 'button', class: 'check', role: 'checkbox', 'aria-checked': String(!!n.done),
        'aria-label': `${n.text} : ${n.done ? 'fait' : 'à faire'}`,
        onclick: () => updateNote(n, { done: !n.done }),
      }),
      h('button', { type: 'button', class: 'note-text', onclick: () => openNote(n), text: n.text })))) : null,
    h('form', { class: 'quick-add', onsubmit: (e) => {
      e.preventDefault();
      const input = e.target.querySelector('input');
      const text = input.value.trim();
      if (!text) return;
      createNote('reminder', text);
      input.value = '';
    } },
    h('input', { type: 'text', maxlength: 200, placeholder: 'Ajouter un rappel…', 'aria-label': 'Nouveau rappel', enterkeyhint: 'done' }),
    h('button', { type: 'submit', class: 'icon-btn', 'aria-label': 'Ajouter le rappel' }, plusIcon())));

  // --- Notes partagées ---
  const shared = notes.filter((n) => n.kind === 'note').reverse();
  const notesBlock = block('Notes',
    h('button', { type: 'button', class: 'link-btn', onclick: () => openNote(null), text: '+ Note' }),
    shared.length ? h('ul', { class: 'notes' }, shared.map((n) => h('li', {}, h('button', { type: 'button', class: 'note', onclick: () => openNote(n) },
      h('span', { class: 'note-body', text: n.text }),
      h('span', { class: 'note-meta', text: `${nameOf(n.createdBy)} · ${fDayMonth.format(new Date(n.createdAt || Date.now()))}` })))))
      : h('p', { class: 'empty', text: 'Codes, idées, infos utiles à partager.' }));

  $('#home').replaceChildren(head, greet, myDay, otherBlock, recap, reminderBlock, notesBlock);
}

// ---------- Budget : partage au prorata des revenus ----------
// Les montants sont gardés en centimes (nombres entiers) pour éviter les erreurs d'arrondi.
// Les calculs eux-mêmes sont dans budget-core.js (testés à part).
const fEur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const fEurC = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
const eur = (c) => (c % 100 ? fEurC : fEur).format(c / 100);
const eurSigned = (c) => `${c < 0 ? '−' : '+'}${eur(Math.abs(c))}`;
function parseEur(v) {
  const t = String(v || '').replace(/\s|€/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const c = Math.round(Number(t) * 100);
  return c <= 100000000 ? c : null;
}
const toInput = (c) => (Number.isInteger(c) && c > 0 ? String(c / 100).replace('.', ',') : '');
const cents = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const fmtPct = (n) => `${String(n).replace('.', ',')} %`;
const fMonthAbbr = new Intl.DateTimeFormat('fr-FR', { month: 'short' });
const monthOfKey = (mk) => { const [y, m] = mk.split('-').map(Number); return new Date(y, m - 1, 1); };
const monthName = (mk) => fMonthOnly.format(monthOfKey(mk));
// Ordre fixe des deux comptes pour le calcul : le même résultat sur les deux téléphones, au centime près
const calcUids = () => orderedUids().slice().sort();

function saveBudget(fields) {
  S.budget = { ...(S.budget || {}), ...fields };
  track(setDoc(doc(db, 'budget', 'settings'), { ...fields, updatedAt: serverTimestamp(), updatedBy: S.uid }, { merge: true }));
}

// --- Budget de chaque mois ---
// Chaque mois a sa propre fiche (budgetMonths/AAAA-MM). Un mois sans fiche reprend le mois d'avant.
function monthDoc(m) {
  return {
    incomes: { ...m.incomes },
    fixed: m.fixed.slice(0, 40).map((f) => ({
      id: f.id || `f${Math.random().toString(36).slice(2, 9)}`, label: f.label.slice(0, 40), amount: cents(f.amount),
      ...(f.cat ? { cat: f.cat } : {}), recurring: f.recurring !== false,
    })),
    groceries: cents(m.groceries), plan: { ...m.plan }, margin: cents(m.margin),
    balance: Number.isInteger(m.balance) ? m.balance : null,
    updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
  };
}
function monthOf(mk) { return deriveMonth(mk, S.months, S.budget); }
function saveMonth(mk, changes) {
  const next = { ...monthOf(mk), ...changes };
  const data = monthDoc(next);
  S.months = { ...S.months, [mk]: { ...data, updatedAt: null } };
  track(setDoc(doc(db, 'budgetMonths', mk), data));
  // Le mois en cours reste aussi recopié dans les réglages d'avant : un téléphone pas encore à jour voit les bons chiffres
  if (mk === monthKey(new Date())) {
    saveBudget({ incomes: data.incomes, fixed: data.fixed, groceries: data.groceries, margin: data.margin, plan: data.plan });
  }
}
// Au premier passage du mois, on fige sa fiche : changer un salaire plus tard ne réécrit pas le passé
let ensuring = false;
async function ensureCurrentMonth() {
  const mk = monthKey(new Date());
  if (ensuring || !S.monthsReady || !S.budgetReady || S.months[mk] || !S.online) return;
  const B = S.budget || {};
  const used = Object.keys(B.incomes || {}).length || (Array.isArray(B.fixed) && B.fixed.length) || B.groceries || Object.keys(S.months).length;
  if (!used) return;
  ensuring = true;
  try {
    const ref = doc(db, 'budgetMonths', mk);
    const data = monthDoc(monthOf(mk));
    await runTransaction(db, async (tx) => { if (!(await tx.get(ref)).exists()) tx.set(ref, data); });
  } catch (e) {
    if (e?.code !== 'permission-denied') console.warn('Fiche du mois non créée', e?.code);
  } finally { ensuring = false; }
}

// --- Opérations bancaires (le « réel ») ---
// On n'écoute que les 6 derniers mois affichés, pour rester loin des limites gratuites de Firebase.
let opsUnsub = null;
function watchOps(mk) {
  const from = addMonthKey(mk, -5);
  const key = `${from}_${mk}`;
  if (S.opsWindow === key || !db || !S.uid) return;
  S.opsWindow = key;
  if (opsUnsub) opsUnsub();
  opsUnsub = onSnapshot(
    query(collection(db, 'ops'), where('month', '>=', from), where('month', '<=', mk)),
    { includeMetadataChanges: true },
    (snap) => {
      S.ops = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]).filter(([, o]) => !o.deleted));
      onMeta('ops', snap.metadata);
      if (S.view === 'budget') renderBudgetSafe();
      renderStatus();
    },
    softListenError,
  );
}
function stopOps() { if (opsUnsub) opsUnsub(); opsUnsub = null; S.opsWindow = ''; }
const opsOf = (mk) => [...S.ops.values()].filter((o) => o.month === mk)
  .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.createdAt || 0) - (a.createdAt || 0)));
const spendsOf = (mk) => [...S.spends.values()].filter((x) => typeof x.date === 'string' && x.date.startsWith(mk))
  .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt || 0) - (b.createdAt || 0)));

function newOpId() { return `o${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`; }
function opDoc(o, source) {
  return {
    date: o.date, month: o.date.slice(0, 7), amount: o.amount, label: String(o.label).slice(0, 140),
    kind: KIND_KEYS.includes(o.kind) ? o.kind : 'other',
    nature: NATURE_KEYS.includes(o.nature) ? o.nature : 'expense',
    cat: BCAT_KEYS.includes(o.cat) ? o.cat : 'autres',
    check: !!o.doubt && !o.touched, source, account: 'commun', deleted: false,
    createdBy: S.uid, createdAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
  };
}
function updateOp(op, changes) {
  S.ops.set(op.id, { ...op, ...changes, check: false });
  track(updateDoc(doc(db, 'ops', op.id), { ...changes, check: false, updatedAt: serverTimestamp(), updatedBy: S.uid }));
  // On retient votre choix pour ce commerçant
  const next = { ...op, ...changes };
  learn(merchantKey(op.label), next.cat, next.nature);
}
function removeOp(op) {
  track(updateDoc(doc(db, 'ops', op.id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
  toast('Opération retirée', {
    label: 'Annuler',
    run: () => track(updateDoc(doc(db, 'ops', op.id), { deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid })),
  });
}
// Mémorise « ce commerçant va dans cette catégorie »
function learn(key, cat, nature, batchRules) {
  if (!key || !BCAT_KEYS.includes(cat) || !NATURE_KEYS.includes(nature)) return;
  const rules = batchRules || { [key]: `${cat}|${nature === 'refund' ? 'expense' : nature}` };
  if (!batchRules && S.merchants[key] === rules[key]) return;
  if (Object.keys(S.merchants).length + Object.keys(rules).length > 900) return;
  S.merchants = { ...S.merchants, ...rules };
  track(setDoc(doc(db, 'config', 'merchants'), { rules, updatedAt: serverTimestamp(), updatedBy: S.uid }, { merge: true }));
}

// Pendant qu'on tape un montant, on ne redessine pas la page sous ses doigts
let budgetDirty = false;
function renderBudgetSafe() {
  if ($('#budget').contains(document.activeElement) && document.activeElement.tagName === 'INPUT') { budgetDirty = true; return; }
  renderBudget();
}

function moneyInput(value, label, onSave) {
  return h('span', { class: 'money-box' }, moneyField(value, label, onSave), h('span', { class: 'eur', text: '€' }));
}
function moneyField(value, label, onSave) {
  return h('input', {
    type: 'text', inputmode: 'decimal', class: 'money-in', value: toInput(value), placeholder: '0', 'aria-label': label,
    enterkeyhint: 'done', autocomplete: 'off',
    onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
    onchange: (e) => {
      const c = e.target.value.trim() === '' ? 0 : parseEur(e.target.value);
      if (c === null) { toast('Montant non compris : écris par exemple 1250 ou 12,50.'); e.target.value = toInput(value); return; }
      onSave(c);
    },
    onblur: () => { if (budgetDirty) { budgetDirty = false; setTimeout(renderBudget, 0); } },
  });
}
function pick(options, value, label, onChange, cls = 'pick') {
  return h('select', { class: cls, 'aria-label': label, onchange: (e) => onChange(e.target.value) },
    options.map(([k, l]) => h('option', { value: k, selected: k === value }, l)));
}
const SPEND_OPTS = BCATS.filter(([k]) => SPEND_CATS.includes(k));

// Tout ce qu'il faut pour afficher un mois
function budgetModel(mk) {
  const m = monthOf(mk);
  const uids = orderedUids();
  const spends = spendsOf(mk);
  const t = plannedTotals(m, spends);
  const revenue = uids.reduce((n, u) => n + cents(m.incomes[u]), 0);
  const ready = uids.length === 2 && uids.every((u) => cents(m.incomes[u]) > 0);
  const part = {}, pct = {}, savePart = {};
  const commonMonthly = [...S.savings.values()].filter((g) => g.scope === 'common').reduce((n, g) => n + cents(g.monthly), 0);
  if (ready) {
    const [a, b] = calcUids();
    [part[a], part[b]] = splitByIncome(t.toFund, m.incomes[a], m.incomes[b]);
    [pct[a], pct[b]] = sharePercents(m.incomes[a], m.incomes[b]);
    [savePart[a], savePart[b]] = splitByIncome(commonMonthly, m.incomes[a], m.incomes[b]);
  }
  const ops = opsOf(mk);
  return { mk, m, uids, spends, t, revenue, ready, part, pct, ops, commonMonthly, savePart, cat: byCategory(m, spends, ops), flows: monthFlows(ops) };
}

function renderBudget() {
  if (!S.budgetMonth) S.budgetMonth = firstOfMonth(new Date());
  const mk = monthKey(S.budgetMonth);
  watchOps(mk);
  const isNow = mk === monthKey(new Date());
  const tabs = h('div', { class: 'subtabs budget-tabs' },
    h('span', { class: 'seg', role: 'group', 'aria-label': 'Partie du budget' },
      [['mois', 'Le mois'], ['synthese', 'Synthèse'], ['epargne', 'Épargne']].map(([k, l]) => h('button', {
        type: 'button', 'aria-pressed': String(S.budgetTab === k), text: l,
        onclick: () => { S.budgetTab = k; try { localStorage.setItem('budgetTab', k); } catch { /* rien */ } renderBudget(); },
      }))),
    isNow ? null : h('button', { type: 'button', class: 'link-btn', text: 'Ce mois-ci', onclick: () => { S.budgetMonth = firstOfMonth(new Date()); renderBudget(); } }));
  const monthNav = h('div', { class: 'navrow budget-nav' },
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois précédent', onclick: () => { S.budgetMonth = addMonths(S.budgetMonth, -1); renderBudget(); } }, chevron('M15 5l-7 7 7 7')),
    h('span', { class: 'period', text: monthName(mk) }),
    h('span', { class: 'navline', 'aria-hidden': 'true' }),
    h('span', { class: 'label muted', text: S.budgetMonth.getFullYear() }),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois suivant', onclick: () => { S.budgetMonth = addMonths(S.budgetMonth, 1); renderBudget(); } }, chevron('M9 5l7 7-7 7')));
  const M = budgetModel(mk);
  const body = S.budgetTab === 'synthese' ? renderSynthese(M) : S.budgetTab === 'epargne' ? renderEpargne(M) : renderMonthPlan(M);
  $('#budget').replaceChildren(pageTitle('Budget'), tabs, monthNav, ...body);
}

const step = (n, title, side, ...body) => h('section', { class: 'block step' },
  h('div', { class: 'block-head' }, h('h2', { class: 'label' }, h('span', { class: 'step-n', text: n }), title), side || null),
  h('div', { class: 'block-body' }, ...body));
const sub = (title, amount) => h('div', { class: 'sub-head' }, h('h3', { text: title }), amount == null ? null : h('span', { class: 'count', text: eur(amount) }));

// =====================================================================
//  « Le mois » : revenus, prévisionnel, partage, réel
// =====================================================================
function renderMonthPlan(M) {
  const { mk, m, uids, t } = M;
  const name = monthName(mk);
  const save = (changes) => saveMonth(mk, changes);
  const intro = h('p', { class: 'budget-intro', text: 'Remplissez les étapes 1 et 2. L\'étape 3 calcule ce que chacun verse sur le compte commun, l\'étape 4 suit ce qui a vraiment été dépensé.' });
  let origin = null;
  if (m.source === 'carried') origin = h('p', { class: 'budget-origin', text: `Repris de ${monthName(m.from)} (charges récurrentes). Modifiez un montant pour l'ajuster à ce mois.` });
  else if (m.source === 'legacy' && mk < monthKey(new Date())) origin = h('p', { class: 'budget-origin', text: 'Mois d\'avant le suivi mois par mois : ce sont les montants enregistrés à l\'époque.' });

  // --- 1. Revenus ---
  const incomeStep = step('1', 'Vos revenus nets par mois', null,
    h('ul', { class: 'rows' }, uids.map((u) => h('li', { class: 'row simple money-row' },
      h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }),
      h('span', { class: 'row-title', text: u === S.uid ? `${nameOf(u)} (toi)` : nameOf(u) }),
      moneyInput(m.incomes[u], `Revenu net de ${nameOf(u)}`, (c) => save({ incomes: { ...m.incomes, [u]: c } }))))));

  // --- 2. Dépenses communes prévues ---
  const fixed = m.fixed;
  const saveFixed = (list) => save({ fixed: list.slice(0, 40) });
  const planKeys = Object.keys(m.plan);
  const freeCats = SPEND_OPTS.filter(([k]) => k !== 'courses' && !planKeys.includes(k));
  const prevKey = addMonthKey(mk, -1);
  const spendStep = step('2', 'Vos dépenses communes prévues', h('span', { class: 'count', text: eur(t.toFund) }),
    sub('Charges fixes', t.sumFixed),
    fixed.length ? h('ul', { class: 'rows' }, fixed.map((f, i) => h('li', { class: 'row simple money-row fixed-row' },
      h('input', {
        type: 'text', class: 'label-in', value: f.label, maxlength: 40, 'aria-label': 'Nom de la charge',
        onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
        onchange: (e) => { const v = e.target.value.trim(); if (v) saveFixed(fixed.map((x, j) => (j === i ? { ...x, label: v } : x))); },
      }),
      moneyInput(f.amount, `Montant de ${f.label}`, (c) => saveFixed(fixed.map((x, j) => (j === i ? { ...x, amount: c } : x)))),
      h('button', {
        type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${f.label}`,
        onclick: () => { saveFixed(fixed.filter((_, j) => j !== i)); toast(`${f.label} retiré`, { label: 'Annuler', run: () => saveFixed(fixed) }); },
      }, crossIcon()),
      h('div', { class: 'row-sub' },
        pick(SPEND_OPTS, f.cat || guessCategory(f.label) || 'logement', `Catégorie de ${f.label}`, (v) => saveFixed(fixed.map((x, j) => (j === i ? { ...x, cat: v } : x)))),
        h('label', { class: 'rec' },
          h('input', { type: 'checkbox', checked: f.recurring, onchange: (e) => saveFixed(fixed.map((x, j) => (j === i ? { ...x, recurring: e.target.checked } : x))) }),
          h('span', { text: 'Chaque mois' }))))) ) : null,
    addForm('Ex. Loyer', (label, amount) => saveFixed([...fixed, { id: `f${Date.now().toString(36)}`, label, amount, cat: guessCategory(label) || 'logement', recurring: true }])),

    sub('Enveloppes du mois', t.sumEnvelopes),
    h('ul', { class: 'rows' },
      h('li', { class: 'row simple money-row' },
        h('span', { class: 'row-title', text: 'Courses alimentaires' }),
        moneyInput(m.groceries, 'Enveloppe courses du mois', (c) => save({ groceries: c }))),
      planKeys.map((k) => h('li', { class: 'row simple money-row' },
        h('span', { class: 'row-title', text: bcatLabel(k) }),
        moneyInput(m.plan[k], `Enveloppe ${bcatLabel(k)}`, (c) => { const p = { ...m.plan }; if (c) p[k] = c; else delete p[k]; save({ plan: p }); }),
        h('button', {
          type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${bcatLabel(k)}`,
          onclick: () => { const p = { ...m.plan }; delete p[k]; save({ plan: p }); toast(`${bcatLabel(k)} retiré`, { label: 'Annuler', run: () => save({ plan: m.plan }) }); },
        }, crossIcon())))),
    freeCats.length ? envelopeForm(freeCats, (k, c) => save({ plan: { ...m.plan, [k]: c } })) : null,

    sub(`Dépenses ponctuelles en ${name}`, t.sumSpends),
    M.spends.length ? h('ul', { class: 'rows' }, M.spends.map((x) => h('li', { class: 'row simple money-row' },
      h('span', { class: 'row-title' }, x.label, h('span', { class: 'row-meta', text: ` · ${fDayMonth.format(parseYmd(x.date))}` })),
      h('span', { class: 'money', text: eur(cents(x.amount)) }),
      h('button', { type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${x.label}`, onclick: () => removeSpend(x) }, crossIcon())))) : null,
    addForm('Ex. Restaurant', (label, amount) => {
      const day = mk === monthKey(new Date()) ? ymd(new Date()) : `${mk}-01`;
      track(setDoc(doc(collection(db, 'spends')), {
        label, amount, date: day, deleted: false,
        createdBy: S.uid, createdAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
      }));
    }),

    sub('Marge de sécurité', t.margin),
    h('ul', { class: 'rows' }, h('li', { class: 'row simple money-row' },
      h('span', { class: 'row-title' }, 'Gardée en plus sur le compte commun', h('span', { class: 'row-meta block-meta', text: 'Ce n\'est pas une dépense : un coussin pour les imprévus.' })),
      moneyInput(m.margin, 'Marge de sécurité', (c) => save({ margin: c })))),
    h('button', {
      type: 'button', class: 'btn-text left copy-prev', text: `Reprendre tout le prévisionnel de ${monthName(prevKey)}`,
      onclick: async () => {
        const prev = monthOf(prevKey);
        const ok = await confirmDialog(`Reprendre ${monthName(prevKey)} ?`,
          `Revenus, charges fixes (même ponctuelles), enveloppes et marge de ${monthName(prevKey)} remplacent ceux de ${name}. Les dépenses réelles et les dépenses ponctuelles ne sont pas touchées.`, 'Reprendre');
        if (ok) save({ incomes: prev.incomes, fixed: prev.fixed, groceries: prev.groceries, plan: prev.plan, margin: prev.margin });
      },
    }));

  // --- 3. Le partage, en phrases ---
  let result;
  if (!M.ready) {
    result = [h('p', { class: 'empty', text: 'Remplissez vos deux revenus à l\'étape 1 : le partage s\'affichera ici.' })];
  } else if (!t.toFund) {
    result = [h('p', { class: 'empty', text: 'Ajoutez vos dépenses communes à l\'étape 2 : le partage s\'affichera ici.' })];
  } else {
    result = [
      h('p', { class: 'result-lead' }, `En ${name}, le compte commun a besoin de `, h('b', { text: eur(t.toFund) }), '.'),
      t.margin ? h('p', { class: 'budget-note', text: `Dont ${eur(t.margin)} de marge de sécurité, partagée de la même façon.` }) : null,
      shareBar(M),
      h('ul', { class: 'pay-list' }, uids.map((u) => h('li', {},
        h('div', { class: 'pay-top' },
          h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }),
          h('span', { class: 'pay-name', text: nameOf(u) }),
          h('span', { class: 'pay-verb', text: 'verse' }),
          h('b', { class: 'pay-amt', text: eur(M.part[u]) })),
        h('p', { class: 'pay-why', text: `${fmtPct(M.pct[u])} des revenus du foyer, donc ${fmtPct(M.pct[u])} des dépenses. Reste ensuite : ${eur(cents(m.incomes[u]) - M.part[u])}.` })))),
      M.commonMonthly ? h('p', { class: 'budget-note', text: `Épargne commune en plus : ${eur(M.commonMonthly)} par mois, soit ${uids.map((u) => `${eur(M.savePart[u])} pour ${nameOf(u)}`).join(' et ')}.` }) : null,
      h('p', { class: 'budget-note', text: 'Pourquoi c\'est juste : chacun participe avec la même part de son salaire, et en garde la même part.' }),
    ];
  }
  const resultStep = step('3', 'Qui verse combien', null, ...result);

  return [intro, origin, incomeStep, spendStep, resultStep, renderReal(M)].filter(Boolean);
}

function shareBar(M) {
  return h('div', { class: 'share-bar', 'aria-hidden': 'true' }, M.uids.map((u) => h('span', { vars: { '--c': colorOf(u), '--w': `${M.pct[u]}%` }, text: fmtPct(M.pct[u]) })));
}

function envelopeForm(options, onAdd) {
  return h('form', { class: 'money-add', onsubmit: (e) => {
    e.preventDefault();
    const sel = e.target.querySelector('select'), amt = e.target.querySelector('input');
    const amount = parseEur(amt.value);
    if (!amount) { toast('Indique un montant, par exemple 150 ou 12,50.'); amt.focus(); return; }
    onAdd(sel.value, amount);
  } },
  h('select', { class: 'box-in', 'aria-label': 'Catégorie de l\'enveloppe' }, options.map(([k, l]) => h('option', { value: k }, l))),
  h('span', { class: 'money-box' },
    h('input', { type: 'text', inputmode: 'decimal', class: 'money-in', placeholder: '0', 'aria-label': 'Montant en euros', autocomplete: 'off', enterkeyhint: 'done' }),
    h('span', { class: 'eur', text: '€' })),
  h('button', { type: 'submit', class: 'add-btn', text: 'Ajouter' }));
}

// --- 4. Le réel du mois ---
function renderReal(M) {
  const { mk, m, cat, ops } = M;
  const isPast = mk < monthKey(new Date());
  const actions = h('div', { class: 'real-actions' },
    h('button', { type: 'button', class: 'add-btn', text: 'Importer un relevé bancaire', onclick: openImport }),
    h('button', { type: 'button', class: 'btn-text', text: S.manualReal ? 'Fermer' : 'Ajouter à la main', onclick: () => { S.manualReal = !S.manualReal; renderBudget(); } }));
  const manual = S.manualReal ? manualOpForm(mk) : null;

  const rows = cat.rows.length ? h('ul', { class: 'rows cat-rows' }, cat.rows.map((r) => {
    const over = r.real > r.planned;
    const w = r.real <= 0 ? 0 : r.planned ? Math.min(100, Math.round((r.real / r.planned) * 100)) : 100;
    let meta;
    if (r.real < 0) meta = `Remboursement reçu : ${eur(-r.real)}`;
    else if (!r.planned) meta = 'Non prévu';
    else if (over) meta = `Dépassement : ${eur(r.real - r.planned)}`;
    else meta = `${isPast ? 'Économie' : 'Reste'} : ${eur(r.diff)}`;
    return h('li', { class: `cat-row${over ? ' is-over' : ''}` },
      h('div', { class: 'cat-top' },
        h('span', { class: 'cat-name', text: bcatLabel(r.cat) }),
        h('span', { class: 'cat-amt' }, h('b', { text: eur(Math.max(0, r.real)) }), h('span', { class: 'muted', text: ` / ${eur(r.planned)}` }))),
      h('div', { class: 'cat-bar', 'aria-hidden': 'true' }, h('span', { vars: { '--w': `${w}%` } })),
      h('div', { class: 'cat-meta' }, h('span', { text: meta }), r.pct == null ? null : h('span', { text: `${r.pct} %` })));
  })) : h('p', { class: 'empty', text: 'Importez le relevé du compte commun (fichier CSV) : les dépenses réelles s\'afficheront ici, catégorie par catégorie.' });

  const total = cat.rows.length ? h('div', { class: 'sub-head real-total' },
    h('h3', { text: 'Dépensé ce mois' }),
    h('span', { class: 'count', text: `${eur(cat.totalReal)} sur ${eur(cat.totalPlanned)} prévus` })) : null;

  const balance = h('ul', { class: 'rows' }, h('li', { class: 'row simple money-row' },
    h('span', { class: 'row-title' }, 'Solde du compte commun', h('span', { class: 'row-meta block-meta', text: 'Facultatif : recopiez-le depuis votre banque.' })),
    moneyInput(m.balance && m.balance > 0 ? m.balance : 0, 'Solde du compte commun', (c) => saveMonth(mk, { balance: c || null }))));

  const toCheck = ops.filter((o) => o.check).length;
  const list = ops.length ? [
    h('button', {
      type: 'button', class: 'btn-text left',
      text: S.showOps ? 'Masquer les opérations' : `Voir les ${ops.length} opération${ops.length > 1 ? 's' : ''}${toCheck ? ` · ${toCheck} à vérifier` : ''}`,
      onclick: () => { S.showOps = !S.showOps; renderBudget(); },
    }),
    S.showOps ? h('ul', { class: 'rows op-rows' }, ops.map(opRow)) : null,
  ] : [];

  return step('4', 'Le réel du mois', cat.totalReal ? h('span', { class: 'count', text: eur(cat.totalReal) }) : null,
    actions, manual, rows, total, ...list, balance,
    h('p', { class: 'budget-note', text: 'Les virements entre vos comptes et vers l\'épargne ne comptent jamais comme des dépenses.' }));
}

function opRow(op) {
  const counts = op.nature === 'expense' || op.nature === 'refund';
  return h('li', { class: `op-row${op.check ? ' is-check' : ''}${counts ? '' : ' is-neutral'}` },
    h('div', { class: 'op-top' },
      h('span', { class: 'op-date', text: fDayMonth.format(parseYmd(op.date)) }),
      h('span', { class: 'op-label' }, op.label, op.check ? h('span', { class: 'tag', text: 'À vérifier' }) : null),
      h('span', { class: `money op-amt${op.amount > 0 ? ' is-in' : ''}`, text: eurSigned(op.amount) })),
    h('div', { class: 'row-sub' },
      pick(NATURES, op.nature, 'Nature de l\'opération', (v) => updateOp(op, { nature: v })),
      counts ? pick(SPEND_OPTS, SPEND_CATS.includes(op.cat) ? op.cat : 'autres', 'Catégorie', (v) => updateOp(op, { cat: v })) : null,
      h('button', { type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${op.label}`, onclick: () => removeOp(op) }, crossIcon())));
}

function manualOpForm(mk) {
  return h('form', { class: 'money-add manual-op', onsubmit: (e) => {
    e.preventDefault();
    const [lab, amt] = e.target.querySelectorAll('input');
    const sel = e.target.querySelector('select');
    const label = lab.value.trim().slice(0, 140);
    const amount = parseEur(amt.value);
    if (!label) { lab.focus(); return; }
    if (!amount) { toast('Indique un montant, par exemple 45 ou 12,50.'); amt.focus(); return; }
    const date = mk === monthKey(new Date()) ? ymd(new Date()) : `${mk}-01`;
    const id = newOpId();
    track(setDoc(doc(db, 'ops', id), opDoc({ date, amount: -amount, label, kind: 'other', nature: 'expense', cat: sel.value }, 'manual')));
    lab.value = ''; amt.value = '';
    toast('Dépense ajoutée au réel.');
  } },
  h('input', { type: 'text', class: 'box-in', maxlength: 140, placeholder: 'Ex. Marché', 'aria-label': 'Libellé', autocomplete: 'off' }),
  h('span', { class: 'money-box' },
    h('input', { type: 'text', inputmode: 'decimal', class: 'money-in', placeholder: '0', 'aria-label': 'Montant en euros', autocomplete: 'off' }),
    h('span', { class: 'eur', text: '€' })),
  h('select', { class: 'box-in cat-in', 'aria-label': 'Catégorie' }, SPEND_OPTS.map(([k, l]) => h('option', { value: k }, l))),
  h('button', { type: 'submit', class: 'add-btn', text: 'Ajouter' }));
}

// =====================================================================
//  Synthèse (tableau de bord)
// =====================================================================
function renderSynthese(M) {
  const { mk, m, uids, t, cat, flows } = M;
  const out = [];
  const stat = (label, value, note) => h('li', { class: 'row simple stat-row' },
    h('span', { class: 'row-title' }, label, note ? h('span', { class: 'row-meta block-meta', text: note }) : null),
    h('span', { class: 'money', text: value }));

  // Revenus
  out.push(block('Revenus du foyer', h('span', { class: 'count', text: eur(M.revenue) }),
    M.ready ? shareBar(M) : h('p', { class: 'empty', text: 'Renseignez vos deux revenus dans « Le mois ».' }),
    h('ul', { class: 'rows' }, uids.map((u) => stat(nameOf(u), eur(cents(m.incomes[u])))))));

  // Le mois en chiffres
  out.push(block(`${cap(monthName(mk))} en bref`, null,
    h('ul', { class: 'rows' },
      stat('Dépenses communes prévues', eur(t.expenses), t.margin ? `+ ${eur(t.margin)} de marge` : null),
      stat('Dépenses communes réelles', cat.totalReal ? eur(cat.totalReal) : '—', cat.totalReal ? null : 'Pas encore de relevé importé'),
      Number.isInteger(m.balance) && m.balance > 0 ? stat('Solde du compte commun', eur(m.balance)) : null,
      flows.saving ? stat('Versé vers l\'épargne', eur(flows.saving)) : null)));

  // Chacun
  if (M.ready) {
    out.push(block('Chacun', null, h('ul', { class: 'pay-list' }, uids.map((u) => h('li', {},
      h('div', { class: 'pay-top' },
        h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }),
        h('span', { class: 'pay-name', text: nameOf(u) }),
        h('span', { class: 'pay-verb', text: 'verse' }),
        h('b', { class: 'pay-amt', text: eur(M.part[u]) })),
      h('p', { class: 'pay-why', text: `Reste à vivre : ${eur(cents(m.incomes[u]) - M.part[u])}${M.savePart[u] ? `, ou ${eur(cents(m.incomes[u]) - M.part[u] - M.savePart[u])} après l'épargne commune` : ''}.` }))))));
  }

  // Épargne
  const goals = [...S.savings.values()];
  if (goals.length) {
    const target = goals.reduce((n, g) => n + cents(g.target), 0), saved = goals.reduce((n, g) => n + cents(g.saved), 0);
    const p = target ? Math.min(100, Math.round((saved / target) * 100)) : 0;
    out.push(block('Épargne', h('span', { class: 'count', text: `${p} %` }),
      h('div', { class: 'cat-bar goal-bar', 'aria-hidden': 'true' }, h('span', { vars: { '--w': `${p}%` } })),
      h('p', { class: 'pay-why', text: `${eur(saved)} mis de côté sur ${eur(target)} visés, tous projets confondus.` })));
  }

  // Évolution sur 6 mois
  const keys = Array.from({ length: 6 }, (_, i) => addMonthKey(mk, i - 5));
  const series = keys.map((k) => {
    const ops = opsOf(k);
    const mo = monthOf(k);
    // Le prévu n'est tracé que pour les mois qui ont leur propre fiche
    return { k, real: byCategory(mo, spendsOf(k), ops).totalReal, planned: mo.source === 'month' ? plannedTotals(mo, spendsOf(k)).expenses : 0, has: ops.length > 0 };
  });
  const prev = series[4];
  let trend = null;
  if (series[5].has && prev.has && prev.real) {
    const d = Math.round(((series[5].real - prev.real) / prev.real) * 100);
    trend = d === 0 ? `Autant qu'en ${monthName(prev.k)}.` : `${Math.abs(d)} % de ${d > 0 ? 'plus' : 'moins'} qu'en ${monthName(prev.k)}.`;
  }
  out.push(block('Évolution des dépenses', null,
    spendChart(series),
    h('p', { class: 'chart-legend' }, h('i', { class: 'lg-real' }), 'Réel', h('i', { class: 'lg-plan' }), 'Prévu'),
    trend ? h('p', { class: 'pay-why', text: `${cap(monthName(mk))} : ${eur(series[5].real)} dépensés, ${trend}` }) : null));

  // Comparaison par catégorie sur 3 mois
  const last3 = keys.slice(3);
  const byMonth = last3.map((k) => byCategory(monthOf(k), spendsOf(k), opsOf(k)));
  const cats = SPEND_CATS.filter((c) => byMonth.some((b) => b.rows.some((r) => r.cat === c && r.real)));
  if (cats.length) {
    out.push(block('Comparaison sur 3 mois', null, h('table', { class: 'cmp' },
      h('thead', {}, h('tr', {}, h('th', { text: '' }), last3.map((k) => h('th', { text: cap(fMonthAbbr.format(monthOfKey(k))).replace('.', '') })))),
      h('tbody', {}, cats.map((c) => h('tr', {},
        h('th', { text: bcatLabel(c) }),
        byMonth.map((b) => { const r = b.rows.find((x) => x.cat === c); return h('td', { text: r && r.real ? eur(r.real) : '—' }); }))),
      h('tr', { class: 'cmp-total' }, h('th', { text: 'Total' }), byMonth.map((b) => h('td', { text: b.totalReal ? eur(b.totalReal) : '—' })))))));
  }
  return out;
}

function svgEl(tag, attrs = {}, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of kids) if (c) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
// Barres fines à l'encre pour le réel, un trait pour le prévu
function spendChart(series) {
  const W = 320, H = 150, top = 14, bottom = 24, n = series.length;
  const max = Math.max(1, ...series.map((s) => Math.max(s.real, s.planned)));
  const y = (v) => top + (H - top - bottom) * (1 - v / max);
  const step = W / n, bw = Math.min(26, step * 0.42);
  const g = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': `Dépenses réelles des six derniers mois : ${series.map((s) => `${monthName(s.k)} ${eur(s.real)}`).join(', ')}` });
  g.append(svgEl('line', { x1: 0, x2: W, y1: H - bottom, y2: H - bottom, class: 'c-axis' }));
  series.forEach((s, i) => {
    const cx = step * i + step / 2;
    if (s.real) g.append(svgEl('rect', { x: cx - bw / 2, y: y(s.real), width: bw, height: Math.max(1, H - bottom - y(s.real)), class: i === n - 1 ? 'c-bar c-now' : 'c-bar' }));
    if (s.planned) g.append(svgEl('line', { x1: cx - bw / 2 - 5, x2: cx + bw / 2 + 5, y1: y(s.planned), y2: y(s.planned), class: 'c-plan' }));
    g.append(svgEl('text', { x: cx, y: H - 7, class: 'c-lbl', 'text-anchor': 'middle' }, cap(fMonthAbbr.format(monthOfKey(s.k))).replace('.', '')));
  });
  return g;
}

// =====================================================================
//  Épargne
// =====================================================================
function saveSaving(g, changes) {
  S.savings.set(g.id, { ...g, ...changes });
  track(updateDoc(doc(db, 'savings', g.id), { ...changes, updatedAt: serverTimestamp(), updatedBy: S.uid }));
}
function renderEpargne(M) {
  const goals = [...S.savings.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const common = goals.filter((g) => g.scope === 'common');
  const personal = goals.filter((g) => g.scope !== 'common');
  const canEdit = (g) => g.scope === 'common' || g.scope === S.uid;
  const goalRow = (g) => {
    const p = savingProgress(g);
    const editing = S.editSaving === g.id;
    const meta = [`${eur(p.saved)} sur ${eur(p.target)}`];
    if (p.monthly) meta.push(`${eur(p.monthly)} par mois`);
    if (p.monthsLeft) meta.push(`encore ${p.monthsLeft} mois`);
    else if (p.target && !p.left) meta.push('objectif atteint');
    return h('li', { class: 'goal' },
      h('div', { class: 'cat-top' },
        g.scope !== 'common' ? h('i', { class: 'dot-p', vars: { '--c': colorOf(g.scope) } }) : null,
        h('span', { class: 'cat-name', text: g.name }),
        h('span', { class: 'cat-amt' }, h('b', { text: `${p.pct} %` }))),
      h('div', { class: 'cat-bar goal-bar', 'aria-hidden': 'true' }, h('span', { vars: { '--w': `${p.pct}%` } })),
      h('div', { class: 'cat-meta' }, h('span', { text: meta.join(' · ') })),
      canEdit(g) ? h('div', { class: 'goal-actions' },
        p.monthly ? h('button', {
          type: 'button', class: 'btn-text', text: `+ ${eur(p.monthly)} ce mois`,
          onclick: () => { saveSaving(g, { saved: p.saved + p.monthly }); toast(`${eur(p.monthly)} ajoutés à ${g.name}`, { label: 'Annuler', run: () => saveSaving(g, { saved: p.saved }) }); },
        }) : null,
        h('button', { type: 'button', class: 'btn-text', text: editing ? 'Fermer' : 'Modifier', onclick: () => { S.editSaving = editing ? null : g.id; renderBudget(); } })) : null,
      editing ? h('ul', { class: 'rows goal-edit' },
        h('li', { class: 'row simple money-row' }, h('input', {
          type: 'text', class: 'label-in', value: g.name, maxlength: 40, 'aria-label': 'Nom du projet',
          onchange: (e) => { const v = e.target.value.trim(); if (v) saveSaving(g, { name: v }); },
        })),
        h('li', { class: 'row simple money-row' }, h('span', { class: 'row-title', text: 'Objectif' }), moneyInput(g.target, 'Montant visé', (c) => saveSaving(g, { target: c }))),
        h('li', { class: 'row simple money-row' }, h('span', { class: 'row-title', text: 'Déjà épargné' }), moneyInput(g.saved, 'Déjà épargné', (c) => saveSaving(g, { saved: c }))),
        h('li', { class: 'row simple money-row' }, h('span', { class: 'row-title', text: 'Chaque mois' }), moneyInput(g.monthly, 'Versement mensuel', (c) => saveSaving(g, { monthly: c }))),
        h('li', { class: 'row simple' }, h('button', {
          type: 'button', class: 'btn-text danger left', text: 'Retirer ce projet',
          onclick: () => {
            S.editSaving = null;
            track(updateDoc(doc(db, 'savings', g.id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
            toast(`${g.name} retiré`, { label: 'Annuler', run: () => track(updateDoc(doc(db, 'savings', g.id), { deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid })) });
          },
        }))) : null);
  };

  const addGoal = h('form', { class: 'money-add goal-add', onsubmit: (e) => {
    e.preventDefault();
    const [lab, amt] = e.target.querySelectorAll('input');
    const scope = e.target.querySelector('select').value;
    const name = lab.value.trim().slice(0, 40);
    const target = parseEur(amt.value);
    if (!name) { lab.focus(); return; }
    if (!target) { toast('Indique le montant visé, par exemple 3000.'); amt.focus(); return; }
    const ref = doc(collection(db, 'savings'));
    track(setDoc(ref, {
      name, target, saved: 0, monthly: 0, scope, deleted: false,
      createdBy: S.uid, createdAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
    }));
    S.editSaving = ref.id;
    lab.value = ''; amt.value = '';
  } },
  h('input', { type: 'text', class: 'box-in', maxlength: 40, placeholder: 'Ex. Vacances', 'aria-label': 'Nom du projet', autocomplete: 'off' }),
  h('span', { class: 'money-box' },
    h('input', { type: 'text', inputmode: 'decimal', class: 'money-in', placeholder: '0', 'aria-label': 'Montant visé', autocomplete: 'off' }),
    h('span', { class: 'eur', text: '€' })),
  h('select', { class: 'box-in scope-in', 'aria-label': 'Pour qui' }, h('option', { value: 'common' }, 'À deux'), h('option', { value: S.uid }, 'Pour moi')),
  h('button', { type: 'submit', class: 'add-btn', text: 'Ajouter' }));

  const out = [h('p', { class: 'budget-intro', text: 'Vos projets d\'épargne, à part des dépenses : un virement vers l\'épargne n\'est jamais compté comme une dépense.' })];
  out.push(block('À deux', common.length ? h('span', { class: 'count', text: `${eur(M.commonMonthly)} par mois` }) : null,
    common.length ? h('ul', { class: 'rows goals' }, common.map(goalRow)) : h('p', { class: 'empty', text: 'Aucun projet commun pour l\'instant.' }),
    M.commonMonthly && M.ready ? h('p', { class: 'pay-why', text: `Au prorata des revenus : ${M.uids.map((u) => `${nameOf(u)} ${eur(M.savePart[u])}`).join(', ')}.` }) : null));
  out.push(block('Chacun pour soi', null,
    personal.length ? h('ul', { class: 'rows goals' }, personal.map(goalRow)) : h('p', { class: 'empty', text: 'Aucun projet personnel pour l\'instant.' })));
  out.push(block('Nouveau projet', null, addGoal));
  if (M.flows.saving) out.push(h('p', { class: 'budget-note', text: `Virements vers l'épargne relevés en ${monthName(M.mk)} : ${eur(M.flows.saving)}.` }));
  return out;
}

// =====================================================================
//  Import d'un relevé bancaire
//  Le fichier est lu sur cet appareil. Il n'est envoyé nulle part et n'est pas gardé :
//  seules les opérations que vous validez sont enregistrées.
// =====================================================================
const IMPORT_PAGE = 150;
function openImport() {
  S.imp = { stage: 'pick' };
  renderImport();
  $('#import-sheet').showModal();
}
function closeImport() {
  S.imp = null; // on oublie le contenu du fichier
  $('#import-body').replaceChildren();
  if ($('#import-sheet').open) $('#import-sheet').close();
}

async function handleStatementFile(file) {
  if (!file) return;
  if (!S.online) { toast('Connecte-toi à internet pour importer : la vérification des doublons en a besoin.'); return; }
  if (/\.(xlsx?|ods|pdf|ofx|qif)$/i.test(file.name)) {
    toast('Ce format n\'est pas lu. Dans votre espace bancaire, choisissez l\'export « CSV » (ou « Excel CSV »).');
    return;
  }
  if (file.size > MAX_FILE_BYTES) { toast('Fichier trop lourd (2 Mo au maximum). Exportez une période plus courte.'); return; }
  if (!/\.(csv|txt)$/i.test(file.name) && !/csv|text\/plain/.test(file.type)) { toast('Choisissez un fichier CSV.'); return; }
  let text;
  try { text = decodeBytes(new Uint8Array(await file.arrayBuffer())); } catch { toast('Impossible de lire ce fichier.'); return; }
  const r = readStatement(text);
  if (r.error === 'not-text' || r.error === 'empty') { toast('Ce fichier ne ressemble pas à un relevé CSV.'); return; }
  if (r.error) { S.imp = { stage: 'map', text, rows: r.rows || [] }; renderImport(); return; }
  await prepareReview(r.ops, r.skipped);
}

async function prepareReview(rawOps, skipped) {
  S.imp = { stage: 'loading' };
  renderImport();
  const ops = assignIds(rawOps);
  const months = ops.map((o) => o.date.slice(0, 7)).sort();
  const existing = new Set();
  try {
    const snap = await getDocsFromServer(query(collection(db, 'ops'), where('month', '>=', months[0]), where('month', '<=', months[months.length - 1])));
    snap.forEach((d) => existing.add(d.id));
  } catch (e) {
    S.imp = { stage: 'pick' }; renderImport();
    toast(e?.code === 'permission-denied'
      ? 'Les règles de sécurité doivent être mises à jour pour l\'import (voir le README).'
      : 'Vérification des doublons impossible pour l\'instant. Réessaie avec une bonne connexion.');
    return;
  }
  const names = orderedUids().map((u) => S.members[u]?.name).filter(Boolean);
  const items = markDuplicates(ops, existing).map((o) => {
    const c = classify(o, { rules: S.merchants, names });
    return { ...o, ...c, sel: !o.already, touched: false };
  });
  const dates = ops.map((o) => o.date).sort();
  S.imp = { stage: 'review', items, skipped, from: dates[0], to: dates[dates.length - 1], shown: IMPORT_PAGE };
  renderImport();
}

function renderImport() {
  const I = S.imp;
  const box = $('#import-body');
  if (!I) return;
  const head = (title) => h('div', { class: 'sheet-head' }, h('h2', { text: title }),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Fermer', onclick: closeImport }, crossIcon()));

  if (I.stage === 'pick' || I.stage === 'loading') {
    const input = h('input', { type: 'file', accept: '.csv,text/csv,.txt', class: 'visually-hidden', id: 'statement-file',
      onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; handleStatementFile(f); } });
    box.replaceChildren(head('Importer un relevé'),
      h('p', { class: 'imp-text', text: 'Dans l\'espace client de votre banque : compte commun → opérations → télécharger, au format CSV. Choisissez ensuite le fichier ici.' }),
      I.stage === 'loading' ? h('p', { class: 'empty', text: 'Lecture et recherche des doublons…' })
        : h('label', { class: 'add-btn file-btn', for: 'statement-file' }, 'Choisir le fichier CSV', input),
      h('ul', { class: 'imp-promises' },
        h('li', { text: 'Le fichier est lu sur ce téléphone : il n\'est envoyé nulle part et n\'est pas gardé.' }),
        h('li', { text: 'Rien n\'est enregistré avant que vous ayez vérifié et confirmé.' }),
        h('li', { text: 'Les opérations déjà importées sont reconnues et ignorées.' }),
        h('li', { text: 'Aucun identifiant bancaire n\'est demandé ni stocké.' })));
    return;
  }

  if (I.stage === 'map') {
    const width = Math.max(0, ...I.rows.map((r) => r.length));
    const sample = (j) => { const r = I.rows.find((x) => x[j] && x[j].trim()); return r ? r[j].slice(0, 24) : ''; };
    const opts = Array.from({ length: width }, (_, j) => [String(j), `Colonne ${j + 1} : ${sample(j) || '(vide)'}`]);
    const sels = {};
    const field = (key, label, def) => {
      sels[key] = pick(opts, String(def), label, () => {}, 'box-in');
      return h('label', { class: 'field' }, h('span', { class: 'label', text: label }), sels[key]);
    };
    box.replaceChildren(head('Colonnes du relevé'),
      h('p', { class: 'imp-text', text: 'Je n\'ai pas reconnu ce relevé tout seul. Indiquez où se trouvent la date, le libellé et le montant.' }),
      field('date', 'Date', 0), field('label', 'Libellé', Math.min(1, width - 1)), field('amount', 'Montant', Math.min(2, width - 1)),
      h('div', { class: 'sheet-actions' }, h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn-text', text: 'Annuler', onclick: closeImport }),
        h('button', { type: 'button', class: 'btn-primary', text: 'Lire', onclick: () => {
          const date = Number(sels.date.value), label = Number(sels.label.value), amount = Number(sels.amount.value);
          const { rows } = parseCsv(I.text);
          const first = rows.findIndex((r) => parseDate(r[date]) && parseAmount(r[amount]) !== null);
          if (first < 0) { toast('Aucune ligne ne correspond. Vérifiez les colonnes choisies.'); return; }
          const r = readStatement(I.text, { header: first - 1, date, labels: [label], amount, debit: -1, credit: -1, type: -1 });
          if (r.error) { toast('Aucune opération lue avec ces colonnes.'); return; }
          prepareReview(r.ops, r.skipped);
        } })));
    return;
  }

  // --- Vérification ---
  const items = I.items;
  const fresh = items.filter((x) => !x.already);
  const chosen = fresh.filter((x) => x.sel);
  const doubts = fresh.filter((x) => x.doubt && !x.touched).length;
  const setItem = (x, changes) => {
    Object.assign(x, changes, { touched: true, doubt: false });
    // Même commerçant, même sens : on applique le même choix aux autres lignes pas encore touchées
    for (const y of items) {
      if (y === x || y.touched || y.already || y.key !== x.key || Math.sign(y.amount) !== Math.sign(x.amount)) continue;
      if (changes.cat) y.cat = changes.cat;
      if (changes.nature) y.nature = changes.nature;
      y.doubt = false;
    }
    const top = $('#import-sheet').scrollTop;
    renderImport();
    $('#import-sheet').scrollTop = top;
  };
  const row = (x) => {
    const counts = x.nature === 'expense' || x.nature === 'refund';
    return h('li', { class: `op-row imp-row${x.already ? ' is-already' : ''}${x.doubt && !x.touched ? ' is-check' : ''}${counts ? '' : ' is-neutral'}` },
      h('label', { class: 'op-top' },
        h('input', { type: 'checkbox', class: 'imp-check', checked: x.sel && !x.already, disabled: x.already, 'aria-label': `Importer ${x.label}`,
          onchange: (e) => { x.sel = e.target.checked; renderImportFooter(); } }),
        h('span', { class: 'op-date', text: fDayMonth.format(parseYmd(x.date)) }),
        h('span', { class: 'op-label' }, x.label, x.doubt && !x.touched ? h('span', { class: 'tag', text: 'À vérifier' }) : null),
        h('span', { class: `money op-amt${x.amount > 0 ? ' is-in' : ''}`, text: eurSigned(x.amount) })),
      x.already ? h('div', { class: 'row-sub' }, h('span', { class: 'tag soft', text: 'Déjà importée' }))
        : h('div', { class: 'row-sub' },
          pick(NATURES, x.nature, 'Nature', (v) => setItem(x, { nature: v })),
          counts ? pick(SPEND_OPTS, SPEND_CATS.includes(x.cat) ? x.cat : 'autres', 'Catégorie', (v) => setItem(x, { cat: v })) : null,
));
  };
  const visible = items.slice(0, I.shown);
  box.replaceChildren(head('Vérifier avant d\'enregistrer'),
    h('p', { class: 'imp-text' },
      `${items.length} opération${items.length > 1 ? 's' : ''} du ${fDayMonth.format(parseYmd(I.from))} au ${fDayMonth.format(parseYmd(I.to))}`,
      items.length - fresh.length ? ` · ${items.length - fresh.length} déjà importée${items.length - fresh.length > 1 ? 's' : ''}` : '',
      doubts ? ` · ${doubts} à vérifier` : '',
      I.skipped ? ` · ${I.skipped} ligne${I.skipped > 1 ? 's' : ''} ignorée${I.skipped > 1 ? 's' : ''} (soldes, totaux)` : ''),
    fresh.length ? h('div', { class: 'imp-tools' },
      h('button', { type: 'button', class: 'btn-text', text: 'Tout cocher', onclick: () => { fresh.forEach((x) => { x.sel = true; }); renderImport(); } }),
      h('button', { type: 'button', class: 'btn-text', text: 'Tout décocher', onclick: () => { fresh.forEach((x) => { x.sel = false; }); renderImport(); } })) : null,
    h('ul', { class: 'rows op-rows imp-list' }, visible.map(row)),
    items.length > I.shown ? h('button', { type: 'button', class: 'btn-text left', text: `Afficher les ${Math.min(IMPORT_PAGE, items.length - I.shown)} suivantes`, onclick: () => { I.shown += IMPORT_PAGE; renderImport(); } }) : null,
    h('div', { class: 'sheet-actions imp-foot', id: 'import-foot' }));
  renderImportFooter();
}

function renderImportFooter() {
  const I = S.imp;
  const foot = $('#import-foot');
  if (!I || !foot) return;
  const chosen = I.items.filter((x) => x.sel && !x.already);
  foot.replaceChildren(h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn-text', text: 'Annuler', onclick: closeImport }),
    h('button', { type: 'button', class: 'btn-primary', disabled: !chosen.length, text: chosen.length ? `Enregistrer (${chosen.length})` : 'Rien à enregistrer', onclick: confirmImport }));
}

async function confirmImport() {
  const I = S.imp;
  if (!I || I.saving) return;
  const chosen = I.items.filter((x) => x.sel && !x.already);
  if (!chosen.length) return;
  let spent = 0, back = 0, neutral = 0;
  for (const x of chosen) {
    if (x.nature === 'expense') spent += -x.amount;
    else if (x.nature === 'refund') back += x.amount;
    else neutral++;
  }
  const lines = [`Dépenses : ${eur(Math.max(0, spent))}`];
  if (back) lines.push(`Remboursements : ${eur(back)}`);
  if (neutral) lines.push(`${neutral} virement${neutral > 1 ? 's' : ''} interne${neutral > 1 ? 's' : ''}, épargne ou revenu${neutral > 1 ? 's' : ''} (jamais comptés comme dépenses)`);
  const ok = await confirmDialog(`Enregistrer ${chosen.length} opération${chosen.length > 1 ? 's' : ''} ?`,
    `${lines.join('\n')}\n\nVous pourrez encore changer les catégories ensuite, dans « Le réel du mois ».`, 'Enregistrer');
  if (!ok) return;
  I.saving = true;
  try {
    // Vos corrections, retenues pour les prochains relevés
    const rules = {};
    for (const x of chosen) if (x.touched) rules[x.key] = `${x.cat}|${x.nature === 'refund' ? 'expense' : x.nature}`;
    for (let i = 0; i < chosen.length; i += 400) {
      const b = writeBatch(db);
      chosen.slice(i, i + 400).forEach((x) => b.set(doc(db, 'ops', x.id), opDoc(x, 'import')));
      S.writing++; renderStatus();
      try { await b.commit(); } finally { S.writing--; renderStatus(); }
    }
    S.lastSaved = new Date(); S.error = null;
    if (Object.keys(rules).length) learn('_', 'autres', 'expense', rules);
    // On affiche le mois qui a le plus d'opérations
    const count = {};
    chosen.forEach((x) => { const k = x.date.slice(0, 7); count[k] = (count[k] || 0) + 1; });
    const best = Object.keys(count).sort((a, b) => count[b] - count[a])[0];
    S.budgetMonth = monthOfKey(best);
    S.budgetTab = 'mois';
    closeImport();
    renderBudget();
    toast(`${chosen.length} opération${chosen.length > 1 ? 's' : ''} enregistrée${chosen.length > 1 ? 's' : ''}.`);
  } catch (e) {
    I.saving = false;
    S.error = e;
    toast(e?.code === 'permission-denied'
      ? 'Enregistrement refusé : les règles de sécurité doivent être mises à jour (voir le README).'
      : 'L\'enregistrement n\'a pas abouti. Rien n\'est perdu : réessaie.');
  }
}

function addForm(placeholder, onAdd) {
  return h('form', { class: 'money-add', onsubmit: (e) => {
    e.preventDefault();
    const [lab, amt] = e.target.querySelectorAll('input');
    const label = lab.value.trim().slice(0, 40);
    const amount = parseEur(amt.value);
    if (!label) { lab.focus(); return; }
    if (!amount) { toast('Indique un montant, par exemple 45 ou 12,50.'); amt.focus(); return; }
    onAdd(label, amount);
    lab.value = ''; amt.value = '';
    lab.focus();
  } },
  h('input', { type: 'text', class: 'box-in', maxlength: 40, placeholder, 'aria-label': 'Nom', autocomplete: 'off', enterkeyhint: 'next' }),
  h('span', { class: 'money-box' },
    h('input', { type: 'text', inputmode: 'decimal', class: 'money-in', placeholder: '0', 'aria-label': 'Montant en euros', autocomplete: 'off', enterkeyhint: 'done' }),
    h('span', { class: 'eur', text: '€' })),
  h('button', { type: 'submit', class: 'add-btn', text: 'Ajouter' }));
}

function removeSpend(x) {
  track(updateDoc(doc(db, 'spends', x.id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
  toast(`${x.label} retiré`, {
    label: 'Annuler',
    run: () => track(updateDoc(doc(db, 'spends', x.id), { deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid })),
  });
}

function chevron(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '18'); svg.setAttribute('height', '18'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', d); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.5');
  svg.append(p);
  return svg;
}
function crossIcon() { return chevron('M7 7l10 10M17 7L7 17'); }

function pageTitle(text) {
  return h('div', { class: 'page-title' }, h('h1', { text }), h('span', { class: 'navline', 'aria-hidden': 'true' }));
}

function plusIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '22'); svg.setAttribute('height', '22'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M12 5v14M5 12h14'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '2.2'); p.setAttribute('stroke-linecap', 'round');
  svg.append(p);
  return svg;
}

// ---------- Notes et rappels ----------
function createNote(kind, text) {
  const ref = doc(collection(db, 'notes'));
  const data = {
    kind, text: text.slice(0, 2000), done: false, deleted: false,
    createdBy: S.uid, createdAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
  };
  S.notes.set(ref.id, { id: ref.id, ...data });
  renderHome();
  track(setDoc(ref, data));
}

function updateNote(n, changes) {
  Object.assign(n, changes);
  renderHome();
  track(updateDoc(doc(db, 'notes', n.id), { ...changes, updatedAt: serverTimestamp(), updatedBy: S.uid }));
}

function deleteNote(n) {
  // Jamais d'effacement définitif : la note est seulement masquée
  S.notes.delete(n.id);
  renderHome();
  track(updateDoc(doc(db, 'notes', n.id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
  toast(n.kind === 'note' ? 'Note supprimée' : 'Rappel supprimé', {
    label: 'Annuler',
    run: () => track(updateDoc(doc(db, 'notes', n.id), { deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid })),
  });
}

function clearDoneReminders() {
  const done = [...S.notes.values()].filter((n) => n.kind === 'reminder' && n.done);
  if (!done.length) return;
  const b = writeBatch(db);
  for (const n of done) {
    b.update(doc(db, 'notes', n.id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid });
    S.notes.delete(n.id);
  }
  renderHome();
  track(b.commit());
  toast(`${done.length} rappel${done.length > 1 ? 's' : ''} effacé${done.length > 1 ? 's' : ''}`, {
    label: 'Annuler',
    run: () => {
      const u = writeBatch(db);
      for (const n of done) u.update(doc(db, 'notes', n.id), { deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid });
      track(u.commit());
    },
  });
}

function openNote(n) {
  S.editingNote = n;
  const kind = n ? n.kind : 'note';
  $('#note-title').textContent = n ? (kind === 'note' ? 'Note partagée' : 'Rappel') : 'Nouvelle note';
  $('#note-text').value = n ? n.text : '';
  $('#note-text').maxLength = kind === 'note' ? 2000 : 200;
  $('#note-delete').hidden = !n;
  $('#note-dialog').showModal();
  if (!n) setTimeout(() => $('#note-text').focus(), 60);
}

function saveNote(e) {
  e.preventDefault();
  const text = $('#note-text').value.trim();
  const n = S.editingNote;
  $('#note-dialog').close();
  if (!text) { if (n) deleteNote(n); return; }
  if (n) { if (text !== n.text) updateNote(n, { text }); }
  else createNote('note', text);
}

// =====================================================================
//  Liste de courses, rangée par magasin
// =====================================================================
const NO_STORE = '';
function storeList() { return S.stores || []; }
function storeName(id) { return storeList().find((s) => s.id === id)?.name || 'Sans magasin'; }
const ALL_STORES = '*';
function currentTab() {
  const id = S.shopStore;
  return id === ALL_STORES || id === NO_STORE || storeList().some((s) => s.id === id) ? id : ALL_STORES;
}
// Magasin donné à un nouvel article : celui de l'onglet ouvert (aucun sur « Tous »)
function currentStore() {
  const t = currentTab();
  return t === ALL_STORES ? NO_STORE : t;
}
function setCurrentStore(id) {
  S.shopStore = id;
  try { localStorage.setItem('shopTab', id === NO_STORE ? '-' : id); } catch { /* rien */ }
  renderShopping();
}

function renderShopping() {
  const items = [...S.shopping.values()];
  const stores = storeList();
  const known = new Set(stores.map((s) => s.id));
  const tab = currentTab();
  const storeOf = (it) => (known.has(it.store) ? it.store : NO_STORE);
  const groups = [...stores.map((st) => ({ id: st.id, name: st.name })), { id: NO_STORE, name: 'Sans magasin' }];
  const tabName = tab === ALL_STORES ? '' : (groups.find((g) => g.id === tab)?.name || '');

  const add = h('form', { class: 'quick-add', onsubmit: (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input');
    const text = input.value.trim();
    if (!text) return;
    createItem(text, currentStore());
    input.value = '';
    input.focus();
  } },
  h('input', {
    type: 'text', id: 'shop-input', maxlength: 200, enterkeyhint: 'done', autocomplete: 'off', 'aria-label': 'Nouvel article',
    placeholder: tab === ALL_STORES || tab === NO_STORE ? 'Ajouter un article…' : `Ajouter chez ${tabName}…`,
  }),
  h('button', { type: 'submit', class: 'icon-btn', 'aria-label': 'Ajouter l\'article' }, plusIcon()));

  // Onglets : Tous, chaque magasin, Sans magasin. Le chiffre = ce qui reste à prendre.
  const left = (id) => items.filter((it) => !it.done && (id === ALL_STORES || storeOf(it) === id)).length;
  const tabs = [{ id: ALL_STORES, name: 'Tous' }, ...groups].filter((g) => g.id !== NO_STORE || tab === NO_STORE || left(NO_STORE) || items.some((it) => storeOf(it) === NO_STORE));
  const storeOpts = h('div', { class: 'store-opts', role: 'tablist', 'aria-label': 'Magasins' },
    tabs.map((g) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(g.id === tab),
      onclick: () => setCurrentStore(g.id),
    }, h('span', { class: 'nm', text: g.name }), left(g.id) ? h('span', { class: 'cnt', text: left(g.id) }) : null)),
    h('button', { type: 'button', class: 'store-edit', onclick: openStores, text: stores.length ? 'Magasins' : '+ Magasin' }));

  const sections = [];
  for (const g of groups) {
    if (tab !== ALL_STORES && g.id !== tab) continue;
    const list = items.filter((it) => storeOf(it) === g.id)
      .sort((a, b) => Number(a.done) - Number(b.done) || (a.createdAt || 0) - (b.createdAt || 0));
    if (!list.length) continue;
    const n = list.filter((it) => !it.done).length;
    const rows = h('ul', { class: 'rows' }, list.map((it) => h('li', { class: `row simple${it.done ? ' is-done' : ''}` },
      h('button', {
        type: 'button', class: 'check', role: 'checkbox', 'aria-checked': String(!!it.done),
        'aria-label': `${it.text} : ${it.done ? 'pris' : 'à prendre'}`,
        onclick: () => updateItem(it, { done: !it.done }),
      }),
      h('button', { type: 'button', class: 'note-text', onclick: () => openItem(it), text: it.text }))));
    // Sur l'onglet d'un magasin, pas besoin de répéter son nom
    sections.push(tab === ALL_STORES
      ? block(g.name, h('span', { class: 'count', text: n ? `${n} à prendre` : 'tout est pris' }), rows)
      : h('section', { class: 'block' }, h('div', { class: 'block-body' }, rows)));
  }

  const shown = items.filter((it) => tab === ALL_STORES || storeOf(it) === tab);
  const checked = shown.filter((it) => it.done).length;
  $('#shop').replaceChildren(
    pageTitle('Courses'),
    storeOpts,
    add,
    ...(sections.length ? sections : [h('p', { class: 'empty', text: tab === ALL_STORES ? 'La liste est vide.' : `Rien à prendre${tabName ? ` chez ${tabName}` : ''}.` })]),
    ...(checked ? [h('button', { type: 'button', class: 'btn-text left', onclick: () => clearCheckedItems(tab), text: `Retirer les articles pris (${checked})` })] : []),
  );
}

function createItem(text, store) {
  const ref = doc(collection(db, 'shopping'));
  const data = {
    text: text.slice(0, 200), store, done: false, deleted: false,
    createdBy: S.uid, createdAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
  };
  S.shopping.set(ref.id, { id: ref.id, ...data });
  renderShopping();
  track(setDoc(ref, data));
}

function updateItem(it, changes) {
  Object.assign(it, changes);
  renderShopping();
  track(updateDoc(doc(db, 'shopping', it.id), { ...changes, updatedAt: serverTimestamp(), updatedBy: S.uid }));
}

function softDeleteItems(list, message) {
  const b = writeBatch(db);
  for (const it of list) {
    b.update(doc(db, 'shopping', it.id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid });
    S.shopping.delete(it.id);
  }
  renderShopping();
  track(b.commit());
  toast(message, {
    label: 'Annuler',
    run: () => {
      const u = writeBatch(db);
      for (const it of list) u.update(doc(db, 'shopping', it.id), { deleted: false, deletedAt: deleteField(), updatedAt: serverTimestamp(), updatedBy: S.uid });
      track(u.commit());
    },
  });
}

function clearCheckedItems(tab = ALL_STORES) {
  const known = new Set(storeList().map((st) => st.id));
  const done = [...S.shopping.values()].filter((it) => it.done
    && (tab === ALL_STORES || (known.has(it.store) ? it.store : NO_STORE) === tab));
  if (done.length) softDeleteItems(done, `${done.length} article${done.length > 1 ? 's' : ''} retiré${done.length > 1 ? 's' : ''}`);
}

// --- Modifier un article ---
function openItem(it) {
  S.editingItem = it;
  $('#item-text').value = it.text;
  const sel = $('#item-store');
  sel.replaceChildren(...[{ id: NO_STORE, name: 'Sans magasin' }, ...storeList()].map((s) => h('option', { value: s.id, text: s.name })));
  sel.value = storeList().some((s) => s.id === it.store) ? it.store : NO_STORE;
  $('#item-dialog').showModal();
}
function saveItem(e) {
  e.preventDefault();
  const it = S.editingItem;
  const text = $('#item-text').value.trim().slice(0, 200);
  const store = $('#item-store').value;
  $('#item-dialog').close();
  if (!it) return;
  if (!text) { softDeleteItems([it], 'Article retiré'); return; }
  const changes = {};
  if (text !== it.text) changes.text = text;
  if (store !== it.store) changes.store = store;
  if (Object.keys(changes).length) updateItem(it, changes);
}

// --- Magasins ---
function saveStores(list) {
  S.stores = list;
  track(setDoc(doc(db, 'config', 'stores'), { items: list, updatedAt: serverTimestamp(), updatedBy: S.uid }));
  renderStoresManager();
  if (S.view === 'shop') renderShopping();
}

function renderStoresManager() {
  const list = storeList();
  $('#stores-list').replaceChildren(...(list.length ? list.map((s, i) => h('li', {},
    h('span', { class: 'act-rank', text: i + 1 }),
    h('input', {
      type: 'text', class: 'store-name', value: s.name, maxlength: 30, 'aria-label': `Nom du magasin ${i + 1}`,
      onchange: (e) => {
        const name = e.target.value.trim().slice(0, 30);
        if (!name) { e.target.value = s.name; return; }
        saveStores(list.map((x) => (x.id === s.id ? { ...x, name } : x)));
      },
    }),
    h('button', {
      type: 'button', class: 'icon-btn small', 'aria-label': `Monter ${s.name}`, disabled: i === 0,
      onclick: () => { const l = [...list]; [l[i - 1], l[i]] = [l[i], l[i - 1]]; saveStores(l); },
    }, svgArrow('up')),
    h('button', {
      type: 'button', class: 'icon-btn small', 'aria-label': `Descendre ${s.name}`, disabled: i === list.length - 1,
      onclick: () => { const l = [...list]; [l[i + 1], l[i]] = [l[i], l[i + 1]]; saveStores(l); },
    }, svgArrow('down')),
    h('button', {
      type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${s.name}`,
      onclick: () => {
        // Les articles de ce magasin passent dans « Sans magasin », rien n'est perdu
        saveStores(list.filter((x) => x.id !== s.id));
        toast(`« ${s.name} » retiré`, { label: 'Annuler', run: () => saveStores(list) });
      },
    }, svgArrow('x')))) : [h('li', { class: 'muted small', text: 'Aucun magasin pour l\'instant.' })]));
}

function addStore(e) {
  e.preventDefault();
  const input = $('#store-new');
  const name = input.value.trim().slice(0, 30);
  if (!name) return;
  const list = storeList();
  if (list.some((s) => normalize(s.name) === normalize(name))) { toast('Ce magasin existe déjà.'); return; }
  if (list.length >= 30) { toast('30 magasins maximum.'); return; }
  const id = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  saveStores([...list, { id, name }]);
  input.value = '';
  setCurrentStore(id);
}

function openStores() {
  renderStoresManager();
  $('#stores-dialog').showModal();
}

// =====================================================================
//  Sauvegardes
// =====================================================================

// Toutes les données (y compris les tâches supprimées) en JSON simple
async function collectData(fromServer) {
  const get = fromServer ? getDocsFromServer : getDocs;
  // Les listes ajoutées après la version 1 sont lues « au mieux » : si les règles de sécurité
  // n'ont pas encore été mises à jour, la copie des tâches se fait quand même.
  const optional = (p) => p.catch(() => ({ forEach() {} }));
  const [ts, ms, ns, cs, ss, bs, ps, mos, ops, svs] = await Promise.all([
    get(collection(db, 'tasks')), get(collection(db, 'members')),
    optional(get(collection(db, 'notes'))), optional(get(collection(db, 'config'))),
    optional(get(collection(db, 'shopping'))),
    optional(get(collection(db, 'budget'))), optional(get(collection(db, 'spends'))),
    optional(get(collection(db, 'budgetMonths'))), optional(get(collection(db, 'ops'))), optional(get(collection(db, 'savings'))),
  ]);
  let budget = null;
  bs.forEach((d) => { if (d.id === 'settings') budget = plain(d.data()); });
  const spends = {};
  ps.forEach((d) => { spends[d.id] = plain(d.data()); });
  const months = {};
  mos.forEach((d) => { months[d.id] = plain(d.data()); });
  const opsAll = {};
  ops.forEach((d) => { opsAll[d.id] = plain(d.data()); });
  const savings = {};
  svs.forEach((d) => { savings[d.id] = plain(d.data()); });
  let merchants = null;
  const shopping = {};
  ss.forEach((d) => { shopping[d.id] = plain(d.data()); });
  let storesList = null;
  const tasks = {};
  ts.forEach((d) => { tasks[d.id] = plain(d.data()); });
  const notes = {};
  ns.forEach((d) => { notes[d.id] = plain(d.data()); });
  const members = {};
  ms.forEach((d) => { const m = d.data(); members[d.id] = { name: m.name, color: m.color }; });
  let actionsList = null;
  cs.forEach((d) => {
    if (d.id === 'actions' && Array.isArray(d.data().items)) actionsList = d.data().items;
    if (d.id === 'stores' && Array.isArray(d.data().items)) storesList = d.data().items;
    if (d.id === 'merchants' && d.data().rules && typeof d.data().rules === 'object') merchants = { ...d.data().rules };
  });
  return { app: 'maison', format: 4, dataVersion: DATA_VERSION, exportedAt: new Date().toISOString(), members, tasks, notes, actions: actionsList, shopping, stores: storesList, budget, spends, months, ops: opsAll, savings, merchants };
}

// Mes éléments privés (titre et commentaire). Ils ne vont jamais dans les copies partagées.
async function collectSecrets(fromServer) {
  const get = fromServer ? getDocsFromServer : getDocs;
  const out = {};
  try {
    const snap = await get(query(collection(db, 'secrets'), where('owner', '==', S.uid)));
    snap.forEach((d) => { const x = d.data(); out[d.id] = { title: x.title, comment: x.comment || '' }; });
  } catch (e) { console.warn('Éléments privés non lus', e); }
  return out;
}

function backupDoc(data, kind) {
  const json = JSON.stringify(data);
  if (json.length > MAX_BACKUP_CHARS) throw new Error('backup-too-large');
  return { createdAt: serverTimestamp(), createdBy: S.uid, kind, count: Object.keys(data.tasks).length, json, v: 1 };
}

// Écrit une copie. Quand elle dépasse la taille d'un document Firestore (1 Mo),
// les opérations bancaires partent dans des morceaux à part (backupParts), écrits avant la copie elle-même.
async function writeBackup(id, data, kind) {
  if (JSON.stringify(data).length <= MAX_BACKUP_CHARS) { await setDoc(doc(db, 'backups', id), backupDoc(data, kind)); return; }
  const parts = [];
  let cur = {}, size = 2;
  for (const [k, v] of Object.entries(data.ops || {})) {
    const len = JSON.stringify(v).length + k.length + 6;
    if (size + len > MAX_BACKUP_CHARS && Object.keys(cur).length) { parts.push(cur); cur = {}; size = 2; }
    cur[k] = v; size += len;
  }
  if (Object.keys(cur).length) parts.push(cur);
  const main = backupDoc({ ...data, ops: {}, opsParts: parts.length }, kind); // refuse si le reste est encore trop gros
  for (let i = 0; i < parts.length; i++) {
    await setDoc(doc(db, 'backupParts', `${id}~${i + 1}`), { createdAt: serverTimestamp(), createdBy: S.uid, backup: id, n: i + 1, json: JSON.stringify(parts[i]) });
  }
  await setDoc(doc(db, 'backups', id), main);
}
// Relit une copie, morceaux compris. Une copie incomplète est refusée plutôt que restaurée à moitié.
async function readBackup(id, json) {
  const data = JSON.parse(json);
  const n = Number.isInteger(data.opsParts) ? data.opsParts : 0;
  if (n > 0) {
    data.ops = {};
    for (let i = 1; i <= n; i++) {
      const p = await getDocFromServer(doc(db, 'backupParts', `${id}~${i}`));
      if (!p.exists()) throw new Error('missing-part');
      Object.assign(data.ops, JSON.parse(p.data().json));
    }
  }
  return data;
}

// Une copie automatique par jour, à la première ouverture de la journée
let backupRunning = false, backupDoneFor = null;
async function dailyBackup() {
  const today = ymd(new Date());
  if (backupRunning || backupDoneFor === today || !S.online) return;
  backupRunning = true;
  try {
    const ref = doc(db, 'backups', today);
    const existing = await getDocFromServer(ref);
    if (existing.exists()) {
      S.lastBackupAt = new Date(toMillis(existing.data().createdAt) || Date.now());
    } else {
      const data = await collectData(true);
      await writeBackup(today, data, 'auto');
      S.lastBackupAt = new Date();
    }
    backupDoneFor = today;
    await privateBackup(today);
    await cleanupOldBackups();
  } catch (e) {
    // Si l'autre téléphone a fait la copie au même moment, c'est normal d'être refusé ici
    if (e?.code !== 'permission-denied') console.warn('Copie du jour non faite', e);
    else backupDoneFor = today;
  } finally {
    backupRunning = false;
  }
}

// Copie du jour de mes éléments privés, lisible par moi seul
async function privateBackup(day) {
  try {
    const ref = doc(db, 'privateBackups', `${S.uid}_${day}`);
    const existing = await getDocFromServer(ref);
    if (existing.exists()) return;
    const secrets = await collectSecrets(true);
    if (!Object.keys(secrets).length) return;
    const json = JSON.stringify(secrets);
    if (json.length > MAX_BACKUP_CHARS) return;
    await setDoc(ref, { owner: S.uid, createdAt: serverTimestamp(), count: Object.keys(secrets).length, json, v: 1 });
  } catch (e) { console.warn('Copie privée non faite', e); }
}

async function cleanupOldBackups() {
  const limitDate = Timestamp.fromMillis(Date.now() - (BACKUP_KEEP_DAYS + 1) * 86400000);
  try {
    // Morceaux des anciennes copies (opérations bancaires)
    const oldParts = await getDocsFromServer(query(collection(db, 'backupParts'), where('createdAt', '<', limitDate)));
    for (let i = 0; i < oldParts.docs.length; i += 400) {
      const pb = writeBatch(db);
      oldParts.docs.slice(i, i + 400).forEach((d) => pb.delete(d.ref));
      await pb.commit();
    }
  } catch { /* règles pas encore à jour : on réessaiera */ }
  const old = await getDocsFromServer(query(collection(db, 'backups'), where('createdAt', '<', limitDate)));
  if (old.empty) return;
  const b = writeBatch(db);
  old.forEach((d) => b.delete(d.ref));
  await b.commit();
  try {
    // Filtre sur la date fait ici : pas besoin d'index composé dans Firestore
    const mine = await getDocsFromServer(query(collection(db, 'privateBackups'), where('owner', '==', S.uid)));
    const old2 = mine.docs.filter((d) => (toMillis(d.data().createdAt) || Date.now()) < limitDate.toMillis());
    if (!old2.length) return;
    const p = writeBatch(db);
    old2.forEach((d) => p.delete(d.ref));
    await p.commit();
  } catch { /* pas grave : on réessaiera demain */ }
}

// --- Télécharger une copie sur l'appareil ---
async function exportFile() {
  let data;
  try { data = await collectData(S.online); } catch { data = await collectData(false); }
  data.secrets = await collectSecrets(S.online);
  data.secretsOwner = S.uid;
  const name = `maison-sauvegarde-${ymd(new Date())}.json`;
  const file = new File([JSON.stringify(data, null, 2)], name, { type: 'application/json' });
  const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      rememberExport();
      return;
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(file);
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  rememberExport();
}
function rememberExport() {
  try { localStorage.setItem('lastExport', String(Date.now())); } catch { /* rien */ }
  renderBackupInfo();
  toast('Copie téléchargée.');
}

// --- Réimporter un fichier ---
async function importFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('Ce fichier n\'est pas une sauvegarde valide.'); return; }
  if (!data || data.app !== 'maison' || typeof data.tasks !== 'object') { toast('Ce fichier n\'est pas une sauvegarde de Maison.'); return; }
  const when = data.exportedAt ? fFull.format(new Date(data.exportedAt)) : 'date inconnue';
  await restoreFrom(data, `Fichier du ${when}`);
}

// --- Restaurer (copie en ligne ou fichier) ---
function cleanTask(t, validUids) {
  if (!t || typeof t.title !== 'string' || !t.title.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(t.date || '')) return null;
  const assignee = t.assignee === 'both' || validUids.includes(t.assignee) ? t.assignee : 'both';
  const completions = {};
  if (t.completions && typeof t.completions === 'object') {
    for (const [d, c] of Object.entries(t.completions)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && c && typeof c === 'object') {
        completions[d] = { by: validUids.includes(c.by) ? c.by : S.uid, at: typeof c.at === 'number' ? c.at : Date.now() };
      }
    }
  }
  const priv = t.private === true && assignee !== 'both';
  const out = {
    title: priv ? PRIVATE_TITLE : t.title.trim().slice(0, 120), date: t.date, assignee, completions,
    repeat: t.repeat && typeof t.repeat === 'object' && REPEATS.some(([k]) => k && k === t.repeat.freq) ? { freq: t.repeat.freq } : null,
    category: CAT_KEYS.includes(t.category) ? t.category : 'menage',
    time: typeof t.time === 'string' && /^\d{2}:\d{2}$/.test(t.time) ? t.time : '',
    private: priv,
    deleted: !!t.deleted,
    createdBy: validUids.includes(t.createdBy) ? t.createdBy : S.uid,
    createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
    v: DATA_VERSION,
  };
  if (!priv && typeof t.comment === 'string' && t.comment.trim()) out.comment = t.comment.trim().slice(0, 500);
  if (out.deleted) out.deletedAt = typeof t.deletedAt === 'number' ? t.deletedAt : Date.now();
  return out;
}

function cleanNote(n, validUids) {
  if (!n || (n.kind !== 'note' && n.kind !== 'reminder') || typeof n.text !== 'string' || !n.text.trim()) return null;
  const out = {
    kind: n.kind, text: n.text.trim().slice(0, 2000), done: !!n.done, deleted: !!n.deleted,
    createdBy: validUids.includes(n.createdBy) ? n.createdBy : S.uid,
    createdAt: typeof n.createdAt === 'number' ? n.createdAt : Date.now(),
    v: DATA_VERSION,
  };
  if (out.deleted) out.deletedAt = typeof n.deletedAt === 'number' ? n.deletedAt : Date.now();
  return out;
}

function cleanBudget(x, validUids) {
  if (!x || typeof x !== 'object') return null;
  const ok = (c) => Number.isInteger(c) && c >= 0 && c <= 100000000;
  const incomes = {};
  if (x.incomes && typeof x.incomes === 'object') for (const u of validUids) if (ok(x.incomes[u])) incomes[u] = x.incomes[u];
  return { incomes, fixed: cleanFixedList(x.fixed), groceries: ok(x.groceries) ? x.groceries : 0, margin: ok(x.margin) ? x.margin : 0, plan: cleanPlanMap(x.plan) };
}
const okCents = (c) => Number.isInteger(c) && c >= 0 && c <= 100000000;
function cleanFixedList(list) {
  return (Array.isArray(list) ? list : [])
    .filter((f) => f && typeof f.label === 'string' && f.label.trim() && okCents(f.amount))
    .slice(0, 40).map((f, i) => ({
      id: typeof f.id === 'string' ? f.id.slice(0, 20) : `f${i}`, label: f.label.trim().slice(0, 40), amount: f.amount,
      ...(BCAT_KEYS.includes(f.cat) ? { cat: f.cat } : {}), recurring: f.recurring !== false,
    }));
}
function cleanPlanMap(p) {
  const out = {};
  if (p && typeof p === 'object') for (const [k, v] of Object.entries(p)) if (SPEND_CATS.includes(k) && okCents(v) && v > 0) out[k] = v;
  return out;
}
function cleanMonth(x, validUids) {
  if (!x || typeof x !== 'object') return null;
  const incomes = {};
  if (x.incomes && typeof x.incomes === 'object') for (const u of validUids) if (okCents(x.incomes[u])) incomes[u] = x.incomes[u];
  return {
    incomes, fixed: cleanFixedList(x.fixed), groceries: okCents(x.groceries) ? x.groceries : 0, plan: cleanPlanMap(x.plan),
    margin: okCents(x.margin) ? x.margin : 0, balance: Number.isInteger(x.balance) && Math.abs(x.balance) <= 1000000000 ? x.balance : null, v: DATA_VERSION,
  };
}
function cleanOp(x, validUids) {
  if (!x || typeof x.label !== 'string' || !x.label.trim() || !Number.isInteger(x.amount) || !x.amount || Math.abs(x.amount) > 100000000) return null;
  if (typeof x.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x.date)) return null;
  const out = {
    date: x.date, month: x.date.slice(0, 7), amount: x.amount, label: x.label.trim().slice(0, 140),
    kind: KIND_KEYS.includes(x.kind) ? x.kind : 'other', nature: NATURE_KEYS.includes(x.nature) ? x.nature : 'expense',
    cat: BCAT_KEYS.includes(x.cat) ? x.cat : 'autres', check: !!x.check, source: x.source === 'manual' ? 'manual' : 'import',
    account: 'commun', deleted: !!x.deleted,
    createdBy: validUids.includes(x.createdBy) ? x.createdBy : S.uid,
    createdAt: typeof x.createdAt === 'number' ? x.createdAt : Date.now(),
    v: DATA_VERSION,
  };
  if (out.deleted) out.deletedAt = typeof x.deletedAt === 'number' ? x.deletedAt : Date.now();
  return out;
}
function cleanSaving(x, validUids) {
  if (!x || typeof x.name !== 'string' || !x.name.trim()) return null;
  const scope = x.scope === 'common' || validUids.includes(x.scope) ? x.scope : 'common';
  const out = {
    name: x.name.trim().slice(0, 40), target: okCents(x.target) ? x.target : 0, saved: okCents(x.saved) ? x.saved : 0,
    monthly: okCents(x.monthly) ? x.monthly : 0, scope, deleted: !!x.deleted,
    createdBy: validUids.includes(x.createdBy) ? x.createdBy : S.uid,
    createdAt: typeof x.createdAt === 'number' ? x.createdAt : Date.now(),
    v: DATA_VERSION,
  };
  if (out.deleted) out.deletedAt = typeof x.deletedAt === 'number' ? x.deletedAt : Date.now();
  return out;
}
function cleanMerchants(r) {
  if (!r || typeof r !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(r).slice(0, 900)) if (typeof k === 'string' && k.length <= 40 && typeof v === 'string' && /^[a-z]+\|[a-z]+$/.test(v)) out[k] = v;
  return out;
}
function cleanSpend(x, validUids) {
  if (!x || typeof x.label !== 'string' || !x.label.trim() || !Number.isInteger(x.amount) || x.amount <= 0 || x.amount > 100000000) return null;
  if (typeof x.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x.date)) return null;
  return {
    label: x.label.trim().slice(0, 40), amount: x.amount, date: x.date, deleted: !!x.deleted,
    createdBy: validUids.includes(x.createdBy) ? x.createdBy : S.uid,
    createdAt: typeof x.createdAt === 'number' ? x.createdAt : Date.now(),
    v: DATA_VERSION,
  };
}

function cleanItem(it, validUids) {
  if (!it || typeof it.text !== 'string' || !it.text.trim()) return null;
  const out = {
    text: it.text.trim().slice(0, 200), store: typeof it.store === 'string' ? it.store.slice(0, 40) : '',
    done: !!it.done, deleted: !!it.deleted,
    createdBy: validUids.includes(it.createdBy) ? it.createdBy : S.uid,
    createdAt: typeof it.createdAt === 'number' ? it.createdAt : Date.now(),
    v: DATA_VERSION,
  };
  if (out.deleted) out.deletedAt = typeof it.deletedAt === 'number' ? it.deletedAt : Date.now();
  return out;
}

function cleanStores(list) {
  if (!Array.isArray(list)) return null;
  return list.filter((x) => x && typeof x.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(x.id) && typeof x.name === 'string' && x.name.trim())
    .slice(0, 30).map((x) => ({ id: x.id, name: x.name.trim().slice(0, 30) }));
}

function cleanActions(list) {
  if (!Array.isArray(list)) return null;
  const out = list.filter((a) => a && typeof a.e === 'string' && (a.e === '' || ONE_EMOJI_RE.test(a.e)) && typeof a.label === 'string' && a.label.trim())
    .slice(0, 60).map((a) => ({ e: a.e, label: a.label.trim().slice(0, 30) }));
  return out.length ? out : null;
}

async function restoreFrom(data, label, backupId) {
  if (!S.online) { toast('Connecte-toi à internet pour restaurer.'); return; }
  const entries = Object.entries(data.tasks || {});
  const visible = entries.filter(([, t]) => !t?.deleted).length;
  const ok = await confirmDialog(
    'Restaurer cette copie ?',
    `${label} · ${visible} tâche${visible > 1 ? 's' : ''}${data.ops ? ` · ${Object.values(data.ops).filter((o) => o && !o.deleted).length} opérations bancaires` : ''}.\n\nLes tâches${data.notes ? ', notes, rappels' : ''}${data.shopping ? ', courses' : ''}${data.budget ? ' et le budget' : ''} actuels seront remplacés par ceux de la copie. Juste avant, une copie de l'état actuel est faite : tu pourras revenir en arrière.`,
    'Restaurer',
  );
  if (!ok) return;

  toast('Restauration en cours…');
  try {
    // 1. Filet de sécurité : copie de l'état actuel
    const current = await collectData(true);
    const now = new Date();
    await writeBackup(`${ymd(now)}_avant-restauration_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`, current, 'avant-restauration');

    // 2. Écriture des tâches de la copie ; les autres sont masquées, jamais effacées
    const validUids = Object.keys(S.members);
    const ops = [];
    const keep = new Set();
    // Les éléments privés de l'autre ne peuvent être modifiés que par lui : on les laisse tels quels
    const othersPrivate = (t) => t && t.private === true && t.assignee !== S.uid;
    for (const [id, t] of entries) {
      const clean = cleanTask(t, validUids);
      if (!clean || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
      keep.add(id);
      if (othersPrivate(clean) || othersPrivate(current.tasks[id])) continue;
      ops.push((b) => b.set(doc(db, 'tasks', id), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
    }
    // Mes éléments privés : depuis le fichier, ou depuis ma copie privée du même jour
    let secrets = data.secretsOwner === S.uid && data.secrets && typeof data.secrets === 'object' ? data.secrets : null;
    if (!secrets && backupId) {
      try {
        const pb = await getDocFromServer(doc(db, 'privateBackups', `${S.uid}_${backupId.slice(0, 10)}`));
        if (pb.exists()) secrets = JSON.parse(pb.data().json);
      } catch { /* pas de copie privée ce jour-là */ }
    }
    if (secrets) {
      for (const [id, x] of Object.entries(secrets)) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !x || typeof x.title !== 'string' || !x.title.trim()) continue;
        ops.push((b) => b.set(doc(db, 'secrets', id), {
          owner: S.uid, title: x.title.trim().slice(0, 120),
          comment: typeof x.comment === 'string' ? x.comment.slice(0, 500) : '',
          updatedAt: serverTimestamp(), v: DATA_VERSION,
        }));
      }
    }
    for (const [id, t] of Object.entries(current.tasks)) {
      if (!keep.has(id) && !t.deleted && !othersPrivate(t)) {
        ops.push((b) => b.update(doc(db, 'tasks', id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
    }
    // Notes et rappels (les anciennes copies n'en ont pas : on ne touche alors à rien)
    if (data.notes && typeof data.notes === 'object') {
      const keepNotes = new Set();
      for (const [id, n] of Object.entries(data.notes)) {
        const clean = cleanNote(n, validUids);
        if (!clean || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
        keepNotes.add(id);
        ops.push((b) => b.set(doc(db, 'notes', id), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
      for (const [id, n] of Object.entries(current.notes || {})) {
        if (!keepNotes.has(id) && !n.deleted) {
          ops.push((b) => b.update(doc(db, 'notes', id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
        }
      }
    }
    // Liste des actions
    // Liste de courses et magasins
    if (data.shopping && typeof data.shopping === 'object') {
      const keepItems = new Set();
      for (const [id, it] of Object.entries(data.shopping)) {
        const clean = cleanItem(it, validUids);
        if (!clean || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
        keepItems.add(id);
        ops.push((b) => b.set(doc(db, 'shopping', id), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
      for (const [id, it] of Object.entries(current.shopping || {})) {
        if (!keepItems.has(id) && !it.deleted) {
          ops.push((b) => b.update(doc(db, 'shopping', id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
        }
      }
    }
    const storesClean = cleanStores(data.stores);
    if (storesClean) ops.push((b) => b.set(doc(db, 'config', 'stores'), { items: storesClean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
    const acts = cleanActions(data.actions);
    if (acts) ops.push((b) => b.set(doc(db, 'config', 'actions'), { items: acts, updatedAt: serverTimestamp(), updatedBy: S.uid }));
    // Budget : réglages et dépenses ponctuelles
    const bud = cleanBudget(data.budget, validUids);
    if (bud) ops.push((b) => b.set(doc(db, 'budget', 'settings'), { ...bud, updatedAt: serverTimestamp(), updatedBy: S.uid }));
    if (data.spends && typeof data.spends === 'object') {
      const keepSp = new Set();
      for (const [id, x] of Object.entries(data.spends)) {
        const clean = cleanSpend(x, validUids);
        if (!clean || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
        keepSp.add(id);
        ops.push((b) => b.set(doc(db, 'spends', id), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
      for (const [id, x] of Object.entries(current.spends || {})) {
        if (!keepSp.has(id) && !x.deleted) ops.push((b) => b.update(doc(db, 'spends', id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
    }
    // Budget mois par mois (les mois absents de la copie ne sont pas touchés)
    if (data.months && typeof data.months === 'object') {
      for (const [mk, x] of Object.entries(data.months)) {
        const clean = cleanMonth(x, validUids);
        if (!clean || !/^\d{4}-\d{2}$/.test(mk)) continue;
        ops.push((b) => b.set(doc(db, 'budgetMonths', mk), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
    }
    // Opérations bancaires : celles de la copie sont remises, les autres masquées (jamais effacées)
    if (data.ops && typeof data.ops === 'object') {
      const keepOps = new Set();
      for (const [id, x] of Object.entries(data.ops)) {
        const clean = cleanOp(x, validUids);
        if (!clean || !/^o[a-z0-9]{6,30}$/.test(id)) continue;
        keepOps.add(id);
        ops.push((b) => b.set(doc(db, 'ops', id), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
      for (const [id, x] of Object.entries(current.ops || {})) {
        if (!keepOps.has(id) && !x.deleted) ops.push((b) => b.update(doc(db, 'ops', id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
    }
    // Projets d'épargne (ceux de l'autre restent à lui)
    if (data.savings && typeof data.savings === 'object') {
      const keepSv = new Set();
      const mineOrCommon = (x) => x && (x.scope === 'common' || x.scope === S.uid);
      for (const [id, x] of Object.entries(data.savings)) {
        const clean = cleanSaving(x, validUids);
        if (!clean || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
        keepSv.add(id);
        if (!mineOrCommon(clean) || (current.savings?.[id] && !mineOrCommon(current.savings[id]))) continue;
        ops.push((b) => b.set(doc(db, 'savings', id), { ...clean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
      for (const [id, x] of Object.entries(current.savings || {})) {
        if (!keepSv.has(id) && !x.deleted && mineOrCommon(x)) ops.push((b) => b.update(doc(db, 'savings', id), { deleted: true, deletedAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid }));
      }
    }
    const rulesClean = cleanMerchants(data.merchants);
    if (rulesClean) ops.push((b) => b.set(doc(db, 'config', 'merchants'), { rules: rulesClean, updatedAt: serverTimestamp(), updatedBy: S.uid }));
    for (let i = 0; i < ops.length; i += 400) {
      const b = writeBatch(db);
      ops.slice(i, i + 400).forEach((f) => f(b));
      await b.commit();
    }
    S.lastSaved = new Date();
    $('#menu-sheet').close();
    toast('Copie restaurée.');
  } catch (e) {
    console.error(e);
    toast('La restauration n\'a pas pu aller au bout. L\'état d\'avant est gardé dans les copies en ligne.');
  }
}

// --- Liste des copies en ligne ---
const KIND_LABEL = { auto: 'Copie du jour', 'avant-restauration': 'Avant une restauration' };
async function renderBackupList() {
  const ul = $('#backup-list');
  if (!S.online) { ul.replaceChildren(h('li', { class: 'muted' }, 'Disponible avec une connexion internet.')); return; }
  ul.replaceChildren(h('li', { class: 'muted' }, 'Chargement…'));
  try {
    const snap = await getDocsFromServer(query(collection(db, 'backups'), orderBy('createdAt', 'desc'), limit(45)));
    if (snap.empty) { ul.replaceChildren(h('li', { class: 'muted' }, 'Aucune copie pour l\'instant. La première se fait automatiquement aujourd\'hui.')); return; }
    ul.replaceChildren(...snap.docs.map((d) => {
      const b = d.data();
      const at = new Date(toMillis(b.createdAt) || 0);
      return h('li', {},
        h('div', { class: 'b-main' },
          h('div', { text: `${cap(fFull.format(at))} · ${fTime.format(at)}` }),
          h('div', { class: 'b-sub', text: `${KIND_LABEL[b.kind] || 'Copie'} · ${b.count ?? '?'} tâche${b.count > 1 ? 's' : ''} · par ${nameOf(b.createdBy)}` })),
        h('button', {
          type: 'button', text: 'Restaurer',
          onclick: async () => {
            let data;
            try { data = await readBackup(d.id, b.json); } catch { toast('Cette copie est incomplète ou illisible.'); return; }
            restoreFrom(data, `Copie du ${fFull.format(at)} à ${fTime.format(at)}`, d.id);
          },
        }));
    }));
  } catch (e) {
    console.error(e);
    ul.replaceChildren(h('li', { class: 'muted' }, 'Impossible de charger les copies pour le moment.'));
  }
}

function renderBackupInfo() {
  let last = null;
  try { last = Number(localStorage.getItem('lastExport')) || null; } catch { /* rien */ }
  const parts = [];
  parts.push(S.lastBackupAt ? 'Copie en ligne du jour : faite.' : 'Copie en ligne du jour : en attente de connexion.');
  parts.push(last ? `Dernier fichier téléchargé sur cet appareil : ${fFull.format(new Date(last))}.` : 'Aucun fichier téléchargé sur cet appareil pour l\'instant.');
  $('#backup-info').textContent = parts.join(' ');
}

// =====================================================================
//  Réglages
// =====================================================================
// Thème : interrupteur « Comme le téléphone » + deux icônes soleil / lune
function renderThemeSeg() {
  const auto = $('#theme-auto');
  if (!auto) return;
  const pref = themePref();
  auto.checked = pref === 'auto';
  const current = isDark() ? 'dark' : 'light';
  $('#theme-manual').classList.toggle('is-auto', pref === 'auto');
  document.querySelectorAll('[data-theme-choice]').forEach((b) => {
    b.setAttribute('aria-checked', String(b.dataset.themeChoice === current));
  });
}

// ---------- Changer le mot de passe ----------
function openPassword() {
  $('#password-form').reset();
  $('#pw-error').hidden = true;
  $('#password-dialog').showModal();
  setTimeout(() => $('#pw-current').focus(), 60);
}

async function changePassword(e) {
  e.preventDefault();
  const err = $('#pw-error');
  const cur = $('#pw-current').value;
  const next = $('#pw-new').value;
  const conf = $('#pw-confirm').value;
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  err.hidden = true;
  if (!cur) return fail('Écris ton mot de passe actuel.');
  if (next.length < 12) return fail('Le nouveau mot de passe doit faire au moins 12 caractères.');
  if (next !== conf) return fail('Les deux nouveaux mots de passe ne sont pas identiques.');
  if (next === cur) return fail('Le nouveau mot de passe doit être différent de l\'actuel.');
  if (!S.online) return fail('Il faut une connexion internet.');
  const btn = $('#pw-submit');
  btn.disabled = true;
  try {
    const user = auth.currentUser;
    // Par sécurité, Firebase redemande le mot de passe actuel avant tout changement
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, cur));
    await updatePassword(user, next);
    $('#password-dialog').close();
    toast('Mot de passe changé.');
  } catch (x) {
    switch (x?.code) {
      case 'auth/invalid-credential':
      case 'auth/wrong-password': fail('Mot de passe actuel incorrect.'); break;
      case 'auth/weak-password':
      case 'auth/password-does-not-meet-requirements': fail('Ce mot de passe est trop simple. Choisis-en un plus long.'); break;
      case 'auth/too-many-requests': fail('Trop d\'essais. Réessaie dans quelques minutes.'); break;
      case 'auth/network-request-failed': fail('Pas de connexion internet.'); break;
      default: fail('Le changement n\'a pas pu se faire. Réessaie.');
    }
  } finally { btn.disabled = false; }
}

function openMenu() {
  const me = S.members[S.uid] || {};
  $('#menu-name').value = me.name || '';
  renderProfileColors('#menu-colors', me.color);
  renderThemeSeg();
  renderBackupInfo();
  const plan = starterPlan();
  $('#starter-btn').hidden = !plan.count;
  $('#starter-btn').textContent = plan.create.length ? `Ajouter nos tâches de ménage (${plan.create.length})` : 'Appliquer notre répartition';
  $('#version-info').textContent = `Version ${APP_VERSION}`;
  $('#menu-sheet').showModal();
  renderBackupList();
}

// =====================================================================
//  Branchement des boutons
// =====================================================================
function closeOnBackdrop(dialog) {
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
}

function authMessage(e) {
  switch (e?.code) {
    case 'auth/invalid-credential':
    case 'auth/invalid-email':
    case 'auth/user-not-found':
    case 'auth/wrong-password': return 'E-mail ou mot de passe incorrect.';
    case 'auth/too-many-requests': return 'Trop d\'essais. Réessaie dans quelques minutes.';
    case 'auth/network-request-failed': return 'Pas de connexion internet.';
    case 'auth/user-disabled': return 'Ce compte est désactivé.';
    default: return 'Connexion impossible. Réessaie.';
  }
}

function bindUi() {
  // Connexion
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    const btn = $('#login-submit');
    err.hidden = true; btn.disabled = true;
    try {
      await signInWithEmailAndPassword(auth, $('#login-email').value.trim(), $('#login-password').value);
    } catch (x) {
      err.textContent = authMessage(x); err.hidden = false;
    } finally { btn.disabled = false; }
  });
  $('#forgot-btn').addEventListener('click', async () => {
    const email = $('#login-email').value.trim();
    const err = $('#login-error');
    if (!email) { err.textContent = 'Écris d\'abord ton e-mail ci-dessus.'; err.hidden = false; return; }
    try { await sendPasswordResetEmail(auth, email); } catch { /* on ne dit pas si le compte existe */ }
    err.hidden = true;
    toast('Si ce compte existe, un e-mail de réinitialisation vient d\'être envoyé.');
  });
  $('#denied-logout').addEventListener('click', () => signOut(auth));

  // Profil (premier lancement)
  $('#profile-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#profile-name').value.trim();
    const color = $('#profile-colors').dataset.value;
    if (!name) { $('#profile-error').textContent = 'Écris ton prénom.'; $('#profile-error').hidden = false; return; }
    saveProfile(name, color);
    enterMain();
  });

  // Onglets et calendrier
  $('#tab-home').addEventListener('click', () => setView('home'));
  $('#tab-cal').addEventListener('click', () => setView(S.calView || 'week'));
  $('#tab-shop').addEventListener('click', () => setView('shop'));
  $('#tab-budget').addEventListener('click', () => setView('budget'));
  $('#prev-btn').addEventListener('click', () => goStep(-1));
  $('#next-btn').addEventListener('click', () => goStep(1));
  $('#today-btn').addEventListener('click', goToday);
  $('#view-week').addEventListener('click', () => setView('week'));
  $('#item-form').addEventListener('submit', saveItem);
  $('#item-cancel').addEventListener('click', () => $('#item-dialog').close());
  $('#item-delete').addEventListener('click', () => { $('#item-dialog').close(); if (S.editingItem) softDeleteItems([S.editingItem], 'Article retiré'); });
  $('#stores-form').addEventListener('submit', addStore);
  $('#stores-close').addEventListener('click', () => $('#stores-dialog').close());
  $('#view-month').addEventListener('click', () => setView('month'));
  // Balayage gauche/droite pour changer de semaine ou de mois
  for (const zone of [$('#week'), $('#month')]) {
    let sx = null, sy = null;
    zone.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    zone.addEventListener('touchend', (e) => {
      if (sx == null) return;
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
      sx = null;
      if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.6) goStep(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  // Bouton du haut : bascule clair / sombre (le réglage « comme le téléphone » reste dans Réglages)
  $('#theme-btn').addEventListener('click', () => applyTheme(isDark() ? 'light' : 'dark'));
  $('#theme-auto').addEventListener('change', (e) => applyTheme(e.target.checked ? 'auto' : (isDark() ? 'dark' : 'light')));
  document.querySelectorAll('[data-theme-choice]').forEach((b) => b.addEventListener('click', () => applyTheme(b.dataset.themeChoice)));
  $('#password-btn').addEventListener('click', openPassword);
  $('#actions-btn').addEventListener('click', openActions);
  $('#starter-btn').addEventListener('click', addStarterTasks);
  $('#actions-close').addEventListener('click', () => $('#actions-dialog').close());
  $('#actions-form').addEventListener('submit', addAction);
  $('#actions-reset').addEventListener('click', async () => {
    const ok = await confirmDialog('Revenir à la liste de départ ?', 'Les actions ajoutées seront retirées de la liste. Les tâches déjà créées ne changent pas.', 'Revenir');
    if (ok) { const before = actions(); saveActions(DEFAULT_ACTIONS.map((a) => ({ ...a }))); toast('Liste de départ remise', { label: 'Annuler', run: () => saveActions(before) }); }
  });
  $('#note-form').addEventListener('submit', saveNote);
  $('#note-cancel').addEventListener('click', () => $('#note-dialog').close());
  $('#note-delete').addEventListener('click', () => { $('#note-dialog').close(); if (S.editingNote) deleteNote(S.editingNote); });
  $('#password-form').addEventListener('submit', changePassword);
  $('#pw-cancel').addEventListener('click', () => $('#password-dialog').close());
  $('#menu-btn').addEventListener('click', openMenu);
  $('#fab').addEventListener('click', () => {
    const today = new Date();
    if (S.view === 'month') { openTask(null, S.selDay); return; }
    if (S.view !== 'week') { openTask(null, ymd(today)); return; }
    const inWeek = ymd(mondayOf(today)) === ymd(S.weekStart);
    openTask(null, inWeek ? ymd(today) : ymd(S.weekStart));
  });
  $('#status').addEventListener('click', statusDetails);

  // Fiche tâche
  $('#task-form').addEventListener('submit', saveTask);
  $('#task-date').addEventListener('change', updateRepeatHint);
  $('#task-repeat').addEventListener('change', updateRepeatHint);
  $('#task-comment-toggle').addEventListener('click', () => {
    $('#task-comment-toggle').hidden = true;
    $('#task-comment-field').hidden = false;
    $('#task-comment').focus();
  });
  $('#task-title').addEventListener('input', (e) => {
    // Ménage : l'icône des anciennes versions est devinée et gardée dans les données (pas affichée)
    if (!S.emojiManual) S.pickedEmoji = pickedCat() === 'menage' ? suggestEmoji(e.target.value) : '';
    renderShortcuts();
  });
  $('#task-lock').addEventListener('click', () => { S.lockOn = !S.lockOn; renderLock(); renderShortcuts(); });
  $('#task-time').addEventListener('change', renderLock);
  $('#task-cancel').addEventListener('click', () => $('#task-sheet').close());
  $('#task-delete').addEventListener('click', deleteTask);

  // Réglages
  $('#menu-close').addEventListener('click', () => $('#menu-sheet').close());
  $('#menu-name').addEventListener('change', (e) => { if (e.target.value.trim()) saveProfile(e.target.value, null); });
  $('#export-btn').addEventListener('click', () => exportFile().catch((e) => { console.error(e); toast('Le téléchargement a échoué.'); }));
  $('#import-btn').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) importFile(f);
  });
  $('#logout-btn').addEventListener('click', async () => {
    const pending = S.writing > 0 || S.snapPending;
    const ok = await confirmDialog('Se déconnecter ?',
      pending ? 'Attention : des modifications n\'ont pas encore été envoyées. Reconnecte-toi à internet avant de te déconnecter.' : 'Tu devras retaper ton e-mail et ton mot de passe.',
      'Se déconnecter', true);
    if (ok) { $('#menu-sheet').close(); signOut(auth); }
  });

  [$('#task-sheet'), $('#menu-sheet'), $('#actions-dialog'), $('#stores-dialog')].forEach(closeOnBackdrop);
  // Relevé bancaire : en fermant la fiche, on oublie le contenu du fichier
  closeOnBackdrop($('#import-sheet'));
  $('#import-sheet').addEventListener('close', () => { if (!S.imp?.saving) { S.imp = null; $('#import-body').replaceChildren(); } });

  // Au retour sur l'app (le lendemain par exemple) : on revient à aujourd'hui et on refait la copie du jour si besoin
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); return; }
    if (Date.now() - hiddenAt > 30 * 60000 && !$('#screen-main').hidden) {
      // Retour après une pause : on revient à l'accueil du jour
      S.view = 'home'; goToday();
      return void (S.synced && dailyBackup());
    }
    if (!$('#screen-main').hidden) { renderView(); if (S.synced) dailyBackup(); }
  });
}

start();
