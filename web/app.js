'use strict';

/**
 * Shell applicatif de crabe — écrans utilisateur.
 *
 * Reprend la charte de docs/design-reference.html (variables CSS, thème
 * clair/sombre, accent corail), branchée sur les vraies routes de l'API.
 * Aucun framework, aucune étape de build : du DOM et des `fetch`.
 *
 * Les écrans d'administration vivent dans admin.js ; le formatage des dates,
 * des tailles et des avatars dans fmt.js.
 */

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

/** Appel API. Lève une Error portant le message renvoyé par le serveur. */
async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method: options.method || 'GET',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      credentials: 'same-origin',
      body: options.body ? JSON.stringify(options.body) : undefined,
      // Lot 107 : une demande peut être annulée par la suivante (recherche).
      signal: options.signal,
    });
  } catch (cause) {
    // Une demande annulée (lot 107) reste ce qu'elle est : l'appelant la trie.
    if (cause && cause.name === 'AbortError') throw cause;
    // 0.2.22 : le navigateur dit « Failed to fetch » ou « NetworkError when
    // attempting to fetch resource » — rien qu'on puisse montrer tel quel.
    const err = new Error('crabe ne répond pas. Vérifiez votre connexion, puis réessayez.');
    err.reseau = true;
    throw err;
  }

  if (res.status === 401) {
    location.href = '/';
    throw new Error('Session expirée.');
  }

  let payload = {};
  try {
    payload = await res.json();
  } catch {
    /* réponse sans corps */
  }
  if (!res.ok) {
    const err = new Error(payload.error || `Erreur ${res.status}`);
    // Le code de statut porte une information que le message n'a pas : un 409
    // ou un 503 sont des refus ÉCRITS POUR L'UTILISATEUR (« une connexion est
    // déjà en cours »), un 500 est un incident dont le détail n'a rien à faire
    // devant lui. Sans cette distinction, on affiche soit du jargon, soit une
    // phrase creuse là où une consigne existait.
    err.status = res.status;
    throw err;
  }
  return payload;
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 3200);
}

function statusDot(status) {
  if (status === 'installed') return 'green';
  if (status === 'needs-config' || status === 'pending') return 'amber';
  if (status === 'error') return 'red';
  return 'gray';
}

function statusLabel(status) {
  if (status === 'installed') return 'Actif';
  if (status === 'needs-config') return 'Configuration requise';
  if (status === 'error') return 'Erreur de connexion';
  if (status === 'pending') return 'En attente de test';
  return 'Disponible';
}

/** Date en relatif, avec la date exacte au survol. */
function relativeCell(value, fallback = '—') {
  if (!value) return `<span class="text-faint">${esc(fallback)}</span>`;
  return `<span title="${esc(fmt.exact(value))}">${esc(fmt.relative(value))}</span>`;
}

// ---------------------------------------------------------------------------
// Actions longues
//
// Une action qui dure plus de deux secondes doit tenir trois promesses, et
// c'est ce que ces quelques fonctions rendent systématique :
//
//   1. le bouton qui l'a lancée est GRISÉ et ne peut pas être recliqué. Sans
//      ça, un utilisateur qui trouve que « ça ne répond pas » reclique — et
//      lance une seconde recherche, une seconde synchronisation, un second
//      navigateur ;
//   2. un texte qui AVANCE dit où on en est. Un rond qui tourne ne distingue
//      pas « ça travaille » de « c'est bloqué », et c'est exactement la
//      question que se pose celui qui attend ;
//   3. un échec laisse un bouton, jamais un écran figé.
//
// Le verrou de l'interface ne remplace pas celui du serveur : un deuxième
// onglet ou un appel direct passeraient à travers (voir
// server/connectors/inflight.js). Il le rend visible, c'est tout.
// ---------------------------------------------------------------------------

/** Rythme auquel le texte d'attente est réévalué. */
const ATTENTE_TIC_MS = 700;

/**
 * Fait avancer un texte d'attente d'étape en étape.
 *
 * Les seuils sont donnés en millisecondes écoulées depuis le début. Le dernier
 * texte est volontairement rassurant plutôt que muet : passé le temps annoncé,
 * ce n'est pas encore un échec, mais ça mérite d'être dit.
 *
 * @param {Array<{apres: number, texte: string}>} etapes
 * @param {(texte: string) => void} afficher
 * @returns {() => void} à appeler pour arrêter
 */
function jalonnerAttente(etapes, afficher) {
  const debut = Date.now();
  const montrer = () => {
    const ecoule = Date.now() - debut;
    const etape = [...etapes].reverse().find((e) => ecoule >= e.apres);
    if (etape) afficher(etape.texte);
  };

  montrer();
  const minuteur = setInterval(montrer, ATTENTE_TIC_MS);
  return () => clearInterval(minuteur);
}

/**
 * Grise un bouton le temps d'une action, et le rend tel qu'il était ensuite.
 *
 * @param {object|null} bouton
 * @param {string} [texte]
 * @returns {() => void} à appeler pour le rendre
 */
function occuperBouton(bouton, texte = 'En cours…') {
  if (!bouton) return () => {};
  const avant = { disabled: !!bouton.disabled, html: bouton.innerHTML };
  bouton.disabled = true;
  bouton.innerHTML = `<span class="spinner"></span> ${esc(texte)}`;
  return () => {
    bouton.disabled = avant.disabled;
    bouton.innerHTML = avant.html;
  };
}

/**
 * Exécute une action longue en tenant les trois promesses ci-dessus.
 *
 * @param {{bouton?: object|null, libelle?: string,
 *          etapes?: Array<{apres: number, texte: string}>,
 *          afficher?: (texte: string) => void,
 *          executer: () => Promise<*>}} options
 */
async function actionLongue({ bouton = null, libelle, etapes = null, afficher = null, executer }) {
  const rendreBouton = occuperBouton(bouton, libelle || 'En cours…');
  const arreter = etapes && afficher ? jalonnerAttente(etapes, afficher) : () => {};
  try {
    return await executer();
  } finally {
    arreter();
    rendreBouton();
  }
}

// ---------------------------------------------------------------------------
// État
// ---------------------------------------------------------------------------

const state = {
  me: null,
  security: null,
  policy: null,
  settings: null,
  pendingEmailChange: null,
  smtpConfigured: false,
  connectors: [],
  /** Catégories du Store, dans l'ordre décidé par le serveur (lot 11). */
  categories: [],
  /** « 13 services disponibles, 71 à venir », comptés côté serveur. */
  storeCounts: { available: 0, planned: 0 },
  /** Filtre « Seulement les services disponibles », mémorisé sur le compte. */
  storeAvailableOnly: false,
  currentCat: 'all',
  currentConnectorId: null,
  // Fiche ouverte en mode saisie sur un connecteur DÉJÀ connecté : c'est ce que
  // font « Modifier » et « Reconfigurer ». Faux, la fiche se contente de dire
  // ce que crabe a fait.
  modalEdit: false,
  // Étape de sélection en cours : { connectorId, field, items }. Null hors
  // de cette étape (voir « Étape de découverte » plus bas).
  discovery: null,
  /**
   * Connexion par navigateur distant (lot 6).
   *
   * `caps` est chargé avec le catalogue : c'est lui qui décide si le bouton
   * « Se connecter » est cliquable, ou grisé AVEC son explication. Le reste ne
   * vit que le temps d'une session — une seule à la fois, exactement comme
   * côté serveur.
   */
  remoteLogin: {
    caps: null,
    connectorId: null,
    view: null,
    rfb: null,
    poll: null,
    tick: null,
    // Fait avancer le voile d'attente pendant le démarrage (« Ouverture du
    // navigateur… » puis « Chargement du site… ») : un rond qui tourne sans
    // rien dire ne distingue pas « ça avance » de « c'est bloqué ».
    stages: null,
    deadline: 0,
    // Dernier presse-papiers reçu du navigateur distant. Gardé en mémoire quand
    // le poste refuse l'écriture dans son propre presse-papiers (crabe est
    // servi en HTTP simple : `navigator.clipboard` n'y existe pas).
    remoteClipboard: '',
  },
};

/** Le compte courant a-t-il cette permission d'administration ? */
function can(permission) {
  return !!state.me?.permissions?.includes(permission);
}

// ---------------------------------------------------------------------------
// Préférences d'affichage — cartes / liste, et tris
//
// Mémorisées PAR COMPTE, en base, jamais dans le navigateur : un utilisateur
// retrouve sa disposition et ses classements d'un poste à l'autre, ce que
// `localStorage` ne sait pas faire. Elles sont chargées une fois au démarrage,
// puis relues en mémoire — un écran ne doit pas attendre le réseau pour
// s'afficher dans le bon mode.
//
// Les écritures sont « best effort » : un réseau coupé n'empêche pas de trier
// ni de basculer, seulement de s'en souvenir.
// ---------------------------------------------------------------------------

const prefs = {
  /** @type {Record<string, any>} */
  values: {},
  loaded: false,
};

/** Charge toutes les préférences du compte. Sans droit ni réseau : les défauts. */
async function loadPrefs() {
  try {
    const { preferences } = await api('/users/me/preferences');
    prefs.values = preferences || {};
  } catch {
    prefs.values = {};
  }
  prefs.loaded = true;
  return prefs.values;
}

/** Mode d'affichage d'un écran : « cards » (défaut) ou « list ». */
function viewMode(screen) {
  return prefs.values[`view.${screen}`] === 'list' ? 'list' : 'cards';
}

/** Enregistre le mode d'affichage, sans attendre la réponse pour rendre. */
function setViewMode(screen, mode) {
  const valeur = mode === 'list' ? 'list' : 'cards';
  prefs.values[`view.${screen}`] = valeur;
  savePref(`view.${screen}`, valeur);
  return valeur;
}

/** Tri mémorisé d'un écran, ou celui que l'écran juge sensé. */
function sortOf(screen, defaut) {
  return uiPrefs.lireTri(prefs.values[`sort.${screen}`], defaut);
}

function setSort(screen, tri) {
  const valeur = uiPrefs.ecrireTri(tri);
  prefs.values[`sort.${screen}`] = valeur;
  savePref(`sort.${screen}`, valeur);
  return tri;
}

/**
 * Les tailles de page proposées, en repli.
 *
 * La liste qui fait foi est celle du serveur (`/api/home` la renvoie) : c'est
 * lui qui REFUSE tout le reste, et un menu déroulant qui proposerait autre
 * chose que ce qu'il accepte serait un piège à clic. Celle-ci ne sert que
 * lorsque l'accueil n'a pas encore répondu — au premier affichage du profil,
 * par exemple.
 */
const PAGE_SIZES = [10, 15, 20, 25, 30, 50];

/** Les tailles réellement acceptées : celles du serveur dès qu'on les connaît. */
function pageSizes() {
  return home.data?.pageSizes?.length ? home.data.pageSizes : PAGE_SIZES;
}

/**
 * Les deux blocs paginés de l'accueil, et la clé de préférence de chacun.
 *
 * ─── Pourquoi deux, là où le lot 18 n'en avait qu'un ────────────────────────
 *
 * Parce que les deux blocs ne portent pas la même chose. « Synchronisation »
 * liste des services — une dizaine, qu'on veut voir d'un coup. « Derniers
 * documents » liste des factures — des centaines, qu'on feuillette. Le même
 * nombre ne convenait pas aux deux, et régler l'un déréglait l'autre.
 */
const BLOCS_PAGINES = {
  sync: {
    cle: 'home.sync.pageSize',
    champ: 'syncPageSize',
    titre: 'Synchronisation',
    // Le nom d'une fonction GLOBALE, parce que la bascule cartes / liste écrit
    // un `onclick` dans du HTML : une fonction anonyme ou un `.bind()` s'y
    // recopierait tel quel, avec ses guillemets, et casserait l'attribut.
    setter: 'setHomeSyncView',
  },
  documents: {
    cle: 'home.documents.pageSize',
    champ: 'documentsPageSize',
    titre: 'Derniers documents',
    setter: 'setHomeDocumentsView',
  },
};

/** La taille de page en vigueur d'un bloc, quoi qu'il y ait en mémoire. */
function pageSizeCourante(bloc) {
  const config = BLOCS_PAGINES[bloc];
  if (!config) return 10;
  const n = Number(prefs.values[config.cle] ?? home.data?.[config.champ]);
  return pageSizes().includes(n) ? n : 10;
}

/**
 * Change le nombre de lignes par page d'UN bloc de l'accueil.
 *
 * L'accueil est redessiné tout de suite, sans attendre l'aller-retour : le
 * réglage se juge à l'œil, et faire patienter pour montrer le résultat d'un
 * choix qu'on vient de faire est le meilleur moyen d'en faire quatre.
 *
 * Si le serveur refuse malgré tout — un menu déroulant modifié, un onglet resté
 * ouvert pendant une mise à jour —, l'affichage REVIENT à la valeur d'avant et
 * le refus est dit. Garder à l'écran une valeur que le serveur n'a pas retenue
 * serait le pire des deux mondes : elle disparaîtrait au rechargement suivant,
 * sans que personne ait jamais su pourquoi.
 */
function saveHomePageSize(bloc, value) {
  const config = BLOCS_PAGINES[bloc];
  if (!config) return;

  const demande = Number(value);
  const avant = pageSizeCourante(bloc);

  if (!pageSizes().includes(demande)) {
    showToast(
      `Nombre de lignes par page impossible : « ${value} ». ` +
        `Choisissez ${pageSizes().slice(0, -1).join(', ')} ou ${pageSizes().at(-1)}.`
    );
    renderHomePanel();
    return;
  }

  appliquerPageSize(bloc, demande);
  savePref(config.cle, demande, (message) => {
    showToast(message);
    appliquerPageSize(bloc, avant);
    renderHomePanel();
  });
}

/** Pose une taille de page sur un bloc et redessine ce qui en dépend. */
function appliquerPageSize(bloc, taille) {
  const config = BLOCS_PAGINES[bloc];
  prefs.values[config.cle] = taille;
  if (home.data) home.data[config.champ] = taille;
  // La page 4 d'une liste qui n'en a plus que deux : `pageDe()` recale, mais
  // autant repartir du début — c'est le réglage qu'on veut voir, pas la fin
  // de la liste. Seul le bloc réglé revient à sa première page : l'autre n'a
  // aucune raison de perdre l'endroit où on le lisait.
  home.pages[bloc] = 1;
  renderHomeWidgets();
}

/**
 * Les nombres de lignes proposés pour un bloc, en repli (0.2.29).
 *
 * Comme pour les tailles de page, la liste qui fait foi est celle du serveur
 * (`/api/home` la renvoie) : c'est lui qui refuse le reste.
 */
const LIGNES_BLOC = [5, 10, 15, 20, 50];

/** Les nombres réellement acceptés : ceux du serveur dès qu'on les connaît. */
function lignesProposees() {
  return home.data?.lignesCatalog?.length ? home.data.lignesCatalog : LIGNES_BLOC;
}

/**
 * Les deux blocs de l'accueil qui montrent le DÉBUT de leur liste, et la clé
 * de préférence de chacun (0.2.29).
 *
 * Ils ne se feuillettent pas, et c'est ce qui les sépare des blocs paginés :
 * « Suivi d'actions » empile ce qui demande un geste avant ce qui rassure,
 * « Mes connecteurs » est une grille de vignettes. Une page 2 n'y voudrait
 * rien dire — on choisit combien on en voit, et le bloc dit ce qu'il ne
 * montre pas.
 *
 * Les défauts sont ceux du serveur, répétés pour le seul cas où `/api/home`
 * n'a pas répondu : une dizaine de lignes de suivi (ce que le bloc montrait
 * sur un compte ordinaire), et le plus grand choix pour les vignettes (le
 * bloc les montrait toutes).
 */
const BLOCS_BORNES = {
  errors: {
    cle: 'home.suivi.lignes',
    champ: 'suiviLignes',
    defaut: 10,
    titre: "Suivi d'actions",
    nom: 'Lignes affichées',
    unite: 'lignes',
    note: "Le bloc montre d'abord ce qui demande un geste, puis les réussites ; ce qui reste est compté sous la liste.",
  },
  connecteurs: {
    cle: 'home.connecteurs.lignes',
    champ: 'connecteursLignes',
    defaut: 50,
    titre: 'Mes connecteurs',
    nom: 'Connecteurs affichés',
    unite: 'connecteurs',
    note: 'Le bloc montre les premiers dans l\'ordre choisi ; les autres sont comptés sous les vignettes.',
  },
};

/** Le nombre de lignes en vigueur d'un bloc, quoi qu'il y ait en mémoire. */
function lignesDuBloc(bloc) {
  const config = BLOCS_BORNES[bloc];
  const n = Number(prefs.values[config.cle] ?? home.data?.[config.champ]);
  return lignesProposees().includes(n) ? n : config.defaut;
}

/**
 * Change le nombre de lignes d'UN bloc, depuis le panneau de l'accueil.
 *
 * Même marche que la taille de page : le bloc est redessiné tout de suite,
 * sans rappeler `/api/home` — il a déjà reçu de quoi tenir le plus grand
 * choix. Si le serveur refuse, l'affichage REVIENT à la valeur d'avant, le
 * menu aussi, et le refus est dit.
 */
function choisirLignes(bloc, valeur) {
  const config = BLOCS_BORNES[bloc];
  if (!config) return;

  const demande = Number(valeur);
  const avant = lignesDuBloc(bloc);

  if (!lignesProposees().includes(demande)) {
    showToast(
      `Nombre de ${config.unite} impossible : « ${valeur} ». ` +
        `Choisissez ${lignesProposees().slice(0, -1).join(', ')} ou ${lignesProposees().at(-1)}.`
    );
    renderHomePanel();
    return;
  }
  if (demande === avant) return;

  appliquerLignes(bloc, demande);
  savePref(config.cle, demande, (message) => {
    showToast(message);
    appliquerLignes(bloc, avant);
    renderHomePanel();
  });
}

/** Pose un nombre de lignes sur un bloc et le redessine. */
function appliquerLignes(bloc, lignes) {
  const config = BLOCS_BORNES[bloc];
  prefs.values[config.cle] = lignes;
  if (home.data) home.data[config.champ] = lignes;
  renderHomeWidgets();
}

/**
 * Change la présentation d'un bloc de l'accueil — cartes ou liste.
 *
 * Clé PROPRE à chaque bloc (`view.home-sync`, `view.home-documents`), et
 * surtout pas `view.documents` : celle-là règle l'écran « Mes documents », qui
 * montre tout autre chose. Les faire partager une clé ferait basculer un écran
 * en réglant un bloc.
 */
function setHomeBlocView(bloc, mode) {
  setViewMode(`home-${bloc}`, mode);
  renderHomeWidgets();
  renderHomePanel();
}

/** Les deux points d'entrée nommés, appelés depuis les boutons de la bascule. */
function setHomeSyncView(mode) {
  setHomeBlocView('sync', mode);
}

function setHomeDocumentsView(mode) {
  setHomeBlocView('documents', mode);
}

/**
 * Écriture différée : rendre d'abord, mémoriser ensuite.
 *
 * Sans `onRefus`, un échec est silencieux — et c'est voulu : un tri perdu par
 * un réseau coupé n'est pas une nouvelle à annoncer, le classement s'applique
 * quand même. Un réglage REFUSÉ, lui, doit se dire : l'écran montrerait sinon
 * un état que le serveur n'a pas.
 */
function savePref(key, value, onRefus = null) {
  api('/users/me/preferences', { method: 'PUT', body: { preferences: { [key]: value } } }).catch(
    (err) => {
      if (onRefus) onRefus(err?.message || 'Réglage non enregistré.');
      // Le classement s'applique quand même : seule sa mémoire est perdue.
    }
  );
}

/**
 * Les deux boutons de la bascule Cartes / Liste.
 *
 * Toujours dans le même ordre, avec les mêmes icônes et les mêmes libellés :
 * six écrans de plus les portent au lot 10, et les découvrir différents à
 * chaque page serait pire que ne pas les avoir.
 */
function viewToggle(screen, onchange) {
  const mode = viewMode(screen);
  const bouton = (valeur, label, titre) =>
    `<button class="pill ${mode === valeur ? 'active' : ''}"
             id="view-${esc(screen)}-${valeur}" title="${esc(titre)}"
             aria-pressed="${mode === valeur}"
             onclick="${onchange}('${valeur}')">${label}</button>`;

  // Mêmes classes que la bascule des Applications et de l'Automatisation, en
  // place depuis le lot 3 : c'est la même chose, elle doit se ressembler.
  return `${bouton('cards', 'Cartes', 'Afficher en cartes')}${bouton('list', 'Liste', 'Afficher en liste')}`;
}

/** Remplit un conteneur de bascule, et rend l'écran dans le mode retenu. */
function renderViewToggle(containerId, screen, onchange) {
  const boite = $(containerId);
  if (boite) boite.innerHTML = viewToggle(screen, onchange);
}

// ---------------------------------------------------------------------------
// Thème
// ---------------------------------------------------------------------------

function applyTheme(light) {
  document.body.classList.toggle('light', light);
  $('icon-sun').style.display = light ? 'block' : 'none';
  $('icon-moon').style.display = light ? 'none' : 'block';
}

function toggleTheme() {
  const light = !document.body.classList.contains('light');
  applyTheme(light);
  localStorage.setItem('crabe.theme', light ? 'light' : 'dark');
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

/**
 * Ouvre un écran.
 *
 * Lot 108 : Profil et Administration ont une adresse par section ; `section`
 * dit laquelle ouvrir (la première sinon), `historique` comment l'écrire —
 * `ajouter` une entrée (un geste de l'utilisateur), la `remplacer` (le
 * démarrage), ou `aucun` (le bouton Précédent : le navigateur l'a déjà fait).
 * Les autres écrans n'en tiennent compte qu'en quittant l'une de ces deux
 * pages (voir quitterPageAAdresse).
 *
 * @param {string} name
 * @param {{section?: string|null, historique?: 'ajouter'|'remplacer'|'aucun'}} [options]
 */
function showView(name, { section = null, historique = 'ajouter' } = {}) {
  // Lot 108 : sans aucun écran d'administration permis, la page ne s'ouvre
  // pas (vide) — on reste où l'on est, et on le dit. Le serveur, lui, refuse
  // déjà chaque route.
  if (name === 'admin' && typeof sectionsAdminPermises === 'function' && !sectionsAdminPermises().length) {
    showToast('Aucun écran d\'administration accessible avec votre rôle.');
    return;
  }
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const view = $(`view-${name}`);
  if (!view) return;
  view.classList.add('active');
  navigationPages.precedente = navigationPages.courante;
  navigationPages.courante = name;

  closeMobileMenu();
  // La navigation ferme l'aperçu de la cloche (lot 79) : un panneau ancré n'a
  // de sens que sur l'écran où on l'a ouvert. Le menu du compte (lot 106)
  // aussi.
  fermerPanneauNotifications();
  fermerMenuCompte();
  document.querySelectorAll('.tb-btn').forEach((b) => b.classList.remove('active'));
  if (name === 'documents') $('tb-documents').classList.add('active');
  if (name === 'store') $('tb-store').classList.add('active');
  if (name === 'notifications') $('tb-notifs')?.classList.add('active');
  // Profil et Administration s'ouvrent par le menu de l'avatar (lot 106) :
  // c'est lui qui dit « vous êtes ici ».
  if (name === 'admin' || name === 'profil') $('tb-profil').classList.add('active');

  // Une page défilée puis une navigation ne doit pas ouvrir l'écran suivant
  // à mi-hauteur — c'est particulièrement voyant sur téléphone.
  window.scrollTo?.(0, 0);

  // « Suivi d'actions » a son adresse (lot 106) : /suivi, filtre compris. Les
  // autres écrans n'en ont pas — quitter la page rend l'adresse de la coque,
  // pour qu'un rechargement ne ramène pas sur un écran qu'on a quitté.
  // « Mes documents » en explorateur a la sienne (lot 107) : /documents, ses
  // choix compris — posée une fois la page lue (adresseExplorateur).
  // Profil et Administration ont la leur (lot 108) : en les quittant, une
  // entrée d'historique retient l'écran ouvert — Précédent y ramène.
  if (name !== 'profil' && name !== 'admin') quitterPageAAdresse(name, historique);
  if (name === 'suivi') adresseDuSuivi();
  else if (name === 'documents' && interfaceDocuments() === 'explorer') { /* voir adresseExplorateur() */ }
  else if (location.pathname === '/suivi' || location.pathname === '/documents') history.replaceState?.(null, '', '/');

  if (name === 'home') {
    // 0.2.28 : l'accueil S'OUVRE — le prochain rendu de ses blocs joue l'entrée
    // des statistiques (voir animerStatistiques). Un rafraîchissement, lui,
    // appelle renderHome() sans passer par ici : il ne rejoue rien.
    statsEntree.attendue = true;
    renderHome();
  }
  if (name === 'documents') renderDocuments();
  if (name === 'store') renderStore();
  if (name === 'notifications') renderNotifications();
  if (name === 'suivi') renderSuivi();
  if (name === 'profil') showProfilPage(section || 'general', null, { historique });
  if (name === 'admin') openAdmin(section, { historique });
  if (name === 'profil' || name === 'admin') ouvertureDePage();
}

// ---------------------------------------------------------------------------
// Profil et Administration en pleine page (lot 108)
//
// Chacune a son adresse, une par section — `/profil/interface`,
// `/administration/systeme` —, servie par la coque (server/index.js) et lue au
// démarrage. L'adresse d'une section n'est écrite qu'UNE fois : dans le `href`
// de son entrée de navigation (web/app.html). L'ouverture, la lecture de
// l'adresse et le retour en arrière la lisent là.
//
// Le bouton Précédent : chaque section choisie ajoute une entrée à
// l'historique ; le démarrage, une section inconnue ou interdite remplacent
// l'entrée courante (on ne revient pas sur une adresse qui ne mène à rien).
// Quitter l'une de ces pages pour un autre écran ajoute une entrée `/` qui
// retient l'écran ouvert. Les autres écrans, entre eux, ne changent pas : ils
// n'écrivent aucune entrée.
// ---------------------------------------------------------------------------

const PAGES_A_ADRESSE = {
  profil: { racine: '/profil', titre: 'Profil', attribut: 'ppage', navigation: 'profil-sidebar' },
  admin: { racine: '/administration', titre: 'Administration', attribut: 'apage', navigation: 'admin-sidebar' },
};

/** Le titre de l'onglet des autres écrans : celui de la page, à l'arrivée. */
const TITRE_DE_LA_COQUE = (typeof document !== 'undefined' && document.title) || 'Crabe — gestionnaire de factures';

/** L'écran affiché, celui d'avant, et l'ouverture en cours (voir ouvertureDePage). */
const navigationPages = { courante: null, precedente: null, ouverture: false };

/** Les entrées de navigation d'une page, dans l'ordre. */
function entreesDeSection(vue) {
  const page = PAGES_A_ADRESSE[vue];
  return page ? [...document.querySelectorAll(`#${page.navigation} .settings-nav-item`)] : [];
}

/** L'entrée d'une section, ou null. */
function entreeDeSection(vue, nom) {
  const attribut = PAGES_A_ADRESSE[vue]?.attribut;
  return entreesDeSection(vue).find((e) => e.dataset[attribut] === nom) || null;
}

/**
 * L'adresse lue : `/profil/interface` → `{ vue: 'profil', nom: 'interface' }`.
 * Une section inconnue (ou l'adresse de la page seule) → `nom: null` : la
 * première section s'ouvrira. Une autre adresse → null.
 */
function sectionDeLAdresse(chemin) {
  const brut = String(chemin || '');
  for (const [vue, page] of Object.entries(PAGES_A_ADRESSE)) {
    if (brut !== page.racine && !brut.startsWith(`${page.racine}/`)) continue;
    const net = brut.replace(/\/+$/, '');
    const entree = entreesDeSection(vue).find((e) => e.getAttribute('href') === net);
    return { vue, nom: entree ? entree.dataset[page.attribut] : null };
  }
  return null;
}

/**
 * Une section vient d'être ouverte : l'entrée de navigation la dit
 * (`aria-current`), l'onglet du navigateur aussi, et l'adresse la porte.
 */
function marquerSection(vue, nom, entree, historique) {
  const page = PAGES_A_ADRESSE[vue];
  for (const e of entreesDeSection(vue)) e.removeAttribute('aria-current');
  entree?.setAttribute('aria-current', 'page');
  $(`view-${vue}`)?.setAttribute('data-section', nom);
  poserTitreDeLOnglet(`${page.titre} › ${navItemLabel(entree) || page.titre} — Crabe`);
  const cible = entree?.getAttribute('href');
  if (cible) poserAdresse(cible, { vue, section: nom }, historique);
  // Une section choisie s'ouvre en haut, comme un écran neuf ; le bouton
  // Précédent, lui, laisse le navigateur faire.
  if (historique === 'ajouter') window.scrollTo?.(0, 0);
}

/** Écrit l'adresse d'une section : une entrée de plus, à la place, ou rien. */
function poserAdresse(cible, etat, historique) {
  if (historique === 'aucun' || typeof history === 'undefined') return;
  const ici = `${location.pathname}${location.search}`;
  // Ouvrir une section dans la foulée de l'ouverture de la page (la cloche, le
  // bandeau des opérations) remplace la section par défaut à peine posée :
  // Précédent ne doit pas s'arrêter sur un écran que personne n'a choisi.
  const remplacer = historique === 'remplacer' || ici === cible || (navigationPages.ouverture && sectionDeLAdresse(ici));
  if (remplacer) return void history.replaceState?.(etat, '', cible);
  // L'entrée qu'on quitte retient son écran : Précédent y ramènera.
  if (!history.state?.vue && navigationPages.precedente) {
    history.replaceState?.({ ...(history.state || {}), vue: navigationPages.precedente }, '', ici);
  }
  history.pushState?.(etat, '', cible);
}

/** Juste après l'ouverture d'une page, le temps de la même tâche (voir poserAdresse). */
function ouvertureDePage() {
  navigationPages.ouverture = true;
  setTimeout(() => { navigationPages.ouverture = false; }, 0);
}

/**
 * Un autre écran s'ouvre : si l'adresse était celle d'une section, une entrée
 * `/` la suit (ou la remplace au démarrage) et retient l'écran — puis cet
 * écran pose la sienne s'il en a une (`/suivi`, `/documents`). Le titre de
 * l'onglet redevient celui de la coque.
 */
function quitterPageAAdresse(name, historique) {
  poserTitreDeLOnglet(TITRE_DE_LA_COQUE);
  if (historique === 'aucun' || !sectionDeLAdresse(location.pathname)) return;
  if (historique === 'remplacer') history.replaceState?.({ vue: name }, '', '/');
  else history.pushState?.({ vue: name }, '', '/');
}

/**
 * Le clic d'une entrée de navigation : la section, sans recharger la coque.
 * Ctrl, ⌘, Maj ou Alt : le navigateur suit le lien (un autre onglet, une
 * autre fenêtre) — c'est une vraie adresse.
 */
function lienDeSection(event, lien) {
  if (event?.defaultPrevented || event?.button > 0 || event?.metaKey || event?.ctrlKey || event?.shiftKey || event?.altKey) return true;
  event?.preventDefault?.();
  if (lien?.dataset?.ppage) showProfilPage(lien.dataset.ppage, lien);
  else if (lien?.dataset?.apage) showAdminPage(lien.dataset.apage, lien);
  return false;
}

/**
 * L'écran que dit l'adresse — au démarrage, et au bouton Précédent (`aucun` :
 * le navigateur a déjà changé d'entrée). Une section d'Administration pour un
 * compte qui n'y a pas droit ramène à l'accueil (le serveur l'y renvoie déjà
 * avant de servir la coque).
 */
function ouvrirSelonAdresse({ historique = 'remplacer', etat = null } = {}) {
  const section = sectionDeLAdresse(location.pathname);
  if (section) {
    if (section.vue === 'admin' && !sectionsAdminPermises().length) {
      history.replaceState?.(null, '', '/');
      return void showView('home', { historique: 'aucun' });
    }
    return void showView(section.vue, { section: section.nom, historique: section.nom ? historique : 'remplacer' });
  }
  if (location.pathname === '/suivi') {
    return void ouvrirSuivi({ service: new URLSearchParams(location.search).get('service') || '' });
  }
  if (location.pathname === '/documents') {
    // Lot 107 : « Mes documents », et — en explorateur — les choix de l'adresse.
    lireAdresseExplorateur(location.search);
    return void showView('documents', { historique: 'aucun' });
  }
  const vue = etat?.vue && !PAGES_A_ADRESSE[etat.vue] && $(`view-${etat.vue}`) ? etat.vue : 'home';
  showView(vue, { historique: 'aucun' });
}

if (typeof window !== 'undefined') {
  window.addEventListener?.('popstate', (event) => ouvrirSelonAdresse({ historique: 'aucun', etat: event.state }));
}

// ---------------------------------------------------------------------------
// Menu mobile
//
// Sous 640 px, les cinq icônes de la barre du haut ne tiennent pas côte à
// côte : elles passent dans un panneau latéral. Le logo reste le retour à
// l'accueil.
// ---------------------------------------------------------------------------

function toggleMobileMenu() {
  const open = !$('tb-mobile-menu').classList.contains('open');
  $('tb-mobile-menu').classList.toggle('open', open);
  $('tb-scrim').classList.toggle('open', open);
  $('tb-mobile-btn').setAttribute('aria-expanded', open ? 'true' : 'false');
}

function closeMobileMenu() {
  $('tb-mobile-menu').classList.remove('open');
  $('tb-scrim').classList.remove('open');
  $('tb-mobile-btn').setAttribute('aria-expanded', 'false');
}

// ---------------------------------------------------------------------------
// Barres latérales Paramètres et Profil
//
// Sous 1024 px, la colonne de navigation n'a plus la place d'être toujours
// visible : elle devient un panneau glissant, ouvert par un bouton en tête de
// contenu et refermé au clic extérieur ou dès qu'une entrée est choisie.
// Une seule solution, la même sur les deux écrans.
// ---------------------------------------------------------------------------

function toggleSettingsMenu(scope) {
  const sidebar = $(`${scope}-sidebar`);
  if (!sidebar) return;
  const open = !sidebar.classList.contains('open');
  document.querySelectorAll('.settings-sidebar').forEach((s) => s.classList.remove('open'));
  sidebar.classList.toggle('open', open);
  $('settings-scrim').classList.toggle('open', open);
}

function closeSettingsMenu() {
  document.querySelectorAll('.settings-sidebar').forEach((s) => s.classList.remove('open'));
  $('settings-scrim').classList.remove('open');
}

/**
 * Libellé d'une entrée de menu, sans sa pastille de compteur : le nœud texte
 * seul, sinon « Support » deviendrait « Support 3 ».
 */
function navItemLabel(el) {
  if (!el) return null;
  return String(el.firstChild?.nodeValue || el.textContent || '').trim();
}

/** Le bouton rappelle l'écran affiché : sans lui, on ne sait plus où on est. */
function setSettingsMenuLabel(scope, label) {
  const el = $(`${scope}-menu-label`);
  if (el && label) el.textContent = label;
}

async function logout() {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/';
}

// ---------------------------------------------------------------------------
// Menu du compte (lot 106)
//
// L'avatar ouvre trois entrées : Mon profil, Administration, Déconnexion. En
// tête, le nom d'usage et le rôle. L'engrenage et le bouton de déconnexion ont
// quitté la barre du haut ; leurs gestes sont ici, inchangés — la déconnexion
// est la même `logout()`, l'Administration le même `showView('admin')`, gardé
// côté serveur comme avant.
//
// « Administration » n'apparaît que pour un compte qui a aujourd'hui accès à
// au moins un de ses écrans : `prepareAdminMenu` (web/admin.js) le décide, sur
// la même règle que l'engrenage d'avant. Le menu n'élargit aucun droit.
//
// Le clavier suit le motif « bouton de menu » : Entrée, Espace ou flèche bas
// ouvrent sur la première entrée, flèche haut sur la dernière ; dans le menu,
// les flèches, Origine et Fin déplacent le focus, Échap ferme et rend le focus
// à l'avatar, Tab ferme et laisse le focus suivre son cours.
// ---------------------------------------------------------------------------

const menuCompte = { ouvert: false };

/** Les entrées visibles du menu, dans l'ordre. */
function entreesMenuCompte() {
  return [...document.querySelectorAll('#menu-compte [role="menuitem"]')].filter((e) => !e.hidden);
}

/** Le clic de l'avatar (et Entrée ou Espace, que le bouton change en clic). */
function basculerMenuCompte() {
  if (menuCompte.ouvert) return void fermerMenuCompte({ rendreFocus: true });
  ouvrirMenuCompte();
}

/**
 * Ouvre le menu sous l'avatar, aligné sur son bord droit et jamais hors de
 * l'écran (sa largeur est bornée par celle de la fenêtre, voir style.css).
 *
 * @param {{focus?: 'premier'|'dernier'}} [options]
 */
function ouvrirMenuCompte({ focus = 'premier' } = {}) {
  const menu = $('menu-compte');
  const avatar = $('tb-profil');
  if (!menu || !avatar) return;
  // Un seul panneau ancré à la fois : la cloche et le menu mobile se ferment.
  fermerPanneauNotifications();
  closeMobileMenu();

  $('menu-compte-nom').textContent = state.me?.username || '—';
  $('menu-compte-role').textContent = state.me?.roleName || '';

  const rect = avatar.getBoundingClientRect();
  menu.style.top = `${Math.round(rect.bottom + 8)}px`;
  menu.style.right = `${Math.round(Math.max(8, window.innerWidth - rect.right))}px`;
  menu.hidden = false;
  menuCompte.ouvert = true;
  avatar.setAttribute('aria-expanded', 'true');

  const entrees = entreesMenuCompte();
  (focus === 'dernier' ? entrees[entrees.length - 1] : entrees[0])?.focus?.();
}

/**
 * Ferme le menu. `rendreFocus` remet le focus sur l'avatar — à Échap, au choix
 * d'une entrée, et au clic à côté quand le focus n'est parti nulle part
 * ailleurs.
 */
function fermerMenuCompte({ rendreFocus = false } = {}) {
  const menu = $('menu-compte');
  if (!menu || !menuCompte.ouvert) return;
  menuCompte.ouvert = false;
  menu.hidden = true;
  $('tb-profil')?.setAttribute('aria-expanded', 'false');
  if (rendreFocus) $('tb-profil')?.focus?.();
}

/** Une entrée choisie : le menu se ferme, le focus revient à l'avatar, puis le geste. */
function choisirMenuCompte(choix) {
  fermerMenuCompte({ rendreFocus: true });
  if (choix === 'profil') showView('profil');
  else if (choix === 'admin') showView('admin');
  else if (choix === 'deconnexion') logout();
}

/** Les flèches sur l'avatar ouvrent le menu sur sa première ou sa dernière entrée. */
function clavierAvatar(event) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  ouvrirMenuCompte({ focus: event.key === 'ArrowUp' ? 'dernier' : 'premier' });
}

/** Le clavier dans le menu ouvert. */
function clavierMenuCompte(event) {
  const entrees = entreesMenuCompte();
  if (!entrees.length) return;
  const ici = entrees.indexOf(document.activeElement);
  const aller = (i) => entrees[(i + entrees.length) % entrees.length].focus();
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    aller(ici + 1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    aller(ici < 0 ? entrees.length - 1 : ici - 1);
  } else if (event.key === 'Home') {
    event.preventDefault();
    aller(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    aller(entrees.length - 1);
  } else if (event.key === 'Escape') {
    // Échap ne ferme QUE le menu : le gestionnaire commun fermerait aussi une
    // fenêtre ouverte derrière lui.
    event.preventDefault();
    event.stopPropagation();
    fermerMenuCompte({ rendreFocus: true });
  } else if (event.key === 'Tab') {
    fermerMenuCompte();
  }
}

// Fermé au clic à côté : tout clic hors du menu et hors de l'avatar. Le focus
// revient à l'avatar s'il n'est pas parti sur ce qu'on vient de cliquer.
document.addEventListener('click', (event) => {
  if (!menuCompte.ouvert) return;
  if ($('menu-compte')?.contains(event.target)) return;
  if ($('tb-profil')?.contains(event.target)) return;
  const actif = document.activeElement;
  const nullePart = !actif || actif === document.body || !!$('menu-compte')?.contains(actif);
  fermerMenuCompte({ rendreFocus: nullePart });
});

// ---------------------------------------------------------------------------
// Catalogue des connecteurs
//
// Partagé par le Store, l'accueil et le profil : une seule lecture, un seul
// état. `state.connectors` porte la vue de l'utilisateur COURANT — le serveur
// filtre déjà ce à quoi son compte a droit.
// ---------------------------------------------------------------------------

async function loadConnectors() {
  // 0.2.23 : les trois lectures partent ensemble — elles ne dépendent pas
  // l'une de l'autre, et s'attendaient à la file avant le premier écran.
  const [data, carnet, caps] = await Promise.all([
    api('/connectors'),
    // 0.2.13 : le carnet du compte, pour le choix de la fiche. Son absence (un
    // serveur plus ancien) n'empêche rien : la fiche garde ses champs.
    api('/carnet').catch(() => ({ entrees: [] })),
    // Ce que le serveur peut faire, pas ce qu'on espère qu'il puisse faire : les
    // paquets système du navigateur distant peuvent manquer, le conteneur être à
    // court de mémoire, une autre connexion tourner déjà. C'est cette réponse
    // qui grise le bouton AVEC son explication, plutôt que de le laisser échouer.
    // Son échec n'est pas bloquant : on retombe alors sur le repli par fichier.
    api('/connectors/remote-login/capabilities').catch(() => ({
      available: false,
      busy: false,
      reason:
        'État du navigateur distant indisponible — utilisez un fichier de session.',
    })),
  ]);
  state.connectors = data.connectors;
  state.carnet = carnet.entrees || [];
  // Catégories et comptes viennent du serveur : une liste écrite en dur ici
  // aurait été à tenir à jour à chaque catégorie ajoutée, et le compte affiché
  // aurait pu diverger de ce que la grille montre réellement.
  state.categories = data.categories || [];
  state.storeCounts = data.counts || { available: 0, planned: 0 };

  state.remoteLogin.caps = caps;

  return state.connectors;
}

function installedConnectors() {
  return state.connectors.filter((c) => c.installed);
}

// ---------------------------------------------------------------------------
// Accueil — tableau de bord configurable
//
// Structure, libellés et comportements viennent de docs/accueil-reference.html
// (maquette validée). Les deux boutons « Aides à la revue » de la maquette
// n'existent volontairement pas ici : ils n'étaient là que pour la relecture.
// ---------------------------------------------------------------------------

const home = {
  /** Dernière réponse de GET /api/home. */
  data: null,
  /** Blocs, dans l'ordre choisi par l'utilisateur. */
  widgets: [],
  /** Bloc en cours de déplacement (glisser-déposer). */
  dragId: null,
  /**
   * Verrous en vigueur, tels que le serveur les a calculés :
   * `adminAllowed` (autorisation de l'administrateur), `personalLock`
   * (« Figer mon accueil »), `canCustomize` (les deux réunis).
   */
  access: { adminAllowed: true, personalLock: false, canCustomize: true },
  /**
   * Page courante des deux blocs paginés, par identifiant de bloc.
   *
   * Gardée en mémoire et non dans l'URL : c'est un tableau de bord, pas une
   * page qu'on partage par lien. Elle est en revanche RECALÉE à chaque rendu
   * (voir `pageDe`), pour qu'une synchronisation qui vide une liste ne laisse
   * pas l'utilisateur devant une page 4 devenue inexistante.
   */
  pages: { sync: 1, documents: 1 },
};

/** Lignes par page du bloc — chacun le sien, réglé dans « Personnaliser l'accueil ». */
function taillePage(bloc) {
  return pageSizeCourante(bloc);
}

/**
 * La page réellement affichable pour un bloc, et ses bornes.
 *
 * Recale la page demandée dans ce qui existe : trois documents supprimés, et
 * la page 2 n'a plus lieu d'être. Sans ce recalage, le bloc afficherait le
 * vide sans dire pourquoi — et sans donner le moyen d'en sortir.
 */
function pageDe(bloc, total) {
  const parPage = taillePage(bloc);
  const pages = Math.max(1, Math.ceil(total / parPage));
  const page = Math.min(Math.max(1, home.pages[bloc] || 1), pages);
  home.pages[bloc] = page;
  return { page, pages, parPage, debut: (page - 1) * parPage, fin: page * parPage };
}

/** Change de page dans un bloc, puis redessine l'accueil. */
function pagerBloc(bloc, page) {
  home.pages[bloc] = Number(page) || 1;
  renderHomeWidgets();
}

/**
 * Le pied de pagination — rien du tout quand tout tient sur une page.
 *
 * Une pagination qui s'affiche pour une seule page est un bouton mort : elle
 * n'apprend rien et prend la place de ce qu'on est venu voir.
 */
function paginationHtml(bloc, { page, pages }, libelle, total) {
  if (pages <= 1) return '';
  return `<div class="pager">
    <button class="pager-btn" ${page <= 1 ? 'disabled' : ''}
            onclick="pagerBloc('${esc(bloc)}', ${page - 1})" aria-label="Page précédente">‹</button>
    <span class="pager-state">Page ${page} sur ${pages} · ${fmt.number(total)} ${esc(libelle)}</span>
    <button class="pager-btn" ${page >= pages ? 'disabled' : ''}
            onclick="pagerBloc('${esc(bloc)}', ${page + 1})" aria-label="Page suivante">›</button>
  </div>`;
}

/** Largeurs proposées ; le serveur renvoie la même liste dans /api/home. */
const WIDGET_SPANS = [
  { value: 12, label: '1', title: 'Ligne entière' },
  { value: 6, label: '½', title: 'Une demi-ligne' },
  { value: 4, label: '⅓', title: 'Un tiers' },
  { value: 3, label: '¼', title: 'Un quart' },
];

/** Poignée de déplacement : grille de six points, pas deux colonnes de trois. */
const ICON_GRIP =
  '<svg width="13" height="15" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">' +
  '<circle cx="3" cy="3" r="1.4"/><circle cx="9" cy="3" r="1.4"/>' +
  '<circle cx="3" cy="8" r="1.4"/><circle cx="9" cy="8" r="1.4"/>' +
  '<circle cx="3" cy="13" r="1.4"/><circle cx="9" cy="13" r="1.4"/></svg>';

/** Icônes des en-têtes de blocs, reprises de la maquette. */
const WIDGET_ICONS = {
  grid: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
  chart: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 5-7"/></svg>',
  sync: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.5 9a9 9 0 0114.5-3.4L23 10M1 14l5.1 4.4A9 9 0 0020.5 15"/></svg>',
  alert: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"/></svg>',
  doc: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/></svg>',
  cloud: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.5 19H9a7 7 0 116.7-9h.8a4.5 4.5 0 010 9z"/></svg>',
};

const ICON_DOWNLOAD =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>';

async function loadHome() {
  home.data = await api('/home');
  home.widgets = uniqueWidgets(home.data.widgets);
  home.access = home.data.access || home.access;
  return home.data;
}

/**
 * Un bloc, une fois. Pas deux.
 *
 * Le lot 3 a affiché « Erreurs et alertes » en double sur l'accueil de
 * production. Le serveur ne peut plus produire de doublon (server/home.js
 * construit la liste depuis son catalogue), mais l'interface ne le croit pas
 * sur parole : si un identifiant revient, il est écarté et signalé dans la
 * console plutôt que rendu une seconde fois.
 *
 * @param {Array<{id: string}>} widgets
 */
function uniqueWidgets(widgets) {
  const seen = new Set();
  const kept = [];
  for (const widget of widgets || []) {
    if (!widget || seen.has(widget.id)) {
      console.warn('accueil : bloc en double ignoré', widget?.id);
      continue;
    }
    seen.add(widget.id);
    kept.push(widget);
  }
  return kept;
}

/**
 * La structure de l'accueil pendant le chargement (lot 72).
 *
 * L'accueil arrivait VIDE le temps que /home réponde. Dès l'arrivée, la grille
 * montre des blocs gris aux emplacements des blocs par défaut — mêmes classes
 * `.widget` et `.w-span-*` que les vrais : le contenu prend leur place sans
 * saut de mise en page. Aucune requête ici, c'est de l'affichage pur ; et le
 * squelette ne s'affiche qu'à la PREMIÈRE arrivée — au retour sur l'accueil,
 * les blocs d'une visite précédente restent visibles pendant que les données
 * se rafraîchissent, les remplacer par du gris serait un pas en arrière.
 */
const SQUELETTE_ACCUEIL = [
  { icon: 'grid', span: 12, lignes: 2 },
  { icon: 'chart', span: 12, lignes: 3 },
  { icon: 'sync', span: 6, lignes: 3 },
  { icon: 'alert', span: 6, lignes: 3 },
  { icon: 'doc', span: 12, lignes: 3 },
];

function renderHomeSkeleton() {
  const blocs = SQUELETTE_ACCUEIL.map(
    (bloc) => `
      <div class="widget w-span-${bloc.span}" aria-hidden="true">
        <div class="widget-head">
          <div class="w-icon">${WIDGET_ICONS[bloc.icon] || ''}</div>
          <div class="w-title"><span class="skl-line skl-titre"></span></div>
        </div>
        <div class="widget-body">${'<div class="skl-line"></div>'.repeat(bloc.lignes)}</div>
      </div>`
  ).join('');
  // Un seul indicateur, en tête de grille : la structure grise seule pouvait
  // passer pour une page cassée — le texte et la rotation disent que la page
  // travaille. Le lecteur d'écran a droit au même fait que l'œil (role=status).
  $('home-widgets').innerHTML =
    `<div class="skl-chargement" role="status"><span class="spinner" aria-hidden="true"></span>Chargement en cours…</div>${blocs}`;
}

/** Charge puis rend l'accueil. Toute erreur reste lisible dans la page. */
async function renderHome() {
  if (!home.data) renderHomeSkeleton();
  // 0.2.28 : au retour sur l'accueil, les blocs de la visite précédente sont
  // déjà là — l'entrée des statistiques part tout de suite, sur eux, sans
  // attendre /home ; le rendu qui suit la réponse la prolonge sans la rejouer.
  else if (statsEntree.attendue) renderHomeWidgets();
  try {
    await loadHome();
  } catch (err) {
    $('home-widgets').innerHTML = `<div class="empty-state">Accueil indisponible — ${esc(err.message)}</div>`;
    return;
  }
  renderHomeHeader();
  renderAlerteStockage();
  renderHomeWidgets();
  // Les échecs planifiés non vus, relevés à l'ouverture de l'accueil : c'est
  // l'écran qu'on ouvre en arrivant, donc le moment le plus probable où une
  // notification a une chance d'être vue. Jamais bloquant.
  releverNotifications();
  // Une synchronisation déjà en route — lancée avant l'arrivée ici, ou
  // survivante d'un rechargement de page — redevient visible sur les cartes
  // (lot 35). Jamais bloquant non plus.
  surveillerSynchronisation();
}

/**
 * Le bandeau « plus aucun espace de stockage » — au-dessus de tout le reste.
 *
 * ─── Pourquoi ici, et pas dans l'écran Stockage (lot 26) ─────────────────────
 *
 * L'espace de stockage de crabe se supprime désormais comme un cloud. On peut
 * donc se retrouver sans aucune destination — et dans cet état, crabe REFUSE
 * de récupérer quoi que ce soit : télécharger des factures pour les jeter
 * solliciterait le site d'un fournisseur pour rien.
 *
 * Le dire dans l'écran Stockage n'aurait pas suffi. Cet écran est réservé aux
 * administrateurs : un compte ordinaire verrait ses récupérations s'arrêter
 * sans qu'aucun écran de son périmètre ne lui en donne la raison. L'accueil est
 * le seul endroit que tout le monde ouvre.
 *
 * Le bandeau ne se ferme pas d'un clic : il n'y a rien à acquitter, il
 * disparaît quand un stockage redevient actif.
 */
function renderAlerteStockage() {
  const zone = $('home-alert');
  if (!zone) return;
  const alerte = home.data?.stockageAlerte;

  if (!alerte?.bloque) {
    zone.innerHTML = '';
    zone.hidden = true;
    return;
  }

  zone.hidden = false;
  zone.innerHTML = `<div class="home-alert" role="alert">
    <span class="home-alert-icon" aria-hidden="true">⚠</span>
    <div class="home-alert-text">
      <strong>Les récupérations sont suspendues.</strong>
      ${esc(alerte.message)}
    </div>
  </div>`;
}

function renderHomeHeader() {
  $('home-greeting').textContent = `Bonjour, ${home.data.user.username}`;
  // La date suit les réglages d'administration (fuseau, format).
  $('home-date').textContent = fmt.date(home.data.today);
  applyAvatar();
  renderCustomizeButton();
}

/**
 * Bouton « Personnaliser l'accueil » — icône seule.
 *
 * Grisé, mais toujours visible, quand l'administrateur a retiré
 * l'autorisation : même traitement que la 2FA désactivée du lot 1, pour que
 * l'utilisateur comprenne pourquoi il ne peut plus rien changer.
 */
function renderCustomizeButton() {
  const button = $('btn-customize');
  if (!button) return;

  const { adminAllowed, personalLock } = home.access;
  const label = !adminAllowed
    ? 'Personnalisation de l\'accueil — désactivée par l\'administrateur'
    : personalLock
      ? 'Accueil figé — ouvrez ce panneau et retirez « Figer mon accueil »'
      : 'Personnaliser l\'accueil';

  button.disabled = !adminAllowed;
  button.title = label;
  button.setAttribute('aria-label', label);
}

/** Sélecteur de largeur d'un bloc : quatre boutons, 1 · ½ · ⅓ · ¼. */
function spanPicker(widget) {
  const spans = home.data?.spans?.length ? home.data.spans : WIDGET_SPANS;
  return spans
    .map(
      (s) => `<button type="button" class="w-span-btn ${s.value === widget.span ? 'active' : ''}"
        title="${esc(s.title)}" aria-label="${esc(widget.title)} — ${esc(s.title)}"
        onclick="event.stopPropagation(); setHomeWidgetSpan('${esc(widget.id)}', ${s.value})"
      >${esc(s.label)}</button>`
    )
    .join('');
}

/** Réaffiche uniquement les blocs, sans rappeler le serveur. */
function renderHomeWidgets() {
  const editable = home.access.canCustomize;
  const container = $('home-widgets');
  container.classList.toggle('locked', !editable);

  container.innerHTML = uniqueWidgets(home.widgets)
    .filter((w) => w.enabled)
    .map(
      (w) => `
      <div class="widget w-span-${w.span || 12}" data-widget="${esc(w.id)}"
           ${editable
             ? `draggable="true"
           ondragstart="onWidgetDragStart(event, '${esc(w.id)}')"
           ondragover="onWidgetDragOver(event)"
           ondrop="onWidgetDrop(event, '${esc(w.id)}')"
           ondragend="onWidgetDragEnd(event)"`
             : ''}>
        <div class="widget-head">
          ${editable
            ? `<span class="drag-handle" title="Glisser pour réordonner">${ICON_GRIP}</span>`
            : ''}
          <div class="w-icon">${WIDGET_ICONS[w.icon] || ''}</div>
          ${w.id === 'errors'
            // Lot 106 : le titre du bloc mène à la page « Suivi d'actions ».
            // Un vrai lien : il s'ouvre aussi dans un nouvel onglet.
            ? `<a class="w-title w-title-lien" href="/suivi" onclick="event.preventDefault(); ouvrirSuivi();">${esc(w.title)} <span aria-hidden="true">→</span></a>`
            : `<div class="w-title">${esc(w.title)}</div>`}
          ${editable ? `<div class="w-span-picker">${spanPicker(w)}</div>` : ''}
        </div>
        <div class="widget-body">${widgetBody(w.id)}</div>
      </div>`
    )
    .join('');
  animerStatistiques();
}

function widgetBody(id) {
  if (id === 'connecteurs') return widgetConnectors();
  if (id === 'stats') return widgetStats();
  if (id === 'sync') return widgetSync();
  if (id === 'errors') return widgetErrors();
  if (id === 'documents') return widgetDocuments();
  if (id === 'destinations') return widgetDestinations();
  return '';
}

// --- a. Mes connecteurs -----------------------------------------------------

/**
 * Le sélecteur d'ordre d'un bloc de l'accueil (lot 25).
 *
 * ─── Où il est posé, et surtout où il ne l'est PAS ───────────────────────────
 *
 * Le lot 24 a posé l'ordre alphabétique sur six écrans. Deux seulement
 * reçoivent ce menu, et le recensement mérite d'être écrit ici plutôt que
 * découvert par quelqu'un qui se demandera pourquoi il manque ailleurs :
 *
 *   - **« Mes connecteurs » et « Synchronisation »** (ici) : ce sont les deux
 *     listes où l'on se demande vraiment « qu'est-ce que je viens d'ajouter ? »
 *     et « qu'est-ce qui a tourné en dernier ? ». Chacun garde SA clé.
 *   - **le Store** : on y vient chercher un service par son nom, dans un
 *     catalogue qu'on ne possède pas. Ni « ajout récent » ni « dernière
 *     synchro » n'y veulent dire quoi que ce soit.
 *   - **« Mes documents »**, **Applications** et **Logos** : ces écrans ont
 *     déjà un tri, par en-tête de colonne, mémorisé lui aussi par compte
 *     (préférences `sort.*`). Un second mécanisme à côté du premier ferait
 *     deux réglages concurrents sur le même écran.
 *   - **l'écran Stockage** : le stockage local d'abord puis les clouds par nom, sur
 *     quelques lignes. Un menu pour trois entrées est du bruit.
 *
 * La liste des ordres vient du SERVEUR (`home.data.trisCatalog`), qui est aussi
 * celui qui refuse les autres : ce menu ne peut donc pas proposer une valeur
 * que l'enregistrement rejetterait.
 */
function triSelect(bloc, valeur, onchange) {
  const ordres = home.data.trisCatalog || [];
  if (ordres.length < 2) return '';
  return `<label class="tri-select">
    <span class="tri-label">Trier par</span>
    <select id="tri-${esc(bloc)}" aria-label="Ordre d'affichage"
            onchange="${onchange}(this.value)">
      ${ordres
        .map(
          (o) => `<option value="${esc(o.id)}" ${o.id === valeur ? 'selected' : ''}>${esc(o.label)}</option>`
        )
        .join('')}
    </select>
  </label>`;
}

/**
 * Change l'ordre d'un bloc : on redessine tout de suite, on enregistre après.
 *
 * L'ordre s'applique même si l'enregistrement échoue — seule sa mémoire serait
 * perdue. L'inverse (attendre le serveur pour redessiner) ferait un menu qui
 * ne réagit pas au clic sur une connexion lente.
 *
 * ⚠ LE NOM DE LA FONCTION DE RENDU, ET D'OÙ VENAIT LE MAUVAIS
 *
 * Cette ligne appelait `renderWidgets()`, qui n'a jamais existé dans le
 * produit — une seule occurrence dans tout `web/`, et c'était cet appel. Le nom
 * vient de `docs/accueil-reference.html`, la maquette autonome de l'accueil, où
 * une fonction de ce nom existe bel et bien : il a été recopié avec le reste au
 * lot 25, dans le même commit que cette fonction. La vraie fonction du produit
 * s'appelle `renderHomeWidgets()` depuis le lot 3.
 *
 * Conséquence pour qui s'en sert : choisir un ordre dans le menu ne réordonnait
 * RIEN, et la ligne suivante n'était même pas atteinte — le réglage n'était donc
 * pas non plus enregistré.
 *
 * `node --check` ne voit pas ce défaut, et ne le verra jamais : un appel vers
 * une fonction absente est une erreur d'EXÉCUTION. C'est pour cela qu'un test
 * balaie désormais tout le front à la recherche des appels sans définition
 * (test/lot27-regressions.test.js).
 */
function changerTri(bloc, cle, valeur) {
  home.data[bloc] = valeur;
  renderHomeWidgets();
  savePref(cle, valeur, (message) => showToast(message));
}

function setConnecteursTri(valeur) {
  // Le tri se refait ICI et pas seulement au serveur : le bloc est redessiné
  // sans recharger /api/home, comme la bascule cartes/liste.
  home.data.connectors = trierServices(home.data.connectors, valeur);
  changerTri('connecteursTri', 'home.connecteurs.tri', valeur);
}

function setSyncTri(valeur) {
  home.data.sync = trierServices(home.data.sync, valeur);
  changerTri('syncTri', 'home.sync.tri', valeur);
}

/**
 * La MÊME règle de classement que le serveur (`server/connectors/tri.js`).
 *
 * Elle vit aux deux endroits parce qu'il le faut — le serveur trie ce qu'il
 * envoie, l'écran retrie sans recharger — et un test les tient d'accord sur le
 * même jeu de données. Deux règles qui divergeraient donneraient deux ordres
 * différents sur le même bloc selon qu'on vient de changer le menu ou de
 * rafraîchir la page (leçon du lot 24 sur l'ordre alphabétique).
 */
function trierServices(items, ordre) {
  const liste = [...(items || [])];
  // `comparerNoms` est une fonction de portée globale de web/fmt.js, comme
  // `trierParNom` et `esc` : elle n'est pas dans l'objet `fmt`.
  const parNom = (a, b) => comparerNoms(a?.name, b?.name);
  // Une date absente part à la fin : « jamais synchronisé » n'est pas
  // « synchronisé il y a très longtemps ».
  const recent = (x, y) => {
    const a = x ? Date.parse(x) : NaN;
    const b = y ? Date.parse(y) : NaN;
    if (!Number.isFinite(a) && !Number.isFinite(b)) return 0;
    if (!Number.isFinite(a)) return 1;
    if (!Number.isFinite(b)) return -1;
    return b - a;
  };

  if (ordre === 'ajout') return liste.sort((a, b) => recent(a.installedAt, b.installedAt) || parNom(a, b));
  if (ordre === 'synchro') return liste.sort((a, b) => recent(a.lastRunAt, b.lastRunAt) || parNom(a, b));
  if (ordre === 'documents') {
    return liste.sort((a, b) => (Number(b.documentCount) || 0) - (Number(a.documentCount) || 0) || parNom(a, b));
  }
  return liste.sort(parNom);
}

function widgetConnectors() {
  // La pastille (lot 91) prend la couleur de la cause — orange pour une
  // session expirée, rouge pour une connexion refusée ou un autre échec — et
  // ses MOTS, dits au survol et aux lecteurs d'écran. La vignette s'atteint au
  // clavier (Tab, puis Entrée), comme un bouton.
  //
  // 0.2.29 : le bloc montre autant de vignettes que choisi dans le panneau de
  // l'accueil, dans l'ordre du tri. Les autres sont comptées — et parmi elles,
  // celles qui demandent un geste : une pastille « ! » ne doit pas disparaître
  // sans mot.
  const tous = home.data.connectors;
  const caches = tous.slice(lignesDuBloc('connecteurs'));
  const aVerifier = caches.filter((c) => c.alert).length;
  const tiles = tous
    .slice(0, lignesDuBloc('connecteurs'))
    .map((c) => {
      // Lot 111 : un site hors ligne n'appelle aucun geste (pas de « ! ») —
      // son icône passe en gris, son étiquette le dit, et la dernière réussite
      // va au survol et aux lecteurs d'écran.
      const horsLigne = c.health?.code === 'hors-ligne';
      const etat = c.alert
        ? c.alertLabel || 'À vérifier'
        : horsLigne ? `${c.health.title} · ${c.health.horsLigne?.ligne || ''}`.replace(/ · $/, '') : '';
      const libelle = etat ? `${c.name} — ${etat}` : c.name;
      return `
      <div class="conn-item" role="button" tabindex="0" aria-label="${esc(libelle)}"
           onclick="openHomeConnector('${esc(c.id)}')"
           onkeydown="toucheVignette(event, '${esc(c.id)}')"
           title="${esc(libelle)}">
        <div class="conn-icon${classeIcone(c)}" style="background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}${
          c.alert
            ? `<span class="badge ${c.alertTone === 'amber' ? 'amber' : 'red'}" role="img" aria-label="${esc(etat)}">!</span>`
            : ''
        }</div>
        <div class="conn-name">${esc(c.name)}</div>
        ${horsLigne ? `<span class="cause-pill hors-ligne conn-etat" aria-hidden="true">${esc(c.health.title)}</span>` : ''}
      </div>`;
    })
    .join('');

  return `
    <div class="widget-tools">
      ${triSelect('connecteurs', home.data.connecteursTri, 'setConnecteursTri')}
    </div>
    <div class="conn-grid">${tiles}
    <div class="conn-item add" role="button" tabindex="0" aria-label="Ajouter un connecteur"
         onclick="showView('store')" onkeydown="toucheAjout(event)" title="Ajouter un connecteur">
      <div class="conn-icon">+</div>
      <div class="conn-name">Ajouter</div>
    </div>
  </div>${
    caches.length
      ? `<div class="conn-plus">Et ${caches.length} autre${caches.length > 1 ? 's' : ''} connecteur${caches.length > 1 ? 's' : ''}${
          aVerifier ? `, dont ${aVerifier} à vérifier` : ''
        }.</div>`
      : ''
  }`;
}

/** Entrée ou Espace sur une vignette de l'accueil : le même geste que le clic (lot 91). */
function toucheVignette(event, id) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  openHomeConnector(id);
}

/** Entrée ou Espace sur la vignette « Ajouter » : le Store, comme au clic. */
function toucheAjout(event) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  showView('store');
}

/**
 * Clic sur une icône de l'accueil.
 *
 * Un connecteur qui attend un geste ouvre la fiche EN MODE SAISIE : le geste
 * qui le débloque est là, tout de suite. Un connecteur en état de marche ouvre
 * l'aperçu de ses documents. Dans les deux cas, ce qui s'ouvre est ce que
 * l'utilisateur venait chercher.
 */
async function openHomeConnector(id) {
  if (!state.connectors.length) await loadConnectors();
  const connector = state.connectors.find((c) => c.id === id);
  // Lot 106 : seul un service JAMAIS configuré ouvre sa fiche en saisie — il
  // n'a encore rien à montrer. Une session expirée, une connexion refusée, un
  // échec ouvrent la modale, dont le bandeau porte « Se reconnecter ».
  if (connector && ['not-configured', 'available'].includes(connector.health?.code)) {
    return void openModal(id, { edit: true });
  }
  openQuickview(id);
}

// --- b. Statistiques --------------------------------------------------------

/**
 * Les cinq compteurs — chacun dit ce qu'il compte (lot 97).
 *
 * Mesurés un à un contre la base de production le 06/10/2026 : « factures
 * ce mois-ci » comptait des documents anciens redéposés et coupait le mois à
 * minuit UTC, « connecteur(s) actif(s) » oubliait les services en défaut
 * (41 pour 45 vignettes), et la dernière réussite datait de son DÉBUT. Les
 * chiffres se calculent dans `server/home.js` (`stats`) ; ici, les mots, et
 * une phrase au survol qui dit ce qui est compté. Ce ne sont pas toutes des
 * factures — attestations, relevés, tickets de caisse : « documents ».
 */
function widgetStats() {
  const s = home.data.stats;
  const boxes = [
    [fmt.number(s.invoicesThisMonth), 'document(s) récupéré(s) ce mois-ci',
      'Les nouveaux documents que vos récupérations ont rapportés depuis le 1er du mois.'],
    [fmt.number(s.invoicesTotal), 'document(s) au total',
      'Tous les documents que crabe garde pour vous, tous services confondus.'],
    [fmt.bytes(s.bytes), 'poids de vos documents',
      'La place que prend un exemplaire de chacun de vos documents ; chaque espace de stockage garde le sien.'],
    [fmt.number(s.activeConnectors), 'connecteur(s) actif(s)',
      'Les services installés qui ne sont pas en pause — ceux de « Mes connecteurs ».'],
  ];

  return `<div class="stats-row">
    ${boxes
      .map(
        ([value, label, aide]) =>
          `<div class="stat-box" title="${esc(aide)}"><div class="stat-val">${esc(value)}</div><div class="stat-label">${esc(label)}</div></div>`
      )
      .join('')}
    <div class="stat-box">
      <div class="stat-val small" title="${esc(fmt.exact(s.lastSuccessAt))}">
        ${esc(s.lastSuccessAt ? fmt.relative(s.lastSuccessAt) : 'jamais')}
      </div>
      <div class="stat-label">dernière récupération réussie</div>
    </div>
  </div>
  ${graphiques(s)}`;
}

// --- b bis. Les deux graphiques ---------------------------------------------
//
// ─── Pourquoi du SVG écrit à la main ────────────────────────────────────────
//
// Aucune dépendance n'est ajoutée pour dessiner deux graphiques. C'est la même
// décision qu'au lot 6, qui a écrit son relais WebSocket plutôt que d'ajouter
// « ws » : `package-lock.json` n'a pas bougé depuis des lots, et une
// bibliothèque de graphiques pèse plus lourd que tout le reste du front réuni.
//
// ─── Les trois pièges d'un graphique dans un bloc redimensionnable ──────────
//
//   1. **le thème** — une couleur écrite en dur est lisible dans l'un des deux
//      thèmes et invisible dans l'autre. Tout vient donc des variables CSS,
//      qui basculent avec le thème ; `fill="var(--accent)"` fonctionne dans un
//      SVG écrit dans la page, ce qui n'est pas vrai d'un fichier .svg externe.
//   2. **la largeur** — le bloc va du quart de ligne à la ligne entière. Le
//      SVG se met à l'échelle par son `viewBox`… et son texte avec lui : à un
//      quart de ligne, un libellé de 10 px devient illisible. Les libellés
//      sortent donc du SVG et sont posés en HTML sous les barres, dans une
//      grille de même découpe : ils gardent leur taille, quoi qu'il arrive.
//   3. **le vide** — un compte sans facture ne doit pas afficher deux cadres
//      vides et muets, mais une phrase, comme les autres blocs le font déjà.

/** Les initiales des mois, pour les blocs trop étroits pour trois lettres. */
const MOIS_COURTS = ['jan', 'fév', 'mar', 'avr', 'mai', 'juin',
  'juil', 'août', 'sep', 'oct', 'nov', 'déc'];
const MOIS_LONGS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

/** Combien de connecteurs le second graphique détaille avant de regrouper. */
const CONNECTEURS_AFFICHES = 8;

/**
 * Catalogue de repli des graphiques — celui qui fait foi vient de `/api/home`.
 *
 * Le titre est EXACTEMENT celui écrit au-dessus du graphique : la case à cocher
 * et ce qu'elle affiche doivent porter le même nom, sinon il faut décocher pour
 * comprendre laquelle des deux on vient d'éteindre.
 */
const STATS_CHARTS = [
  { id: 'mois', title: 'Documents par mois' },
  { id: 'connecteurs', title: 'Répartition par service' },
  { id: 'stockage', title: 'Poids des documents par service' },
  { id: 'connecteurs-temps', title: 'Services connectés au fil du temps' },
  { id: 'executions', title: 'Récupérations réussies et échouées' },
];

/** Formes possibles, en repli : celles du serveur font foi (c'est lui qui refuse). */
const STATS_CHART_TYPES = { mois: ['barres', 'courbe'], connecteurs: ['barres', 'anneau'] };

function statsChartsCatalog() {
  return home.data?.statsChartsCatalog?.length ? home.data.statsChartsCatalog : STATS_CHARTS;
}

function statsTypeCatalog() {
  return home.data?.statsTypeCatalog || STATS_CHART_TYPES;
}

/** La forme retenue pour un graphique, ou la première de sa liste. */
function statsChartType(id) {
  const formes = statsTypeCatalog()[id] || [];
  const memorise = prefs.values[`home.stats.type.${id}`] ?? home.data?.statsChartTypes?.[id];
  return formes.includes(memorise) ? memorise : formes[0] || 'barres';
}

/**
 * Change la forme d'un graphique.
 *
 * Même schéma que la taille de page : on redessine tout de suite — un dessin
 * se juge à l'œil —, et si le serveur refuse, l'affichage REVIENT à la forme
 * d'avant et le refus est dit. Laisser à l'écran une forme que le serveur n'a
 * pas retenue la ferait disparaître au rechargement suivant, sans explication.
 */
function setStatsChartType(id, type) {
  const formes = statsTypeCatalog()[id] || [];
  const avant = statsChartType(id);
  if (!formes.includes(type)) return;

  const poser = (valeur) => {
    prefs.values[`home.stats.type.${id}`] = valeur;
    if (home.data?.statsChartTypes) home.data.statsChartTypes[id] = valeur;
    renderHomeWidgets();
    renderHomePanel();
  };

  poser(type);
  savePref(`home.stats.type.${id}`, type, (message) => {
    showToast(message);
    poser(avant);
  });
}

/**
 * Les graphiques que ce compte a retenus, dans l'ordre du catalogue.
 *
 * L'ordre vient du catalogue et non de ce qui est mémorisé : cocher les deux
 * cases dans un sens ou dans l'autre doit donner le même accueil.
 */
function statsChartsChoisis() {
  const memorise = prefs.values['home.stats.charts'];
  const retenus = Array.isArray(memorise)
    ? memorise
    : home.data?.statsCharts || statsChartsCatalog().map((c) => c.id);
  return statsChartsCatalog()
    .map((c) => c.id)
    .filter((id) => retenus.includes(id));
}

/**
 * Les graphiques du bloc « Statistiques », ou rien du tout.
 *
 * Trois situations, et une seule d'entre elles mérite une phrase :
 *
 *   1. **aucun graphique demandé** — le bloc s'arrête à ses compteurs. Pas de
 *      cadre vide, et surtout pas de phrase pour expliquer une absence que
 *      l'utilisateur vient lui-même de régler : il le sait, il l'a décochée ;
 *   2. **des graphiques demandés, mais pas une seule facture** — là, l'absence
 *      n'est pas voulue, et se taire laisserait croire à une panne. On le dit ;
 *   3. **le cas ordinaire** — on dessine ce qui a été demandé.
 */
function graphiques(s) {
  const choisis = statsChartsChoisis();
  if (!choisis.length) return '';

  // ⚠ Le vide se juge graphique par graphique depuis le lot 20, et plus « y
  // a-t-il des factures ? ». Deux des trois graphiques ajoutés ne parlent pas
  // de factures : quelqu'un qui vient de brancher trois services sans avoir
  // encore rien récupéré doit voir sa courbe de services, pas une phrase qui
  // lui dit d'attendre.
  //
  // La phrase générale ne sort donc que si TOUT ce qui est demandé est vide :
  // sinon on dessine, et un graphique sans donnée dit lui-même pourquoi, dans
  // son propre cadre — jamais un cadre vide et muet.
  if (choisis.every((id) => statistiqueVide(id, s))) {
    return `<div class="empty-state charts-empty">
      Rien à représenter pour l'instant : les graphiques apparaîtront dès la
      première récupération réussie.
    </div>`;
  }

  const dessin = {
    mois: () =>
      statsChartType('mois') === 'courbe'
        ? courbeParMois(s.parMois || [])
        : graphiqueParMois(s.parMois || []),
    connecteurs: () =>
      statsChartType('connecteurs') === 'anneau'
        ? anneauParConnecteur(s.parConnecteur || [], s.invoicesTotal)
        : graphiqueParConnecteur(s.parConnecteur || [], s.invoicesTotal),
    stockage: () => graphiqueStockage(s.stockageParConnecteur || [], s.bytes),
    'connecteurs-temps': () => courbeConnecteurs(s.connecteursDansLeTemps || []),
    executions: () => graphiqueExecutions(s.executionsParMois || []),
  };

  // Un seul graphique reprend toute la largeur : la grille à deux colonnes
  // laisserait sinon une moitié de bloc vide à côté de lui.
  return `<div class="charts${choisis.length === 1 ? ' seul' : ''}">
    ${choisis.map((id) => (dessin[id] ? dessin[id]() : '')).join('')}
  </div>`;
}

/** Ce graphique-là a-t-il quelque chose à montrer ? */
function statistiqueVide(id, s) {
  if (id === 'connecteurs-temps') {
    return !(s.connecteursDansLeTemps || []).some((p) => p.count > 0);
  }
  if (id === 'executions') {
    return !(s.executionsParMois || []).some((p) => p.ok || p.ko);
  }
  // Les trois autres comptent des factures.
  return !s.invoicesTotal;
}

/** Le cadre d'un graphique qui n'a rien à montrer : il DIT pourquoi. */
function chartVide(titre, phrase) {
  return `<div class="chart">
    <div class="chart-title">${esc(titre)}</div>
    <div class="chart-empty">${esc(phrase)}</div>
  </div>`;
}

/** « 2026-03 » → { libelleCourt: 'mar', libelleLong: 'mars 2026' }. */
function moisLisible(periode) {
  const [annee, mois] = String(periode).split('-');
  const index = Number(mois) - 1;
  return {
    court: MOIS_COURTS[index] || '?',
    long: `${MOIS_LONGS[index] || periode} ${annee}`,
  };
}

/**
 * Documents par mois — barres verticales sur les douze derniers mois, chaque
 * document à la date qu'il porte (lot 97 : « Factures par mois » jusque-là,
 * pour des attestations et des relevés aussi).
 *
 * L'échelle part de zéro et monte au plus haut mois, jamais à un maximum
 * choisi d'avance : trois factures un mois et quatre le suivant doivent se
 * voir, et une échelle figée les écraserait toutes les deux en bas du cadre.
 */
function graphiqueParMois(series) {
  const H = 120;           // hauteur du dessin, dans le repère du SVG
  const COL = 40;          // largeur d'une colonne (12 colonnes = 480)
  const W = COL * series.length;
  const max = Math.max(1, ...series.map((m) => m.count));

  const barres = series
    .map((m, i) => {
      const hauteur = Math.round((m.count / max) * (H - 10));
      const { long } = moisLisible(m.periode);
      // Un mois à zéro garde un trait de deux pixels : la colonne reste
      // visible et survolable, et l'absence se lit comme une valeur.
      const h = Math.max(m.count ? 4 : 2, hauteur);
      return `<rect x="${i * COL + 9}" y="${H - h}" width="${COL - 18}" height="${h}" rx="3"
        fill="${m.count ? 'var(--accent)' : 'var(--border-strong)'}"
      ><title>${esc(long)} — ${m.count} document(s) daté(s) de ce mois</title></rect>`;
    })
    .join('');

  const libelles = series
    .map((m) => `<span>${esc(moisLisible(m.periode).court)}</span>`)
    .join('');

  return `<div class="chart">
    <div class="chart-title">Documents par mois <span class="chart-max">max ${fmt.number(max)}</span></div>
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"
         role="img" aria-label="Nombre de documents par mois sur les douze derniers mois">
      <line x1="0" y1="${H}" x2="${W}" y2="${H}" stroke="var(--border)" stroke-width="1"/>
      ${barres}
    </svg>
    <div class="chart-labels" style="grid-template-columns:repeat(${series.length},1fr);">
      ${libelles}
    </div>
  </div>`;
}

/**
 * Répartition par connecteur — barres horizontales.
 *
 * Horizontales et non en anneau : un anneau demande une légende à côté, et
 * cette légende ne tient pas dans un bloc au quart de ligne. Une barre porte
 * son nom sur la même ligne qu'elle, à toutes les largeurs.
 *
 * Chaque barre garde la couleur de son service — celle des pastilles partout
 * ailleurs dans l'interface. C'est ce qui rend le graphique reconnaissable
 * sans le lire.
 */
function graphiqueParConnecteur(series, total) {
  const visibles = series.slice(0, CONNECTEURS_AFFICHES);
  const reste = series.slice(CONNECTEURS_AFFICHES);
  const max = Math.max(1, ...visibles.map((c) => c.count));

  const lignes = visibles
    .map((c) => {
      // Le pourcentage se lit par rapport au TOTAL (« ce service pèse un
      // quart de mes documents »), la longueur de la barre par rapport au
      // plus fourni — sans quoi, avec un service à 90 %, les autres seraient
      // des traits invisibles.
      const part = Math.round((c.count / total) * 100);
      const largeur = Math.max(2, Math.round((c.count / max) * 100));
      return `<div class="chart-row" title="${esc(c.name)} — ${c.count} document(s), ${part} % du total">
        <span class="chart-row-name">${esc(c.name)}</span>
        <svg class="chart-row-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
          <rect x="0" y="0" width="${largeur}" height="10" rx="2" fill="${esc(c.color)}"/>
        </svg>
        <span class="chart-row-val">${fmt.number(c.count)}</span>
      </div>`;
    })
    .join('');

  const note = reste.length
    ? `<div class="chart-note">et ${reste.length} autre(s) service(s), ${fmt.number(
        reste.reduce((n, c) => n + c.count, 0)
      )} document(s)</div>`
    : '';

  return `<div class="chart">
    <div class="chart-title">Répartition par service</div>
    <div class="chart-rows" role="img"
         aria-label="Nombre de factures par service">${lignes}</div>
    ${note}
  </div>`;
}

// --- b ter. Les formes au choix, et les trois graphiques du lot 20 ----------
//
// Mêmes contraintes qu'au lot 18, et elles n'ont pas bougé : SVG écrit à la
// main, aucune dépendance, couleurs prises aux variables CSS (donc justes dans
// les deux thèmes), et libellés posés en HTML SOUS le dessin — un `viewBox`
// mis à l'échelle emporterait le texte avec lui, et à un quart de ligne un
// libellé de 10 px devient illisible.
//
// ⚠ Un piège de plus, propre aux COURBES : `preserveAspectRatio="none"` étire
// le repère, et il étire aussi l'épaisseur du trait — une courbe dans un bloc
// large devient un fil, dans un bloc étroit un boudin. D'où
// `vector-effect="non-scaling-stroke"` sur chaque tracé : l'épaisseur reste
// celle qu'on a écrite, quelle que soit la largeur du bloc.

/** Le tracé d'une série, en coordonnées du repère du SVG. */
function pointsDeCourbe(valeurs, largeur, hauteur, max) {
  const n = valeurs.length;
  if (!n) return '';
  // Un seul point ne fait pas une ligne : on le pose au milieu, et le cercle
  // qui l'accompagne le rend visible malgré tout.
  const pas = n > 1 ? largeur / (n - 1) : 0;
  return valeurs
    .map((v, i) => {
      const x = n > 1 ? i * pas : largeur / 2;
      const y = hauteur - (v / max) * (hauteur - 10);
      return `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;
    })
    .join(' ');
}

/**
 * Documents par mois, en COURBE.
 *
 * Même série, même échelle et mêmes libellés que la version en barres : seule
 * la forme change. Une courbe se lit mieux quand on cherche une tendance, des
 * barres quand on compare deux mois — c'est exactement pourquoi le choix
 * existe, et pourquoi il ne change rien d'autre.
 */
function courbeParMois(series) {
  if (!series.length) return chartVide('Documents par mois', 'Aucun mois à représenter.');

  const H = 120;
  const W = 480;
  const max = Math.max(1, ...series.map((m) => m.count));
  const points = pointsDeCourbe(series.map((m) => m.count), W, H, max);

  // Les repères sont dessinés APRÈS le tracé pour rester au-dessus, et ils
  // portent l'infobulle : sur une courbe, il n'y a rien d'autre à survoler.
  const reperes = series
    .map((m, i) => {
      const x = series.length > 1 ? (i * W) / (series.length - 1) : W / 2;
      const y = H - (m.count / max) * (H - 10);
      const { long } = moisLisible(m.periode);
      return `<circle cx="${Math.round(x * 100) / 100}" cy="${Math.round(y * 100) / 100}" r="3"
        fill="var(--accent)" vector-effect="non-scaling-stroke"
      ><title>${esc(long)} — ${m.count} document(s) daté(s) de ce mois</title></circle>`;
    })
    .join('');

  const libelles = series
    .map((m) => `<span>${esc(moisLisible(m.periode).court)}</span>`)
    .join('');

  return `<div class="chart">
    <div class="chart-title">Documents par mois <span class="chart-max">max ${fmt.number(max)}</span></div>
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"
         role="img" aria-label="Nombre de documents par mois sur les douze derniers mois">
      <line x1="0" y1="${H}" x2="${W}" y2="${H}" stroke="var(--border)" stroke-width="1"
            vector-effect="non-scaling-stroke"/>
      <polyline points="${points}" fill="none" stroke="var(--accent)" stroke-width="2"
                stroke-linejoin="round" stroke-linecap="round"
                vector-effect="non-scaling-stroke"/>
      ${reperes}
    </svg>
    <div class="chart-labels" style="grid-template-columns:repeat(${series.length},1fr);">
      ${libelles}
    </div>
  </div>`;
}

/** Combien de parts un anneau détaille avant de regrouper le reste. */
const ANNEAU_PARTS = 6;

/**
 * Répartition par service, en ANNEAU.
 *
 * ─── Comment il est dessiné, et pourquoi comme ça ───────────────────────────
 *
 * Par `stroke-dasharray` sur des cercles superposés, pas par des arcs calculés
 * en trigonométrie. Un arc SVG demande de placer deux points sur un cercle et
 * de choisir le bon drapeau de sens — trois occasions de se tromper, dont une
 * qui ne se voit qu'au-delà de 50 % (`large-arc-flag`), c'est-à-dire seulement
 * chez les comptes à service dominant. Le tiret, lui, est une longueur : il ne
 * peut pas se tromper de côté.
 *
 * ⚠ Le `viewBox` est CARRÉ et `preserveAspectRatio` reste par défaut : un
 * anneau étiré devient une ellipse, et une part de 25 % n'a plus l'air d'un
 * quart. C'est le seul graphique de l'accueil qui ne s'étire pas.
 *
 * La légende est en HTML sous l'anneau, et non dans le SVG — c'était la
 * réserve du lot 18 contre l'anneau, et c'est ce qui la lève : posée en HTML,
 * elle garde sa taille et passe à la ligne, y compris dans un bloc au quart de
 * ligne.
 */
function anneauParConnecteur(series, total) {
  if (!series.length || !total) {
    return chartVide('Répartition par service', 'Aucun document à répartir.');
  }

  const visibles = series.slice(0, ANNEAU_PARTS);
  const reste = series.slice(ANNEAU_PARTS);
  const resteCount = reste.reduce((n, c) => n + c.count, 0);
  const parts = resteCount
    ? [...visibles, { id: '__reste', name: `${reste.length} autre(s) service(s)`, color: 'var(--border-strong)', count: resteCount }]
    : visibles;

  const R = 40;
  const CIRC = 2 * Math.PI * R;
  let parcouru = 0;

  const arcs = parts
    .map((c) => {
      const longueur = (c.count / total) * CIRC;
      // L'offset est CUMULÉ sur les longueurs exactes, jamais sur des
      // pourcentages arrondis : six parts arrondies au point près laisseraient
      // un liseré de fond visible entre la dernière et la première.
      const decalage = -parcouru;
      parcouru += longueur;
      const part = Math.round((c.count / total) * 100);
      return `<circle cx="50" cy="50" r="${R}" fill="none" stroke="${esc(c.color)}"
        stroke-width="16" stroke-dasharray="${longueur.toFixed(3)} ${(CIRC - longueur).toFixed(3)}"
        stroke-dashoffset="${decalage.toFixed(3)}" transform="rotate(-90 50 50)"
      ><title>${esc(c.name)} — ${c.count} document(s), ${part} % du total</title></circle>`;
    })
    .join('');

  const legende = parts
    .map(
      (c) => `<div class="chart-legend-item" title="${esc(c.name)} — ${c.count} document(s)">
        <span class="chart-legend-dot" style="background:${esc(c.color)};"></span>
        <span class="chart-legend-name">${esc(c.name)}</span>
        <span class="chart-legend-val">${fmt.number(c.count)}</span>
      </div>`
    )
    .join('');

  return `<div class="chart">
    <div class="chart-title">Répartition par service</div>
    <svg class="chart-donut" viewBox="0 0 100 100" role="img"
         aria-label="Répartition des factures par service">
      ${arcs}
      <text x="50" y="50" text-anchor="middle" dominant-baseline="central"
            font-size="13" font-weight="600" fill="var(--text)">${esc(fmt.number(total))}</text>
    </svg>
    <div class="chart-legend">${legende}</div>
  </div>`;
}

/**
 * Poids des documents par service — barres horizontales, en octets (lot 97 :
 * « Espace occupé par service » jusque-là, sans dire occupé où).
 *
 * Le même dessin que la répartition par nombre, et volontairement : ce sont
 * deux lectures du même classement, et les présenter différemment obligerait à
 * réapprendre à les lire. Ce qui change est l'unité — et elle est écrite en
 * clair sur chaque ligne, sans quoi « 1 240 » ne voudrait rien dire.
 */
function graphiqueStockage(series, total) {
  if (!series.length || !total) {
    return chartVide('Poids des documents par service', 'Aucun document stocké pour l\'instant.');
  }

  const visibles = series.slice(0, CONNECTEURS_AFFICHES);
  const reste = series.slice(CONNECTEURS_AFFICHES);
  const max = Math.max(1, ...visibles.map((c) => c.bytes));

  const lignes = visibles
    .map((c) => {
      const part = Math.round((c.bytes / total) * 100);
      const largeur = Math.max(2, Math.round((c.bytes / max) * 100));
      return `<div class="chart-row" title="${esc(c.name)} — ${esc(fmt.bytes(c.bytes))}, ${part} % du poids total, ${c.count} document(s)">
        <span class="chart-row-name">${esc(c.name)}</span>
        <svg class="chart-row-bar" viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true">
          <rect x="0" y="0" width="${largeur}" height="10" rx="2" fill="${esc(c.color)}"/>
        </svg>
        <span class="chart-row-val">${esc(fmt.bytes(c.bytes))}</span>
      </div>`;
    })
    .join('');

  const note = reste.length
    ? `<div class="chart-note">et ${reste.length} autre(s) service(s), ${esc(
        fmt.bytes(reste.reduce((n, c) => n + c.bytes, 0))
      )}</div>`
    : '';

  return `<div class="chart">
    <div class="chart-title">Poids des documents par service</div>
    <div class="chart-rows" role="img"
         aria-label="Poids des documents par service">${lignes}</div>
    ${note}
  </div>`;
}

/**
 * Services connectés au fil du temps — une courbe cumulée.
 *
 * ⚠ Elle ne peut que MONTER, et la note sous le graphique le dit. Une
 * désinstallation efface la ligne d'installation sans laisser de date : faire
 * redescendre la courbe demanderait une donnée que crabe n'a pas. Le taire
 * laisserait quelqu'un conclure qu'il n'a jamais rien retiré.
 */
function courbeConnecteurs(series) {
  if (!series.some((p) => p.count > 0)) {
    return chartVide(
      'Services connectés au fil du temps',
      'Aucun service connecté pour l\'instant.'
    );
  }

  const H = 120;
  const W = 480;
  const max = Math.max(1, ...series.map((p) => p.count));
  const points = pointsDeCourbe(series.map((p) => p.count), W, H, max);

  const reperes = series
    .map((p, i) => {
      const x = series.length > 1 ? (i * W) / (series.length - 1) : W / 2;
      const y = H - (p.count / max) * (H - 10);
      const { long } = moisLisible(p.periode);
      return `<circle cx="${Math.round(x * 100) / 100}" cy="${Math.round(y * 100) / 100}" r="3"
        fill="var(--accent)"
      ><title>${esc(long)} — ${p.count} service(s) connecté(s)</title></circle>`;
    })
    .join('');

  const libelles = series
    .map((p) => `<span>${esc(moisLisible(p.periode).court)}</span>`)
    .join('');

  return `<div class="chart">
    <div class="chart-title">Services connectés
      <span class="chart-max">${fmt.number(max)} au total</span></div>
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"
         role="img" aria-label="Nombre de services connectés au fil des douze derniers mois">
      <line x1="0" y1="${H}" x2="${W}" y2="${H}" stroke="var(--border)" stroke-width="1"
            vector-effect="non-scaling-stroke"/>
      <polyline points="${points}" fill="none" stroke="var(--accent)" stroke-width="2"
                stroke-linejoin="round" stroke-linecap="round"
                vector-effect="non-scaling-stroke"/>
      ${reperes}
    </svg>
    <div class="chart-labels" style="grid-template-columns:repeat(${series.length},1fr);">
      ${libelles}
    </div>
    <div class="chart-note">Ce compte ne redescend pas : crabe ne garde pas la date
      à laquelle un service a été retiré.</div>
  </div>`;
}

/**
 * Récupérations réussies et échouées, mois par mois — deux barres par mois.
 *
 * Deux barres côte à côte, et non empilées : empilées, la hauteur totale se lit
 * d'abord et donne « beaucoup de récupérations », alors que la question posée
 * est « combien ont raté ». Côte à côte, la comparaison est immédiate.
 *
 * Les essais de configuration ne sont pas comptés (voir home.executionsParMois) :
 * un test raté pendant une installation est un geste normal, pas une panne.
 */
function graphiqueExecutions(series) {
  if (!series.some((p) => p.ok || p.ko)) {
    return chartVide(
      'Récupérations réussies et échouées',
      'Aucune récupération lancée pour l\'instant.'
    );
  }

  const H = 120;
  const COL = 40;
  const W = COL * series.length;
  const max = Math.max(1, ...series.map((p) => Math.max(p.ok, p.ko)));

  const barres = series
    .map((p, i) => {
      const { long } = moisLisible(p.periode);
      const dessiner = (valeur, decalage, couleur, mot) => {
        const h = Math.max(valeur ? 4 : 2, Math.round((valeur / max) * (H - 10)));
        return `<rect x="${i * COL + decalage}" y="${H - h}" width="13" height="${h}" rx="3"
          fill="${valeur ? couleur : 'var(--border-strong)'}"
        ><title>${esc(long)} — ${valeur} ${mot}</title></rect>`;
      };
      return dessiner(p.ok, 7, 'var(--green)', 'réussie(s)')
        + dessiner(p.ko, 21, 'var(--red)', 'en échec');
    })
    .join('');

  const libelles = series
    .map((p) => `<span>${esc(moisLisible(p.periode).court)}</span>`)
    .join('');

  const totalOk = series.reduce((n, p) => n + p.ok, 0);
  const totalKo = series.reduce((n, p) => n + p.ko, 0);

  return `<div class="chart">
    <div class="chart-title">Récupérations
      <span class="chart-max">${fmt.number(totalOk)} réussies · ${fmt.number(totalKo)} en échec</span></div>
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"
         role="img" aria-label="Récupérations réussies et en échec, mois par mois">
      <line x1="0" y1="${H}" x2="${W}" y2="${H}" stroke="var(--border)" stroke-width="1"
            vector-effect="non-scaling-stroke"/>
      ${barres}
    </svg>
    <div class="chart-labels" style="grid-template-columns:repeat(${series.length},1fr);">
      ${libelles}
    </div>
    <div class="chart-legend inline">
      <div class="chart-legend-item"><span class="chart-legend-dot" style="background:var(--green);"></span>
        <span class="chart-legend-name">réussies</span></div>
      <div class="chart-legend-item"><span class="chart-legend-dot" style="background:var(--red);"></span>
        <span class="chart-legend-name">en échec</span></div>
    </div>
  </div>`;
}

// --- b quater. L'entrée du bloc « Statistiques » (0.2.28) -------------------
//
// À l'ouverture de l'accueil, les statistiques arrivent en mouvement : les
// compteurs montent jusqu'à leur valeur, les barres poussent, les courbes se
// tracent, l'anneau se ferme. Une seconde, une fois par ouverture.
//
// ⚠ L'accueil est redessiné EN ENTIER à chaque rafraîchissement
// (renderHomeWidgets : après une récupération, une pause, un réglage du
// bloc…). L'entrée ne se joue donc pas « à chaque rendu » — les chiffres
// repartiraient de zéro sous les yeux, plusieurs fois par minute pendant une
// récupération — mais sur un signal que showView() pose quand l'écran s'ouvre,
// et que le premier rendu qui suit consomme. Un rendu qui tombe PENDANT
// l'entrée (la réponse de /home, au retour sur l'accueil) la prolonge là où
// elle en est : l'heure du départ est gardée ici, pas dans la page.
//
// ⚠ L'entrée se pose SUR le rendu et s'en retire. widgetStats() et les
// graphiques écrivent le même HTML qu'avant ; la classe, les rangs et les
// valeurs intermédiaires sont posés après coup, et retirés à la fin. À
// l'arrêt, le bloc est au caractère près celui d'un rendu sans entrée : c'est
// ce que lisent un lecteur d'écran, une recherche dans la page — et
// l'empreinte de l'accueil (lot 108), qui n'a pas bougé.
//
// Rien ne bouge si le système demande moins de mouvement, ni dans un onglet
// caché : personne ne regarde, et un navigateur n'y dessine aucune image.

/** L'entrée entière : passé ce délai, tout est retiré (les durées du style tiennent dedans). */
const STATS_ENTREE_MS = 1000;
/** Les compteurs et l'anneau sont arrivés un peu avant : la fin se regarde posée. */
const STATS_COMPTE_MS = 800;

const statsEntree = {
  /** showView() vient d'ouvrir l'accueil : le prochain rendu joue l'entrée. */
  attendue: false,
  /** Heure du départ (performance.now), ou 0 : rien ne joue. */
  debut: 0,
  /** L'image demandée, et le délai qui ferme l'entrée même sans image. */
  image: 0,
  fin: 0,
  /** Ce qui a été posé sur la page, pour le retirer. */
  compteurs: [],
  arcs: [],
  rangs: [],
  classes: [],
};

/**
 * Ce qu'il faut pour faire monter un compteur jusqu'à son texte : « 1 234 » →
 * 1234 ; « 12.4 Mo » → 12,4 à une décimale, suivi de « Mo ». Rien si le texte
 * n'est pas un nombre seul ou suivi de son unité (une date, « jamais »), s'il
 * vaut zéro, ou si ecrireCompteur() ne sait pas le réécrire à l'identique : un
 * compteur ne monte que vers un texte qu'on sait retrouver.
 */
function lireCompteur(el) {
  const texte = el.textContent;
  const m = /^(\d+(?:\s\d{3})*)(?:\.(\d+))?(\s[A-Za-z]{1,2})?$/.exec(texte);
  if (!m) return null;
  const compteur = {
    el,
    texte,
    valeur: Number(`${m[1].replace(/\s/g, '')}${m[2] ? `.${m[2]}` : ''}`),
    decimales: (m[2] || '').length,
    suite: m[3] || '',
  };
  return compteur.valeur > 0 && ecrireCompteur(compteur, compteur.valeur) === texte ? compteur : null;
}

function ecrireCompteur(compteur, valeur) {
  const nombre = compteur.decimales ? valeur.toFixed(compteur.decimales) : fmt.number(Math.round(valeur));
  return `${nombre}${compteur.suite}`;
}

/**
 * Pose l'entrée sur le bloc que renderHomeWidgets() vient d'écrire. Appelée à
 * CHAQUE rendu de l'accueil : elle ne fait rien hors d'une ouverture.
 */
function animerStatistiques() {
  const ouverture = statsEntree.attendue;
  statsEntree.attendue = false;
  const bloc = document.querySelector('#home-widgets [data-widget="stats"]');
  if (ouverture) {
    // Le bloc est cherché AVANT l'horloge : sans lui (masqué par
    // l'utilisateur), il n'y a rien à faire entrer.
    const immobile = !bloc || document.hidden
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    statsEntree.debut = immobile ? 0 : performance.now();
  }
  if (!statsEntree.debut || !bloc) return;
  const ecoule = performance.now() - statsEntree.debut;
  if (ecoule >= STATS_ENTREE_MS) return void finirEntreeDesStatistiques();

  // Un rendu précédent a pu poser l'entrée sur des éléments que celui-ci
  // vient de remplacer : ils ne sont plus dans la page, on les oublie.
  statsEntree.rangs = [];
  statsEntree.classes = [];

  const style = (el, propriete, valeur) => {
    el.style.setProperty(propriete, valeur);
    statsEntree.rangs.push(el);
  };
  const classe = (el, nom) => {
    el.classList.add(nom);
    statsEntree.classes.push(el);
  };
  /** `--i` : le rang ; `--p` : la place dans la série, de 0 à 1 (douze barres ou trois, même durée). */
  const rang = (liste) => liste.forEach((el, i) => style(el, '--i', String(i)));
  const place = (liste) => liste.forEach((el, i) =>
    style(el, '--p', liste.length > 1 ? (i / (liste.length - 1)).toFixed(3) : '0'));

  classe(bloc, 'stats-entree');
  // Le temps déjà joué : le style s'en sert comme d'un retard négatif.
  style(bloc, '--stats-ecoule', `${Math.round(ecoule)}ms`);
  rang([...bloc.querySelectorAll('.stat-box')]);
  const cadres = [...bloc.querySelectorAll('.chart')];
  rang(cadres);
  for (const cadre of cadres) {
    place([...cadre.querySelectorAll('.chart-svg rect')]);
    place([...cadre.querySelectorAll('.chart-row-bar')]);
    // Une courbe se trace de gauche à droite, ses repères avec elle.
    for (const svg of cadre.querySelectorAll('.chart-svg')) {
      if (svg.querySelector('polyline')) classe(svg, 'stats-trace');
    }
  }

  // « dernière récupération réussie » (`.small`) est une date : elle ne monte pas.
  statsEntree.compteurs = [...bloc.querySelectorAll('.stat-val:not(.small), .chart-donut text')]
    .map(lireCompteur)
    .filter(Boolean);
  // L'anneau : chaque part est un tiret posé à sa place sur le cercle
  // (anneauParConnecteur) ; l'entrée raccourcit le tiret, jamais sa place.
  statsEntree.arcs = [...bloc.querySelectorAll('.chart-donut circle')]
    .map((el) => {
      const [longueur, vide] = String(el.getAttribute('stroke-dasharray') || '').split(' ').map(Number);
      return { el, longueur, tour: longueur + vide, depart: -Number(el.getAttribute('stroke-dashoffset')) };
    })
    .filter((arc) => arc.tour > 0);

  // La première image est posée tout de suite, avant que le navigateur ne
  // dessine : sans elle, les valeurs finales apparaîtraient le temps d'un éclair.
  imageDesStatistiques();
  cancelAnimationFrame(statsEntree.image);
  const pas = () => {
    if (!statsEntree.debut) return;
    if (performance.now() - statsEntree.debut >= STATS_ENTREE_MS) return void finirEntreeDesStatistiques();
    imageDesStatistiques();
    statsEntree.image = requestAnimationFrame(pas);
  };
  statsEntree.image = requestAnimationFrame(pas);
  // Un onglet passé à l'arrière-plan ne reçoit plus d'image : ce délai rend
  // les vraies valeurs quoi qu'il arrive.
  clearTimeout(statsEntree.fin);
  statsEntree.fin = setTimeout(finirEntreeDesStatistiques, STATS_ENTREE_MS - ecoule + 50);
}

/** Les compteurs et l'anneau, là où l'entrée en est. */
function imageDesStatistiques() {
  const part = Math.min(1, Math.max(0, (performance.now() - statsEntree.debut) / STATS_COMPTE_MS));
  // Vite au départ, posé à l'arrivée : les derniers chiffres se lisent.
  const avance = 1 - (1 - part) ** 3;
  for (const compteur of statsEntree.compteurs) {
    compteur.el.textContent = ecrireCompteur(compteur, compteur.valeur * avance);
  }
  for (const arc of statsEntree.arcs) {
    const vu = Math.min(arc.longueur, Math.max(0, avance * arc.tour - arc.depart));
    arc.el.style.setProperty('stroke-dasharray', `${vu.toFixed(3)} ${(arc.tour - vu).toFixed(3)}`);
  }
}

/** Retire tout ce que l'entrée a posé : le bloc redevient celui du rendu. */
function finirEntreeDesStatistiques() {
  cancelAnimationFrame(statsEntree.image);
  clearTimeout(statsEntree.fin);
  statsEntree.debut = 0;
  for (const compteur of statsEntree.compteurs) compteur.el.textContent = compteur.texte;
  for (const el of [...statsEntree.rangs, ...statsEntree.arcs.map((arc) => arc.el)]) {
    for (const propriete of ['--stats-ecoule', '--i', '--p', 'stroke-dasharray']) el.style.removeProperty(propriete);
    // Un attribut `style` vidé resterait écrit dans la page : ils n'en avaient pas.
    if (!el.getAttribute('style')) el.removeAttribute('style');
  }
  for (const el of statsEntree.classes) el.classList.remove('stats-entree', 'stats-trace');
  statsEntree.compteurs = [];
  statsEntree.arcs = [];
  statsEntree.rangs = [];
  statsEntree.classes = [];
}

// --- c. Synchronisation -----------------------------------------------------

function widgetSync() {
  if (!home.data.sync.length) {
    return `<div class="empty-state">
      Aucun connecteur configuré. Installez-en un depuis le Store pour lancer une
      première récupération.
    </div>`;
  }

  // « Tout synchroniser » agit sur TOUS les connecteurs, pas sur la page
  // affichée : la pagination est un confort de lecture, elle ne doit pas
  // changer ce que fait un bouton.
  const bornes = pageDe('sync', home.data.sync.length);
  const page = home.data.sync.slice(bornes.debut, bornes.fin);
  const cartes = viewMode('home-sync') === 'cards';

  return `
    <div class="widget-tools">
      <button class="sync-all-btn" id="sync-all-btn" onclick="syncAll()">
        ${WIDGET_ICONS.sync} Tout synchroniser
      </button>
      ${triSelect('sync', home.data.syncTri, 'setSyncTri')}
    </div>
    <div class="${cartes ? 'sync-cards' : 'sync-list'}">
      ${page.map((c) => (cartes ? syncCard(c) : syncRow(c))).join('')}
    </div>
    ${paginationHtml('sync', bornes, 'connecteur(s)', home.data.sync.length)}`;
}

/**
 * L'état d'un service et le bouton qui va avec.
 *
 * Écrit une seule fois pour les deux présentations : la ligne et la carte
 * doivent porter exactement la même information et le même geste. Les écrire
 * deux fois, c'est en corriger une seule le jour où le libellé change.
 *
 * ⚠ Les identifiants d'éléments (`sync-status-…`, `sync-btn-…`) sont ceux que
 * `runHomeSync()` va chercher pour montrer l'avancement sans redessiner le
 * bloc. Ils doivent donc rester les MÊMES dans les deux présentations : la
 * bascule cartes / liste ne change pas ce que le bouton sait retrouver.
 */
function syncEtat(c) {
  // `role="status"` (lot 91) : cette zone change toute seule — la veille des
  // opérations y écrit « en attente », « en cours… », puis l'issue. Un
  // lecteur d'écran l'annonce sans qu'on ait à revenir dessus.
  return `<div class="sync-status" id="sync-status-${esc(c.id)}" role="status">${syncEtatCorps(c)}</div>`;
}

/**
 * Les mots et la classe de chaque cause d'échec (lot 91).
 *
 * La cause vient du SERVEUR (`connectors/cause-echec.js`), telle quelle :
 * l'écran ne la devine jamais en lisant un message. La couleur double les
 * mots, elle ne les remplace jamais — « Session expirée » se lit en noir et
 * blanc exactement comme en orange.
 */
const CAUSES_ECHEC = {
  'session-expiree': { mot: 'Session expirée', classe: 'session' },
  'connexion-refusee': { mot: 'Connexion refusée', classe: 'refus' },
  echec: { mot: 'Échec', classe: 'echec' },
  // Lot 110 : le site n'a pas pu être joint — gris, rien à faire.
  'hors-ligne': { mot: 'Site hors ligne', classe: 'hors-ligne' },
};

/** L'étiquette d'une cause : ses mots, dans sa couleur, lisible dans les deux thèmes. */
function causePill(cause) {
  const c = CAUSES_ECHEC[cause] || CAUSES_ECHEC.echec;
  return `<span class="cause-pill ${c.classe}">${esc(c.mot)}</span>`;
}

/**
 * La ligne d'état d'un service EN DÉFAUT (lot 91) : sa cause, et quand a eu
 * lieu la tentative. Jusqu'ici la carte affichait « il y a 14 min » comme
 * pour une synchronisation réussie, et seul son bouton changeait.
 */
function syncDefautHtml(c) {
  const cause = c.defaut?.cause
    || (c.health?.code === 'session-expired' ? 'session-expiree' : null);
  if (!cause || !CAUSES_ECHEC[cause]) return '';
  const quand = c.defaut?.at ? ` · dernier essai ${fmt.relative(c.defaut.at)}` : '';
  // Lot 111 : un site hors ligne dit d'abord depuis quand rien n'a été
  // récupéré — avant la tentative, que la carte étroite peut couper.
  const ligne = cause === 'hors-ligne' ? c.health?.horsLigne?.ligne : '';
  const reussite = ligne ? ` · ${ligne.charAt(0).toLowerCase()}${ligne.slice(1)}` : '';
  return `<span class="sync-ligne sync-defaut"${reussite ? ` title="${esc(`${reussite}${quand}`.slice(3))}"` : ''}>`
    + `${causePill(cause)}${esc(reussite)}${esc(quand)}</span>`;
}

/**
 * Au-delà de cette longueur, un compte rendu se replie dans sa carte.
 *
 * Ce seuil décide du REPLI, pas de la hauteur : la ligne visible est de toute
 * façon ramenée à une seule ligne par la feuille de style. Il évite qu'un
 * message d'une phrase et demie parte derrière un « Tout lire » qu'il ne
 * mérite pas.
 */
const SYNC_MESSAGE_LONG = 90;

/**
 * Le contenu de la ligne d'état d'un service — en cours, compte rendu, ou
 * dernière synchronisation.
 *
 * Un seul rendu pour les deux moments : le dessin initial du bloc et le retour
 * d'une récupération lancée depuis l'accueil. Deux rendus divergeraient le jour
 * où l'un des deux changerait.
 */
function syncEtatCorps(c) {
  if (c.running) return '<span class="spinner"></span> en cours…';
  // En file d'attente (lot 90) : les récupérations passent l'une après
  // l'autre. Le dire — avec combien passent avant — évite de ressembler à une
  // panne, et surtout de ressembler à une erreur : c'est un état normal.
  if (c.waiting) return `<span class="sync-ligne">en attente — ${esc(attentePhrase(c.waiting.devant, c.waiting.memoire))}</span>`;
  if (c.lastMessage) return syncMessageHtml(c.lastMessage, { echec: c.lastOk === false });
  // En défaut (lot 91) : la cause en toutes lettres, jamais une simple durée.
  const defaut = syncDefautHtml(c);
  if (defaut) return defaut;
  return `<span class="sync-ligne">${esc(c.lastRunAt ? fmt.relative(c.lastRunAt) : 'jamais synchronisé')}</span>`;
}

/**
 * Combien passent avant une récupération en attente, en toutes lettres.
 * `memoire` (0.2.27) : la file attend que la mémoire revienne — la demande de
 * tête ne « démarre » pas « dans un instant », elle attend jusqu'à trois minutes.
 */
function attentePhrase(devant, memoire = false) {
  if (devant > 1) return `${devant} récupérations passent avant elle`;
  if (devant === 1) return 'une récupération passe avant elle';
  return memoire ? 'elle attend que la mémoire revienne' : 'elle démarre dans un instant';
}

/**
 * Le début d'un message : sa première phrase, coupée au mot si elle est
 * elle-même trop longue. Même règle que `phraseCourte` côté serveur.
 */
function syncDebut(brut) {
  const fin = brut.indexOf('. ');
  const premiere = fin === -1 ? brut : brut.slice(0, fin + 1);
  if (premiere.length <= SYNC_MESSAGE_LONG) return premiere;

  const tronque = premiere.slice(0, SYNC_MESSAGE_LONG);
  const espace = tronque.lastIndexOf(' ');
  const mots = espace > SYNC_MESSAGE_LONG / 3 ? tronque.slice(0, espace) : tronque;
  return `${mots.replace(/[\s,;:—–-]+$/, '')}…`;
}

/**
 * Un compte rendu de service, sur UNE ligne, dépliable s'il est long (lot 65).
 *
 * ─── Ce que ça répare ────────────────────────────────────────────────────────
 *
 * Le 26/08/2026, la carte Decathlon faisait TROIS FOIS la hauteur des autres et
 * celle d'Électro Dépôt le double : elles affichaient leur explication entière
 * (565 et 428 caractères). Les cartes ne s'alignaient plus, le bloc était
 * déséquilibré.
 *
 * ─── La règle, valable pour TOUS les connecteurs ─────────────────────────────
 *
 * La carte montre une ligne ; le message entier se déplie d'un clic et se
 * replie du suivant. `<details>` natif, comme `fieldHelp` (lot 57) : c'est le
 * navigateur qui s'en charge, au clavier comme à la souris. Replié, tout le
 * monde a la même hauteur — c'est le but.
 *
 * ⚠ **Un échec reste lisible SANS déplier.** « Échec » ouvre la ligne, suivi du
 * début de l'explication : personne ne doit avoir à cliquer pour découvrir
 * qu'une récupération a échoué. Certains connecteurs le disent déjà en tête de
 * leur message — on ne l'écrit pas deux fois.
 */
function syncMessageHtml(texte, { echec = false } = {}) {
  const brut = String(texte == null ? '' : texte).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!brut) return '';

  const marque = echec && !/^échec\b/i.test(brut) ? '<b class="sync-echec">Échec</b> — ' : '';

  if (brut.length <= SYNC_MESSAGE_LONG) {
    return `<span class="sync-ligne">${marque}${esc(brut)}</span>`;
  }

  return `<details class="sync-plus">
    <summary class="sync-ligne"><span class="sync-resume">${marque}${esc(syncDebut(brut))}</span></summary>
    <div class="sync-plus-corps">${esc(brut)}</div>
  </details>`;
}

/**
 * Le compte rendu d'une récupération, écrit sur la carte du service.
 *
 * `etat` (lot 91) : `{ health, defaut }` tels que le serveur les sert après la
 * récupération. Un échec dont la cause est connue se dit alors par l'ÉTAT —
 * « Session expirée · dernier essai à l'instant », bouton « Se reconnecter » —
 * plutôt que par le texte brut : la carte retrouve son état, sans répéter
 * « Session expirée — Votre session a expiré… ».
 */
function majEtatSync(id, message, ok, etat = null) {
  const c = home.data?.sync?.find((s) => s.id === id);
  if (c) {
    c.running = false;
    c.waiting = null;
    if (etat?.health) c.health = etat.health;
    if (etat) c.defaut = etat.defaut || null;
    const parEtat = ok === false && !!c.defaut;
    c.lastMessage = parEtat ? null : message;
    c.lastOk = ok !== false;
  }
  const zone = $(`sync-status-${id}`);
  if (zone) zone.innerHTML = c ? syncEtatCorps(c) : syncMessageHtml(message, { echec: ok === false });
  // Le bouton suit l'état reçu : après une session expirée, « Se reconnecter ».
  const action = $(`sync-action-${id}`);
  if (c && etat?.health && action) action.innerHTML = syncAction(c);
}

function syncAction(c) {
  return c.health && !c.health.canSync
    ? `<button class="sync-btn fix" onclick="reconfigureFromHome('${esc(c.id)}')">
         ${esc(c.health.action?.label || 'Configurer')}
       </button>`
    : `<button class="sync-btn" id="sync-btn-${esc(c.id)}" onclick="runHomeSync('${esc(c.id)}')"
          ${c.running || c.waiting ? 'disabled' : ''}>Synchroniser</button>`;
}

/** Une ligne de synchronisation — l'affichage d'origine, inchangé. */
function syncRow(c) {
  // `sync-action-…` (lot 91) : le bouton se redessine après une récupération
  // lancée d'ici — « Se reconnecter » si la session a expiré entre-temps.
  return `<div class="sync-row" id="sync-row-${esc(c.id)}">
    <div class="conn-icon small${classeIcone(c)}" style="background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}</div>
    <div class="sync-name">${esc(c.name)}</div>
    ${syncEtat(c)}
    <span class="sync-action" id="sync-action-${esc(c.id)}">${syncAction(c)}</span>
  </div>`;
}

/**
 * Une carte de synchronisation.
 *
 * Elle porte ce que porte la ligne — logo, nom, état, dernière exécution,
 * action — mais disposée pour être balayée du regard plutôt que lue de gauche
 * à droite. Rien de plus : une carte qui montrerait autre chose que la ligne
 * ferait de la bascule un changement de contenu, alors que c'est une bascule
 * de présentation.
 */
function syncCard(c) {
  return `<div class="sync-card" id="sync-row-${esc(c.id)}">
    <div class="sync-card-head">
      <div class="conn-icon small${classeIcone(c)}" style="background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}</div>
      <div class="sync-card-name">${esc(c.name)}</div>
    </div>
    <div class="sync-card-state">${syncEtat(c)}</div>
    <div class="sync-card-actions" id="sync-action-${esc(c.id)}">${syncAction(c)}</div>
  </div>`;
}

/**
 * Lance la récupération d'un connecteur depuis l'accueil.
 *
 * Le serveur refuse (409) une seconde exécution sur le même connecteur : on
 * grise le bouton en plus, pour que la situation soit lisible avant même
 * l'aller-retour.
 *
 * @returns {Promise<boolean>} vrai si la récupération a réussi
 */
async function runHomeSync(id, { silent = false } = {}) {
  const status = $(`sync-status-${id}`);
  const button = $(`sync-btn-${id}`);
  if (button) button.disabled = true;
  // « demande envoyée », pas « en cours » : avec la file (lot 90), la
  // récupération peut d'abord attendre son tour. La veille des opérations
  // relit l'état réel dans les secondes qui suivent et corrige la carte.
  if (status) status.innerHTML = '<span class="spinner"></span> demande envoyée…';
  veilleOperations().catch(() => {});

  try {
    const result = await api(`/connectors/${id}/run`, { method: 'POST' });
    // Le compte rendu passe par le rendu commun : long, il se replie et la
    // carte garde sa hauteur ; en échec, il le dit sans qu'on ait à déplier.
    // L'état servi avec le résultat (lot 91) remet la carte dans le sien.
    majEtatSync(id, result.message, result.ok, result.etat || null);
    if (!silent) showToast(`${connectorLabel(id)} — ${result.message}`);
    return result.ok;
  } catch (err) {
    majEtatSync(id, err.message, false);
    if (!silent) showToast(`${connectorLabel(id)} — ${err.message}`);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

function connectorLabel(id) {
  return home.data?.sync.find((c) => c.id === id)?.name || id;
}

/** « Tout synchroniser » : un connecteur après l'autre, jamais en parallèle. */
async function syncAll() {
  const button = $('sync-all-btn');
  if (button) button.disabled = true;

  let succeeded = 0;
  const rows = [...(home.data?.sync || [])];
  for (const connector of rows) {
    if (await runHomeSync(connector.id, { silent: true })) succeeded++;
  }

  showToast(`Synchronisation terminée — ${succeeded}/${rows.length} connecteur(s) en succès`);
  if (button) button.disabled = false;
  await renderHome();
}

// --- d. Suivi actions -------------------------------------------------------
//
// Chaque ligne porte L'ACTION QUI RÉSOUT SON PROBLÈME, et pas un « Réessayer »
// systématique. Jusqu'au lot 6, un connecteur jamais configuré, une connexion
// expirée et des identifiants refusés proposaient tous « Réessayer » — un
// bouton qui ramenait à la même erreur, à chaque fois. C'est l'unique raison
// pour laquelle `health` existe côté serveur.
//
// ─── Ce que le lot 25 change, et pourquoi ────────────────────────────────────
//
// Le bloc s'appelait « Erreurs et alertes », et il tenait exactement cette
// promesse : il ne montrait que ce qui allait mal. Une récupération réussie n'y
// figurait pas — pas même celle qui rapporte ZÉRO document, qui est pourtant la
// plus rassurante des réponses : crabe est allé voir, il a été reçu, il n'y
// avait rien de neuf. « Aucune nouvelle facture » n'est pas un avertissement,
// c'est « tout est à jour ».
//
// ─── Ce que le lot 91 change ─────────────────────────────────────────────────
//
// La couleur d'une ligne suivait son RANG : les cinq échecs les plus récents en
// rouge, les suivants en orange parmi les « en attente », sans date. Et la
// phrase était la même pour tous — « X a refusé la connexion ». Désormais la
// couleur et les mots suivent la CAUSE, calculée par le serveur
// (connectors/cause-echec.js) : une session expirée est orange à la première
// minute comme au trentième jour. « En attente » appartient à la file des
// récupérations (lot 90) : ce bloc ne l'emploie plus.
//
//   rouge  — connexion refusée (le site refuse une connexion toute fraîche),
//            ou un autre échec (site muet, page illisible…), ou une copie qui
//            n'est pas partie
//   orange — session expirée (on se reconnecte, la récupération repart), ou
//            un service qui attend sa configuration
//   vert   — c'est passé, y compris à zéro document
//
// L'ordre n'est pas décoratif : ce qui demande un geste vient d'abord, ce qui
// rassure vient après.

/** Les natures, dans l'ordre où le bloc les empile, avec leurs mots. */
const NATURES = [
  { cle: 'refus', un: 'connexion refusée', plusieurs: 'connexions refusées' },
  { cle: 'erreur', un: 'en échec', plusieurs: 'en échec' },
  { cle: 'session', un: 'session expirée', plusieurs: 'sessions expirées' },
  { cle: 'configurer', un: 'à configurer', plusieurs: 'à configurer' },
  // Lot 110 : après ce qui demande un geste — un site hors ligne n'en demande aucun.
  { cle: 'hors-ligne', un: 'site hors ligne', plusieurs: 'sites hors ligne' },
  { cle: 'succes', un: 'à jour', plusieurs: 'à jour' },
];

/** La nature d'une ligne en défaut, d'après la cause servie par le serveur. */
function natureDeCause(cause) {
  if (cause === 'connexion-refusee') return 'refus';
  if (cause === 'session-expiree') return 'session';
  if (cause === 'hors-ligne') return 'hors-ligne';
  return 'erreur';
}

function widgetErrors() {
  const rang = (nature) => NATURES.findIndex((n) => n.cle === nature);
  // Chaque ligne en défaut porte SA cause et SA date (lot 91) : plus de rang
  // qui décide de la couleur, plus de ligne orange sans durée.
  const echecs = (home.data.errors || [])
    .map((e) => ({ ...e, nature: natureDeCause(e.cause) }))
    .sort((a, b) => rang(a.nature) - rang(b.nature) || String(b.at).localeCompare(String(a.at)));
  const vus = new Set(echecs.map((e) => e.connectorId));

  // Un service en défaut n'est PAS montré une seconde fois : il a déjà sa
  // ligne, et deux lignes de couleurs contraires pour le même service seraient
  // pires que pas de ligne du tout. Restent ceux qui attendent un geste sans
  // avoir échoué : une configuration, ou une session arrivée à échéance.
  const attentes = (home.data.pendingActions || [])
    .filter((p) => !vus.has(p.connectorId))
    .map((p) => ({ ...p, nature: p.health?.code === 'session-expired' ? 'session' : 'configurer' }));
  for (const a of attentes) vus.add(a.connectorId);

  // Même règle pour le vert : la dernière exécution d'un service ne peut pas
  // être à la fois réussie et en échec.
  const reussites = (home.data.successes || [])
    .filter((r) => !vus.has(r.connectorId))
    .map((r) => ({ ...r, nature: 'succes' }));
  // Combien de services sont à jour, TOUS (lot 97) — la liste n'en montre que
  // les plus récents, et le bilan disait « 6 à jour » pour 41 services à
  // jour, mesuré le 06/10/2026. Même exclusion que les lignes.
  const aJour = (home.data.aJour || reussites.map((r) => r.connectorId))
    .filter((id) => !vus.has(id)).length;

  const copies = (home.data.copyFailures || []).map(copyFailureRow).join('');
  const lignes = [...echecs, ...attentes, ...reussites];

  if (!lignes.length && !copies) {
    return `<div class="err-empty">
      <div class="chk">✓</div>
      Rien à signaler pour l'instant — aucune récupération n'a encore eu lieu.
    </div>`;
  }

  // 0.2.29 : le bloc montre autant de lignes que choisi dans le panneau de
  // l'accueil — les premières, donc ce qui demande un geste avant ce qui
  // rassure. Le bilan, lui, compte TOUT, et ce qui n'est pas montré est dit
  // par nature. Une copie restée en échec n'entre pas dans le compte : elle ne
  // sera jamais reprise toute seule, elle se voit toujours.
  const montrees = lignes.slice(0, lignesDuBloc('errors'));

  return bilanSuivi(lignes, home.data.copyFailures || [], aJour)
    + montrees.map((e) => errorRow(e)).join('')
    + resteDuSuivi(lignes.slice(montrees.length), aJour - reussites.length)
    + copies;
}

/**
 * Ce que le bloc ne montre pas, en une ligne.
 *
 * Le cas de tous les jours — il ne reste que des services à jour — garde sa
 * phrase du lot 97. Dès qu'une ligne qui demande un geste est du nombre, la
 * phrase le DIT, nature par nature et dans l'ordre du bloc : « Et 4 autres
 * services : 1 en échec, 3 à jour. » Un échec ne se range pas sous « autres ».
 *
 * @param {object[]} cachees  les lignes reçues que le bloc ne montre pas
 * @param {number} enPlus     les services à jour que l'accueil n'a pas reçus
 */
function resteDuSuivi(cachees, enPlus) {
  const compte = Object.fromEntries(NATURES.map((n) => [n.cle, 0]));
  for (const l of cachees) if (l.nature in compte) compte[l.nature] += 1;
  compte.succes += Math.max(0, enPlus);

  const reste = NATURES.reduce((somme, n) => somme + compte[n.cle], 0);
  if (!reste) return '';

  const s = reste > 1 ? 's' : '';
  if (reste === compte.succes) {
    return `<div class="err-plus">Et ${reste} autre${s} service${s} à jour : ${reste > 1 ? 'leur' : 'sa'} dernière récupération a réussi.</div>`;
  }
  const detail = NATURES.filter((n) => compte[n.cle])
    .map((n) => `${compte[n.cle]} ${compte[n.cle] > 1 ? n.plusieurs : n.un}`)
    .join(', ');
  return `<div class="err-plus">Et ${reste} autre${s} service${s} : ${esc(detail)}.</div>`;
}

/**
 * Le compte rendu en une ligne, au-dessus du détail.
 *
 * Il répond à la seule question qu'on se pose en arrivant sur l'accueil — « y
 * a-t-il quelque chose à faire ? » — sans avoir à lire les lignes une par une.
 * Une nature absente ne s'affiche pas : « 0 en échec » attire l'œil sur un
 * chiffre qui ne veut rien dire. Chaque compteur porte ses mots : la pastille
 * de couleur les double, elle ne les remplace pas.
 */
function bilanSuivi(lignes, copies, aJour = null) {
  const compte = Object.fromEntries(NATURES.map((n) => [n.cle, 0]));
  for (const l of lignes) if (l.nature in compte) compte[l.nature] += 1;
  compte.erreur += copies.length;
  // « à jour » : tous les services à jour, pas les seules lignes montrées (lot 97).
  if (Number.isInteger(aJour)) compte.succes = aJour;
  const parts = NATURES.filter((n) => compte[n.cle]).map(
    (n) => `<span class="b-${n.cle}"><i aria-hidden="true"></i>${compte[n.cle]} ${esc(compte[n.cle] > 1 ? n.plusieurs : n.un)}</span>`
  );
  return parts.length ? `<div class="err-bilan">${parts.join('')}</div>` : '';
}

/**
 * Une copie vers un cloud restée en échec.
 *
 * Elle ne sera **jamais** reprise toute seule : après trois tentatives, crabe
 * s'arrête et attend un geste. Sans cette ligne, l'échec serait invisible — la
 * récupération, elle, a réussi, et le document est bien sur le stockage local.
 */
function copyFailureRow(f) {
  const detail = f.message ? ` — ${f.message}` : '';
  return `
    <div class="err-item erreur">
      <div class="err-top">
        <div class="conn-icon tiny" style="background:${esc(f.color)};">${esc(f.letter)}${logoHtml(f)}</div>
        <div class="err-name">${esc(f.name)}</div>
        <span class="err-etat"></span>
      </div>
      <div class="err-msg">
        ${f.count} document(s) n'ont pas pu être copiés vers ${esc(f.name)}${esc(detail)}.
        Ils restent en sécurité sur le stockage local ; aucune reprise n'a lieu toute seule.
      </div>
      <div class="err-actions">
        <button class="err-retry" onclick="syncDestinationFromHome('${esc(f.destinationId)}', this)">
          Synchroniser
        </button>
      </div>
    </div>`;
}

/**
 * Une ligne du bloc, quelle que soit sa nature.
 *
 * Un succès n'a pas de `health` et n'a besoin d'aucun bouton : il ne demande
 * rien. C'est la seule différence de traitement — tout le reste, pastille,
 * nom, message, date, est identique, parce que ces lignes se lisent en colonne
 * et qu'une mise en forme par nature les rendrait illisibles.
 */
/** Les mots d'une nature de ligne, pour le point de couleur (lecteurs d'écran). */
function motDeNature(nature) {
  return {
    refus: 'Connexion refusée',
    erreur: 'Échec',
    session: 'Session expirée',
    configurer: 'À configurer',
    succes: 'À jour',
  }[nature] || 'À vérifier';
}

function errorRow(e) {
  const etat = e.health || {};
  const nature = e.nature || 'erreur';
  // Ce qu'on montre, c'est la phrase de `health` — écrite pour un humain — et
  // non le message brut du fournisseur, qui reste dans les journaux.
  const message = etat.detail || e.message || 'Échec sans message.';

  const boutons = [];
  if (etat.canSync) {
    boutons.push(
      `<button class="err-retry" onclick="retryFromHome('${esc(e.connectorId)}', this)">
         ${esc(etat.action?.id === 'sync' ? etat.action.label : 'Réessayer')}
       </button>`
    );
  }
  if (etat.canReconfigure) {
    boutons.push(
      `<button class="err-fix" onclick="reconfigureFromHome('${esc(e.connectorId)}')">
         ${esc(etat.canSync ? 'Reconfigurer' : etat.action?.label || 'Configurer')}
       </button>`
    );
  }

  return `
    <div class="err-item ${esc(nature)}">
      <div class="err-top">
        <div class="conn-icon tiny${classeIcone(e)}" style="background:${esc(e.color)};">${esc(e.letters)}${logoHtml(e)}</div>
        <div class="err-name">${esc(e.name)}</div>
        <span class="err-etat" role="img" aria-label="${esc(motDeNature(nature))}"></span>
        <div class="err-msg" title="${esc(message)}">${esc(message)}</div>
        <div class="err-actions">${boutons.join('')}</div>
        ${e.at ? `<div class="err-date" title="${esc(fmt.exact(e.at))}">${esc(fmt.relative(e.at))}</div>` : ''}
      </div>
    </div>`;
}

/** Ouvre la fiche du connecteur en mode saisie, depuis l'accueil. */
async function reconfigureFromHome(id) {
  if (!state.connectors.length) await loadConnectors();
  openModal(id, { edit: true });
}

async function retryFromHome(id, button) {
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span> en cours…';
  try {
    const result = await api(`/connectors/${id}/run`, { method: 'POST' });
    showToast(result.message);
  } catch (err) {
    showToast(err.message);
  }
  await rafraichirApresGeste();
}

/**
 * Après un geste lancé depuis une ligne de suivi : la page « Suivi d'actions »
 * se redessine si c'est d'elle que vient le geste (lot 106), l'accueil sinon.
 */
async function rafraichirApresGeste() {
  if ($('view-suivi')?.classList.contains('active')) return renderSuivi();
  return renderHome();
}

// --- La page « Suivi d'actions » (lot 106) ----------------------------------
//
// Le bloc d'accueil ci-dessus, en pleine page — les MÊMES lignes (natures,
// couleurs, phrases, gestes : `errorRow`, `copyFailureRow`), sur les mêmes
// données (GET /api/home/suivi, les fonctions du bloc), pour le seul compte
// connecté. Ce que la page ajoute : toutes les réussites (le bloc n'en montre
// que six), quatre filtres avec leur compte, et le filtre par service — que
// l'adresse porte (`/suivi?service=<id>`), pour les liens venus d'ailleurs.
// Aucun journal applicatif ici, et rien de plus bavard que l'accueil.

const suiviPage = {
  donnees: null,
  filtre: 'tout',
  service: '',
};

/** Les quatre filtres : leur nom, et les natures qu'ils retiennent. */
const FILTRES_SUIVI = [
  { id: 'tout', libelle: 'Tout', natures: null },
  { id: 'echecs', libelle: 'Échecs', natures: ['refus', 'erreur', 'hors-ligne'] },
  { id: 'sessions', libelle: 'Sessions expirées', natures: ['session'] },
  { id: 'ajour', libelle: 'À jour', natures: ['succes'] },
];

/** Ouvre la page, éventuellement filtrée sur un service. */
function ouvrirSuivi({ service = '' } = {}) {
  suiviPage.service = /^[a-z0-9][a-z0-9-]*$/.test(String(service)) ? String(service) : '';
  suiviPage.filtre = 'tout';
  showView('suivi');
}

/** L'adresse dit la page et son filtre de service. */
function adresseDuSuivi() {
  const cible = suiviPage.service ? `/suivi?service=${encodeURIComponent(suiviPage.service)}` : '/suivi';
  if (`${location.pathname}${location.search}` !== cible) history.replaceState?.(null, '', cible);
}

/**
 * Toutes les lignes, dans l'ordre du bloc d'accueil : ce qui demande un geste
 * d'abord, ce qui rassure ensuite. Un service n'a qu'une ligne.
 */
function lignesDuSuivi(donnees) {
  const rang = (nature) => NATURES.findIndex((n) => n.cle === nature);
  const echecs = (donnees.errors || [])
    .map((e) => ({ ...e, nature: natureDeCause(e.cause) }))
    .sort((a, b) => rang(a.nature) - rang(b.nature) || String(b.at).localeCompare(String(a.at)));
  const vus = new Set(echecs.map((e) => e.connectorId));
  const attentes = (donnees.pendingActions || [])
    .filter((p) => !vus.has(p.connectorId))
    .map((p) => ({ ...p, nature: p.health?.code === 'session-expired' ? 'session' : 'configurer' }));
  for (const a of attentes) vus.add(a.connectorId);
  const reussites = (donnees.successes || [])
    .filter((r) => !vus.has(r.connectorId))
    .map((r) => ({ ...r, nature: 'succes' }));
  const copies = (donnees.copyFailures || []).map((f) => ({ ...f, nature: 'erreur', copie: true }));
  return [...echecs, ...attentes, ...copies, ...reussites];
}

function filtreRetient(filtre, ligne) {
  const def = FILTRES_SUIVI.find((f) => f.id === filtre) || FILTRES_SUIVI[0];
  return !def.natures || def.natures.includes(ligne.nature);
}

async function renderSuivi() {
  const liste = $('suivi-liste');
  if (!liste) return;
  adresseDuSuivi();
  if (!suiviPage.donnees) liste.innerHTML = '<div class="skl-chargement" role="status"><span class="spinner" aria-hidden="true"></span>Chargement en cours…</div>';
  try {
    suiviPage.donnees = await api('/home/suivi');
  } catch (err) {
    liste.innerHTML = `<div class="empty-state">Suivi indisponible — ${esc(err.message)}</div>`;
    return;
  }
  if (!state.connectors.length) await loadConnectors().catch(() => {});
  dessinerSuivi();
}

/** Redessine la page à partir de ce qui est en mémoire (filtres, service). */
function dessinerSuivi() {
  const toutes = lignesDuSuivi(suiviPage.donnees || {});
  // Les services présents, plus celui que l'adresse demande — même sans
  // ligne : la page dit alors qu'il n'y a rien, plutôt que d'ignorer le filtre.
  const services = new Map();
  for (const l of toutes) if (!l.copie) services.set(l.connectorId, l.name);
  if (suiviPage.service && !services.has(suiviPage.service)) {
    const connu = state.connectors.find((c) => c.id === suiviPage.service);
    services.set(suiviPage.service, connu?.name || suiviPage.service);
  }
  const duService = toutes.filter((l) => !suiviPage.service || (!l.copie && l.connectorId === suiviPage.service));

  $('suivi-filtres').innerHTML = FILTRES_SUIVI.map((f) => {
    const n = duService.filter((l) => filtreRetient(f.id, l)).length;
    const actif = suiviPage.filtre === f.id;
    return `<button type="button" class="pill suivi-filtre${actif ? ' active' : ''}" aria-pressed="${actif ? 'true' : 'false'}"
              onclick="choisirFiltreSuivi('${f.id}')">${esc(f.libelle)} (${n})</button>`;
  }).join('');

  const options = [...services.entries()].sort((a, b) => comparerNoms(a[1], b[1]));
  $('suivi-service').innerHTML = `<option value="">Tous les services</option>${options
    .map(([id, nom]) => `<option value="${esc(id)}"${id === suiviPage.service ? ' selected' : ''}>${esc(nom)}</option>`)
    .join('')}`;

  $('suivi-filtre-actif').innerHTML = suiviPage.service
    ? `<div class="suivi-puce">Filtré sur ${esc(services.get(suiviPage.service) || suiviPage.service)}
         <button type="button" class="suivi-puce-croix" onclick="choisirServiceSuivi('')" aria-label="Retirer le filtre">✕</button></div>`
    : '';

  const visibles = duService.filter((l) => filtreRetient(suiviPage.filtre, l));
  $('suivi-liste').innerHTML = visibles.length
    ? visibles.map((l) => (l.copie ? copyFailureRow(l) : errorRow(l))).join('')
    : `<div class="err-empty">${toutes.length
      ? 'Rien à afficher avec ces filtres.'
      : 'Rien à signaler pour l\'instant — aucune récupération n\'a encore eu lieu.'}</div>`;
}

function choisirFiltreSuivi(filtre) {
  suiviPage.filtre = FILTRES_SUIVI.some((f) => f.id === filtre) ? filtre : 'tout';
  dessinerSuivi();
}

function choisirServiceSuivi(service) {
  suiviPage.service = /^[a-z0-9][a-z0-9-]*$/.test(String(service)) ? String(service) : '';
  adresseDuSuivi();
  dessinerSuivi();
}

// --- e. Derniers documents --------------------------------------------------

function widgetDocuments() {
  const documents = home.data.documents;

  if (!documents.length) {
    return `<div class="empty-state">
      Aucun document pour l'instant. Installez un connecteur depuis le
      <button class="link-btn" onclick="showView('store')">Store</button>
      pour récupérer vos premières factures.
    </div>`;
  }

  const bornes = pageDe('documents', documents.length);
  const page = documents.slice(bornes.debut, bornes.fin);
  const cartes = viewMode('home-documents') === 'cards';

  const corps = cartes
    ? `<div class="home-doc-cards">${page.map(homeDocCard).join('')}</div>`
    // Nombre impair : la dernière ligne occupe la largeur entière, plutôt que
    // de laisser une case vide en deuxième colonne. Se calcule sur la PAGE
    // affichée, pas sur le total — c'est la dernière visible qui s'étend.
    : `<div class="docs-grid">${page
        .map((d, i) => homeDocRow(d, page.length % 2 === 1 && i === page.length - 1))
        .join('')}</div>`;

  return `${corps}
    ${paginationHtml('documents', bornes, 'document(s)', documents.length)}
    <div class="docs-foot">
      <span>${fmt.number(documents.length)} document(s) les plus récents</span>
      <button class="link-btn" onclick="showView('documents')">Voir tous mes documents</button>
    </div>`;
}

/** Les pastilles d'état de transfert d'un document, une par destination. */
function homeDocDests(d) {
  return d.destinations
    .map(
      (dest) =>
        `<span class="dest-pill ${esc(dest.state)}" title="${esc(dest.tooltip)}">${esc(dest.letter)}${logoHtml(dest)}</span>`
    )
    .join('');
}

/** Le renvoi et le téléchargement — les deux mêmes gestes dans les deux vues. */
function homeDocActions(d) {
  return `${
    d.hasError
      ? `<button class="doc-resend" onclick="resendDocument(${d.id}, this)">Renvoyer</button>`
      : ''
  }<a class="doc-dl" href="/api/connectors/me/invoices/${d.id}/file" download
       title="Télécharger ${esc(d.filename)}">${ICON_DOWNLOAD}</a>`;
}

/** Une ligne de document — l'affichage d'origine, inchangé. */
function homeDocRow(d, pleineLargeur) {
  return `
    <div class="doc-row${pleineLargeur ? ' full' : ''}">
      <div class="doc-icon" style="background:${esc(d.color)};">${esc(d.letters)}${logoHtml(d)}</div>
      <div class="doc-main">
        <div class="doc-name">${esc(d.connectorName)}${d.period ? ` · ${esc(d.period)}` : ''}</div>
        <div class="doc-sub">réf. ${esc(d.reference)} · ${esc(fmt.bytes(d.sizeBytes))}</div>
      </div>
      <div class="doc-dests">${homeDocDests(d)}</div>
      ${homeDocActions(d)}
    </div>`;
}

/**
 * Une carte de document de l'accueil.
 *
 * Elle porte exactement ce que porte la ligne — service, période, référence,
 * taille, état de transfert, renvoi et téléchargement —, disposée en hauteur.
 *
 * ⚠ Mécanisme DISTINCT de celui de l'écran « Mes documents » : cette carte-ci
 * montre un document récent, celle de l'écran montre un fichier rangé dans son
 * arborescence. Elles se ressemblent, elles ne disent pas la même chose, et
 * elles se règlent séparément (`view.home-documents` contre `view.documents`).
 */
function homeDocCard(d) {
  return `<div class="home-doc-card">
    <div class="home-doc-card-head">
      <div class="doc-icon" style="background:${esc(d.color)};">${esc(d.letters)}${logoHtml(d)}</div>
      <div class="home-doc-card-titles">
        <div class="doc-name">${esc(d.connectorName)}</div>
        <div class="doc-sub">${d.period ? esc(d.period) : 'période inconnue'}</div>
      </div>
    </div>
    <div class="home-doc-card-facts">
      <div><span class="fact-label">Référence</span>
        <span class="fact-value" title="${esc(d.filename)}">${esc(d.reference)}</span></div>
      <div><span class="fact-label">Taille</span>
        <span class="fact-value">${esc(fmt.bytes(d.sizeBytes))}</span></div>
    </div>
    <div class="home-doc-card-foot">
      <div class="doc-dests">${homeDocDests(d)}</div>
      <div class="home-doc-card-actions">${homeDocActions(d)}</div>
    </div>
  </div>`;
}

/** Recopie un document vers les destinations manquantes, sans retéléchargement. */
async function resendDocument(invoiceId, button) {
  button.disabled = true;
  button.innerHTML = '<span class="spinner"></span>';
  try {
    const result = await api(`/connectors/me/invoices/${invoiceId}/resend`, { method: 'POST' });
    showToast(result.message);
  } catch (err) {
    showToast(err.message);
  }
  await renderHome();
}

// --- f. État des destinations -----------------------------------------------

function widgetDestinations() {
  const cards = home.data.destinations
    .map((d) => {
      const space = d.space || { known: false };
      // Barre : occupation RÉELLE du volume, pas la part de crabe — sur un
      // partage de 550 Go, 0,58 Mo donnerait une barre vide et trompeuse.
      const pct = space.known && space.totalBytes
        ? Math.min(100, Math.round(((space.totalBytes - space.freeBytes) / space.totalBytes) * 100))
        : 0;

      // La mesure d'espace est gardée quelques minutes (lot 54) : l'écran dit
      // de quand elle date au lieu de la présenter comme instantanée.
      const datee = space.measuredAt
        ? ` <span class="text-faint" title="${esc(fmt.exact(space.measuredAt))}">(mesuré ${esc(fmt.relative(space.measuredAt))})</span>`
        : '';
      const remaining = space.known
        ? `<strong>${esc(fmt.bytes(space.freeBytes))} restants</strong>${datee}`
        : `<span class="text-faint" title="${esc(space.reason || '')}">espace restant inconnu</span>${datee}`;

      // « 12 documents · 3 en attente » : ce sont les documents de CE compte,
      // pas ceux de l'installation — c'est sur eux qu'agit « Synchroniser ».
      const attente = d.pending
        ? ` · <span class="dest-pending">${d.pending} en attente</span>`
        : '';

      return `
      <div class="dest-card-home">
        <div class="dest-card-top">
          <div class="dest-card-icon" style="background:${esc(d.color)};">${esc(d.letter)}${logoHtml(d)}</div>
          <div class="dest-card-name">${esc(d.name)}</div>
          <span class="badge-pill green">actif</span>
        </div>
        <div class="dest-space-bar" title="${esc(space.known ? `Volume occupé à ${pct} %` : 'Occupation du volume inconnue')}">
          <div class="dest-space-fill" style="width:${space.known ? Math.max(pct, 1) : 0}%;"></div>
        </div>
        <div class="dest-card-meta">${esc(fmt.bytes(d.usedBytes))} utilisés par crabe · ${remaining}</div>
        <div class="dest-card-meta">${d.yourFiles} document(s) à vous${attente}</div>
        <div class="dest-card-meta">
          ${d.lastTestAt
            ? `testé <span title="${esc(fmt.exact(d.lastTestAt))}">${esc(fmt.relative(d.lastTestAt))}</span> — ${d.lastTestOk ? 'succès' : 'échec'}`
            : 'jamais testé'}
        </div>
        <div class="dest-card-meta dest-sync-live" id="dest-sync-live-${esc(d.id)}" hidden></div>
        <div class="dest-card-actions">
          ${destSyncButton(d)}
          <button class="dest-test" onclick="testDestinationFromHome('${esc(d.id)}', this)">Tester</button>
          ${boutonDossier(d)}
        </div>
      </div>`;
    })
    .join('');

  const note = home.data.hiddenDestinationsNote
    ? `<div class="dest-hidden-note">${esc(home.data.hiddenDestinationsNote)}</div>`
    : '';

  return `${destSyncAll()}<div class="dests-grid">${cards}</div>${note}`;
}

/**
 * « Synchroniser » sur la carte d'une destination — sur TOUTES les cartes.
 *
 * ─── Ce que le lot 12 corrige ────────────────────────────────────────────────
 *
 * Jusqu'ici le bouton n'existait que sur les destinations secondaires. Sur une
 * installation où seul le stockage local est activé — le cas par défaut — l'accueil
 * n'en portait donc AUCUN, et le bloc ne disait pas pourquoi. Un bouton absent
 * ne s'explique pas : on le cherche, on ne le trouve pas, et on conclut que la
 * fonction n'existe pas.
 *
 * Chaque destination active porte donc le sien. Sur le stockage local il est grisé,
 * avec sa raison : le stockage local est la copie de RÉFÉRENCE, celle d'où partent
 * toutes les autres. La synchroniser vers elle-même n'aurait aucun sens — et
 * un document qui y manquerait ne se rattraperait pas par une copie, mais par
 * une nouvelle récupération chez le fournisseur.
 */
function destSyncButton(d) {
  if (d.canSync) {
    const quoi = d.pending
      ? `Envoyer vers ${d.name} les ${d.pending} document(s) qui lui manquent`
      : `${d.name} a déjà tout reçu — relancer ne fera rien de mal`;
    return `<button class="dest-sync" id="dest-sync-${esc(d.id)}" title="${esc(quoi)}"
                    onclick="syncDestinationFromHome('${esc(d.id)}', this)">Synchroniser</button>`;
  }

  return `<button class="dest-sync" id="dest-sync-${esc(d.id)}" disabled
                  title="${esc(RAISON_LOCAL)}">Synchroniser</button>`;
}

// --- « Ouvrir le dossier » (lot 106, R4) -------------------------------------
//
// Un bouton par destination, sur l'accueil et dans la modale du connecteur.
// Le serveur dit ce qu'il sait du dossier (server/destinations/dossier.js) :
// une ADRESSE web, quand l'interface du fournisseur en a une stable — le
// bouton l'ouvre dans un nouvel onglet —, sinon le CHEMIN, que le bouton
// copie. Mesuré au lot 106 : aucune destination n'a aujourd'hui d'adresse de
// dossier déductible de façon sûre, et le stockage local est un point de
// montage du serveur qu'un navigateur ne peut pas ouvrir — le bouton dit donc « Copier
// le chemin » partout. Rien n'est inventé, rien ne part sur le réseau.
//
// Le chemin ne voyage pas dans un attribut `onclick` : il reste ici, rangé
// sous une clé faite d'identifiants (`<destination>|<service>`).

const dossiersAffiches = new Map();

const ICON_DOSSIER =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/></svg>';

/**
 * Le bouton du dossier d'une destination `d` (`d.dossier` servi par le
 * serveur), pour le compte — et, depuis la modale, pour un service.
 */
function boutonDossier(d, connectorId = '') {
  const dossier = d?.dossier;
  if (!dossier?.chemin) return '';
  const cle = `${d.id}|${connectorId}`;
  dossiersAffiches.set(cle, { chemin: dossier.chemin, depuisLaRacine: !!dossier.depuisLaRacine, nom: d.name });
  // Une adresse ne s'ouvre que si elle est en https : jamais un `javascript:`,
  // jamais un `file:` qu'un navigateur refuserait de toute façon.
  if (dossier.adresse && /^https:\/\//i.test(dossier.adresse)) {
    return `<a class="dest-test btn-dossier" href="${esc(dossier.adresse)}" target="_blank" rel="noopener noreferrer">${ICON_DOSSIER} Ouvrir le dossier</a>`;
  }
  return `<button type="button" class="dest-test btn-dossier" onclick="copierCheminDossier('${esc(cle)}', this)"
            title="${esc(`Copie le chemin du dossier : ${dossier.chemin}`)}">${ICON_DOSSIER} Copier le chemin</button>`;
}

/**
 * Copie un texte dans le presse-papiers.
 *
 * crabe est souvent servi en HTTP simple : `navigator.clipboard` n'existe pas
 * hors d'un contexte sûr (mesuré au lot 66). La sélection d'une zone de texte
 * cachée, puis `execCommand('copy')`, marche partout où un clic de
 * l'utilisateur l'a demandée.
 *
 * @returns {Promise<boolean>}
 */
async function copierTexte(texte) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(texte);
      return true;
    } catch {
      /* refusé : la sélection prend le relais */
    }
  }
  const zone = document.createElement('textarea');
  zone.value = texte;
  zone.setAttribute('readonly', '');
  zone.setAttribute('aria-hidden', 'true');
  zone.style.position = 'fixed';
  zone.style.top = '0';
  zone.style.left = '0';
  zone.style.opacity = '0';
  document.body.appendChild(zone);
  zone.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  zone.remove();
  return ok;
}

/** Le clic de « Copier le chemin » : copié, et dit — sur le bouton et en message. */
async function copierCheminDossier(cle, bouton) {
  const dossier = dossiersAffiches.get(cle);
  if (!dossier) return;
  const ok = await copierTexte(dossier.chemin);
  // La sélection cachée a pris le focus : il revient au bouton (et reste dans
  // la modale quand c'est d'elle que vient le clic).
  bouton?.focus?.();
  const ou = dossier.depuisLaRacine ? '' : ` (depuis le dossier de crabe sur ${dossier.nom})`;
  if (!ok) {
    showToast(`La copie n'est pas possible dans ce navigateur. Le chemin${ou} : ${dossier.chemin}`);
    return;
  }
  showToast(`Chemin copié${ou} : ${dossier.chemin}`);
  if (bouton) {
    const avant = bouton.innerHTML;
    bouton.innerHTML = `${ICON_DOSSIER} Chemin copié`;
    clearTimeout(bouton.minuterieCopie);
    bouton.minuterieCopie = setTimeout(() => {
      bouton.innerHTML = avant;
    }, 2500);
  }
}

/** Pourquoi la copie de référence ne se synchronise pas vers elle-même. */
const RAISON_LOCAL =
  'Le stockage local est la copie de référence : c\'est d\'elle que partent toutes les autres. '
  + 'Il n\'y a rien à lui envoyer.';

/**
 * « Tout synchroniser vers les clouds » — visible en permanence.
 *
 * Grisé, avec l'explication et le chemin à suivre, quand aucun cloud n'est
 * activé. Le faire disparaître laissait croire que le bouton n'existait pas,
 * alors qu'il ne manquait qu'un réglage à deux écrans de là.
 */
function destSyncAll() {
  const secondaires = home.data.destinations.filter((d) => d.canSync);
  const attente = secondaires.reduce((n, d) => n + (d.pending || 0), 0);

  const note = secondaires.length
    ? attente
      ? `${attente} document(s) en attente de copie.`
      : 'Tout est déjà en place.'
    // ⚠ Cette phrase nommait « Proton Drive ou pCloud » jusqu'au lot 24, quand
    // les destinations étaient six constantes du code. Elles n'existent plus
    // d'office : nommer deux fournisseurs enverrait chercher sur l'écran
    // Stockage deux cartes qui n'y sont pas.
    : 'Aucun espace en ligne pour l\'instant — Administration → Stockage, puis « Ajouter un cloud ».';

  return `<div class="dests-head">
    <button class="dest-sync-all" id="dest-sync-all"${secondaires.length ? '' : ' disabled'}
            title="${esc(secondaires.length
              ? 'Envoyer à chaque cloud ce qui lui manque'
              : 'Il n\'y a aucun cloud vers lequel copier vos documents.')}"
            onclick="syncAllDestinations(this)">
      Tout synchroniser vers les clouds
    </button>
    <span class="dest-sync-note" id="dest-sync-note">${esc(note)}</span>
  </div>`;
}

/**
 * Suit une synchronisation jusqu'à son terme, et rend compte.
 *
 * Le serveur rend la main tout de suite — un rattrapage de cent documents vers
 * un cloud ne tient pas dans une requête HTTP — et publie son avancement. On
 * interroge chaque seconde, bouton grisé, jusqu'à ce qu'il ait fini.
 *
 * @param {(texte: string) => void} afficher
 * @returns {Promise<object>} l'état final
 */
async function suivreSynchronisation(afficher) {
  for (;;) {
    const etat = await api('/home/destinations/sync');
    if (!etat.running) return etat;
    afficher(
      etat.total
        ? `${etat.done}/${etat.total} document(s)…`
        : 'synchronisation…'
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * L'avancement de la synchronisation, écrit SUR les cartes (lot 35).
 *
 * ─── Ce que ça répare ────────────────────────────────────────────────────────
 *
 * Le 15/08/2026, une synchronisation de 632 documents vers pCloud tournait —
 * et rien à l'écran ne le disait : le bouton qui l'avait lancée affichait bien
 * son compteur, mais un rechargement de page le perdait, et le bloc de la
 * destination restait figé. La seule preuve de vie était le compte de fichiers
 * qui finissait par changer.
 *
 * ─── Le canal : le sondage périodique, pas le relais WebSocket ───────────────
 *
 * Le serveur publie déjà son avancement (`/home/destinations/sync`, un objet
 * en mémoire — voir destinations/sync.js) et ce fichier l'interrogeait déjà en
 * boucle pour le bouton. Le relais WebSocket de crabe, lui, est écrit pour les
 * flux noVNC des fenêtres visibles : y brancher un compteur demanderait de lui
 * apprendre un second protocole, pour gagner au mieux deux secondes de latence
 * sur un transfert qui en dure des centaines. Un sondage toutes les deux
 * secondes, actif SEULEMENT pendant qu'une synchronisation tourne, suffit.
 *
 * Le compte affiché vient de ce que la synchronisation a RÉELLEMENT fait
 * (`copied`/`failed`, incrémentés copie par copie) — jamais une estimation.
 */
let syncVeille = null;

/** Écrit l'avancement sur les cartes visées ; efface les autres. */
function majProgressionSync(etat) {
  for (const d of home.data?.destinations || []) {
    const ligne = document.getElementById(`dest-sync-live-${d.id}`);
    if (!ligne) continue;
    if (etat.running && (etat.destinationIds || []).includes(d.id)) {
      const bouts = [`synchronisation en cours — ${etat.copied} document(s) copié(s) sur ${etat.total}`];
      if (etat.failed) bouts.push(`${etat.failed} en échec`);
      ligne.textContent = bouts.join(', ');
      ligne.hidden = false;
    } else {
      ligne.textContent = '';
      ligne.hidden = true;
    }
  }
}

/**
 * Suit une synchronisation en cours — y compris une synchronisation lancée
 * AVANT l'arrivée sur la page, ou depuis un autre écran. À la fin : les
 * lignes s'effacent, le résultat s'écrit en toutes lettres dans la note du
 * bloc (pas seulement dans un toast qui disparaît), et l'accueil se recharge
 * pour remettre les compteurs à jour. Un échec en route est dit pareil —
 * jamais un bloc muet sur un échec (famille des lots 31 et 33).
 */
async function surveillerSynchronisation() {
  if (syncVeille) return; // une seule veille à la fois
  let etat;
  try {
    etat = await api('/home/destinations/sync');
  } catch {
    return; // l'accueil vient d'être rendu : ne rien casser pour un sondage
  }
  if (!etat.running) return;
  majProgressionSync(etat);

  let enVol = false; // 0.2.22 : un sondage à la fois, même sur un réseau lent
  syncVeille = setInterval(async () => {
    if (enVol) return;
    enVol = true;
    let suivant;
    try {
      suivant = await api('/home/destinations/sync');
    } catch {
      return; // réseau momentanément muet : on retentera au prochain tic
    } finally {
      enVol = false;
    }
    if (suivant.running) {
      majProgressionSync(suivant);
      return;
    }
    clearInterval(syncVeille);
    syncVeille = null;
    if (suivant.message) showToast(suivant.message);
    await renderHome();
    // Après le re-rendu : le compte rendu reste lisible dans la note du bloc.
    const note = document.getElementById('dest-sync-note');
    if (note && suivant.message) note.textContent = suivant.message;
  }, 2000);
}

/** Lance une synchronisation et attend son compte rendu. */
async function lancerSynchronisation({ bouton, destinationId = null, libelle }) {
  if (bouton?.disabled) return; // déjà en cours : pas de second lancement
  const rendu = bouton ? bouton.innerHTML : '';
  if (bouton) {
    bouton.disabled = true;
    bouton.innerHTML = '<span class="spinner"></span> démarrage…';
  }

  try {
    await api('/home/destinations/sync', {
      method: 'POST',
      body: destinationId ? { destinationId } : {},
    });
    // Les cartes suivent aussi, pas seulement le bouton : un rechargement de
    // page en cours de route ne perd plus l'avancement.
    surveillerSynchronisation();
    const etat = await suivreSynchronisation((texte) => {
      if (bouton) bouton.innerHTML = `<span class="spinner"></span> ${esc(texte)}`;
    });
    showToast(`${libelle} — ${etat.message}`);
  } catch (err) {
    showToast(err.message);
  } finally {
    if (bouton) {
      bouton.disabled = false;
      bouton.innerHTML = rendu;
    }
  }
  await rafraichirApresGeste();
}

/** « Synchroniser » sur la carte d'une destination (ou une ligne de suivi). */
async function syncDestinationFromHome(id, bouton) {
  const carte = home.data?.destinations?.find((d) => d.id === id)
    || suiviPage.donnees?.copyFailures?.find((f) => f.destinationId === id);
  await lancerSynchronisation({ bouton, destinationId: id, libelle: carte?.name || id });
}

/** « Tout synchroniser vers les clouds ». */
async function syncAllDestinations(bouton) {
  await lancerSynchronisation({ bouton, libelle: 'Toutes les destinations' });
}

/** Étapes d'un test de destination : un montage réseau peut mettre du temps. */
const ETAPES_DESTINATION = [
  { apres: 0, texte: 'test…' },
  { apres: 5000, texte: 'l\'espace ne répond pas encore…' },
];

async function testDestinationFromHome(id, button) {
  await actionLongue({
    bouton: button,
    etapes: ETAPES_DESTINATION,
    afficher: (texte) => {
      if (button) button.innerHTML = `<span class="spinner"></span> ${esc(texte)}`;
    },
    executer: async () => {
      try {
        const result = await api(`/home/destinations/${id}/test`, { method: 'POST' });
        showToast(result.message);
      } catch (err) {
        showToast(err.message);
      }
    },
  });
  await renderHome();
}

// ---------------------------------------------------------------------------
// Personnalisation : panneau, glisser-déposer, ordre
// ---------------------------------------------------------------------------

function openHomePanel() {
  // Verrou administrateur : le panneau ne s'ouvre pas du tout, il n'y aurait
  // rien à y faire. Le bouton est déjà grisé, ceci couvre l'appel direct.
  if (!home.access.adminAllowed) {
    showToast('La personnalisation de l\'accueil est désactivée par l\'administrateur.');
    return;
  }
  renderHomePanel();
  $('home-panel').classList.add('open');
  $('home-panel-overlay').classList.add('open');
}

function closeHomePanel() {
  $('home-panel').classList.remove('open');
  $('home-panel-overlay').classList.remove('open');
}

/**
 * « Figer mon accueil », dans le panneau qui sert à le réorganiser (lot 26).
 *
 * Ce réglage vivait dans Profil → Général. Il y était pourtant le seul de son
 * espèce : tout ce qui décide de la DISPOSITION de l'accueil — quels blocs,
 * dans quel ordre, sur quelle largeur, combien par page — se règle dans ce
 * panneau-ci. Figer, c'est décider qu'on n'y touche plus ; le chercher dans un
 * autre écran obligeait à faire l'aller-retour au moment précis où l'on vient
 * de comprendre qu'on est bloqué.
 *
 * Il est placé EN TÊTE, avant la liste des blocs, parce qu'il commande tout ce
 * qui suit : quand il est posé, les cases et les flèches en dessous sont
 * inertes, et il faut pouvoir le voir sans faire défiler.
 *
 * Le verrou de l'ADMINISTRATEUR, lui, ne se lève pas d'ici : l'interrupteur est
 * alors grisé et la note du dessus l'explique.
 */
function verrouAccueilHtml() {
  const { adminAllowed, personalLock } = home.access;

  return `<div class="panel-lock">
    <div class="panel-lock-head">
      <span class="panel-lock-title">Figer mon accueil</span>
      <span class="badge-pill ${personalLock ? 'amber' : 'gray'}">
        ${personalLock ? 'Accueil figé' : 'Accueil modifiable'}
      </span>
      <div class="toggle ${personalLock ? 'on' : ''} ${adminAllowed ? '' : 'disabled'}"
           role="switch" aria-checked="${personalLock ? 'true' : 'false'}"
           aria-label="Figer mon accueil"
           ${adminAllowed ? 'onclick="toggleHomeLock()"' : ''}><div class="knob"></div></div>
    </div>
    <div class="panel-lock-desc">${
      personalLock
        ? 'Les blocs ne peuvent plus être déplacés ni redimensionnés — pratique pour éviter '
          + 'un déplacement au doigt. Retirez ce verrou pour réorganiser votre accueil.'
        : 'Figez la disposition pour éviter de déplacer un bloc par mégarde, notamment sur '
          + 'écran tactile. Vous pouvez la défiger à tout moment.'
    }</div>
  </div>`;
}

function renderHomePanel() {
  const editable = home.access.canCustomize;

  const note = !home.access.adminAllowed
    ? '<div class="panel-lock-note">La personnalisation de l\'accueil est désactivée par ' +
      'l\'administrateur. La disposition ci-dessous reste celle qui s\'applique, mais elle ' +
      'ne peut plus être modifiée depuis ce compte.</div>'
    : home.access.personalLock
      ? '<div class="panel-lock-note">Votre accueil est figé. Retirez le verrou ci-dessous ' +
        'pour le réorganiser à nouveau.</div>'
      : '';

  $('home-panel-list').innerHTML =
    note + verrouAccueilHtml() +
    uniqueWidgets(home.widgets)
      .map((w, index, list) => {
        // Le réglage interne passe à la ligne sous sa rangée : `with-sub` est
        // ce qui autorise le retour à la ligne, sans quoi il viendrait se
        // serrer entre le titre du bloc et les flèches de déplacement.
        const reglage = reglageInterne(w, editable);
        return `
    <div class="panel-item ${editable ? '' : 'readonly'}${reglage ? ' with-sub' : ''}"
         data-widget="${esc(w.id)}"
         ${editable
           ? `draggable="true"
         ondragstart="onWidgetDragStart(event, '${esc(w.id)}')"
         ondragover="onWidgetDragOver(event)"
         ondrop="onWidgetDrop(event, '${esc(w.id)}')"
         ondragend="onWidgetDragEnd(event)"`
           : ''}>
      ${editable ? `<span class="panel-drag" title="Glisser pour réordonner">${ICON_GRIP}</span>` : ''}
      <label class="panel-item-title">
        <input type="checkbox" ${w.enabled ? 'checked' : ''} ${editable ? '' : 'disabled'}
               onchange="toggleHomeWidget('${esc(w.id)}', this.checked)">
        ${esc(w.title)}
      </label>
      ${editable ? `<div class="w-span-picker">${spanPicker(w)}</div>` : ''}
      <span class="panel-move">
        <button class="panel-move-btn" onclick="moveHomeWidget('${esc(w.id)}', -1)"
                ${index === 0 || !editable ? 'disabled' : ''} aria-label="Monter ${esc(w.title)}">↑</button>
        <button class="panel-move-btn" onclick="moveHomeWidget('${esc(w.id)}', 1)"
                ${index === list.length - 1 || !editable ? 'disabled' : ''} aria-label="Descendre ${esc(w.title)}">↓</button>
      </span>
      ${reglage}
    </div>`;
      })
      .join('');

  $('home-panel-reset').disabled = !editable;
}

/**
 * Le réglage propre à un bloc, sous sa ligne — aujourd'hui le seul est celui
 * des Statistiques.
 *
 * Il vit ICI, dans le panneau qui règle déjà l'accueil, et pas dans un second
 * écran de réglages : quelqu'un qui vient choisir ce que montre son accueil ne
 * doit pas avoir deux endroits à connaître.
 *
 * Un bloc DÉSACTIVÉ garde son réglage affiché, en grisé : le masquer ferait
 * disparaître le choix en même temps que le bloc, et il faudrait réactiver
 * celui-ci pour se rappeler ce qu'on y avait mis.
 */
function reglageInterne(widget, editable) {
  if (BLOCS_PAGINES[widget.id]) return reglageBlocListe(widget);
  if (BLOCS_BORNES[widget.id]) return reglageBlocBorne(widget);
  if (widget.id !== 'stats') return '';

  const choisis = statsChartsChoisis();
  const cases = statsChartsCatalog()
    .map(
      (c) => `<label class="panel-sub-item">
        <input type="checkbox" ${choisis.includes(c.id) ? 'checked' : ''}
               ${editable && widget.enabled ? '' : 'disabled'}
               onchange="toggleStatsChart('${esc(c.id)}', this.checked)">
        ${esc(c.title)}
      </label>${formeDeGraphique(c.id, choisis.includes(c.id), editable && widget.enabled)}`
    )
    .join('');

  return `<div class="panel-sub">
    <div class="panel-sub-title">Graphiques affichés</div>
    ${cases}
    <div class="panel-sub-note">
      Sans aucun graphique, le bloc garde ses chiffres : documents récupérés ce
      mois-ci, total, poids, connecteurs actifs et dernière récupération réussie.
    </div>
  </div>`;
}

/**
 * Le choix de forme d'un graphique — barres, courbe, anneau.
 *
 * Il n'apparaît QUE sous un graphique coché, et seulement si ce graphique a
 * plusieurs formes possibles. Proposer la forme d'un graphique éteint
 * demanderait de se rappeler ce qu'on règle ; et proposer un « choix » à une
 * seule entrée est un menu qui ne sert à rien.
 */
function formeDeGraphique(id, affiche, actif) {
  const formes = statsTypeCatalog()[id];
  if (!affiche || !formes || formes.length < 2) return '';

  const libelles = home.data?.statsTypeLabels || {};
  const courant = statsChartType(id);
  const options = formes
    .map(
      (t) => `<option value="${esc(t)}"${t === courant ? ' selected' : ''}>
        ${esc(libelles[t] || t)}</option>`
    )
    .join('');

  return `<div class="panel-sub-form">
    <select aria-label="Forme du graphique" ${actif ? '' : 'disabled'}
            onchange="setStatsChartType('${esc(id)}', this.value)">${options}</select>
  </div>`;
}

/**
 * Le réglage d'un bloc paginé : combien de lignes, et comment les présenter.
 *
 * ─── Pourquoi ces deux-là ne sont PAS grisés quand l'accueil est figé ───────
 *
 * « Figer mon accueil » protège la DISPOSITION — quels blocs, dans quel ordre,
 * sur quelle largeur —, pour qu'un accueil réglé ne bouge plus par accident.
 * Le nombre de lignes par page et la présentation en cartes ou en liste ne
 * changent pas la disposition : ce sont des réglages de LECTURE, exactement
 * comme la bascule de l'écran Applications, qui n'a jamais été verrouillée.
 *
 * Les geler ici retirerait à quelqu'un qui fige son accueil un réglage dont il
 * disposait avant ce lot — il vivait dans le profil, où aucun verrou ne
 * s'applique. Une protection ne doit pas coûter une capacité.
 */
function reglageBlocListe(widget) {
  const config = BLOCS_PAGINES[widget.id];
  const courant = pageSizeCourante(widget.id);
  const options = pageSizes()
    .map((n) => `<option value="${n}"${n === courant ? ' selected' : ''}>${n} lignes</option>`)
    .join('');

  return `<div class="panel-sub">
    <div class="panel-sub-title">Affichage du bloc</div>
    <div class="panel-sub-form">
      <select aria-label="Lignes par page — ${esc(config.titre)}"
              onchange="saveHomePageSize('${esc(widget.id)}', this.value)">${options}</select>
      <span class="view-switch panel-sub-switch">
        ${viewToggle(`home-${widget.id}`, config.setter)}
      </span>
    </div>
    <div class="panel-sub-note">
      Chaque bloc a son propre réglage : celui-ci ne touche pas l'autre.
    </div>
  </div>`;
}

/**
 * Le réglage d'un bloc qui montre le début de sa liste : combien de lignes
 * (0.2.29) — « Suivi d'actions » et « Mes connecteurs ».
 *
 * Dans le panneau, sous la ligne du bloc, comme la taille de page de ses
 * voisins : qui vient régler son accueil trouve tout au même endroit, et le
 * bloc lui-même ne porte que ce qu'il montre. Un menu comme le leur, pas une
 * rangée de boutons : le panneau n'a qu'une façon de demander « combien ».
 *
 * Réglage de LECTURE, lui aussi : il n'est pas grisé quand l'accueil est figé
 * (voir `reglageBlocListe`).
 */
function reglageBlocBorne(widget) {
  const config = BLOCS_BORNES[widget.id];
  const courant = lignesDuBloc(widget.id);
  const options = lignesProposees()
    .map(
      (n) => `<option value="${Number(n)}"${n === courant ? ' selected' : ''}>${Number(n)} ${esc(config.unite)}</option>`
    )
    .join('');

  return `<div class="panel-sub">
    <div class="panel-sub-title">Affichage du bloc</div>
    <div class="panel-sub-form">
      <select aria-label="${esc(config.nom)} — ${esc(config.titre)}"
              onchange="choisirLignes('${esc(widget.id)}', this.value)">${options}</select>
    </div>
    <div class="panel-sub-note">${esc(config.note)}</div>
  </div>`;
}

/**
 * Affiche ou retire un graphique du bloc « Statistiques ».
 *
 * Même garde que les autres gestes de l'accueil : un accueil figé ou une
 * personnalisation retirée par l'administrateur refuse aussi celui-ci — ce
 * réglage fait partie de la disposition, pas d'un réglage de confort à part.
 */
function toggleStatsChart(id, affiche) {
  if (!homeEditable()) return;

  const connus = statsChartsCatalog().map((c) => c.id);
  if (!connus.includes(id)) return;

  const courant = new Set(statsChartsChoisis());
  if (affiche) courant.add(id);
  else courant.delete(id);

  const suivant = connus.filter((x) => courant.has(x));
  prefs.values['home.stats.charts'] = suivant;
  if (home.data) home.data.statsCharts = suivant;

  renderHomeWidgets();
  renderHomePanel();
  savePref('home.stats.charts', suivant);
}

/**
 * Garde unique de toutes les modifications de l'accueil côté interface.
 * Le serveur refuse de toute façon (403) : ceci évite l'aller-retour et dit
 * pourquoi.
 */
function homeEditable() {
  if (home.access.canCustomize) return true;
  showToast(
    home.access.adminAllowed
      ? 'Accueil figé — retirez « Figer mon accueil » dans « Personnaliser l\'accueil ».'
      : 'La personnalisation de l\'accueil est désactivée par l\'administrateur.'
  );
  return false;
}

function toggleHomeWidget(id, enabled) {
  if (!homeEditable()) return;
  const widget = home.widgets.find((w) => w.id === id);
  if (!widget) return;
  widget.enabled = enabled;
  renderHomeWidgets();
  renderHomePanel();
  saveHomeWidgets();
}

/** Change la largeur d'un bloc : ligne entière, ½, ⅓ ou ¼. */
function setHomeWidgetSpan(id, span) {
  if (!homeEditable()) return;
  const widget = home.widgets.find((w) => w.id === id);
  if (!widget || widget.span === span) return;
  widget.span = span;
  renderHomeWidgets();
  renderHomePanel();
  saveHomeWidgets();
}

/**
 * Déplace un bloc d'un cran. C'est la solution tactile : le glisser-déposer
 * HTML5 ne fonctionne pas sur téléphone, ces deux flèches oui, partout.
 */
function moveHomeWidget(id, delta) {
  if (!homeEditable()) return;
  const from = home.widgets.findIndex((w) => w.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= home.widgets.length) return;
  const [moved] = home.widgets.splice(from, 1);
  home.widgets.splice(to, 0, moved);
  renderHomeWidgets();
  renderHomePanel();
  saveHomeWidgets();
}

function onWidgetDragStart(event, id) {
  home.dragId = id;
  event.currentTarget.classList.add('dragging');
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    // Firefox refuse de démarrer un glisser sans donnée associée.
    event.dataTransfer.setData('text/plain', id);
  }
}

function onWidgetDragOver(event) {
  event.preventDefault();
}

function onWidgetDrop(event, targetId) {
  event.preventDefault();
  if (!homeEditable()) return;
  const from = home.widgets.findIndex((w) => w.id === home.dragId);
  const to = home.widgets.findIndex((w) => w.id === targetId);
  if (from < 0 || to < 0 || from === to) return;
  const [moved] = home.widgets.splice(from, 1);
  home.widgets.splice(to, 0, moved);
  renderHomeWidgets();
  renderHomePanel();
  saveHomeWidgets();
}

function onWidgetDragEnd(event) {
  event.currentTarget.classList.remove('dragging');
  home.dragId = null;
}

/** Enregistre la disposition en base — jamais dans localStorage. */
async function saveHomeWidgets() {
  try {
    const { widgets, access } = await api('/home/widgets', {
      method: 'PUT',
      body: {
        widgets: home.widgets.map((w) => ({ id: w.id, enabled: w.enabled, span: w.span })),
      },
    });
    home.widgets = uniqueWidgets(widgets);
    if (access) home.access = access;
  } catch (err) {
    showToast(`Disposition non enregistrée — ${err.message}`);
  }
}

async function resetHomeWidgets() {
  if (!homeEditable()) return;
  try {
    const { widgets, access } = await api('/home/widgets/reset', { method: 'POST' });
    home.widgets = uniqueWidgets(widgets);
    if (access) home.access = access;
    renderHomeWidgets();
    renderHomePanel();
    showToast('Disposition par défaut restaurée');
  } catch (err) {
    showToast(err.message);
  }
}

// ---------------------------------------------------------------------------
// La modale du connecteur (anciennement « aperçu rapide »)
// ---------------------------------------------------------------------------

// La modale du connecteur (lot 106) — ce que `openQuickview` ouvre depuis
// « Mes connecteurs ».
//
// ─── Ce qu'elle porte, et ce qu'elle ne porte plus ───────────────────────────
//
// En-tête : le service et son état, dit en mots (« Connecté · dernière
// synchronisation il y a 3 j », « En pause », « Session expirée »…). Un
// bandeau quand le service demande une reconnexion, avec le geste existant
// (« Se reconnecter » : la fenêtre de connexion, ou la fiche en saisie). Une
// barre d'actions : synchroniser (la file, une récupération à la fois),
// ouvrir le site, mettre en pause ou reprendre (lot 82), ajouter un compte.
// Trois onglets : Aperçu, Comptes, Destinations.
//
// ⚠ AUCUN suivi d'actions ici, ni onglet ni ligne : il a sa page, « Suivi
// d'actions », que le titre du bloc de l'accueil ouvre. La modale dit l'ÉTAT
// du service ; l'historique des récupérations n'y entre pas.
//
// Aucun identifiant de compte entier, aucun jeton, aucune adresse de page
// privée n'y est écrit ni mis dans un attribut : les comptes arrivent du
// serveur titrés et masqués (`comptes`, routes/connectors.js).

const modaleConnecteur = {
  /** Le service affiché, et la réponse de GET /api/connectors/:id. */
  id: null,
  donnees: null,
  onglet: 'apercu',
  /** L'élément qui avait le focus à l'ouverture : il le retrouve à la fermeture. */
  retour: null,
  ouverte: false,
};

/** L'état du service en une ligne, sous son nom. */
function ligneEtatConnecteur(connector) {
  const etat = connector.health || {};
  if (connector.disabledAt) return { texte: 'En pause · aucune récupération planifiée', ton: 'gray' };
  // Lot 111 : un site hors ligne dit sa dernière RÉUSSITE, pas la tentative
  // qui vient d'échouer (l'étiquette le dit déjà).
  if (etat.horsLigne) {
    return { texte: `${etat.title} · ${etat.horsLigne.ligne.toLowerCase()}`, ton: 'gray' };
  }
  const quand = connector.lastRunAt
    ? ` · dernière synchronisation ${fmt.relative(connector.lastRunAt)}`
    : ' · jamais synchronisé';
  return { texte: `${etat.title || 'État inconnu'}${quand}`, ton: etat.tone || 'gray' };
}

/** Le service demande-t-il de se reconnecter ? (le geste de `health`) */
function demandeReconnexion(connector) {
  return connector.health?.action?.label === 'Se reconnecter';
}

/**
 * Le bandeau sous l'en-tête : quand le service demande une reconnexion — ou
 * qu'une récupération a échoué —, la phrase de `health` (écrite pour ce
 * service, jamais le message brut du fournisseur) et, s'il le faut, « Se
 * reconnecter ». Rien quand tout va bien, ni en pause.
 */
function bandeauConnecteur(connector) {
  const etat = connector.health || {};
  // Lot 111 : un site hors ligne n'appelle aucun geste, mais sa phrase dit
  // quand aura lieu le prochain essai — en gris, comme son étiquette.
  if (!connector.disabledAt && etat.code === 'hors-ligne' && etat.detail) {
    return `<div class="mc-bandeau gray" role="status">
    <span class="mc-bandeau-texte"><strong>${esc(etat.title)}.</strong> ${esc(etat.detail)}</span>
  </div>`;
  }
  if (connector.disabledAt || etat.connected && etat.code !== 'error') return '';
  if (!demandeReconnexion(connector) && etat.code !== 'error') return '';
  const geste = demandeReconnexion(connector)
    ? `<button type="button" class="mc-reconnecter" ${reconnectAttributes(connector)}>Se reconnecter</button>`
    : '';
  return `<div class="mc-bandeau ${etat.tone === 'amber' ? 'amber' : 'red'}" role="alert">
    <span class="mc-bandeau-texte"><strong>${esc(etat.title || 'À vérifier')}.</strong>
      ${esc(etat.detail || 'Une erreur est survenue lors de la dernière récupération.')}</span>
    ${geste}
  </div>`;
}

/** La liste qui porte les COMPTES du service (`plusieursComptes`), ou null. */
function listeDesComptes(connector) {
  const cle = connector.plusieursComptes;
  return cle ? (connector.fields || []).find((f) => f.key === cle && f.type === 'multiselect') || null : null;
}

/** La barre d'actions. */
function actionsConnecteur(connector) {
  const etat = connector.health || {};
  const enPause = !!connector.disabledAt;
  const peutSynchroniser = !enPause && !!etat.canSync;
  const raison = enPause
    ? 'Ce service est en pause : reprenez-le d\'abord.'
    : demandeReconnexion(connector)
      ? 'Reconnectez-vous d\'abord : la connexion enregistrée ne vaut plus.'
      : 'Ce service ne peut pas être synchronisé pour le moment.';
  const synchroniser = `<button type="button" class="btn-secondary mc-action" id="qv-synchroniser"
      ${peutSynchroniser ? `onclick="synchroniserDepuisModale('${esc(connector.id)}', this)"` : `disabled title="${esc(raison)}"`}>
      ${WIDGET_ICONS.sync} Synchroniser maintenant</button>`;
  const site = connector.site
    ? `<a class="btn-ghost mc-action" id="qv-site" href="https://${esc(connector.site)}" target="_blank" rel="noopener noreferrer">
        Ouvrir le site <span aria-hidden="true">↗</span><span class="visually-hidden"> (nouvel onglet)</span></a>`
    : '';
  const pause = `<button type="button" class="btn-ghost mc-action" id="qv-pause"
      onclick="basculerDepuisModale('${esc(connector.id)}', ${enPause ? 'true' : 'false'}, this)">
      ${enPause ? 'Reprendre' : 'Mettre en pause'}</button>`;
  const ajout = listeDesComptes(connector)
    ? `<button type="button" class="btn-ghost mc-action" id="qv-ajouter"
         onclick="ajouterUnCompte('${esc(connector.id)}')">+ Ajouter un autre compte</button>`
    : '';
  return `${synchroniser}${site}${pause}${ajout}`;
}

/** Onglet « Aperçu » : les trois derniers documents, puis Modifier et le Store. */
function apercuConnecteur(connector, invoices) {
  const trois = (invoices || []).slice(0, 3);
  $('qv-docs').innerHTML = trois.length
    ? trois
        .map(
          (doc) => `
      <div class="qv-doc">
        <div class="qv-doc-icon" aria-hidden="true">PDF</div>
        <div class="qv-doc-main">
          <div class="qv-doc-name">${esc(doc.filename)}</div>
          <div class="qv-doc-date">Importé le ${esc(fmt.date(doc.fetched_at))} · ${esc(fmt.bytes(doc.size_bytes))}</div>
        </div>
        <a class="doc-dl" href="/api/connectors/me/invoices/${Number(doc.id)}/file" download
           aria-label="Télécharger ${esc(doc.filename)}" title="Télécharger ${esc(doc.filename)}">${ICON_DOWNLOAD}</a>
      </div>`
        )
        .join('')
    : '<div class="empty-state">Aucun document pour l\'instant.</div>';

  const comptes = (modaleConnecteur.donnees?.comptes || []).length;
  $('qv-liens').innerHTML = `
    <button type="button" class="mc-lien" onclick="closeQuickview({ rendreFocus: false }); reconfigureConnector('${esc(connector.id)}')">
      <span class="mc-lien-texte"><span class="mc-lien-titre">Modifier</span>
        <span class="mc-lien-sous">Identifiants, historique et éléments suivis · ${comptes > 1 ? `${comptes} comptes` : '1 compte'}</span></span>
      <span aria-hidden="true">›</span>
    </button>
    <button type="button" class="mc-lien" onclick="voirDansLeStore('${esc(connector.id)}')">
      <span class="mc-lien-texte"><span class="mc-lien-titre">Voir dans le Store</span>
        <span class="mc-lien-sous">La fiche du connecteur, son aide et ses limites connues</span></span>
      <span aria-hidden="true">›</span>
    </button>`;
}

/** Onglet « Comptes ». */
function comptesConnecteur(connector, comptes) {
  const liste = listeDesComptes(connector);
  const etat = ligneEtatConnecteur(connector);
  const quand = connector.lastRunAt ? `synchronisé ${fmt.relative(connector.lastRunAt)}` : 'jamais synchronisé';
  const rangs = (comptes || [])
    .map(
      (compte) => `
    <div class="mc-rang">
      <span class="mc-point ${esc(etat.ton)}" role="img" aria-label="${esc(connector.disabledAt ? 'En pause' : connector.health?.title || 'État inconnu')}"></span>
      <span class="mc-rang-texte">
        <span class="mc-rang-titre">${esc(compte.titre)}</span>
        <span class="mc-rang-sous">${compte.masque ? `${esc(compte.masque)} · ` : ''}${esc(connector.disabledAt ? 'en pause' : connector.health?.title || '')} · ${esc(quand)}</span>
      </span>
      <button type="button" class="btn-mini" onclick="closeQuickview({ rendreFocus: false }); reconfigureConnector('${esc(connector.id)}')">Modifier</button>
    </div>`
    )
    .join('');

  let intro;
  let pied;
  if (liste) {
    intro = comptes.length > 1
      ? `Ce service est suivi avec ${comptes.length} comptes, relevés sur votre identifiant ${esc(connector.name)} : chacun a son dossier.`
      : `Un seul compte est relié à ce service. Si votre identifiant ${esc(connector.name)} en donne d'autres, vous pouvez les ajouter.`;
    pied = `<button type="button" class="btn-secondary mc-ajout" onclick="ajouterUnCompte('${esc(connector.id)}')">+ Ajouter un compte ${esc(connector.name)}</button>
      <div class="mc-note">Le formulaire relève la liste « ${esc(liste.label)} » chez ${esc(connector.name)} : cochez celui à suivre.</div>`;
  } else {
    intro = comptes.length > 1
      ? `Ce service est suivi avec ${comptes.length} comptes.`
      : 'Un seul compte est relié à ce service.';
    pied = `<div class="mc-note">crabe relie un seul identifiant ${esc(connector.name)} à votre compte : en saisir un autre
      remplacerait celui-ci. Pour suivre un second compte ${esc(connector.name)}, il faut aujourd'hui un autre compte crabe.</div>`;
  }
  return `<div class="mc-intro">${intro}</div>${rangs}${pied}`;
}

/** L'état des copies d'une destination, pour CE service. */
function etatDestinationService(d) {
  if (!d.documents) return { ton: 'gray', texte: 'Rien à envoyer pour l\'instant' };
  if (d.enEchec) return { ton: 'red', texte: `${d.enEchec} document(s) en échec de copie` };
  if (d.enAttente) return { ton: 'amber', texte: `${d.enAttente} document(s) en attente d'envoi` };
  return { ton: 'green', texte: `À jour · ${d.copies} document(s)` };
}

/** Onglet « Destinations ». */
function destinationsConnecteur(connector, destinations) {
  if (!destinations?.length) {
    return '<div class="mc-intro">Aucun espace de stockage ne reçoit les documents de ce service pour le moment.</div>';
  }
  return `<div class="mc-intro">Où crabe range les documents de ce service.</div>${destinations
    .map((d) => {
      const etat = etatDestinationService(d);
      const ou = d.dossier?.depuisLaRacine ? '' : 'dans le dossier de crabe : ';
      return `
    <div class="mc-rang">
      <span class="mc-point ${esc(etat.ton)}" role="img" aria-label="${esc(etat.texte)}"></span>
      <span class="mc-rang-texte">
        <span class="mc-rang-titre">${esc(d.name)}</span>
        <span class="mc-rang-sous mc-chemin">${esc(ou)}${esc(d.dossier?.chemin || '')}</span>
        <span class="mc-rang-sous">${esc(etat.texte)}</span>
      </span>
      ${boutonDossier(d, connector.id)}
    </div>`;
    })
    .join('')}`;
}

/** Montre l'onglet voulu ; les autres se cachent (`hidden`), le focus suit au clavier. */
function choisirOngletConnecteur(nom, { focus = false } = {}) {
  modaleConnecteur.onglet = nom;
  for (const onglet of ['apercu', 'comptes', 'destinations']) {
    const actif = onglet === nom;
    const bouton = $(`qv-tab-${onglet}`);
    bouton?.setAttribute('aria-selected', actif ? 'true' : 'false');
    bouton?.setAttribute('tabindex', actif ? '0' : '-1');
    const panneau = $(`qv-panel-${onglet}`);
    if (panneau) panneau.hidden = !actif;
  }
  if (focus) $(`qv-tab-${nom}`)?.focus?.();
}

/** Flèches gauche et droite, Origine, Fin : d'un onglet à l'autre. */
function clavierOngletsConnecteur(event) {
  const ordre = ['apercu', 'comptes', 'destinations'];
  const ici = ordre.indexOf(modaleConnecteur.onglet);
  let cible = null;
  if (event.key === 'ArrowRight') cible = ordre[(ici + 1) % ordre.length];
  else if (event.key === 'ArrowLeft') cible = ordre[(ici + ordre.length - 1) % ordre.length];
  else if (event.key === 'Home') cible = ordre[0];
  else if (event.key === 'End') cible = ordre[ordre.length - 1];
  if (!cible) return;
  event.preventDefault();
  choisirOngletConnecteur(cible, { focus: true });
}

/** Dessine la modale à partir de `modaleConnecteur.donnees`. */
function rendreModaleConnecteur() {
  const { connector, invoices, destinations, comptes } = modaleConnecteur.donnees;
  applyLogo($('qv-logo'), connector);
  $('qv-name').textContent = connector.name;
  const etat = ligneEtatConnecteur(connector);
  $('qv-etat').textContent = etat.texte;
  $('qv-point').className = `mc-point ${etat.ton}`;
  $('qv-bandeau').innerHTML = bandeauConnecteur(connector);
  $('qv-actions').innerHTML = actionsConnecteur(connector);
  $('qv-tab-comptes').textContent = `Comptes (${(comptes || []).length})`;
  apercuConnecteur(connector, invoices);
  $('qv-panel-comptes').innerHTML = comptesConnecteur(connector, comptes || []);
  $('qv-panel-destinations').innerHTML = destinationsConnecteur(connector, destinations || []);
  choisirOngletConnecteur(modaleConnecteur.onglet);
}

async function openQuickview(id) {
  const reouverture = modaleConnecteur.ouverte && modaleConnecteur.id === id;
  if (!reouverture) {
    modaleConnecteur.retour = document.activeElement;
    modaleConnecteur.onglet = 'apercu';
  }
  state.currentConnectorId = id;
  modaleConnecteur.id = id;
  modaleConnecteur.donnees = await api(`/connectors/${id}`);
  rendreModaleConnecteur();
  $('qv-overlay').classList.add('show');
  modaleConnecteur.ouverte = true;
  if (!reouverture) $('qv-tab-apercu')?.focus?.();
}

/**
 * Ferme la modale ; le focus revient sur ce qui l'avait ouverte (la vignette
 * du connecteur), sauf quand la fermeture mène ailleurs (`rendreFocus: false`).
 */
function closeQuickview({ rendreFocus = true } = {}) {
  $('qv-overlay').classList.remove('show');
  if (!modaleConnecteur.ouverte) return;
  modaleConnecteur.ouverte = false;
  const retour = modaleConnecteur.retour;
  modaleConnecteur.retour = null;
  if (!rendreFocus) return;
  // L'accueil a pu se redessiner pendant que la modale était ouverte (une
  // pause, une synchronisation) : la vignette d'origine n'existe plus, sa
  // remplaçante porte le même geste.
  const cible = retour?.isConnected
    ? retour
    : document.querySelector(`.conn-item[onclick="openHomeConnector('${String(modaleConnecteur.id || '').replace(/[^a-z0-9-]/g, '')}')"]`);
  cible?.focus?.();
}

/**
 * Le clavier dans la modale : Échap la ferme elle seule (le gestionnaire
 * commun fermerait tout sans rendre le focus), Tab tourne dans la modale.
 */
function clavierModaleConnecteur(event) {
  if (!modaleConnecteur.ouverte) return;
  if (event.key === 'Escape') {
    event.stopPropagation();
    closeQuickview();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = [...$('qv-dialog').querySelectorAll(
    'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
  )].filter((e) => !e.closest('[hidden]') && e.offsetParent !== null);
  if (!focusables.length) return;
  const premier = focusables[0];
  const dernier = focusables[focusables.length - 1];
  if (event.shiftKey && (document.activeElement === premier || !$('qv-dialog').contains(document.activeElement))) {
    event.preventDefault();
    dernier.focus();
  } else if (!event.shiftKey && document.activeElement === dernier) {
    event.preventDefault();
    premier.focus();
  }
}

/** « Synchroniser maintenant » : la file existante (une récupération à la fois). */
async function synchroniserDepuisModale(id, bouton) {
  if (bouton) {
    bouton.disabled = true;
    bouton.innerHTML = '<span class="spinner" aria-hidden="true"></span> Demande envoyée…';
  }
  // Le compte rendu passe par le chemin de l'accueil : message, carte de
  // synchronisation, veille de la file.
  await runHomeSync(id);
  await loadConnectors().catch(() => {});
  if (modaleConnecteur.ouverte && modaleConnecteur.id === id) {
    await openQuickview(id).catch(() => {});
    $('qv-synchroniser')?.focus?.();
  }
  if ($('view-home')?.classList.contains('active')) renderHome();
}

/** « Mettre en pause » / « Reprendre » : la pause du lot 82, même route. */
async function basculerDepuisModale(id, actif, bouton) {
  const nom = state.connectors?.find?.((c) => c.id === id)?.name || 'Ce service';
  if (bouton) bouton.disabled = true;
  try {
    await api(`/connectors/${id}/activation`, { method: 'PUT', body: { actif } });
    showToast(
      actif
        ? `${nom} rallumé — il reprend son rythme habituel.`
        : `${nom} en pause — sa connexion et ses documents sont conservés.`
    );
    await loadConnectors().catch(() => {});
    await openQuickview(id);
    $('qv-pause')?.focus?.();
    if ($('view-home')?.classList.contains('active')) renderHome();
  } catch (err) {
    if (bouton) bouton.disabled = false;
    showToast(err.message);
  }
}

/**
 * « Ajouter un compte » : le formulaire du multi-compte qui existe — la fiche
 * du service, ouverte sur sa liste de comptes (`plusieursComptes`) et son
 * bouton « Mettre à jour la liste » / « Relancer la découverte ». Absent pour
 * un service qui ne relie qu'un identifiant : l'onglet « Comptes » dit
 * pourquoi.
 */
function ajouterUnCompte(id) {
  const connector = state.connectors.find((c) => c.id === id) || modaleConnecteur.donnees?.connector;
  const liste = connector ? listeDesComptes(connector) : null;
  if (!liste) return;
  closeQuickview({ rendreFocus: false });
  openModal(id);
  const champ = document.querySelector(`#modal-fields [data-key="${liste.key}"]`);
  if (!champ) return;
  // La liste vit sous « Options avancées », repliées à l'ouverture.
  if ($('adv-body')?.contains(champ) && $('adv-body').style.display === 'none') toggleAdvanced();
  const bloc = champ.closest('.field') || champ;
  bloc.scrollIntoView?.({ block: 'center' });
  (bloc.querySelector('.session-actions button:last-child') || bloc.querySelector('input, button'))?.focus?.();
}

/** « Voir dans le Store » : la fiche de CE connecteur, sur l'écran du Store. */
function voirDansLeStore(id) {
  closeQuickview({ rendreFocus: false });
  showView('store');
  openModal(id);
}

/**
 * « Voir les documents » depuis la modale d'un connecteur : la liste s'ouvre
 * FILTRÉE sur lui.
 *
 * C'était le comportement d'origine (openPapiersFor filtrait sur le connecteur
 * courant) ; le retrait de « Mes Papiers » (09/08/2026) puis le retour de
 * l'écran « Mes documents » ont rebranché ce bouton sur la liste globale —
 * régression rapportée le 08/09/2026. Le filtre est celui du menu déroulant de
 * l'écran : on en ressort sur place (« Tous les services »). La recherche et
 * la période d'une visite précédente sont effacées — elles cacheraient les
 * documents qu'on vient précisément voir.
 */
function openDocsForConnector() {
  docs.query.connector = state.currentConnectorId || '';
  docs.query.q = '';
  docs.query.period = '';
  // Lot 107 : l'explorateur arrive, lui aussi, filtré sur ce service.
  explo.filtre = {
    ...explo.filtre,
    service: IDENTIFIANT_SUR.test(String(state.currentConnectorId || '')) ? state.currentConnectorId : '',
    annee: '',
    q: '',
  };
  explo.selection = null;
  closeQuickview({ rendreFocus: false });
  showView('documents');
}

$('qv-overlay')?.addEventListener?.('keydown', clavierModaleConnecteur);
// Le clic à côté ferme la modale ET rend le focus au connecteur : enregistré
// AVANT le gestionnaire commun, qui ne fait que masquer.
$('qv-overlay')?.addEventListener?.('click', (event) => {
  if (event.target === event.currentTarget) closeQuickview();
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * ─── Le Store ne signale plus les logos manquants (lot 13) ───────────────────
 *
 * Le lot 12 posait un badge « logo manquant » et un cadre rouge sur les tuiles
 * du Store, pour les administrateurs seulement. C'était encore de trop : le
 * Store est l'écran où l'on vient CHERCHER un service, pas celui où l'on
 * administre l'application. Un cadre rouge y annonce une panne là où il n'y en
 * a aucune — une pastille à initiales est un état parfaitement normal —, et il
 * la montre à l'administrateur au moment précis où il fait autre chose.
 *
 * Le signalement vit désormais à un seul endroit, celui où il sert :
 * **Paramètres → Applications → Logos**, avec le bouton « Récupérer » à côté.
 * Voir `logoRaisonManque()` dans admin.js.
 */

/**
 * Le Store, en deux temps : `renderStore()` recharge le catalogue,
 * `renderStoreGrid()` réaffiche à partir de ce qui est déjà en mémoire.
 *
 * La distinction compte : taper dans la recherche redessine la grille à chaque
 * frappe, et refaire un aller-retour au serveur à chaque lettre pour
 * quatre-vingts tuiles serait absurde.
 */
async function renderStore() {
  await loadConnectors();
  // Le filtre mémorisé sur le compte est reposé sur la case AVANT le premier
  // rendu : le retrouver décoché alors qu'il est enregistré serait pire que
  // de ne pas le mémoriser du tout.
  state.storeAvailableOnly = !!prefs.values['store.availableOnly'];
  const champ = $('store-available-only');
  if (champ) champ.checked = state.storeAvailableOnly;
  renderStoreGrid();
}

/**
 * Les pastilles de catégories.
 *
 * L'ordre et les libellés viennent du SERVEUR (`/api/connectors`), plus d'une
 * liste écrite en dur ici : elle serait à tenir à jour à chaque catégorie
 * ajoutée, et le lot 11 en a ajouté neuf d'un coup.
 *
 * **Une catégorie vide ne s'affiche pas.** Elle est calculée sur ce que la
 * recherche et le filtre laissent passer : chercher « spotify » ne doit pas
 * laisser treize pastilles qui ne mènent nulle part.
 */
function storeCategories(visibles) {
  const presentes = new Set(visibles.map((c) => c.category));
  return [
    { id: 'all', label: 'Toutes' },
    ...(state.categories || []).filter((cat) => presentes.has(cat.id)),
  ];
}

/** Ce que la recherche et le filtre « disponibles » laissent passer. */
function storeVisibles() {
  const recherche = ($('store-search')?.value || '').trim().toLowerCase();

  return state.connectors.filter((c) => {
    // Lot 108 : un non faisable n'est plus dans le Store, même installé (le
    // serveur ne l'envoie qu'à son compte, pour « Mes connecteurs »).
    if (estNonFaisable(c)) return false;
    // 0.2.15 : un autre compte n'est pas un service de plus — il vit dans
    // « Mes connecteurs », la tuile du Store reste celle du service.
    if (c.instanceDe) return false;
    if (state.storeAvailableOnly && c.planned) return false;
    if (!recherche) return true;
    // Le nom d'abord, mais aussi la description et le site : quelqu'un qui
    // cherche « électricité » ou « sncf-connect.com » doit trouver.
    return [c.name, c.description, c.site, c.categoryLabel]
      .some((champ) => String(champ || '').toLowerCase().includes(recherche));
  });
}

function renderStoreGrid() {
  const visibles = storeVisibles();
  const categories = storeCategories(visibles);

  // Une catégorie qui vient de disparaître ne doit pas rester sélectionnée :
  // la grille serait vide sans qu'on comprenne pourquoi.
  if (!categories.some((cat) => cat.id === state.currentCat)) state.currentCat = 'all';

  $('store-count').textContent = storeCountLabel();
  $('store-pills').innerHTML = categories
    .map(
      (cat) =>
        `<button class="pill ${state.currentCat === cat.id ? 'active' : ''}" `
        + `onclick="filterCat('${esc(cat.id)}')">${esc(cat.label)}</button>`
    )
    .join('');

  const retenus = visibles.filter(
    (c) => state.currentCat === 'all' || c.category === state.currentCat
  );

  let html = '';
  for (const cat of categories) {
    if (cat.id === 'all') continue;
    const items = retenus.filter((c) => c.category === cat.id);
    if (!items.length) continue;
    html += `<div class="cat-block"><div class="cat-title">${esc(cat.label)}</div>`
      + `<div class="grid">${items.map(storeCard).join('')}</div></div>`;
  }

  // Le groupe « Non faisables » (lots 103 et 106) n'existe plus : ces services
  // ont quitté le logiciel (lot 108, décision du 12/10/2026). Ils restent sur
  // la page publique des connecteurs.

  $('store-grid').innerHTML = html || storeEmptyState();
}

/**
 * Un service que la reconnaissance a prouvé impossible (`unfeasible`, lot
 * 36) : le même critère que la page publique des connecteurs. Depuis le lot
 * 106, un connecteur ÉCRIT peut l'être aussi (EDF, Engie… — décision du
 * 12/10/2026) : il quitte les services disponibles pour ce groupe.
 */
function estNonFaisable(c) {
  return !!String(c.unfeasible || '').trim();
}

/**
 * « 13 services disponibles, 71 à venir ».
 *
 * Le compte vient du serveur, sur le périmètre de CE compte : un service
 * réservé à quelqu'un d'autre ne doit pas gonfler un nombre affiché à tous.
 */
function storeCountLabel() {
  const counts = state.storeCounts || { available: 0, planned: 0, pending: 0 };
  const disponibles = `${counts.available} service${counts.available > 1 ? 's' : ''} disponible${counts.available > 1 ? 's' : ''}`;
  // Les services « pas encore testés » ne sont visibles que d'un
  // administrateur, et ils sont dits à part : les additionner aux disponibles
  // ferait annoncer un catalogue plus large qu'il ne l'est vraiment.
  const attente = counts.pending
    ? `, ${counts.pending} pas encore testé${counts.pending > 1 ? 's' : ''}`
    : '';
  // `aVenir` vient du serveur depuis le lot 106 ; le calcul d'avant reste le
  // repli d'un serveur plus ancien. Les non faisables ne sont plus comptés
  // (lot 108) : ils ont quitté le logiciel.
  const aVenir = Number.isInteger(counts.aVenir) ? counts.aVenir : (counts.planned || 0);
  if (!aVenir) {
    return attente
      ? `${disponibles}${attente}`
      : `${disponibles} — installez et configurez les sources de vos factures`;
  }
  return `${disponibles}${attente}, ${aVenir} à venir`;
}

/** Rien à afficher : dire pourquoi, et proposer le geste qui débloque. */
function storeEmptyState() {
  const recherche = ($('store-search')?.value || '').trim();
  if (recherche && state.storeAvailableOnly) {
    return '<div class="empty-state">Aucun service disponible ne correspond à votre recherche. '
      + 'Décochez « Seulement les services disponibles » pour voir aussi ce qui est à venir.</div>';
  }
  if (recherche) {
    return `<div class="empty-state">Aucun service ne correspond à « ${esc(recherche)} ».</div>`;
  }
  if (state.storeAvailableOnly) {
    return '<div class="empty-state">Aucun service disponible dans cette catégorie — '
      + 'décochez « Seulement les services disponibles » pour voir ce qui est à venir.</div>';
  }
  return '<div class="empty-state">Aucun service dans cette catégorie.</div>';
}

/**
 * Une tuile du Store.
 *
 * Deux formes, et une seule différence : le bouton « Installer » d'un service
 * disponible devient un **badge grisé** pour un service annoncé. Un badge, et
 * pas un bouton désactivé : un bouton invite à cliquer, et un clic qui ne
 * produit rien de perceptible laisse croire à une panne. Rien ne se passe donc
 * au clic — ni fenêtre, ni message —, y compris sur la carte entière.
 *
 * La description n'apparaît QUE sur les tuiles annoncées : elles n'ont ni état
 * ni action à afficher, la place est libre, et c'est là que se lit la réserve
 * des quatre banques — « sa disponibilité n'est pas garantie » n'a aucun
 * intérêt caché dans une infobulle.
 */
function storeCard(c) {
  // Une entrée sans logo affiche simplement sa pastille à initiales : ni
  // mention, ni bordure. Voir le bloc « Le Store ne signale plus les logos
  // manquants » ci-dessus.
  const pastille = `<div class="badge-logo" style="background:${esc(c.color)};">`
    + `${esc(c.letters)}${logoHtml(c)}</div>`;

  // Un connecteur écrit déclaré non faisable (lot 106) prend la même tuile
  // qu'une annonce non faisable : grisée, sa raison, aucun « Installer ».
  if (c.planned || estNonFaisable(c)) {
    // L'empêchement mesuré (lot 36) : « Bientôt disponible » est une promesse,
    // et pour un service dont la reconnaissance a prouvé qu'aucune ligne de
    // code ne la tiendra (mur anti-robot, connexion réservée aux humains,
    // document absent du web), la tenir affichée serait un mensonge. La tuile
    // dit alors « Pas possible aujourd'hui », et la raison prend la place de
    // la description — c'est elle que l'utilisateur doit lire.
    const empeche = (c.unfeasible || '').trim();
    // `unfeasible` sur la tuile (lot 103) : sa raison se lit en entier — une
    // annonce n'a pas de fiche où lire la fin d'une phrase coupée.
    return `
      <div class="card planned${empeche ? ' unfeasible' : ''}">
        ${pastille}
        <div class="card-name">${esc(c.name)}</div>
        <div class="card-desc">${esc(empeche || c.caveat || c.description || '')}</div>
        <span class="planned-badge${empeche ? ' unfeasible' : ''}">${
          empeche ? 'Pas possible aujourd\'hui' : 'Bientôt disponible'}</span>
      </div>`;
  }

  // ⚠ « En attente de test » n'est PAS une disponibilité déguisée : ce service
  // est écrit mais n'a encore été essayé sur aucun compte réel. Seul un
  // administrateur voit cette tuile (voir registry.voitLesEnAttente) — et il
  // doit le savoir avant de cliquer, pas après une première récupération ratée.
  const enAttente = c.catalogStatus === 'pending';
  // Un service installé EN DÉFAUT dit sa cause (lot 91) — « Session expirée »
  // en orange, « Connexion refusée » en rouge — au lieu d'un « Erreur de
  // connexion » rouge pour tout.
  const defautStore = c.installed && !!causeDeSante(c.health);

  return `
    <div class="card" onclick="openModal('${esc(c.id)}')">
      ${pastille}
      <div class="card-name">${esc(c.name)}</div>
      <div class="card-status">
        <span class="status-dot ${c.maintenance ? 'red' : enAttente ? 'amber' : defautStore ? esc(c.health.tone) : statusDot(c.status)}"></span>
        ${c.maintenance ? 'En maintenance' : enAttente ? 'Pas encore testé' : esc(defautStore ? c.health.title : statusLabel(c.status))}
      </div>
      <button class="install-btn ${c.installed ? 'installed' : ''}"
              onclick="event.stopPropagation(); ${c.installed ? `uninstallFromCard('${esc(c.id)}')` : `installFromCard('${esc(c.id)}')`}">
        ${c.installed
          ? `<span class="install-etat">Installé</span>
             <span class="install-action">Désinstaller</span>`
          : 'Installer'}
      </button>
    </div>`;
}

function filterCat(category) {
  state.currentCat = category;
  renderStoreGrid();
}

/**
 * « Seulement les services disponibles » — pour qui vient installer plutôt que
 * parcourir.
 *
 * Mémorisé sur le COMPTE, comme les tris et le filtre du catalogue
 * d'administration : le retrouver décoché d'un poste à l'autre serait une
 * petite trahison à chaque visite. Un échec d'enregistrement ne bloque rien —
 * le filtre s'applique tout de suite, on prévient seulement qu'il ne sera pas
 * retenu.
 */
function setStoreAvailableOnly(seulement) {
  state.storeAvailableOnly = !!seulement;
  prefs.values['store.availableOnly'] = state.storeAvailableOnly;
  const champ = $('store-available-only');
  if (champ) champ.checked = state.storeAvailableOnly;
  renderStoreGrid();
  savePref('store.availableOnly', state.storeAvailableOnly);
}

async function installFromCard(id) {
  const connector = state.connectors.find((c) => c.id === id);
  await api(`/connectors/${id}/install`, { method: 'POST' });
  await renderStore();
  showToast(`${connector.name} installé — configuration requise`);
  openModal(id);
}

async function uninstallFromCard(id) {
  const connector = state.connectors.find((c) => c.id === id);
  if (!confirm(`Désinstaller ${connector.name} ? Ses identifiants enregistrés seront effacés.`)) return;
  await api(`/connectors/${id}`, { method: 'DELETE' });
  await renderStore();
  showToast(`${connector.name} désinstallé`);
}

// ---------------------------------------------------------------------------
// Mes documents
//
// Rétabli au lot 7. Le lot 3 avait retiré la vue « Stockage local » en même temps que
// « Mes Papiers », au motif qu'elle devenait inatteignable — et l'utilisateur
// s'est retrouvé quatre lots durant sans aucun moyen de VOIR ses documents
// depuis crabe.
//
// Écran de CONSULTATION : on regarde, on cherche, on télécharge. Aucune
// suppression, aucun renommage. crabe produit ces fichiers, il ne les gère pas.
// ---------------------------------------------------------------------------

const docs = {
  /** Dernière réponse de GET /api/documents. */
  data: null,
  /** Filtres en cours, envoyés au serveur. */
  query: { destination: '', q: '', connector: '', period: '' },
  // Les comptes REPLIÉS ne vivent plus ici : ils sont mémorisés sur le compte
  // (préférence « documents.collapsed »), donc conservés d'une visite et d'un
  // poste à l'autre. Voir docsCollapsed().
};

async function renderDocuments() {
  // Lot 107 : l'explorateur, pour le seul compte qui l'a choisi. Pour tout
  // autre réglage — « base », absent, inconnu —, l'écran ci-dessous, inchangé.
  if (interfaceDocuments() === 'explorer') return renderExplorateur();
  const zone = $('docs-content');
  zone.innerHTML = '<div class="empty-state">Lecture de vos documents…</div>';

  try {
    docs.data = await api(`/documents${docsQueryString()}`);
  } catch (err) {
    zone.innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
    return;
  }

  docs.query.destination = docs.data.destination?.id || '';
  zone.innerHTML = `${docsHeader()}${docsBody()}`;
}

function docsQueryString() {
  const params = Object.entries(docs.query)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  return params.length ? `?${params.join('&')}` : '';
}

/**
 * Tête d'écran : où l'on regarde, et ce qu'on y cherche.
 *
 * Le sélecteur d'espace n'apparaît QUE s'il y a un choix à faire. Une
 * installation qui n'a que le stockage local — le cas courant — n'a pas à porter une
 * liste déroulante à une seule entrée.
 */
function docsHeader() {
  const d = docs.data;

  const espaces = d.destinations.length > 1
    ? `<div class="docs-dests">
         ${d.destinations
           .map(
             (dest) => `<button class="pill ${dest.id === d.destination?.id ? 'active' : ''}"
               onclick="setDocsDestination('${esc(dest.id)}')" title="${esc(dest.name)}">
               <span class="dest-mark" style="background:${esc(dest.color)};">${esc(dest.letter)}${logoHtml(dest)}</span>
               ${esc(dest.name)}${dest.available ? '' : ' — indisponible'}
             </button>`
           )
           .join('')}
       </div>`
    : '';

  const connecteurs = (d.filters.connectors || [])
    .map(
      (c) => `<option value="${esc(c.id)}"${docs.query.connector === c.id ? ' selected' : ''}>
        ${esc(c.name)}</option>`
    )
    .join('');

  const periodes = (d.filters.periods || [])
    .map(
      (p) => `<option value="${esc(p)}"${docs.query.period === p ? ' selected' : ''}>
        ${esc(p)}</option>`
    )
    .join('');

  const tri = docsSort();
  const option = (valeur) =>
    `<option value="${valeur}"${tri.key === valeur ? ' selected' : ''}>
      Trier : ${DOCS_CRITERES[valeur].label}</option>`;

  // Le sens actif s'affiche EN TOUTES LETTRES sur le bouton qui l'inverse :
  // le tri en vigueur se voit toujours (critère dans le sélecteur, sens sur le
  // bouton), sans rien ouvrir. Un « ▲/▼ » seul demanderait de savoir ce que la
  // flèche veut dire ; « Du plus récent au plus ancien » se lit.
  return `${espaces}
    <div class="docs-filters">
      <input type="search" id="docs-search" class="docs-search" placeholder="Rechercher un document…"
             value="${esc(docs.query.q)}" oninput="onDocsSearch(this.value)">
      <select id="docs-connector" onchange="setDocsFilter('connector', this.value)">
        <option value="">Tous les services</option>${connecteurs}
      </select>
      <select id="docs-period" onchange="setDocsFilter('period', this.value)">
        <option value="">Toutes les périodes</option>${periodes}
      </select>
      <select id="docs-sort" onchange="sortDocuments(this.value)" aria-label="Trier les documents">
        ${Object.keys(DOCS_CRITERES).map(option).join('')}
      </select>
      <button class="btn-mini docs-sens" id="docs-sens" onclick="inverserTriDocuments()"
              title="Inverser l'ordre de tri">${docsSensLibelle(tri)}</button>
      ${docsFoldAll()}
      <div class="view-switch">${viewToggle('documents', 'setDocsView')}</div>
    </div>`;
}

/**
 * Cartes ou liste — comme les Applications, et mémorisé comme elles.
 *
 * L'écran se redessine sans rappeler le serveur : les documents sont déjà là,
 * seule leur mise en forme change. Faire un aller-retour pour ça donnerait
 * l'impression que la bascule recharge quelque chose.
 */
function setDocsView(mode) {
  setViewMode('documents', mode);
  redessinerDocs();
}

/**
 * « Tout replier » / « Tout déplier ».
 *
 * Un seul bouton, qui dit ce qu'il va faire : replier tant qu'il reste un
 * compte ouvert, tout rouvrir ensuite. Deux boutons côte à côte demanderaient
 * de lire les deux pour choisir.
 */
function docsFoldAll() {
  const toutes = (docs.data?.tree || []).flatMap((branche) =>
    branche.accounts.map((compte) => `${branche.connectorId}/${compte.accountId}`)
  );
  if (toutes.length < 2) return '';

  const replies = docsCollapsed();
  const resteOuvert = toutes.some((cle) => !replies.includes(cle));

  return `<button class="btn-mini docs-fold" id="docs-fold"
                  onclick="setAllDocsAccounts(${resteOuvert})">
    ${resteOuvert ? 'Tout replier' : 'Tout déplier'}
  </button>`;
}

/**
 * Le plus récent d'abord : c'est ce qu'on vient chercher dans « Mes documents ».
 */
const DOCS_TRI_DEFAUT = { key: 'fetchedAt', dir: 'desc' };

/**
 * Les critères proposés — exactement ce que l'écran affiche, rien de plus :
 * la date du document (la période `AAAA-MM` de chaque ligne), la date de
 * récupération, le service, le nom du fichier, la taille.
 *
 * `naturel` est le sens appliqué quand on CHOISIT le critère : récent d'abord
 * pour une date, grand d'abord pour une taille, A→Z pour un nom — ce qu'on
 * cherche neuf fois sur dix. Le bouton de sens inverse ensuite.
 */
const DOCS_CRITERES = {
  fetchedAt: { label: 'date de récupération', famille: 'date', naturel: 'desc' },
  period: { label: 'date du document', famille: 'date', naturel: 'desc' },
  connector: { label: 'service', famille: 'nom', naturel: 'asc' },
  filename: { label: 'nom du fichier', famille: 'nom', naturel: 'asc' },
  sizeBytes: { label: 'taille', famille: 'taille', naturel: 'desc' },
};

/** Le sens actif, en toutes lettres, selon la famille du critère. */
function docsSensLibelle(tri) {
  const famille = DOCS_CRITERES[tri.key]?.famille || 'nom';
  if (famille === 'date') {
    return tri.dir === 'desc' ? 'Du plus récent au plus ancien' : 'Du plus ancien au plus récent';
  }
  if (famille === 'taille') {
    return tri.dir === 'desc' ? 'Du plus grand au plus petit' : 'Du plus petit au plus grand';
  }
  return tri.dir === 'desc' ? 'De Z à A' : 'De A à Z';
}

/**
 * Le tri porte sur la DONNÉE, jamais sur son affichage : une taille écrite
 * « 99,3 Ko » se compare en octets — sinon « 9 Mo » passerait avant —, et une
 * date écrite « il y a 3 h » se compare en millisecondes.
 *
 * « service » n'a pas d'accès ici : il ordonne les GROUPES (voir `docsTree`),
 * pas les documents d'un compte, qui gardent alors le défaut.
 */
const DOCS_ACCES = {
  filename: (d) => d.filename,
  period: (d) => d.period || '',
  sizeBytes: (d) => d.sizeBytes || 0,
  fetchedAt: (d) => fmt.parse(d.fetchedAt)?.getTime() || null,
};

/**
 * Le tri en vigueur. Une clé mémorisée inconnue (préférence abîmée, version
 * d'avant) retombe sur le défaut, sans erreur — sinon le sélecteur afficherait
 * une option fausse au-dessus d'une liste laissée dans l'ordre de la base.
 */
function docsSort() {
  const tri = sortOf('documents', DOCS_TRI_DEFAUT);
  // `Object.hasOwn`, pas un accès direct : « __proto__ » rendrait un objet
  // hérité, passerait pour un critère, et le tri planterait en l'appelant.
  return Object.hasOwn(DOCS_CRITERES, tri.key) ? tri : DOCS_TRI_DEFAUT;
}

function sortDocuments(key) {
  if (!Object.hasOwn(DOCS_CRITERES, key)) key = DOCS_TRI_DEFAUT.key;
  setSort('documents', { key, dir: DOCS_CRITERES[key].naturel });
  redessinerDocs();
}

/**
 * Inverse le sens du tri en vigueur.
 *
 * Un bouton SÉPARÉ du sélecteur, parce qu'un `<select>` ne redéclenche pas
 * `onchange` quand on re-choisit la valeur déjà affichée : l'ancienne bascule
 * « re-choisir le critère inverse le sens » était un geste impossible, et
 * personne ne pouvait trier du plus ancien au plus récent.
 */
function inverserTriDocuments() {
  const tri = docsSort();
  setSort('documents', { key: tri.key, dir: tri.dir === 'asc' ? 'desc' : 'asc' });
  redessinerDocs();
}

/**
 * Redessine l'écran sans rappeler le serveur : les documents sont déjà tous
 * là (la réponse porte l'arbre entier), seul leur ordre change. Même logique
 * que la bascule Cartes / Liste juste au-dessus.
 */
function redessinerDocs() {
  $('docs-content').innerHTML = `${docsHeader()}${docsBody()}`;
}

/** Le corps : l'arborescence, ou ce qui l'empêche. */
function docsBody() {
  const d = docs.data;
  // Chaque rendu renumérote les têtes de compte (lot 96, voir `docsAccount`).
  DOCS_CLES_DES_TETES.length = 0;

  if (!d.available) {
    const autres = d.destinations.filter((x) => x.available && x.id !== d.destination?.id);
    return `<div class="docs-unavailable">
      <div class="docs-unavailable-text">${esc(d.reason || 'Cet espace de stockage n\'est pas accessible pour le moment.')}</div>
      ${autres.length
        ? `<div class="docs-unavailable-alt">Vos documents restent consultables ici :
             ${autres
               .map(
                 (x) => `<button class="btn-mini" onclick="setDocsDestination('${esc(x.id)}')">
                   ${esc(x.name)}</button>`
               )
               .join(' ')}
           </div>`
        : '<div class="docs-unavailable-alt">Aucun autre espace n\'est disponible pour l\'instant.</div>'}
    </div>`;
  }

  if (!d.total) {
    return `<div class="empty-state">
      Aucun document pour l'instant. Connectez un service depuis le Store : crabe ira
      chercher vos factures et les rangera ici.
    </div>`;
  }

  if (!d.shown) {
    return `<div class="empty-state">
      Aucun document ne correspond à votre recherche.
      <button class="btn-mini" onclick="resetDocsFilters()">Tout afficher</button>
    </div>`;
  }

  // ─── Cartes : UNE CARTE PAR SERVICE ────────────────────────────────────
  //
  // Le lot 18 avait posé la bascule au mauvais niveau de l'arborescence : la
  // vue « Cartes » rendait bien des cartes, mais des cartes de DOCUMENTS, à
  // l'intérieur de la même liste hiérarchique service → compte → documents. On
  // obtenait donc la liste ET les cartes, c'est-à-dire ni l'une ni l'autre.
  //
  // Cet écran montre d'abord des SERVICES. En cartes, on montre donc les
  // services : une carte par connecteur, avec son logo, son nom, son nombre de
  // documents et ses comptes. Le détail s'ouvre en entrant dans le service —
  // ce qui revient à poser le filtre qui existe déjà, celui du menu déroulant
  // au-dessus.
  const arbre = docsTree();
  const cartes = viewMode('documents') === 'cards';
  if (cartes && !docs.query.connector && arbre.length) {
    return `<div class="docs-conn-cards">${arbre.map(docsConnectorCard).join('')}</div>`;
  }

  return `${cartes && docs.query.connector ? docsRetourServices() : ''}
    <div class="docs-tree">${arbre.map((branche) => docsBranch(branche)).join('')}</div>`;
}

/**
 * L'ordre des GROUPES (les services).
 *
 * Seul le critère « service » les réordonne : A→Z ou Z→A, sur le nom affiché,
 * avec la même comparaison française que le reste. Sous les quatre autres
 * critères, les services restent alphabétiques comme toujours — et surtout
 * sous le DÉFAUT : personne ne doit voir ses groupes bouger parce que ce lot
 * est passé. Les comptes d'un service, eux, restent alphabétiques dans tous
 * les cas : ils sont un niveau de rangement, pas une colonne.
 */
function docsTree() {
  const arbre = docs.data?.tree || [];
  const tri = docsSort();
  if (tri.key !== 'connector') return arbre;

  const ordonne = [...arbre].sort((a, b) => uiPrefs.comparer(a.connectorName, b.connectorName));
  return tri.dir === 'desc' ? ordonne.reverse() : ordonne;
}

/**
 * Une carte de service : ce qu'il y a dedans, avant d'y entrer.
 *
 * Les comptes sont listés avec leur nombre de documents — c'est la seule chose
 * qu'on ait besoin de savoir pour choisir où aller. Au-delà de quatre, on
 * annonce le reste plutôt que d'allonger la carte : une carte qui déborde
 * n'est plus une carte, c'est une liste.
 */
const DOCS_COMPTES_PAR_CARTE = 4;

function docsConnectorCard(branche) {
  const comptes = branche.accounts.slice(0, DOCS_COMPTES_PAR_CARTE);
  const reste = branche.accounts.length - comptes.length;

  const lignes = comptes
    .map(
      (compte) => `<div class="docs-conn-account">
        <span class="docs-conn-account-name" title="${esc(compte.label)}">${esc(compte.label)}</span>
        <span class="docs-conn-account-count">${compte.documents.length}</span>
      </div>`
    )
    .join('');

  return `<button class="docs-conn-card" onclick="enterDocsConnector('${esc(branche.connectorId)}')"
          title="Voir les documents de ${esc(branche.connectorName)}">
    <div class="docs-conn-card-head">
      <div class="conn-icon" style="background:${esc(branche.color)};">${esc(branche.letters)}${logoHtml(branche)}</div>
      <div class="docs-conn-card-titles">
        <div class="docs-conn-card-name">${esc(branche.connectorName)}</div>
        <div class="docs-conn-card-count">${branche.count} document${branche.count > 1 ? 's' : ''}</div>
      </div>
    </div>
    <div class="docs-conn-accounts">
      ${lignes}
      ${reste > 0 ? `<div class="docs-conn-more">et ${reste} autre(s) compte(s)</div>` : ''}
    </div>
  </button>`;
}

/** Le retour, quand on est entré dans un service depuis une carte. */
function docsRetourServices() {
  return `<button class="btn-mini docs-back" onclick="setDocsFilter('connector', '')">
    ‹ Tous les services
  </button>`;
}

/**
 * Entre dans un service : c'est le filtre du menu déroulant, posé par un clic
 * sur la carte. Un seul mécanisme pour les deux gestes — un second chemin
 * d'affichage aurait pu diverger du premier.
 */
function enterDocsConnector(id) {
  // La promesse est RENDUE, pas avalée : l'écran se recharge, et un appelant
  // qui enchaîne — un test, un futur bouton — doit pouvoir attendre la fin.
  return setDocsFilter('connector', id);
}

/** Un connecteur, et ses comptes. */
function docsBranch(branche) {
  return `<div class="docs-branch">
    <div class="docs-branch-head">
      <div class="conn-icon small" style="background:${esc(branche.color)};">${esc(branche.letters)}${logoHtml(branche)}</div>
      <div class="docs-branch-name">${esc(branche.connectorName)}</div>
      <div class="docs-branch-count">${branche.count} document${branche.count > 1 ? 's' : ''}</div>
    </div>
    ${branche.accounts.map((compte) => docsAccount(branche, compte)).join('')}
  </div>`;
}

/**
 * Un compte, et ses documents.
 *
 * ─── Ce que le lot 12 corrige ────────────────────────────────────────────────
 *
 * Le repli existait, mais un compte SEUL dans son connecteur était déplié
 * d'office et ne pouvait pas se refermer. Or c'est le cas de figure ordinaire :
 * un abonnement Free, un compte Amazon, un numéro fiscal. Avec 186 documents et
 * quatre connecteurs, l'écran devenait une liste ininterrompue qu'il fallait
 * parcourir en entier pour atteindre le connecteur suivant.
 *
 * **Tout compte se replie donc**, seul ou non. Le premier affichage reste
 * déplié — on ne cache pas ce que l'utilisateur vient chercher — et c'est le
 * repli, une fois demandé, qui est mémorisé sur le compte (préférence
 * « documents.collapsed », donc d'un poste à l'autre).
 */
function docsAccount(branche, compte) {
  const cle = `${branche.connectorId}/${compte.accountId}`;
  const ouvert = !docsCollapsed().includes(cle);
  // ─── L'identifiant du compte ne va pas dans la page (lot 96) ─────────────
  //
  // Le titre ne le montre plus (le nom seul, voir `documents.titresDesDossiers`
  // côté serveur) ; le geste de repli le portait encore, en clair dans
  // l'attribut `onclick`. Le bouton porte désormais un RANG, et la clé
  // mémorisée — `<service>/<identifiant>`, celle de « documents.collapsed » —
  // reste en mémoire, dans `DOCS_CLES_DES_TETES`. Rien ne change pour le repli.
  const rang = DOCS_CLES_DES_TETES.push(cle) - 1;

  return `<div class="docs-account">
    <button class="docs-account-head" onclick="toggleDocsAccountAuRang(${rang})"
            aria-expanded="${ouvert ? 'true' : 'false'}"
            title="${ouvert ? 'Replier' : 'Déplier'} ${esc(compte.label)}">
      <span class="docs-chevron">${ouvert ? '▾' : '▸'}</span>
      <span class="docs-account-name">${esc(compte.label)}</span>
      <span class="docs-account-count">${compte.documents.length}</span>
    </button>
    ${docsFiles(branche, compte, ouvert)}
  </div>`;
}

/**
 * Les documents d'un compte, en cartes ou en lignes.
 *
 * Le TRI est fait une seule fois, ici, et les deux affichages le reçoivent
 * déjà appliqué : sans cela, basculer de vue rebattrait l'ordre, et l'écran
 * mentirait sur ce que le sélecteur de tri annonce.
 *
 * Le repli, lui, ne dépend pas de la vue : un compte fermé le reste en cartes.
 */
function docsFiles(branche, compte, ouvert) {
  // « service » ordonne les groupes, pas les documents : à l'intérieur d'un
  // compte, le défaut reprend (le plus récent d'abord) — un départage fixe,
  // le même pour tout le monde.
  const tri = docsSort();
  const triDocs = DOCS_ACCES[tri.key] ? tri : DOCS_TRI_DEFAUT;
  const tries = uiPrefs.trier(compte.documents, triDocs, DOCS_ACCES, (doc) => doc.filename);
  const cartes = viewMode('documents') === 'cards';

  return `<div class="${cartes ? 'docs-cards' : 'docs-files'}"${ouvert ? '' : ' style="display:none;"'}>
    ${tries.map((doc) => (cartes ? docsCard(doc, branche) : docsFile(doc))).join('')}
  </div>`;
}

/** Les comptes repliés, tels que le compte les a mémorisés. */
function docsCollapsed() {
  const valeur = prefs.values['documents.collapsed'];
  return Array.isArray(valeur) ? valeur : [];
}

/** Une ligne de document : ce qu'il est, et de quoi le récupérer. */
function docsFile(doc) {
  const details = [
    doc.period ? esc(doc.period) : '',
    esc(fmt.bytes(doc.sizeBytes)),
    `récupéré ${esc(fmt.relative(doc.fetchedAt))}`,
  ].filter(Boolean);

  return `<div class="docs-file${doc.missing ? ' missing' : ''}">
    <div class="docs-file-main">
      <div class="docs-file-name">${esc(doc.filename)}</div>
      <div class="docs-file-meta">${details.join(' · ')}</div>
      ${doc.missing
        ? '<div class="docs-file-warn">Ce fichier n\'est plus présent sur cet espace de stockage.</div>'
        : ''}
    </div>
    ${docsTelecharger(doc)}
  </div>`;
}

/**
 * Le bouton de téléchargement — ou rien.
 *
 * Un fichier qui a disparu de l'espace de stockage depuis son dépôt n'a PAS de
 * bouton : le proposer quand même mènerait à une erreur 404 sans explication.
 * L'écran le signale à la place, en cartes comme en lignes. C'est la règle de
 * l'écran depuis le lot 7, et les deux affichages doivent la tenir.
 */
function docsTelecharger(doc) {
  if (doc.missing) return '';
  return `<a class="docs-dl" title="Télécharger ${esc(doc.filename)}"
       href="/api/documents/${esc(docs.query.destination)}/${esc(doc.id)}/file">
       ${ICON_DOWNLOAD}<span>Télécharger</span>
     </a>`;
}

/**
 * Une carte de document.
 *
 * Elle porte exactement ce que porte la ligne — logo du service, nom de
 * fichier, période, taille, date de récupération, téléchargement —, mais
 * disposée pour être balayée du regard plutôt que lue ligne à ligne.
 *
 * Le logo vient de la BRANCHE : une carte est lue isolément, au milieu d'une
 * grille, et sans lui il faudrait remonter à l'en-tête du connecteur pour
 * savoir de quel service vient la facture qu'on regarde.
 */
function docsCard(doc, branche) {
  return `<div class="doc-card${doc.missing ? ' missing' : ''}">
    <div class="doc-card-head">
      <div class="conn-icon small" style="background:${esc(branche.color)};">${esc(branche.letters)}${logoHtml(branche)}</div>
      <div class="doc-card-titles">
        <div class="doc-card-name" title="${esc(doc.filename)}">${esc(doc.filename)}</div>
        <div class="doc-card-sub">${esc(branche.connectorName)}</div>
      </div>
    </div>
    <div class="doc-card-facts">
      <div><span class="fact-label">Période</span>
        <span class="fact-value">${esc(doc.period || '—')}</span></div>
      <div><span class="fact-label">Taille</span>
        <span class="fact-value">${esc(fmt.bytes(doc.sizeBytes))}</span></div>
      <div><span class="fact-label">Récupéré</span>
        <span class="fact-value" title="${esc(fmt.exact(doc.fetchedAt))}">${esc(fmt.relative(doc.fetchedAt))}</span></div>
    </div>
    ${doc.missing
      ? '<div class="docs-file-warn">Ce fichier n\'est plus présent sur cet espace de stockage.</div>'
      : ''}
    <div class="doc-card-actions">${docsTelecharger(doc)}</div>
  </div>`;
}

/**
 * Les clés de repli des têtes de compte affichées, par rang (lot 96) : le
 * bouton porte le rang, jamais l'identifiant du compte. Remplie par
 * `docsAccount`, vidée à chaque rendu (`docsBody`).
 */
const DOCS_CLES_DES_TETES = [];

/** Le clic sur une tête de compte : son rang, traduit en clé de repli. */
function toggleDocsAccountAuRang(rang) {
  const cle = DOCS_CLES_DES_TETES[Number(rang)];
  if (cle !== undefined) toggleDocsAccount(cle);
}

/**
 * Replie ou déplie un compte, et s'en souvient.
 *
 * L'écran se redessine tout de suite ; la mémorisation part ensuite, sans
 * qu'on l'attende — un réseau lent ne doit pas retarder un chevron.
 */
function toggleDocsAccount(cle) {
  const replies = docsCollapsed();
  const suivant = replies.includes(cle)
    ? replies.filter((k) => k !== cle)
    : [...replies, cle];

  prefs.values['documents.collapsed'] = suivant;
  savePref('documents.collapsed', suivant);
  $('docs-content').innerHTML = `${docsHeader()}${docsBody()}`;
}

/** « Tout déplier » / « Tout replier » : un geste pour l'écran entier. */
function setAllDocsAccounts(replier) {
  const toutes = (docs.data?.tree || []).flatMap((branche) =>
    branche.accounts.map((compte) => `${branche.connectorId}/${compte.accountId}`)
  );
  const suivant = replier ? toutes : [];

  prefs.values['documents.collapsed'] = suivant;
  savePref('documents.collapsed', suivant);
  $('docs-content').innerHTML = `${docsHeader()}${docsBody()}`;
}

async function setDocsDestination(id) {
  docs.query.destination = id;
  await renderDocuments();
}

async function setDocsFilter(key, value) {
  docs.query[key] = value;
  await renderDocuments();
}

/** Recherche : on attend que la frappe se calme avant d'interroger le serveur. */
function onDocsSearch(value) {
  docs.query.q = value;
  clearTimeout(onDocsSearch.timer);
  onDocsSearch.timer = setTimeout(() => renderDocuments(), 250);
}

async function resetDocsFilters() {
  docs.query = { destination: docs.query.destination, q: '', connector: '', period: '' };
  await renderDocuments();
}

// ---------------------------------------------------------------------------
// Mes documents — l'explorateur (lot 107)
//
// La seconde présentation de « Mes documents », choisie par chaque compte
// (Profil › Interface, `users.documents_ui`). L'interface de base reste le
// défaut et ne change pas d'un octet : `renderDocuments()` passe la main ici
// pour le seul réglage « explorer ».
//
// En LECTURE SEULE : on cherche, on trie, on lit le détail, on télécharge.
// Rien n'est renommé, déplacé ni supprimé, et l'écran ne se remplit qu'avec la
// base de crabe (`GET /api/documents/explorateur`, quarante documents par
// page) — jamais en interrogeant une destination.
//
// Les zones se redessinent chacune à son tour (arbre, chemin, liste, pied,
// détail) : la barre d'outils, et avec elle le champ de recherche et son
// focus, ne bouge pas.
// ---------------------------------------------------------------------------

/** L'interface de « Mes documents » de CE compte : « explorer », sinon « base ». */
function interfaceDocuments() {
  return state.me?.documentsUi === 'explorer' ? 'explorer' : 'base';
}

/** Les tris, dans l'ordre de la maquette ; le premier est le défaut. */
const TRIS_EXPLORATEUR = [
  { id: 'recents', libelle: 'Récupérés récemment' },
  { id: 'nom', libelle: 'Nom' },
  { id: 'periode', libelle: 'Période' },
  { id: 'taille', libelle: 'Taille' },
];

/** La recherche, bornée comme au serveur. */
const RECHERCHE_EXPLORATEUR_MAX = 100;

/** L'attente après la dernière frappe avant d'interroger le serveur. */
const ATTENTE_RECHERCHE_MS = 250;

/** Les deux vues de la liste, et où le navigateur s'en souvient. */
const VUES_EXPLORATEUR = ['liste', 'icones'];
const CLE_VUE_EXPLORATEUR = 'crabe.documents.vue';

const explo = {
  /** Ce qui est demandé au serveur — et ce que dit l'adresse. */
  filtre: { espace: '', service: '', annee: '', q: '', tri: 'recents' },
  /** « liste » ou « icones » : lue une fois (adresse, puis navigateur). */
  vue: null,
  /** Dernière réponse du serveur, et les lignes des pages déjà lues. */
  donnees: null,
  documents: [],
  page: 1,
  /** Le document dont le détail est ouvert. */
  selection: null,
  /** 'chargement' | 'pret' | 'erreur' */
  etat: 'chargement',
  erreur: '',
  /** Numéro de la dernière demande : une réponse plus ancienne est ignorée. */
  numero: 0,
  controleur: null,
};

const ICON_EXPLO_DOSSIER =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>';
const ICON_EXPLO_TELECHARGER =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>';

/** Un identifiant sûr à poser dans un attribut `onclick` (service, espace). */
const IDENTIFIANT_SUR = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** La vue de la liste : celle de l'adresse ou du navigateur, sinon la liste. */
function vueExplorateur() {
  if (!VUES_EXPLORATEUR.includes(explo.vue)) {
    let memorisee = null;
    try {
      memorisee = localStorage.getItem(CLE_VUE_EXPLORATEUR);
    } catch {
      memorisee = null; // stockage refusé : la page marche sans
    }
    explo.vue = VUES_EXPLORATEUR.includes(memorisee) ? memorisee : 'liste';
  }
  return explo.vue;
}

/** L'écran : la coque, puis la première page. */
function renderExplorateur() {
  explo.documents = [];
  explo.donnees = null;
  explo.etat = 'chargement';
  $('docs-content').innerHTML = coqueExplorateur();
  dessinerExplorateur();
  return chargerExplorateur();
}

function coqueExplorateur() {
  const vue = vueExplorateur();
  const boutonVue = (valeur, libelle) =>
    `<button type="button" class="pill explo-vue${vue === valeur ? ' active' : ''}" id="explo-vue-${valeur}"
             aria-pressed="${vue === valeur}" onclick="explorateurVue('${valeur}')">${libelle}</button>`;
  return `<div class="explo" id="explo" onkeydown="clavierExplorateur(event)">
    <div id="explo-espaces"></div>
    <section class="explo-carte" id="explo-carte" aria-label="Vos documents">
      <div class="explo-outils">
        <nav class="explo-fil" id="explo-fil" aria-label="Chemin"></nav>
        <label class="explo-recherche">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input type="search" id="explo-q" placeholder="Rechercher un document…" aria-label="Rechercher un document"
                 maxlength="${RECHERCHE_EXPLORATEUR_MAX}" autocomplete="off" value="${esc(explo.filtre.q)}" oninput="explorateurChercher(this.value)">
        </label>
        <label class="explo-tri">Trier
          <select id="explo-tri" onchange="explorateurTrier(this.value)">
            ${TRIS_EXPLORATEUR.map((t) => `<option value="${t.id}"${explo.filtre.tri === t.id ? ' selected' : ''}>${esc(t.libelle)}</option>`).join('')}
          </select>
        </label>
        <div class="explo-vues" role="group" aria-label="Affichage">
          ${boutonVue('liste', 'Liste')}${boutonVue('icones', 'Icônes')}
        </div>
      </div>
      <div class="explo-corps">
        <aside class="explo-arbre" id="explo-arbre" aria-label="Services"></aside>
        <label class="explo-choix">Service / Année
          <select id="explo-choix" onchange="explorateurChoix(this.value)"></select>
        </label>
        <div class="explo-fichiers">
          <div class="explo-liste" id="explo-liste"></div>
          <div class="explo-pied" id="explo-pied"></div>
        </div>
        <aside class="explo-detail" id="explo-detail" aria-label="Détail du document"></aside>
      </div>
    </section>
  </div>`;
}

/** La demande au serveur, pour une page. */
function requeteExplorateur(page) {
  const f = explo.filtre;
  const params = new URLSearchParams();
  if (f.espace) params.set('espace', f.espace);
  if (f.service) params.set('service', f.service);
  if (f.annee) params.set('annee', f.annee);
  if (f.q) params.set('q', f.q);
  if (f.tri && f.tri !== 'recents') params.set('tri', f.tri);
  if (page > 1) params.set('page', String(page));
  const texte = params.toString();
  return texte ? `?${texte}` : '';
}

/**
 * Lit une page. `suite` : la page suivante, ajoutée aux lignes déjà là
 * (« Afficher plus ») ; sinon la première, qui remplace tout.
 *
 * Une demande en cours est ANNULÉE par la suivante (frappe dans la recherche,
 * clic dans l'arbre) ; une réponse arrivée trop tard est ignorée.
 */
async function chargerExplorateur({ suite = false } = {}) {
  explo.controleur?.abort?.();
  const controleur = typeof AbortController === 'function' ? new AbortController() : null;
  explo.controleur = controleur;
  explo.numero += 1;
  const numero = explo.numero;
  const page = suite ? explo.page + 1 : 1;

  if (suite) {
    const plus = $('explo-plus');
    if (plus) {
      plus.disabled = true;
      plus.textContent = 'Chargement…';
    }
  } else {
    explo.etat = 'chargement';
    dessinerListeExplorateur();
  }

  try {
    const donnees = await api(`/documents/explorateur${requeteExplorateur(page)}`, { signal: controleur?.signal });
    if (numero !== explo.numero) return;
    const avant = explo.documents.length;
    explo.donnees = donnees;
    explo.page = page;
    explo.documents = suite ? [...explo.documents, ...donnees.documents] : donnees.documents;
    explo.filtre.espace = donnees.espace?.id || '';
    explo.etat = 'pret';
    if (!explo.documents.some((d) => d.id === explo.selection)) explo.selection = null;
    dessinerExplorateur();
    adresseExplorateur();
    if (suite) {
      // Le focus va à la première ligne neuve : « Afficher plus » a pu disparaître.
      document.querySelector(`#explo-liste [data-rang="${avant}"]`)?.focus?.();
    }
  } catch (err) {
    if (numero !== explo.numero || err?.name === 'AbortError') return;
    // Un filtre que le serveur refuse (une adresse gardée d'avant : un espace
    // retiré depuis, un service inconnu) : on revient à tout, et on le dit.
    if (err?.status === 400 && !suite && filtreExplorateurRefusable()) {
      explo.filtre = { espace: '', service: '', annee: '', q: '', tri: 'recents' };
      const champ = $('explo-q');
      if (champ) champ.value = '';
      const tri = $('explo-tri');
      if (tri) tri.value = 'recents';
      showToast('Ce filtre n\'existe plus : voici tous vos documents.');
      return chargerExplorateur();
    }
    explo.etat = 'erreur';
    // Un refus du serveur (400) est écrit pour l'utilisateur ; le reste
    // (réseau coupé, incident) reçoit une phrase qui dit quoi faire.
    explo.erreur = err?.status === 400 ? err.message : '';
    dessinerExplorateur();
  }
}

/** Redessine une zone sans perdre le focus qui s'y trouvait (même `data-cle`). */
function redessinerZone(id, html) {
  const zone = $(id);
  if (!zone) return;
  const actif = document.activeElement;
  const cle = actif && zone.contains(actif) ? actif.getAttribute('data-cle') : null;
  zone.innerHTML = html;
  if (cle) zone.querySelector(`[data-cle="${CSS.escape ? CSS.escape(cle) : cle}"]`)?.focus?.();
}

function dessinerExplorateur() {
  dessinerEspacesExplorateur();
  dessinerFilExplorateur();
  dessinerArbreExplorateur();
  dessinerChoixExplorateur();
  dessinerListeExplorateur();
  dessinerPiedExplorateur();
  dessinerDetailExplorateur();
}

/** Le service de la réponse, par son identifiant. */
function serviceExplorateur(id) {
  return (explo.donnees?.services || []).find((s) => s.id === id) || null;
}

/** Le nom de l'espace consulté. */
function nomEspaceExplorateur() {
  return explo.donnees?.espace?.name || 'votre espace de stockage';
}

/** Le chemin : espace › service › année — chaque niveau est un bouton. */
function dessinerFilExplorateur() {
  const f = explo.filtre;
  const service = serviceExplorateur(f.service);
  const niveaux = [{ libelle: nomEspaceExplorateur(), action: "explorateurService('')", cle: 'fil-espace' }];
  if (f.service) {
    niveaux.push({
      libelle: service?.nom || f.service,
      action: IDENTIFIANT_SUR.test(f.service) ? `explorateurService('${esc(f.service)}')` : "explorateurService('')",
      cle: 'fil-service',
    });
  }
  if (f.annee) niveaux.push({ libelle: f.annee, action: `explorateurAnnee('${esc(f.annee)}')`, cle: 'fil-annee' });
  redessinerZone('explo-fil', `<ol class="explo-fil-liste">${niveaux.map((n, i) => {
    const dernier = i === niveaux.length - 1;
    return `<li class="explo-fil-niveau">
      <button type="button" class="explo-fil-bouton" data-cle="${n.cle}" onclick="${n.action}"${dernier ? ' aria-current="location"' : ''}>${esc(n.libelle)}</button>${
        dernier ? '' : '<span class="explo-fil-sep" aria-hidden="true">›</span>'}
    </li>`;
  }).join('')}</ol>`);
}

/** La pastille d'un service : la même que partout ailleurs dans crabe. */
function pastilleExplorateur(service) {
  return `<span class="conn-icon tiny explo-pastille" style="background:${esc(service.couleur)};" aria-hidden="true">${esc(service.lettres)}${logoHtml({ logo: service.logo })}</span>`;
}

/** L'arbre : « Tous les services », puis chaque service ; les années du service ouvert. */
function dessinerArbreExplorateur() {
  const d = explo.donnees;
  if (!d || d.raison) {
    redessinerZone('explo-arbre', '');
    return;
  }
  const f = explo.filtre;
  const noeud = ({ cle, action, courant, contenu, nombre, classe = '', ouvert = null }) =>
    `<button type="button" class="explo-noeud${classe}" data-cle="${cle}" onclick="${action}"${
      courant ? ' aria-current="true"' : ''}${ouvert === null ? '' : ` aria-expanded="${ouvert}"`}>
      ${contenu}<span class="explo-noeud-nb">${fmt.number(nombre)}</span>
    </button>`;

  const lignes = [noeud({
    cle: 'arbre-tous',
    action: "explorateurService('')",
    courant: !f.service,
    contenu: `${ICON_EXPLO_DOSSIER}<span class="explo-noeud-nom">Tous les services</span>`,
    nombre: d.total,
  })];
  for (const s of d.services) {
    if (!IDENTIFIANT_SUR.test(s.id)) continue;
    const ouvert = f.service === s.id;
    lignes.push(noeud({
      cle: `arbre-${s.id}`,
      action: `explorateurService('${esc(s.id)}')`,
      courant: ouvert && !f.annee,
      ouvert,
      contenu: `${pastilleExplorateur(s)}<span class="explo-noeud-nom">${esc(s.nom)}</span>`,
      nombre: s.nombre,
    }));
    if (!ouvert) continue;
    for (const a of s.annees) {
      if (!/^\d{4}$/.test(a.annee)) continue;
      lignes.push(noeud({
        cle: `arbre-${s.id}-${a.annee}`,
        action: `explorateurAnnee('${esc(a.annee)}')`,
        courant: f.annee === a.annee,
        classe: ' explo-annee',
        contenu: `${ICON_EXPLO_DOSSIER}<span class="explo-noeud-nom">${esc(a.annee)}</span>`,
        nombre: a.nombre,
      }));
    }
  }
  redessinerZone('explo-arbre', lignes.join(''));
}

/**
 * Sur téléphone, l'arbre se replie en un sélecteur « Service / Année » : les
 * mêmes rangs, dans le même ordre — les années du service choisi sous lui.
 */
function dessinerChoixExplorateur() {
  const select = $('explo-choix');
  if (!select) return;
  const d = explo.donnees;
  const f = explo.filtre;
  if (!d || d.raison) {
    select.innerHTML = '';
    select.disabled = true;
    return;
  }
  select.disabled = false;
  const option = (valeur, texte, choisie) =>
    `<option value="${esc(valeur)}"${choisie ? ' selected' : ''}>${esc(texte)}</option>`;
  const options = [option('', `Tous les services (${fmt.number(d.total)})`, !f.service && !f.annee)];
  for (const s of d.services) {
    if (!IDENTIFIANT_SUR.test(s.id)) continue;
    options.push(option(s.id, `${s.nom} (${fmt.number(s.nombre)})`, f.service === s.id && !f.annee));
    if (f.service !== s.id) continue;
    for (const a of s.annees) {
      if (/^\d{4}$/.test(a.annee)) options.push(option(`${s.id}|${a.annee}`, `${s.nom} › ${a.annee} (${fmt.number(a.nombre)})`, f.annee === a.annee));
    }
  }
  select.innerHTML = options.join('');
}

/** Le choix du sélecteur : « service » ou « service|année ». */
function explorateurChoix(valeur) {
  const [service, annee] = String(valeur || '').split('|');
  explo.filtre.service = IDENTIFIANT_SUR.test(service || '') ? service : '';
  explo.filtre.annee = explo.filtre.service && /^\d{4}$/.test(annee || '') ? annee : '';
  explo.selection = null;
  return chargerExplorateur();
}

/** « Service · compte » : le compte seulement là où il y en a plusieurs. */
function serviceEtCompte(doc) {
  const nom = serviceExplorateur(doc.service)?.nom || doc.service;
  return doc.compte ? `${nom} · ${doc.compte}` : nom;
}

const TIRET = '—';

/**
 * L'ancienneté d'une récupération. `fmt.relative` dit « il y a 0 an » entre
 * le 360e et le 364e jour (douze mois de trente jours, mais pas encore un an
 * de 365) : l'explorateur dit « il y a 12 mois ». L'interface de base garde
 * sa phrase (elle ne change pas d'un octet).
 */
function ancienneteExplorateur(date) {
  if (!date) return TIRET;
  const texte = fmt.relative(date);
  return texte === 'il y a 0 an' ? 'il y a 12 mois' : texte;
}

function tailleExplorateur(doc) {
  return doc.taille ? fmt.bytes(doc.taille) : TIRET;
}

function lienTelechargement(doc) {
  return `/api/documents/${encodeURIComponent(explo.filtre.espace)}/${encodeURIComponent(doc.id)}/file`;
}

/** Une ligne de la liste : le choix (bouton) et le téléchargement (lien). */
function ligneExplorateur(doc, rang) {
  const choisi = doc.id === explo.selection;
  const meta = [serviceEtCompte(doc), doc.periode || TIRET, tailleExplorateur(doc)].join(' · ');
  return `<li class="explo-ligne${choisi ? ' choisie' : ''}">
    <button type="button" class="explo-ligne-choix" data-doc="${esc(doc.id)}" data-cle="doc-${esc(doc.id)}" data-rang="${rang}"
            aria-pressed="${choisi}" onclick="explorateurSelection(${Number(doc.id)})">
      <span class="explo-col-nom"><span class="explo-pdf" aria-hidden="true">PDF</span><span class="explo-nom">${esc(doc.nom)}</span></span>
      <span class="explo-col explo-col-service">${esc(serviceEtCompte(doc))}</span>
      <span class="explo-col explo-col-periode">${esc(doc.periode || TIRET)}</span>
      <span class="explo-col explo-col-taille">${esc(tailleExplorateur(doc))}</span>
      <span class="explo-col explo-col-recupere" title="${esc(fmt.exact(doc.recupereLe))}">${esc(ancienneteExplorateur(doc.recupereLe))}</span>
      <span class="explo-meta">${esc(meta)}</span>
    </button>
    <a class="explo-dl" href="${esc(lienTelechargement(doc))}" aria-label="${esc(`Télécharger ${doc.nom}`)}">${ICON_EXPLO_TELECHARGER}</a>
  </li>`;
}

/** Une icône : la vignette, le nom, la période et la taille. */
function iconeExplorateur(doc, rang) {
  const choisi = doc.id === explo.selection;
  return `<li class="explo-icone-case">
    <button type="button" class="explo-icone${choisi ? ' choisie' : ''}" data-doc="${esc(doc.id)}" data-cle="doc-${esc(doc.id)}" data-rang="${rang}"
            aria-pressed="${choisi}" onclick="explorateurSelection(${Number(doc.id)})">
      <span class="explo-vignette" aria-hidden="true"><span class="explo-pdf">PDF</span></span>
      <span class="explo-icone-nom" title="${esc(doc.nom)}">${esc(doc.nom)}</span>
      <span class="explo-icone-meta">${esc(`${doc.periode || TIRET} · ${tailleExplorateur(doc)}`)}</span>
    </button>
  </li>`;
}

/** Un filtre que le serveur pourrait refuser est-il posé ? */
function filtreExplorateurRefusable() {
  const f = explo.filtre;
  return !!(f.espace || f.service || f.annee || f.q || (f.tri && f.tri !== 'recents'));
}

/** Y a-t-il un filtre ou une recherche en cours ? */
function filtreExplorateurPose() {
  const f = explo.filtre;
  return !!(f.service || f.annee || f.q);
}

function dessinerListeExplorateur() {
  const zone = $('explo-liste');
  if (!zone) return;
  zone.setAttribute('aria-busy', explo.etat === 'chargement' ? 'true' : 'false');

  if (explo.etat === 'chargement') {
    // La liste garde sa place : sa hauteur d'avant reste réservée.
    zone.style.minHeight = zone.offsetHeight ? `${zone.offsetHeight}px` : '';
    zone.innerHTML = '<div class="explo-message" role="status">Chargement…</div>';
    return;
  }
  zone.style.minHeight = '';

  if (explo.etat === 'erreur') {
    const phrase = explo.erreur
      || 'Impossible de lire vos documents pour le moment. Vérifiez que le serveur de crabe répond, puis réessayez.';
    redessinerZone('explo-liste', `<div class="explo-message" role="alert">
      <p>${esc(phrase)}</p>
      <button type="button" class="btn-mini explo-reessayer" data-cle="reessayer" onclick="explorateurReessayer()">Réessayer</button>
    </div>`);
    return;
  }

  const d = explo.donnees;
  if (d?.raison) {
    zone.innerHTML = `<div class="explo-message" role="status">${esc(d.raison)}</div>`;
    return;
  }
  if (!explo.documents.length) {
    const phrase = filtreExplorateurPose()
      ? 'Aucun document ne correspond à cette recherche.'
      : `Aucun document n'est encore rangé sur ${nomEspaceExplorateur()}.`;
    zone.innerHTML = `<div class="explo-message" role="status">${esc(phrase)}</div>`;
    return;
  }

  const icones = vueExplorateur() === 'icones';
  const lignes = explo.documents.map((doc, rang) => (icones ? iconeExplorateur(doc, rang) : ligneExplorateur(doc, rang))).join('');
  const entete = icones ? '' : `<div class="explo-entete" aria-hidden="true">
      <span>Nom</span><span class="explo-col">Service · compte</span><span class="explo-col">Période</span>
      <span class="explo-col">Taille</span><span class="explo-col explo-col-recupere">Récupéré</span><span></span>
    </div>`;
  const plus = d?.suite
    ? '<div class="explo-plus-zone"><button type="button" class="btn-mini explo-plus" id="explo-plus" data-cle="plus" onclick="explorateurPlus()">Afficher plus</button></div>'
    : '';
  redessinerZone('explo-liste', `${entete}<ul class="${icones ? 'explo-icones' : 'explo-lignes'}" role="list">${lignes}</ul>${plus}`);
}

/** Le pied : combien, où. */
function dessinerPiedExplorateur() {
  const d = explo.donnees;
  let texte = '';
  if (d && !d.raison && explo.etat === 'pret') {
    const n = d.correspondants;
    texte = `${fmt.number(n)} document${n > 1 ? 's' : ''}${
      explo.documents.length < n ? ` · ${fmt.number(explo.documents.length)} affichés` : ''} · ${nomEspaceExplorateur()}`;
  }
  redessinerZone('explo-pied', `<span class="explo-compte" role="status">${esc(texte)}</span>
    <button type="button" class="explo-lien-base" data-cle="lien-base" onclick="revenirInterfaceDeBase(this)">Interface de base</button>`);
}

/**
 * Le secours : revenir à l'interface de base, sans passer par le Profil. Le
 * réglage s'écrit par la même route que la carte du Profil.
 */
async function revenirInterfaceDeBase(bouton) {
  if (bouton) bouton.disabled = true;
  try {
    const { user } = await api('/auth/profile', { method: 'PATCH', body: { documentsUi: 'base' } });
    state.me = user;
    // L'interface de base n'a pas d'adresse : on rend celle de la coque.
    if (location.pathname === '/documents') history.replaceState?.(null, '', '/');
    showToast('Interface de base — enregistrée sur votre compte. L\'explorateur se choisit dans Profil › Interface.');
    await renderDocuments();
  } catch (err) {
    if (bouton) bouton.disabled = false;
    showToast(err.message);
  }
}

/** Le document dont le détail est ouvert, s'il est encore dans la liste. */
function documentChoisi() {
  return explo.documents.find((d) => d.id === explo.selection) || null;
}

/**
 * Le détail du document choisi : ce que la base en sait, et rien d'autre —
 * un champ absent n'a pas de ligne. Les gestes : télécharger (la route de
 * toujours), et ouvrir le dossier s'il a une adresse web sûre (aucune ne
 * l'est aujourd'hui). Lot 109 : « Copier le chemin » est retiré ; le chemin
 * du dossier reste affiché, sélectionnable.
 */
function dessinerDetailExplorateur() {
  const d = explo.donnees;
  const racine = $('explo');
  // Rien à sélectionner (liste vide, erreur, aucun espace) : pas de panneau —
  // l'inviter à choisir un document qui n'existe pas serait un contresens.
  if (!d || d.raison || explo.etat === 'erreur' || !explo.documents.length) {
    racine?.classList.remove('avec-detail');
    redessinerZone('explo-detail', '');
    return;
  }
  const doc = documentChoisi();
  racine?.classList.toggle('avec-detail', !!doc);
  if (!doc) {
    redessinerZone('explo-detail', '<p class="explo-detail-vide">Sélectionnez un document pour voir son détail ou le télécharger.</p>');
    return;
  }

  const service = serviceExplorateur(doc.service);
  const dossier = service?.dossier || null;
  const faits = [['Service', service?.nom || doc.service]];
  if (doc.compte) faits.push(['Compte', doc.compte]);
  if (doc.periode) faits.push(['Période', doc.periode]);
  if (doc.taille) faits.push(['Taille', fmt.bytes(doc.taille)]);
  if (doc.recupereLe) faits.push(['Récupéré', ancienneteExplorateur(doc.recupereLe), fmt.exact(doc.recupereLe)]);

  const lignes = faits.map(([etiquette, valeur, titre]) =>
    `<dt>${esc(etiquette)}</dt><dd${titre ? ` title="${esc(titre)}"` : ''}>${esc(valeur)}</dd>`).join('');
  const ligneDossier = dossier?.chemin
    ? `<dt>Dossier</dt><dd><span class="explo-chemin">${esc(dossier.chemin)}</span>
        <span class="explo-detail-note">${esc(dossier.depuisLaRacine
          ? `Le dossier du service sur ${nomEspaceExplorateur()}.`
          : `Le dossier du service, depuis le dossier de crabe sur ${nomEspaceExplorateur()}.`)}</span></dd>`
    : '';

  // Une adresse ne s'ouvre que si elle est en https (lot 106).
  const ouvrir = dossier?.adresse && /^https:\/\//i.test(dossier.adresse)
    ? `<a class="explo-btn" data-cle="detail-ouvrir" href="${esc(dossier.adresse)}" target="_blank" rel="noopener noreferrer">${ICON_EXPLO_DOSSIER} Ouvrir le dossier dans ${esc(nomEspaceExplorateur())}</a>`
    : '';

  redessinerZone('explo-detail', `
    <div class="explo-detail-tete">
      <div class="explo-vignette explo-detail-vignette" aria-hidden="true"><span class="explo-pdf">PDF</span></div>
      <button type="button" class="explo-detail-fermer" data-cle="detail-fermer" onclick="explorateurFermerDetail()" aria-label="Fermer le détail">✕</button>
    </div>
    <h2 class="explo-detail-nom" id="explo-detail-nom">${esc(doc.nom)}</h2>
    <dl class="explo-faits">${lignes}${ligneDossier}</dl>
    <div class="explo-gestes">
      <a class="explo-btn principal" data-cle="detail-telecharger" href="${esc(lienTelechargement(doc))}">${ICON_EXPLO_TELECHARGER} Télécharger</a>
      ${ouvrir}
    </div>`);
}

/**
 * Le clavier de l'explorateur : Échap referme le détail ouvert ; dans l'arbre
 * et dans la liste, les flèches passent d'un rang à l'autre (la tabulation,
 * elle, les parcourt tous).
 */
function clavierExplorateur(event) {
  if (event.key === 'Escape' && explo.selection !== null) {
    event.stopPropagation();
    explorateurFermerDetail();
    return;
  }
  const ici = event.target;
  const groupe = ici?.classList?.contains('explo-noeud') ? '#explo-arbre .explo-noeud'
    : ici?.classList?.contains('explo-ligne-choix') ? '#explo-liste .explo-ligne-choix'
      : ici?.classList?.contains('explo-icone') ? '#explo-liste .explo-icone'
        : null;
  if (!groupe) return;
  const pas = { ArrowDown: 1, ArrowUp: -1 };
  if (groupe.endsWith('explo-icone')) Object.assign(pas, { ArrowRight: 1, ArrowLeft: -1 });
  if (!(event.key in pas)) return;
  const rangs = [...document.querySelectorAll(groupe)];
  const suivant = rangs[rangs.indexOf(ici) + pas[event.key]];
  if (!suivant) return;
  event.preventDefault();
  suivant.focus();
}

/** Fermer le détail : la sélection tombe, le focus revient à la ligne. */
function explorateurFermerDetail() {
  const id = explo.selection;
  if (id === null) return;
  explorateurSelection(id);
  document.querySelector(`#explo-liste [data-doc="${Number(id)}"]`)?.focus?.();
}

/**
 * Les onglets d'espace : un par destination du compte, et seulement s'il y en
 * a plusieurs. La base dit où chaque document a été déposé : un onglet montre
 * les documents dont la copie sur CET espace a réussi — la ligne d'aide le dit.
 */
function dessinerEspacesExplorateur() {
  const d = explo.donnees;
  const carte = $('explo-carte');
  const espaces = (d?.espaces || []).filter((e) => IDENTIFIANT_SUR.test(e.id));
  if (espaces.length < 2) {
    redessinerZone('explo-espaces', '');
    carte?.removeAttribute('role');
    carte?.removeAttribute('aria-labelledby');
    carte?.setAttribute('aria-label', 'Vos documents');
    return;
  }
  const actif = explo.filtre.espace;
  redessinerZone('explo-espaces', `
    <div class="explo-espaces" role="tablist" aria-label="Espace de stockage" onkeydown="clavierEspacesExplorateur(event)">
      ${espaces.map((e) => {
        const choisi = e.id === actif;
        return `<button type="button" role="tab" class="pill explo-espace${choisi ? ' active' : ''}" id="explo-espace-${esc(e.id)}"
                  data-cle="espace-${esc(e.id)}" aria-selected="${choisi}" tabindex="${choisi ? '0' : '-1'}" aria-controls="explo-carte"
                  onclick="explorateurEspace('${esc(e.id)}')">
          <span class="dest-mark" style="background:${esc(e.color)};" aria-hidden="true">${esc(e.letter)}${logoHtml(e)}</span>${esc(e.name)}
        </button>`;
      }).join('')}
    </div>
    <p class="explo-aide">Les documents que crabe a déposés sur ${esc(nomEspaceExplorateur())}, d'après ce qu'il a enregistré de chaque copie : une copie qui a échoué ou qui attend encore n'y figure pas.</p>`);
  carte?.setAttribute('role', 'tabpanel');
  carte?.removeAttribute('aria-label');
  carte?.setAttribute('aria-labelledby', `explo-espace-${actif}`);
}

/** Un autre espace : les mêmes filtres, sur ses documents. */
function explorateurEspace(id) {
  if (!IDENTIFIANT_SUR.test(String(id)) || id === explo.filtre.espace) return undefined;
  explo.filtre.espace = String(id);
  explo.selection = null;
  return chargerExplorateur();
}

/** Les flèches, Origine et Fin passent d'un onglet à l'autre (et l'ouvrent). */
function clavierEspacesExplorateur(event) {
  const onglets = [...document.querySelectorAll('#explo-espaces [role="tab"]')];
  const ici = onglets.indexOf(document.activeElement);
  if (ici < 0) return;
  const cible = {
    ArrowRight: (ici + 1) % onglets.length,
    ArrowLeft: (ici - 1 + onglets.length) % onglets.length,
    Home: 0,
    End: onglets.length - 1,
  }[event.key];
  if (cible === undefined) return;
  event.preventDefault();
  onglets[cible].focus();
  explorateurEspace(onglets[cible].id.replace('explo-espace-', ''));
}

/**
 * La recherche, à la frappe : 250 ms après la dernière touche. La demande
 * précédente est annulée sur-le-champ ; une recherche vidée revient à la
 * première page de tout. Le champ n'est jamais redessiné : il garde le focus.
 */
function explorateurChercher(valeur) {
  explo.filtre.q = String(valeur ?? '').slice(0, RECHERCHE_EXPLORATEUR_MAX).trim();
  explo.controleur?.abort?.();
  explo.numero += 1;
  clearTimeout(explorateurChercher.minuterie);
  explorateurChercher.minuterie = setTimeout(() => {
    explo.selection = null;
    chargerExplorateur();
  }, ATTENTE_RECHERCHE_MS);
}

/** Le tri : une valeur de la liste, sinon rien. */
function explorateurTrier(valeur) {
  if (!TRIS_EXPLORATEUR.some((t) => t.id === valeur)) return undefined;
  explo.filtre.tri = valeur;
  return chargerExplorateur();
}

/**
 * L'adresse dit l'écran et ses choix : `/documents?service=…&annee=…&q=…&tri=…`
 * (et `espace`, `vue` quand ils ne sont pas ceux par défaut). Un lien copié,
 * un rechargement, arrivent au même endroit.
 */
function adresseExplorateur() {
  if (interfaceDocuments() !== 'explorer' || !$('view-documents')?.classList.contains('active')) return;
  const f = explo.filtre;
  const params = new URLSearchParams();
  const parDefaut = explo.donnees?.espaces?.[0]?.id || '';
  if (f.espace && f.espace !== parDefaut) params.set('espace', f.espace);
  if (f.service) params.set('service', f.service);
  if (f.annee) params.set('annee', f.annee);
  if (f.q) params.set('q', f.q);
  if (f.tri && f.tri !== 'recents') params.set('tri', f.tri);
  if (vueExplorateur() !== 'liste') params.set('vue', vueExplorateur());
  const texte = params.toString();
  const cible = `/documents${texte ? `?${texte}` : ''}`;
  if (`${location.pathname}${location.search}` !== cible) history.replaceState?.(null, '', cible);
}

/**
 * Les choix lus dans l'adresse, chacun dans sa liste fermée : une valeur
 * douteuse est ignorée, jamais écrite dans la page. Deux valeurs pour une
 * même clé : ignorée aussi.
 */
function lireAdresseExplorateur(recherche) {
  const p = new URLSearchParams(recherche || '');
  const une = (cle) => (p.getAll(cle).length === 1 ? String(p.get(cle)) : '');
  const tri = une('tri');
  const vue = une('vue');
  explo.filtre = {
    espace: IDENTIFIANT_SUR.test(une('espace')) ? une('espace') : '',
    service: IDENTIFIANT_SUR.test(une('service')) ? une('service') : '',
    annee: /^\d{4}$/.test(une('annee')) ? une('annee') : '',
    q: une('q').slice(0, RECHERCHE_EXPLORATEUR_MAX).trim(),
    tri: TRIS_EXPLORATEUR.some((t) => t.id === tri) ? tri : 'recents',
  };
  if (VUES_EXPLORATEUR.includes(vue)) explo.vue = vue;
  explo.selection = null;
}

/** Un service de l'arbre (ou « Tous les services ») : ses documents, toutes années. */
function explorateurService(id) {
  explo.filtre.service = IDENTIFIANT_SUR.test(String(id)) ? String(id) : '';
  explo.filtre.annee = '';
  explo.selection = null;
  return chargerExplorateur();
}

/** Une année du service ouvert. */
function explorateurAnnee(annee) {
  explo.filtre.annee = /^\d{4}$/.test(String(annee)) ? String(annee) : '';
  explo.selection = null;
  return chargerExplorateur();
}

/** « Liste » ou « Icônes » — retenu par ce navigateur, s'il le permet. */
function explorateurVue(vue) {
  if (!VUES_EXPLORATEUR.includes(vue)) return;
  explo.vue = vue;
  try {
    localStorage.setItem(CLE_VUE_EXPLORATEUR, vue);
  } catch {
    /* stockage refusé : la vue vaut pour cette visite */
  }
  for (const v of VUES_EXPLORATEUR) {
    const b = $(`explo-vue-${v}`);
    if (!b) continue;
    b.classList.toggle('active', v === vue);
    b.setAttribute('aria-pressed', String(v === vue));
  }
  dessinerListeExplorateur();
  adresseExplorateur();
}

/**
 * Choisir un document ouvre son détail ; le choisir encore le referme. Le
 * focus reste sur la ligne : seules la marque des lignes et le détail changent.
 */
function explorateurSelection(id) {
  explo.selection = explo.selection === id ? null : id;
  for (const b of document.querySelectorAll('#explo-liste [data-doc]')) {
    const choisi = Number(b.getAttribute('data-doc')) === explo.selection;
    b.setAttribute('aria-pressed', String(choisi));
    b.classList.toggle('choisie', choisi && b.classList.contains('explo-icone'));
    b.closest('.explo-ligne')?.classList.toggle('choisie', choisi);
  }
  dessinerDetailExplorateur();
}

function explorateurPlus() {
  return chargerExplorateur({ suite: true });
}

function explorateurReessayer() {
  return chargerExplorateur();
}

// ---------------------------------------------------------------------------
// Fiche d'un connecteur
//
// ─── Ce que le lot 7 a retiré, et pourquoi ───────────────────────────────────
//
// La fiche affichait d'emblée : un cadre « Session capturée » avec deux
// boutons, un paragraphe expliquant comment produire un fichier JSON en ligne
// de commande, un cadre « Lignes à récupérer » vide, « Tester la connexion »,
// « Enregistrer » et « Désinstaller ». Six décisions sur un écran, pour un
// public qui n'en attend qu'une.
//
// La règle appliquée ici : **un écran, une décision.** Avant connexion, une
// phrase et un bouton. Après connexion, ce qui a été fait et deux gestes. Le
// reste — échéance de la connexion, « Se reconnecter », choix des éléments
// suivis, désinstallation — vit sous « Options avancées », replié.
//
// Le lot 9 a vidé ce repli de ce qui n'aurait jamais dû s'y trouver : le dépôt
// d'un fichier de session et la ligne de commande qui l'accompagnait sont
// passés dans l'administration, où ils sont un outil de dépannage et non une
// option offerte à quelqu'un qui n'a jamais ouvert un terminal.
// ---------------------------------------------------------------------------

/**
 * Ouvre la fiche d'un connecteur.
 *
 * @param {string} id
 * @param {{edit?: boolean}} [options] `edit` force le mode saisie sur un
 *   connecteur déjà connecté — c'est ce que font « Modifier » et
 *   « Reconfigurer ».
 */
function openModal(id, { edit = false } = {}) {
  const connector = state.connectors.find((c) => c.id === id);
  if (!connector) return;
  state.currentConnectorId = id;
  state.discovery = null;
  state.modalEdit = edit;

  applyLogo($('modal-logo'), connector);
  $('modal-name').textContent = connector.name;
  $('modal-cat').textContent = connectorSubtitle(connector);

  $('modal-fields').innerHTML = connectorSheet(connector);
  initialiserToutCocher($('modal-fields'));
  $('modal-actions').innerHTML = connectorActions(connector);
  // La fiche repart des boutons, jamais d'un indicateur d'attente resté en
  // place après une recherche précédente.
  $('modal-actions').dataset.attente = '0';
  $('modal-test-result').className = 'test-result';
  $('modal-test-result').textContent = '';
  showDiscoveryStep(false);
  $('modal-overlay').classList.add('show');

  // Ce qu'il faut savoir AVANT de configurer (lot 92) : quand la fiche
  // s'ouvre en saisie — la même condition que `connectorSheet` —, et
  // seulement si le manifeste du service le déclare.
  if (state.modalEdit || !connector.health?.connected) ouvrirInformationConfiguration(connector);
}

/**
 * La fenêtre d'information d'un service (lot 92).
 *
 * ─── Pourquoi une fenêtre, et pas une ligne de plus dans la fiche ────────────
 *
 * Decathlon ne remet une facture que si l'adresse de facturation et de
 * livraison est renseignée sur le compte. La fiche d'un service qui se
 * connecte par la fenêtre n'a rien à saisir : elle ne montre qu'une phrase et
 * un bouton, l'aide du champ de session dort sous « Options avancées », et le
 * bandeau de la fenêtre de connexion arrive trop tard — on s'est déjà
 * connecté. Une information qui conditionne tout le reste se dit avant.
 *
 * Elle informe, elle ne bloque rien : aucune case à cocher, aucun geste
 * imposé. « J'ai compris », la croix, Échap ou un clic à côté la ferment, et
 * la fiche est là, intacte, avec son bouton. Le focus va au bouton de la
 * fenêtre à l'ouverture (un lecteur d'écran annonce alors le titre et le
 * texte, reliés par `aria-labelledby` / `aria-describedby`), reste dans la
 * fenêtre tant qu'elle est ouverte, et revient dans la fiche à la fermeture.
 * Rien n'est retenu : elle revient à la prochaine configuration.
 *
 * @returns {boolean} la fenêtre s'est-elle ouverte ?
 */
function ouvrirInformationConfiguration(connector) {
  const info = connector?.informationConfiguration;
  if (!info || !info.texte) return false;
  const fenetre = $('info-config-overlay');
  if (!fenetre) return false;
  $('info-config-titre').textContent = info.titre || `Avant de connecter ${connector.name}`;
  $('info-config-texte').textContent = info.texte;
  fenetre.classList.add('show');
  $('info-config-ok')?.focus?.();
  return true;
}

/**
 * Ferme la fenêtre d'information ; le focus revient DANS la fiche — sur son
 * geste quand il est actif, sur sa croix quand le bouton est grisé (un serveur
 * sans navigateur distant). Sans ce repli, il tombait sur le corps de la page,
 * derrière la fiche : mesuré au vrai Chromium, lot 92.
 */
function fermerInformationConfiguration() {
  const fenetre = $('info-config-overlay');
  if (!fenetre || !fenetre.classList.contains('show')) return;
  fenetre.classList.remove('show');
  const retour = document.querySelector('#modal-actions button:not([disabled])')
    || document.querySelector('#modal-overlay .modal-close');
  retour?.focus?.();
}

/**
 * Le clavier dans la fenêtre d'information : Échap la ferme ELLE SEULE — le
 * gestionnaire global ferme toutes les fenêtres, et fermerait la fiche avec —,
 * Tab tourne entre ses deux boutons.
 */
function clavierInformationConfiguration(event) {
  if (event.key === 'Escape') {
    event.stopPropagation();
    fermerInformationConfiguration();
    return;
  }
  if (event.key !== 'Tab') return;
  const boutons = [...document.querySelectorAll('#info-config-overlay button')];
  if (!boutons.length) return;
  const premier = boutons[0];
  const dernier = boutons[boutons.length - 1];
  if (event.shiftKey && document.activeElement === premier) {
    event.preventDefault();
    dernier.focus();
  } else if (!event.shiftKey && document.activeElement === dernier) {
    event.preventDefault();
    premier.focus();
  }
}

/** Rouvre la fiche en mode saisie : « Modifier », « Reconfigurer ». */
function reconfigureConnector(id) {
  closeQuickview?.();
  openModal(id, { edit: true });
}

/** L'état du connecteur, tel qu'il s'écrit sous son nom. */
function connectorSubtitle(connector) {
  const etat = connector.health;
  if (!etat) return connector.categoryLabel;
  return etat.followedLabel ? `${etat.title} · ${etat.followedLabel}` : etat.title;
}

/**
 * Le corps de la fiche.
 *
 * Deux états, et un seul s'affiche : on se connecte, ou on est connecté.
 */
function connectorSheet(connector) {
  const etat = connector.health || {};
  const saisie = state.modalEdit || !etat.connected;

  const phrase = connector.description
    ? `<div class="sheet-lead">${esc(connector.description)}</div>`
    : '';

  return `${phrase}${sheetEnAttente(connector)}${sheetDefaut(connector)}${sheetConnexionFenetre(connector)}`
    + `${saisie ? sheetConnect(connector) : sheetConnected(connector)}${sheetAdvanced(connector)}`;
}

/**
 * Le défaut du service, en tête de sa fiche (lot 91) — dans les DEUX modes :
 * c'est souvent par « Se reconnecter » qu'on arrive ici, en mode saisie, et
 * la fiche doit dire pourquoi. Session expirée en orange, connexion refusée
 * et autre échec en rouge ; la phrase vient du serveur (`health.detail`).
 */
function sheetDefaut(connector) {
  const etat = connector.health || {};
  if (!['error', 'session-expired', 'connexion-refusee', 'hors-ligne'].includes(etat.code) || !etat.detail) return '';
  // Lot 110 : un site hors ligne se dit en gris, comme sa pastille.
  const ton = etat.tone === 'amber' ? ' amber' : etat.tone === 'gray' ? ' gray' : '';
  // 0.2.3 : ce qui s'est passé, sans ligne de commande ni administrateur —
  // si l'administration a ouvert l'accès depuis la fiche.
  const voir = state.settings?.detailRecuperation?.fiche && detailAQuelqueChose(state.settings.detailRecuperation)
    ? ` <button type="button" class="dr-lien" onclick="ouvrirDetailRecuperation({ connectorId: '${esc(connector.id)}' })">Voir ce qui s'est passé</button>`
    : '';
  return `<div class="sheet-alert${ton}" role="status">${esc(etat.detail)}${voir}</div>`;
}

/**
 * La dernière connexion par la fenêtre, quand elle n'a PAS abouti (0.2.19,
 * lot l26) : quand, comment elle s'est fermée, la raison affichée, et son
 * rapport à envoyer. Rien quand elle a abouti, ni pour un service sans fenêtre.
 */
function sheetConnexionFenetre(connector) {
  const d = connector.derniereConnexionFenetre;
  if (!d || d.issue === 'enregistree') return '';
  return `<div class="sheet-alert amber" role="status" id="sheet-connexion-fenetre">
    Dernière connexion par la fenêtre, ${esc(fmt.dateTime(d.at))} : ${esc(d.libelle)}${d.message ? ` — ${esc(d.message)}` : ''}
    <a class="dr-lien" href="/api/connectors/me/connexions/${Number(d.id)}/rapport" download>Télécharger le rapport</a>
  </div>`;
}

// ---------------------------------------------------------------------------
// Le détail d'une récupération (0.2.3)
//
// Une récupération de bout en bout, à l'écran : ses faits, ses récupérations
// précédentes, son déroulé (le détail technique d'un échec mis en avant) et son
// rapport anonymisé, à copier ou télécharger. Ouvert depuis Logs › Connecteurs
// (administration) ou depuis la fiche d'un service (chaque compte, ses seules
// récupérations). Les volets suivent les réglages de l'administration : le
// serveur ne sert pas un volet fermé, l'écran ne fait que montrer ce qu'il a.
// ---------------------------------------------------------------------------

const detailRecuperation = { donnees: null, admin: false, onglet: 'deroule' };

/**
 * Le panneau a-t-il quelque chose à montrer ? (0.2.4) Le déroulé, le rapport
 * ou les précédentes : sans aucun des trois, il ne dirait que les faits que la
 * ligne montre déjà — le bouton « Détail » de Logs et « Voir ce qui s'est
 * passé » de la fiche disparaissent.
 */
function detailAQuelqueChose(volets) {
  return !!(volets && (volets.deroule || volets.rapport || volets.precedentes));
}

const DR_STATUTS = {
  ok: ['green', 'Succès'],
  partiel: ['amber', 'Succès partiel'],
  echec: ['red', 'Échec'],
  'en-cours': ['blue', 'En cours'],
};
const DR_NIVEAUX = { info: ['gray', 'info'], warn: ['amber', 'avertissement'], error: ['red', 'erreur'] };

function drPastille(statut) {
  const [ton, libelle] = DR_STATUTS[statut] || DR_STATUTS.echec;
  return `<span class="badge-pill ${ton}">${libelle}</span>`;
}

/** Le contenu du panneau, d'après la réponse du serveur. Sans effet de bord. */
function detailRecuperationHtml(d, { admin = false, onglet = 'deroule' } = {}) {
  const r = d.run;
  const avecDeroule = Array.isArray(d.lignes);
  const avecRapport = !!d.rapport;
  const vue = !avecDeroule ? 'rapport' : !avecRapport ? 'deroule' : onglet;
  const faits = [
    ['Déclencheur', r.declencheur],
    ['Début', fmt.dateTime(r.debut)],
    ['Durée', r.duree || '—'],
    ['Documents', String(r.documents)],
  ].concat(r.nonObtenues ? [['Non obtenus', String(r.nonObtenues)]] : []);

  const precedentes = !Array.isArray(d.precedentes) ? '' : `
    <div class="dr-section">Les récupérations précédentes de ce service</div>
    <div class="dr-precedentes">${d.precedentes.length
      ? d.precedentes.map((p) => `<button type="button" class="dr-precedente"
          onclick="ouvrirDetailRecuperation({ id: ${Number(p.id)}, admin: ${admin} })"
          title="Ouvrir la récupération n° ${Number(p.id)}"><i class="dr-point ${(DR_STATUTS[p.statut] || DR_STATUTS.echec)[0]}"></i>n° ${Number(p.id)} · ${esc(fmt.dateTime(p.debut))}</button>`).join('')
      : '<span class="dr-note">Aucune : c\'est la première.</span>'}</div>`;

  const onglets = avecDeroule && avecRapport ? `
    <div class="pill-row dr-onglets" role="tablist">
      <button type="button" role="tab" class="pill ${vue === 'deroule' ? 'active' : ''}" aria-selected="${vue === 'deroule'}" onclick="ongletDetailRecuperation('deroule')">Déroulé</button>
      <button type="button" role="tab" class="pill ${vue === 'rapport' ? 'active' : ''}" aria-selected="${vue === 'rapport'}" onclick="ongletDetailRecuperation('rapport')">Rapport à envoyer</button>
    </div>` : '';

  const deroule = avecDeroule && vue === 'deroule' ? `
    <div class="dr-lignes">${d.lignes.length
      ? d.lignes.map((l) => {
        const [ton, libelle] = DR_NIVEAUX[l.level] || DR_NIVEAUX.info;
        return `<div class="dr-ligne${l.technique ? ' technique' : ''}">
          <span class="dr-heure" title="${esc(fmt.exact(l.at))}">${esc(fmt.time(l.at))}</span>
          <span><span class="badge-pill ${ton}">${libelle}</span></span>
          <span class="dr-texte">${esc(l.message)}</span></div>`;
      }).join('')
      : '<div class="dr-note">Aucune ligne : la récupération date d\'avant la version 0.2.0, ou c\'est un essai de connexion.</div>'}</div>` : '';

  const telecharger = admin
    ? `/api/admin/logs/runs/${Number(r.id)}/rapport`
    : `/api/connectors/me/recuperations/${Number(r.id)}/rapport`;
  const rapport = avecRapport && vue === 'rapport' ? `
    <div class="dr-barre">
      <button type="button" class="btn-secondary" onclick="copierRapportDetail()">Copier</button>
      <a class="btn-secondary" href="${telecharger}" download>Télécharger</a>
      <span class="dr-note" id="dr-etat" aria-live="polite">Relisez-le avant de l'envoyer : noms de compte, e-mails, adresses IP et jetons en sont retirés.</span>
    </div>
    <pre class="dr-rapport">${esc(d.rapport.texte)}</pre>` : '';

  return `
    <div class="modal-head">
      <div style="min-width:0;">
        <div class="dr-titre" id="dr-titre">Récupération n° ${Number(r.id)} — ${esc(r.service)}</div>
        <div class="modal-sub">${drPastille(r.statut)} ${esc(fmt.dateTime(r.debut))}</div>
      </div>
      <button type="button" class="modal-close" onclick="fermerDetailRecuperation()" aria-label="Fermer">✕</button>
    </div>
    ${admin ? '' : '<div class="dr-acces">Vous voyez vos propres récupérations de ce service, et elles seules.</div>'}
    <div class="dr-faits">${faits.map(([e, v]) => `<div class="dr-fait"><div class="dr-etiquette">${e}</div><div>${esc(v)}</div></div>`).join('')}</div>
    ${r.message ? `<div class="dr-message">${esc(r.message)}</div>` : ''}
    ${precedentes}
    ${onglets}
    ${deroule}
    ${rapport}
    ${!avecDeroule && !avecRapport ? '<div class="dr-note">Le déroulé et le rapport sont fermés par l\'administration : seuls les faits de la récupération sont montrés.</div>' : ''}`;
}

function afficherDetailRecuperation() {
  $('dr-contenu').innerHTML = detailRecuperationHtml(detailRecuperation.donnees, detailRecuperation);
}

/**
 * Ouvre le détail d'une récupération : par son numéro (`id`), ou la dernière
 * d'un service du compte (`connectorId`). `admin` : par l'administration
 * (Logs › Connecteurs), sinon par le compte, pour ses seules récupérations.
 */
async function ouvrirDetailRecuperation({ id = null, connectorId = null, admin = false } = {}) {
  try {
    let numero = id;
    if (!numero && connectorId) {
      numero = (await api(`/connectors/me/recuperations/derniere/${encodeURIComponent(connectorId)}`)).id;
    }
    const donnees = await api(admin
      ? `/admin/logs/runs/${Number(numero)}/detail`
      : `/connectors/me/recuperations/${Number(numero)}/detail`);
    Object.assign(detailRecuperation, { donnees, admin, onglet: 'deroule' });
    afficherDetailRecuperation();
    $('dr-overlay').classList.add('show');
    $('dr-overlay').querySelector('.modal-close')?.focus?.();
  } catch (err) {
    showToast(err.message);
  }
}

function ongletDetailRecuperation(onglet) {
  detailRecuperation.onglet = onglet;
  afficherDetailRecuperation();
}

function fermerDetailRecuperation() {
  $('dr-overlay').classList.remove('show');
}

async function copierRapportDetail() {
  const ok = await copierTexte(detailRecuperation.donnees?.rapport?.texte || '');
  const etat = $('dr-etat');
  if (etat) etat.textContent = ok ? 'Copié : collez-le dans votre signalement.' : 'La copie a été refusée : sélectionnez le texte et copiez-le.';
}

/**
 * L'avertissement d'un service EN ATTENTE DE TEST.
 *
 * Il s'affiche AVANT les champs, pas après : quelqu'un qui vient de saisir ses
 * identifiants et découvre ensuite que le service n'a jamais été essayé a
 * raison de se sentir pris au dépourvu. Et il dit ce qui est attendu de lui —
 * signaler ce qui se passe — parce que c'est précisément ce qui fera sortir ce
 * service de cet état.
 *
 * La réserve du manifeste (`caveat`) s'ajoute quand elle existe : elle porte ce
 * que ce service-là a de particulier, que la phrase générique ne peut pas dire.
 */
function sheetEnAttente(connector) {
  if (connector.catalogStatus !== 'pending') return '';
  const reserve = connector.caveat ? ` ${esc(connector.caveat)}` : '';
  return '<div class="discovery-notice">Ce service vient d\'être ajouté à crabe et '
    + "n'a encore été essayé sur aucun compte réel. Vous pouvez le configurer : "
    + "dites ce qui se passe, que ça marche ou non." + reserve + '</div>';
}

/**
 * Avant connexion : ce qu'il faut saisir, et rien d'autre.
 *
 * Un connecteur qui se connecte par navigateur n'a RIEN à saisir : le bouton
 * fait tout. Un connecteur à mot de passe montre ses champs — identifiant, mot
 * de passe — et pas un de plus : la session et la sélection découverte n'ont
 * rien à faire ici, elles n'existent pas encore.
 */
function sheetConnect(connector) {
  const champs = essentialFields(connector);
  if (!champs.length) return '';
  return `<div class="sheet-form">
    ${champs.map((field) => connectorField(connector, field)).join('')}
  </div>`;
}

/** Les champs qu'un humain remplit lui-même. */
function essentialFields(connector) {
  return (connector.fields || []).filter((f) => !estChampAvance(f));
}

/**
 * Un champ vit-il sous « Options avancées » ?
 *
 * Le choix déclaré `toutCocher` (lot 93, Gandi) fait exception : « les lister
 * pour choisir, cocher tous ou au choix » est LE réglage du service, il se
 * montre dans la fiche même. Les autres listes à cocher restent où elles sont.
 */
function estChampAvance(field) {
  // 0.2.14 : `avance` — les identifiants facultatifs d'un service par la fenêtre.
  if (field.avance) return true;
  return CHAMPS_AVANCES.includes(field.type) && !(field.type === 'multiselect' && field.toutCocher);
}

/** Les listes « tout cocher » d'un service (lot 93) — aucune pour les autres. */
function champsToutCocher(connector) {
  return (connector.fields || []).filter((f) => f.type === 'multiselect' && f.toutCocher);
}

/**
 * Les champs qui vivent sous « Options avancées ».
 *
 * Trois familles, et une seule raison : ce ne sont pas des choses à SAISIR.
 * Une connexion enregistrée s'obtient en cliquant, le choix des éléments suivis
 * n'existe qu'après connexion, et la profondeur d'historique a un défaut qui
 * convient à tout le monde.
 */
const CHAMPS_AVANCES = ['session', 'multiselect', 'history'];

/**
 * Après connexion : ce que crabe a fait pour vous.
 *
 * Deux lignes, factuelles. Pas de date d'échéance de session, pas de compte de
 * cookies : ce qui compte est que ça tourne et depuis quand.
 */
function sheetConnected(connector) {
  const lignes = [];

  lignes.push(
    connector.lastRunAt
      ? `Dernière récupération : ${esc(fmt.relative(connector.lastRunAt))}`
      : 'Aucune récupération pour l\'instant.'
  );
  if (connector.invoiceCount) {
    lignes.push(`${connector.invoiceCount} facture${connector.invoiceCount > 1 ? 's' : ''} récupérée${connector.invoiceCount > 1 ? 's' : ''}`);
  }

  // L'alerte d'un service en défaut est posée en tête de fiche, dans les deux
  // modes (`sheetDefaut`, lot 91) : plus ici.
  //
  // Le choix « tout cocher » (lot 93) suit : connecté, c'est là qu'on le
  // relit et qu'on le change. Rien pour un service qui ne le déclare pas.
  const choix = champsToutCocher(connector).map((field) => connectorField(connector, field)).join('');
  return `<div class="sheet-facts">
    ${lignes.map((l) => `<div>${l}</div>`).join('')}
  </div>${choix ? `<div class="sheet-form">${choix}</div>` : ''}`;
}

/**
 * Options avancées — replié par défaut, et volontairement pauvre.
 *
 * ─── Quatre choses, et rien d'autre ──────────────────────────────────────────
 *
 *   1. la date de validité de la connexion enregistrée ;
 *   2. un bouton « Se reconnecter » ;
 *   3. le choix des éléments suivis, quand le connecteur en découvre ;
 *   4. la désinstallation.
 *
 * ─── Ce qui en a été retiré au lot 9 ────────────────────────────────────────
 *
 * Le dépôt d'un fichier de session, la zone de collage, la ligne de commande
 * qui les accompagnait — partis dans l'administration — et le bouton « Tester
 * la connexion ». Ce dernier faisait double emploi : l'état de la connexion est
 * déjà écrit en haut de la fiche, calculé par le serveur, et « Récupérer
 * maintenant » est le geste qui compte vraiment.
 *
 * Les champs d'un connecteur à mot de passe ne se dupliquent plus ici non plus :
 * « Se reconnecter » repasse la fiche en saisie, ce qui est le même geste en
 * plus clair.
 *
 * Un utilisateur qui n'ouvre JAMAIS ce bloc doit pouvoir utiliser crabe de bout
 * en bout. C'était déjà vrai ; ça l'est davantage maintenant qu'il n'y a plus
 * rien d'indispensable dedans.
 */
function sheetAdvanced(connector) {
  const blocs = (connector.fields || [])
    .filter((f) => estChampAvance(f))
    .map((field) => connectorField(connector, field))
    .join('');

  const desinstaller = connector.installed
    ? `<button type="button" class="btn-danger adv-danger" onclick="uninstallConnector()"
         id="modal-uninstall">Désinstaller ${esc(connector.name)}</button>`
    : '';

  // 0.2.15 : un autre compte sur le même site — le nom de celui-ci s'il en
  // est un, et le geste d'en ajouter un, pour tout service installé.
  const nomService = connector.nomService || connector.name;
  const autreCompte = connector.installed && !connector.planned
    ? `<div class="field" id="autre-compte">
        ${connector.instanceDe ? `<label for="libelle-compte">Nom de ce compte</label>
          <input id="libelle-compte" maxlength="40" value="${esc(connector.libelleInstance || '')}"
                 placeholder="Pro, Maison…" onchange="nommerCeCompte('${esc(connector.id)}', this.value)">` : ''}
        <button type="button" class="btn-ghost" onclick="ajouterAutreCompte('${esc(connector.instanceDe || connector.id)}')">
          Ajouter un autre compte ${esc(nomService)}</button>
        <div class="field-help">Un second identifiant sur le même site : il a sa propre connexion et ses propres
          récupérations, et ses documents vont dans le dossier ${esc(nomService)}, sous leur propre compte.</div>
      </div>`
    : '';

  return `<div class="adv">
    <button type="button" class="adv-toggle" id="adv-toggle" onclick="toggleAdvanced()"
            aria-expanded="false" aria-controls="adv-body">
      Options avancées <span class="adv-chevron">▾</span>
    </button>
    <div class="adv-body" id="adv-body" style="display:none;">
      ${blocs}${autreCompte}${desinstaller}
    </div>
  </div>`;
}

/** 0.2.15 : un autre compte du même service, puis sa fiche. */
async function ajouterAutreCompte(serviceId) {
  try {
    const r = await api(`/connectors/${encodeURIComponent(serviceId)}/autre-compte`, { method: 'POST', body: {} });
    await loadConnectors();
    openModal(r.id, { edit: true });
    showToast('Autre compte ajouté : connectez-le depuis sa fiche.');
  } catch (err) {
    showToast(err.message);
  }
}

/** 0.2.15 : le nom d'un autre compte (« Pro »), vide pour l'effacer. */
async function nommerCeCompte(connectorId, libelle) {
  try {
    await api(`/connectors/${encodeURIComponent(connectorId)}/libelle`, { method: 'PUT', body: { libelle } });
    await loadConnectors();
    showToast(libelle.trim() ? 'Compte renommé.' : 'Nom du compte effacé.');
  } catch (err) {
    showToast(err.message);
  }
}

/** Déplie ou replie les options avancées. */
function toggleAdvanced() {
  const zone = $('adv-body');
  if (!zone) return;
  const ouvert = zone.style.display !== 'none';
  zone.style.display = ouvert ? 'none' : 'block';
  $('adv-toggle')?.setAttribute?.('aria-expanded', ouvert ? 'false' : 'true');
}

/**
 * Les boutons du bas de fiche.
 *
 * Un seul avant connexion. Deux après — récupérer, ou modifier. Jamais
 * « Synchroniser » sur un connecteur qui n'est pas en état de synchroniser :
 * c'est tout l'objet de `health` côté serveur.
 */
function connectorActions(connector) {
  const etat = connector.health || {};
  const saisie = state.modalEdit || !etat.connected;

  // Le bouton « Enregistrer » vit sous les options d'historique, pas ici : c'est
  // là que se trouve le réglage qu'on vient de changer, et il concerne tous les
  // connecteurs, pas seulement ceux à navigateur distant.
  if (saisie) return `<button class="btn-remote" ${connectPrimaryAttributes(connector)}>
      ${esc(connectPrimaryLabel(connector))}
    </button>${connectPrimaryNote(connector)}`;

  const secondaire = etat.code === 'ready' ? 'Modifier' : 'Reconfigurer';
  return `
    ${etat.canSync
      ? `<button class="btn-secondary" onclick="runConnectorNow('${esc(connector.id)}', this)">
           ${esc(etat.action.id === 'sync' ? etat.action.label : 'Récupérer maintenant')}
         </button>
         <button class="btn-ghost" onclick="runConnectorHistorique('${esc(connector.id)}', this)">
           Récupérer tout l'historique
         </button>`
      : ''}
    <button class="btn-ghost" onclick="reconfigureConnector('${esc(connector.id)}')">
      ${secondaire}
    </button>`;
}

/** « Se connecter à Free Mobile » — le geste, nommé par son fournisseur. */
function connectPrimaryLabel(connector) {
  return `Se connecter à ${connector.name}`;
}

/**
 * Ce que fait le bouton principal, et s'il est cliquable.
 *
 * Par navigateur : il ENREGISTRE ce qui vient d'être saisi, puis il ouvre la
 * fenêtre — sauf si les paquets manquent ou si une connexion tourne déjà,
 * auquel cas il est grisé AVEC son explication et le repli par fichier prend le
 * relais dans les options avancées.
 * Par mot de passe : il enregistre ce qui vient d'être saisi et enchaîne.
 *
 * L'enregistrement dans les DEUX cas n'est pas un détail : un connecteur à
 * navigateur distant peut déclarer des champs classiques à côté de son champ de
 * session. L'Atelier du Portable déclare `email` et `motDePasse` ; sans cet
 * enregistrement, l'identifiant tapé sur la fiche disparaissait à chaque
 * fermeture.
 */
function connectPrimaryAttributes(connector) {
  if (!connector.remoteLogin?.url) return 'onclick="saveConnector()"';
  const caps = rb().caps || { available: false, reason: '' };
  if (!caps.available || caps.busy) return 'disabled';
  return `onclick="enregistrerPuisOuvrirConnexion('${esc(connector.id)}')"`;
}

/** Pourquoi le bouton est grisé. Jamais un bouton mort sans explication. */
function connectPrimaryNote(connector) {
  if (!connector.remoteLogin?.url) return '';
  const caps = rb().caps || { available: false, reason: '' };
  if (caps.available && !caps.busy) return '';

  // ⚠ Jamais de phrase vide ici (lot 26). `caps.reason` peut manquer — l'état du
  // navigateur distant n'a pas encore été reçu, ou le serveur a répondu sans
  // motif —, et la note se rendait alors comme un bloc vide sous un bouton
  // grisé. « Le bouton de connexion est grisé », sans un mot de plus : c'est le
  // seul cas où crabe laissait quelqu'un devant une porte close sans rien lui
  // dire. Un repli existe toujours, et il est nommé.
  const pourquoi = caps.busy
    ? 'Une connexion par navigateur est déjà en cours sur ce serveur — un seul '
      + 'navigateur peut tourner à la fois. Réessayez dans quelques minutes.'
    : caps.reason
      || 'crabe n\'arrive pas à savoir si ce serveur peut ouvrir une fenêtre de '
        + 'connexion. Rechargez la page ; si le bouton reste grisé, vous pouvez '
        + 'déposer un fichier de session dans les options avancées.';
  return `<div class="rb-note">${esc(pourquoi)}</div>`;
}

/**
 * Au-delà de combien de caractères une aide se replie.
 *
 * Mesuré sur le catalogue du 13/08/2026 : 88 aides, médiane 142 caractères,
 * quatorze au-dessus de 300 — et toutes les quatorze tiennent sur plusieurs
 * lignes. Le seuil ne coupe donc jamais une aide d'un seul tenant, et laisse
 * les trois quarts du catalogue rigoureusement inchangés.
 */
const AIDE_LONGUE = 300;

/**
 * L'aide d'un champ — entière si elle est courte, repliée si elle est longue.
 *
 * ─── La panne que ça corrige (lot 22) ────────────────────────────────────────
 *
 * Fiche PayPal, vrai navigateur, fenêtre de 1280 × 900, mesuré : 1 124 px de
 * contenu dans une modale de 774. L'aide du premier champ fait 1 360 caractères
 * — la plus longue du catalogue — et s'intercale entre les deux champs. Le
 * second champ, « Secret d'application », et le SEUL bouton de la fiche
 * tombaient tous les deux sous la pliure. Rapporté ainsi : « les champs ne sont
 * pas visibles, je n'ai jamais pu ne serait-ce que tenter ». Le manifeste était
 * correct et le formulaire les rendait bien : ils étaient hors de l'écran.
 *
 * Ce qui reste VISIBLE est la première ligne, et ce n'est pas un hasard : ces
 * aides-là commencent par l'avertissement qui compte (« ⚠ DEUX CHOSES À SAVOIR
 * AVANT DE COMMENCER… », « ⚠ Votre clé doit d'abord être activée… »). Le mode
 * d'emploi complet, lui, se déplie quand on en a besoin.
 *
 * `<details>` plutôt qu'un basculement en JavaScript : c'est le navigateur qui
 * s'en charge, au clavier comme à la souris, et une aide dépliée le reste même
 * si la fiche se redessine.
 */
function fieldHelp(help) {
  const texte = String(help || '');
  if (!texte) return '';

  if (texte.length <= AIDE_LONGUE) {
    return `<div class="field-help">${esc(texte)}</div>`;
  }
  // La coupure naturelle est le premier saut de ligne. Une aide longue écrite
  // d'un seul tenant (celles d'rclone, souvent) se coupe à la fin de sa
  // première phrase — sans quoi elle restait un mur de texte au motif qu'elle
  // ne contenait pas de retour à la ligne (lot 57).
  let coupure = texte.indexOf('\n');
  if (coupure === -1) {
    const phrase = texte.indexOf('. ');
    if (phrase === -1) return `<div class="field-help">${esc(texte)}</div>`;
    coupure = phrase + 1;
  }

  const premiere = texte.slice(0, coupure);
  const suite = texte.slice(coupure + 1).trim();
  return `<div class="field-help">${esc(premiere)}
    <details>
      <summary>Tout lire</summary>
      <div class="field-help-suite">${esc(suite)}</div>
    </details>
  </div>`;
}

/**
 * Le choix des identifiants d'une fiche (0.2.13) : ceux de la fiche, ou une
 * entrée du carnet. Affiché devant le premier des deux champs, seulement pour
 * un service installé, et seulement s'il y a un carnet ou un lien.
 */
function choixCarnet(connector) {
  const entrees = state.carnet || [];
  const lie = connector.carnet;
  if (!connector.installed || (!entrees.length && !lie)) return '';
  const options = entrees.map((e) => `<option value="${Number(e.id)}"${lie?.id === e.id ? ' selected' : ''}>`
    + `Carnet : ${esc(e.libelle)}${e.identifiant ? ` — ${esc(e.identifiant)}` : ''}</option>`).join('');
  return `<div class="field">
    <label>Identifiants</label>
    <select onchange="relierAuCarnet('${esc(connector.id)}', this.value)">
      <option value="">Saisis dans cette fiche</option>${options}
    </select>
    <div class="field-help">${lie
      ? `Ce service suit l'entrée « ${esc(lie.libelle)} » du carnet : la changer dans Profil › Identifiants la change pour tous les services qui la suivent.`
      : 'Vous pouvez aussi choisir une entrée de votre carnet (Profil › Identifiants).'}</div>
  </div>`;
}

async function relierAuCarnet(connectorId, valeur) {
  try {
    await api(`/connectors/${encodeURIComponent(connectorId)}/carnet`, { method: 'PUT', body: { carnetId: valeur ? Number(valeur) : null } });
    await loadConnectors();
    openModal(connectorId, { edit: true });
    showToast(valeur ? 'Ce service suit maintenant l\'entrée du carnet.' : 'Ce service reprend les identifiants de sa fiche.');
  } catch (err) {
    showToast(err.message);
  }
}

/** Un champ du formulaire de configuration, selon son type. */
function connectorField(connector, field) {
  const help = fieldHelp(field.help);

  // 0.2.13 : le choix du carnet devant le premier champ d'identifiants ; une
  // fiche reliée montre l'entrée suivie au lieu des deux champs.
  const champs = connector.champsIdentifiants;
  if (champs && (field.key === champs.cleIdentifiant || field.key === champs.cleMotDePasse)) {
    const premier = field.key === (champs.cleIdentifiant || champs.cleMotDePasse);
    const devant = premier ? choixCarnet(connector) : '';
    if (connector.carnet) {
      return devant + (premier
        ? `<div class="field"><label>${esc(field.label)}</label>
             <div class="field-help">${esc(connector.carnet.identifiant || '—')} — mot de passe de l'entrée « ${esc(connector.carnet.libelle)} »</div>
           </div>`
        : '');
    }
    if (devant) return devant + connectorFieldSeul(connector, field, help);
  }
  return connectorFieldSeul(connector, field, help);
}

function connectorFieldSeul(connector, field, help) {

  if (field.type === 'select') {
    return `<div class="field">
      <label>${esc(field.label)}</label>
      <select data-key="${esc(field.key)}">
        ${(field.options || []).map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}
      </select>${help}
    </div>`;
  }

  if (field.type === 'session') return sessionField(connector, field, help);
  if (field.type === 'multiselect') return multiselectField(connector, field, help);
  if (field.type === 'history') return historyField(connector, field, help);

  // ─── Le mot de passe : vide, avec sa consigne (lot 14, §8) ────────────────
  //
  // Il n'est JAMAIS renvoyé par le serveur, et le champ reste donc vide. La
  // mention dit ce que ça implique — laisser vide conserve le mot de passe
  // actuel — au lieu de laisser croire qu'il faut le ressaisir à chaque fois.
  if (field.type === 'password') {
    const consigne = connector.installed
      ? '<div class="field-help">Laissez vide pour conserver le mot de passe actuel.</div>'
      : '';
    return `<div class="field">
      <label>${esc(field.label)}</label>
      <input type="password" data-key="${esc(field.key)}"
             placeholder="${esc(connector.installed ? '•••••••• (inchangé)' : field.placeholder || '')}"
             autocomplete="new-password">${help}${consigne}
    </div>`;
  }

  // ─── Les champs non secrets : relus tels quels (lot 14, §8) ───────────────
  //
  // En rouvrant la fiche d'un service déjà configuré, le champ d'identification
  // revenait vide. Rien ne disait quel compte était enregistré, et il fallait
  // croire qu'on devait tout ressaisir. Ces valeurs viennent de
  // `configSummary.values`, où le serveur ne met que les types non secrets.
  //
  // ─── Le type de champ ne se décide plus ici (lot 15) ──────────────────────
  //
  // Cette ligne ramenait tout champ d'adresse à un `type="text"`, et le libellé
  // affiché était celui que le manifeste écrivait à la main : L'Atelier du
  // Portable réclamait donc une « Adresse électronique » là où son site demande
  // un identifiant. Libellé, aide et type viennent maintenant de la NATURE
  // déclarée par le manifeste (voir server/connectors/identification.js) — le
  // formulaire les écrit, il ne les invente plus.
  const valeur = connector.configSummary?.values?.[field.key] || '';
  return `<div class="field">
    <label>${esc(field.label)}</label>
    <input type="${esc(field.inputType || field.type)}"
           data-key="${esc(field.key)}" value="${esc(valeur)}"
           placeholder="${esc(field.placeholder || '')}"
           autocomplete="off">${help}
  </div>`;
}

/**
 * Connexion enregistrée — sa validité, et de quoi la refaire. Rien d'autre.
 *
 * ─── Ce qui a été retiré au lot 9, et pourquoi ───────────────────────────────
 *
 * Ce bloc portait un « Choisir un fichier… », une zone de collage, et cette
 * phrase, sous « Options avancées » :
 *
 *   « Le repli reste possible avec « node tools/capture-session.js free-mobile
 *     https://mobile.free.fr/account/v2/login "Mes factures" », qui produit un
 *     fichier à déposer ici. »
 *
 * crabe s'adresse à des gens qui n'ont jamais ouvert un terminal. Une ligne de
 * commande dans une interface n'est pas une option de repli : c'est un mur, et
 * un mur qui donne à croire qu'on n'est pas le public visé. Le fait qu'elle soit
 * repliée sous « Options avancées » n'y change rien — on finit toujours par
 * ouvrir le repli quand on cherche.
 *
 * Le dépôt d'un fichier de session n'a pas disparu du produit : il est passé
 * dans l'administration, Paramètres → Applications → Dépannage. C'est un outil
 * d'administrateur pour une session qu'on ne peut pas rouvrir autrement, pas
 * une option offerte à l'utilisateur.
 *
 * Reste donc ici ce qui répond aux deux seules questions qu'on se pose :
 * jusqu'à quand ça marche, et comment refaire si c'est fini.
 */
function sessionField(connector, field, help) {
  const saved = connector.configSummary?.sessions?.[field.key] || null;
  let etat = '<span class="session-state">Aucune connexion enregistrée.</span>';
  if (saved) {
    const posee = saved.savedAt
      ? `Connexion enregistrée le ${esc(fmt.date(saved.savedAt))}`
      : 'Connexion enregistrée';
    const jusque = saved.expiresAt
      ? `, valable jusqu'au ${esc(fmt.date(saved.expiresAt))}`
      : ' — échéance inconnue';
    etat = saved.expired
      ? `<span class="session-state expired">${posee}${jusque} — expirée, reconnectez-vous.</span>`
      : `<span class="session-state ok">${posee}${jusque}.</span>`;
  }

  return `<div class="field">
    <label>${esc(field.label)}</label>
    <div class="session-box">
      ${etat}
      <div class="session-actions">
        <button type="button" class="btn-mini" ${reconnectAttributes(connector)}>
          Se reconnecter
        </button>
      </div>
    </div>${help}
  </div>`;
}

/**
 * « Se reconnecter » : le même geste que le bouton principal d'une fiche non
 * connectée, offert depuis une fiche qui l'est déjà.
 *
 * Par navigateur, il rouvre la fenêtre ; par mot de passe, il repasse la fiche
 * en saisie. Grisé quand un navigateur tourne déjà sur ce serveur — un seul à
 * la fois — et jamais sans son explication (voir `connectPrimaryNote`).
 */
function reconnectAttributes(connector) {
  if (!connector.remoteLogin?.url) {
    return `onclick="reconfigureConnector('${esc(connector.id)}')"`;
  }
  const caps = rb().caps || { available: false, reason: '' };
  if (!caps.available || caps.busy) return 'disabled';
  return `onclick="openRemoteLogin('${esc(connector.id)}')"`;
}

/**
 * Free, Amazon et d'autres n'admettent qu'une session ouverte à la fois.
 *
 * C'est la cause la plus probable d'une session qui expire avant terme, et
 * elle n'a rien d'évident : d'où cet avertissement, affiché avant le clic et
 * répété dans la modale.
 */
const AVERTISSEMENT_SESSION_UNIQUE =
  'Free, Amazon et d\'autres n\'autorisent qu\'une session active à la fois. Vous '
  + 'connecter ici déconnectera peut-être votre navigateur habituel, et vous '
  + 'reconnecter ailleurs invalidera cette session.';

/**
 * Champ à choix multiple alimenté par la découverte.
 *
 * Tant que rien n'a été découvert, il n'y a pas d'options à afficher : on le
 * dit, plutôt que de montrer une liste vide qui laisserait croire à un compte
 * sans ligne. `data-ready="0"` fait que la clé n'est PAS envoyée à
 * l'enregistrement — sinon une sélection vide écraserait celle déjà en base.
 */
function multiselectField(connector, field, help) {
  const known = connector.configSummary?.discoveries?.[field.key] || null;
  const items = known?.items || [];
  const selection = known?.selection;

  if (!items.length) {
    return `<div class="field">
      <label>${esc(field.label)}</label>
      <div class="multi-box empty" data-key="${esc(field.key)}" data-field-type="multiselect" data-ready="0">
        La liste sera établie à la connexion : crabe se connecte, relève ce que porte
        votre compte, et vous laisse choisir.
      </div>${help}
    </div>`;
  }

  if (field.toutCocher) {
    // Lot 93 : le choix se garde par son propre bouton — la fiche connectée
    // n'a pas d'autre « Enregistrer » à portée —, et la liste se relit chez le
    // fournisseur avec des mots de tous les jours.
    return `<div class="field">
    <label>${esc(field.label)}</label>
    ${multiselectBox(field, items, selection)}
    <div class="session-actions">
      <button type="button" class="btn-mini" onclick="saveConnectorOnly()">Enregistrer mon choix</button>
      <button type="button" class="btn-mini" onclick="rediscover()">Mettre à jour la liste</button>
    </div>${help}
  </div>`;
  }

  return `<div class="field">
    <label>${esc(field.label)}</label>
    ${multiselectBox(field, items, selection)}
    <div class="session-actions">
      <button type="button" class="btn-mini" onclick="rediscover()">Relancer la découverte</button>
    </div>${help}
  </div>`;
}

/**
 * Les cases à cocher elles-mêmes — partagées avec l'écran de sélection.
 *
 * ─── Ce qui identifie une ligne, et ce qui la complète ───────────────────────
 *
 * Jusqu'au lot 8, le nom du titulaire était en gros et le numéro en petit
 * dessous. C'est l'inverse qu'il faut : quatre lignes d'un même compte portent
 * le même nom — « Camille Dupont », quatre fois — et rien ne les distingue
 * alors les unes des autres. Le numéro, lui, ne désigne qu'une ligne.
 *
 *   0628000000                    principale
 *   Camille Dupont · 12 factures
 *
 * L'identifiant en évidence, le reste en dessous et en retrait. La règle vaut
 * pour tout élément découvert, quel que soit le connecteur : c'est toujours
 * l'identifiant qui distingue, jamais le libellé.
 *
 * ─── Le titre en évidence, plus l'identifiant (lot 97) ──────────────────────
 *
 * Ce qui distingue n'a plus à être l'identifiant entier : le TITRE servi par
 * le serveur (`titre`) le fait sans le montrer — « Camille (…4325) » et
 * « Camille (…7781) » pour deux lignes d'un même titulaire, la règle de
 * « Mes documents ». Et la case ne porte plus l'identifiant dans sa valeur :
 * elle porte son RANG dans la liste, que `readModalFields` retraduit à
 * l'enregistrement (`elementsDesListes`). Ce qui est enregistré ne change pas.
 */
function multiselectBox(field, items, selection) {
  if (field.toutCocher) return multiselectBoxToutCocher(field, items, selection);
  elementsDesListes.set(field.key, items);
  const retenu = (item) => (Array.isArray(selection) ? selection.includes(item.id) : item.preselected);
  // Le nom est dans le titre : dessous, seulement ce qui le complète.
  const complement = (item) => [item.detail]
    .filter(Boolean)
    .map(esc)
    .join(' · ');

  return `<div class="multi-box" data-key="${esc(field.key)}" data-field-type="multiselect" data-ready="1">
    ${items
      .map(
        (item, rang) => `<label class="multi-item">
      <input type="checkbox" value="${rang}"${retenu(item) ? ' checked' : ''}>
      <span class="multi-text">
        <span class="multi-head">
          <span class="multi-label">${esc(titreDElement(item, rang))}</span>
          ${item.badge ? `<span class="badge-pill ${badgeTone(item.badge)}">${esc(item.badge)}</span>` : ''}
        </span>
        ${complement(item) ? `<span class="multi-sub">${complement(item)}</span>` : ''}
      </span>
    </label>`
      )
      .join('')}
  </div>`;
}

/**
 * Les cases d'un choix « tout cocher » (lot 93, Gandi).
 *
 * ─── Le nom d'abord, et une case pour tout ──────────────────────────────────
 *
 * L'identifiant d'une organisation Gandi est une suite opaque : c'est le NOM
 * que l'utilisateur reconnaît, il passe donc en évidence. L'identifiant ne
 * sort que si deux organisations portent le même nom, pour les distinguer.
 * Pas de pastille « principale » / « secondaire » : l'ordre de la liste ne dit
 * rien d'une organisation.
 *
 * ─── « Toutes » n'est pas « les trois d'aujourd'hui » ───────────────────────
 *
 * La première case coche ou décoche tout ; elle se coche d'elle-même quand
 * chaque organisation l'est, et passe à moitié (`indeterminate`, « mixte »
 * pour un lecteur d'écran) quand certaines seulement le sont. Cochée, elle
 * s'enregistre « toutes » : une organisation ouverte plus tard sera récupérée
 * sans rien demander. Un choix précis, lui, reste précis. Sans sélection
 * enregistrée (`selection` absente), c'est « toutes ».
 *
 * Des cases natives dans leurs `label` : Tab et Espace suffisent au clavier.
 */
function multiselectBoxToutCocher(field, items, selection) {
  const toutes = !Array.isArray(selection);
  const retenu = (item) => toutes || selection.includes(item.id);
  const unite = field.unit || 'élément';
  const tou = field.unitFeminine ? 'Toutes' : 'Tous';
  const lesNouvelles = field.unitFeminine ? 'celles qui s\'ajouteront' : 'ceux qui s\'ajouteront';
  // Deux organisations du même nom se distinguaient par « identifiant <UUID> » :
  // le titre du serveur les distingue désormais (« Nom (…5678) », lot 97).
  const complement = (item) => [item.detail]
    .filter(Boolean)
    .map(esc)
    .join(' · ');
  const toutCoche = items.length > 0 && items.every(retenu);
  elementsDesListes.set(field.key, items);

  return `<div class="multi-box multi-tout" data-key="${esc(field.key)}" data-field-type="multiselect" data-ready="1" data-tout-cocher="1">
    <label class="multi-item multi-all">
      <input type="checkbox" data-tout="1" onchange="basculerToutCocher(this)"${toutCoche ? ' checked' : ''}>
      <span class="multi-text">
        <span class="multi-head"><span class="multi-label">${esc(`${tou} mes ${unite}s`)}</span></span>
        <span class="multi-sub">y compris ${esc(lesNouvelles)} plus tard</span>
      </span>
    </label>
    <div role="group" aria-label="${esc(field.label)}">
    ${items
      .map(
        (item, rang) => `<label class="multi-item">
      <input type="checkbox" value="${rang}" onchange="majToutCocher(this)"${retenu(item) ? ' checked' : ''}>
      <span class="multi-text">
        <span class="multi-head"><span class="multi-label">${esc(titreDElement(item, rang))}</span></span>
        ${complement(item) ? `<span class="multi-sub">${complement(item)}</span>` : ''}
      </span>
    </label>`
      )
      .join('')}
    </div>
  </div>`;
}

/**
 * Les éléments de chaque liste à cocher, dans l'ordre affiché (lot 97).
 *
 * Posés par `multiselectBox` au moment même où il écrit les cases, relus par
 * `readModalFields` : une case porte son rang, ce tableau dit quel élément il
 * désigne. Une seule fiche est ouverte à la fois, et la liste se réécrit à
 * chaque affichage — la correspondance ne peut pas vieillir sous une case.
 */
const elementsDesListes = new Map();

/** Le texte d'un élément découvert : son titre, jamais son identifiant. */
function titreDElement(item, rang) {
  if (item?.titre) return item.titre;
  const nom = String(item?.label ?? '').trim();
  return nom && nom !== String(item?.id ?? '') ? nom : `Élément ${rang + 1}`;
}

/** L'identifiant que désigne une case, d'après son rang ; `null` s'il n'existe plus. */
function identifiantDeCase(cle, valeur) {
  const item = (elementsDesListes.get(cle) || [])[Number(valeur)];
  return item ? String(item.id) : null;
}

/** La case « toutes » coche ou décoche chaque élément. */
function basculerToutCocher(maitre) {
  const boite = maitre?.closest?.('.multi-box');
  if (!boite) return;
  for (const c of boite.querySelectorAll('input[type="checkbox"]:not([data-tout])')) c.checked = maitre.checked;
  maitre.indeterminate = false;
}

/** Une case d'élément change : la case « toutes » suit. */
function majToutCocher(caseElement) {
  synchroniserToutCocher(caseElement?.closest?.('.multi-box'));
}

/** La case « toutes » : cochée si tout l'est, à moitié si une partie l'est. */
function synchroniserToutCocher(boite) {
  const maitre = boite?.querySelector?.('input[data-tout="1"]');
  if (!maitre) return;
  const cases = [...boite.querySelectorAll('input[type="checkbox"]:not([data-tout])')];
  const cochees = cases.filter((c) => c.checked).length;
  maitre.checked = cases.length > 0 && cochees === cases.length;
  maitre.indeterminate = cochees > 0 && cochees < cases.length;
}

/**
 * L'état « à moitié » ne s'écrit pas en HTML : il se pose après l'affichage.
 * Sans liste « tout cocher » dans la page, ne fait rien.
 */
function initialiserToutCocher(racine) {
  for (const boite of (racine || document).querySelectorAll('.multi-box[data-tout-cocher="1"]')) {
    synchroniserToutCocher(boite);
  }
}

/**
 * Profondeur d'historique — quatre choix, et une seule décision.
 *
 * ─── Pourquoi ce réglage existe ──────────────────────────────────────────────
 *
 * Amazon expose quinze années de commandes. Les parcourir toutes prend une
 * demi-heure et sollicite lourdement le site : ça vaut le coup une fois, pas
 * tous les jours. Le réglage est **générique** — tout connecteur qui déclare un
 * champ de type `history` l'obtient, avec les mêmes mots.
 *
 * ─── Les libellés viennent du serveur ────────────────────────────────────────
 *
 * `field.choices` est envoyé par `connectors/history.js`. Ce sont les mots qui
 * engagent le comportement du serveur : les réécrire ici les ferait diverger le
 * jour où l'un des deux change.
 *
 * ─── « Les [ 2 ▾ ] dernières années » ────────────────────────────────────────
 *
 * Le sélecteur de nombre vit DANS son libellé, à sa place dans la phrase.
 * Bouger la liste déroulante hors de la ligne obligerait à lire deux endroits
 * pour comprendre un seul choix.
 */
function historyField(connector, field, help) {
  const courant = historyValue(connector, field);
  const choix = field.choices || [];
  const bornes = field.yearRange || { min: 1, max: 15 };

  const annees = [];
  for (let n = bornes.min; n <= bornes.max; n++) {
    annees.push(`<option value="${n}"${n === courant.annees ? ' selected' : ''}>${n}</option>`);
  }

  const ligne = (c) => {
    const selectionne = c.mode === courant.mode ? ' checked' : '';
    const libelle = c.mode === 'dernieres'
      ? esc(c.label).replace(
          '{n}',
          `<select class="history-years" data-years="1"
                   onchange="onHistoryYears('${esc(field.key)}')">${annees.join('')}</select>`
        )
      : esc(c.label);
    return `<label class="history-item">
      <input type="radio" name="history-${esc(field.key)}" value="${esc(c.mode)}"${selectionne}>
      <span class="history-text">${libelle}</span>
      ${c.note ? `<span class="history-note">${esc(c.note)}</span>` : ''}
    </label>`;
  };

  // Enregistrer CE réglage, sans relancer une récupération.
  //
  // Le bouton principal de la fiche enregistre, teste la connexion et récupère
  // dans la foulée. Changer l'historique — « toutes les années » vers « depuis
  // la dernière » — n'appelle rien de tout ça : c'est un réglage, pas une
  // reconfiguration.
  const enregistrer = `<button type="button" class="btn-ghost history-save"
      onclick="saveConnectorOnly()">Enregistrer</button>`;

  return `<div class="field">
    <label>${esc(field.label)}</label>
    <div class="history-box" data-key="${esc(field.key)}" data-field-type="history">
      ${choix.map(ligne).join('')}
    </div>${help}
    ${enregistrer}
  </div>`;
}

/**
 * Enregistre la configuration, et RIEN d'autre.
 *
 * Pas de test de connexion, pas d'ouverture de fenêtre, pas de récupération :
 * c'est tout l'intérêt de ce bouton. La fiche se ferme, et la liste est
 * rechargée pour que le réglage s'affiche à jour.
 *
 * ⚠ Le champ de SESSION n'est jamais soumis : il est rempli par la capture du
 * navigateur distant, et l'envoyer vide écraserait une connexion valable.
 */
async function saveConnectorOnly() {
  const id = state.currentConnectorId;
  const connector = state.connectors.find((c) => c.id === id);
  const champs = document.querySelectorAll('#modal-fields [data-key]');
  const box = $('modal-test-result');
  if (!connector || !champs.length) return;

  const config = readModalFields();
  for (const el of champs) {
    if (el.dataset.fieldType === 'session') delete config[el.dataset.key];
  }

  if (box) {
    box.className = 'test-result show loading';
    box.textContent = 'Enregistrement…';
  }

  try {
    if (!connector.installed) await api(`/connectors/${id}/install`, { method: 'POST' });
    await api(`/connectors/${id}/config`, { method: 'PUT', body: { config } });
    closeModal();
    await loadConnectors();
    showToast('Configuration enregistrée.');
  } catch (err) {
    if (box) {
      box.className = 'test-result show fail';
      box.textContent = err?.message || "La configuration n'a pas pu être enregistrée.";
    }
  }
}

/** Le choix enregistré pour ce compte, ou le défaut du champ. */
function historyValue(connector, field) {
  const brut = connector.configSummary?.settings?.[field.key] || field.default || 'depuis';
  const [mode, n] = String(brut).split(':');
  const annees = Number.parseInt(n, 10);
  return { mode, annees: Number.isFinite(annees) ? annees : 2 };
}

/**
 * Changer le nombre d'années revient à choisir cette ligne.
 *
 * Sans ça, on peut régler « 5 » en laissant coché « Année en cours seulement »
 * et repartir en croyant avoir demandé cinq ans.
 */
function onHistoryYears(key) {
  const boite = document.querySelector(`[data-key="${key}"][data-field-type="history"]`);
  const radio = boite?.querySelector('input[type="radio"][value="dernieres"]');
  if (radio) radio.checked = true;
}

/**
 * Couleur de pastille d'un badge de découverte.
 *
 * Deux mots, deux couleurs : le principal se voit, le reste s'efface. Le badge
 * vient de l'index de découverte (server/connectors/discovery.js) et ne peut
 * donc valoir que « principale » ou « secondaire » — une découverte enregistrée
 * avant le lot 9 peut encore porter « résiliée », qui tombe du bon côté.
 */
function badgeTone(badge) {
  return /principal/i.test(String(badge || '')) ? 'green' : 'gray';
}

function closeModal() {
  $('modal-overlay').classList.remove('show');
  $('info-config-overlay')?.classList?.remove?.('show');
  showDiscoveryStep(false);
  state.discovery = null;
  state.modalEdit = false;
}

/**
 * Valeurs saisies dans le formulaire.
 *
 * Trois formes selon le type de champ : une chaîne, le contenu d'un fichier de
 * session, ou un tableau d'identifiants cochés. Un champ à choix multiple qui
 * n'a pas encore d'options n'est PAS envoyé — une sélection vide effacerait
 * celle déjà enregistrée.
 */
function readModalFields() {
  const config = {};
  for (const el of document.querySelectorAll('#modal-fields [data-key]')) {
    if (el.dataset.fieldType === 'history') {
      const choisi = el.querySelector('input[type="radio"]:checked');
      const mode = choisi ? choisi.value : 'depuis';
      const annees = el.querySelector('.history-years')?.value || '';
      config[el.dataset.key] = mode === 'dernieres' ? `dernieres:${annees}` : mode;
      continue;
    }

    if (el.dataset.fieldType === 'multiselect') {
      if (el.dataset.ready !== '1') continue;
      // « Tout cocher » (lot 93) : la case « toutes » cochée s'enregistre
      // « toutes » — les organisations à venir comprises —, sinon le choix
      // précis, sans la case « toutes » elle-même.
      if (el.dataset.toutCocher === '1') {
        const maitre = el.querySelector('input[data-tout="1"]');
        config[el.dataset.key] = maitre?.checked && !maitre.indeterminate
          ? 'toutes'
          : [...el.querySelectorAll('input[type="checkbox"]:not([data-tout])')]
            .filter((box) => box.checked)
            .map((box) => identifiantDeCase(el.dataset.key, box.value))
            .filter((id) => id !== null);
        continue;
      }
      // Une case porte son rang (lot 97) : l'identifiant enregistré, lui, ne
      // change pas.
      config[el.dataset.key] = [...el.querySelectorAll('input[type="checkbox"]')]
        .filter((box) => box.checked)
        .map((box) => identifiantDeCase(el.dataset.key, box.value))
        .filter((id) => id !== null);
      continue;
    }
    config[el.dataset.key] = el.value;
  }
  return config;
}

/**
 * Enregistrer d'abord, ouvrir ensuite — connecteurs à navigateur distant.
 *
 * `openRemoteLogin` n'appelle QUE la route d'ouverture. Rien de ce qui a été
 * saisi sur la fiche n'est écrit en base. Sur L'Atelier du Portable, dont le
 * manifeste déclare `email` et `motDePasse` à côté du champ de session,
 * l'identifiant tapé disparaissait donc à chaque fermeture — et le bouton
 * « Saisir mes identifiants » de la fenêtre restait grisé sur « Aucun
 * identifiant enregistré pour ce service », alors que l'utilisateur venait
 * précisément de le renseigner.
 *
 * Le chemin d'enregistrement n'est pas réinventé : c'est celui de
 * `saveConnector`, installation comprise.
 *
 * ⚠ La configuration n'est envoyée que si la fiche est réellement ouverte sur
 * CE connecteur et qu'elle porte des champs. `readModalFields()` lit
 * `#modal-fields` : hors de la fiche, il rend un objet vide, dont l'envoi
 * EFFACERAIT la configuration au lieu de l'enregistrer. Les appels venus
 * d'ailleurs — la liste des erreurs, par exemple — passent donc toujours
 * directement par `openRemoteLogin`.
 */
async function enregistrerPuisOuvrirConnexion(connectorId) {
  const connector = state.connectors.find((c) => c.id === connectorId);
  const champs = document.querySelectorAll('#modal-fields [data-key]');
  const surLaFiche = state.currentConnectorId === connectorId && champs.length > 0;

  if (connector && surLaFiche) {
    const config = readModalFields();
    // Le champ de session est rempli par la CAPTURE, jamais par la fiche : le
    // renvoyer vide écraserait une connexion encore valable.
    for (const el of champs) {
      if (el.dataset.fieldType === 'session') delete config[el.dataset.key];
    }

    if (Object.keys(config).length) {
      try {
        if (!connector.installed) {
          await api(`/connectors/${connectorId}/install`, { method: 'POST' });
        }
        await api(`/connectors/${connectorId}/config`, { method: 'PUT', body: { config } });
      } catch (err) {
        // On n'ouvre pas la fenêtre sur une configuration qu'on n'a pas pu
        // enregistrer : l'utilisateur se connecterait pour rien.
        const box = $('modal-test-result');
        if (box) {
          box.className = 'test-result show fail';
          box.textContent = err?.message
            || "La configuration n'a pas pu être enregistrée. Réessayez.";
        }
        return;
      }
    }
  }

  await openRemoteLogin(connectorId);
}

/**
 * Enregistre la configuration, puis enchaîne test de connexion et PREMIÈRE
 * RÉCUPÉRATION, sans attendre la planification.
 *
 * En cas de succès, l'utilisateur est renvoyé sur l'accueil : son nouveau
 * connecteur y est visible et ses documents apparaissent dans « Derniers
 * documents ». En cas d'échec, on **reste sur la fiche du connecteur** avec le
 * message de l'échec — le renvoyer vers un accueil qui ne lui montrerait rien
 * ne l'aiderait pas à comprendre ce qui s'est passé.
 */
async function saveConnector() {
  const id = state.currentConnectorId;
  const connector = state.connectors.find((c) => c.id === id);
  const box = $('modal-test-result');
  // Le geste principal vit dans `modal-actions` : c'est lui qu'on grise pendant
  // l'enregistrement, et il peut être absent (fiche rendue autrement).
  const button = document.querySelector('#modal-actions button') || { disabled: false };
  const progress = (message) => {
    box.className = 'test-result show loading';
    box.textContent = message;
  };
  const failure = (message) => {
    box.className = 'test-result show fail';
    box.textContent = message;
  };

  button.disabled = true;
  try {
    progress('Enregistrement de la configuration…');
    if (!connector.installed) await api(`/connectors/${id}/install`, { method: 'POST' });
    await api(`/connectors/${id}/config`, { method: 'PUT', body: { config: readModalFields() } });

    progress('Test de connexion…');
    const test = await api(`/connectors/${id}/test`, { method: 'POST', body: { config: {} } });
    // Le message du serveur est AFFICHÉ TEL QUEL, et rien ne s'y ajoute.
    //
    // Il vient de `connectors/messages-echec.js`, où chaque cause porte déjà
    // l'action qui lui correspond : « corrigez-les » pour des identifiants
    // refusés, « signalez-le » pour une obstruction, « réessayez plus tard »
    // pour un site muet. Y accoler une phrase d'action fixe la rendait fausse
    // quatre fois sur cinq — « Une fenêtre du site empêche la connexion […]
    // — corrigez vos identifiants » accusait un mot de passe que la phrase
    // précédente venait d'innocenter. Même raison qu'au 409 de `runDiscovery`
    // plus bas : un message rédigé pour l'utilisateur ne se préfixe ni ne se
    // suffixe.
    if (!test.ok) return void failure(test.message);

    // Connecteur à découverte : on ne récupère rien avant que l'utilisateur
    // ait choisi. C'est le seul moment où il verra ses lignes résiliées, et
    // Free ne garde que les douze dernières factures.
    if (connector.discovery) return void (await runDiscovery(id, { progress, failure }));

    // Pas de découverte : c'est déjà « c'est fait ». Même écran de fin, même
    // phrase, même retour à l'accueil que pour un connecteur à plusieurs
    // lignes — un seul chemin de sortie.
    await finishDiscovery(id, { progress, failure });
  } catch (err) {
    failure(err.message);
  } finally {
    button.disabled = false;
  }
}

async function uninstallConnector() {
  const id = state.currentConnectorId;
  const connector = state.connectors.find((c) => c.id === id);
  if (!confirm(`Désinstaller ${connector.name} ? Ses identifiants enregistrés seront effacés.`)) return;
  await api(`/connectors/${id}`, { method: 'DELETE' });
  closeModal();
  await renderStore();
  showToast(`${connector.name} désinstallé`);
}

// ---------------------------------------------------------------------------
// Étape de découverte — choisir ce que crabe récupère
//
// Certains comptes portent plusieurs abonnements : quatre lignes chez Free
// Mobile, plusieurs points de livraison chez EDF. La liste n'est connue
// qu'APRÈS connexion, et l'établir prend 20 à 60 secondes — un formulaire qui
// semblerait figé pendant ce temps serait déroutant, d'où l'attente explicite.
// ---------------------------------------------------------------------------

/** Bascule entre la fiche et l'écran de sélection. */
function showDiscoveryStep(on) {
  $('modal-actions').style.display = on ? 'none' : 'flex';
  $('modal-discovery-actions').style.display = on ? 'flex' : 'none';
}

/**
 * Le nom, au pluriel, de ce que le connecteur va chercher : « lignes »,
 * « contrats », « comptes ». Sert à écrire « Recherche de vos lignes… »
 * plutôt que « Recherche en cours… ».
 */
function uniteDecouverte(connector) {
  const champ = (connector?.fields || []).find(
    (f) => f.type === 'multiselect' && (f.source || 'discover') === 'discover'
  );
  return champ?.unit ? `${champ.unit}s` : 'éléments';
}

/**
 * Ce que dit l'écran pendant la recherche.
 *
 * Les seuils collent à la durée réelle : la connexion est déjà acquise quand on
 * arrive ici, la recherche proprement dite prend 20 à 60 secondes chez Free
 * Mobile — un navigateur bascule sur chaque ligne pour compter ses factures.
 */
function etapesDecouverte(connector) {
  const quoi = uniteDecouverte(connector);
  return [
    { apres: 0, texte: 'Connexion réussie.' },
    { apres: 1800, texte: `Recherche de vos ${quoi}…` },
    { apres: 25_000, texte: 'Presque fini…' },
    {
      apres: 75_000,
      texte: 'C\'est plus long que d\'habitude, mais ça avance — encore un instant…',
    },
  ];
}

/**
 * Lance la découverte, puis affiche l'écran de choix — **s'il y a un choix**.
 *
 * Un compte qui ne porte qu'une seule ligne n'a rien à choisir : lui présenter
 * une case à cocher unique, déjà cochée, avec un bouton « Continuer », c'est
 * lui demander de valider une évidence. On enchaîne directement sur la
 * récupération. C'est le cas le plus fréquent, et c'est un écran de moins.
 *
 * Pendant toute la recherche, le bouton « Se connecter » laisse la place à un
 * indicateur de progression : il restait cliquable jusqu'ici, et un
 * utilisateur qui trouvait que « ça ne répond pas » lançait une seconde
 * connexion. Le serveur refuse de toute façon la seconde (voir
 * server/connectors/inflight.js) — mais un bouton qui ne doit pas être cliqué
 * ne doit pas avoir l'air cliquable.
 */
async function runDiscovery(id, { progress, failure }) {
  const connector = state.connectors.find((c) => c.id === id);

  return actionLongue({
    etapes: etapesDecouverte(connector),
    afficher: (texte) => attendreDansFiche(texte),
    executer: async () => {
      try {
        const found = await api(`/connectors/${id}/discover`, { method: 'POST' });
        state.discovery = { connectorId: id, field: found.field, items: found.items || [] };

        if ((found.items || []).length <= 1) {
          await finishDiscovery(id, { progress, failure });
          return true;
        }

        renderDiscovery(found);
        return true;
      } catch (err) {
        // Jamais un écran figé : le message dit ce qui s'est passé, et le
        // bouton dit quoi faire ensuite.
        // Un 409 est un refus RÉDIGÉ POUR L'UTILISATEUR (« une recherche est
        // déjà en cours sur votre compte ») : le préfixer d'un « la recherche a
        // échoué » le rendrait faux. Voir api(), qui conserve le code.
        echecDansFiche(
          err.status === 409
            ? err.message
            : `Connexion réussie, mais la recherche a échoué : ${err.message}`,
          id
        );
        failure(err.message);
        return false;
      }
    },
  });
}

/**
 * Remplace les boutons de la fiche par l'indicateur de progression.
 *
 * Remplacer plutôt que griser : un bouton grisé reste un bouton, et laisse
 * croire qu'on a raté quelque chose. Ici la fiche dit ce qu'elle fait, et il
 * n'y a rien d'autre à faire que d'attendre.
 */
function attendreDansFiche(texte) {
  const zone = $('modal-actions');
  if (!zone) return;
  const ligne = $('attente-texte');
  // Déjà en place : on ne réécrit que le texte, pour ne pas relancer
  // l'animation de la barre à chaque tic.
  if (ligne && zone.dataset.attente === '1') {
    ligne.textContent = texte;
    return;
  }
  zone.dataset.attente = '1';
  zone.style.display = 'flex';
  zone.innerHTML = `<div class="attente" role="status" aria-live="polite">
    <div class="attente-barre"><div class="attente-jauge"></div></div>
    <div class="attente-texte" id="attente-texte">${esc(texte)}</div>
  </div>`;
}

/** Un échec d'action longue : ce qui s'est passé, et un bouton pour réessayer. */
function echecDansFiche(message, connectorId) {
  const zone = $('modal-actions');
  if (!zone) return;
  zone.dataset.attente = '0';
  zone.style.display = 'flex';
  zone.innerHTML = `<div class="attente-echec" role="alert">${esc(message)}</div>
    <button class="btn-remote" onclick="relancerDecouverte('${esc(connectorId)}')">Réessayer</button>
    <button class="btn-ghost" onclick="closeModal()">Fermer</button>`;
}

/** « Réessayer » après un échec de recherche. */
async function relancerDecouverte(id) {
  const box = $('modal-test-result');
  await runDiscovery(id, {
    progress: (message) => {
      box.className = 'test-result show loading';
      box.textContent = message;
    },
    failure: (message) => {
      box.className = 'test-result show fail';
      box.textContent = message;
    },
  });
}

/**
 * Écran de sélection : ce que porte le compte, à cocher.
 *
 * La question est posée dans la langue du fournisseur — « Quelles lignes
 * voulez-vous suivre ? » — parce que « Sélectionnez les éléments découverts »
 * ne veut rien dire pour qui vient chercher ses factures.
 */
function renderDiscovery(found) {
  const items = found.items || [];
  const unite = found.field?.unit || 'élément';

  $('modal-fields').innerHTML = `
    <div class="discovery-head">
      <div class="discovery-title">Quelles ${esc(unite)}s voulez-vous suivre ?</div>
    </div>
    ${found.field.notice ? `<div class="discovery-notice">${esc(found.field.notice)}</div>` : ''}
    ${multiselectBox(found.field, items, found.selection)}`;
  initialiserToutCocher($('modal-fields'));

  $('modal-test-result').className = 'test-result';
  $('modal-test-result').textContent = '';
  showDiscoveryStep(true);
}

/** « Continuer » : la sélection cochée, puis la première récupération. */
async function confirmDiscovery() {
  const id = state.currentConnectorId;
  const box = $('modal-test-result');
  const button = $('modal-discovery-confirm');

  button.disabled = true;
  try {
    await finishDiscovery(id, {
      progress: (message) => {
        box.className = 'test-result show loading';
        box.textContent = message;
      },
      failure: (message) => {
        box.className = 'test-result show fail';
        box.textContent = message;
      },
      selection: readModalFields(),
    });
  } finally {
    button.disabled = false;
  }
}

/**
 * Le dernier écran : « c'est fait ».
 *
 * Enregistre la sélection (ou l'absence de choix quand il n'y en avait qu'un),
 * annonce que c'est connecté, lance la première récupération et rend la main à
 * l'accueil. La récupération n'est PAS attendue en silence : le message part
 * avant, parce que quelques dizaines de secondes de fenêtre figée ressemblent
 * à une panne.
 */
async function finishDiscovery(id, { progress, failure, selection = null }) {
  const connector = state.connectors.find((c) => c.id === id);
  const nom = connector ? connector.name : 'Le connecteur';

  try {
    if (selection) {
      progress('Enregistrement de votre choix…');
      await api(`/connectors/${id}/config`, { method: 'PUT', body: { config: selection } });
    }

    closeModal();
    showToast(`${nom} est connecté, récupération de vos factures en cours…`);
    showView('home');

    const run = await api(`/connectors/${id}/run`, { method: 'POST' });
    await loadConnectors();
    await renderHome().catch(() => {});
    showToast(run.ok ? `${nom} — ${run.message}` : `${nom} : ${run.message}`);
    return run.ok;
  } catch (err) {
    failure(err.message);
    return false;
  }
}

/** Retour à la fiche, sans rien enregistrer de plus. */
function cancelDiscovery() {
  state.discovery = null;
  openModal(state.currentConnectorId, { edit: true });
}

// ---------------------------------------------------------------------------
// Connexion par navigateur distant
//
// crabe ouvre un vrai Chromium SUR SON SERVEUR, sur un écran X en mémoire, et
// nous l'affiche ici par noVNC. L'utilisateur s'y connecte comme sur le site ;
// dès que le marqueur du connecteur apparaît, le serveur photographie la
// session, la chiffre, et éteint tout.
//
// Cette moitié-ci ne fait donc que trois choses : brancher l'écran, montrer le
// temps qui reste, et interroger l'état. Toute la logique — détection,
// enregistrement, extinction — vit côté serveur (server/remote-browser.js), là
// où elle survit à un onglet fermé.
// ---------------------------------------------------------------------------

/**
 * Raccourci de lecture sur `state.remoteLogin` — l'état du flux en cours.
 * Un seul à la fois, exactement comme côté serveur.
 */
function rb() {
  return state.remoteLogin;
}

/**
 * Les adresses de la session en cours (lot 34).
 *
 * La MÊME modale sert deux parcours : la connexion d'un connecteur
 * (`/connectors/:id/remote-login`) et l'autorisation d'un espace de stockage
 * (`/destinations/:id/autorisation`). Tout ce qui parle au serveur passe par
 * ici — un seul endroit à changer, aucun risque qu'un bouton vise l'ancien
 * parcours pendant que le reste vise le nouveau.
 */
function rbBase() {
  if (rb().base) return rb().base;
  return rb().connectorId ? `/connectors/${rb().connectorId}/remote-login` : null;
}

/** Le client noVNC, chargé à la demande depuis le paquet système. */
async function loadNovnc() {
  const module = await import('/novnc/core/rfb.js');
  return module.default || module.RFB;
}

/**
 * Ce que dit le voile pendant que le serveur monte la fenêtre.
 *
 * Un rond qui tourne indéfiniment ne dit pas si ça avance ou si c'est bloqué.
 * Les étapes ci-dessous durent réellement ce qui est annoncé : Xvfb et
 * Chromium démarrent en quelques secondes, la page du fournisseur met le reste.
 * Le dernier message est volontairement rassurant plutôt que muet — passé
 * vingt secondes, ce n'est pas encore un échec, mais ça mérite d'être dit.
 */
const RB_ETAPES = [
  { apres: 0, texte: 'Ouverture du navigateur…' },
  { apres: 4000, texte: 'Chargement du site…' },
  { apres: 20000, texte: 'Le site met du temps à répondre — encore un instant…' },
];

/** Fait avancer le voile d'étape en étape tant que le serveur n'a pas répondu. */
function startRemoteStages() {
  stopRemoteStages();
  const debut = Date.now();
  showRemoteVeil(RB_ETAPES[0].texte);
  rb().stages = setInterval(() => {
    const ecoule = Date.now() - debut;
    const etape = [...RB_ETAPES].reverse().find((e) => ecoule >= e.apres);
    if (etape) showRemoteVeil(etape.texte);
  }, 1000);
}

function stopRemoteStages() {
  if (rb().stages) clearInterval(rb().stages);
  rb().stages = null;
}

/**
 * Ouvre la modale et lance la session de connexion.
 *
 * L'ordre compte : la modale s'affiche AVANT que le serveur n'ait fini de
 * lancer Xvfb et Chromium (cinq à dix secondes), avec son voile d'attente.
 * Lancer d'abord et n'afficher qu'ensuite donnerait un bouton qui ne fait rien
 * pendant dix secondes.
 */
async function openRemoteLogin(connectorId) {
  const connector = state.connectors.find((c) => c.id === connectorId);
  if (!connector) return;

  rb().connectorId = connectorId;
  rb().mode = 'connector';
  rb().base = `/connectors/${connectorId}/remote-login`;
  // Symétrique d'openAutorisationStockage, qui nettoie `connectorId` : un
  // reste de parcours stockage (fenêtre en échec jamais refermée) ne doit pas
  // cohabiter avec le parcours connecteur — trois fonctions décident sur ces
  // champs (collage, relance, bouton « Réessayer »), un état mixte les
  // ferait viser le mauvais parcours (revue du lot 35).
  rb().stockageId = null;
  rb().stockageInfos = null;
  $('rb-fill').style.display = '';
  applyLogo($('rb-logo'), connector);
  $('rb-name').textContent = `Se connecter à ${connector.name}`;
  $('rb-state').textContent = 'Préparation…';
  // UN SEUL bandeau (lot 14, §7.4) : il y en avait deux, qui disaient la même
  // chose en des termes à peine différents. Celui-ci porte l'information
  // utile — la fenêtre se ferme seule, la connexion vaut environ un an — et le
  // `hint` du manifeste quand il ajoute quelque chose de propre au service.
  poserBandeauConnexion(bandeauConnexion(connector));
  $('rb-result').className = 'test-result';
  $('rb-result').textContent = '';
  // « Fermer / Abandonner » est disponible dès l'ouverture et à tout moment
  // (lot 48) : la fenêtre doit toujours savoir renoncer — le soir du
  // 22/08/2026, une session Boulanger bloquée a tenu l'affichage dix minutes.
  $('rb-cancel').textContent = 'Fermer / Abandonner';
  $('rb-retry').style.display = 'none';
  $('rb-save-row').style.display = 'none';
  $('rb-renoncer-row').style.display = 'none';
  resetRemotePaste();
  resetRemoteFill();
  startRemoteStages();
  $('rb-overlay').classList.add('show', 'rb-open');

  try {
    const view = await api(`/connectors/${connectorId}/remote-login`, { method: 'POST' });
    stopRemoteStages();
    rb().view = view;
    applyRemoteView(view);
    await attachRemoteScreen(view);
    startRemotePolling();
  } catch (err) {
    stopRemoteStages();
    failRemoteLogin(err);
  }
}

/** « Réessayer » après un échec d'ouverture : on relance le même parcours. */
async function retryRemoteLogin() {
  // La session précédente n'a peut-être rien laissé, mais si elle a laissé
  // quelque chose, la relance échouerait sur le verrou d'unicité.
  if (rb().mode === 'stockage') {
    const id = rb().stockageId;
    const infos = rb().stockageInfos;
    if (!id) return void closeRemoteLogin();
    await api(`/admin/destinations/${id}/autorisation`, { method: 'DELETE' }).catch(() => {});
    return void openAutorisationStockage(id, infos || {});
  }
  // 1.0.0 — le relevé d'un site repart sur la même adresse.
  if (rb().mode === 'releve') {
    // Une coupure passagère n'a pas éteint le relevé (échec non fatal : sa vue
    // est restée) : on le reprend avec un jeton neuf, on ne l'efface pas.
    if (rb().view && !rb().view.done) return void reprendreReleve(rb().view);
    const demande = rb().releveDemande;
    if (!demande) return void closeRemoteLogin();
    // Un second clic pendant que le premier part ne relance rien.
    if (rb().releveEnRelance) return;
    rb().releveEnRelance = true;
    $('rb-retry').style.display = 'none';
    try {
      await api('/releves/fenetre', { method: 'DELETE' }).catch(() => {});
      await openReleveFenetre(demande);
    } finally {
      rb().releveEnRelance = false;
    }
    return;
  }
  const id = rb().connectorId;
  if (!id) return void closeRemoteLogin();
  await api(`/connectors/${id}/remote-login`, { method: 'DELETE' }).catch(() => {});
  await openRemoteLogin(id);
}

/**
 * « Se connecter à <service> » depuis l'écran Stockage (lot 34).
 *
 * Même fenêtre, même flux noVNC, autre serveur de vérité : c'est
 * `rclone authorize`, lancé par crabe, qui conclut — pas une capture de
 * session. L'utilisateur s'identifie chez le fournisseur et autorise ;
 * le jeton file de la commande à la configuration chiffrée sans jamais
 * passer par cet écran.
 *
 * @param {string} destId
 * @param {{nom?: string, color?: string, letters?: string}} infos l'habillage
 *   de la carte (admin.js les tient de la liste des destinations)
 */
async function openAutorisationStockage(destId, infos = {}) {
  rb().mode = 'stockage';
  rb().stockageId = destId;
  rb().stockageInfos = infos;
  rb().connectorId = null;
  rb().base = `/admin/destinations/${destId}/autorisation`;

  const nom = infos.nom || 'votre espace de stockage';
  applyLogo($('rb-logo'), { color: infos.color || 'var(--teal)', letters: infos.letters || '' });
  $('rb-name').textContent = `Se connecter à ${nom}`;
  $('rb-state').textContent = 'Préparation…';
  poserBandeauConnexion(`Connectez-vous à ${nom} dans cette fenêtre, puis autorisez `
    + 'l\'accès. La fenêtre se fermera toute seule — la clé d\'accès est rangée chiffrée, '
    + 'elle ne s\'affiche jamais.');
  $('rb-result').className = 'test-result';
  $('rb-result').textContent = '';
  $('rb-cancel').textContent = 'Fermer / Abandonner';
  $('rb-retry').style.display = 'none';
  $('rb-save-row').style.display = 'none';
  $('rb-renoncer-row').style.display = 'none';
  // « Saisir mes identifiants » n'existe pas ici : crabe ne connaît pas le mot
  // de passe du fournisseur de stockage, et n'a pas à le connaître.
  $('rb-fill').style.display = 'none';
  $('rb-fill-note').textContent = '';
  resetRemotePaste();
  startRemoteStages();
  $('rb-overlay').classList.add('show', 'rb-open');

  try {
    const view = await api(rb().base, { method: 'POST' });
    stopRemoteStages();
    rb().view = view;
    if (view.hint) $('rb-banner').textContent = view.hint;
    applyRemoteView(view);
    await attachRemoteScreen(view);
    startRemotePolling();
  } catch (err) {
    stopRemoteStages();
    failRemoteLogin(err);
  }
}

/** Voile d'attente par-dessus l'écran : démarrage, enregistrement, échec. */
function showRemoteVeil(texte, { echec = false } = {}) {
  $('rb-veil-text').textContent = texte;
  $('rb-veil').className = echec ? 'rb-veil echec' : 'rb-veil';
}

function hideRemoteVeil() {
  // 1.0.0 : le voile « Enregistrement du relevé… » tient jusqu'à la réponse de
  // « Terminer » — un relevé d'état arrivé entre-temps ne le lève pas.
  if (rb().releveFin) return;
  $('rb-veil').className = 'rb-veil hidden';
}

/**
 * Branche l'écran distant.
 *
 * Le flux passe par crabe, jamais en direct : `streamPath` pointe sur le
 * relais, qui vérifie la session applicative et consomme le jeton avant
 * d'ouvrir quoi que ce soit vers websockify. Le jeton est à usage unique — une
 * reconnexion en redemande un (voir `reattachRemoteScreen`).
 */
async function attachRemoteScreen(view) {
  brancherActiviteFenetre();
  const RFB = await loadNovnc();
  const protocole = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${protocole}://${location.host}${view.streamPath}`
    + `?token=${encodeURIComponent(view.token)}`
    + `&connector=${encodeURIComponent(view.connectorId)}`;

  const rfb = new RFB($('rb-screen'), url, {
    credentials: { password: view.vncPassword || '' },
  });
  // L'écran distant fait 1280×800 ; la boîte qui le porte a exactement le même
  // rapport (voir .rb-screen) : la mise à l'échelle la remplit au pixel près,
  // sans bande noire ni rognage.
  rfb.scaleViewport = true;
  rfb.clipViewport = false;
  rfb.resizeSession = false;
  rfb.focusOnClick = true;

  rfb.addEventListener('connect', () => {
    hideRemoteVeil();
    // Le clavier doit répondre TOUT DE SUITE. Sans ça, on tape son identifiant
    // dans le vide et il faut deviner qu'il fallait d'abord cliquer dans la
    // fenêtre — personne ne devine ça.
    try {
      rfb.focus();
    } catch {
      /* selon la version de noVNC, le focus vient déjà du clic */
    }
  });
  rfb.addEventListener('disconnect', () => {
    // 1.0.0 : un flux déjà remplacé (une reprise en a branché un autre) ne rebranche rien.
    if (rb().rfb && rb().rfb !== rfb) return;
    // Le serveur ferme le navigateur dès la connexion détectée : une
    // déconnexion pendant « saving » est normale, pas un incident.
    if (rb().view?.state === 'running') {
      showRemoteVeil('Affichage interrompu — tentative de reconnexion…');
      reattachRemoteScreen().catch(() => {});
    }
  });

  // Presse-papiers distant → poste. Sur une instance servie en HTTP simple,
  // `navigator.clipboard` n'existe pas (contexte non sécurisé) : on garde alors
  // le texte sous la main dans le champ de collage, plutôt que de le perdre.
  rfb.addEventListener('clipboard', (event) => {
    const texte = event?.detail?.text;
    if (!texte) return;
    rb().remoteClipboard = texte;
    try {
      navigator.clipboard?.writeText?.(texte)?.catch?.(() => {});
    } catch {
      /* refusé par le navigateur : sans conséquence, on l'a gardé */
    }
  });

  rb().rfb = rfb;
  bindRemoteClipboard();
  bindRemoteKeyboard();
}

/**
 * Le pavé numérique, qui n'arrivait pas jusqu'au site.
 *
 * noVNC convertit bien les touches du pavé — il envoie `XK_KP_0` … `XK_KP_9`.
 * Mais un keysym de pavé ne vaut un chiffre QUE si le verrou numérique est
 * actif sur le serveur X distant, et le `Xvfb` que crabe lance à chaque
 * session démarre verrou éteint : `KP_0` y vaut « Inser », `KP_1` « Fin »,
 * `KP_2` « Bas ». Les frappes arrivaient donc bien, et ne produisaient rien.
 * Un code SMS à six chiffres était intapable au pavé — c'est-à-dire à l'endroit
 * où tout le monde le tape.
 *
 * On intercepte donc le pavé, et lui seul, pour envoyer l'équivalent ordinaire
 * de chaque touche (voir web/keysym.js). Le reste du clavier continue de
 * passer par noVNC, qui s'en acquitte : la connexion Free Mobile aboutit en
 * production, identifiant et mot de passe compris.
 *
 * En capture sur `document` : l'écouteur doit passer AVANT celui que noVNC
 * pose sur sa toile, sinon la touche part deux fois.
 */
function bindRemoteKeyboard() {
  if (bindRemoteKeyboard.done) return;
  bindRemoteKeyboard.done = true;

  document.addEventListener('keydown', (event) => relayerPave(event, true), true);
  // Le relâchement est avalé lui aussi : `sendKey` a déjà envoyé l'appui ET le
  // relâchement, et laisser passer celui-ci ferait relâcher côté serveur une
  // touche que noVNC n'a jamais vue s'enfoncer.
  document.addEventListener('keyup', (event) => relayerPave(event, false), true);
}

/**
 * Cette frappe est-elle destinée à la fenêtre distante ?
 *
 * Le champ « Coller un mot de passe » vit dans la même modale : y saisir des
 * chiffres au pavé doit rester possible. On ne détourne donc rien de ce qui
 * arrive sur un champ de formulaire de crabe.
 */
function fenetreDistanteActive(event) {
  if (!rb().rfb) return false;
  if (!$('rb-overlay').classList.contains('show')) return false;
  const balise = String(event?.target?.tagName || '').toLowerCase();
  return !['input', 'textarea', 'select'].includes(balise);
}

/** Envoie une touche du pavé sous sa forme ordinaire, et coupe court. */
function relayerPave(event, appui) {
  if (!fenetreDistanteActive(event)) return;

  // 1.0.13 : le geste de coller ne part pas à la fenêtre visible (il collerait le
  // presse-papiers du SERVEUR, vide) : le presse-papiers du poste est frappé
  // dans le champ du site (`collerDansLaFenetre`). Appui et relâchement sont
  // avalés tous les deux.
  if (estGesteColler(event)) {
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    if (appui) collerDansLaFenetre();
    return;
  }

  // Une COMBINAISON n'est jamais détournée : Ctrl+A, Ctrl+C, Ctrl+X — et leurs
  // équivalents au pavé — doivent partir avec leur modificateur. Or `sendKey`
  // n'envoie qu'un keysym nu : renvoyer « 4 » à la place de « Ctrl+4 » perdrait
  // le raccourci en silence. noVNC, lui, sait transmettre les modificateurs.
  if (event?.ctrlKey || event?.altKey || event?.metaKey) return;

  const keysym = keysymDuPave(event);
  if (keysym === null) return;

  event.preventDefault?.();
  // `stopImmediatePropagation` et pas `stopPropagation` : noVNC pose son
  // écouteur plus bas dans l'arbre, mais rien ne garantit qu'un jour il ne le
  // posera pas sur le même nœud que nous.
  event.stopImmediatePropagation?.();
  if (!appui) return;

  try {
    rb().rfb.sendKey(keysym, null);
  } catch {
    /* flux tombé entre-temps : la reconnexion s'en charge */
  }
}

/**
 * Dépose un texte dans le presse-papiers de la fenêtre distante (0.2.10).
 *
 * C'est le SERVEUR qui le fait écrire par le Chromium distant
 * (`deposerPressePapiers`) : poussé par noVNC (`clipboardPasteFrom`), le texte
 * arrivait à x11vnc et jamais à Chromium — mesuré le 01/11/2026, Ctrl+V et
 * Maj+Inser collaient un champ vide. Le texte part dans le corps de la
 * requête, jamais dans l'adresse.
 *
 * @returns {Promise<boolean>} vrai si le texte est dans le presse-papiers
 */
async function deposerPressePapiersDistant(texte) {
  const base = rbBase();
  if (!base || !texte) return false;
  try {
    await api(`${base}/presse-papiers`, { method: 'POST', body: { text: String(texte) } });
    return true;
  } catch {
    return false;
  }
}

/**
 * Presse-papiers du poste → navigateur distant, quand le navigateur le permet.
 *
 * Un Ctrl+V dans la fenêtre distante colle le presse-papiers DU SERVEUR, pas
 * celui du poste. On écoute donc le collage local pour déposer le texte de
 * l'autre côté — mais **ce chemin n'est pas fiable** : noVNC annule la frappe
 * sur sa toile, et l'événement `paste` n'arrive alors jamais. C'est pour cela
 * que le champ « Coller un texte » est visible en permanence : lui fonctionne
 * partout, parce qu'il vit dans une page de crabe.
 *
 * 1.0.11 : la lecture automatique du presse-papiers du poste (0.2.10, en HTTPS,
 * à l'entrée de la souris et à la prise de focus) est retirée. Rapport du compte observé
 * du 09/12/2026, depuis que crabe est servi en HTTPS : « ça m'affiche coller
 * mais il est vide », et « il faut de temps en temps cliquer deux fois ».
 * Firefox ne laisse pas lire le presse-papiers en silence : à chaque
 * `navigator.clipboard.readText()`, il pose une bulle « Coller » sous la
 * souris. La cliquer ne colle rien à l'écran (le texte part seulement dans le
 * presse-papiers de la fenêtre) ; cliquer ailleurs ferme la bulle et mange le
 * clic — celui qui visait le bouton du site. Un collage se fait par le champ
 * « Coller un texte », qui frappe dans le site ET remplit le presse-papiers de
 * la fenêtre.
 *
 * Les écouteurs sont posés une seule fois pour la vie de la page ; ils ne font
 * rien tant qu'aucune session n'est ouverte.
 */
function bindRemoteClipboard() {
  if (bindRemoteClipboard.done) return;
  bindRemoteClipboard.done = true;

  document.addEventListener('paste', (event) => {
    if (!rb().rfb) return;
    // Un collage DANS le champ de crabe reste un collage local : le pousser
    // au serveur ne servirait à rien, et le bouton « Envoyer » s'en charge.
    const balise = String(event?.target?.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(balise)) return;

    const texte = event.clipboardData?.getData?.('text');
    if (!texte) return;
    deposerPressePapiersDistant(texte);
  });

  // 1.0.13 : Ctrl+V (ou Maj+Inser) DANS la fenêtre colle le presse-papiers du
  // poste dans le champ du site. Rapport du compte observé du 09/12/2026, après la
  // 1.0.11 : « impossible de coller le mot de passe, à la main ça
  // fonctionne » — la 1.0.11 avait retiré la lecture du presse-papiers à
  // l'entrée de la souris (sa bulle « Coller » avalait un clic), et avec elle
  // le seul chemin qui faisait marcher Ctrl+V. La lecture se fait désormais
  // sur le GESTE de coller, jamais d'elle-même ; le texte est FRAPPÉ dans le
  // champ actif du site (comme « Coller un texte ») au lieu d'attendre dans
  // le presse-papiers de la fenêtre. Le geste est intercepté par l'écouteur
  // du clavier de la fenêtre (`relayerPave`), qui voit passer chaque frappe
  // avant la fenêtre visible.
}

/** Ctrl+V, Cmd+V ou Maj+Inser. */
function estGesteColler(event) {
  const touche = String(event?.key || '').toLowerCase();
  return ((event?.ctrlKey || event?.metaKey) && !event?.altKey && touche === 'v')
    || (event?.shiftKey && touche === 'insert');
}

/**
 * Le geste de coller, dans la fenêtre distante : le presse-papiers du poste
 * est lu (le navigateur peut demander l'autorisation, ou proposer « Coller »
 * — c'est le geste de la personne qui l'a demandé), puis frappé dans le champ
 * actif du site. Sans accès au presse-papiers (crabe servi en HTTP), le champ
 * « Coller un texte » prend la main.
 */
async function collerDansLaFenetre() {
  const note = $('rb-paste-note');
  if (!(window.isSecureContext && navigator.clipboard?.readText)) {
    if (note) note.textContent = 'Ce navigateur ne laisse pas crabe lire votre presse-papiers ici : collez dans ce champ (Ctrl+V), puis « Envoyer ».';
    $('rb-paste-input')?.focus?.();
    return;
  }
  let texte = '';
  try {
    texte = await navigator.clipboard.readText();
  } catch {
    if (note) note.textContent = 'Le navigateur a refusé la lecture du presse-papiers : collez dans ce champ (Ctrl+V), puis « Envoyer ».';
    $('rb-paste-input')?.focus?.();
    return;
  }
  if (!texte) {
    if (note) note.textContent = 'Le presse-papiers est vide : copiez d\'abord le texte, puis Ctrl+V dans la fenêtre.';
    return;
  }
  const frappe = await typeIntoRemote(texte);
  texte = '';
  if (note) {
    note.textContent = frappe.ok
      ? 'Texte collé dans le champ du site.'
      : frappe.error;
  }
}

/** Entrée valide la saisie : personne ne cherche le bouton après avoir collé. */
function onRemotePasteKey(event) {
  if (event?.key !== 'Enter') return;
  event.preventDefault?.();
  pasteIntoRemote();
}

/**
 * Vide le champ et remet sa consigne.
 *
 * Le bloc, lui, reste VISIBLE : c'est la voie principale pour saisir un mot de
 * passe dans la fenêtre distante, pas une option à découvrir.
 */
function resetRemotePaste() {
  const champ = $('rb-paste-input');
  champ.value = '';
  champ.disabled = false;
  $('rb-paste-send').disabled = false;
  $('rb-paste-note').textContent =
    'Cliquez d\'abord dans le champ voulu de la fenêtre ci-dessus. Collez ici '
    + '(Ctrl+V), puis cliquez « Envoyer » pour le saisir dans le site.';
  clearTimeout(pasteIntoRemote.minuteur);
}

/**
 * Saisit le contenu du champ dans le champ actif du navigateur distant.
 *
 * L'ordre compte, et il a changé au lot 10 : la **frappe d'abord**, le
 * presse-papiers distant ensuite et seulement en complément. C'est la frappe
 * qui fonctionne partout — elle ne dépend ni du presse-papiers du poste, ni de
 * la politique du navigateur, ni d'un raccourci que l'utilisateur devrait
 * connaître.
 *
 * Le texte n'est **jamais journalisé** — ni `console`, ni toast, ni requête —
 * et le champ est vidé aussitôt après.
 */
async function pasteIntoRemote() {
  const champ = $('rb-paste-input');
  const bouton = $('rb-paste-send');
  const texte = String(champ.value || '');
  const note = $('rb-paste-note');

  if (!texte) {
    note.textContent = 'Collez d\'abord votre texte dans le champ ci-dessus.';
    return;
  }
  // Le connecteur, pas le flux d'affichage : c'est le SERVEUR qui frappe. Un
  // écran qui n'a pas fini de se brancher ne doit pas empêcher une saisie qui
  // ne passe pas par lui — c'est ce que le lot 12 interdisait sans raison.
  if (!rb().connectorId && !rb().stockageId && rb().mode !== 'releve') {
    note.textContent = 'La fenêtre n\'est pas ouverte.';
    return;
  }

  note.textContent = 'Saisie en cours…';
  bouton.disabled = true;
  champ.disabled = true;

  // 0.2.10 : le serveur dépose aussi le texte dans le presse-papiers de la
  // fenêtre (`frappe.pressePapiers`) — clic droit › Coller ou Ctrl+V pour le
  // remettre dans un autre champ du site.
  const frappe = await typeIntoRemote(texte);

  champ.disabled = false;
  bouton.disabled = false;

  if (!frappe.ok) {
    // Le serveur dit QUOI FAIRE — « cliquez d'abord dans le champ du site » —
    // et pas ce qui a échoué techniquement. On le répète tel quel, et on garde
    // le texte : le refaire coller serait une punition pour un geste manquant.
    note.textContent = frappe.error;
    return;
  }

  // Le texte a fini son voyage : ni dans le champ, ni dans une variable.
  note.textContent = frappe.pressePapiers
    ? 'Texte saisi. Il est aussi dans le presse-papiers de la fenêtre : clic droit › Coller ou Ctrl+V pour le coller dans un autre champ.'
    : 'Texte saisi.';
  clearTimeout(pasteIntoRemote.minuteur);
  pasteIntoRemote.minuteur = setTimeout(() => {
    champ.value = '';
    resetRemotePaste();
  }, frappe.pressePapiers ? 6000 : 2000);
}

/**
 * Frappe un texte dans la fenêtre distante.
 *
 * ─── Deux chemins, et le bon d'abord (lot 12) ────────────────────────────────
 *
 * **Le serveur, d'abord.** `POST …/remote-login/type` fait frapper le texte par
 * Playwright, qui parle directement au navigateur. Ce chemin ne dépend ni de la
 * version de noVNC installée sur le LXC, ni de la table de keysyms du serveur X
 * — un Xvfb frais n'a ni verrou numérique ni disposition complète —, ni du fait
 * que la toile ait bien le focus. Les accents, la ponctuation et les caractères
 * spéciaux d'un mot de passe fort passent tels quels.
 *
 * **Les keysyms, ensuite, et seulement en repli.** C'est le chemin du lot 10 :
 * un keysym X11 par caractère à travers le flux noVNC. Quand il échoue, il
 * échoue SANS RIEN DIRE — les frappes partent, rien n'apparaît, et l'interface
 * annonçait quand même « Saisi dans la fenêtre ». C'est ce silence qui rendait
 * le champ inutilisable en production, pas son absence.
 *
 * La conversion en keysym vit dans web/keysym.js, avec celle du pavé numérique.
 *
 * ─── Ce que le lot 13 change : on ne ment plus sur le résultat ───────────────
 *
 * Jusqu'ici, TOUTE erreur du serveur faisait basculer sur les keysyms, et le
 * chemin par keysyms renvoyait « vrai » du moment que `sendKey` n'avait pas
 * levé — c'est-à-dire quasiment toujours, y compris quand rien n'arrivait à
 * l'écran. L'interface annonçait alors « Saisi dans la fenêtre » sur une
 * saisie qui n'avait pas eu lieu : le pire des comptes rendus, et la raison
 * pour laquelle ce champ était réputé « ne pas fonctionner » depuis trois lots.
 *
 * Désormais : le serveur vérifie que le champ a bien changé et dit ce qui
 * manque, son refus est REPRIS TEL QUEL, et le repli par keysyms n'est tenté
 * que si la route est absente (serveur d'une version antérieure).
 *
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
async function typeIntoRemote(texte) {
  const base = rbBase();
  if (!base) return { ok: false, error: 'La fenêtre n\'est pas ouverte.' };

  try {
    // Le texte part dans le corps de la requête, jamais dans l'URL : une URL
    // se retrouve dans les journaux d'accès, un corps de POST non.
    const reponse = await api(`${base}/type`, {
      method: 'POST',
      body: { text: String(texte) },
    });
    return { ok: true, pressePapiers: !!reponse?.pressePapiers };
  } catch (err) {
    // 404 : la route n'existe pas — serveur d'une version antérieure. C'est le
    // seul cas où le chemin historique a encore un sens.
    if (err.status === 404) {
      const parKeysyms = await typeIntoRemoteParKeysyms(texte);
      return parKeysyms
        ? { ok: true }
        : { ok: false, error: 'La saisie n\'a pas abouti. Réessayez.' };
    }
    // 409 : le serveur sait POURQUOI et l'a écrit pour l'utilisateur.
    return {
      ok: false,
      error: err.message || 'La saisie n\'a pas abouti — réessayez dans un instant.',
    };
  }
}

/**
 * Repli : un keysym X11 par caractère, à travers le flux noVNC.
 *
 * Gardé parce qu'il ne coûte rien et qu'il a déjà servi — mais il n'est plus la
 * voie principale : voir `typeIntoRemote`.
 */
async function typeIntoRemoteParKeysyms(texte) {
  const rfb = rb().rfb;
  if (!rfb) return false;

  for (const caractere of String(texte)) {
    const keysym = keysymPourCaractere(caractere);
    try {
      rfb.sendKey(keysym, null);
    } catch {
      return false;
    }
    // Une frappe instantanée fait perdre des caractères aux formulaires qui
    // écoutent chaque touche (masques de saisie, mesure de force du mot de
    // passe). Huit millisecondes suffisent et restent imperceptibles.
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
  return true;
}

/** Rebranche l'écran avec un jeton neuf, après une coupure. */
async function reattachRemoteScreen() {
  if (!rbBase()) return;
  detachRemoteScreen();
  const fresh = await api(`${rbBase()}/ticket`, { method: 'POST' });
  if (fresh.token) await attachRemoteScreen(fresh);
}

/** Coupe le flux sans toucher à la session côté serveur. */
function detachRemoteScreen() {
  try {
    rb().rfb?.disconnect();
  } catch {
    /* déjà fermé */
  }
  rb().rfb = null;
}

/**
 * Interroge l'état chaque seconde, et fait avancer le compte à rebours.
 *
 * Aucun paramètre : l'adresse vient de `rbBase()`, la seule source qui
 * connaisse le parcours en cours. La fonction acceptait un `connectorId`
 * qu'elle ignorait — un paramètre qui laisse croire que le sondage est propre
 * aux connecteurs est exactement le genre de piste fausse qui a produit les
 * trois fautes du 15/08 (revue du lot 35).
 */
function startRemotePolling() {
  stopRemoteTimers();
  const base = rbBase();
  // 0.2.22 : un relevé à la fois. Sur un réseau lent, les réponses d'une
  // seconde s'empilaient et arrivaient dans le désordre ; et une coupure de
  // réseau d'un instant ne ferme plus la fenêtre — seul un refus du serveur le
  // fait, ou la coupure qui dure.
  let enVol = false;
  let coupures = 0;
  rb().poll = setInterval(async () => {
    if (enVol) return;
    enVol = true;
    try {
      const view = await api(base);
      coupures = 0;
      rb().view = view;
      applyRemoteView(view);
      if (view.done) await finishRemoteLogin(view);
    } catch (err) {
      // 0.2.19 : une session qui disparaît juste après son enregistrement (ou
      // sa vérification) n'est pas une panne : la fenêtre se ferme.
      if (err?.status === 404 && ['saving', 'saved'].includes(rb().view?.state)) {
        return void terminerSansSession();
      }
      if (err?.reseau && ++coupures < 5) return;
      // 404 : la session a disparu côté serveur (redémarrage du service).
      failRemoteLogin(err.message);
    } finally {
      enVol = false;
    }
  }, 1000);
  rb().tick = setInterval(tickRemoteCountdown, 1000);
  tickRemoteCountdown();
}

function stopRemoteTimers() {
  for (const key of ['poll', 'tick']) {
    if (rb()[key]) clearInterval(rb()[key]);
    rb()[key] = null;
  }
}

/**
 * Reporte l'état du serveur à l'écran : phrase d'état, voile, échéance.
 *
 * `remainingMs` est converti en ÉCHÉANCE absolue dès sa réception : le compte
 * à rebours s'affiche à la seconde mais l'état n'arrive qu'à la seconde, et
 * décrémenter un compteur à chaque réponse le ferait sautiller.
 */
function applyRemoteView(view) {
  $('rb-state').textContent = view.detail ? `${view.message} — ${view.detail}` : view.message;
  if (view.state === 'saving') showRemoteVeil('Vérification de la connexion…');
  rb().deadline = Date.now() + (view.remainingMs || 0);

  // Lot 110 — la consigne d'attente : ce qu'il faut afficher pour que crabe
  // confirme la connexion, et la raison quand il refuse d'enregistrer. Le
  // serveur la sert tant que la connexion n'est pas confirmée, plus après.
  const consigne = $('rb-consigne');
  if (consigne) {
    const texte = String(view.consigne || '');
    const raison = String(view.raisonRefus || '');
    consigne.innerHTML = texte
      ? `${esc(texte)}${raison ? `<div class="rb-raison">Connexion non enregistrée : ${esc(raison)}.</div>` : ''}`
      : '';
    consigne.hidden = !texte;
  }

  // §6.3 — un essai a montré que la session n'était pas encore valable. La
  // fenêtre reste ouverte, et « Enregistrer » apparaît : c'est à l'utilisateur
  // de dire quand il a fini. Le contrôle sera refait à l'identique. Lot 110 :
  // « Enregistrer » apparaît aussi avec la consigne, qui y renvoie.
  $('rb-save-row').style.display = view.attenteManuelle || view.consigne ? 'flex' : 'none';

  // Lot 48 — après TROIS vérifications restées sans preuve, l'écran propose
  // explicitement de renoncer. Recliquer « Enregistrer » sans fin était le
  // piège du 22/08/2026 : quatre refus identiques sur Boulanger, puis dix
  // minutes d'attente forcée. Renoncer ferme la fenêtre, libère l'affichage,
  // et n'enregistre rien — on peut revenir plus tard.
  $('rb-renoncer-row').style.display =
    view.attenteManuelle && (view.echecsVerification || 0) >= 3 ? 'flex' : 'none';

  // Le bouton « Saisir mes identifiants » n'est cliquable que s'il y a
  // quelque chose à saisir — et il dit pourquoi quand ce n'est pas le cas.
  const bouton = $('rb-fill');
  if (bouton && rb().connectorId && view.identifiantsDisponibles !== undefined) {
    bouton.disabled = !view.identifiantsDisponibles;
    const auto = view.remplissageAuto;
    $('rb-fill-note').textContent = !view.identifiantsDisponibles
      ? 'Aucun identifiant enregistré pour ce service.'
      : auto && (auto.identifiant || auto.motDePasse)
        ? `crabe a rempli ${[auto.identifiant && 'l\'identifiant', auto.motDePasse && 'le mot de passe'].filter(Boolean).join(' et ')} : `
          + 'vérifiez, cochez la case du site si elle est demandée, puis validez.'
        : 'crabe remplit l\'identifiant et le mot de passe dans le formulaire du site.';
  }

  // 1.0.0 — le relevé d'un site : ses étapes et ses compteurs suivent le serveur.
  if (rb().mode === 'releve') dessinerEtapesReleve(view.releve);
}

/**
 * Le texte du bandeau unique de la fenêtre de connexion.
 *
 * L'information qui compte : la fenêtre se ferme seule, et la case du site
 * qui fait durer la connexion. Le `hint` du manifeste ne s'y ajoute que s'il
 * apporte autre chose — beaucoup se contentaient de redire « connectez-vous
 * comme d'habitude », ce que le bandeau disait déjà.
 *
 * 0.2.3 : le bandeau promettait « valable environ un an ». C'est le site qui
 * décide, et l'audit du lot 110 a mesuré trente minutes chez les impôts,
 * quelques heures chez plusieurs boutiques. Il dit désormais le seul geste
 * qui allonge vraiment une connexion — cocher « Se souvenir de cet
 * appareil » ou « Rester connecté » — sauf quand le service en dit déjà plus
 * sur sa propre case (Free Mobile : six mois au lieu de quelques heures).
 */
function bandeauConnexion(connector) {
  const base = 'Connectez-vous comme sur le site : la fenêtre se fermera d\'elle-même une fois '
    + 'la connexion vérifiée.';
  const conseil = 'Si le site propose « Se souvenir de cet appareil » ou « Rester connecté », '
    + 'cochez-le : la connexion enregistrée tiendra plus longtemps.';
  const propre = String(connector?.remoteLogin?.hint || '').trim();
  // Un indice qui ne fait que répéter la consigne n'ajoute rien à l'écran.
  const redondant = /connectez-vous comme|la fen[êe]tre se fermera|valable/i.test(propre);
  const morceaux = [base];
  if (propre && !redondant) morceaux.push(propre);
  if (!/se souvenir|rester connect/i.test(propre)) morceaux.push(conseil);
  return morceaux.join(' ');
}

/**
 * Pose le bandeau d'explication de la fenêtre de connexion (0.2.25).
 *
 * Utile la première fois, il prend ensuite trois lignes à chaque reconnexion —
 * autant de hauteur retirée à l'écran distant. « Ne plus afficher » le range
 * pour de bon : le choix est mémorisé PAR COMPTE (`connexion.bandeau.masque`),
 * vaut pour tous les services et suit d'un poste à l'autre. Le bandeau ne
 * revient jamais de lui-même ; « ? », dans la tête de la fenêtre, le
 * remontre le temps d'une connexion — l'indice propre à un service qu'on
 * connecte pour la première fois reste ainsi à un clic.
 */
function poserBandeauConnexion(texte) {
  $('rb-banner').textContent = texte;
  afficherBandeauConnexion(!prefs.values['connexion.bandeau.masque']);
}

/** Montre le bandeau, ou le range ; « ? » n'existe que bandeau rangé. */
function afficherBandeauConnexion(visible) {
  $('rb-bandeau').hidden = !visible;
  $('rb-aide').hidden = !!visible;
}

/** « Ne plus afficher » : rangé tout de suite, mémorisé ensuite. */
function masquerBandeauConnexion() {
  prefs.values['connexion.bandeau.masque'] = true;
  afficherBandeauConnexion(false);
  savePref('connexion.bandeau.masque', true);
}

/** Le bouton de saisie repart inactif : l'état réel vient du serveur. */
function resetRemoteFill() {
  const bouton = $('rb-fill');
  if (!bouton) return;
  bouton.disabled = true;
  $('rb-fill-note').textContent = '';
}

/**
 * « Saisir mes identifiants » — le serveur écrit dans le formulaire du site.
 *
 * Rien n'est envoyé : le client DEMANDE, le serveur écrit. Le mot de passe ne
 * transite par aucune requête, et la réponse ne dit que ce qui a été posé.
 */
async function fillRemoteCredentials() {
  const bouton = $('rb-fill');
  const note = $('rb-fill-note');
  const rendu = bouton.textContent;

  // Les identifiants enregistrés sont un concept de CONNECTEUR : crabe ne
  // connaît aucun mot de passe de fournisseur de stockage (le bouton est
  // d'ailleurs masqué sur ce parcours). Sans cette garde, un appel résiduel
  // viserait `/connectors/null/…` — la famille exacte des trois fautes
  // corrigées à la main le 15/08 (revue du lot 35).
  if (!rb().connectorId) {
    note.textContent = 'Ce parcours n\'a pas d\'identifiants enregistrés à saisir.';
    return;
  }

  bouton.disabled = true;
  bouton.textContent = 'Saisie…';
  try {
    const res = await api(`/connectors/${rb().connectorId}/remote-login/credentials`, {
      method: 'POST',
    });
    note.textContent = res.motDePasse
      ? 'Identifiant et mot de passe saisis dans le formulaire du site.'
      : 'Identifiant saisi. Le champ de mot de passe n\'a pas été trouvé sur cette page.';
  } catch (err) {
    note.textContent = err.message;
  } finally {
    bouton.textContent = rendu;
    bouton.disabled = false;
  }
}

/**
 * 0.2.19 : la session n'existe plus côté serveur alors que la fenêtre est
 * affichée (enregistrée puis close, ou délai écoulé) — on ferme, on le dit,
 * et la liste des services se relit. Mesuré le 01/11/2026 : la fenêtre restait
 * ouverte, « Enregistrer » répondait « n'est plus ouverte », seul « Annuler »
 * la fermait.
 */
async function terminerSansSession() {
  stopRemoteTimers();
  stopRemoteStages();
  detachRemoteScreen();
  const connectorId = rb().connectorId;
  closeRemoteLogin();
  showToast('La fenêtre de connexion est terminée.');
  await loadConnectors().catch(() => {});
  if (connectorId) openModal(connectorId, { edit: true });
}

/** « Enregistrer » après un essai de session resté sans preuve (§6.3). */
async function saveRemoteSession() {
  // « Enregistrer la session » n'existe que pour un CONNECTEUR : une
  // autorisation de stockage conclut par la sortie d'rclone, jamais par ce
  // bouton (le serveur ne pose pas `attenteManuelle` sur ce parcours, la
  // rangée reste donc masquée). Sans la garde, un appel résiduel viserait
  // `/connectors/null/remote-login/save` (revue du lot 35).
  if (!rb().connectorId) return;

  const bouton = $('rb-save');
  const rendu = bouton.textContent;
  bouton.disabled = true;
  bouton.textContent = 'Vérification…';

  try {
    const view = await api(`/connectors/${rb().connectorId}/remote-login/save`, { method: 'POST' });
    rb().view = view;
    applyRemoteView(view);
    if (view.done) await finishRemoteLogin(view);
  } catch (err) {
    // 0.2.19 : la session est peut-être déjà terminée côté serveur (« La
    // fenêtre de connexion n'est plus ouverte ») — l'état fait foi.
    const base = rbBase();
    const etat = base ? await api(base).catch((e) => e) : null;
    if (etat?.done) {
      rb().view = etat;
      return void (await finishRemoteLogin(etat));
    }
    if (etat?.status === 404) return void (await terminerSansSession());
    // 409 : le contrôle a de nouveau échoué. Ce n'est pas une panne, c'est un
    // parcours de connexion qui n'est pas terminé — on le dit tel quel. Et si
    // le serveur n'a rien dit (coupure, réponse sans corps), on dit QUAND MÊME
    // quelque chose : un bouton qui ne répond rien est le défaut d'origine de
    // ce lot (lot 48, soirée du 22/08/2026).
    $('rb-result').className = 'test-result show fail';
    $('rb-result').textContent = err.message && err.message !== `Erreur ${err.status}`
      ? err.message
      : 'La vérification n\'a pas abouti et le serveur n\'a pas dit pourquoi. '
        + 'Réessayez, ou fermez la fenêtre : rien ne sera enregistré.';
    // L'état du serveur a pu changer (compteur d'échecs, consigne) : on le
    // relit tout de suite plutôt que d'attendre la prochaine seconde.
    if (base) {
      api(base).then((etat) => {
        rb().view = etat;
        applyRemoteView(etat);
      }).catch(() => {});
    }
  } finally {
    bouton.textContent = rendu;
    bouton.disabled = false;
  }
}

/** « 7:42 » — et de l'ambre sous une minute. */
function tickRemoteCountdown() {
  const box = $('rb-countdown');
  if (!rb().deadline || rb().view?.done) return void (box.textContent = '');

  const reste = Math.max(0, rb().deadline - Date.now());
  const minutes = Math.floor(reste / 60000);
  const secondes = Math.floor((reste % 60000) / 1000);
  box.textContent = `${minutes}:${String(secondes).padStart(2, '0')}`;
  box.className = reste <= 60000 ? 'rb-countdown urgent' : 'rb-countdown';
  // Lot 110 : le compte à rebours est celui de l'INACTIVITÉ.
  box.title = 'La fenêtre se ferme après dix minutes sans activité : chaque geste dans la fenêtre relance ce compte.';
}

/** Au plus un signal d'activité toutes les quinze secondes (lot 110). */
const ACTIVITE_FENETRE_MS = 15_000;

/**
 * Un geste dans la fenêtre — clic, touche, molette, toucher sur l'écran
 * relayé : le serveur relance ses dix minutes d'inactivité (lot 110). Rien
 * du geste n'est envoyé, seulement qu'il a eu lieu.
 */
function signalerActiviteFenetre() {
  const base = rbBase();
  if (!base || rb().view?.done) return;
  const maintenant = Date.now();
  if (maintenant - (rb().derniereActivite || 0) < ACTIVITE_FENETRE_MS) return;
  rb().derniereActivite = maintenant;
  api(`${base}/activite`, { method: 'POST' })
    .then((reponse) => {
      if (Number.isFinite(reponse?.remainingMs)) rb().deadline = Date.now() + reponse.remainingMs;
    })
    .catch(() => {});
}

/** Écoute les gestes sur l'écran de la fenêtre, une seule fois. */
function brancherActiviteFenetre() {
  const ecran = $('rb-screen');
  if (!ecran || ecran.dataset.activite === '1') return;
  ecran.dataset.activite = '1';
  for (const evenement of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    ecran.addEventListener(evenement, signalerActiviteFenetre, { capture: true, passive: true });
  }
}

/**
 * Fin de parcours.
 *
 * Succès : la modale se referme et on enchaîne exactement sur le parcours du
 * lot 5 — découverte, puis sélection des lignes. C'est là tout l'intérêt : la
 * connexion n'est plus une étape à part, elle est le début du parcours.
 */
async function finishRemoteLogin(view) {
  stopRemoteTimers();
  // 0.2.19 : UNE fin par session. Deux réponses du serveur dans la même
  // seconde la jouaient deux fois — la question sur les identifiants revenait.
  if (view.sessionId && rb().finiPour === view.sessionId) return;
  rb().finiPour = view.sessionId || null;
  detachRemoteScreen();

  if (view.state !== 'saved') {
    // 1.0.0 : les fins d'un relevé (délai, plafond) sont des phrases pour la personne.
    return void failRemoteLogin(view.error || view.message, {
      fatal: true,
      explique: !!view.erreurExpliquee || rb().mode === 'releve',
    });
  }

  // 1.0.0 — le relevé d'un site : « Terminer le relevé » conclut lui-même
  // (terminerReleve). Vue d'ici, une fin heureuse n'a plus rien à faire.
  if (rb().mode === 'releve') {
    if (!rb().releveFin) {
      closeRemoteLogin();
      renderReleve().catch(() => {});
    }
    return;
  }

  // L'autorisation d'un espace de stockage (lot 34) : pas de découverte à
  // enchaîner, pas de fiche de connecteur à rouvrir. On dit que c'est fait,
  // et l'écran Stockage se redessine avec la carte à jour (« connecté »).
  if (rb().mode === 'stockage') {
    closeRemoteLogin();
    showToast(view.message || 'Autorisation enregistrée.');
    if (typeof renderAdminStorage === 'function') {
      Promise.resolve(renderAdminStorage()).catch(() => {});
    }
    return;
  }

  // 0.2.12 : des identifiants différents de ceux de la fiche ont été tapés
  // dans la fenêtre — on propose de les garder, avant la fermeture ; le
  // serveur n'envoie jamais les identifiants, seulement la question.
  if (view.proposerIdentifiants) {
    const oui = confirm(
      `Enregistrer l'adresse et le mot de passe que vous venez de taper pour ${view.connectorName || 'ce service'} ?\n\n`
      + 'crabe les remplira tout seul à la prochaine connexion. Ils sont gardés chiffrés et ne sont jamais réaffichés.'
    );
    try {
      // L'adresse du service en toutes lettres : la fenêtre d'un stockage
      // (même base `rbBase`) ne propose jamais d'identifiants.
      await api(`/connectors/${encodeURIComponent(view.connectorId)}/remote-login/identifiants`, { method: 'POST', body: { enregistrer: oui } });
      if (oui) showToast('Identifiants enregistrés : la prochaine connexion les remplira toute seule.');
    } catch (err) {
      if (oui) showToast(err.message || 'Les identifiants n\'ont pas pu être enregistrés.');
    }
  }

  closeRemoteLogin();
  // Le verdict de réussite est AFFICHÉ, pas seulement déduit de la fermeture :
  // le message du serveur porte le nombre de cookies gardés (lot 48).
  showToast(view.message || 'Session enregistrée.');
  await loadConnectors();

  // La fiche se rouvre sur l'étape suivante : choisir ce que crabe récupère —
  // et SEULEMENT s'il y a quelque chose à choisir (voir runDiscovery). Sinon
  // on enchaîne d'un trait sur « c'est fait ».
  openModal(view.connectorId, { edit: true });
  const box = $('modal-test-result');
  const etapes = {
    progress: (message) => {
      box.className = 'test-result show loading';
      box.textContent = message;
    },
    failure: (message) => {
      box.className = 'test-result show fail';
      box.textContent = message;
    },
  };

  if (view.result?.discovery) return void (await runDiscovery(view.connectorId, etapes));
  await finishDiscovery(view.connectorId, etapes);
}

/**
 * Ce qu'on affiche quand la fenêtre ne s'ouvre pas.
 *
 * Un refus ÉCRIT POUR L'UTILISATEUR — « une autre connexion est en cours »,
 * « mémoire insuffisante », « il manque tel paquet » — porte une consigne : on
 * le montre tel quel, ce serait absurde de le remplacer par une phrase creuse.
 * Un incident (5xx) n'en porte aucune : on dit ce qu'il faut faire, et le
 * détail technique part au journal d'administration, où il est retrouvable.
 *
 * @param {Error|string} cause
 * @returns {string}
 */
const RB_ECHEC_GENERIQUE =
  'La fenêtre de connexion n\'a pas pu s\'ouvrir. Réessayez dans un instant.';

function remoteFailureText(cause, { explique = false } = {}) {
  const status = typeof cause === 'string' ? 0 : Number(cause?.status || 0);
  const message = typeof cause === 'string' ? cause : String(cause?.message || '');
  if (!message) return RB_ECHEC_GENERIQUE;
  // Une phrase sans statut vient de la fenêtre elle-même : rédigée pour
  // l'utilisateur seulement quand le serveur le dit (`erreurExpliquee`, 0.2.20).
  if (typeof cause === 'string') return explique ? message : RB_ECHEC_GENERIQUE;
  // 0.2.20 : tout refus 4xx est rédigé pour l'utilisateur (le serveur ne cache
  // que les 5xx, voir middleware.errorHandler), comme 409 et 503, et les 502
  // de l'autorisation d'un stockage (« rclone n'a pas fourni d'adresse… »).
  // Jusque-là, ils tombaient tous sur la phrase générique : le refus de
  // l'application pCloud ne se lisait nulle part.
  const actionnable = (status >= 400 && status < 500) || status === 502 || status === 503;
  return actionnable && message !== 'Erreur interne du serveur.' ? message : RB_ECHEC_GENERIQUE;
}

/** Échec : on reste sur place, on dit quoi faire, et « Réessayer » apparaît. */
function failRemoteLogin(cause, { fatal = false, explique = false } = {}) {
  stopRemoteTimers();
  stopRemoteStages();
  detachRemoteScreen();

  const texte = remoteFailureText(cause, { explique });
  // 0.2.20 : plus de rond qui tourne sur un échec — rien n'attend plus.
  showRemoteVeil(texte, { echec: true });
  $('rb-result').className = 'test-result show fail';
  $('rb-result').textContent = texte;
  $('rb-cancel').textContent = 'Fermer';
  $('rb-retry').style.display = (rb().connectorId || rb().stockageId || rb().releveDemande
    || (rb().mode === 'releve' && !fatal && rb().view && !rb().view.done)) ? 'block' : 'none';
  $('rb-countdown').textContent = '';
  // 1.0.0 : un relevé en échec n'a plus rien à relever ni à terminer.
  if (rb().mode === 'releve') $('rb-releve').hidden = true;
  if (fatal) rb().view = null;
}

/**
 * Annulation : le navigateur s'éteint côté serveur, rien n'est enregistré.
 *
 * L'appel au serveur est en « best effort » — si la session a déjà disparu, la
 * modale se referme quand même. Laisser l'utilisateur enfermé dans une modale
 * parce qu'un DELETE a répondu 404 serait absurde.
 */
async function cancelRemoteLogin() {
  // 1.0.0 — l'enregistrement d'un relevé est en cours : il n'y a plus rien à abandonner.
  if (rb().mode === 'releve' && rb().releveFin) return;
  // 1.0.0 — un relevé commencé ne se perd pas d'un clic malheureux sur la
  // croix : dix minutes de parcours valent une question.
  if (rb().mode === 'releve' && rb().view && !rb().view.done && (rb().view.releve?.pages || 0) > 0
    && !confirm('Abandonner ce relevé ? Rien n\'en sera gardé.\n\nPour le garder, annulez puis cliquez '
      + ($('rb-releve').hidden ? '« Réessayer ».' : '« Terminer le relevé ».'))) {
    return;
  }
  const base = rbBase();
  const mode = rb().mode;
  stopRemoteTimers();
  stopRemoteStages();
  detachRemoteScreen();
  closeRemoteLogin();
  if (base) {
    await api(base, { method: 'DELETE' }).catch(() => {});
    if (mode === 'stockage') {
      if (typeof renderAdminStorage === 'function') {
        Promise.resolve(renderAdminStorage()).catch(() => {});
      }
    } else if (mode === 'releve') {
      await renderReleve().catch(() => {});
    } else {
      await loadConnectors().catch(() => {});
    }
  }
}

function closeRemoteLogin() {
  $('rb-overlay').classList.remove('show', 'rb-open');
  $('rb-screen').innerHTML =
    '<div class="rb-veil" id="rb-veil"><div class="rb-spinner"></div>'
    + '<div id="rb-veil-text">Ouverture du navigateur…</div></div>';
  $('rb-retry').style.display = 'none';
  $('rb-save-row').style.display = 'none';
  $('rb-renoncer-row').style.display = 'none';
  resetRemotePaste();
  rb().connectorId = null;
  rb().mode = null;
  rb().base = null;
  rb().stockageId = null;
  rb().stockageInfos = null;
  rb().view = null;
  rb().deadline = 0;
  rb().remoteClipboard = '';
  // 1.0.0 — le relevé d'un site rend la fenêtre telle qu'il l'a trouvée.
  rb().releveDemande = null;
  rb().releveFin = false;
  rb().releveEnRelance = false;
  $('rb-overlay').classList.remove('rb-mode-releve');
  $('rb-releve').hidden = true;
  $('rb-fill').style.display = '';
  $('rb-logo').style.display = '';
}

// ===========================================================================
// Proposer un service — relever un site (1.0.0)
//
// La personne tape l'adresse d'un site ; crabe ouvre SA fenêtre (la même que
// celle d'une connexion, sans capture de session) et relève le passage : les
// pages, masquées ; ce que chaque clic déclenche ; chaque document servi. Le
// serveur coche quatre étapes à mesure qu'il les voit — des indices, jamais
// une garde : on peut terminer à tout moment, l'archive dit ce qui lui manque.
// À la fin (1.0.0) : « Envoyer » — crabe envoie lui-même la demande, archive
// jointe, par le SMTP du serveur — ou « Télécharger ». Où la demande part
// n'est écrit nulle part à l'écran.
//
// L'écran est un volet d'Administration › Applications (`setAppsTab('releve')`,
// admin.js), réservé à qui gère les applications.
//
// Rien de ce qui est tapé ici ne reste : l'adresse et les mots à retirer ne
// vivent que le temps du relevé, côté serveur, en mémoire.
// ===========================================================================

/** Ce que la page sait des relevés du compte : la dernière réponse de /api/releves. */
const releves = { donnees: null, envoi: null };

/**
 * Les quatre étapes, telles que le panneau les dit : le nom de ce qu'il reste
 * à faire, celui de ce qui est fait, et la consigne de l'étape en cours.
 */
const RELEVE_ETAPES = {
  connexion: {
    aFaire: 'Ouvrez la page de connexion',
    fait: 'La page de connexion',
    aide: 'Affichez la page où l\'on se connecte au site. crabe la relève dès qu\'elle est à l\'écran.',
  },
  connecte: {
    aFaire: 'Connectez-vous',
    fait: 'Vous êtes connecté',
    aide: 'Connectez-vous comme d\'habitude, code reçu compris. Rien de ce que vous tapez n\'est relevé. '
      + 'Si l\'étape ne se coche pas, continuez jusqu\'à vos factures et ouvrez-en une : les étapes se cocheront ensemble.',
  },
  liste: {
    aFaire: 'Allez à vos factures',
    fait: 'La liste des factures',
    aide: 'Allez jusqu\'à la page qui liste vos factures (ou vos reçus, vos attestations), par le chemin habituel du site.',
  },
  document: {
    aFaire: 'Ouvrez une facture',
    fait: 'Une facture ouverte',
    aide: 'Cliquez sur « Télécharger », ou sur la ligne qui mène au document, comme pour la garder. '
      + 'crabe note comment le site la sert — il ne la garde pas.',
  },
};

/** « 3 pages » / « 1 page ». */
function pluriel(n, mot) {
  return `${n} ${mot}${n > 1 ? 's' : ''}`;
}

/** Le volet « Proposer un service » : le formulaire, et les relevés du compte. */
async function renderReleve() {
  const zone = $('releve-liste');
  if (!zone) return;
  let donnees;
  let caps;
  try {
    [donnees, caps] = await Promise.all([
      api('/releves'),
      api('/connectors/remote-login/capabilities').catch(() => ({ available: false, busy: false, reason: '' })),
    ]);
  } catch (err) {
    zone.innerHTML = `<div class="releve-vide">${esc(err.message)}</div>`;
    return;
  }
  releves.donnees = donnees;
  $('releve-limites').textContent = `Gardés ${donnees.limites.jours} jours, les ${donnees.limites.releves} derniers`;
  $('releve-liste-titre').textContent = `Vos relevés${donnees.releves.length ? ` (${donnees.releves.length})` : ''}`;

  // Le bouton dit POURQUOI il ne répond pas, plutôt que d'échouer au clic : la
  // fenêtre de crabe manque sur ce serveur, ou elle est déjà prise.
  const bouton = $('releve-commencer');
  const raison = donnees.enCours
    ? ''
    : !caps.available
      ? 'La fenêtre de crabe n\'est pas disponible sur ce serveur'
        + `${caps.missing?.length ? ` (il manque : ${caps.missing.map((m) => m.label || m.id).join(', ')})` : ''}`
        + ' : le relevé ne peut pas s\'ouvrir. Voyez avec la personne qui administre ce crabe.'
      : caps.busy
        ? 'Une fenêtre de crabe est déjà ouverte sur ce serveur (une connexion ou un autre relevé) : réessayez dans quelques minutes.'
        : '';
  bouton.disabled = !!raison || !!donnees.enCours;
  $('releve-indisponible').textContent = raison;

  const enCours = donnees.enCours
    ? `<div class="releve-ligne">
        <div class="releve-ligne-texte">
          <div class="releve-ligne-site">Un relevé est en cours</div>
          <div class="releve-ligne-faits">Sa fenêtre reste ouverte sur le serveur cinq minutes après la fermeture de l'onglet : reprenez-la, ou abandonnez-la.</div>
        </div>
        <div class="releve-ligne-gestes">
          <button type="button" class="btn-primary" onclick="reprendreReleve()">Reprendre le relevé</button>
          <button type="button" class="btn-ghost" onclick="abandonnerReleveEnCours()">Abandonner</button>
        </div>
      </div>`
    : '';
  zone.innerHTML = enCours + (donnees.releves.length
    ? donnees.releves.map(ligneDeReleve).join('')
    : (enCours ? '' : '<div class="releve-vide">Aucun relevé pour l\'instant. Le premier apparaîtra ici, prêt à être envoyé.</div>'));
}

/** Les faits d'un relevé, en une ligne : sa date, ses pages, ses documents, son poids. */
function faitsDeReleve(r) {
  const documents = !r.documents
    ? ''
    : r.documentsPdf === r.documents
      ? `${pluriel(r.documents, 'facture')} PDF`
      : `${pluriel(r.documents, 'document')}${r.documentsPdf ? `, dont ${r.documentsPdf} PDF` : ''}`;
  const envoi = r.envois?.length ? `envoyé le ${fmt.date(r.envois[r.envois.length - 1])}` : '';
  return [r.debut ? fmt.dateTime(r.debut) : '', pluriel(r.pages, 'page'), documents, fmt.bytes(r.octets), envoi]
    .filter(Boolean).join(' · ');
}

/** Ce que dit le bilan d'un relevé : complet, ou ce qui lui manque. */
function bilanDeReleve(r) {
  return r.complet
    ? 'Complet : la connexion, la liste et une facture ouverte sont relevées'
    : `Incomplet : ${(r.manque || []).join(' ; ') || 'une étape manque'}`;
}

function ligneDeReleve(r) {
  const id = esc(r.id);
  return `
  <div class="releve-ligne">
    <div class="releve-ligne-texte">
      <div class="releve-ligne-site">${esc(r.site)}</div>
      <div class="releve-ligne-faits">${esc(faitsDeReleve(r))}</div>
      <span class="badge-pill ${r.complet ? 'green' : 'amber'}">${esc(bilanDeReleve(r))}</span>
    </div>
    <div class="releve-ligne-gestes">
      ${r.complet
        ? `<button type="button" class="${r.envois?.length ? 'btn-secondary' : 'btn-primary'}" onclick="ouvrirEnvoiReleve('${id}')">Envoyer ou télécharger</button>`
        : `<button type="button" class="btn-secondary" onclick="recommencerReleve('${id}')">Recommencer</button>
           <button type="button" class="btn-secondary" onclick="ouvrirEnvoiReleve('${id}')">Envoyer quand même</button>`}
      <button type="button" class="btn-ghost" onclick="supprimerReleve('${id}')">Supprimer</button>
    </div>
  </div>`;
}

/** « Commencer le relevé ». */
function demarrerReleve(event) {
  event?.preventDefault?.();
  const adresse = $('releve-adresse').value.trim();
  if (!adresse) {
    $('releve-indisponible').textContent = 'Indiquez l\'adresse du site à relever.';
    $('releve-adresse').focus();
    return;
  }
  $('releve-indisponible').textContent = '';
  openReleveFenetre({ adresse, masquer: $('releve-masquer').value });
}

/** « Recommencer » un relevé incomplet : son site revient dans le champ, prêt à repartir. */
function recommencerReleve(id) {
  const r = (releves.donnees?.releves || []).find((x) => x.id === id);
  if (!r) return;
  // L'adresse de départ est gardée MASQUÉE : entière, elle resservira ; avec
  // un segment masqué, c'est l'accueil du site qui revient.
  let adresse = `https://${r.site}/`;
  try {
    const depart = new URL(String(r.depart || '').split('?')[0].split('#')[0]);
    if (!decodeURIComponent(depart.pathname).includes('…')) adresse = depart.origin + depart.pathname;
  } catch {
    /* l'accueil du site */
  }
  $('releve-adresse').value = adresse;
  $('releve-adresse').focus();
  window.scrollTo?.(0, 0);
}

/** Habille la fenêtre de connexion pour un relevé : ni identifiants, ni bandeau — le panneau dit tout. */
function habillerFenetreReleve(titre) {
  rb().mode = 'releve';
  rb().base = '/releves/fenetre';
  rb().connectorId = null;
  rb().stockageId = null;
  rb().stockageInfos = null;
  rb().releveFin = false;
  // Un relevé d'état d'une fenêtre d'avant, arrivé après sa fermeture, ne parle pas pour celle-ci.
  rb().view = null;
  // Pas de service, donc pas de logo : le titre suffit.
  $('rb-logo').style.display = 'none';
  $('rb-name').textContent = titre;
  $('rb-state').textContent = 'Préparation…';
  $('rb-bandeau').hidden = true;
  $('rb-aide').hidden = true;
  $('rb-result').className = 'test-result';
  $('rb-result').textContent = '';
  $('rb-cancel').textContent = 'Fermer / Abandonner';
  $('rb-retry').style.display = 'none';
  $('rb-save-row').style.display = 'none';
  $('rb-renoncer-row').style.display = 'none';
  $('rb-fill').style.display = 'none';
  $('rb-fill-note').textContent = '';
  resetRemotePaste();
  clearTimeout(rb().releveNote);
  delete $('rb-releve-note').dataset.message;
  dessinerEtapesReleve(null);
  // Rien à relever ni à terminer tant que le serveur n'a pas ouvert la fenêtre.
  for (const id of ['rb-releve-terminer', 'rb-releve-copie']) $(id).disabled = true;
  $('rb-releve').hidden = false;
  $('rb-overlay').classList.add('show', 'rb-open', 'rb-mode-releve');
}

/**
 * Ouvre la fenêtre sur le site et commence le relevé. Même ordre que pour une
 * connexion : la fenêtre s'affiche avant que le serveur ait lancé le navigateur.
 */
async function openReleveFenetre(demande) {
  habillerFenetreReleve('Relever un site');
  rb().releveDemande = demande;
  startRemoteStages();
  try {
    const view = await api('/releves', { method: 'POST', body: demande });
    // La fenêtre a été refermée pendant que le serveur l'ouvrait : celle du
    // serveur ne reste pas ouverte hors de vue.
    if (rb().mode !== 'releve' || rb().releveDemande !== demande) {
      api('/releves/fenetre', { method: 'DELETE' }).catch(() => {});
      return;
    }
    stopRemoteStages();
    rb().view = view;
    for (const id of ['rb-releve-terminer', 'rb-releve-copie']) $(id).disabled = false;
    $('rb-name').textContent = `Relever ${view.releve?.hote || 'un site'}`;
    applyRemoteView(view);
    await attachRemoteScreen(view);
    startRemotePolling();
  } catch (err) {
    if (rb().mode !== 'releve' || rb().releveDemande !== demande) return;
    stopRemoteStages();
    failRemoteLogin(err);
  }
}

/** « Reprendre le relevé » : sa fenêtre tourne encore sur le serveur, un jeton neuf la rebranche. */
async function reprendreReleve(avant = null) {
  // Un seul flux d'écran : celui qu'une coupure a laissé (ou rebranché) est détaché d'abord.
  detachRemoteScreen();
  habillerFenetreReleve('Relever un site');
  showRemoteVeil('Reprise du relevé…');
  try {
    const view = await api('/releves/fenetre/ticket', { method: 'POST' });
    rb().view = view;
    for (const id of ['rb-releve-terminer', 'rb-releve-copie']) $(id).disabled = false;
    $('rb-name').textContent = `Relever ${view.releve?.hote || view.connectorName || 'un site'}`;
    applyRemoteView(view);
    await attachRemoteScreen(view);
    startRemotePolling();
  } catch (err) {
    // Seul un verdict du serveur dit que le relevé n'est plus : 404 (disparu), 409 (terminé).
    const mort = err?.status === 404 || err?.status === 409;
    if (!mort && !avant) {
      // Reprise demandée depuis la page, restée sans réponse : la fenêtre se
      // referme sans abandonner le relevé, qui reste à reprendre.
      closeRemoteLogin();
      showToast('La reprise n\'a pas abouti. Le relevé reste en cours : réessayez dans un instant.');
      return void renderReleve().catch(() => {});
    }
    // Une coupure de plus : le relevé vit encore, « Réessayer » le reprendra.
    if (!mort) rb().view = avant;
    failRemoteLogin(err, { fatal: mort });
  }
}

/** « Abandonner » un relevé resté ouvert, depuis la page. */
async function abandonnerReleveEnCours() {
  if (!confirm('Abandonner le relevé en cours ? Rien n\'en sera gardé.')) return;
  await api('/releves/fenetre', { method: 'DELETE' }).catch(() => {});
  await renderReleve();
}

/**
 * Le panneau de la fenêtre : les étapes (faites, en cours, à venir), une
 * dernière ligne facultative, les compteurs. `releve` vient du serveur à
 * chaque relevé d'état ; `null` : rien n'est encore vu.
 */
function dessinerEtapesReleve(releve) {
  const liste = releve?.etapes?.liste || Object.keys(RELEVE_ETAPES).map((cle) => ({ cle, fait: false, detail: '' }));
  const courante = releve ? releve.etapes?.courante : 'connexion';
  $('rb-releve-etapes').innerHTML = liste.map((e, i) => {
    const textes = RELEVE_ETAPES[e.cle] || { aFaire: e.cle, fait: e.cle, aide: '' };
    const enCours = !e.fait && e.cle === courante;
    return `<li class="${e.fait ? 'fait' : enCours ? 'courante' : ''}"${enCours ? ' aria-current="step"' : ''}>
      <span class="rb-releve-puce" aria-hidden="true">${e.fait ? '✓' : i + 1}</span>
      <div>
        <div class="rb-releve-nom">${esc(e.fait ? textes.fait : textes.aFaire)}${e.fait ? '<span class="visually-hidden"> — fait</span>' : ''}</div>
        <div class="rb-releve-detail">${esc(e.fait ? e.detail : enCours ? textes.aide : '')}</div>
      </div>
    </li>`;
  }).join('') + `<li class="plus">
      <span class="rb-releve-puce" aria-hidden="true">+</span>
      <div>
        <div class="rb-releve-nom">Facultatif, mais précieux</div>
        <div class="rb-releve-detail">La page suivante, une autre année, un autre type de document (avoir, attestation) : chaque page vue complète l'archive.</div>
      </div>
    </li>`;
  $('rb-releve-compteurs').innerHTML = releve
    ? [pluriel(releve.pages, 'page'), pluriel(releve.documents, 'document'), pluriel(releve.appels, 'appel'), pluriel(releve.clics, 'clic')]
      .map((t) => `<span>${esc(t)}</span>`).join('')
    : '';
  const note = $('rb-releve-note');
  if (!note.dataset.message) {
    // 1.0.3 — un mur anti-robot à l'écran (DataDome, Cloudflare) : le dire,
    // et le seul geste qui peut aider.
    note.textContent = releve?.mur?.actif
      ? 'Le site présente sa vérification anti-robot. S\'il propose une épreuve, faites-la ; s\'il dit « bloqué », '
        + 'rechargez la page une fois. Si le blocage reste, le site refuse la fenêtre de crabe : terminez le relevé, l\'archive le dira.'
      : releve?.complet
        ? 'Tout y est. Vous pouvez terminer, ou compléter avec d\'autres pages.'
        : 'Terminer avant la fin reste possible : l\'archive dira ce qui lui manque.';
  }
}

/** Un mot du panneau, qui s'efface de lui-même ; un refus (`tient`) reste jusqu'au mot suivant. */
function noteDuReleve(texte, { tient = false } = {}) {
  const note = $('rb-releve-note');
  note.dataset.message = '1';
  note.textContent = texte;
  clearTimeout(rb().releveNote);
  if (tient) return;
  rb().releveNote = setTimeout(() => {
    delete note.dataset.message;
    if (rb().mode === 'releve') dessinerEtapesReleve(rb().view?.releve || null);
  }, 4000);
}

/** « Relever cette page maintenant » — une liste lente à se charger, une page qui a changé sans changer d'adresse. */
async function releverPageMaintenant() {
  const bouton = $('rb-releve-copie');
  bouton.disabled = true;
  try {
    const res = await api('/releves/fenetre/copie', { method: 'POST' });
    if (rb().view) rb().view.releve = res.releve;
    dessinerEtapesReleve(res.releve);
    noteDuReleve(res.nouvelles ? 'Page relevée.' : 'Cette page est déjà relevée telle qu\'elle est.');
  } catch (err) {
    noteDuReleve(err.message);
  } finally {
    bouton.disabled = false;
  }
}

/** « Terminer le relevé » : la fenêtre se ferme, l'archive est rangée, l'envoi s'ouvre. */
async function terminerReleve() {
  const releve = rb().view?.releve;
  if (releve && !releve.complet
    && !confirm(`Il manque : ${(releve.manque || []).join(' ; ')}.\n\nTerminer quand même ? L'archive sera marquée incomplète.`)) {
    return;
  }
  const boutons = [$('rb-releve-terminer'), $('rb-releve-copie')];
  boutons.forEach((b) => { b.disabled = true; });
  rb().releveFin = true;
  showRemoteVeil('Enregistrement du relevé…');
  try {
    const res = await api('/releves/fenetre/terminer', { method: 'POST' });
    stopRemoteTimers();
    detachRemoteScreen();
    // Un relevé d'état parti avant cette réponse peut revenir après la
    // fermeture, la session « saved » : sa fin est jouée ici, une fois
    // (voir finishRemoteLogin).
    rb().finiPour = rb().view?.sessionId || rb().finiPour;
    closeRemoteLogin();
    await renderReleve().catch(() => {});
    ouvrirEnvoiReleve(res.releve.id, res.releve);
  } catch (err) {
    rb().releveFin = false;
    // La fenêtre a pu se fermer entre-temps (délai d'inactivité) : rien n'est gardé.
    if (err?.status === 404) failRemoteLogin('La fenêtre du relevé s\'est fermée avant la fin : rien n\'a été enregistré.', { fatal: true, explique: true });
    else {
      hideRemoteVeil();
      noteDuReleve(err.message, { tient: true });
    }
  } finally {
    boutons.forEach((b) => { b.disabled = false; });
  }
}

/** Le nom du fichier que le navigateur enregistre pour un relevé. */
function nomArchiveReleve(r) {
  return `releve-${r.site}-${String(r.id).slice(0, 10)}.zip`;
}

/** Ce que la fenêtre d'envoi dit sous le message : rien, un empêchement, ou un envoi déjà fait. */
function etatDEnvoi(r) {
  const envoi = releves.donnees?.envoi || {};
  const fois = r.envois?.length || 0;
  if (!envoi.possible) {
    return {
      bloque: true,
      texte: 'crabe ne peut pas envoyer : aucun serveur d\'envoi de courriels n\'est réglé (Administration › SMTP). Vous pouvez télécharger l\'archive.',
    };
  }
  if (fois >= (envoi.fois || 3)) return { bloque: true, texte: `Ce relevé a déjà été envoyé ${fois} fois.` };
  return { bloque: false, texte: fois ? `Déjà envoyé le ${fmt.date(r.envois[fois - 1])}. Un nouvel envoi reste possible.` : '' };
}

/** Pose l'état de la fenêtre d'envoi : sa phrase, sa couleur, le bouton. */
function dessinerEtatDEnvoi({ texte, bloque = false, genre = '' }) {
  const zone = $('releve-envoi-etat');
  zone.className = `releve-envoi-etat${genre ? ` ${genre}` : ''}`;
  zone.textContent = texte;
  $('releve-envoi-envoyer').disabled = bloque;
}

/** « Envoyer ou télécharger » : le bilan du relevé, un message facultatif, les deux gestes. */
function ouvrirEnvoiReleve(id, connu = null) {
  const r = connu || (releves.donnees?.releves || []).find((x) => x.id === id);
  if (!r) return;
  releves.envoi = { id: r.id, retour: document.activeElement, enCours: false };
  $('releve-envoi-titre').textContent = `${connu ? 'Relevé terminé' : 'Envoyer le relevé'} — ${r.site}`;
  $('releve-envoi-sub').textContent = faitsDeReleve(r);
  const bilan = $('releve-envoi-bilan');
  bilan.className = `releve-envoi-bilan ${r.complet ? 'complet' : 'incomplet'}`;
  bilan.textContent = r.complet
    ? 'Complet : la connexion, la liste des factures et une facture ouverte sont relevées. Merci !'
    : `${bilanDeReleve(r)}. Vous pouvez l'envoyer tel quel, ou recommencer le relevé pour le compléter.`;
  const lien = $('releve-envoi-telecharger');
  lien.href = `/api/releves/${encodeURIComponent(r.id)}/archive`;
  lien.setAttribute('download', nomArchiveReleve(r));
  const message = $('releve-envoi-message');
  message.value = '';
  message.maxLength = releves.donnees?.envoi?.message || 2000;
  const etat = etatDEnvoi(r);
  dessinerEtatDEnvoi(etat);
  $('releve-envoi-envoyer').textContent = 'Envoyer';
  $('releve-envoi-overlay').classList.add('show');
  // Comme les autres fenêtres modales de crabe : le focus entre dans la fenêtre.
  (etat.bloque ? lien : message).focus();
}

/**
 * « Envoyer » : crabe envoie la demande, archive jointe. Réussie, la fenêtre se
 * referme et le volet dit qu'elle est partie ; un refus se lit dans la fenêtre,
 * qui reste ouverte.
 */
async function envoyerReleve() {
  const envoi = releves.envoi;
  if (!envoi?.id || envoi.enCours) return;
  envoi.enCours = true;
  const bouton = $('releve-envoi-envoyer');
  dessinerEtatDEnvoi({ texte: 'Envoi en cours…', bloque: true });
  try {
    const res = await api(`/releves/${encodeURIComponent(envoi.id)}/envoyer`, {
      method: 'POST',
      body: { message: $('releve-envoi-message').value },
    });
    // La demande est partie : la fenêtre se referme sur le volet, qui le dit —
    // sauf si elle a été rouverte sur un autre relevé entre-temps.
    if (releves.envoi === envoi) fermerEnvoiReleve();
    showToast(`Votre demande pour ${res.releve.site} a bien été envoyée. Aucune donnée personnelle dans le zip joint. Merci !`);
    await renderReleve().catch(() => {});
  } catch (err) {
    if (releves.envoi === envoi) dessinerEtatDEnvoi({ texte: err.message, bloque: false, genre: 'refus' });
    else showToast(err.message);
  } finally {
    envoi.enCours = false;
  }
}

function fermerEnvoiReleve() {
  $('releve-envoi-overlay').classList.remove('show');
  const retour = releves.envoi?.retour;
  releves.envoi = null;
  if (retour && retour !== document.body && retour.isConnected) retour.focus?.();
}

async function supprimerReleve(id) {
  if (!confirm('Supprimer ce relevé ? Son archive ne pourra plus être téléchargée.')) return;
  try {
    await api(`/releves/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (err) {
    showToast(err.message);
  }
  await renderReleve();
}

/** Refaire une découverte depuis la fiche : une ligne ouverte depuis, par exemple. */
async function rediscover() {
  const box = $('modal-test-result');
  await runDiscovery(state.currentConnectorId, {
    progress: (message) => {
      box.className = 'test-result show loading';
      box.textContent = message;
    },
    failure: (message) => {
      box.className = 'test-result show fail';
      box.textContent = message;
    },
  });
}

// ---------------------------------------------------------------------------
// Profil
// ---------------------------------------------------------------------------

/**
 * Ouvre une section du Profil. Lot 108 : l'adresse la suit
 * (`/profil/<section>`, voir marquerSection) ; une section inconnue mène à la
 * première, et remplace l'adresse qui y menait.
 *
 * @param {string} name
 * @param {HTMLElement|null} [el] l'entrée de navigation (retrouvée sinon)
 * @param {{historique?: 'ajouter'|'remplacer'|'aucun'}} [options]
 */
function showProfilPage(name, el, { historique = 'ajouter' } = {}) {
  if (!$(`ppage-${name}`)) {
    name = 'general';
    el = null;
    historique = 'remplacer';
  }
  el = el || entreeDeSection('profil', name);
  document.querySelectorAll('#view-profil .settings-nav-item[data-ppage]').forEach((i) => i.classList.remove('active'));
  if (el) el.classList.add('active');
  closeSettingsMenu();
  setSettingsMenuLabel('profil', navItemLabel(el));
  document.querySelectorAll('#view-profil .settings-page').forEach((p) => p.classList.remove('active'));
  $(`ppage-${name}`).classList.add('active');
  marquerSection('profil', name, el, historique);
  renderSecuriteDuCompte();

  if (name === 'general') renderProfilGeneral();
  if (name === 'interface') renderProfilInterface();
  if (name === 'stockage') renderProfilStorage();
  if (name === 'fichiers') renderProfilFichiers();
  if (name === 'connecteurs') renderProfilConnList();
  if (name === 'identifiants') renderProfilCarnet();
  if (name === 'permissions') { closePermDetail(); renderPermList(); }
  if (name === 'compte') renderDeletionZone();
  if (name === 'contact') renderMyTickets();
}

// ─── Profil › Identifiants : le carnet (0.2.13) ─────────────────────────────

async function renderProfilCarnet() {
  const liste = $('carnet-liste');
  if (!liste) return;
  let entrees = [];
  try {
    entrees = (await api('/carnet')).entrees || [];
  } catch (err) {
    liste.innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
    return;
  }
  state.carnet = entrees;
  const nom = (id) => (state.connectors || []).find((c) => c.id === id)?.name || id;
  liste.innerHTML = entrees.length
    ? `<table class="data-table wide"><thead><tr><th>Nom</th><th>Identifiant</th><th>Services reliés</th><th></th></tr></thead><tbody>
      ${entrees.map((e) => `<tr>
        <td data-label="Nom" style="color:var(--text);">${esc(e.libelle)}</td>
        <td data-label="Identifiant">${e.lisible ? esc(e.identifiant || '—') : '<span class="badge-pill amber">illisible</span>'}</td>
        <td data-label="Services reliés">${e.services.length ? esc(e.services.map(nom).join(', ')) : '<span class="text-faint">aucun</span>'}</td>
        <td data-label=""><button class="btn-mini" onclick="ouvrirEntreeCarnet(${Number(e.id)})">Modifier</button>
          <button class="btn-mini" onclick="supprimerEntreeCarnet(${Number(e.id)})">Supprimer</button></td>
      </tr>`).join('')}</tbody></table>`
    : `<div class="empty-state">Votre carnet est vide. « + Ajouter » crée une entrée ; reliez-la ensuite depuis la fiche d'un service.</div>`;
}

/** Le formulaire d'une entrée : `id` null pour une nouvelle. Le mot de passe n'est jamais prérempli. */
function ouvrirEntreeCarnet(id) {
  const e = id ? (state.carnet || []).find((x) => x.id === id) : null;
  $('carnet-form').innerHTML = `<div class="sheet-form">
    <div class="field"><label>Nom</label><input id="carnet-libelle" maxlength="60" value="${esc(e?.libelle || '')}" placeholder="Perso, Boulot…"></div>
    <div class="field"><label>Identifiant (adresse e-mail)</label><input id="carnet-identifiant" value="${esc(e?.identifiant || '')}" autocomplete="off"></div>
    <div class="field"><label>Mot de passe</label><input id="carnet-motdepasse" type="password" autocomplete="new-password"
      placeholder="${e ? '•••••••• (inchangé)' : ''}">${e ? '<div class="field-help">Laissez vide pour garder le mot de passe actuel.</div>' : ''}</div>
    <div class="modal-actions">
      <button class="btn-secondary" onclick="$('carnet-form').innerHTML = ''">Annuler</button>
      <button class="btn-primary" onclick="enregistrerEntreeCarnet(${e ? Number(e.id) : 'null'})">Enregistrer</button>
    </div>
  </div>`;
}

async function enregistrerEntreeCarnet(id) {
  const corps = {
    libelle: $('carnet-libelle').value,
    identifiant: $('carnet-identifiant').value,
    motDePasse: $('carnet-motdepasse').value,
  };
  try {
    await api(id ? `/carnet/${id}` : '/carnet', { method: id ? 'PUT' : 'POST', body: corps });
  } catch (err) {
    return void showToast(err.message);
  }
  $('carnet-form').innerHTML = '';
  showToast(id ? 'Entrée modifiée.' : 'Entrée ajoutée au carnet.');
  await renderProfilCarnet();
}

async function supprimerEntreeCarnet(id) {
  if (!confirm('Supprimer cette entrée du carnet ?')) return;
  try {
    await api(`/carnet/${id}`, { method: 'DELETE' });
  } catch (err) {
    return void showToast(err.message);
  }
  showToast('Entrée supprimée.');
  await renderProfilCarnet();
}

/** Bloc « Double authentification » du profil, cohérent avec la politique. */
function renderOwn2fa() {
  const twoFactor = state.me.twoFactor || { enabled: false, mode: 'disabled', canEnable: false };
  const badge = $('profil-2fa-badge');
  const toggle = $('profil-2fa-toggle');
  const desc = $('profil-2fa-desc');

  toggle.classList.toggle('on', twoFactor.enabled);
  // Grisé et non cliquable si l'administrateur a désactivé la 2FA — mais
  // toujours visible, pour que l'utilisateur comprenne pourquoi.
  const locked = !twoFactor.canEnable && !twoFactor.enabled;
  toggle.classList.toggle('disabled', locked);

  if (twoFactor.enabled) {
    badge.className = 'badge-pill green';
    badge.textContent = 'Activée';
    desc.textContent =
      'Application TOTP configurée. La désactiver demande votre mot de passe actuel.';
  } else if (locked) {
    badge.className = 'badge-pill gray';
    badge.textContent = 'Désactivé par l\'administrateur';
    desc.textContent =
      'La double authentification n\'est pas autorisée sur cette instance de crabe. ' +
      'Contactez l\'administrateur si vous souhaitez l\'utiliser.';
  } else {
    badge.className = 'badge-pill amber';
    badge.textContent = twoFactor.required ? 'Exigée — non configurée' : 'Désactivée';
    desc.textContent = twoFactor.required
      ? 'L\'administrateur exige la double authentification : activez-la pour sécuriser votre compte. ' +
        'Vous restez libre de vous connecter sans, mais l\'invitation reviendra.'
      : 'Ajoutez un code à usage unique en plus de votre mot de passe. ' +
        'Un premier code valide est exigé avant activation : impossible de vous enfermer dehors.';
  }
}

/**
 * Ce qui reste de « Figer mon accueil » dans le profil : le bouton d'accès.
 *
 * L'interrupteur lui-même a rejoint le panneau « Personnaliser l'accueil » au
 * lot 26 — c'est un réglage de disposition, il vit avec les autres. Le profil
 * garde le bouton qui y mène, et le grise quand l'administrateur a retiré la
 * personnalisation : sinon on ouvrirait un panneau qui ne sert plus à rien.
 */
function renderHomeLock() {
  const access = state.me.home || { adminAllowed: true, personalLock: false };
  const bouton = $('profil-home-open');
  if (bouton) {
    bouton.disabled = !access.adminAllowed;
    bouton.title = access.adminAllowed
      ? 'Blocs, disposition, et le verrou qui fige le tout'
      : 'La personnalisation de l\'accueil est désactivée par l\'administrateur';
  }
}

/**
 * Pose ou retire « Figer mon accueil », et REDESSINE ce qui en dépend.
 *
 * ─── Le défaut du lot 26, et ce qui le rendait invisible à la relecture ──────
 *
 * Poser la variable ne suffit pas : il faut relancer les rendus qui la lisent.
 * `home.access.canCustomize` commande deux choses, et deux seulement — les
 * poignées de déplacement et les sélecteurs de largeur de la GRILLE
 * (`renderHomeWidgets`), et les cases, les flèches et la note du PANNEAU
 * (`renderHomePanel`). Aucun des deux ne se relançait ici.
 *
 * Tant que l'interrupteur vivait dans Profil → Général, personne ne le voyait :
 * on quittait le profil pour revenir à l'accueil, et ce retour redessinait tout.
 * Le lot 26 a déplacé l'interrupteur DANS le panneau — on ne quitte plus rien,
 * et l'accueil restait donc modifiable après avoir été figé, jusqu'à ce qu'on
 * ferme puis rouvre le panneau.
 *
 * Mesuré dans un vrai navigateur : après le clic, les six blocs restaient
 * déplaçables, l'interrupteur ne basculait même pas et le badge affichait
 * toujours « Accueil modifiable ». Seul le message de confirmation apparaissait
 * — et le serveur, lui, avait bien enregistré le verrou dès le premier clic.
 * L'écran mentait, pas la base.
 *
 * `home.data` peut être nul : ce panneau appartient à l'accueil, mais rien
 * n'interdit d'arriver ici avant le premier chargement de `/api/home`.
 */
async function toggleHomeLock() {
  const access = state.me.home || {};
  if (!access.adminAllowed) {
    return void showToast('La personnalisation de l\'accueil est désactivée par l\'administrateur.');
  }
  try {
    const { user } = await api('/auth/profile', {
      method: 'PATCH',
      body: { homeLocked: !access.personalLock },
    });
    state.me = user;
    home.access = user.home;
    renderHomeLock();
    renderCustomizeButton();
    if (home.data) {
      renderHomeWidgets();
      renderHomePanel();
    }
    showToast(user.home.personalLock ? 'Accueil figé' : 'Accueil de nouveau modifiable');
  } catch (err) {
    showToast(err.message);
  }
}

/**
 * Être prévenu quand crabe a quelque chose à dire (lot 26, refondu au lot 66).
 *
 * ─── Pourquoi cet écran a été refait ─────────────────────────────────────────
 *
 * Il promettait « votre navigateur vous demandera l'autorisation la première
 * fois », et le navigateur n'a jamais rien demandé. Mesuré au lot 66 dans
 * Firefox 153 et Chromium 151 : sur une adresse en `http://`, `isSecureContext`
 * vaut faux et `Notification.permission` vaut **« refusée » dès le premier
 * instant**. L'ancien code ne demandait l'autorisation que si la permission
 * valait « jamais demandée » — condition qui n'était jamais vraie. Personne
 * n'était en faute : la question ne pouvait tout simplement pas être posée.
 *
 * Un écran qui promet ce qu'il ne peut pas tenir est pire qu'un écran muet :
 * on attend, et on n'apprend rien. Celui-ci dit donc l'état RÉEL de chaque
 * canal, et ce qu'il faudrait faire pour le lever — y compris quand le geste
 * n'appartient pas à crabe.
 *
 * ─── Ce que chaque canal vaut vraiment, dit sans détour ──────────────────────
 *
 * L'e-mail est la voie fiable : c'est la seule qui atteigne quelqu'un qui n'a
 * pas crabe ouvert. Il est activé par défaut, parce qu'un connecteur peut
 * tomber en panne et le rester des mois sans que personne ne s'en aperçoive.
 *
 * La notification du navigateur est un COMPLÉMENT : crabe n'a pas de
 * notification poussée, elle ne peut donc apparaître que si une page de crabe
 * est ouverte au moment où l'échec est relevé. La présenter comme une
 * surveillance serait un mensonge — quelqu'un pourrait s'y fier et rater
 * exactement ce qu'il voulait savoir.
 */

/**
 * L'état réel de la permission du navigateur — mesuré, jamais supposé.
 *
 * Quatre états, et un seul d'entre eux se rattrape depuis crabe :
 *
 *   - `absente`     : ce navigateur ne connaît pas les notifications ;
 *   - `non-securise`: l'adresse n'est pas un contexte sûr. Les navigateurs
 *     réservent les notifications à `https://` et à `localhost` ; sur `http://`
 *     ils refusent AVANT de poser la question. Rien dans crabe ne peut le
 *     lever ;
 *   - `a-demander`  : jamais demandée. C'est le seul cas où un bouton sert ;
 *   - `accordee` / `refusee` : la personne a déjà répondu. Un refus ne se
 *     redemande pas — les navigateurs l'interdisent, il faut passer par leurs
 *     réglages.
 *
 * @returns {'absente'|'non-securise'|'a-demander'|'accordee'|'refusee'}
 */
function etatPermissionNavigateur() {
  if (typeof Notification === 'undefined') return 'absente';
  // L'ordre compte : sur une origine non sûre la permission vaut déjà
  // « refusée », et conclure au refus ferait accuser les réglages du
  // navigateur pour un problème d'adresse.
  if (typeof window !== 'undefined' && window.isSecureContext === false) return 'non-securise';
  if (Notification.permission === 'granted') return 'accordee';
  if (Notification.permission === 'denied') return 'refusee';
  return 'a-demander';
}

/** Ce canal peut-il réellement délivrer quelque chose, ici et maintenant ? */
function canauxUtilisables() {
  const reglages = prefs.values || {};
  const emailVoulu = reglages['notifications.echecs.email'] !== false;
  const navigateurVoulu = reglages['notifications.echecs.navigateur'] === true;
  const permission = etatPermissionNavigateur();
  return {
    emailVoulu,
    navigateurVoulu,
    permission,
    emailPossible: emailVoulu && !!state.smtpConfigured && !!state.me?.email,
    navigateurPossible: navigateurVoulu && permission === 'accordee',
  };
}

function renderNotificationsReglage() {
  const zone = $('profil-notifications');
  if (!zone) return;
  const c = canauxUtilisables();

  // ─── La phrase la plus utile de l'écran ──────────────────────────────────
  // Deux interrupteurs allumés ne prouvent rien : ce qui compte est de savoir
  // si quelque chose peut ARRIVER. Quand la réponse est non, elle se dit en
  // premier, et elle dit lequel des deux canaux rattraper.
  let verdict = '';
  if (!c.emailPossible && !c.navigateurPossible) {
    const cause = !c.emailVoulu
      ? 'l\'envoi par e-mail est éteint ci-dessous'
      : !state.smtpConfigured
        ? 'aucun serveur d\'envoi n\'est configuré sur cette installation'
        : !state.me?.email
          ? 'aucune adresse e-mail n\'est renseignée sur ce compte'
          : 'l\'envoi par e-mail est indisponible';
    verdict = `
      <div class="notif-verdict notif-verdict-ko" role="status">
        <strong>Aujourd'hui, aucune notification ne peut vous parvenir.</strong>
        Par e-mail : ${cause}. Par notification du navigateur :
        ${phrasePermissionCourte(c.permission)}
      </div>`;
  } else {
    const voies = [];
    if (c.emailPossible) voies.push(`par e-mail à ${esc(state.me.email)}`);
    if (c.navigateurPossible) voies.push('par notification du navigateur');
    verdict = `
      <div class="notif-verdict notif-verdict-ok" role="status">
        Vous serez prévenu ${voies.join(' et ')}.
      </div>`;
  }

  zone.innerHTML = `
    <h2 class="carte-titre">Être prévenu quand crabe a quelque chose à dire</h2>
    <div class="profil-desc">
      Trois moments, pas trente : une récupération <strong>automatique</strong> qui échoue,
      une série de récupérations lancée à la main qui se termine, et un renommage des
      documents qui se termine. Rien pour une récupération réussie lancée depuis cet
      écran — son résultat est déjà sous vos yeux. Si plusieurs services échouent au même
      passage, vous recevez un seul message avec la liste.
    </div>
    ${verdict}
    <div class="notif-canal">
      <span class="notif-canal-label">Par e-mail</span>
      <div class="toggle ${c.emailVoulu ? 'on' : ''}" role="switch"
           aria-checked="${c.emailVoulu ? 'true' : 'false'}" aria-label="Être prévenu par e-mail"
           onclick="basculerNotification('email', ${!c.emailVoulu})"><div class="knob"></div></div>
    </div>
    <div class="profil-desc">${etatEmailHtml(c)}</div>
    <div class="notif-canal">
      <span class="notif-canal-label">Par notification du navigateur</span>
      <div class="toggle ${c.navigateurVoulu ? 'on' : ''}" role="switch"
           aria-checked="${c.navigateurVoulu ? 'true' : 'false'}"
           aria-label="Être prévenu par notification du navigateur"
           onclick="basculerNotification('navigateur', ${!c.navigateurVoulu})"><div class="knob"></div></div>
    </div>
    <div class="profil-desc">${etatNavigateurHtml(c)}</div>`;
}

/** L'état du canal e-mail, en une phrase qui dit quoi faire. */
function etatEmailHtml(c) {
  if (!c.emailVoulu) {
    return 'Éteint : aucun message ne partira. C\'est pourtant la seule voie qui vous '
      + 'atteigne quand crabe n\'est pas ouvert.';
  }
  if (!state.smtpConfigured) {
    return '<strong>Aucun serveur d\'envoi n\'est configuré sur cette installation</strong> : '
      + 'rien ne peut partir. Demandez-le à votre administrateur — cela se règle dans '
      + 'Administration → SMTP.';
  }
  if (!state.me?.email) {
    return '<strong>Aucune adresse e-mail n\'est renseignée sur ce compte</strong> : '
      + 'renseignez-la ci-dessus, sinon rien ne peut partir.';
  }
  return `Les messages partiront à ${esc(state.me.email)}.`;
}

/** Le refus, en quelques mots, pour le verdict d'en-tête. */
function phrasePermissionCourte(permission) {
  return {
    absente: 'ce navigateur ne sait pas les afficher',
    'non-securise': 'impossible sur une adresse en http://',
    'a-demander': 'l\'autorisation n\'a pas encore été demandée',
    refusee: 'votre navigateur les a refusées',
    accordee: 'l\'interrupteur ci-dessous est éteint',
  }[permission] || 'indisponible';
}

/**
 * L'état du canal navigateur, en toutes lettres — et le bouton QUAND il sert.
 *
 * L'autorisation ne se demande jamais au chargement de la page : les
 * navigateurs modernes refusent une demande qui ne suit pas un geste, et une
 * question surgie toute seule est de toute façon une question à laquelle on
 * répond « non ». D'où un bouton, et seulement dans le cas où il peut aboutir.
 */
function etatNavigateurHtml(c) {
  const commun = 'En complément de l\'e-mail, jamais à sa place : cette notification ne peut '
    + 'apparaître que si crabe est ouvert dans un onglet au moment où l\'événement est '
    + 'constaté.';

  if (c.permission === 'non-securise') {
    return `${commun}<br>
      <strong>Sur cette adresse, elles ne peuvent pas fonctionner.</strong>
      Vous ouvrez crabe en <code>http://</code>, et les navigateurs réservent les
      notifications aux adresses sécurisées (<code>https://</code>) ainsi qu'à
      <code>localhost</code> : votre navigateur refuse <em>avant même</em> de vous poser la
      question — c'est pourquoi il ne vous a jamais rien demandé. Ce n'est pas un défaut de
      crabe, et rien dans crabe ne peut le lever : il faudrait que l'adresse de crabe soit
      servie en <code>https://</code>, ce qui se règle sur la passerelle qui la publie.
      En attendant, l'e-mail reste la voie qui fonctionne.`;
  }
  if (c.permission === 'absente') {
    return `${commun}<br><strong>Ce navigateur ne sait pas afficher de notifications</strong> :
      l'interrupteur ci-dessus restera sans effet.`;
  }
  if (c.permission === 'refusee') {
    return `${commun}<br>
      <strong>Votre navigateur a refusé les notifications pour ce site.</strong>
      crabe ne peut plus vous le redemander — les navigateurs l'interdisent une fois qu'on a
      répondu. Pour revenir dessus : ouvrez les réglages du site dans votre navigateur
      (le cadenas ou l'icône à gauche de l'adresse), remettez « Notifications » sur
      « Demander », puis revenez ici.`;
  }
  if (c.permission === 'accordee') {
    return `${commun}<br>Autorisation <strong>accordée</strong> pour ce site.${
      c.navigateurVoulu ? '' : ' Allumez l\'interrupteur ci-dessus pour vous en servir.'
    }`;
  }
  // 'a-demander' : le seul cas où un bouton peut aboutir.
  return `${commun}<br>
    L'autorisation <strong>n'a jamais été demandée</strong> à votre navigateur.
    <button class="profil-btn" style="margin-top:8px;"
            onclick="demanderAutorisationNotifications(this)">Autoriser les notifications</button>`;
}

/**
 * Demande l'autorisation au navigateur — sur un geste, et sur un geste seul.
 *
 * Ne touche à aucun réglage : allumer l'interrupteur reste un choix distinct.
 * Quelle que soit la réponse, l'écran est redessiné pour dire l'état réel.
 */
async function demanderAutorisationNotifications(bouton) {
  if (etatPermissionNavigateur() !== 'a-demander') return void renderNotificationsReglage();
  if (bouton) bouton.disabled = true;
  try {
    await Notification.requestPermission();
  } catch {
    // Un navigateur qui refuse jusqu'à la question : l'état relu ci-dessous
    // dira ce qu'il en est, sans que crabe ait à le deviner.
  }
  renderNotificationsReglage();
  const etat = etatPermissionNavigateur();
  showToast(
    etat === 'accordee'
      ? 'Notifications autorisées par votre navigateur.'
      : etat === 'refusee'
        ? 'Votre navigateur a refusé. Rouvrez l\'autorisation dans ses réglages de site.'
        : 'Aucune réponse du navigateur.'
  );
}

/** Change un canal de notification, et le confirme. */
async function basculerNotification(canal, valeur) {
  const cle = canal === 'email' ? 'notifications.echecs.email' : 'notifications.echecs.navigateur';

  // L'autorisation se demande AVANT d'enregistrer, et le clic sur
  // l'interrupteur EST le geste que les navigateurs exigent. On ne la demande
  // que si elle peut aboutir : sur une adresse non sûre, `requestPermission()`
  // rend « refusée » sans rien afficher, et l'interrupteur resterait allumé
  // sur rien du tout — ce que l'aide dit désormais en toutes lettres.
  if (canal === 'navigateur' && valeur && etatPermissionNavigateur() === 'a-demander') {
    try {
      await Notification.requestPermission();
    } catch {
      // L'aide sous l'interrupteur expliquera pourquoi rien n'apparaît.
    }
  }

  try {
    const res = await api('/users/me/preferences', {
      method: 'PUT',
      body: { preferences: { [cle]: valeur } },
    });
    prefs.values = res.preferences || prefs.values;
    renderNotificationsReglage();
    showToast(valeur ? 'Notification activée.' : 'Notification désactivée.');
  } catch (err) {
    showToast(err.message);
  }
}

/**
 * Relève les échecs planifiés non vus, et les montre si le compte l'a demandé.
 *
 * ⚠ Le relevé se fait à l'ouverture d'un écran, pas en boucle : crabe n'a pas
 * de notification poussée, et interroger le serveur toutes les dix secondes
 * pour un événement qui survient une fois par nuit serait payer cher un
 * décalage de quelques minutes. C'est la limite du canal, elle est écrite dans
 * son aide.
 */
async function releverNotifications() {
  if (prefs.values?.['notifications.echecs.navigateur'] !== true) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;

  try {
    const { notifications: liste } = await api('/users/me/notifications');
    if (!liste?.length) return;

    for (const n of liste) {
      const detail = (n.items || []).map((i) => `${i.nom} — ${i.message}`).join('\n');
      // `tag` : deux relevés successifs de la même notification remplacent
      // l'ancienne au lieu d'en empiler une deuxième.
      new Notification(n.title, { body: detail.slice(0, 400), tag: `crabe-${n.id}` });
    }
    await api('/users/me/notifications/seen', {
      method: 'POST',
      body: { ids: liste.map((n) => n.id) },
    });
  } catch {
    // Une notification qui ne s'affiche pas ne doit jamais empêcher un écran
    // de se dessiner : on passe, la trace reste en base et « Suivi actions »
    // sur l'accueil montre le même échec.
  }
}

// ---------------------------------------------------------------------------
// L'écran « Vos notifications » (lot 76) et l'aperçu sous la cloche (lot 79)
//
// Mesuré avant le lot 76 : quinze notifications écrites en base depuis le
// lot 66, TOUTES non lues — les e-mails partaient, mais rien DANS
// l'application ne les rattrapait, et la notification du navigateur est
// morte-née sur une adresse en http:// (permission « refusée » d'emblée,
// mesurée au lot 66). Cet écran est le rattrapage : la liste vient de la base
// locale — aucune sonde réseau — la plus récente en tête, et chaque ligne
// mène à l'écran concerné.
//
// Le lot 79 ajoute deux choses :
//   - un APERÇU ancré sous la cloche : un clic ouvre les dernières non lues
//     (titre, une ligne de détail, ancienneté) avec un lien vers l'écran
//     complet ; il se ferme au clic à côté, à Échap et à la navigation ;
//   - la SUPPRESSION : une croix par ligne (geste unitaire, sans
//     confirmation — irréversible mais de faible enjeu), et « Tout
//     supprimer » sur l'écran complet, qui demande confirmation.
//
// Une notification dont l'objet a disparu (service désinstallé) reste lisible
// — son nom a été écrit avec elle, c'est l'acquis du lot 75 sur le journal de
// stockage.
// ---------------------------------------------------------------------------

const notifs = { data: [] };

/** Au-delà, l'aperçu renverrait un ascenseur : l'écran complet est à un clic. */
const APERCU_NOTIFS_MAX = 5;

/** L'état du panneau sous la cloche — fermé tant que personne ne clique. */
const panneauNotifs = { ouvert: false };

/** La pastille de la cloche : le NOMBRE de non-lues, rien au-dessous de une. */
function majBadgeNotifications(nonLues) {
  const badge = $('tb-notifs-count');
  if (!badge) return;
  const n = Number(nonLues) || 0;
  badge.style.display = n > 0 ? '' : 'none';
  badge.textContent = n > 99 ? '99+' : String(n);
}

/** Relève le compte des non-lues au démarrage, sans bloquer l'accueil. */
async function releverBadgeNotifications() {
  try {
    const { nonLues } = await api('/users/me/notifications/liste');
    majBadgeNotifications(nonLues);
  } catch {
    // Une cloche muette vaut mieux qu'un démarrage cassé : la liste reste
    // atteignable par l'écran lui-même.
  }
}

/**
 * La ligne qui dit pourquoi AUCUNE alerte du navigateur n'accompagne cet
 * écran — seulement quand c'est vrai (adresse non sécurisée). Le geste qui
 * les débloquerait est du ressort de qui héberge crabe, pas de crabe : on le
 * dit pour que personne ne cherche un réglage qui n'existe pas.
 */
function noteContexteNotifications(contexteSur) {
  if (contexteSur) return '';
  return 'Les alertes du navigateur ne peuvent pas fonctionner sur cette adresse : elle est '
    + 'servie en « http:// », et les navigateurs les réservent aux adresses sécurisées '
    + '(« https:// »). Les activer est un réglage de la machine qui héberge crabe, pas de '
    + 'crabe lui-même. Cet écran et les e-mails disent la même chose, sans rien manquer.';
}

/** Ce qu'une notification propose comme destination d'un clic. */
function cibleNotification(item) {
  if (!item?.id || item.id === 'chantier') {
    return { libelle: 'Voir les chantiers de fichiers', action: 'chantier', id: '' };
  }
  return { libelle: 'Ouvrir la fiche du service', action: 'connecteur', id: String(item.id) };
}

/** Une notification, prête à afficher. Pure : prouvable hors navigateur. */
function notificationHtml(n) {
  const nonLue = !n.seenAt;
  const lignes = (n.items || [])
    .filter((i) => i && (i.nom || i.message))
    .map((i) => {
      const cible = cibleNotification(i);
      return `<div class="notif-ligne">${esc(i.nom || i.id || '')}${
        i.message ? ` — ${esc(i.message)}` : ''
      } <a href="#" onclick="ouvrirCibleNotification('${esc(cible.action)}', '${esc(cible.id)}'); return false;">${esc(cible.libelle)}</a></div>`;
    })
    .join('');
  return `<div class="notif-item ${nonLue ? 'non-lue' : ''}" id="notif-${n.id}">
    <div class="notif-tete">
      <span class="notif-titre">${esc(n.title)}</span>
      <span class="notif-date" title="${esc(fmt.exact(n.createdAt))}">${esc(fmt.dateTime(n.createdAt))}</span>
      <button class="notif-croix" aria-label="Supprimer cette notification"
              title="Supprimer cette notification"
              onclick="supprimerNotifications([${Number(n.id)}])">✕</button>
    </div>
    ${lignes ? `<div class="notif-lignes">${lignes}</div>` : ''}
    <div class="notif-actions">
      ${nonLue
        ? `<button class="btn-mini" onclick="marquerNotificationsLues([${Number(n.id)}])">Marquer comme lu</button>`
        : '<span class="text-faint">Lue</span>'}
    </div>
  </div>`;
}

/**
 * L'aperçu sous la cloche (lot 79) : les dernières non lues — titre, une
 * ligne de détail, l'ancienneté (« il y a 13 h ») — chacune avec sa croix, et
 * le lien vers l'écran complet en haut à droite. Pure : prouvable hors
 * navigateur, comme l'écran du lot 76.
 */
function apercuNotificationsHtml(liste, nonLues) {
  const dernieres = (liste || []).filter((n) => n && !n.seenAt).slice(0, APERCU_NOTIFS_MAX);
  const lignes = dernieres
    .map((n) => {
      const premier = (n.items || []).find((i) => i && (i.nom || i.message));
      const detail = premier
        ? `${premier.nom || premier.id || ''}${premier.message ? ` — ${premier.message}` : ''}`
        : '';
      return `<div class="notif-pan-item">
        <div class="notif-pan-texte">
          <div class="notif-pan-titre">${esc(n.title)}</div>
          ${detail ? `<div class="notif-pan-detail">${esc(detail)}</div>` : ''}
          <div class="notif-pan-age" title="${esc(fmt.exact(n.createdAt))}">${esc(fmt.relative(n.createdAt))}</div>
        </div>
        <button class="notif-croix" aria-label="Supprimer cette notification"
                title="Supprimer cette notification"
                onclick="supprimerNotifications([${Number(n.id)}])">✕</button>
      </div>`;
    })
    .join('');
  const surplus = Math.max(0, (Number(nonLues) || 0) - dernieres.length);
  return `<div class="notif-pan-tete">
      <span class="notif-pan-entete">Notifications</span>
      <a href="#" class="notif-pan-lien" onclick="ouvrirHistoriqueNotifications(); return false;">Tout l'historique</a>
    </div>
    ${lignes || '<div class="notif-pan-vide">Rien de non lu.</div>'}
    ${surplus ? `<div class="notif-pan-plus">… et ${surplus} autre(s) non lue(s) dans l'historique.</div>` : ''}`;
}

/** L'écran entier. `contexteSur` est injecté pour rester prouvable en test. */
function notificationsHtml(liste, nonLues, contexteSur) {
  const note = noteContexteNotifications(contexteSur);
  const outils = `<div class="notifs-outils">
      <span class="text-faint">${
        nonLues > 0
          ? `${nonLues} notification(s) non lue(s)`
          : 'Rien de non lu'
      }</span>
      <span>
        ${nonLues > 0 ? '<button class="btn-mini" onclick="marquerNotificationsLues(null)">Tout marquer comme lu</button>' : ''}
        ${liste.length ? '<button class="btn-mini" onclick="supprimerToutesNotifications()">Tout supprimer</button>' : ''}
      </span>
    </div>`;
  const corps = liste.length
    ? liste.map((n) => notificationHtml(n)).join('')
    : `<div class="empty-state">Aucune notification pour l'instant. crabe écrit ici ce qui
         s'est passé pendant que vous n'étiez pas là : une récupération planifiée qui échoue,
         une série de récupérations qui se termine, un long chantier qui s'achève.</div>`;
  return `${note ? `<div class="sec-note" style="margin-bottom:14px;">${esc(note)}</div>` : ''}
    ${outils}${corps}`;
}

async function renderNotifications() {
  const boite = $('notifs-content');
  if (!boite) return;
  try {
    const { notifications: liste, nonLues } = await api('/users/me/notifications/liste');
    notifs.data = liste || [];
    majBadgeNotifications(nonLues);
    boite.innerHTML = notificationsHtml(notifs.data, nonLues, window.isSecureContext === true);
  } catch (err) {
    boite.innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
  }
}

/**
 * Marque lu — certaines (`ids`) ou tout (`null`) — puis redessine.
 *
 * C'est le SEUL geste de l'écran : pas de suppression ici, encore moins en
 * masse. L'oubli définitif reste celui de la suppression du compte.
 */
async function marquerNotificationsLues(ids) {
  try {
    await api('/users/me/notifications/seen', {
      method: 'POST',
      body: ids ? { ids } : {},
    });
  } catch (err) {
    showToast(err.message);
  }
  await renderNotifications();
  if (panneauNotifs.ouvert) await remplirPanneauNotifications();
}

/**
 * Supprime des lignes — la croix (lot 79). Pas de confirmation : le geste est
 * unitaire et de faible enjeu, même s'il est irréversible. Le compteur de la
 * cloche se met à jour avec la réponse, sans second appel.
 */
async function supprimerNotifications(ids) {
  try {
    const { nonLues } = await api('/users/me/notifications/supprimer', {
      method: 'POST',
      body: { ids },
    });
    majBadgeNotifications(nonLues);
  } catch (err) {
    showToast(err.message);
  }
  if (panneauNotifs.ouvert) await remplirPanneauNotifications();
  if ($('view-notifications')?.classList.contains('active')) await renderNotifications();
}

/** Vide tout l'historique — irréversible ET global : confirmé d'abord. */
async function supprimerToutesNotifications() {
  if (!confirm('Supprimer toutes vos notifications ? Cette suppression est définitive.')) return;
  try {
    const { nonLues } = await api('/users/me/notifications/supprimer', {
      method: 'POST',
      body: { tout: true },
    });
    majBadgeNotifications(nonLues);
  } catch (err) {
    showToast(err.message);
  }
  if (panneauNotifs.ouvert) await remplirPanneauNotifications();
  await renderNotifications();
}

// ---------------------------------------------------------------------------
// Le panneau sous la cloche (lot 79) — conduite
// ---------------------------------------------------------------------------

/** Relit la liste (base locale, comme l'écran) et redessine l'aperçu. */
async function remplirPanneauNotifications() {
  const pan = $('notif-panneau');
  if (!pan) return;
  try {
    const { notifications: liste, nonLues } = await api('/users/me/notifications/liste');
    notifs.data = liste || [];
    majBadgeNotifications(nonLues);
    pan.innerHTML = apercuNotificationsHtml(notifs.data, nonLues);
  } catch (err) {
    pan.innerHTML = `<div class="notif-pan-vide">${esc(err.message)}</div>`;
  }
}

/** Le clic de la cloche : ouvre l'aperçu ancré sous elle, ou le referme. */
async function basculerPanneauNotifications() {
  if (panneauNotifs.ouvert) return void fermerPanneauNotifications();
  const pan = $('notif-panneau');
  const cloche = $('tb-notifs');
  if (!pan || !cloche) return;
  panneauNotifs.ouvert = true;
  cloche.setAttribute('aria-expanded', 'true');
  // Ancré SOUS la cloche : aligné sur son bord droit, jamais hors écran.
  const rect = cloche.getBoundingClientRect();
  pan.style.top = `${Math.round(rect.bottom + 10)}px`;
  pan.style.right = `${Math.round(Math.max(8, window.innerWidth - rect.right - 4))}px`;
  pan.innerHTML = '<div class="notif-pan-vide">Chargement…</div>';
  pan.style.display = '';
  // L'ouverture s'anime par la classe (voir style.css) ; sous
  // prefers-reduced-motion, la transition est coupée là-bas.
  requestAnimationFrame(() => pan.classList.add('ouvert'));
  await remplirPanneauNotifications();
}

function fermerPanneauNotifications() {
  const pan = $('notif-panneau');
  if (!pan || !panneauNotifs.ouvert) return;
  panneauNotifs.ouvert = false;
  pan.classList.remove('ouvert');
  pan.style.display = 'none';
  $('tb-notifs')?.setAttribute('aria-expanded', 'false');
}

/** Le lien « Tout l'historique » de l'aperçu : l'écran complet du lot 76. */
function ouvrirHistoriqueNotifications() {
  fermerPanneauNotifications();
  showView('notifications');
}

// Fermé au clic à côté : tout clic hors du panneau et hors de la cloche.
document.addEventListener('click', (event) => {
  if (!panneauNotifs.ouvert) return;
  const pan = $('notif-panneau');
  if (pan?.contains(event.target)) return;
  if ($('tb-notifs')?.contains(event.target)) return;
  fermerPanneauNotifications();
});

/**
 * Le clic d'une ligne : la fiche du service concerné, ou l'écran des chantiers
 * de fichiers. Un service désinstallé ne mène nulle part — on le DIT, et la
 * notification reste lisible telle quelle.
 */
async function ouvrirCibleNotification(action, id) {
  if (action === 'chantier') {
    showView('profil');
    const entree = document.querySelector('[data-ppage="fichiers"]');
    if (entree) showProfilPage('fichiers', entree);
    return;
  }
  if (!state.connectors.length) await loadConnectors();
  const connecteur = state.connectors.find((c) => c.id === id);
  if (!connecteur) {
    showToast('Ce service n\'est plus installé — la notification reste là pour mémoire.');
    return;
  }
  openModal(id);
}

function renderProfilGeneral() {
  const { me, policy } = state;
  $('profil-username').textContent = me.username;
  $('profil-role').textContent = me.roleName;
  $('profil-email').textContent = me.email || 'Aucune adresse renseignée';
  $('profil-phone').value = me.phone || '';
  $('profil-password-rule').textContent = policy.passwordRules;
  applyAvatar();
  renderOwn2fa();
  renderHomeLock();
  renderNotificationsReglage();
  // Le nombre de lignes par page a quitté cet écran au lot 20 : il est devenu
  // un réglage PAR BLOC, et sa place est là où l'on règle déjà les blocs —
  // dans « Personnaliser l'accueil ». Deux endroits pour régler la même page,
  // c'est un de trop.
  renderEmailPending();

  $('profil-avatar-note').textContent = fmt.settings.gravatarEnabled
    ? 'Gravatar est autorisé par l\'administrateur : si votre adresse e-mail a un avatar, il est utilisé. Sinon, vos initiales colorées.'
    : 'Gravatar est désactivé par l\'administrateur : vos initiales colorées sont utilisées, aucune requête ne sort du réseau local.';

  renderSecuriteDuCompte();
}

/**
 * La carte « Sécurité du compte » (lecture seule). Lot 108 : elle est à côté
 * de toutes les sections du Profil — rendue à chaque section ouverte, plus
 * seulement avec « Général ».
 */
function renderSecuriteDuCompte() {
  const { security, policy } = state;
  if (!$('security-block') || !security || !policy) return;
  const items = [
    {
      icon: '<rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/>',
      green: security.twoFactor,
      label: 'Double authentification',
      value: security.twoFactor
        ? 'Activée'
        : security.twoFactorMode === 'disabled'
          ? 'Désactivée par l\'administrateur'
          : 'Désactivée',
    },
    {
      icon: '<path d="M9 12l2 2 4-4"/><circle cx="12" cy="12" r="9"/>',
      green: true,
      label: 'Politique de mot de passe',
      value: policy.passwordComplexity === 'high' ? 'Forte' : policy.passwordComplexity === 'medium' ? 'Moyenne' : 'Faible',
    },
    {
      icon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
      green: false,
      label: 'Dernière connexion',
      value: security.lastLogin
        ? `${fmt.relative(security.lastLogin.date)} · ${security.lastLogin.ip}`
        : 'Première connexion',
    },
    {
      icon: '<rect x="4" y="3" width="16" height="14" rx="2"/><path d="M9 21h6"/>',
      green: false,
      label: 'Appareil actuel',
      value: security.currentDevice,
    },
  ];

  $('security-block').innerHTML = items
    .map(
      (item) => `
    <div class="sec-item">
      <div class="sec-item-icon ${item.green ? 'green' : ''}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${item.icon}</svg>
      </div>
      <div class="sec-item-body">
        <div class="sec-item-label">${esc(item.label)}</div>
        <div class="sec-item-val">${esc(item.value)}</div>
      </div>
    </div>`
    )
    .join('');
}

// ---------------------------------------------------------------------------
// Profil › Interface (lot 106)
//
// Comment « Mes documents » s'affiche pour CE compte — un réglage enregistré
// sur le compte (`users.documents_ui`), lu par `GET /api/auth/me` et écrit par
// `PATCH /api/auth/profile`, qui refuse tout ce qui n'est pas dans la liste.
//
// Depuis le lot 107, « Mes documents » lit ce réglage (`interfaceDocuments()`,
// lu par renderDocuments()) : les deux cartes se choisissent. L'interface de
// base reste le défaut, et le secours : l'explorateur porte, en pied de carte,
// un lien qui y ramène.
// ---------------------------------------------------------------------------

/** Les deux interfaces, leurs mots et leur croquis. `livree` : choisissable. */
const INTERFACES_DOCUMENTS = [
  {
    id: 'base',
    titre: 'Interface de base',
    aide: 'Les documents rangés par service, en cartes : l\'affichage actuel de crabe.',
    croquis: 'Cartes par service',
    livree: true,
  },
  {
    id: 'explorer',
    titre: 'Interface explorateur',
    aide: 'Un arbre des services et des années, une liste de fichiers et un panneau de détail, comme un explorateur de fichiers.',
    croquis: 'Arbre · liste · détail',
    livree: true,
  },
];

/** La carte d'une interface : un bouton radio, grisé tant qu'elle n'est pas livrée. */
function carteInterface(choix, actuelle) {
  const coche = choix.id === actuelle;
  return `<button type="button" role="radio" class="interface-carte" aria-checked="${coche ? 'true' : 'false'}"
            id="interface-${esc(choix.id)}" ${choix.livree ? `onclick="choisirInterfaceDocuments('${esc(choix.id)}')"` : 'disabled aria-disabled="true"'}>
    <span class="interface-croquis" aria-hidden="true">${esc(choix.croquis)}</span>
    <span class="interface-titre"><span class="interface-radio" aria-hidden="true"></span>${esc(choix.titre)}${
      choix.livree ? '' : ' <span class="badge-pill gray">Arrive bientôt</span>'}</span>
    <span class="interface-aide">${esc(choix.aide)}</span>
  </button>`;
}

/** La phrase d'état, sous les cartes. */
function etatInterface(actuelle) {
  const choix = INTERFACES_DOCUMENTS.find((c) => c.id === actuelle) || INTERFACES_DOCUMENTS[0];
  if (!choix.livree) {
    return `Actuellement : ${choix.titre}. Elle arrive avec une prochaine version de crabe : `
      + 'en attendant, « Mes documents » garde l\'interface de base.';
  }
  return `Actuellement : ${choix.titre}.`;
}

function renderProfilInterface() {
  const actuelle = state.me?.documentsUi || 'base';
  const zone = $('interface-choix');
  if (!zone) return;
  zone.innerHTML = INTERFACES_DOCUMENTS.map((c) => carteInterface(c, actuelle)).join('');
  $('interface-etat').textContent = etatInterface(actuelle);
}

/** Le clic d'une carte : enregistré sur le compte, puis dit. */
async function choisirInterfaceDocuments(id) {
  const choix = INTERFACES_DOCUMENTS.find((c) => c.id === id);
  if (!choix || !choix.livree) return;
  try {
    const { user } = await api('/auth/profile', { method: 'PATCH', body: { documentsUi: id } });
    state.me = user;
    renderProfilInterface();
    $('interface-etat').textContent = `${choix.titre} — enregistrée sur votre compte.`;
    showToast(`Interface des documents : ${choix.titre} (enregistrée sur votre compte)`);
  } catch (err) {
    $('interface-etat').textContent = err.message;
    showToast(err.message);
  }
}

async function saveProfilField(field, value) {
  try {
    const { user } = await api('/auth/profile', { method: 'PATCH', body: { [field]: value } });
    state.me = user;
    showToast('Profil mis à jour');
  } catch (err) {
    showToast(err.message);
  }
}

function openAvatarPicker() {
  const palette = ['#e0693a', '#4caf7d', '#5b9bd8', '#6c5ce7', '#e0a83a', '#c8102e', '#00a0af'];
  openGenericModal({
    title: "Couleur de l'avatar",
    sub: fmt.settings.gravatarEnabled
      ? 'Gravatar prime s\'il existe pour votre adresse ; sinon, ces initiales colorées.'
      : 'Les initiales de votre identifiant sont utilisées comme image.',
    body: `<div style="display:flex;gap:10px;flex-wrap:wrap;margin:8px 0 4px;">
      ${palette
        .map(
          (color) =>
            `<button type="button" data-color="${color}" class="avatar-swatch"
               style="width:38px;height:38px;border-radius:50%;border:2px solid var(--border-strong);background:${color};"></button>`
        )
        .join('')}
    </div>`,
    actions: [{ label: 'Fermer', class: 'btn-secondary', onClick: closeGenericModal }],
  });

  document.querySelectorAll('.avatar-swatch').forEach((swatch) => {
    swatch.onclick = async () => {
      await saveProfilField('avatarColor', swatch.dataset.color);
      applyAvatar();
      closeGenericModal();
    };
  });
}

/**
 * Pose l'avatar (Gravatar ou initiales) partout où il apparaît.
 * Chaque conteneur est réécrit entièrement : aucune fonction ne doit dépendre
 * d'un élément interne, il n'existe plus après le premier appel.
 */
function applyAvatar() {
  const { me } = state;
  for (const [id, size] of [
    ['tb-avatar', 34],
    ['home-avatar', 52],
    ['profil-avatar', 64],
  ]) {
    const el = $(id);
    if (el) el.innerHTML = avatarHtml(me, { size });
  }
}

/**
 * Page « Stockage » du profil.
 *
 * Grand chiffre = ce que les documents du compte pèsent — une seule valeur,
 * parce que chaque destination en reçoit une copie complète et identique.
 * L'espace disponible ne s'affiche que là où il est vrai : destination par
 * destination, mesuré et daté. Jusqu'au lot 59 cette page additionnait les
 * capacités d'un NAS et de deux clouds en un faux total commun (« sur
 * 4.89 To », « 31.4 % occupé ») : plus aucun cumul, plus aucun pourcentage
 * global — moins de chiffres, plus de sens.
 */
async function renderProfilStorage() {
  const usage = await api('/connectors/me/storage');
  $('my-storage-quota').innerHTML = quotaCard(usage) + quotaSplit(usage) + choixDestinations(usage);
  $('my-storage-rows').innerHTML = `
    <div class="storage-row"><div class="storage-row-name">Factures récupérées ce mois-ci</div><div class="storage-row-val">${usage.filesThisMonth} document(s)</div></div>
    <div class="storage-row"><div class="storage-row-name">Total de factures stockées</div><div class="storage-row-val">${usage.files} document(s)</div></div>
    <div class="storage-row"><div class="storage-row-name">Dernière synchronisation</div><div class="storage-row-val">${esc(fmt.relative(usage.lastFetchAt))}</div></div>`;
}

/**
 * Page « Fichiers » du profil (lot 56).
 *
 * Le nom des documents déposés est un RÉGLAGE : deux conventions, deux blocs,
 * et le choix se comprend sans documentation — chaque bloc montre un exemple
 * et des chiffres MESURÉS sur les documents du compte, jamais estimés.
 *
 * Changer de convention ne renomme rien tout seul : le réglage décrit ce que
 * crabe produira pour les PROCHAINS documents. L'harmonisation de l'existant
 * est un geste séparé, plus bas sur la même page — et tant qu'il n'est pas
 * fait, la page dit le mélange plutôt que de le laisser découvrir sur le
 * stockage.
 */
async function renderProfilFichiers() {
  const data = await api('/users/me/fichiers');
  const active = data.convention;
  const h = data.harmonisation || {};

  $('fichiers-conventions').innerHTML = `
    <div class="convention-grid">
      ${data.conventions
        .map((c) => {
          const mesure = data.mesures[c.id] || { total: 0, conformes: 0, aRenommer: 0 };
          const estActive = c.id === active;
          return `
      <div class="convention-card ${estActive ? 'active' : ''}">
        <div class="convention-head">
          <div class="convention-title">${esc(c.titre)}</div>
          ${estActive ? '<span class="badge-pill green">Activé</span>' : ''}
        </div>
        <div class="convention-exemple"><code>${esc(c.exemple)}</code></div>
        <div class="convention-desc">${esc(c.description)}</div>
        <div class="convention-mesure">
          ${fmt.number(mesure.conformes)} de vos ${fmt.number(mesure.total)} documents déposés
          portent déjà cette forme${mesure.aRenommer
            ? ` · ${fmt.number(mesure.aRenommer)} seraient à renommer`
            : ''}.
        </div>
        <button class="btn-primary" ${estActive || h.running ? 'disabled' : ''}
                onclick="choisirConvention('${esc(c.id)}', '${esc(c.titre)}')">Appliquer</button>
      </div>`;
        })
        .join('')}
    </div>
    <div class="sec-note" style="margin-top:14px;">
      Changer de convention ne renomme pas les documents déjà déposés : elle vaut pour les
      prochains. Pour aligner l'existant, lancez le renommage ci-dessous — sinon, les deux
      formes cohabiteront dans vos dossiers.
    </div>`;

  $('fichiers-harmonisation').innerHTML = blocHarmonisation(data);

  // Pendant qu'un chantier tourne, la page se rafraîchit toute seule — mais
  // seulement tant qu'elle est encore celle qu'on regarde.
  if (h.running) {
    setTimeout(() => {
      if ($('ppage-fichiers').classList.contains('active')) renderProfilFichiers().catch(() => {});
    }, 2500);
  }
}

/** Le bloc « Renommer les documents déjà déposés » : état, refus, progression. */
function blocHarmonisation(data) {
  const h = data.harmonisation || {};
  const journal = h.journal || {};
  const plan = data.plan || { aRenommer: 0, mouvements: 0, douteux: [], collisions: [] };
  const bloquants = plan.douteux.length + plan.collisions.length;

  let etatHtml = '';
  if (h.running) {
    const ou = h.total ? ` — ${fmt.number(h.faites)} sur ${fmt.number(h.total)}` : '';
    etatHtml = `
      <div class="sec-note" style="margin-top:12px;">
        <b>${h.phase === 'annulation' ? 'Annulation en cours' : 'Renommage en cours'}${ou}.</b><br>
        ${esc(h.message || '')}
        ${h.ligneEnCours ? `<br>Document en cours : <code>${esc(h.ligneEnCours)}</code>` : ''}
        ${h.ecartees ? `<br>${fmt.number(h.ecartees)} document(s) écarté(s) : ils ont changé pendant l'opération et seront re-mesurés au prochain lancement.` : ''}
      </div>`;
  } else if (h.refus) {
    etatHtml = `<div class="sec-note" style="margin-top:12px;color:var(--amber);">Le renommage n'a pas démarré : ${esc(h.refus)}</div>`;
  } else if (h.arret) {
    etatHtml = `<div class="sec-note" style="margin-top:12px;color:var(--red);">${esc(h.arret)}</div>`;
  } else if (journal.interrompu) {
    etatHtml = `
      <div class="sec-note" style="margin-top:12px;color:var(--amber);">
        Un renommage a été interrompu (${fmt.number(journal.lignesFinies)} document(s) déjà
        renommés, notés au journal). Rien n'est perdu : « Renommer maintenant » reprend où il
        en était, « Tout annuler » remet chaque document sous son ancien nom.
      </div>`;
  } else if (h.message && h.termineLe) {
    etatHtml = `<div class="sec-note" style="margin-top:12px;">${esc(h.message)}</div>`;
  }

  const casHtml = bloquants
    ? `
      <div class="sec-note" style="margin-top:12px;color:var(--amber);">
        ${plan.douteux.length ? `${fmt.number(plan.douteux.length)} document(s) dont le nom ne se laisse pas dériver — ils ne seront jamais renommés automatiquement :` : ''}
        ${plan.douteux.slice(0, 10).map((d) => `<br><code>${esc(d.filename)}</code> — ${esc(d.motif)}`).join('')}
        ${plan.douteux.length > 10 ? `<br>… et ${fmt.number(plan.douteux.length - 10)} autre(s).` : ''}
        ${plan.collisions.length ? `<br>${fmt.number(plan.collisions.length)} collision(s) : deux documents aboutiraient au même nom dans le même dossier.` : ''}
        <br>${plan.collisions.length
          ? 'Le renommage ne démarrera pas tant qu\'il reste une collision.'
          : '« Renommer quand même » renomme les autres et laisse ceux-ci sous leur nom actuel.'}
      </div>`
    : '';

  // Lot 108 : le bloc est une carte du Profil (#fichiers-harmonisation), son
  // titre en tête.
  return `
    <h2 class="carte-titre">Renommer les documents déjà déposés</h2>
    <p class="carte-sous-titre">Aligne l'existant sur la convention choisie — sur chaque destination, puis dans crabe</p>
    <div class="sec-note">
      ${plan.aRenommer
        ? `${fmt.number(plan.aRenommer)} document(s) seraient renommés, soit ${fmt.number(plan.mouvements)} mouvement(s) de fichiers
           sur vos destinations. Avant de commencer, crabe fait une sauvegarde de sa base et vérifie que chaque
           destination répond ; le moindre imprévu arrête tout net, et l'opération se reprend là où elle en était.`
        : 'Tous vos documents portent déjà la convention choisie — il n\'y a rien à renommer.'}
    </div>
    ${casHtml}
    ${etatHtml}
    <div style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap;">
      <button class="btn-primary" style="width:auto;padding:11px 18px;"
              ${h.running || bloquants || (!plan.aRenommer && !journal.interrompu) ? 'disabled' : ''}
              onclick="lancerHarmonisation(${plan.aRenommer}, ${plan.mouvements})">Renommer maintenant</button>${plan.douteux.length && !plan.collisions.length && (plan.aRenommer || journal.interrompu) && !h.running
        ? `<button class="btn-mini" style="padding:11px 18px;font-size:13px;"
                   onclick="lancerHarmonisation(${plan.aRenommer}, ${plan.mouvements}, ${plan.douteux.length})">Renommer quand même</button>`
        : ''}
      ${journal.annulable && !h.running
        ? `<button class="btn-mini danger" style="padding:11px 18px;font-size:13px;"
                   onclick="annulerHarmonisation(${journal.gestes})">Tout annuler — remettre les anciens noms</button>`
        : ''}
    </div>`;
}

/** « Appliquer » sur l'autre convention : confirmation explicite, puis réglage. */
async function choisirConvention(id, titre) {
  if (!confirm(
    `Nommer les prochains documents « ${titre.toLowerCase()} » ?\n\n`
    + 'Les documents déjà déposés gardent leur nom actuel : pour les aligner, il faudra '
    + 'lancer le renommage depuis cette page.'
  )) return;
  try {
    await api('/users/me/preferences', {
      method: 'PUT',
      body: { preferences: { 'fichiers.convention': id } },
    });
    showToast(`Convention appliquée : les prochains documents seront nommés ${titre.toLowerCase()}.`);
  } catch (err) {
    showToast(err.message);
  }
  renderProfilFichiers().catch(() => {});
}

/** Lance (ou reprend) le renommage de l'existant — après confirmation. */
async function lancerHarmonisation(aRenommer, mouvements, douteux = 0) {
  if (!confirm(
    `Renommer ${aRenommer} document(s) déjà déposés (${mouvements} mouvement(s) de fichiers sur vos destinations) ?\n\n`
    + (douteux ? `${douteux} document(s) au nom non reconnu garderont leur nom actuel.\n\n` : '')
    + 'crabe sauvegarde d\'abord sa base et vérifie que chaque destination répond. '
    + 'L\'opération peut être annulée ensuite depuis cette page.'
  )) return;
  try {
    await api('/users/me/fichiers/harmonisation', { method: 'POST', body: douteux ? { laisserDouteux: true } : undefined });
  } catch (err) {
    showToast(err.message);
  }
  renderProfilFichiers().catch(() => {});
}

/** Rejoue le journal à l'envers : chaque document retrouve son ancien nom. */
async function annulerHarmonisation(gestes) {
  if (!confirm(
    `Annuler le renommage : rejouer ${gestes} geste(s) à l'envers pour remettre chaque `
    + 'document sous son ancien nom ?'
  )) return;
  try {
    await api('/users/me/fichiers/harmonisation/annulation', { method: 'POST' });
  } catch (err) {
    showToast(err.message);
  }
  renderProfilFichiers().catch(() => {});
}

/**
 * Chiffres du haut : le poids des documents du compte, et rien d'autre.
 *
 * Pas de « sur X To » ni de « % occupé au total » : les destinations sont des
 * espaces séparés (un NAS, des clouds) qui reçoivent chacun la MÊME copie —
 * les additionner fabriquait un réservoir commun qui n'existe pas. L'espace
 * encore libre, lui, est vrai destination par destination : c'est la
 * répartition juste en dessous qui le porte, mesuré et daté.
 */
function quotaCard(usage) {
  const nb = (usage.destinations || []).length;
  const copie = nb > 1
    ? `Chacune de vos ${nb} destinations en garde une copie complète — l'espace encore libre de chacune est indiqué ci-dessous.`
    : 'Votre destination en garde la copie complète — son espace encore libre est indiqué ci-dessous.';

  return `
    <div class="quota-head">
      <div class="quota-used">${esc(fmt.bytes(usage.bytes))}</div>
      <div class="quota-of">${usage.files > 1 ? `vos ${fmt.number(usage.files)} documents` : 'vos documents'}</div>
    </div>
    <div class="quota-note">${esc(copie)}</div>`;
}

/** Répartition par destination active : une ligne, une part. */
function quotaSplit(usage) {
  const cards = usage.destinations || [];
  if (!cards.length) return '';

  return `
    <div class="quota-split">
      <div class="quota-split-title">Répartition par destination active</div>
      ${cards
        .map((d) => {
          const part = usage.bytes > 0 ? Math.round((d.bytes / usage.bytes) * 100) : 0;
          // « (mesuré il y a 3 min) » : la valeur est gardée quelques minutes
          // (lot 54), l'écran le dit plutôt que de la présenter comme
          // instantanée.
          const datee = d.space?.measuredAt ? ` (mesuré ${fmt.relative(d.space.measuredAt)})` : '';
          const libre = d.space?.known
            ? `${fmt.bytes(d.space.freeBytes)} disponibles${datee}`
            : `capacité inconnue — ${d.space?.reason || 'mesure indisponible'}${datee}`;
          return `
        <div class="quota-dest">
          <div class="quota-dest-icon" style="background:${esc(d.color)};">${esc(d.letter)}${logoHtml(d)}</div>
          <div class="quota-dest-main">
            <div class="quota-dest-name">${esc(d.name)}</div>
            <div class="quota-dest-sub">${d.files} document(s) · ${esc(libre)}</div>
          </div>
          <div class="quota-dest-val">${esc(fmt.bytes(d.bytes))}${
            usage.bytes > 0 ? ` · ${part} %` : ''
          }</div>
        </div>`;
        })
        .join('')}
    </div>`;
}

/**
 * « Où vont vos documents » — le choix des destinations, par compte (lot 24).
 *
 * ─── Ce que cet écran doit dire, et qu'aucun interrupteur ne dit seul ────────
 *
 * Jusqu'ici, chaque document partait vers TOUTES les destinations activées, et
 * personne n'avait son mot à dire. Ce bloc rend le choix — mais un choix mal
 * expliqué serait pire que pas de choix du tout, parce qu'il fait disparaître
 * des copies sans qu'on s'en aperçoive. Trois choses sont donc écrites :
 *
 *   - la destination principale ne se refuse pas, et pourquoi ;
 *   - décocher n'efface RIEN de ce qui est déjà là-bas ;
 *   - ce qui ne partira plus, ce sont les documents à venir.
 *
 * Ce qui n'apparaît pas ici : les destinations que l'administrateur n'a pas
 * activées. Elles n'existent pour personne, et proposer de choisir parmi elles
 * ferait espérer un rangement qui n'arrivera jamais.
 */
function choixDestinations(usage) {
  const cards = usage.destinations || [];
  const optionnelles = cards.filter((d) => !d.obligatoire);
  if (!optionnelles.length) return '';

  const ligne = (d) => `
    <label class="dest-choice ${d.obligatoire ? 'fixed' : ''}">
      <input type="checkbox" ${d.choisie ? 'checked' : ''} ${d.obligatoire ? 'disabled' : ''}
             onchange="basculerDestination('${esc(d.id)}', this.checked)">
      <span class="dest-choice-icon" style="background:${esc(d.color)};">${esc(d.letter)}${logoHtml(d)}</span>
      <span class="dest-choice-main">
        <span class="dest-choice-name">${esc(d.name)}</span>
        <span class="dest-choice-sub">${
          d.obligatoire
            ? 'Destination principale — elle reçoit toujours vos documents.'
            : d.choisie
              ? 'Reçoit une copie de chaque nouveau document.'
              : 'Ne reçoit plus rien de nouveau. Ce qui y est déjà y reste.'
        }</span>
      </span>
    </label>`;

  return `
    <div class="quota-split">
      <div class="quota-split-title">Où vont vos documents</div>
      <div class="field-help" style="margin-bottom:10px;">
        Chaque nouveau document est copié sur les destinations cochées ici. Décocher
        n'efface rien : les documents déjà déposés restent en place, seuls les
        suivants cessent d'y aller. Vous pouvez recocher à tout moment, puis utiliser
        « Synchroniser » pour rattraper ce qui manque.
      </div>
      ${cards.filter((d) => d.obligatoire).map(ligne).join('')}
      ${optionnelles.map(ligne).join('')}
    </div>`;
}

/** Coche ou décoche une destination pour ce compte, et redessine. */
async function basculerDestination(id, choisie) {
  // La liste vit dans les préférences du compte, comme tous les réglages
  // mémorisés ; on la relit avant d'y toucher plutôt que d'en garder une copie
  // qui pourrait dater d'un autre onglet.
  const refusees = (prefs.values['destinations.desactivees'] || []).filter((x) => x !== id);
  const suivant = choisie ? refusees : [...refusees, id];
  prefs.values['destinations.desactivees'] = suivant;
  savePref('destinations.desactivees', suivant, (message) => showToast(message));
  await renderProfilStorage();
}

async function renderProfilConnList() {
  await loadConnectors();
  renderViewToggle('profil-connecteurs-view-switch', 'profil-connecteurs', 'setProfilConnView');
  const items = installedConnectors();
  const list = $('profil-conn-list');

  if (!items.length) {
    list.innerHTML = '<div class="empty-state">Aucun connecteur installé.</div>';
    return;
  }

  list.innerHTML =
    viewMode('profil-connecteurs') === 'cards'
      ? `<div class="card-grid">${items.map(installedCard).join('')}</div>`
      : items.map(installedRow).join('');
}

function setProfilConnView(mode) {
  setViewMode('profil-connecteurs', mode);
  renderProfilConnList();
}

/** La pastille d'état d'un connecteur installé, en carte comme en ligne. */
function installedBadge(c) {
  // Un service en défaut porte l'étiquette de SA cause (lot 91) : la couleur
  // venait de `status`, rouge pour tout `error` — y compris une session
  // simplement expirée.
  const cause = causeDeSante(c.health);
  if (cause) return `<span class="cause-pill ${CAUSES_ECHEC[cause].classe}">${esc(c.health.title)}</span>`;
  const dot = c.health?.tone || statusDot(c.status);
  const ton = dot === 'green' ? 'green' : dot === 'amber' ? 'amber' : dot === 'gray' ? 'gray' : 'red';
  return `<span class="badge-pill ${ton}">${esc(c.health?.title || statusLabel(c.status))}</span>`;
}

/**
 * La cause d'échec qu'un état de santé exprime (lot 91), ou null. `health`
 * est calculé par le serveur à partir de la cause : ce n'est qu'une
 * correspondance de codes, jamais une lecture de message.
 */
function causeDeSante(health) {
  if (health?.code === 'connexion-refusee') return 'connexion-refusee';
  if (health?.code === 'session-expired') return 'session-expiree';
  if (health?.code === 'hors-ligne') return 'hors-ligne';
  if (health?.code === 'error') return 'echec';
  return null;
}

/**
 * Ce que la mise en pause CONSERVE (lot 82).
 *
 * ─── Pourquoi dire ce qui reste, et pas ce qui part ─────────────────────────
 *
 * Parce que rien ne part. La crainte, devant un interrupteur, c'est de perdre
 * quelque chose : la connexion au site — parfois ouverte à la main, dans la
 * fenêtre du navigateur, ce qui ne se refait pas d'un clic —, les documents
 * déjà rangés, les mois pas encore récupérés. Aucun des trois ne bouge. La
 * phrase le dit dans cet ordre-là, et elle s'affiche À CÔTÉ du geste plutôt
 * que dans une fenêtre de confirmation : le geste se défait d'un clic, une
 * confirmation ne ferait qu'ajouter du bruit devant un bouton réversible.
 */
const PAUSE_CONSERVE =
  'Rien n\'est perdu : sa connexion au site reste enregistrée, les documents déjà '
  + 'rangés ne bougent pas, et il rattrapera ce qu\'il aura manqué quand vous le '
  + 'rallumerez.';

/**
 * L'interrupteur de la vue Cartes.
 *
 * Un vrai `<button>`, et pas un `<div role="switch">` : lui seul se donne au
 * clavier (tabulation, Entrée, Espace) sans qu'on ait à réécrire ce que le
 * navigateur sait déjà faire. Le nom lu par un lecteur d'écran ne change pas
 * avec l'état — c'est `aria-checked` qui porte l'état, comme il se doit.
 */
function pauseSwitch(c) {
  const actif = !c.disabledAt;
  return `
        <button type="button" class="toggle${actif ? ' on' : ''}" role="switch"
                aria-checked="${actif ? 'true' : 'false'}"
                aria-label="Activer ou mettre en pause ${esc(c.name)}"
                title="${actif ? 'Mettre ce service en pause' : 'Rallumer ce service'}"
                onclick="basculerConnecteur('${esc(c.id)}', ${!actif}, this)"><span class="knob"></span></button>`;
}

/**
 * Les deux boutons de la vue Liste : celui de l'état courant est grisé — il
 * n'y a rien à faire —, l'autre est le geste. Une bascule d'un seul bouton
 * aurait obligé à deviner ce qu'il fait ; deux le disent.
 */
function pauseBoutons(c) {
  const actif = !c.disabledAt;
  const bouton = (label, vise, courant) =>
    `<button class="icon-btn${courant ? ' etat-courant' : ''}"`
    + (courant
      ? ' disabled aria-current="true" title="C\'est l\'état actuel de ce service.">'
      : ` onclick="basculerConnecteur('${esc(c.id)}', ${vise}, this)">`)
    + `${label}</button>`;
  return bouton('Activé', true, actif) + bouton('Désactivé', false, !actif);
}

/** La phrase, là où le geste se fait — sur la carte comme sur la ligne. */
function pauseNote(c) {
  if (!c.disabledAt) return '';
  return `<div class="pause-note">En pause (${esc(fmt.relative(c.disabledAt))}). ${esc(PAUSE_CONSERVE)}</div>`;
}

/** Les mêmes gestes des deux côtés : un seul endroit à corriger. */
function installedActions(c) {
  // ⚠ Grisé, pas retiré : un bouton qui disparaît fait douter de ce qu'on
  // vient de faire. Il revient de lui-même au rallumage.
  const enPause = !!c.disabledAt;
  const lancer = enPause
    ? '<button class="icon-btn" disabled '
      + 'title="Ce service est en pause — rallumez-le pour pouvoir le lancer.">Lancer maintenant</button>'
    : `<button class="icon-btn" onclick="runConnectorNow('${esc(c.id)}', this)">Lancer maintenant</button>`;
  return `
    <button class="icon-btn" onclick="reconfigureConnector('${esc(c.id)}')">Reconfigurer</button>
    ${c.health?.canSync !== false ? lancer : ''}`;
}

function installedRow(c) {
  return `
      <div class="installed-row${c.disabledAt ? ' en-pause' : ''}">
        <div class="badge-logo${classeIcone(c)}" style="background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}</div>
        <div class="ir-main">
          <div class="ir-name">${esc(c.name)}</div>
          <div class="ir-meta">Dernière exécution : ${esc(fmt.relative(c.lastRunAt))}</div>
        </div>
        ${installedBadge(c)}
        <div class="ir-actions">${pauseBoutons(c)}${installedActions(c)}</div>
        ${pauseNote(c)}
        ${horsLigneNote(c)}
      </div>`;
}

/**
 * Vue Liste (lot 111) : la dernière réussite et le prochain essai d'un site
 * hors ligne, sous la ligne entière — comme la phrase de la pause. Logée dans
 * `.ir-main`, elle écrasait le nom en colonne de quelques lettres (mesuré à
 * l'écran, 1280 px).
 */
function horsLigneNote(c) {
  const h = c.health?.horsLigne;
  if (!h) return '';
  return `<div class="ir-note">${esc(h.ligne)}${h.prochaine ? ` · prochain essai ${esc(h.prochaine)}` : ''}</div>`;
}

/**
 * Met un service de côté, ou le rallume (lot 82).
 *
 * Aucune confirmation : le geste est réversible d'un clic, dans les deux sens,
 * et une fenêtre de plus à fermer serait du bruit. Le retour, lui, est visible
 * — même patron que le Store, qui annonce « EDF désinstallé ».
 */
async function basculerConnecteur(id, actif, bouton) {
  const nom = state.connectors?.find?.((c) => c.id === id)?.name || 'Ce service';
  if (bouton) bouton.disabled = true;
  try {
    await api(`/connectors/${id}/activation`, { method: 'PUT', body: { actif } });
    await renderProfilConnList();
    showToast(
      actif
        ? `${nom} rallumé — il reprend son rythme habituel.`
        : `${nom} en pause — sa connexion et ses documents sont conservés.`
    );
  } catch (err) {
    // Le bouton reprend la main : sans ça, un refus laisserait l'écran figé
    // sur un interrupteur mort, et l'utilisateur sans second essai.
    if (bouton) bouton.disabled = false;
    showToast(err.message);
  }
}

/**
 * Le ou les comptes d'un service, nommés.
 *
 * ─── La panne que ça corrige (lot 26) ────────────────────────────────────────
 *
 * Cette ligne affichait « — » pour TOUS les services, depuis toujours :
 * l'identifiant de compte n'était simplement jamais envoyé au client. Signalé
 * comme « le compte n'est pas bon » — et il ne l'était pas, il n'était pas là.
 *
 * Un service peut en porter plusieurs : Infomaniak en a trois, avec des
 * factures distinctes, et n'en montrer qu'un revenait à cacher les deux autres.
 *
 * ─── Le nom seul, jamais l'identifiant (lot 97) ─────────────────────────────
 *
 * Jusqu'au lot 97, la ligne disait « nom · identifiant », ou l'identifiant
 * seul : mesuré le 06/10/2026, 23 cartes sur 45 montraient une adresse e-mail,
 * un numéro de sécurité sociale, un numéro fiscal, un numéro de téléphone ou
 * un UUID. Le titre vient désormais du serveur (`titre`, la règle de « Mes
 * documents » : le nom seul, « Nom (…5678) » entre homonymes, « Votre compte »
 * ou « Compte …5678 » sans nom) ; l'écran ne compose plus rien avec
 * l'identifiant, qui ne quitte pas l'objet.
 *
 * `complet` rend la liste entière, pour l'infobulle : la carte, elle, s'arrête
 * à deux comptes et compte le reste, sinon la ligne déborderait.
 */
function libelleComptes(c, complet = false) {
  const comptes = (c.accounts || []).filter((a) => a.id && a.id !== 'defaut');
  if (!comptes.length) {
    // Aucun document rangé pour l'instant : le titre du compte enregistré à la
    // configuration (son nom, ou « Votre compte ») — ou rien, franchement.
    return c.accountTitre || '—';
  }

  const nommer = (a) => a.titre || 'Votre compte';
  if (complet || comptes.length <= 2) return comptes.map(nommer).join(', ');
  return `${comptes.slice(0, 2).map(nommer).join(', ')} +${comptes.length - 2}`;
}

function installedCard(c) {
  return `
  <div class="app-card${c.disabledAt ? ' en-pause' : ''}">
    <div class="app-card-head">
      <div class="badge-logo${classeIcone(c)}" style="background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}</div>
      <div style="flex:1;min-width:0;">
        <div class="app-card-name">${esc(c.name)}</div>
        <div class="app-card-sub">${esc(c.site || 'aucun site')}</div>
      </div>
      ${installedBadge(c)}
      ${pauseSwitch(c)}
    </div>
    <div class="app-card-facts">
      ${c.health?.horsLigne
        // Lot 111 : un site hors ligne montre sa dernière RÉUSSITE — la
        // dernière exécution, c'est l'échec que l'étiquette dit déjà.
        ? `<div><span class="fact-label">Dernière réussite</span>
        <span class="fact-value" title="${esc(c.health.horsLigne.derniereReussite ? fmt.exact(c.health.horsLigne.derniereReussite) : '')}">${esc(c.health.horsLigne.reussite || 'jamais récupéré')}</span></div>`
        : `<div><span class="fact-label">Dernière exécution</span>
        <span class="fact-value" title="${esc(fmt.exact(c.lastRunAt))}">${esc(fmt.relative(c.lastRunAt))}</span></div>`}
      <div><span class="fact-label">${c.accounts?.length > 1 ? 'Comptes' : 'Compte'}</span>
        <span class="fact-value" title="${esc(libelleComptes(c, true))}">${esc(libelleComptes(c))}</span></div>
    </div>
    ${pauseNote(c)}
    <div class="app-card-actions">${installedActions(c)}</div>
  </div>`;
}

/**
 * Étapes d'une récupération : elle télécharge des PDF et les dépose sur chaque
 * destination, ce qui dure bien plus que deux secondes.
 */
const ETAPES_RECUPERATION = [
  { apres: 0, texte: 'Récupération…' },
  { apres: 5000, texte: 'Téléchargement…' },
  { apres: 20_000, texte: 'Presque fini…' },
];

async function runConnectorNow(id, button) {
  await actionLongue({
    bouton: button,
    etapes: ETAPES_RECUPERATION,
    afficher: (texte) => {
      if (button) button.innerHTML = `<span class="spinner"></span> ${esc(texte)}`;
    },
    executer: async () => {
      try {
        const result = await api(`/connectors/${id}/run`, { method: 'POST' });
        showToast(result.message);
        await renderProfilConnList();
      } catch (err) {
        showToast(err.message);
      }
    },
  });
}

/**
 * « Récupérer tout l'historique » — le rattrapage, en un geste (lot 32).
 *
 * Avant lui, rattraper un historique supposait de changer le réglage
 * « Historique » en « Toutes les années disponibles », lancer, puis remettre
 * le réglage : trois gestes techniques pour un public qui n'a pas à les
 * connaître. Ici : une confirmation qui dit ce qui va se passer, une
 * exécution, et le réglage n'est jamais touché.
 */
async function runConnectorHistorique(id, button) {
  const connector = state.connectors?.find?.((c) => c.id === id);
  const nom = connector?.name || 'ce service';

  const accepte = confirm(
    `Récupérer tout l'historique de ${nom} ?\n\n`
      + 'crabe va redemander au service tous les documents disponibles, pas seulement la '
      + 'période récente. Ce qui est déjà rangé n\'est pas re-téléchargé, rien n\'est '
      + 'supprimé, et votre réglage « Historique » reste tel quel.\n\n'
      + 'Selon l\'ancienneté de votre compte, cela peut représenter des dizaines de '
      + 'documents et prendre plusieurs minutes.'
  );
  if (!accepte) return;

  await actionLongue({
    bouton: button,
    etapes: ETAPES_RECUPERATION,
    afficher: (texte) => {
      if (button) button.innerHTML = `<span class="spinner"></span> ${esc(texte)}`;
    },
    executer: async () => {
      try {
        const result = await api(`/connectors/${id}/run-historique-complet`, { method: 'POST' });
        showToast(result.message);
        await renderProfilConnList();
      } catch (err) {
        showToast(err.message);
      }
    },
  });
}

function renderPermList() {
  renderViewToggle('profil-permissions-view-switch', 'profil-permissions', 'setProfilPermView');
  const items = installedConnectors();
  const el = $('perm-list');
  el.style.display = 'block';

  if (!items.length) {
    el.innerHTML = '<div class="empty-state">Aucun connecteur installé.</div>';
    return;
  }

  el.innerHTML =
    viewMode('profil-permissions') === 'cards'
      ? `<div class="card-grid">${items.map(permCard).join('')}</div>`
      : items.map(permRow).join('');
}

function setProfilPermView(mode) {
  setViewMode('profil-permissions', mode);
  renderPermList();
}

function permRow(c) {
  return `
    <div class="perm-row" onclick="openPermDetail('${esc(c.id)}')">
      <div class="badge-logo" style="width:34px;height:34px;font-size:12px;background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}</div>
      <div>
        <div class="perm-name">${esc(c.name)}</div>
        <div class="perm-count">${(c.permissions || []).length} permissions</div>
      </div>
      <svg class="perm-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>
    </div>`;
}

function permCard(c) {
  return `
  <div class="app-card perm-card" onclick="openPermDetail('${esc(c.id)}')">
    <div class="app-card-head">
      <div class="badge-logo" style="background:${esc(c.color)};">${esc(c.letters)}${logoHtml(c)}</div>
      <div style="flex:1;min-width:0;">
        <div class="app-card-name">${esc(c.name)}</div>
        <div class="app-card-sub">${(c.permissions || []).length} permission(s)</div>
      </div>
      <svg class="perm-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 6l6 6-6 6"/></svg>
    </div>
  </div>`;
}

/**
 * Détail des permissions d'un connecteur.
 *
 * Bandeau d'abord (ce qui sort de crabe, et ce qui n'en sort pas), puis une
 * ligne par donnée : icône, nom, portée, et un dépliant qui dit concrètement
 * ce que CE connecteur fait de cette donnée. Les `<details>` natifs suffisent
 * — pas de JavaScript d'ouverture, et ça reste accessible au clavier.
 */
async function openPermDetail(id) {
  const { connector, permissions, note } = await api(`/connectors/${id}/permissions`);
  $('perm-list').style.display = 'none';
  const detail = $('perm-detail');
  detail.style.display = 'block';
  detail.innerHTML = `
    <div class="perm-back" onclick="closePermDetail()">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 18l-6-6 6-6"/></svg>
      Permissions
    </div>
    <div class="perm-detail-head">
      <div class="badge-logo" style="background:${esc(connector.color)};">${esc(connector.letters)}${logoHtml(connector)}</div>
      <div style="font-size:17px;font-weight:500;">${esc(connector.name)}</div>
    </div>
    <div class="perm-note">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;margin-top:1px;"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>
      <div><strong>Droit d'accès limité</strong><br>${esc(note)}</div>
    </div>
    ${permissions.map(permissionRow).join('')}`;
}

/** Une permission : ligne repliée, explication dépliable. */
function permissionRow(p) {
  return `
  <details class="perm-item">
    <summary class="perm-item-head">
      <span class="perm-item-icon">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">${p.icon || ''}</svg>
      </span>
      <span class="perm-item-body">
        <span class="perm-item-name">${esc(p.name)}</span>
        <span class="perm-item-scope">${esc(p.scopeLabel || p.scope)}</span>
      </span>
      <svg class="perm-item-chevron" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg>
    </summary>
    <div class="perm-item-detail">${esc(p.description || '')}</div>
  </details>`;
}

function closePermDetail() {
  $('perm-detail').style.display = 'none';
  $('perm-list').style.display = 'block';
}

// --- Compte : suppression ---------------------------------------------------

async function renderDeletionZone() {
  const { request, retentionDays } = await api('/users/me/deletion');
  const active = $('danger-zone-active');
  const pending = $('danger-zone-pending');

  $('danger-zone-desc').textContent =
    "Cette action envoie une demande à l'administrateur. Vos connecteurs sont désactivés dès traitement, " +
    `puis votre compte et vos données sont effacés définitivement ${retentionDays} jours après.`;

  active.style.display = request ? 'none' : 'block';
  pending.style.display = request ? 'block' : 'none';
  if (!request) return;

  const deadline = fmt.date(request.scheduledDeleteAt);
  $('danger-zone-status-text').textContent = request.revoked
    ? `Votre accès a été révoqué. Suppression définitive prévue le ${deadline}.`
    : request.wantsExport
      ? `Demande envoyée à l'administrateur, avec demande d'export de vos données. Votre accès sera révoqué puis votre compte supprimé définitivement le ${deadline}.`
      : `Demande envoyée à l'administrateur. Suppression définitive prévue le ${deadline}.`;

  $('cancel-deletion-btn').style.display = request.revoked ? 'none' : 'inline-block';
}

async function requestAccountDeletion() {
  if (!confirm('Confirmer la demande de suppression de votre compte ?')) return;
  try {
    await api('/users/me/deletion', {
      method: 'POST',
      body: { wantsExport: $('want-export').checked },
    });
    await renderDeletionZone();
    showToast("Demande de suppression envoyée à l'administrateur");
  } catch (err) {
    showToast(err.message);
  }
}

async function cancelAccountDeletion() {
  try {
    await api('/users/me/deletion', { method: 'DELETE' });
    await renderDeletionZone();
    showToast('Demande annulée');
  } catch (err) {
    showToast(err.message);
  }
}

// --- Nous contacter : support ----------------------------------------------

/** Badge d'un ticket : « Non lu » l'emporte sur le statut. */
function ticketBadge(ticket) {
  const map = {
    recu: 'gray',
    'en-cours': 'amber',
    repondu: 'green',
    ferme: 'gray',
  };
  const cls = ticket.unread ? 'blue' : map[ticket.status] || 'gray';
  return `<span class="badge-pill ${cls}">${esc(ticket.displayLabel || ticket.statusLabel)}</span>`;
}

/** Fil de conversation, réutilisé côté utilisateur et côté administration. */
function threadHtml(messages = []) {
  if (!messages.length) return '';
  return `<div class="thread">
    ${messages
      .map(
        (m) => `
      <div class="thread-msg ${m.author === 'admin' ? 'from-admin' : 'from-user'}">
        <div class="thread-meta">
          <strong>${esc(m.author === 'admin' ? m.username || 'Administration' : m.username || 'Vous')}</strong>
          <span title="${esc(fmt.exact(m.createdAt))}">${esc(fmt.dateTime(m.createdAt))}</span>
        </div>
        <div class="thread-body">${esc(m.body)}</div>
      </div>`
      )
      .join('')}
  </div>`;
}

async function submitTicket() {
  const subject = $('ticket-subject').value.trim();
  const message = $('ticket-message').value.trim();
  if (!subject || !message) return void showToast('Merci de remplir le sujet et le message');

  try {
    await api('/tickets', { method: 'POST', body: { subject, message } });
    $('ticket-subject').value = '';
    $('ticket-message').value = '';
    await renderMyTickets();
    showToast("Demande envoyée à l'administrateur");
  } catch (err) {
    showToast(err.message);
  }
}

async function renderMyTickets() {
  const { tickets } = await api('/tickets/mine');
  const el = $('my-tickets');

  el.innerHTML = tickets.length
    ? tickets
        .map(
          (t) => `
      <div class="ticket-item" style="cursor:default;">
        <div class="ticket-item-top">
          <div class="ticket-subject">${esc(t.subject)}</div>
          ${ticketBadge(t)}
          <button class="btn-mini danger" onclick="hideMyTicket(${t.id}, event)"
                  title="Retire la demande de votre historique ; l'administration en conserve la trace">
            Supprimer
          </button>
        </div>
        <div class="ticket-meta">
          Ouverte ${esc(fmt.relative(t.createdAt))}
          <span title="${esc(fmt.exact(t.createdAt))}">· ${esc(fmt.dateTime(t.createdAt))}</span>
        </div>
        ${threadHtml(t.messages)}
        <div class="thread-reply">
          <textarea id="reply-${t.id}" placeholder="Ajouter un message à cette demande…"></textarea>
          <button class="btn-mini" onclick="replyToMyTicket(${t.id})">Envoyer</button>
        </div>
      </div>`
        )
        .join('')
    : '<div class="empty-state">Aucune demande envoyée.</div>';
}

async function replyToMyTicket(id) {
  const field = $(`reply-${id}`);
  const message = field.value.trim();
  if (!message) return void showToast('Le message est vide');
  try {
    await api(`/tickets/${id}/messages`, { method: 'POST', body: { message } });
    await renderMyTickets();
    showToast('Message ajouté à la demande');
  } catch (err) {
    showToast(err.message);
  }
}

async function hideMyTicket(id, event) {
  event.stopPropagation();
  if (
    !confirm(
      'Retirer cette demande de votre historique ?\n\n' +
        "Ce n'est pas une suppression définitive : l'administration conserve la demande et son fil."
    )
  ) {
    return;
  }
  const result = await api(`/tickets/${id}/mine`, { method: 'DELETE' });
  await renderMyTickets();
  showToast(result.message || 'Demande retirée de votre historique');
}

// --- Mot de passe, 2FA, e-mail ---------------------------------------------

function openPasswordModal() {
  openGenericModal({
    title: 'Modifier le mot de passe',
    sub: state.policy.passwordRules,
    body: `
      <div class="field"><label>Mot de passe actuel</label><input type="password" id="pw-current" autocomplete="current-password"></div>
      <div class="field"><label>Nouveau mot de passe</label><input type="password" id="pw-new" autocomplete="new-password"></div>
      <div class="field"><label>Confirmer</label><input type="password" id="pw-confirm" autocomplete="new-password"></div>`,
    actions: [
      { label: 'Annuler', class: 'btn-secondary', onClick: closeGenericModal },
      {
        label: 'Enregistrer',
        class: 'btn-test',
        onClick: async () => {
          const next = $('pw-new').value;
          if (next !== $('pw-confirm').value) return void genericResult(false, 'Les deux mots de passe diffèrent.');
          try {
            const result = await api('/auth/password', {
              method: 'POST',
              body: { currentPassword: $('pw-current').value, newPassword: next },
            });
            closeGenericModal();
            showToast(`Mot de passe modifié — force : ${result.strength}`);
          } catch (err) {
            genericResult(false, err.message);
          }
        },
      },
    ],
  });
}

/** Bascule la 2FA de son propre compte. */
function toggleOwn2fa() {
  const twoFactor = state.me.twoFactor || {};
  if (!twoFactor.enabled && !twoFactor.canEnable) {
    return void showToast('La double authentification a été désactivée par l\'administrateur.');
  }
  if (twoFactor.enabled) return void openDisable2faModal();
  openEnable2faModal();
}

async function openEnable2faModal() {
  let setup;
  try {
    setup = await api('/auth/2fa/setup', { method: 'POST' });
  } catch (err) {
    return void showToast(err.message);
  }

  openGenericModal({
    title: 'Activer la double authentification',
    sub: 'Scannez ce QR code, puis saisissez le code affiché par votre application.',
    body: `
      <div class="qr-box">
        <img src="${setup.qr}" alt="QR code TOTP" width="220" height="220">
        <div class="qr-secret">${esc(setup.secret)}</div>
      </div>
      <div class="field-help" style="margin-bottom:12px;">
        Rien n'est enregistré tant qu'un code valide n'a pas été saisi : vous ne pouvez pas
        vous retrouver enfermé dehors.
      </div>
      <div class="field"><label>Code de vérification</label><input type="text" id="totp-code" inputmode="numeric" maxlength="6" placeholder="123456"></div>`,
    actions: [
      { label: 'Annuler', class: 'btn-secondary', onClick: closeGenericModal },
      {
        label: 'Activer',
        class: 'btn-test',
        onClick: async () => {
          try {
            const result = await api('/auth/2fa/confirm', {
              method: 'POST',
              body: { code: $('totp-code').value.replace(/\s/g, '') },
            });
            if (result.user) state.me = result.user;
            state.security.twoFactor = true;
            closeGenericModal();
            renderProfilGeneral();
            showToast('Double authentification activée');
          } catch (err) {
            genericResult(false, err.message);
          }
        },
      },
    ],
  });
}

function openDisable2faModal() {
  openGenericModal({
    title: 'Désactiver la double authentification',
    sub: 'Votre mot de passe actuel est demandé en confirmation.',
    body: `
      <div class="field-help" style="margin-bottom:12px;">
        Votre compte ne sera plus protégé que par son mot de passe. Vous pourrez la
        réactiver à tout moment.
      </div>
      <div class="field"><label>Mot de passe actuel</label><input type="password" id="disable-2fa-password" autocomplete="current-password"></div>`,
    actions: [
      { label: 'Annuler', class: 'btn-secondary', onClick: closeGenericModal },
      {
        label: 'Désactiver',
        class: 'btn-danger',
        onClick: async () => {
          try {
            const result = await api('/auth/2fa/disable', {
              method: 'POST',
              body: { password: $('disable-2fa-password').value },
            });
            state.me = result.user;
            state.security.twoFactor = false;
            closeGenericModal();
            renderProfilGeneral();
            showToast('Double authentification désactivée');
          } catch (err) {
            genericResult(false, err.message);
          }
        },
      },
    ],
  });
}

function renderEmailPending() {
  const box = $('email-pending');
  const pending = state.pendingEmailChange;

  if (!pending) {
    box.innerHTML = state.smtpConfigured
      ? ''
      : `<div class="inline-note">
           Aucun serveur SMTP n'est configuré : le changement d'adresse par e-mail est
           indisponible. Un administrateur peut modifier votre adresse depuis
           Administration → Utilisateurs.
         </div>`;
    return;
  }

  box.innerHTML = `
    <div class="inline-note">
      <strong>En attente de confirmation :</strong> ${esc(pending.email)}<br>
      Un lien a été envoyé à cette adresse ; il expire
      <span title="${esc(fmt.exact(pending.expiresAt))}">${esc(fmt.relative(pending.expiresAt))}</span>.
      Votre adresse actuelle reste active jusqu'à la confirmation.
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn-mini" onclick="resendEmailChange()">Renvoyer l'e-mail</button>
        <button class="btn-mini danger" onclick="cancelEmailChange()">Annuler la demande</button>
      </div>
    </div>`;
}

function openEmailModal() {
  openGenericModal({
    title: 'Modifier l\'adresse e-mail',
    sub: 'La nouvelle adresse doit être confirmée avant d\'être appliquée.',
    body: `
      <div class="field-help" style="margin-bottom:12px;">
        Un lien de confirmation, valable 24 h et à usage unique, part vers la nouvelle
        adresse. L'ancienne est prévenue de la demande. Rien ne change avant le clic.
      </div>
      <div class="field">
        <label>Nouvelle adresse e-mail</label>
        <input type="text" id="new-email" placeholder="vous@exemple.fr" autocomplete="off">
      </div>`,
    actions: [
      { label: 'Annuler', class: 'btn-secondary', onClick: closeGenericModal },
      {
        label: 'Envoyer le lien',
        class: 'btn-test',
        onClick: async () => {
          try {
            const result = await api('/auth/email-change', {
              method: 'POST',
              body: { email: $('new-email').value.trim() },
            });
            state.pendingEmailChange = result.pending;
            closeGenericModal();
            renderEmailPending();
            showToast(result.message);
          } catch (err) {
            genericResult(false, err.message);
          }
        },
      },
    ],
  });
}

async function resendEmailChange() {
  try {
    const result = await api('/auth/email-change/resend', { method: 'POST' });
    state.pendingEmailChange = result.pending;
    renderEmailPending();
    showToast(result.message);
  } catch (err) {
    showToast(err.message);
  }
}

async function cancelEmailChange() {
  try {
    await api('/auth/email-change', { method: 'DELETE' });
    state.pendingEmailChange = null;
    renderEmailPending();
    showToast('Demande de changement d\'adresse annulée');
  } catch (err) {
    showToast(err.message);
  }
}

// ---------------------------------------------------------------------------
// Modale générique
// ---------------------------------------------------------------------------

function openGenericModal({ title, sub, body, actions }) {
  $('generic-title').textContent = title;
  $('generic-sub').textContent = sub || '';
  $('generic-body').innerHTML = body;
  $('generic-result').className = 'test-result';
  $('generic-actions').innerHTML = '';

  actions.forEach((action, index) => {
    const button = document.createElement('button');
    button.className = action.class || 'btn-secondary';
    button.textContent = action.label;
    button.style.flex = '1';
    button.style.margin = '0';
    button.style.width = 'auto';
    button.onclick = action.onClick;
    button.id = `generic-action-${index}`;
    $('generic-actions').appendChild(button);
  });

  $('generic-overlay').classList.add('show');
}

function closeGenericModal() {
  $('generic-overlay').classList.remove('show');
}

function genericResult(ok, message) {
  const box = $('generic-result');
  box.className = `test-result show ${ok ? 'ok' : 'fail'}`;
  box.textContent = message;
}

// ---------------------------------------------------------------------------
// Bandeau des opérations (lot 59, refondu au lot 65)
//
// Quand une opération longue tourne — renommage des documents, synchronisation
// vers les destinations, récupération, optimisation —, UN bandeau, centré dans
// l'en-tête, le dit sur TOUTES les pages : quoi, où ça en est, et le clic mène
// à l'écran de l'opération. Trois états, lisibles à la couleur ET au texte (la
// couleur double le texte, elle ne le remplace jamais) :
//
//   - orange : l'opération vit toujours ;
//   - vert : elle vient de se terminer avec succès ;
//   - rouge : elle s'est arrêtée sur un échec.
//
// ─── Ce que le lot 65 répare ────────────────────────────────────────────────
//
// Le 26/08/2026 à 12:10, six récupérations lancées ensemble ont donné SIX
// bandeaux pleine largeur empilés, qui repoussaient l'accueil vers le bas.
// L'un d'eux déversait quatre lignes d'explication déjà présentes, mot pour
// mot, dans la carte du connecteur juste en dessous. Un autre affichait
// « Récupération Darty : en cours — en cours ».
//
// Trois règles en réponse :
//
//   1. **Un seul bandeau.** Plusieurs opérations donnent UNE ligne agrégée —
//      combien, et l'état dominant — que le clic déplie pour montrer le
//      détail, une ligne par opération, chacune menant à son écran. Une seule
//      opération dit directement laquelle, sans dépliage inutile.
//
//   2. **L'ordre d'importance, pas l'ordre d'arrivée.** Un échec passe devant
//      une opération en cours, qui passe devant une opération terminée. C'est
//      le serveur qui classe (`RANG_ETAT`, server/operations.js) et cet écran
//      lit dans l'ordre reçu : la règle vit à UN seul endroit, et l'état
//      dominant est donc toujours `visibles[0]`.
//
//   3. **Une phrase, jamais un mode d'emploi.** Le détail est raccourci par le
//      serveur (`phraseCourte`) : le bandeau dit ce qui s'est passé, la carte
//      du connecteur dit le détail.
//
// ─── Quand il s'efface, quand il reste ──────────────────────────────────────
//
// Un SUCCÈS s'efface tout seul quinze secondes après sa fin. Un ÉCHEC ne
// s'efface JAMAIS de lui-même : il attire l'œil par une pulsation lente
// (1,5 s par cycle, jamais un clignotement — au-delà de trois flashs par
// seconde, c'est un risque réel pour les personnes photosensibles ; et
// `prefers-reduced-motion` la coupe, la couleur et le texte suffisent alors)
// et il attend une décision : la croix, ou l'ouverture de l'écran concerné.
// Le mélange se tranche par l'importance : une opération en erreur et une
// autre terminée, le bandeau reste — l'erreur commande.
//
// Le bandeau ne ment jamais : une opération arrêtée n'est plus « en cours », et
// un état que le serveur ne peut pas établir ne s'affiche pas.
//
// ─── Coût de la veille ───────────────────────────────────────────────────────
//
// GET /api/operations ne lit que la mémoire du processus et la base locale —
// AUCUNE sonde vers un service distant (leçon des lots 53-bis et 57 : un écran
// qui sondait un cloud à chaque affichage a tué une session Proton). La
// cadence s'adapte : toutes les 4 secondes tant que quelque chose tourne ou
// vient de finir, toutes les 45 secondes au repos — assez pour attraper une
// récupération planifiée qui démarre, pour un coût d'affichage.
// ---------------------------------------------------------------------------

const opsBandeau = {
  /** Dernière réponse de GET /api/operations. */
  operations: [],
  timer: null,
  /** Clés des fins fermées à la croix — relues de sessionStorage, une fois. */
  fermees: null,
  /** Le détail est-il déplié ? Survit aux redessins de la veille. */
  deplie: false,
  /** Dernier HTML posé — pour ne pas redessiner à l'identique (voir plus bas). */
  dernierHtml: null,
  /** Minuterie du prochain effacement d'un succès. */
  effacement: null,
};

/** Un succès s'efface tout seul au bout de ce délai, compté depuis sa fin. */
const OPS_DELAI_SUCCES_MS = 15000;

/**
 * Les mots de chaque état. La couleur DOUBLE ces mots, elle ne les remplace
 * jamais : un bandeau lu en noir et blanc dit exactement la même chose.
 */
const OPS_ETATS = {
  echec: { classe: 'echec', un: 'en échec', plusieurs: 'en échec' },
  'en-cours': { classe: 'encours', un: 'en cours', plusieurs: 'en cours' },
  // La file d'attente (lot 90) : un état calme, jamais l'allure d'une erreur.
  // 0.2.27 : `enattente`, et non `attente` — cette classe-là est déjà celle du
  // bloc d'attente d'une connexion (une colonne, toute la largeur) : le bandeau
  // en héritait, le point passait au-dessus de sa phrase.
  'en-attente': { classe: 'enattente', un: 'en attente', plusieurs: 'en attente' },
  succes: { classe: 'succes', un: 'terminée', plusieurs: 'terminées' },
};

/** Une opération OUVERTE vit encore : elle tourne, ou attend son tour. */
function opOuverte(op) {
  return op.etat === 'en-cours' || op.etat === 'en-attente';
}

/** Cadences de la veille, en millisecondes. */
const OPS_CADENCE_ACTIVE = 4000;
const OPS_CADENCE_REPOS = 45000;
/** Onglet caché, une opération ouverte : le titre de l'onglet doit suivre (0.2.27). */
const OPS_CADENCE_CACHEE = 15000;

/** Les fins déjà fermées, mémorisées pour la session du navigateur. */
function opsFermees() {
  if (opsBandeau.fermees) return opsBandeau.fermees;
  let lues = [];
  try {
    lues = JSON.parse(sessionStorage.getItem('crabe.ops.fermees') || '[]');
  } catch { /* stockage indisponible : la croix ne vaudra que pour la page */ }
  opsBandeau.fermees = new Set(Array.isArray(lues) ? lues : []);
  return opsBandeau.fermees;
}

/** Interroge le serveur, redessine, et se re-planifie à la bonne cadence. */
async function veilleOperations() {
  clearTimeout(opsBandeau.timer);
  // 0.2.22 : un onglet caché n'interroge plus le serveur ; il reprend dès
  // qu'il redevient visible (voir l'écouteur `visibilitychange`, au démarrage).
  // 0.2.27 : sauf tant qu'une opération est OUVERTE — le titre de l'onglet dit
  // que crabe travaille, il doit aussi dire qu'il a fini. La veille continue
  // alors, lentement, et s'endort à la première lecture sans rien d'ouvert.
  if (document.hidden && !opsBandeau.operations.some(opOuverte)) {
    opsBandeau.enSommeil = true;
    return;
  }
  opsBandeau.enSommeil = false;
  try {
    const data = await api('/operations');
    opsBandeau.operations = data.operations || [];
    majBandeauOperations();
    majCartesDepuisOperations();
  } catch { /* session expirée ou réseau : le bandeau garde son dernier état */ }

  const active = opsBandeau.operations.length > 0;
  const cadence = active ? OPS_CADENCE_ACTIVE : OPS_CADENCE_REPOS;
  opsBandeau.timer = setTimeout(
    () => veilleOperations().catch(() => {}),
    document.hidden ? Math.max(cadence, OPS_CADENCE_CACHEE) : cadence
  );
}

/**
 * Les cartes « Synchronisation » de l'accueil suivent la file (lot 90).
 *
 * La veille des opérations connaît l'état réel de chaque récupération — en
 * attente, en cours, finie — et le reporte sur les cartes affichées. Sans ça,
 * une carte dirait « demande envoyée… » pendant toute l'attente, ou resterait
 * « en cours » après la fin d'une récupération planifiée que personne n'a
 * lancée depuis cette page.
 */
function majCartesDepuisOperations() {
  if (!home.data?.sync) return;
  for (const op of opsBandeau.operations) {
    if (op.type !== 'recuperation' || !op.connectorId) continue;
    const c = home.data.sync.find((s) => s.id === op.connectorId);
    if (!c || !$(`sync-status-${c.id}`)) continue; // l'accueil n'est pas affiché
    if (op.etat === 'en-attente') {
      c.running = false;
      c.waiting = { devant: op.devant ?? 0, memoire: Boolean(op.memoire) };
    } else if (op.etat === 'en-cours') {
      c.running = true;
      c.waiting = null;
    } else if (c.running || c.waiting) {
      // Une fin fraîche, et la carte croyait l'exécution vivante : le compte
      // rendu s'écrit par le rendu commun (replis, échec dit sans déplier).
      // Un échec arrive avec SA cause (lot 91) : la carte la dit.
      majEtatSync(
        c.id,
        op.detail,
        op.etat === 'succes',
        op.etat === 'echec' && op.cause ? { defaut: { cause: op.cause, at: op.demarreLe } } : null
      );
      continue;
    } else {
      continue; // une fin déjà reflétée : on ne réécrit pas la carte
    }
    $(`sync-status-${c.id}`).innerHTML = syncEtatCorps(c);
    const bouton = $(`sync-btn-${c.id}`);
    if (bouton) bouton.disabled = !!(c.running || c.waiting);
  }
}

/**
 * La phrase d'une opération : son état EN TOUTES LETTRES, puis le détail.
 *
 * Le tiret n'apparaît que s'il y a quelque chose après. Une récupération qui
 * tourne n'a rien de plus à dire que « en cours » — et le lot 64 l'écrivait
 * deux fois, une par couche, d'où le « en cours — en cours » mesuré. La cause
 * est corrigée côté serveur (le détail vaut désormais `null`) ; ici, on cesse
 * simplement de coller un tiret devant du vide.
 */
function opPhrase(op) {
  const mots = OPS_ETATS[op.etat];
  // Un échec dit SA cause (lot 91) — servie par le serveur, jamais devinée.
  const etat = op.etat === 'echec'
    ? op.cause === 'session-expiree'
      ? 'session expirée'
      : op.cause === 'connexion-refusee'
        ? 'connexion refusée'
        : op.cause === 'hors-ligne'
          ? 'site hors ligne'
          : 'arrêtée sur un échec'
    : mots.un;
  const suite = op.etat === 'en-cours' && op.total
    ? `${fmt.number(op.faites)} sur ${fmt.number(op.total)}`
    : op.detail;
  return suite ? `${etat} — ${suite}` : etat;
}

/** L'instant de fin d'une opération, en millisecondes — UTC des deux formats. */
function opsInstantFin(op) {
  if (!op.termineLe) return NaN;
  return Date.parse(String(op.termineLe).replace(' ', 'T').replace(/(?<!Z)$/, 'Z'));
}

/**
 * Les opérations à montrer, dans l'ordre d'importance reçu du serveur.
 *
 * Filtrer ne réordonne pas : `visibles[0]` reste donc l'opération la plus
 * importante, et c'est elle qui donne son état — et sa couleur — au bandeau.
 */
function opsVisibles() {
  const fermees = opsFermees();
  const maintenant = Date.now();
  return opsBandeau.operations.filter((op) => {
    // Tant que ça tourne — ou que ça attend son tour —, le bandeau reste :
    // c'est le signal que l'opération vit toujours. Ni la croix ni le temps
    // ne l'effacent.
    if (opOuverte(op)) return true;
    if (fermees.has(op.cle)) return false;
    // Un échec attend une décision : il ne part jamais de lui-même.
    if (op.etat === 'echec') return true;
    const fin = opsInstantFin(op);
    // Un succès s'efface quinze secondes après sa fin. Une fin dont l'instant
    // est illisible ne s'efface pas toute seule : mieux vaut un compte rendu
    // qui s'attarde qu'un compte rendu parti sans avoir été lu.
    return !Number.isFinite(fin) || maintenant - fin < OPS_DELAI_SUCCES_MS;
  });
}

/** La ligne agrégée : combien d'opérations, et l'état dominant. */
function opsResume(visibles) {
  const dominant = visibles[0].etat;
  if (dominant === 'echec') {
    // Lot 91 : les échecs se comptent par CAUSE, chacune avec ses mots —
    // « 1 connexion refusée, 2 sessions expirées, 1 en échec ».
    const echecs = visibles.filter((op) => op.etat === 'echec');
    const parCause = [
      ['connexion-refusee', 'connexion refusée', 'connexions refusées'],
      ['session-expiree', 'session expirée', 'sessions expirées'],
      ['hors-ligne', 'site hors ligne', 'sites hors ligne'],
      [null, 'en échec', 'en échec'],
    ]
      .map(([cause, un, plusieurs]) => {
        const n = echecs.filter((op) => (cause
          ? op.cause === cause
          : !['connexion-refusee', 'session-expiree', 'hors-ligne'].includes(op.cause))).length;
        return n ? `${n} ${n > 1 ? plusieurs : un}` : null;
      })
      .filter(Boolean);
    return `${visibles.length} opérations — ${parCause.join(', ')}`;
  }
  const combien = visibles.filter((op) => op.etat === dominant).length;
  const mots = OPS_ETATS[dominant];
  // 0.2.27 : la file attend la mémoire — le dire, plutôt qu'une attente sans cause.
  const deMemoire = dominant === 'en-attente' && visibles.some((op) => op.memoire) ? ' de mémoire' : '';
  return `${visibles.length} opérations — ${combien} ${combien > 1 ? mots.plusieurs : mots.un}${deMemoire}`;
}

/** La croix : elle ne ferme que ce qui est FINI, et ne navigue pas. */
function opsCroix(visibles) {
  if (!visibles.some((op) => !opOuverte(op))) return '';
  return `<button class="op-close" onclick="fermerOperationsFinies(event)"
            title="Masquer ce compte rendu" aria-label="Masquer ce compte rendu">✕</button>`;
}

/** Une ligne du détail déplié : l'opération, son état, et son écran au clic. */
/** La classe d'une opération : son état, et l'orange d'une session expirée (lot 91). */
function opsClasse(op) {
  const classe = OPS_ETATS[op.etat].classe;
  if (op.etat === 'echec' && op.cause === 'session-expiree') return `${classe} session`;
  // Lot 110 : gris pour un site hors ligne.
  if (op.etat === 'echec' && op.cause === 'hors-ligne') return `${classe} hors-ligne`;
  return classe;
}

function opsLigneDetail(op) {
  return `<button class="op-item ${opsClasse(op)}"
            onclick="ouvrirEcranOperation('${esc(op.ecran)}', '${esc(op.cle)}', event)"
            title="Ouvrir l'écran de cette opération">
    <span class="op-dot" aria-hidden="true"></span>
    <span class="op-text"><b>${esc(op.titre)}</b> : ${esc(opPhrase(op))}</span>
  </button>`;
}

/** Le bandeau entier, à partir des opérations visibles (au moins une). */
function bandeauHtml(visibles) {
  const dominant = visibles[0];
  const classe = opsClasse(dominant);
  // Un échec interrompt la lecture, un état en cours ne doit pas : `alert`
  // pour l'un, `status` pour l'autre.
  const role = dominant.etat === 'echec' ? 'alert' : 'status';

  // Une seule opération : la ligne dit laquelle. Rien à déplier.
  if (visibles.length === 1) {
    return `<div class="op-box ${classe}" role="${role}">
      <span class="op-dot" aria-hidden="true"></span>
      <button class="op-ligne"
              onclick="ouvrirEcranOperation('${esc(dominant.ecran)}', '${esc(dominant.cle)}', event)"
              title="Ouvrir l'écran de cette opération">
        <b>${esc(dominant.titre)}</b> : ${esc(opPhrase(dominant))}
      </button>
      ${opsCroix(visibles)}
    </div>`;
  }

  // Plusieurs : UNE ligne agrégée, que le clic déplie. `<details>` natif — le
  // navigateur s'en charge, au clavier comme à la souris (idiome du lot 57).
  return `<div class="op-box ${classe}" role="${role}">
    <span class="op-dot" aria-hidden="true"></span>
    <details class="op-detail"${opsBandeau.deplie ? ' open' : ''} ontoggle="opsDepliage(this)">
      <summary class="op-ligne" title="Voir le détail de chaque opération">${esc(opsResume(visibles))}</summary>
      <div class="op-liste">${visibles.map(opsLigneDetail).join('')}</div>
    </details>
    ${opsCroix(visibles)}
  </div>`;
}

/** Mémorise l'état du dépliage, pour qu'un redessin ne le referme pas. */
function opsDepliage(element) {
  opsBandeau.deplie = !!element.open;
}

/**
 * Programme le prochain effacement automatique.
 *
 * La veille interroge le serveur toutes les 4 secondes : sans cette minuterie,
 * un succès resterait jusqu'à 4 secondes de trop à l'écran. On vise l'échéance
 * la plus proche, et le redessin fait le reste.
 */
function planifierEffacement(visibles) {
  clearTimeout(opsBandeau.effacement);
  opsBandeau.effacement = null;

  const echeances = visibles
    .filter((op) => op.etat === 'succes')
    .map((op) => OPS_DELAI_SUCCES_MS - (Date.now() - opsInstantFin(op)))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
  if (!echeances.length) return;

  opsBandeau.effacement = setTimeout(majBandeauOperations, Math.min(...echeances) + 50);
}

// ---------------------------------------------------------------------------
// Le témoin d'activité (0.2.27)
//
// Le bandeau dit QUOI tourne ; le témoin dit, d'un coup d'œil, QUE crabe
// travaille — là où le regard se pose sans lire : le logo de l'en-tête, qui
// agite les pinces, et l'onglet du navigateur, pour qui est parti faire autre
// chose. Trois états, lus sur les opérations de la veille :
//
//   travaille — une opération tourne, ou attend son tour derrière une autre :
//               les pinces s'agitent, le titre de l'onglet porte un signe qui
//               tourne (« ◐ 1 récupération en cours — Crabe ») ;
//   attente   — rien ne tourne ici et la file attend que la mémoire revienne :
//               le logo reste immobile, un point bleu suit le nom, le titre
//               porte un point fixe (« • 2 en attente de mémoire — Crabe ») ;
//   repos     — rien d'ouvert : le logo et le titre de l'écran, tels quels.
//
// Un navigateur n'anime pas l'icône d'un onglet : elle porte une pastille,
// ambre ou bleue (deux fichiers, `scripts/icones-onglet.js`). Le témoin suit
// les opérations de CE compte, comme le bandeau — pas l'activité des autres.
// ---------------------------------------------------------------------------

/** Le signe en tête du titre de l'onglet quand crabe travaille : un pas par seconde. */
const TEMOIN_SIGNES = ['◐', '◓', '◑', '◒'];

/** L'icône de l'onglet, par état. */
const TEMOIN_ICONES = {
  repos: '/favicon.png',
  travaille: '/favicon-travail.png',
  attente: '/favicon-attente.png',
};

const temoin = {
  etat: 'repos',
  /** Ce que dit le titre de l'onglet : « 1 récupération en cours ». */
  phrase: '',
  /** Le titre de l'écran affiché — celui que l'onglet retrouve au repos. */
  titre: TITRE_DE_LA_COQUE,
  icone: TEMOIN_ICONES.repos,
  pas: 0,
  timer: null,
};

/** « 1 récupération », « 3 récupérations » — « opérations » si les types sont mêlés. */
function temoinCompte(ops) {
  const nom = ops.every((op) => op.type === 'recuperation') ? 'récupération' : 'opération';
  return `${ops.length} ${nom}${ops.length > 1 ? 's' : ''}`;
}

/** L'état du témoin, sa phrase pour l'onglet et celle de la bulle du logo. */
function etatDuTemoin(operations) {
  const enCours = operations.filter((op) => op.etat === 'en-cours');
  if (enCours.length) {
    const phrase = `${temoinCompte(enCours)} en cours`;
    return { etat: 'travaille', phrase, bulle: `crabe travaille — ${phrase}` };
  }
  const enAttente = operations.filter((op) => op.etat === 'en-attente');
  if (!enAttente.length) return { etat: 'repos', phrase: '', bulle: '' };
  if (enAttente.some((op) => op.memoire)) {
    return {
      etat: 'attente',
      phrase: `${enAttente.length} en attente de mémoire`,
      bulle: `La file attend que la mémoire revienne — ${temoinCompte(enAttente)} en attente`,
    };
  }
  const phrase = `${temoinCompte(enAttente)} en attente`;
  return { etat: 'travaille', phrase, bulle: `crabe travaille — ${phrase}` };
}

/** Le titre de l'onglet : celui de l'écran au repos, celui du témoin sinon. */
function ecrireTitreDeLOnglet() {
  if (typeof document === 'undefined') return;
  const signe = temoin.etat === 'travaille' ? TEMOIN_SIGNES[temoin.pas % TEMOIN_SIGNES.length] : '•';
  const titre = temoin.etat === 'repos' ? temoin.titre : `${signe} ${temoin.phrase} — Crabe`;
  if (document.title !== titre) document.title = titre;
}

/**
 * Un écran pose son titre : le témoin le retient, et ne l'écrit dans l'onglet
 * que s'il n'a rien à y dire — sinon une section ouverte pendant une
 * récupération effacerait le signe, et la fin de la récupération rendrait
 * le titre d'un écran quitté.
 */
function poserTitreDeLOnglet(titre) {
  temoin.titre = titre;
  ecrireTitreDeLOnglet();
}

/** Fait tourner le signe du titre, une fois par seconde, tant que crabe travaille. */
function tournerLeSigne() {
  clearTimeout(temoin.timer);
  temoin.timer = null;
  if (temoin.etat !== 'travaille') return;
  temoin.timer = setTimeout(() => {
    temoin.pas += 1;
    ecrireTitreDeLOnglet();
    tournerLeSigne();
  }, 1000);
  // Hors d'un navigateur (les essais de rendu), ce minuteur ne retient pas le
  // processus ; dans un navigateur, `setTimeout` rend un nombre : rien à faire.
  temoin.timer?.unref?.();
}

/** Redessine le témoin depuis `opsBandeau.operations` : le logo, le titre, l'icône. */
function majTemoin() {
  const { etat, phrase, bulle } = etatDuTemoin(opsBandeau.operations);
  temoin.etat = etat;
  temoin.phrase = phrase;
  ecrireTitreDeLOnglet();

  const logo = $('tb-logo');
  if (logo) {
    logo.classList.toggle('tb-travaille', etat === 'travaille');
    logo.classList.toggle('tb-attente', etat === 'attente');
    logo.title = bulle;
  }

  // L'icône n'est réécrite que si elle change : la reposer à l'identique la
  // ferait recharger — et clignoter — à chaque lecture de la veille.
  const icone = $('icone-onglet');
  if (icone && temoin.icone !== TEMOIN_ICONES[etat]) {
    temoin.icone = TEMOIN_ICONES[etat];
    icone.href = temoin.icone;
  }

  if (etat !== 'travaille') {
    clearTimeout(temoin.timer);
    temoin.timer = null;
  } else if (!temoin.timer) {
    tournerLeSigne();
  }
}

/** Redessine le bandeau depuis `opsBandeau.operations`. */
function majBandeauOperations() {
  majTemoin();

  const zone = $('op-banner');
  if (!zone) return;

  const visibles = opsVisibles();
  const html = visibles.length ? bandeauHtml(visibles) : '';

  // Redessiner à l'identique toutes les quatre secondes replierait le détail
  // sous les doigts de qui vient de l'ouvrir, et lui reprendrait le focus.
  if (html !== opsBandeau.dernierHtml) {
    zone.innerHTML = html;
    opsBandeau.dernierHtml = html;
  }

  planifierEffacement(visibles);
}

/** Les fins fermées, retenues pour la session du navigateur. */
function opsMemoriserFermees() {
  try {
    sessionStorage.setItem('crabe.ops.fermees', JSON.stringify([...opsFermees()]));
  } catch { /* stockage indisponible : la fermeture vaut pour la page */ }
}

/** La croix : toutes les fins affichées sont acquittées, sans naviguer. */
function fermerOperationsFinies(event) {
  event?.stopPropagation?.();
  for (const op of opsVisibles()) {
    if (!opOuverte(op)) opsFermees().add(op.cle);
  }
  opsMemoriserFermees();
  majBandeauOperations();
}

/**
 * Le clic sur une ligne mène à l'écran où l'opération se suit — et acquitte
 * cette opération-là : ouvrir l'écran concerné vaut décision (lot 65). Une
 * opération qui TOURNE n'est pas acquittée : elle vit toujours.
 */
function ouvrirEcranOperation(ecran, cle, event) {
  event?.stopPropagation?.();
  if (cle) {
    const op = opsBandeau.operations.find((o) => o.cle === cle);
    if (op && !opOuverte(op)) {
      opsFermees().add(cle);
      opsMemoriserFermees();
      majBandeauOperations();
    }
  }
  if (ecran === 'profil-fichiers') {
    showView('profil');
    showProfilPage('fichiers', document.querySelector('[data-ppage="fichiers"]'));
    return;
  }
  if (ecran === 'admin-optimisation') {
    showView('admin');
    const item = document.querySelector('#admin-sidebar .settings-nav-item[data-apage="optimisation"]');
    if (item) showAdminPage('optimisation', item);
    return;
  }
  // Synchronisation et récupérations se suivent sur l'accueil : leurs cartes
  // y portent l'avancement et le dernier résultat.
  showView('home');
}

// ---------------------------------------------------------------------------
// « Vérifier les mises à jour » (lot 107, R10)
//
// Une fenêtre RÉUTILISABLE : `ouvrirVerificationMiseAJour({ declencheur })`,
// depuis n'importe quel bouton (aujourd'hui la ligne « Version de crabe »
// d'Administration › Système). Elle s'appuie sur la vérification du serveur
// (`POST /api/system/update-check`, server/version.js) : aucun autre appel,
// aucune autre adresse. Quatre états, dits en français simple, sans détail
// technique : recherche, à jour, mise à jour disponible, vérification
// impossible. Elle n'installe rien et ne lance rien. Lot 109 : une mise à jour
// disponible mène à « Comment mettre à jour » et aux nouveautés.
// ---------------------------------------------------------------------------

/**
 * La durée maximale d'une recherche, vue d'ici : la vérification du serveur
 * abandonne GitHub au bout de 10 s ; cinq secondes de marge pour le trajet.
 * Au-delà, l'état « impossible ».
 */
const DELAI_VERIFICATION_MAJ_MS = 15_000;

const verificationMaj = {
  ouverte: false,
  declencheur: null,
  /** La recherche en cours : un second clic s'y raccroche, il n'en lance pas d'autre. */
  promesse: null,
  /** Numéro de l'affichage : une réponse pour une fenêtre refermée est ignorée. */
  numero: 0,
};

/** La vérification du serveur, bornée dans le temps. */
async function verifierMiseAJourParLeServeur({ delai = DELAI_VERIFICATION_MAJ_MS } = {}) {
  const controleur = typeof AbortController === 'function' ? new AbortController() : null;
  const minuterie = setTimeout(() => controleur?.abort?.(), delai);
  try {
    return await api('/system/update-check', { method: 'POST', signal: controleur?.signal });
  } finally {
    clearTimeout(minuterie);
  }
}

/**
 * Une page de mise à jour (lot 109), telle que le serveur la donne
 * (`version.liensDeMiseAJour`) : retenue seulement si elle a EXACTEMENT la
 * forme attendue — `https://github.com/<propriétaire>/<dépôt>/blob/main/`
 * puis la page. Rend le dépôt qu'elle désigne, ou null.
 */
const FORME_PAGE_MAJ = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})\/blob\/main\/(docs\/MISE-A-JOUR\.md|CHANGELOG\.md)$/;

function depotDeLaPageMaj(adresse, page) {
  const lue = FORME_PAGE_MAJ.exec(String(adresse ?? ''));
  if (!lue || lue[3] !== page || lue[2] === '.' || lue[2] === '..') return null;
  return `${lue[1]}/${lue[2]}`;
}

/** Les deux pages d'une mise à jour disponible, sur le même dépôt — ou null. */
function lirePagesMiseAJour(liens) {
  const depot = depotDeLaPageMaj(liens?.commentFaire, 'docs/MISE-A-JOUR.md');
  if (!depot || depotDeLaPageMaj(liens?.nouveautes, 'CHANGELOG.md') !== depot) return null;
  return { commentFaire: String(liens.commentFaire), nouveautes: String(liens.nouveautes) };
}

/**
 * Ce que la fenêtre peut montrer d'une réponse : seuls les états connus, des
 * numéros de version bien formés, et les deux pages (lot 109) pour une
 * version TROUVÉE. Tout le reste est « impossible » — jamais un « à jour »
 * par défaut.
 */
function lireResultatMiseAJour(r) {
  const version = (v) => (/^\d{1,4}(\.\d{1,4}){0,2}$/.test(String(v ?? '')) ? String(v) : '');
  const installee = version(r?.installee);
  if (r?.etat === 'coupee') return { etat: 'coupee' };
  if (r?.etat === 'a-jour' && installee) return { etat: 'a-jour', installee };
  if (r?.etat === 'disponible' && installee && version(r.trouvee)) {
    return { etat: 'disponible', installee, trouvee: version(r.trouvee), pages: lirePagesMiseAJour(r.liens) };
  }
  return { etat: 'impossible' };
}

/** Le corps de la fenêtre, pour un état. */
function corpsMiseAJour(e) {
  if (e.etat === 'recherche') {
    return `<p class="maj-annonce maj-recherche"><span class="spinner" aria-hidden="true"></span> Recherche d'une mise à jour…</p>`;
  }
  if (e.etat === 'a-jour') {
    return `<p class="maj-annonce">crabe est à jour</p>
      <p class="maj-texte">Version installée : v${esc(e.installee)}</p>`;
  }
  if (e.etat === 'disponible') {
    return `<p class="maj-annonce">Une mise à jour est disponible</p>
      <dl class="maj-versions">
        <dt>Version installée</dt><dd>v${esc(e.installee)}</dd>
        <dt>Version trouvée</dt><dd>v${esc(e.trouvee)}</dd>
      </dl>
      <p class="maj-texte">crabe ne se met pas à jour tout seul : la personne qui gère ce serveur installe la nouvelle version.</p>
      ${e.pages ? `<div class="maj-gestes">
        <a class="maj-lien" href="${esc(e.pages.commentFaire)}" target="_blank" rel="noopener noreferrer">Comment mettre à jour</a>
        <a class="maj-lien-second" href="${esc(e.pages.nouveautes)}" target="_blank" rel="noopener noreferrer">Nouveautés</a>
      </div>` : ''}`;
  }
  if (e.etat === 'coupee') {
    return `<p class="maj-annonce">Impossible de vérifier pour le moment</p>
      <p class="maj-texte">La recherche des mises à jour n'est pas activée sur ce serveur : la personne qui l'a installé peut l'activer.</p>`;
  }
  return `<p class="maj-annonce">Impossible de vérifier pour le moment</p>
    <p class="maj-texte">Réessayez plus tard, et vérifiez que le serveur de crabe a bien accès à Internet.</p>
    <button type="button" class="maj-reessayer" id="maj-reessayer" onclick="lancerVerificationMiseAJour()">Réessayer</button>`;
}

/** Le bouton qui a ouvert la fenêtre : désactivé pendant la recherche. */
function declencheurMiseAJour(occupe) {
  const bouton = verificationMaj.declencheur;
  if (!bouton) return;
  bouton.disabled = !!occupe;
  if (occupe) bouton.setAttribute('aria-busy', 'true');
  else bouton.removeAttribute('aria-busy');
}

/**
 * Ouvre la fenêtre et lance la recherche.
 *
 * @param {{declencheur?: HTMLElement|null, verifier?: Function, delai?: number}} [options]
 *   `verifier` : la fonction de vérification (celle du serveur par défaut ;
 *   les essais la simulent) ; `delai` : la durée maximale, en millisecondes.
 */
function ouvrirVerificationMiseAJour({ declencheur = null, verifier = null, delai = DELAI_VERIFICATION_MAJ_MS } = {}) {
  if (verificationMaj.ouverte) return verificationMaj.promesse;
  verificationMaj.ouverte = true;
  verificationMaj.declencheur = declencheur;
  verificationMaj.verifier = verifier || (() => verifierMiseAJourParLeServeur({ delai }));
  verificationMaj.delai = delai;
  $('maj-overlay').classList.add('show');
  $('maj-fermer').focus();
  return lancerVerificationMiseAJour();
}

/** Une recherche (ou celle en cours), puis son état — si la fenêtre est encore là. */
async function lancerVerificationMiseAJour() {
  if (!verificationMaj.ouverte) return;
  verificationMaj.numero += 1;
  const numero = verificationMaj.numero;
  // « Réessayer » disparaît : le focus ne doit pas tomber dans le vide.
  if ($('maj-dialog').contains(document.activeElement) && document.activeElement.id === 'maj-reessayer') $('maj-fermer').focus();
  $('maj-corps').innerHTML = corpsMiseAJour({ etat: 'recherche' });
  $('maj-dialog').setAttribute('aria-busy', 'true');
  declencheurMiseAJour(true);

  if (!verificationMaj.promesse) {
    const delai = verificationMaj.delai || DELAI_VERIFICATION_MAJ_MS;
    let minuterie;
    const borne = new Promise((resolve) => { minuterie = setTimeout(() => resolve({ etat: 'impossible' }), delai); });
    verificationMaj.promesse = Promise.race([Promise.resolve().then(() => verificationMaj.verifier()), borne])
      .catch(() => ({ etat: 'impossible' }))
      .finally(() => {
        clearTimeout(minuterie);
        verificationMaj.promesse = null;
      });
  }
  const resultat = await verificationMaj.promesse;
  if (numero !== verificationMaj.numero || !verificationMaj.ouverte) return;
  $('maj-dialog').removeAttribute('aria-busy');
  declencheurMiseAJour(false);
  $('maj-corps').innerHTML = corpsMiseAJour(lireResultatMiseAJour(resultat));
}

/** Ferme la fenêtre : le focus revient au bouton qui l'a ouverte. */
function fermerVerificationMiseAJour() {
  if (!verificationMaj.ouverte) return;
  verificationMaj.ouverte = false;
  verificationMaj.numero += 1;
  $('maj-overlay').classList.remove('show');
  $('maj-dialog').removeAttribute('aria-busy');
  // Une recherche encore en cours se termine sans rien montrer ; rouvrir la
  // fenêtre s'y raccroche (aucune seconde recherche).
  declencheurMiseAJour(false);
  verificationMaj.declencheur?.focus?.();
}

/** Échap ferme ; la tabulation reste dans la fenêtre. */
function clavierVerificationMiseAJour(event) {
  if (!verificationMaj.ouverte) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    fermerVerificationMiseAJour();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = [...$('maj-dialog').querySelectorAll('button:not([disabled]), a[href]')]
    .filter((e) => e.offsetParent !== null);
  if (!focusables.length) return;
  const premier = focusables[0];
  const dernier = focusables[focusables.length - 1];
  if (event.shiftKey && (document.activeElement === premier || !$('maj-dialog').contains(document.activeElement))) {
    event.preventDefault();
    dernier.focus();
  } else if (!event.shiftKey && (document.activeElement === dernier || !$('maj-dialog').contains(document.activeElement))) {
    event.preventDefault();
    premier.focus();
  }
}

$('maj-overlay')?.addEventListener?.('keydown', clavierVerificationMiseAJour);
// Le clic à côté ferme ET rend le focus : enregistré avant le gestionnaire
// commun (plus bas), qui ne fait que masquer.
$('maj-overlay')?.addEventListener?.('click', (event) => {
  if (event.target === event.currentTarget) fermerVerificationMiseAJour();
});

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------

// 0.2.22 : la veille des opérations s'endort dans un onglet caché ; elle
// reprend ici, dès qu'il redevient visible. 0.2.27 : ralentie plutôt
// qu'endormie tant qu'une opération est ouverte, elle relit aussitôt aussi.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (opsBandeau.enSommeil || opsBandeau.operations.some(opOuverte)) veilleOperations().catch(() => {});
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  for (const id of ['modal-overlay', 'qv-overlay', 'access-overlay', 'generic-overlay', 'info-config-overlay', 'dr-overlay', 'memoire-overlay', 'releve-envoi-overlay']) {
    $(id).classList.remove('show');
  }
  closeHomePanel();
  closeMobileMenu();
  fermerPanneauNotifications();
  if (menuCompte.ouvert) fermerMenuCompte({ rendreFocus: true });
});

$('info-config-overlay')?.addEventListener?.('keydown', clavierInformationConfiguration);
// Le clic à côté ferme la fenêtre d'information ET rend le focus à la fiche :
// enregistré AVANT le gestionnaire commun ci-dessous, qui ne fait que masquer.
$('info-config-overlay')?.addEventListener?.('click', (event) => {
  if (event.target === event.currentTarget) fermerInformationConfiguration();
});

// 1.0.0 — un clic à côté de la fenêtre ne masque pas un relevé en cours : elle
// continuerait de tourner sur le serveur, hors de vue. Enregistré AVANT le
// gestionnaire commun ci-dessous, qu'il arrête pour ce seul cas.
$('rb-overlay')?.addEventListener?.('click', (event) => {
  if (event.target === event.currentTarget && rb().mode === 'releve') event.stopImmediatePropagation();
});

document.querySelectorAll('.modal-overlay').forEach((overlay) => {
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) overlay.classList.remove('show');
  });
});

async function boot() {
  applyTheme(localStorage.getItem('crabe.theme') === 'light');

  const session = await api('/auth/me');
  state.me = session.user;
  state.security = session.security;
  state.policy = session.policy;
  state.settings = session.settings;
  state.pendingEmailChange = session.pendingEmailChange;
  state.smtpConfigured = !!session.smtpConfigured;

  // Toutes les dates de l'interface passeront par ces réglages.
  fmt.configure(session.settings);

  applyAvatar();
  prepareAdminMenu();

  // Cartes ou liste, et les tris : chargés AVANT le premier écran, sinon il
  // s'afficherait dans le mode par défaut puis sauterait dans le bon.
  // 0.2.23 : avec le catalogue, et non plus avant lui.
  await Promise.all([loadPrefs(), loadConnectors()]);

  // Il n'existe plus qu'un accueil : le tableau de bord configurable.
  // `users.landing_page` reste en base (migration non destructive) mais
  // n'est plus lue par l'interface. Exceptions : les adresses des pages qui en
  // ont une — /suivi (lot 106) et son filtre `?service=`, /documents
  // (lot 107), /profil/<section> et /administration/<section> (lot 108).
  ouvrirSelonAdresse({ historique: 'remplacer' });

  // La veille du bandeau des opérations démarre une fois la session posée,
  // et vit ensuite au rythme décrit plus haut.
  veilleOperations().catch(() => {});

  // La pastille de la cloche (lot 76) : un relevé au démarrage, puis elle vit
  // au rythme de l'écran « Vos notifications » lui-même — pas de boucle, pour
  // la même raison que releverNotifications.
  releverBadgeNotifications();

  // Après l'écran, jamais avant : la bannière de mise à jour n'a pas le droit
  // de retarder l'accueil, et son absence (réseau muet, vérification coupée)
  // est un silence total.
  afficherBandeauMiseAJour().catch(() => {});
}

/**
 * La bannière discrète de mise à jour.
 *
 * Elle n'apparaît que si le serveur connaît POSITIVEMENT une version plus
 * récente (voir server/version.js : vérification coupée par défaut, une
 * interrogation par jour au plus, échec réseau = silence). Le geste affiché
 * est celui de l'administrateur — crabe ne se met jamais à jour tout seul.
 * « Plus tard » retient la version écartée : la bannière ne reviendra que
 * pour une version plus récente encore. Lot 109 : « Comment mettre à jour »
 * y mène à la page qui l'explique, si le serveur en donne une adresse de la
 * forme attendue (celle de la fenêtre « Vérifier les mises à jour »).
 */
async function afficherBandeauMiseAJour() {
  const sante = await api('/sante');
  const maj = sante && sante.miseAJour;
  if (!maj || !maj.version) return;
  if (localStorage.getItem('crabe.update.ignoree') === maj.version) return;

  const bandeau = document.createElement('div');
  bandeau.className = 'update-banner';

  const texte = document.createElement('span');
  texte.textContent = `Une mise à jour est disponible (v${maj.version}) — `;
  const geste = document.createElement('code');
  geste.textContent = 'docker compose pull && docker compose up -d';
  texte.appendChild(geste);

  const page = depotDeLaPageMaj(maj.commentFaire, 'docs/MISE-A-JOUR.md') ? String(maj.commentFaire) : '';
  const lien = page ? document.createElement('a') : null;
  if (lien) {
    lien.className = 'update-banner-lien';
    lien.href = page;
    lien.target = '_blank';
    lien.rel = 'noopener noreferrer';
    lien.textContent = 'Comment mettre à jour';
  }

  const fermer = document.createElement('button');
  fermer.type = 'button';
  fermer.className = 'update-banner-close';
  fermer.textContent = 'Plus tard';
  fermer.addEventListener('click', () => {
    localStorage.setItem('crabe.update.ignoree', maj.version);
    bandeau.remove();
  });

  bandeau.appendChild(texte);
  if (lien) bandeau.appendChild(lien);
  bandeau.appendChild(fermer);
  document.body.insertBefore(bandeau, document.body.firstChild);
}
