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
  query, where, orderBy, limit, serverTimestamp, deleteField, FieldPath, writeBatch, Timestamp,
} from 'https://www.gstatic.com/firebasejs/12.14.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

const APP_VERSION = '3.9.0';
const DATA_VERSION = 1;          // version du format des données (on ne fait qu'ajouter, jamais effacer)
const BACKUP_KEEP_DAYS = 35;     // copies en ligne conservées ~5 semaines
const MAX_BACKUP_CHARS = 900000; // limite Firestore : 1 Mo par document
// Couleurs des personnes : des tons d'encre sobres, qui vont avec le papier
const COLORS = ['#3F5F7A', '#A86A2C', '#5F7A55', '#8A4B3C', '#6B5B8A', '#4F7F7A', '#B47B84'];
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
// Toutes les catégories acceptées par les règles de sécurité (y compris celles à venir)
const ALL_CAT_KEYS = [...CAT_KEYS, 'travail', 'perso', 'couple', 'famille', 'loisirs', 'autre'];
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
  library: null,        // bibliothèque de tâches de ménage (null = liste de départ)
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
  Object.assign(S, { uid: null, members: {}, membersReady: false, tasks: new Map(), notes: new Map(), shopping: new Map(), stores: null, library: null, actions: null, pend: {}, synced: false, lastBackupAt: null, view: 'home', secrets: new Map(), filter: 'all', budget: null, spends: new Map(), budgetMonth: null });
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
let mainStarted = false;
function enterMain() {
  show('main');
  render();
  renderStatus();
  if (mainStarted) return;
  mainStarted = true;

  // Suit l'état « en attente d'envoi » de chaque liste pour l'indicateur de sauvegarde
  const onMeta = (key, meta) => {
    const wasPending = S.snapPending;
    S.pend[key] = meta.hasPendingWrites;
    S.snapPending = Object.values(S.pend).some(Boolean);
    if (key === 'tasks') S.synced = !meta.fromCache;
    if (wasPending && !S.snapPending && S.synced) S.lastSaved = new Date();
  };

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
  unsubs.push(onSnapshot(doc(db, 'config', 'library'), { includeMetadataChanges: true }, (snap) => {
    S.library = snap.exists() ? cleanLibrary(snap.data().items) : null;
    onMeta('config', snap.metadata);
    if ($('#library-dialog').open) renderLibrary();
    if ($('#chore-sheet').open) { renderChoreSuggest(); renderChoreSaveLib(); }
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
    onMeta('budget', snap.metadata);
    if (S.view === 'budget') renderBudgetSafe();
    renderStatus();
  }, softListenError));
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
const TAB_OF = { home: 'home', week: 'cal', month: 'cal', menage: 'menage', shop: 'shop', budget: 'budget' };
function renderView() {
  const v = S.view;
  for (const name of ['home', 'week', 'month', 'menage', 'shop', 'budget']) $(`#${name}`).hidden = v !== name;
  const cal = v === 'week' || v === 'month';
  $('#calbar').hidden = !cal;
  $('#fab').hidden = v === 'shop' || v === 'budget';
  for (const t of ['home', 'cal', 'menage', 'shop', 'budget']) {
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
  else if (v === 'menage') renderMenage();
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

// Le ménage d'un jour, résumé en une ligne qui mène à l'onglet Ménage
function choreLine(list, ds) {
  const chores = list.filter(isChore);
  if (!chores.length) return null;
  const done = chores.filter((t) => isDone(t, ds)).length;
  return h('button', { type: 'button', class: 'chore-line', onclick: () => setView('menage') },
    h('span', { text: `Ménage : ${chores.length} tâche${chores.length > 1 ? 's' : ''}${done ? `, ${done} faite${done > 1 ? 's' : ''}` : ''}` }),
    h('span', { 'aria-hidden': 'true', text: '›' }));
}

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
    const list = (byDay.get(ds) || []).filter((t) => !isChore(t));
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
  const selAll = byDay.get(S.selDay) || [];
  const selList = selAll.filter((t) => !isChore(t));
  const detail = h('section', { class: `day mdetail${S.selDay < today ? ' is-past' : ''}` },
    dayHead(`${cap(fWeekday.format(sel))} ${sel.getDate()} ${fMonthOnly.format(sel)}`, S.selDay, false),
    selList.length ? h('ul', { class: 'bullets' }, selList.map((t) => bulletRow(t, S.selDay))) : null,
    choreLine(selAll, S.selDay),
    !selAll.length ? h('p', { class: 'empty-line', text: 'rien de prévu ce jour-là' }) : null);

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
    whoDots(k),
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
  // Filtres retirés : l'agenda montre tout, le ménage est résumé par jour
  S.filter = 'all';
  $('#legend').hidden = true;
  return;
  // eslint-disable-next-line no-unreachable
  const keys = orderedUids();
  if (S.filter !== 'all' && !keys.includes(S.filter)) S.filter = 'all';
  $('#legend').replaceChildren(
    ...[['all', 'Tous'], ...keys.map((k) => [k, nameOf(k)])].map(([k, label]) => h('button', {
      type: 'button', 'aria-pressed': String(S.filter === k),
      onclick: () => { S.filter = k; renderLegend(); renderView(); },
    }, k === 'all' ? h('i', { class: 'dot-p all' }) : h('i', { class: 'dot-p', vars: { '--c': colorOf(k) } }), label)));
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
const DAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
// Répétitions reconnues dans les données (la liste du menu ci-dessus peut en montrer moins)
const KNOWN_FREQS = ['daily', 'every2days', 'weekly', 'biweekly', 'custom', 'monthly', 'bimonthly', 'quarterly'];
function freqOf(t) { return t.repeat && typeof t.repeat === 'object' && KNOWN_FREQS.includes(t.repeat.freq) ? t.repeat.freq : ''; }
// « Jours au choix » : jours de la semaine (0 = dimanche … 6 = samedi), chaque semaine ou une semaine sur deux
function customDays(r) { return Array.isArray(r?.days) ? [...new Set(r.days.filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort() : []; }
function everyOf(r) { return r?.every === 2 ? 2 : 1; }
// Répétition propre (pour les sauvegardes et la restauration) ; null si invalide
function cleanRepeat(r, validUids) {
  if (!r || typeof r !== 'object' || !KNOWN_FREQS.includes(r.freq)) return null;
  if (r.freq !== 'custom') return { freq: r.freq };
  const days = customDays(r);
  if (!days.length) return null;
  const out = { freq: 'custom', days, every: everyOf(r) };
  // Partage selon le jour : qui (uid ou « both ») et durée (1 à 5) pour chaque jour choisi
  const who = {}, dur = {};
  for (const d of days) {
    const w = r.who?.[String(d)];
    if (typeof w === 'string' && w && (!validUids || w === 'both' || validUids.includes(w))) who[String(d)] = w;
    const n = r.dur?.[String(d)];
    if (Number.isInteger(n) && n >= 1 && n <= 5) dur[String(d)] = n;
  }
  if (Object.keys(who).length) out.who = who;
  if (Object.keys(dur).length) out.dur = dur;
  return out;
}
// Tâche « partagée selon le jour » : chaque jour choisi a sa personne
function isSplit(t) { return freqOf(t) === 'custom' && !!t.repeat?.who && Object.keys(t.repeat.who).length > 0; }
function dayWhoOf(t, ds) { return isSplit(t) ? t.repeat.who[String(parseYmd(ds).getDay())] : undefined; }
// Numéro de semaine (lundi → dimanche) et de mois depuis une date de départ
function weekIndex(start, d) { return Math.floor(Math.round((mondayOf(d) - mondayOf(start)) / 86400000) / 7); }
function monthIndex(start, d) { return (d.getFullYear() - start.getFullYear()) * 12 + d.getMonth() - start.getMonth(); }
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
function matchesRepeat(freq, start, d, rep) {
  const diffDays = Math.round((d - start) / 86400000);
  if (diffDays < 0) return false;
  switch (freq) {
    case 'daily': return true;
    case 'every2days': return diffDays % 2 === 0;
    case 'custom': return customDays(rep).includes(d.getDay()) && weekIndex(start, d) % everyOf(rep) === 0;
    case 'bimonthly': return monthIndex(start, d) % 2 === 0 && sameNth(d, start);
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
function repeatLabel(freq, dateStr, rep) {
  if (!freq) return '';
  if (freq === 'custom') {
    const names = customDays(rep).sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((x) => DAY_NAMES[x]);
    return `${everyOf(rep) === 2 ? 'Une semaine sur deux' : 'Chaque semaine'} : ${names.join(', ')}`;
  }
  const d = parseYmd(dateStr);
  const wd = fWeekday.format(d);
  const nth = ORD[nthOf(d) - 1];
  switch (freq) {
    case 'daily': return 'Tous les jours';
    case 'every2days': return 'Tous les 2 jours';
    case 'bimonthly': return `Le ${nth} ${wd} du mois, tous les 2 mois`;
    case 'weekly': return `Tous les ${wd}s`;
    case 'biweekly': return `Un ${wd} sur deux`;
    case 'monthly': return `Le ${nth} ${wd} de chaque mois`;
    case 'quarterly': return `Le ${nth} ${wd} du mois, tous les 3 mois`;
    default: return '';
  }
}

// Jours prévus d'une tâche entre deux dates (incluses), avant les reports
function plannedDays(t, from, to) {
  const freq = freqOf(t);
  if (!freq) return t.date >= from && t.date <= to ? [t.date] : [];
  const start = parseYmd(t.date);
  const out = [];
  let d = parseYmd(from > t.date ? from : t.date);
  const end = parseYmd(untilOf(t) && untilOf(t) < to ? untilOf(t) : to);
  for (let i = 0; d <= end && i < 800; i++, d = addDays(d, 1)) {
    if (matchesRepeat(freq, start, d, t.repeat)) out.push(ymd(d));
  }
  return out;
}
// Jours où une tâche apparaît, reports compris : une occurrence reportée quitte son jour prévu
// et apparaît au nouveau jour. Rien n'est jamais copié : pas de doublon possible au rechargement.
function occurrences(t, from, to) {
  // En pause ou à attribuer : plus rien de prévu, seuls les jours déjà faits restent visibles
  if (t.paused || t.free) return plannedDays(t, from, to).filter((d) => isDone(t, d));
  const base = plannedDays(t, from, to);
  const mv = movesOf(t);
  const keys = Object.keys(mv);
  if (!keys.length) return base;
  const out = new Set(base.filter((d) => !(d in mv)));
  for (const o of keys) if (mv[o] >= from && mv[o] <= to && plannedDays(t, o, o).length) out.add(mv[o]);
  return [...out].sort();
}

// ---------- Fondations du module ménage ----------
// Champs facultatifs d'une tâche (une tâche sans eux se comporte comme avant) :
//  endTime  heure de fin 'HH:MM'          room      pièce (texte libre)
//  priority 'low' | 'normal' | 'high'      effort    points de charge de travail, de 1 à 5
//  who      { 'jour': uid | 'both' } : responsable changé pour une seule occurrence (prioritaire sur la rotation)
//  dueDays  jours de marge avant « en retard »
//  rotate   true = alterne entre les deux personnes (par semaine, ou par mois pour les répétitions mensuelles)
//  moves    { 'jour prévu': 'nouveau jour' } : report d'une seule occurrence
const PRIORITIES = [['low', 'Basse'], ['normal', 'Normale'], ['high', 'Haute']];
function effortOf(t) { return Number.isInteger(t.effort) && t.effort >= 1 && t.effort <= 5 ? t.effort : 1; }
function whoOf(t) {
  const out = {};
  if (t.who && typeof t.who === 'object') for (const [d, u] of Object.entries(t.who)) if (DAY_RE.test(d) && typeof u === 'string' && u) out[d] = u;
  return out;
}
function priorityOf(t) { return ['low', 'high'].includes(t.priority) ? t.priority : 'normal'; }
function dueDaysOf(t) { return Number.isInteger(t.dueDays) && t.dueDays >= 0 && t.dueDays <= 60 ? t.dueDays : 0; }
function endTimeOf(t) { return typeof t.endTime === 'string' && /^\d{2}:\d{2}$/.test(t.endTime) ? t.endTime : ''; }
function roomOf(t) { return typeof t.room === 'string' ? t.room.trim() : ''; }
//  until    dernier jour d'une tâche répétée (quand on change sa fréquence ou qu'on la retire)
function untilOf(t) { return typeof t.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.until) ? t.until : ''; }
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function movesOf(t) {
  const out = {};
  if (t.moves && typeof t.moves === 'object') for (const [o, n] of Object.entries(t.moves)) if (DAY_RE.test(o) && DAY_RE.test(n) && o !== n) out[o] = n;
  return out;
}
// Jour prévu d'une occurrence affichée (différent si elle a été reportée)
function plannedOf(t, ds) {
  const mv = movesOf(t);
  if (ds in mv) return null; // ce jour-là a été reporté ailleurs
  return Object.keys(mv).find((o) => mv[o] === ds) || ds;
}
// Qui s'en occupe ce jour-là (rotation comprise)
function assigneeOn(t, ds) {
  const manual = whoOf(t)[ds];
  if (manual === 'both' || orderedUids().includes(manual)) return manual;
  const byDay = dayWhoOf(t, plannedOf(t, ds) || ds);
  if (byDay === 'both' || orderedUids().includes(byDay)) return byDay;
  if (!t.rotate || t.assignee === 'both') return t.assignee;
  const [a, b] = orderedUids();
  if (!b || (t.assignee !== a && t.assignee !== b)) return t.assignee;
  const start = parseYmd(t.date);
  const d = parseYmd(plannedOf(t, ds) || ds);
  const freq = freqOf(t);
  let n;
  if (freq === 'monthly') n = monthIndex(start, d);
  else if (freq === 'bimonthly') n = Math.floor(monthIndex(start, d) / 2);
  else if (freq === 'quarterly') n = Math.floor(monthIndex(start, d) / 3);
  else if (freq === 'biweekly' || (freq === 'custom' && everyOf(t.repeat) === 2)) n = Math.floor(weekIndex(start, d) / 2);
  else n = weekIndex(start, d);
  return n % 2 === 0 ? t.assignee : (t.assignee === a ? b : a);
}
// État d'une occurrence : fait, en retard, reporté (à faire) ou à faire
function statusOf(t, ds, today = ymd(new Date())) {
  if (isDone(t, ds)) return 'done';
  if (ymd(addDays(parseYmd(ds), dueDaysOf(t))) < today) return 'late';
  if (plannedOf(t, ds) !== ds) return 'moved';
  return 'todo';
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
    const all = byDay.get(ds) || [];
    const list = all.filter((t) => !isChore(t));
    days.push(h('section', { class: `day${ds === today ? ' is-today' : ''}${ds < today ? ' is-past' : ''}` },
      dayHead(`${cap(fWeekday.format(date))} ${date.getDate()}`, ds, ds === today),
      list.length ? h('ul', { class: 'bullets' }, list.map((t) => bulletRow(t, ds))) : null,
      choreLine(all, ds),
      !list.length && !all.length ? h('p', { class: 'empty-line', text: 'rien de prévu' }) : null));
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
  if (assignee === 'both') return h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i', { class: 'dot-p both' }));
  return h('span', { class: 'dots', 'aria-hidden': 'true' }, h('i', { class: 'dot-p', vars: { '--c': colorOf(assignee) } }));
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

// Petite ligne sous le titre : catégorie, répétition, jour, retard (séparés par des virgules)
function rowMeta(t, opts = {}) {
  const parts = [];
  if (!opts.noCat) parts.push(h('span', { class: 'cat', vars: { '--cc': `var(--c-${catOf(t)})` }, text: catLabel(catOf(t)) }));
  if (freqOf(t) && !opts.noFreq) parts.push(repeatLabel(freqOf(t), t.date, t.repeat).toLowerCase());
  if (opts.when) parts.push(opts.when);
  if (opts.late) parts.push(h('span', { class: 'late', text: opts.late }));
  const out = [];
  parts.forEach((x, i) => { if (i) out.push(', '); out.push(x); });
  if (typeof out[0] === 'string') out[0] = cap(out[0]);
  else if (out[0]?.classList?.contains('late')) out[0].textContent = cap(out[0].textContent);
  return parts.length ? h('span', { class: 'row-meta' }, ...out) : null;
}

// Une ligne à cocher (accueil). opts.late : « pas fait mardi » pour ce qui est en retard
function taskRow(t, ds, opts = {}) {
  const who = opts.who || t.assignee;
  const done = isDone(t, ds);
  const other = isPrivate(t) && t.assignee !== S.uid;
  const title = titleOf(t);
  const comment = commentOf(t);
  return h('li', { class: `row${done ? ' is-done' : ''}${other ? ' is-private' : ''}` },
    h('button', {
      type: 'button', class: `check${who === 'both' ? ' both' : ''}${done && S.pop === `${t.id}|${ds}` ? ' pop' : ''}`, role: 'checkbox', vars: whoVars(who),
      'aria-checked': String(done), disabled: !canEdit(t),
      'aria-label': `${title} : ${done ? 'fait' : 'à faire'}`,
      onclick: () => {
        const key = `${t.id}|${ds}`;
        if (!done) { S.pop = key; setTimeout(() => { if (S.pop === key) S.pop = null; }, 600); }
        toggleDone(t, ds);
      },
    }),
    h('button', { type: 'button', class: 'row-main', onclick: () => openOrExplain(t) },
      h('span', { class: 'row-title' }, title, isPrivate(t) && !other ? lockIcon() : null),
      rowMeta(t, opts),
      comment ? h('span', { class: 'row-comment', text: comment }) : null),
    timeOf(t) ? h('span', { class: 'row-time', text: timeOf(t) }) : null,
    opts.noDots ? null : whoDots(who));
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
  // On garde qui l'a fait, quand, et à qui c'était attribué ce jour-là
  const value = done ? deleteField() : { by: S.uid, at: Date.now(), for: assigneeOn(t, ds) };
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
  renderCats(t ? catOf(t) : 'rdv');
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
  // Les options rares restent repliées, sauf si cette entrée en utilise déjà
  const usesMore = !!t && (!!freqOf(t) || hasComment || catOf(t) !== 'rdv');
  $('#task-more').hidden = !usesMore;
  $('#task-more-toggle').hidden = usesMore;
  $('#task-shortcuts').hidden = true;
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
  const mineOn = (t, ds) => { const w = assigneeOn(t, ds); return w === S.uid || w === 'both'; };

  // --- Pour moi : ce qui est en retard, puis aujourd'hui ---
  const todayList = (tasksByDay(today, today).get(today) || []).filter((t) => mineOn(t, today));
  const yesterday = ymd(addDays(now, -1));
  const overdue = [];
  const lastMissed = new Map();
  const past = tasksByDay(ymd(addDays(now, -14)), yesterday);
  for (const [ds, list] of [...past.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const t of list) {
      if (!mineOn(t, ds) || isDone(t, ds) || !canEdit(t)) continue;
      if (statusOf(t, ds, today) !== 'late') continue;
      const freq = freqOf(t);
      if (!freq) overdue.push([t, ds]);
      // Ce qui se répète : seulement le dernier oubli, et pas le quotidien (ça revient demain)
      else if (freq !== 'daily') lastMissed.set(t.id, [t, ds]);
    }
  }
  const todayIds = new Set(todayList.map((t) => t.id));
  for (const [id, pair] of lastMissed) if (!todayIds.has(id)) overdue.push(pair);
  overdue.sort((a, b) => (a[1] < b[1] ? -1 : 1));
  const lateText = (ds) => (ds === yesterday ? 'en retard depuis hier' : `en retard depuis ${fWeekday.format(parseYmd(ds))}`);

  const todo = todayList.filter((t) => !isDone(t, today));
  const done = todayList.filter((t) => isDone(t, today));
  const left = todo.length + overdue.length;
  const next = todo.find((t) => timeOf(t));
  const hello = me?.name ? `Bonjour ${me.name}.` : 'Bonjour.';
  let lead;
  if (!todayList.length && !overdue.length) lead = `${hello} Rien de prévu pour toi aujourd'hui.`;
  else if (!left) lead = `${hello} Tout est fait pour aujourd'hui.`;
  else lead = `${hello} Il te reste ${left} chose${left > 1 ? 's' : ''}${overdue.length ? `, dont ${overdue.length} en retard` : ''}.${next ? ` Prochain : ${titleOf(next)} à ${timeOf(next)}.` : ''}`;

  const meta = (t, ds) => (isChore(t) ? { noCat: true, noFreq: true, when: [roomOf(t), fmtMin(minutesOf(t, ds))].filter(Boolean).join(', ') } : { noFreq: true });
  const rows = [
    ...overdue.map(([t, ds]) => taskRow(t, ds, { ...meta(t, ds), who: assigneeOn(t, ds), noDots: true, when: '', late: lateText(ds) })),
    ...todo.map((t) => taskRow(t, today, { ...meta(t, today), who: assigneeOn(t, today), noDots: true })),
    ...done.map((t) => taskRow(t, today, { ...meta(t, today), who: assigneeOn(t, today), noDots: true })),
  ];
  const myBlock = block('Pour toi aujourd\'hui', left ? h('span', { class: 'count', text: `${left} à faire` }) : null,
    rows.length ? h('ul', { class: 'rows' }, rows) : h('p', { class: 'empty', text: 'Rien de prévu. Profite.' }));

  // --- Pour l'autre : juste où il en est ---
  const other = otherUid();
  let otherBlock = null;
  if (other) {
    const list = (tasksByDay(today, today).get(today) || []).filter((t) => assigneeOn(t, today) === other);
    if (list.length) {
      otherBlock = block(`Pour ${nameOf(other)}`, null, h('ul', { class: 'rows' }, list.map((t) => {
        const d = isDone(t, today);
        return h('li', { class: `row simple other-row${d ? ' is-done' : ''}${isPrivate(t) ? ' is-private' : ''}` },
          h('i', { class: 'dot-p', vars: { '--c': colorOf(other) } }),
          h('button', { type: 'button', class: 'row-main', onclick: () => openOrExplain(t) }, h('span', { class: 'row-title', text: titleOf(t) })),
          h('span', { class: `other-state${d ? ' ok' : ''}`, text: timeOf(t) && !d ? timeOf(t) : d ? 'fait' : 'à faire' }));
      })));
    }
  }

  // --- Liste de courses, d'un coup d'œil ---
  const items = [...S.shopping.values()].filter((it) => !it.done && !it.deleted);
  const shopCard = h('button', { type: 'button', class: 'home-card', onclick: () => setView('shop') },
    h('span', { class: 'home-card-label', text: 'Liste de courses' }),
    h('b', { text: items.length ? `${items.length} article${items.length > 1 ? 's' : ''}` : 'Rien à acheter' }),
    items.length ? h('small', { text: items.slice(0, 3).map((it) => it.text).join(', ') + (items.length > 3 ? '…' : '') }) : null);

  // --- À retenir : les rappels à cocher ---
  const notes = [...S.notes.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const reminders = notes.filter((n) => n.kind === 'reminder');
  const open = reminders.filter((n) => !n.done);
  const doneR = reminders.filter((n) => n.done);
  const shared = notes.filter((n) => n.kind === 'note').reverse();
  const remRow = (n) => h('li', { class: `row simple${n.done ? ' is-done' : ''}` },
    h('button', {
      type: 'button', class: 'check', role: 'checkbox', 'aria-checked': String(!!n.done),
      'aria-label': `${n.text} : ${n.done ? 'fait' : 'à faire'}`,
      onclick: () => updateNote(n, { done: !n.done }),
    }),
    h('button', { type: 'button', class: 'note-text', onclick: () => openNote(n), text: n.text }));
  // --- Codes et notes : digicodes, mots de passe partagés, infos utiles ---
  const copy = async (n) => {
    try { await navigator.clipboard.writeText(n.text); toast('Copié'); } catch { openNote(n); }
  };
  const notesBlock = block('Codes et notes',
    h('button', { type: 'button', class: 'link-btn', onclick: () => openNote(null), text: '+ Ajouter' }),
    shared.length ? h('ul', { class: 'notes' }, shared.map((n) => h('li', { class: 'note-line' },
      h('button', { type: 'button', class: 'note', onclick: () => openNote(n) },
        h('span', { class: 'note-body', text: n.text }),
        h('span', { class: 'note-meta', text: `${nameOf(n.createdBy)}, ${fDayMonth.format(new Date(n.createdAt || Date.now()))}` })),
      h('button', { type: 'button', class: 'icon-btn small note-copy', 'aria-label': `Copier : ${n.text.slice(0, 40)}`, onclick: () => copy(n) }, copyIcon()))))
      : h('p', { class: 'empty', text: 'Code de l\'immeuble, Netflix, wifi… pour ne plus les chercher.' }));
  const keepBlock = block('À retenir',
    doneR.length ? h('button', { type: 'button', class: 'link-btn', onclick: clearDoneReminders, text: 'Effacer les faits' }) : null,
    open.length || doneR.length ? h('ul', { class: 'rows' }, [...open.map(remRow), ...doneR.map(remRow)]) : null,
    h('form', { class: 'quick-add', onsubmit: (e) => {
      e.preventDefault();
      const input = e.target.querySelector('input');
      const text = input.value.trim();
      if (!text) return;
      createNote('reminder', text);
      input.value = '';
    } },
    h('input', { type: 'text', maxlength: 200, placeholder: 'Un rappel, à cocher une fois fait…', 'aria-label': 'Ajouter un rappel', enterkeyhint: 'done' }),
    h('button', { type: 'submit', class: 'icon-btn', 'aria-label': 'Ajouter' }, plusIcon())));

  $('#home').replaceChildren(
    h('div', { class: 'home-head' }, h('h1', { class: 'hh-day', text: cap(fLongDay.format(now)) })),
    h('p', { class: 'greet', text: lead }),
    myBlock, otherBlock, shopCard, keepBlock, notesBlock,
  );
}

function copyIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', '18'); svg.setAttribute('height', '18'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', 'M9 9h10v11H9zM5 15V4h10');
  p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.6'); p.setAttribute('stroke-linejoin', 'round');
  svg.append(p);
  return svg;
}

// ---------- Le bouton + de l'accueil : choisir quoi ajouter ----------
function openAdd() { $('#add-sheet').showModal(); }
function addChoice(kind) {
  $('#add-sheet').close();
  if (kind === 'chore') openChore(null);
  else if (kind === 'event') openTask(null, ymd(new Date()));
  else if (kind === 'note') openNote(null);
  else if (kind === 'course') { setView('shop'); setTimeout(() => $('#shop .quick-add input')?.focus(), 80); }
  else if (kind === 'spend') {
    setView('budget');
    setTimeout(() => { const f = $('#budget .money-add input'); f?.scrollIntoView({ block: 'center' }); f?.focus(); }, 120);
  }
}

// =====================================================================
//  Ménage : « Semaine » (où on en est), « Tableau » (qui fait quoi), « Historique ».
//  Ce ne sont que des vues des tâches de la catégorie Ménage : mêmes données
//  que le calendrier, rien n'est copié.
// =====================================================================
const ROOMS = ['Cuisine', 'Salon', 'Chambre', 'Salle de bain', 'Toilettes', 'Entrée', 'Linge', 'Entretien général', 'Courses'];
const isChore = (t) => catOf(t) === 'menage';
const fDayNum = (ds) => { const d = parseYmd(ds); return `${fWeekday.format(d)} ${d.getDate()}`; };
// Durée estimée : rangée dans « effort » (1 à 5), affichée en minutes
const DURATIONS = [10, 20, 30, 45, 60];
function minutesOf(t, ds) {
  const n = ds && isSplit(t) ? t.repeat.dur?.[String(parseYmd(ds).getDay())] : null;
  return DURATIONS[(Number.isInteger(n) && n >= 1 && n <= 5 ? n : effortOf(t)) - 1];
}
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}` : `${m} min`);
const durLabel = (n) => fmtMin(DURATIONS[(n || 1) - 1]);
const durOptions = () => DURATIONS.map((m, i) => ({ v: String(i + 1), label: fmtMin(m) }));
const whoName = (k) => (k === 'both' ? 'Ensemble' : nameOf(k));
const initialOf = (k) => (k === 'both' ? orderedUids().map((u) => (nameOf(u) || '?')[0].toUpperCase()).join('+') : (nameOf(k) || '?')[0].toUpperCase());

function choreWeek() { return mondayOf(new Date()); }
// Les occurrences de ménage entre deux dates : [{ t, ds, who }]
function choreItems(from, to) {
  const out = [];
  for (const [ds, list] of tasksByDay(from, to)) for (const t of list) if (isChore(t)) out.push({ t, ds, who: assigneeOn(t, ds) });
  return out.sort((a, b) => (a.ds < b.ds ? -1 : a.ds > b.ds ? 1 : byTime(a.t, b.t)));
}

function renderMenage() {
  let sub = S.choreView || 'week';
  if (!['week', 'table', 'history'].includes(sub)) sub = 'week';
  const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Affichage' },
    [['week', 'Cette semaine'], ['table', 'Qui fait quoi']].map(([v, label]) => h('button', {
      type: 'button', 'aria-pressed': String(sub === v || (v === 'week' && sub === 'history')), onclick: () => { S.choreView = v; renderMenage(); }, text: label,
    })));
  const body = sub === 'table' ? tableView() : sub === 'history' ? historyView() : weekView();
  $('#menage').replaceChildren(...[pageTitle('Ménage'), seg, ...body].filter(Boolean));
}

// ---------- Cette semaine : où on en est, et ce qu'il reste ----------
function weekView() {
  const now = new Date();
  const today = ymd(now);
  const monday = mondayOf(now);
  const sunday = addDays(monday, 6);
  const items = choreItems(ymd(monday), ymd(sunday));
  const isD = (x) => isDone(x.t, x.ds);
  const done = items.filter(isD);
  const left = items.length - done.length;
  const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
  const lead = !items.length ? 'Rien de prévu cette semaine.'
    : !left ? `Tout est fait : ${plural(items.length, 'tâche')} cette semaine.`
      : `${plural(done.length, 'tâche')} sur ${items.length}, il en reste ${left}.`;
  // Une case par tâche : les faites d'abord, à la couleur de qui les a faites
  const doer = (x) => { const c = x.t.completions?.[x.ds]; return x.who === 'both' || c?.for === 'both' ? 'both' : (c?.by || x.who); };
  const segs = [...done.map((x) => doer(x)), ...Array(left).fill(null)];
  const people = [...orderedUids(), 'both'].map((k) => {
    const mine = items.filter((x) => x.who === k);
    return { k, total: mine.length, done: mine.filter(isD).length };
  }).filter((p) => p.total);
  const card = h('section', { class: 'wk-card' },
    h('p', { class: 'wk-lead', text: lead }),
    items.length ? h('div', { class: 'wk-segs', 'aria-hidden': 'true' }, segs.map((k) => h('span', { class: k ? 'on' : null, vars: k && k !== 'both' ? { '--c': colorOf(k) } : {} }))) : null,
    people.length ? h('div', { class: 'wk-legend' }, people.map((p) => h('span', {}, whoDots(p.k), `${p.k === 'both' ? 'À deux' : nameOf(p.k)} ${p.done} / ${p.total}`))) : null);

  // Il reste : les retards (depuis deux semaines) puis la semaine, dans l'ordre
  const lateMap = new Map();
  for (const x of choreItems(ymd(addDays(monday, -14)), ymd(addDays(now, -1)))) {
    if (canEdit(x.t) && statusOf(x.t, x.ds, today) === 'late') lateMap.set(x.t.id, x);
  }
  const late = [...lateMap.values()];
  const lateKeys = new Set(late.map((x) => `${x.t.id}|${x.ds}`));
  const rest = items.filter((x) => !isD(x) && !lateKeys.has(`${x.t.id}|${x.ds}`) && x.ds >= today);
  const whoTxt = (x) => (x.who === 'both' ? 'à deux' : nameOf(x.who));
  const dayTxt = (ds) => (ds === today ? 'Aujourd\'hui' : cap(fWeekday.format(parseYmd(ds))));
  const rows = [
    ...late.map((x) => taskRow(x.t, x.ds, { who: x.who, noCat: true, noFreq: true, noDots: true, late: `En retard, prévu ${fWeekday.format(parseYmd(x.ds))}, ${whoTxt(x)}` })),
    ...rest.map((x) => taskRow(x.t, x.ds, { who: x.who, noCat: true, noFreq: true, noDots: true, when: `${dayTxt(x.ds)}, ${whoTxt(x)}` })),
  ];
  const key = `menage-done-${ymd(monday)}`;
  const open = S.showDone.has(key);
  const doneList = items.filter(isD).sort((a, b) => (a.ds < b.ds ? 1 : -1));
  return [card,
    h('section', { class: 'block' },
      h('div', { class: 'block-head' }, h('h2', { class: 'label', text: 'Il reste' }), rows.length ? h('span', { class: 'count', text: String(rows.length) }) : null),
      h('div', { class: 'block-body' },
        rows.length ? h('ul', { class: 'rows' }, rows) : h('p', { class: 'empty', text: items.length ? 'Tout est fait cette semaine.' : 'Remplissez « Qui fait quoi » pour commencer.' }),
        doneList.length ? h('button', {
          type: 'button', class: 'done-toggle', 'aria-expanded': String(open),
          onclick: () => { if (open) S.showDone.delete(key); else S.showDone.add(key); renderMenage(); },
          text: open ? 'Masquer ce qui est fait' : `Afficher ce qui est fait (${doneList.length})`,
        }) : null,
        doneList.length && open ? h('ul', { class: 'rows' }, doneList.map((x) => taskRow(x.t, x.ds, { who: x.who, noCat: true, noFreq: true, noDots: true, when: `${dayTxt(x.ds)}, ${whoTxt(x)}` }))) : null)),
    h('button', { type: 'button', class: 'tb-add hist-link', onclick: () => { S.choreView = 'history'; renderMenage(); } },
      h('b', { text: 'Voir ce qui a été fait' }), h('small', { text: 'Historique et répartition du mois' })),
  ];
}

// ---------- Tableau : une ligne par tâche, une colonne par personne ----------
function tableView() {
  const today = ymd(new Date());
  const tasks = [...S.tasks.values()].filter((t) => isChore(t) && canEdit(t)
    && (!untilOf(t) || untilOf(t) >= today) && (freqOf(t) || t.date >= today));
  const keys = [...orderedUids(), 'both'];
  const groups = new Map([...ROOMS, ''].map((r) => [r, []]));
  for (const t of tasks) {
    const r = roomOf(t);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(t);
  }
  const head = h('div', { class: 'tb-head' }, h('span', { text: 'Tâche' }),
    keys.map((k) => h('span', {}, whoDots(k), whoName(k))));
  const rowOf = (t) => {
    const off = !!t.paused;
    const free = !!t.free;
    const split = isSplit(t);
    const bits = split
      ? [`${everyOf(t.repeat) === 2 ? 'Une semaine sur deux : ' : ''}${DAY_ORDER.filter((d) => customDays(t.repeat).includes(d))
        .map((d) => `${DAY_NAMES[d]} ${whoName(t.repeat.who[String(d)] || t.assignee)} ${durLabel(t.repeat.dur?.[String(d)] || effortOf(t))}`).join(', ')}`]
      : [freqOf(t) ? repeatLabel(freqOf(t), t.date, t.repeat) : `Le ${fDayNum(t.date)}`, fmtMin(minutesOf(t))];
    // Jours de chacun (tâche partagée) : lettres sous l'initiale
    const daysOf = (k) => (split ? DAY_ORDER.filter((d) => customDays(t.repeat).includes(d) && (t.repeat.who[String(d)] || t.assignee) === k).map((d) => WEEKDAY_LETTERS[(d + 6) % 7]).join('') : '');
    if (t.rotate && !free) bits.push('chacun son tour');
    if (off) bits.push('en pause');
    else if (free) bits.push('à attribuer');
    return h('div', { class: `tb-row${off ? ' is-off' : ''}${free ? ' is-free' : ''}` },
      h('button', { type: 'button', class: 'tb-name', onclick: () => openChore(t) }, h('b', { text: titleOf(t) }), h('small', { text: bits.join(', ') })),
      keys.map((k) => {
        const on = !free && (split ? !!daysOf(k) : t.assignee === k);
        return h('button', {
          type: 'button', class: `tb-cell${on ? ' on' : ''}${on && split ? ' split' : ''}`, 'aria-pressed': String(on),
          'aria-label': `${titleOf(t)} : ${whoName(k)}${on ? (split ? `, le ${daysOf(k)}. Toucher pour modifier` : ', attribuée. Un toucher pour modifier, deux pour retirer') : ''}`,
          vars: on && k !== 'both' ? { '--c': colorOf(k) } : {},
          onclick: () => cellTap(t, k, on),
        }, on ? initialOf(k) : '', on && split ? h('small', { text: daysOf(k) }) : null);
      }));
  };
  const out = [
    h('p', { class: 'tb-hint', text: 'Touchez une case pour dire qui s\'en occupe. Deux fois pour la vider.' }),
    head,
    ...[...groups.entries()].filter(([, list]) => list.length).map(([r, list]) => h('section', { class: 'tb-group' },
      h('h2', { class: 'tb-room', text: r || 'Sans pièce' }),
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).map(rowOf))),
    h('button', { type: 'button', class: 'tb-add', onclick: () => openChore(null), text: '+ Ajouter une tâche' }),
  ];
  // Tableau vide ou presque : proposer les tâches de départ en tête
  if (tasks.length < 8) out.splice(1, 0, h('button', { type: 'button', class: 'tb-add tb-starter', onclick: addStarterChores },
    h('b', { text: 'Remplir avec les tâches de départ' }), h('small', { text: 'Une vingtaine de tâches courantes, déjà réglées. Il ne reste qu\'à les attribuer.' })));
  else out.push(h('div', { class: 'plan-tools' }, h('button', { type: 'button', class: 'link-btn', onclick: addStarterChores, text: 'Ajouter les tâches de départ manquantes' })));
  // Temps prévu cette semaine pour chacun
  const monday = mondayOf(new Date());
  const items = choreItems(ymd(monday), ymd(addDays(monday, 6)));
  const per = keys.map((k) => [k, items.filter((x) => x.who === k).reduce((a, x) => a + minutesOf(x.t, x.ds), 0)]).filter(([, m]) => m);
  if (per.length) out.push(h('p', { class: 'tb-foot', text: `Cette semaine : ${per.map(([k, m]) => `${whoName(k)} ${fmtMin(m)}`).join(', ')}` }));
  out.push(h('div', { class: 'plan-tools' }, h('button', { type: 'button', class: 'link-btn', onclick: openLibrary, text: 'Gérer la bibliothèque de tâches' })));
  return out;
}

// Tâches de départ : un appartement type, à attribuer ensuite d'un toucher dans le tableau.
// [nom, pièce, durée (1 = 10 min … 5 = 1 h), fréquence]. Jours : 0 = dimanche … 6 = samedi.
const STARTER_CHORES = [
  ['Faire la vaisselle', 'Cuisine', 1, { freq: 'daily' }],
  ['Nettoyer les plans de travail', 'Cuisine', 1, { freq: 'custom', days: [1, 3, 5], every: 1 }],
  ['Nettoyer les plaques', 'Cuisine', 2, { freq: 'custom', days: [6], every: 1 }],
  ['Nettoyer le micro-ondes', 'Cuisine', 2, { freq: 'custom', days: [6], every: 2 }],
  ['Nettoyer le réfrigérateur', 'Cuisine', 3, { freq: 'monthly' }],
  ['Nettoyer le four', 'Cuisine', 4, { freq: 'quarterly' }],
  ['Passer l\'aspirateur', 'Salon', 2, { freq: 'custom', days: [1, 4], every: 1 }],
  ['Passer la serpillière', 'Salon', 2, { freq: 'custom', days: [6], every: 1 }],
  ['Faire les poussières', 'Salon', 2, { freq: 'custom', days: [0], every: 1 }],
  ['Nettoyer les vitres', 'Salon', 3, { freq: 'bimonthly' }],
  ['Changer les draps', 'Chambre', 2, { freq: 'custom', days: [0], every: 2 }],
  ['Nettoyer la douche', 'Salle de bain', 2, { freq: 'custom', days: [6], every: 1 }],
  ['Nettoyer le lavabo et les miroirs', 'Salle de bain', 1, { freq: 'custom', days: [3], every: 1 }],
  ['Nettoyer les toilettes', 'Toilettes', 1, { freq: 'custom', days: [3, 6], every: 1 }],
  ['Ranger l\'entrée', 'Entrée', 1, { freq: 'custom', days: [0], every: 1 }],
  ['Faire une lessive', 'Linge', 1, { freq: 'custom', days: [1, 4], every: 1 }],
  ['Étendre le linge', 'Linge', 1, { freq: 'custom', days: [1, 4], every: 1 }],
  ['Plier et ranger le linge', 'Linge', 1, { freq: 'custom', days: [2, 5], every: 1 }],
  ['Sortir les poubelles', 'Entretien général', 1, { freq: 'custom', days: [0, 2, 4], every: 1 }],
  ['Nettoyer les filtres des appareils', 'Entretien général', 2, { freq: 'quarterly' }],
  ['Faire les courses', 'Courses', 3, { freq: 'custom', days: [6], every: 1 }],
];
async function addStarterChores() {
  const today = ymd(new Date());
  const have = new Set([...S.tasks.values()].filter((t) => isChore(t) && (!untilOf(t) || untilOf(t) >= today)).map((t) => titleOf(t).toLocaleLowerCase('fr')));
  const todo = STARTER_CHORES.filter(([n]) => !have.has(n.toLocaleLowerCase('fr')));
  if (!todo.length) { toast('Toutes les tâches de départ sont déjà là'); return; }
  const ok = await confirmDialog(`Ajouter ${todo.length} tâches de ménage ?`,
    'Aspirateur, vaisselle, salle de bain, linge, poubelles… avec une fréquence et une durée déjà réglées. Elles arrivent « à attribuer » : touchez ensuite une case pour dire qui s\'en occupe. Tout reste modifiable.',
    'Ajouter');
  if (!ok) return;
  const b = writeBatch(db);
  const stamp = { updatedAt: serverTimestamp(), updatedBy: S.uid };
  const now = Date.now();
  todo.forEach(([title, room, effort, repeat], i) => {
    b.set(doc(collection(db, 'tasks')), {
      title, category: 'menage', assignee: S.uid, free: true, room, effort, rotate: false,
      date: today, repeat, time: '', comment: '', private: false, completions: {}, deleted: false,
      createdBy: S.uid, createdAt: now + i, ...stamp, v: DATA_VERSION,
    });
  });
  try {
    await track(b.commit());
    toast(`${todo.length} tâches ajoutées. Touchez une case pour les attribuer.`);
  } catch (e) {
    toast('Ajout refusé. Vérifiez que les nouvelles règles de sécurité sont bien publiées dans Firebase.');
  }
}

// Case vide : attribuer. Case colorée : un toucher ouvre la fiche, deux touchers rapides retirent l'attribution.
function cellTap(t, k, on) {
  const stamp = { updatedAt: serverTimestamp(), updatedBy: S.uid };
  if (t.paused || isSplit(t)) { openChore(t); return; }
  if (!on) {
    clearTimeout(S.tap?.timer);
    S.tap = null;
    track(updateDoc(doc(db, 'tasks', t.id), { assignee: k, free: deleteField(), ...(k === 'both' ? { rotate: false } : {}), ...stamp }));
    return;
  }
  const key = `${t.id}|${k}`;
  const now = Date.now();
  if (S.tap && S.tap.key === key && now - S.tap.at < 380) {
    clearTimeout(S.tap.timer);
    S.tap = null;
    track(updateDoc(doc(db, 'tasks', t.id), { free: true, ...stamp }));
    toast(`« ${titleOf(t)} » est à attribuer`, { label: 'Annuler', run: () => track(updateDoc(doc(db, 'tasks', t.id), { free: deleteField(), ...stamp })) });
    return;
  }
  clearTimeout(S.tap?.timer);
  S.tap = { key, at: now, timer: setTimeout(() => { S.tap = null; openChore(t); }, 380) };
}

// ---------- Historique : ce qui a été fait, par qui, quand ----------
function historyView() {
  const now = new Date();
  const today = ymd(now);
  if (!S.histMonth) S.histMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const m0 = S.histMonth;
  const m1 = new Date(m0.getFullYear(), m0.getMonth() + 1, 0);
  const from = ymd(m0);
  const to = ymd(m1) < today ? ymd(m1) : today;
  const isNowMonth = m0.getFullYear() === now.getFullYear() && m0.getMonth() === now.getMonth();
  const keys = [...orderedUids(), 'both'];
  const fTime = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' });

  // Toutes les lignes du mois : ce qui a été fait, et ce qui était prévu mais pas fait
  const rows = [];
  for (const t of S.tasks.values()) {
    if (!isChore(t) || !canEdit(t)) continue;
    for (const [ds, c] of Object.entries(t.completions || {})) {
      if (ds < from || ds > ymd(m1) || !c) continue;
      const planned = c.for || assigneeOn(t, ds);
      const doer = planned === 'both' ? 'both' : (c.by || planned);
      rows.push({ t, ds, done: true, c, planned, doer });
    }
    if (from <= to) {
      for (const ds of occurrences(t, from, to)) {
        if (ds >= today || isDone(t, ds)) continue;
        const planned = assigneeOn(t, ds);
        rows.push({ t, ds, done: false, planned, doer: planned });
      }
    }
  }
  const who = S.histWho || 'all';
  const room = S.histRoom || '';
  const shown = rows.filter((r) => (who === 'all' || r.doer === who) && (!room || roomOf(r.t) === room));

  // Temps de ménage fait, par personne (ensemble à part)
  const sums = keys.map((k) => {
    const mine = shown.filter((r) => r.done && r.doer === k);
    return { k, min: mine.reduce((a, r) => a + minutesOf(r.t, r.ds), 0), n: mine.length };
  });
  const missed = shown.filter((r) => !r.done).length;
  const total = sums.reduce((a, s) => a + s.min, 0);

  const nav = h('div', { class: 'hist-nav' },
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois précédent', onclick: () => { S.histMonth = new Date(m0.getFullYear(), m0.getMonth() - 1, 1); renderMenage(); } }, chevron('M15 5l-7 7 7 7')),
    h('h2', { class: 'period', 'aria-live': 'polite', text: `${cap(fMonthOnly.format(m0))} ${m0.getFullYear()}` }),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois suivant', disabled: isNowMonth, onclick: () => { S.histMonth = new Date(m0.getFullYear(), m0.getMonth() + 1, 1); renderMenage(); } }, chevron('M9 5l7 7-7 7')));
  const rooms = [...new Set([...ROOMS, ...rows.map((r) => roomOf(r.t)).filter(Boolean)])];
  const filters = h('div', { class: 'chips-row' },
    [['all', 'Tout le monde'], ...keys.map((k) => [k, whoName(k)])].map(([v, label]) => h('button', {
      type: 'button', 'aria-pressed': String(who === v), onclick: () => { S.histWho = v; renderMenage(); }, text: label,
    })),
    h('select', { 'aria-label': 'Pièce', onchange: (e) => { S.histRoom = e.target.value; renderMenage(); } },
      h('option', { value: '', text: 'Toutes les pièces', selected: !room }),
      rooms.map((r) => h('option', { value: r, text: r, selected: room === r }))));
  const sum = h('section', { class: 'hist-sum' },
    h('h2', { text: isNowMonth ? 'Temps de ménage ce mois-ci' : 'Temps de ménage ce mois-là' }),
    total ? h('div', { class: 'hist-bar', 'aria-hidden': 'true' }, sums.filter((s) => s.min).map((s) => h('span', { vars: { '--f': String(s.min), ...(s.k === 'both' ? {} : { '--c': colorOf(s.k) }) } }))) : null,
    h('div', { class: 'hist-cols' }, sums.map((s) => h('div', {},
      h('span', { text: whoName(s.k) }), h('b', { text: s.n ? fmtMin(s.min) : '–' }), h('small', { text: `${s.n} tâche${s.n > 1 ? 's' : ''}` })))),
    h('p', { class: 'hist-note', text: `Calculé avec les durées estimées des tâches faites.${missed ? ` ${missed} tâche${missed > 1 ? 's' : ''} prévue${missed > 1 ? 's' : ''} n'${missed > 1 ? 'ont' : 'a'} pas été faite${missed > 1 ? 's' : ''}.` : ''}` }));

  // Détail jour par jour, du plus récent au plus ancien
  const byDay = new Map();
  for (const r of shown.sort((a, b) => (a.ds < b.ds ? 1 : a.ds > b.ds ? -1 : (b.c?.at || 0) - (a.c?.at || 0)))) {
    if (!byDay.has(r.ds)) byDay.set(r.ds, []);
    byDay.get(r.ds).push(r);
  }
  const line = (r) => {
    let text;
    if (r.done) {
      const at = r.c.at ? ` à ${fTime.format(new Date(r.c.at))}` : '';
      if (r.doer === 'both') text = `Fait ensemble${r.c.by ? `, coché par ${nameOf(r.c.by)}` : ''}${at}`;
      else text = `Fait par ${nameOf(r.doer)}${at}${r.planned !== r.doer ? `, prévu ${r.planned === 'both' ? 'ensemble' : `pour ${nameOf(r.planned)}`}` : ''}`;
    } else text = `Pas fait, prévu ${r.planned === 'both' ? 'ensemble' : `pour ${nameOf(r.planned)}`}`;
    return h('li', { class: 'hist-row' },
      r.done ? (r.doer === 'both' ? h('i', { class: 'dot-p both' }) : h('i', { class: 'dot-p', vars: { '--c': colorOf(r.doer) } })) : h('i', { class: 'dot-p miss' }),
      h('div', { class: 'hist-main' }, h('div', { text: titleOf(r.t) }), h('small', { class: r.done ? null : 'late', text })),
      h('span', { class: 'hist-dur', text: fmtMin(minutesOf(r.t, r.ds)) }));
  };
  const days = [...byDay.entries()].map(([ds, list]) => [
    h('h3', { class: 'hist-day', text: ds === today ? 'Aujourd\'hui' : cap(fDayNum(ds)) }),
    h('div', { class: 'block-body' }, h('ul', { class: 'rows' }, list.map(line))),
  ]).flat();
  const back = h('button', { type: 'button', class: 'link-btn hist-back', onclick: () => { S.choreView = 'week'; renderMenage(); }, text: '‹ Retour à la semaine' });
  return [back, nav, filters, sum, ...(days.length ? days : [h('p', { class: 'empty', text: 'Rien à afficher pour ce mois avec ces filtres.' })])];
}

// ---------- Bibliothèque de tâches ----------
// Liste de départ, utilisée tant que vous n'avez rien modifié. p = durée (1 = 10 min … 5 = 1 h).
const DEFAULT_LIBRARY = [
  ['Cuisine', [['Ranger la cuisine', 1], ['Faire la vaisselle', 1], ['Nettoyer les plans de travail', 1], ['Nettoyer l\'évier', 1],
    ['Nettoyer les plaques', 2], ['Nettoyer le micro-ondes', 2], ['Nettoyer le réfrigérateur', 3], ['Nettoyer les placards', 3], ['Nettoyer le four', 4]]],
  ['Toilettes', [['Nettoyer les toilettes', 2], ['Changer le papier et la poubelle', 1]]],
  ['Entrée', [['Ranger l\'entrée', 1], ['Passer l\'aspirateur', 2]]],
  ['Salle de bain', [['Nettoyer le lavabo', 1], ['Nettoyer les miroirs', 1], ['Nettoyer la douche', 2],
    ['Nettoyer la baignoire', 2], ['Nettoyer la salle de bain', 3], ['Nettoyer les joints', 3]]],
  ['Salon', [['Ranger les surfaces', 1], ['Passer l\'aspirateur', 2], ['Passer la serpillière', 2], ['Faire les poussières', 2], ['Nettoyer les vitres', 3]]],
  ['Chambre', [['Faire le lit', 1], ['Faire les poussières', 1], ['Changer les draps', 2], ['Passer l\'aspirateur', 2]]],
  ['Entretien général', [['Sortir les poubelles', 1], ['Nettoyer les filtres des appareils', 2], ['Nettoyer les sols', 3]]],
  ['Linge', [['Faire une lessive', 1], ['Étendre le linge', 1], ['Plier le linge', 1], ['Ranger le linge', 1]]],
  ['Courses', [['Faire la liste de courses', 1], ['Faire les courses', 2]]],
].flatMap(([r, list]) => list.map(([n, p]) => ({ n, r, p })));
const choreRoom = () => { const v = $('#chore-room').dataset.value || ''; return v === '-' ? '' : v; };
function libraryItems() { return S.library || DEFAULT_LIBRARY; }
const sameName = (a, b) => a.trim().toLocaleLowerCase('fr') === b.trim().toLocaleLowerCase('fr');

// Suggestions de la pièce choisie, sous le nom (seulement pour une nouvelle tâche)
function renderChoreSuggest() {
  const box = $('#chore-suggest');
  if (S.editingChore) { box.replaceChildren(); return; }
  // Aucune pièce choisie (« - ») : toute la bibliothèque, et toucher une tâche choisit aussi sa pièce
  const room = $('#chore-room').dataset.value ?? '-';
  const items = libraryItems().filter((x) => (room === '-' ? true : room ? x.r === room : !ROOMS.includes(x.r)));
  box.replaceChildren(...items.map((x) => h('button', {
    type: 'button', 'aria-pressed': 'false', 'data-n': x.n,
    onclick: () => {
      $('#chore-name').value = x.n;
      if (room === '-') renderOpts('#chore-room', [...ROOMS.map((r) => ({ v: r, label: r })), { v: '', label: 'Autre' }],
        ROOMS.includes(x.r) ? x.r : '', () => { renderChoreSuggest(); renderChoreSaveLib(); });
      renderOpts('#chore-points', durOptions(), String(x.p));
      renderChoreSaveLib();
    },
  }, x.n, ' ', h('small', { text: durLabel(x.p) }))));
}
// « Ajouter à la bibliothèque » : seulement pour un nom qui n'y est pas encore
function renderChoreSaveLib() {
  const name = $('#chore-name').value.trim();
  const room = choreRoom();
  const known = libraryItems().some((x) => sameName(x.n, name) && x.r === room);
  $('#chore-savelib-row').hidden = !!S.editingChore || !name || known;
  for (const b of $('#chore-suggest').children) b.setAttribute('aria-pressed', String(sameName(b.dataset.n || '', name)));
}
function saveLibrary(items) {
  S.library = items;
  track(setDoc(doc(db, 'config', 'library'), { items, updatedAt: serverTimestamp(), updatedBy: S.uid }));
}
function openLibrary() {
  S.libEdit = null;
  renderLibrary();
  $('#library-dialog').showModal();
}
function renderLibrary() {
  const items = libraryItems();
  const rooms = [...ROOMS, ...new Set(items.map((x) => x.r).filter((r) => !ROOMS.includes(r)))];
  const edit = S.libEdit;
  $('#library-list').replaceChildren(...rooms.map((r) => {
    const list = items.map((x, i) => [x, i]).filter(([x]) => x.r === r);
    if (!list.length) return null;
    return h('section', {},
      h('h3', { class: 'lib-room', text: r || 'Autre' }),
      h('ul', { class: 'actions-list' }, list.map(([x, i]) => h('li', { class: edit === i ? 'is-editing' : null },
        h('button', { type: 'button', class: 'lib-item-name', onclick: () => { S.libEdit = i; renderLibrary(); $('#library-name').focus(); }, text: x.n }),
        h('span', { class: 'lib-pts', text: durLabel(x.p) }),
        h('button', {
          type: 'button', class: 'icon-btn small', 'aria-label': `Retirer ${x.n} de la bibliothèque`,
          onclick: () => {
            S.libEdit = null;
            saveLibrary(items.filter((_, k) => k !== i));
            renderLibrary();
            toast('Retirée de la bibliothèque', { label: 'Annuler', run: () => { saveLibrary(items); renderLibrary(); } });
          },
        }, svgArrow('del'))))));
  }).filter(Boolean));
  // Formulaire : ajout, ou modification de la tâche touchée
  const cur = edit != null ? items[edit] : null;
  $('#library-form-title').textContent = cur ? 'Modifier la tâche' : 'Nouvelle tâche';
  $('#library-submit').textContent = cur ? 'Enregistrer' : 'Ajouter';
  $('#library-cancel-edit').hidden = !cur;
  $('#library-name').value = cur ? cur.n : '';
  $('#library-room').replaceChildren(...[...ROOMS, ''].map((r) => h('option', { value: r, text: r || 'Autre' })));
  $('#library-room').value = cur ? (ROOMS.includes(cur.r) ? cur.r : '') : ROOMS[0];
  $('#library-points').replaceChildren(...[1, 2, 3, 4, 5].map((n) => h('option', { value: String(n), text: durLabel(n) })));
  $('#library-points').value = String(cur ? cur.p : 1);
  $('#library-error').hidden = true;
}
function saveLibraryItem(e) {
  e.preventDefault();
  const n = $('#library-name').value.trim().slice(0, 80);
  const err = $('#library-error');
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  if (!n) return fail('Écris le nom de la tâche.');
  const item = { n, r: $('#library-room').value, p: Number($('#library-points').value) || 1 };
  const items = [...libraryItems()];
  if (items.some((x, i) => i !== S.libEdit && sameName(x.n, n) && x.r === item.r)) return fail('Cette tâche est déjà dans la bibliothèque pour cette pièce.');
  if (S.libEdit == null && items.length >= 120) return fail('La bibliothèque est pleine (120 tâches). Retires-en une d\'abord.');
  if (S.libEdit != null) items[S.libEdit] = item; else items.push(item);
  S.libEdit = null;
  saveLibrary(items);
  renderLibrary();
}

// ---------- Fiche d'une tâche de ménage ----------
const CHORE_FREQS = [['daily', 'Tous les jours'], ['week', 'Chaque semaine'], ['2weeks', 'Toutes les 2 semaines'], ['monthly', 'Chaque mois'], ['custom', 'Personnalisée']];
const CHORE_SUBS = [['every2days', 'Tous les 2 jours'], ['bimonthly', 'Tous les 2 mois'], ['quarterly', 'Tous les 3 mois'], ['once', 'Une seule fois']];
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // lundi → dimanche
const isWeekly = (f) => f.freq === 'week' || f.freq === '2weeks';
function formOfTask(t) {
  const f = freqOf(t);
  const wd = parseYmd(t.date).getDay();
  if (f === 'weekly') return { freq: 'week', days: [wd], sub: 'every2days' };
  if (f === 'biweekly') return { freq: '2weeks', days: [wd], sub: 'every2days' };
  if (f === 'custom') {
    const split = { who: {}, dur: {} };
    for (const [d, w] of Object.entries(t.repeat.who || {})) split.who[Number(d)] = w;
    for (const [d, n] of Object.entries(t.repeat.dur || {})) split.dur[Number(d)] = n;
    return { freq: everyOf(t.repeat) === 2 ? '2weeks' : 'week', days: customDays(t.repeat), sub: 'every2days', split };
  }
  if (f === 'daily' || f === 'monthly') return { freq: f, days: [wd], sub: 'every2days' };
  return { freq: 'custom', days: [wd], sub: f || 'once' };
}
const schedKey = (f, date) => JSON.stringify(isWeekly(f) ? { f: f.freq, d: [...f.days].sort() }
  : f.freq === 'daily' ? { f: 'daily' } : { f: f.freq, s: f.freq === 'custom' ? f.sub : '', date });

function openChore(t, room) {
  S.editingChore = t;
  const today = ymd(new Date());
  const form = t ? formOfTask(t) : { freq: 'week', days: [new Date().getDay()], sub: 'every2days' };
  S.choreForm = { ...form, split: form.split || { who: {}, dur: {} }, initial: t ? schedKey(form, t.date) : null };
  $('#chore-split').checked = !!form.split && Object.keys(form.split.who).length > 0;
  $('#chore-sheet-title').textContent = t ? 'Modifier la tâche' : 'Nouvelle tâche';
  $('#chore-name').value = t ? titleOf(t) : '';
  const roomOpts = [...ROOMS.map((r) => ({ v: r, label: r })), { v: '', label: 'Autre' }];
  renderOpts('#chore-room', roomOpts, t ? (ROOMS.includes(roomOf(t)) ? roomOf(t) : '') : (room ?? '-'), () => { renderChoreSuggest(); renderChoreSaveLib(); });
  $('#chore-savelib').checked = false;
  renderOpts('#chore-who', [
    ...orderedUids().map((u) => ({ v: u, label: nameOf(u), dots: h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }) })),
    { v: 'both', label: 'Ensemble', dots: h('i', { class: 'dot-p both' }) },
  ], t && !t.free ? t.assignee : (t ? '' : S.uid), updateChoreForm);
  $('#chore-rotate').checked = !!t?.rotate;
  renderOpts('#chore-freq', CHORE_FREQS.map(([v, label]) => ({ v, label })), form.freq, (v) => { S.choreForm.freq = v; updateChoreForm(); });
  $('#chore-sub').replaceChildren(...CHORE_SUBS.map(([v, label]) => h('option', { value: v, text: label })));
  $('#chore-sub').value = form.sub;
  $('#chore-date').value = t && (t.date >= today || !isWeekly(form)) ? t.date : today;
  renderOpts('#chore-points', durOptions(), String(t ? effortOf(t) : 2));
  $('#chore-active').checked = t ? !t.paused : true;
  $('#chore-delete').hidden = !t;
  $('#chore-error').hidden = true;
  updateChoreForm();
  renderChoreSuggest();
  renderChoreSaveLib();
  $('#chore-sheet').showModal();
}
function renderChoreDays() {
  const f = S.choreForm;
  $('#chore-days').replaceChildren(...DAY_ORDER.map((d) => h('button', {
    type: 'button', 'aria-pressed': String(f.days.includes(d)), 'aria-label': DAY_NAMES[d],
    onclick: () => { f.days = f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d]; updateChoreForm(); },
    text: WEEKDAY_LETTERS[(d + 6) % 7],
  })));
}
function updateChoreForm() {
  const f = S.choreForm;
  f.sub = $('#chore-sub').value || 'every2days';
  const weekly = isWeekly(f);
  $('#chore-days').hidden = !weekly;
  $('#chore-sub-field').hidden = f.freq !== 'custom';
  const needsDate = f.freq === 'monthly' || f.freq === 'custom';
  $('#chore-date-field').hidden = !needsDate;
  $('#chore-date-label').textContent = f.freq === 'custom' && f.sub === 'once' ? 'Le' : 'À partir du';
  const who = $('#chore-who').dataset.value;
  const splitOn = weekly && $('#chore-split').checked;
  $('#chore-split-row').hidden = !weekly;
  $('#chore-who-label').hidden = splitOn;
  $('#chore-who').hidden = splitOn;
  $('#chore-dur-label').hidden = splitOn;
  $('#chore-points').hidden = splitOn;
  $('#chore-rotate-row').hidden = splitOn || !who || who === 'both' || orderedUids().length < 2;
  if (weekly) renderChoreDays();
  renderChoreSplit();
  const active = $('#chore-active').checked;
  $('#chore-active-title').textContent = active ? 'Tâche active' : 'Tâche en pause';
  $('#chore-active-text').textContent = active ? 'Elle apparaît dans la semaine et le tableau.' : 'Elle reste au tableau, grisée, sans rien prévoir.';
  // Phrase d'explication
  const date = DAY_RE.test($('#chore-date').value || '') ? $('#chore-date').value : ymd(new Date());
  let hint = '';
  if (weekly && splitOn && f.days.length) hint = `${f.freq === '2weeks' ? 'Une semaine sur deux. ' : ''}Chacun ses jours, comptés dans sa part`;
  else if (weekly) hint = f.days.length ? repeatLabel('custom', date, { days: f.days, every: f.freq === '2weeks' ? 2 : 1 }) : 'Choisis au moins un jour.';
  else if (f.freq === 'daily') hint = 'Tous les jours, à partir d\'aujourd\'hui';
  else if (f.freq === 'monthly') hint = repeatLabel('monthly', date);
  else hint = f.sub === 'once' ? `Le ${fDayNum(date)}` : repeatLabel(f.sub, date);
  if (!$('#chore-rotate-row').hidden && $('#chore-rotate').checked) hint += `. ${f.freq === '2weeks' || ['monthly', 'custom'].includes(f.freq) ? 'Chacun son tour, à chaque fois' : 'Chacun son tour, une semaine sur deux'}`;
  if (!who && !splitOn) hint += `${hint ? '. ' : ''}Choisis qui s'en occupe.`;
  $('#chore-hint').textContent = hint;
}

// Une ligne par jour choisi : qui s'en occupe ce jour-là, et combien de temps
function renderChoreSplit() {
  const f = S.choreForm;
  const box = $('#chore-split-days');
  const on = isWeekly(f) && $('#chore-split').checked && f.days.length > 0;
  box.hidden = !on;
  if (!on) { box.replaceChildren(); return; }
  const defWho = $('#chore-who').dataset.value || S.uid;
  const defDur = Number($('#chore-points').dataset.value) || 1;
  const keys = [...orderedUids(), 'both'];
  box.replaceChildren(...DAY_ORDER.filter((d) => f.days.includes(d)).map((d) => {
    const who = f.split.who[d] ?? defWho;
    const dur = f.split.dur[d] ?? defDur;
    return h('div', { class: 'split-row' },
      h('span', { class: 'split-day', text: cap(DAY_NAMES[d]) }),
      h('div', { class: 'split-who', role: 'radiogroup', 'aria-label': `Qui le ${DAY_NAMES[d]}` }, keys.map((k) => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(who === k), 'aria-pressed': String(who === k), 'aria-label': `${cap(DAY_NAMES[d])} : ${whoName(k)}`,
        onclick: () => { f.split.who[d] = k; renderChoreSplit(); },
      }, k === 'both' ? h('i', { class: 'dot-p both' }) : h('i', { class: 'dot-p', vars: { '--c': colorOf(k) } }), k === 'both' ? 'À 2' : initialOf(k)))),
      h('select', { 'aria-label': `Durée le ${DAY_NAMES[d]}`, onchange: (e) => { f.split.dur[d] = Number(e.target.value); } },
        DURATIONS.map((m, i) => h('option', { value: String(i + 1), text: fmtMin(m), selected: dur === i + 1 }))));
  }));
}

function saveChore(e) {
  e.preventDefault();
  const err = $('#chore-error');
  const fail = (m) => { err.textContent = m; err.hidden = false; };
  const name = $('#chore-name').value.trim().slice(0, 80);
  if (!name) return fail('Écris le nom de la tâche.');
  const f = S.choreForm;
  const splitOn = isWeekly(f) && $('#chore-split').checked;
  let assignee = $('#chore-who').dataset.value;
  if (!assignee && !splitOn) return fail('Choisis qui s\'en occupe.');
  const today = ymd(new Date());
  let date = today;
  let repeat = null;
  if (isWeekly(f)) {
    if (!f.days.length) return fail('Choisis au moins un jour.');
    repeat = { freq: 'custom', days: customDays({ days: f.days }), every: f.freq === '2weeks' ? 2 : 1 };
    if (splitOn) {
      const effort = Number($('#chore-points').dataset.value) || 1;
      const ordered = DAY_ORDER.filter((d) => f.days.includes(d));
      repeat.who = Object.fromEntries(ordered.map((d) => [String(d), f.split.who[d] ?? assignee ?? S.uid]));
      repeat.dur = Object.fromEntries(ordered.map((d) => [String(d), f.split.dur[d] ?? effort]));
      assignee = repeat.who[String(ordered[0])];
    }
  } else if (f.freq === 'daily') {
    repeat = { freq: 'daily' };
  } else {
    date = $('#chore-date').value;
    if (!DAY_RE.test(date || '')) return fail('Choisis une date.');
    if (f.freq === 'monthly') repeat = { freq: 'monthly' };
    else if (f.sub !== 'once') repeat = { freq: f.sub };
  }
  const fields = {
    title: name, category: 'menage', assignee,
    room: choreRoom(),
    effort: Number($('#chore-points').dataset.value) || 1,
    rotate: !splitOn && assignee !== 'both' && !$('#chore-rotate-row').hidden && $('#chore-rotate').checked,
  };
  const paused = !$('#chore-active').checked;
  const t = S.editingChore;
  if (!$('#chore-savelib-row').hidden && $('#chore-savelib').checked && libraryItems().length < 120) {
    saveLibrary([...libraryItems(), { n: name, r: fields.room, p: fields.effort }]);
  }
  const stamp = { updatedAt: serverTimestamp(), updatedBy: S.uid };
  const fresh = (extra) => ({
    ...fields, ...(paused ? { paused: true } : {}), ...extra, time: '', comment: '', private: false, completions: {}, deleted: false,
    createdBy: S.uid, createdAt: Date.now(), ...stamp, v: DATA_VERSION,
  });
  // « paused » et « free » ne sont écrits que s'ils valent vrai (sinon ils sont retirés)
  const flags = { paused: paused ? true : deleteField(), free: deleteField() };
  if (!t) {
    track(setDoc(doc(collection(db, 'tasks')), fresh({ date, repeat })));
  } else if (S.choreForm.initial === schedKey(f, date)) {
    // Même fréquence : on ne touche qu'au nom, à la pièce, à la durée, au responsable et à la pause
    // (la répétition est réécrite à l'identique, avec le partage selon le jour s'il a changé)
    track(updateDoc(doc(db, 'tasks', t.id), { ...fields, ...flags, repeat, ...stamp }));
  } else if (t.date >= today && !Object.keys(t.completions || {}).length) {
    // Pas encore commencée : on peut changer la fréquence sur place
    track(updateDoc(doc(db, 'tasks', t.id), { ...fields, ...flags, date, repeat, ...stamp }));
  } else {
    // Déjà commencée : l'ancienne s'arrête hier (son historique reste intact),
    // une nouvelle prend le relais avec la nouvelle fréquence.
    const start = date < today ? today : date;
    const keep = Object.fromEntries(Object.entries(t.completions || {}).filter(([d]) => d >= start));
    track(updateDoc(doc(db, 'tasks', t.id), { until: ymd(addDays(parseYmd(today), -1)), ...stamp }));
    track(setDoc(doc(collection(db, 'tasks')), { ...fresh({ date: start, repeat }), completions: keep }));
  }
  $('#chore-sheet').close();
  renderView();
}

// Retirer une tâche du planning sans perdre ce qui a déjà été fait
async function retireChore() {
  const t = S.editingChore;
  if (!t) return;
  const today = ymd(new Date());
  const started = t.date < today || Object.keys(t.completions || {}).length;
  const ok = await confirmDialog('Retirer cette tâche ?', started
    ? 'Elle disparaît du planning à partir d\'aujourd\'hui. Ce qui a déjà été fait reste dans l\'historique.'
    : 'Elle disparaît du planning.', 'Retirer', true);
  if (!ok) return;
  $('#chore-sheet').close();
  const stamp = { updatedAt: serverTimestamp(), updatedBy: S.uid };
  if (started && freqOf(t)) {
    track(updateDoc(doc(db, 'tasks', t.id), { until: ymd(addDays(parseYmd(today), -1)), ...stamp }));
    toast('Tâche retirée du planning', { label: 'Annuler', run: () => track(updateDoc(doc(db, 'tasks', t.id), { until: deleteField(), ...stamp })) });
  } else {
    track(updateDoc(doc(db, 'tasks', t.id), { deleted: true, deletedAt: Date.now(), ...stamp }));
    toast('Tâche retirée', { label: 'Annuler', run: () => track(updateDoc(doc(db, 'tasks', t.id), { deleted: false, deletedAt: deleteField(), ...stamp })) });
  }
}

// ---------- Budget : partage au prorata des revenus ----------
// Les montants sont gardés en centimes (nombres entiers) pour éviter les erreurs d'arrondi.
const fEur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const fEurC = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
const eur = (c) => (c % 100 ? fEurC : fEur).format(c / 100);
function parseEur(v) {
  const t = String(v || '').replace(/\s|€/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const c = Math.round(Number(t) * 100);
  return c <= 100000000 ? c : null;
}
const toInput = (c) => (Number.isInteger(c) && c > 0 ? String(c / 100).replace('.', ',') : '');
const cents = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

function saveBudget(fields) {
  S.budget = { ...(S.budget || {}), ...fields };
  track(setDoc(doc(db, 'budget', 'settings'), { ...fields, updatedAt: serverTimestamp(), updatedBy: S.uid }, { merge: true }));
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

function renderBudget() {
  if (!S.budgetMonth) S.budgetMonth = firstOfMonth(new Date());
  const B = S.budget || {};
  const uids = orderedUids();
  const incomes = B.incomes && typeof B.incomes === 'object' ? B.incomes : {};
  const fixed = Array.isArray(B.fixed) ? B.fixed.filter((f) => f && typeof f.label === 'string') : [];
  const groceries = cents(B.groceries);
  const mk = monthKey(S.budgetMonth);
  const isNow = mk === monthKey(new Date());
  const monthName = fMonthOnly.format(S.budgetMonth);
  const spends = [...S.spends.values()].filter((x) => typeof x.date === 'string' && x.date.startsWith(mk))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.createdAt || 0) - (b.createdAt || 0)));

  const sumFixed = fixed.reduce((n, f) => n + cents(f.amount), 0);
  const sumSpends = spends.reduce((n, x) => n + cents(x.amount), 0);
  const total = sumFixed + groceries + sumSpends;
  const revenue = uids.reduce((n, u) => n + cents(incomes[u]), 0);
  const ready = uids.length === 2 && uids.every((u) => cents(incomes[u]) > 0);
  const pctOf = (u) => (revenue ? Math.round((cents(incomes[u]) / revenue) * 1000) / 10 : 0);
  const fmtPct = (n) => `${String(n).replace('.', ',')} %`;
  // Part de chacun : le même pourcentage de son salaire. Le second prend le reste, pour tomber juste.
  const part = {};
  if (ready) {
    part[uids[0]] = Math.round((total * cents(incomes[uids[0]])) / revenue);
    part[uids[1]] = total - part[uids[0]];
  }
  const step = (n, title, side, ...body) => h('section', { class: 'block step' },
    h('div', { class: 'block-head' }, h('h2', { class: 'label' }, h('span', { class: 'step-n', text: n }), title), side || null),
    h('div', { class: 'block-body' }, ...body));

  // --- Mois affiché ---
  const monthNav = h('div', { class: 'navrow budget-nav' },
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois précédent', onclick: () => { S.budgetMonth = addMonths(S.budgetMonth, -1); renderBudget(); } }, chevron('M15 5l-7 7 7 7')),
    h('span', { class: 'period', text: monthName }),
    h('span', { class: 'navline', 'aria-hidden': 'true' }),
    h('span', { class: 'label muted', text: S.budgetMonth.getFullYear() }),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Mois suivant', onclick: () => { S.budgetMonth = addMonths(S.budgetMonth, 1); renderBudget(); } }, chevron('M9 5l7 7-7 7')));
  const intro = h('p', { class: 'budget-intro', text: 'Remplissez les cases des étapes 1 et 2. L\'étape 3 calcule ce que chacun verse sur le compte commun.' });

  // --- 1. Revenus ---
  const incomeStep = step('1', 'Vos revenus nets par mois', null,
    h('ul', { class: 'rows' }, uids.map((u) => h('li', { class: 'row simple money-row' },
      h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }),
      h('span', { class: 'row-title', text: u === S.uid ? `${nameOf(u)} (toi)` : nameOf(u) }),
      moneyInput(incomes[u], `Revenu net de ${nameOf(u)}`, (c) => saveBudget({ incomes: { ...incomes, [u]: c } }))))));

  // --- 2. Dépenses communes ---
  const saveFixed = (list) => saveBudget({ fixed: list.slice(0, 40) });
  const sub = (title, amount) => h('div', { class: 'sub-head' }, h('h3', { text: title }), h('span', { class: 'count', text: eur(amount) }));
  const spendStep = step('2', 'Vos dépenses communes', h('span', { class: 'count', text: eur(total) }),
    sub('Charges fixes (chaque mois)', sumFixed),
    fixed.length ? h('ul', { class: 'rows' }, fixed.map((f, i) => h('li', { class: 'row simple money-row' },
      h('input', {
        type: 'text', class: 'label-in', value: f.label, maxlength: 40, 'aria-label': 'Nom de la charge',
        onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
        onchange: (e) => { const v = e.target.value.trim(); if (v) saveFixed(fixed.map((x, j) => (j === i ? { ...x, label: v } : x))); },
      }),
      moneyInput(f.amount, `Montant de ${f.label}`, (c) => saveFixed(fixed.map((x, j) => (j === i ? { ...x, amount: c } : x)))),
      h('button', {
        type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${f.label}`,
        onclick: () => {
          saveFixed(fixed.filter((_, j) => j !== i));
          toast(`${f.label} retiré`, { label: 'Annuler', run: () => saveFixed(fixed) });
        },
      }, crossIcon())))) : null,
    addForm('Ex. Loyer', (label, amount) => saveFixed([...fixed, { id: `f${Date.now().toString(36)}`, label, amount }])),

    sub('Courses du mois', groceries),
    h('ul', { class: 'rows' }, h('li', { class: 'row simple money-row' },
      h('span', { class: 'row-title', text: 'Enveloppe courses' }),
      moneyInput(groceries, 'Enveloppe courses du mois', (c) => saveBudget({ groceries: c })))),

    sub(`Dépenses ponctuelles en ${monthName}`, sumSpends),
    spends.length ? h('ul', { class: 'rows' }, spends.map((x) => h('li', { class: 'row simple money-row' },
      h('span', { class: 'row-title' }, x.label, h('span', { class: 'row-meta', text: ` · ${fDayMonth.format(parseYmd(x.date))}` })),
      h('span', { class: 'money', text: eur(cents(x.amount)) }),
      h('button', { type: 'button', class: 'icon-btn small danger', 'aria-label': `Retirer ${x.label}`, onclick: () => removeSpend(x) }, crossIcon())))) : null,
    addForm('Ex. Restaurant', (label, amount) => {
      const day = isNow ? ymd(new Date()) : ymd(S.budgetMonth);
      track(setDoc(doc(collection(db, 'spends')), {
        label, amount, date: day, deleted: false,
        createdBy: S.uid, createdAt: Date.now(), updatedAt: serverTimestamp(), updatedBy: S.uid, v: DATA_VERSION,
      }));
    }));

  // --- 3. Le partage, en phrases ---
  let result;
  if (!ready) {
    result = [h('p', { class: 'empty', text: 'Remplissez vos deux revenus à l\'étape 1 : le partage s\'affichera ici.' })];
  } else if (!total) {
    result = [h('p', { class: 'empty', text: 'Ajoutez vos dépenses communes à l\'étape 2 : le partage s\'affichera ici.' })];
  } else {
    result = [
      h('p', { class: 'result-lead' }, `En ${monthName}, le compte commun a besoin de `, h('b', { text: eur(total) }), '.'),
      h('div', { class: 'share-bar', 'aria-hidden': 'true' }, uids.map((u) => h('span', { vars: { '--c': colorOf(u), '--w': `${pctOf(u)}%` }, text: fmtPct(pctOf(u)) }))),
      h('ul', { class: 'pay-list' }, uids.map((u) => h('li', {},
        h('div', { class: 'pay-top' },
          h('i', { class: 'dot-p', vars: { '--c': colorOf(u) } }),
          h('span', { class: 'pay-name', text: nameOf(u) }),
          h('span', { class: 'pay-verb', text: 'verse' }),
          h('b', { class: 'pay-amt', text: eur(part[u]) })),
        h('p', { class: 'pay-why', text: `${fmtPct(pctOf(u))} des revenus du foyer, donc ${fmtPct(pctOf(u))} des dépenses. Reste ensuite : ${eur(cents(incomes[u]) - part[u])}.` })))),
      h('p', { class: 'budget-note', text: 'Pourquoi c\'est juste : chacun participe avec la même part de son salaire, et en garde la même part.' }),
    ];
  }
  const resultStep = step('3', 'Qui verse combien', null, ...result);

  $('#budget').replaceChildren(pageTitle('Budget'), monthNav, intro, incomeStep, spendStep, resultStep);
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
  $('#note-title').textContent = n ? (kind === 'note' ? 'Code ou note' : 'Rappel') : 'Code ou note';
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
  const [ts, ms, ns, cs, ss, bs, ps] = await Promise.all([
    get(collection(db, 'tasks')), get(collection(db, 'members')),
    optional(get(collection(db, 'notes'))), optional(get(collection(db, 'config'))),
    optional(get(collection(db, 'shopping'))),
    optional(get(collection(db, 'budget'))), optional(get(collection(db, 'spends'))),
  ]);
  let budget = null;
  bs.forEach((d) => { if (d.id === 'settings') budget = plain(d.data()); });
  const spends = {};
  ps.forEach((d) => { spends[d.id] = plain(d.data()); });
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
  let libraryList = null;
  cs.forEach((d) => {
    if (d.id === 'actions' && Array.isArray(d.data().items)) actionsList = d.data().items;
    if (d.id === 'stores' && Array.isArray(d.data().items)) storesList = d.data().items;
    if (d.id === 'library' && Array.isArray(d.data().items)) libraryList = d.data().items;
  });
  return { app: 'maison', format: 3, dataVersion: DATA_VERSION, exportedAt: new Date().toISOString(), members, tasks, notes, actions: actionsList, shopping, stores: storesList, library: libraryList, budget, spends };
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
      await setDoc(ref, backupDoc(data, 'auto'));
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
        if (c.for === 'both' || validUids.includes(c.for)) completions[d].for = c.for;
      }
    }
  }
  const priv = t.private === true && assignee !== 'both';
  const out = {
    title: priv ? PRIVATE_TITLE : t.title.trim().slice(0, 120), date: t.date, assignee, completions,
    repeat: cleanRepeat(t.repeat, validUids),
    category: ALL_CAT_KEYS.includes(t.category) ? t.category : 'menage',
    time: typeof t.time === 'string' && /^\d{2}:\d{2}$/.test(t.time) ? t.time : '',
    private: priv,
    deleted: !!t.deleted,
    createdBy: validUids.includes(t.createdBy) ? t.createdBy : S.uid,
    createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
    v: DATA_VERSION,
  };
  if (!priv && typeof t.comment === 'string' && t.comment.trim()) out.comment = t.comment.trim().slice(0, 500);
  // Champs du module ménage (facultatifs)
  if (endTimeOf(t)) out.endTime = endTimeOf(t);
  if (roomOf(t)) out.room = roomOf(t).slice(0, 30);
  if (['low', 'normal', 'high'].includes(t.priority)) out.priority = t.priority;
  if (Number.isInteger(t.effort) && t.effort >= 1 && t.effort <= 5) out.effort = t.effort;
  const who = Object.fromEntries(Object.entries(whoOf(t)).filter(([, u]) => u === 'both' || validUids.includes(u)));
  if (Object.keys(who).length) out.who = who;
  if (Number.isInteger(t.dueDays) && t.dueDays >= 0 && t.dueDays <= 60) out.dueDays = t.dueDays;
  if (t.rotate === true && assignee !== 'both') out.rotate = true;
  const mv = movesOf(t);
  if (Object.keys(mv).length) out.moves = mv;
  if (untilOf(t)) out.until = untilOf(t);
  if (t.paused === true) out.paused = true;
  if (t.free === true) out.free = true;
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
  const fixed = (Array.isArray(x.fixed) ? x.fixed : [])
    .filter((f) => f && typeof f.label === 'string' && f.label.trim() && ok(f.amount))
    .slice(0, 40).map((f, i) => ({ id: typeof f.id === 'string' ? f.id.slice(0, 20) : `f${i}`, label: f.label.trim().slice(0, 40), amount: f.amount }));
  return { incomes, fixed, groceries: ok(x.groceries) ? x.groceries : 0 };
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

function cleanLibrary(list) {
  if (!Array.isArray(list)) return null;
  return list.filter((x) => x && typeof x.n === 'string' && x.n.trim()).slice(0, 120).map((x) => ({
    n: x.n.trim().slice(0, 80),
    r: typeof x.r === 'string' ? x.r.trim().slice(0, 30) : '',
    p: Number.isInteger(x.p) && x.p >= 1 && x.p <= 5 ? x.p : 1,
  }));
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
    `${label} · ${visible} tâche${visible > 1 ? 's' : ''}.\n\nLes tâches${data.notes ? ', notes, rappels' : ''}${data.shopping ? ' et courses' : ''} actuels seront remplacés par ceux de la copie. Juste avant, une copie de l'état actuel est faite : tu pourras revenir en arrière.`,
    'Restaurer',
  );
  if (!ok) return;

  toast('Restauration en cours…');
  try {
    // 1. Filet de sécurité : copie de l'état actuel
    const current = await collectData(true);
    const now = new Date();
    await setDoc(doc(db, 'backups', `${ymd(now)}_avant-restauration_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`),
      backupDoc(current, 'avant-restauration'));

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
    const lib = cleanLibrary(data.library);
    if (lib) ops.push((b) => b.set(doc(db, 'config', 'library'), { items: lib, updatedAt: serverTimestamp(), updatedBy: S.uid }));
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
          onclick: () => {
            let data;
            try { data = JSON.parse(b.json); } catch { toast('Cette copie est illisible.'); return; }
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
  $('#tab-menage').addEventListener('click', () => setView('menage'));
  $('#chore-form').addEventListener('submit', saveChore);
  $('#chore-cancel').addEventListener('click', () => $('#chore-sheet').close());
  $('#chore-delete').addEventListener('click', retireChore);
  $('#chore-name').addEventListener('input', renderChoreSaveLib);
  $('#library-close').addEventListener('click', () => $('#library-dialog').close());
  $('#library-form').addEventListener('submit', saveLibraryItem);
  $('#library-cancel-edit').addEventListener('click', () => { S.libEdit = null; renderLibrary(); });
  $('#chore-sub').addEventListener('change', updateChoreForm);
  $('#chore-active').addEventListener('change', updateChoreForm);
  $('#chore-split').addEventListener('change', updateChoreForm);
  $('#chore-date').addEventListener('change', updateChoreForm);
  $('#chore-rotate').addEventListener('change', updateChoreForm);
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
    if (S.view === 'home') { openAdd(); return; }
    if (S.view === 'month') { openTask(null, S.selDay); return; }
    if (S.view === 'menage') { openChore(null); return; }
    if (S.view !== 'week') { openTask(null, ymd(today)); return; }
    const inWeek = ymd(mondayOf(today)) === ymd(S.weekStart);
    openTask(null, inWeek ? ymd(today) : ymd(S.weekStart));
  });
  $('#status').addEventListener('click', statusDetails);

  // Fiche tâche
  $('#task-form').addEventListener('submit', saveTask);
  $('#task-more-toggle').addEventListener('click', () => { $('#task-more').hidden = false; $('#task-more-toggle').hidden = true; });
  document.querySelectorAll('#add-sheet [data-add]').forEach((b) => b.addEventListener('click', () => addChoice(b.dataset.add)));
  $('#add-close').addEventListener('click', () => $('#add-sheet').close());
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

  [$('#task-sheet'), $('#menu-sheet'), $('#actions-dialog'), $('#stores-dialog'), $('#library-dialog'), $('#add-sheet')].forEach(closeOnBackdrop);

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
