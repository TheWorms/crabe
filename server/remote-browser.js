'use strict';

/**
 * Navigateur distant — se connecter à un fournisseur sans manipuler de fichier.
 *
 * ─── Ce que ça remplace ──────────────────────────────────────────────────────
 *
 * Le lot 5 livrait la capture de session sous forme de fichier : lancer
 * `tools/capture-session.js` sur son poste, se connecter dans la fenêtre qui
 * s'ouvre, récupérer un JSON, le téléverser dans crabe. Ça marche, mais ce
 * n'est pas le parcours attendu. Ce module offre celui d'une connexion par
 * fournisseur d'identité : on clique « Se connecter », une fenêtre s'ouvre, on
 * s'authentifie, on revient dans crabe connecté.
 *
 * La fenêtre en question est un vrai Chromium, qui tourne SUR LE SERVEUR et
 * s'affiche dans l'onglet de l'utilisateur. Quatre processus l'y amènent :
 *
 *     Xvfb :99                    un écran X sans écran, en mémoire
 *       └── chromium (Playwright) headless:false, DISPLAY=:99
 *     x11vnc  → 127.0.0.1:5999    filme cet écran en RFB
 *     websockify → 127.0.0.1:6180 emballe le RFB dans un WebSocket
 *       └── relayé par crabe, après vérification de la session applicative,
 *           jusqu'au client noVNC de la page (voir routes/remote-login.js)
 *
 * C'est générique : Free Mobile s'en sert aujourd'hui, Amazon et tout futur
 * connecteur à double authentification s'en serviront demain. Un connecteur
 * déclare simplement un bloc `remoteLogin` dans son manifeste (URL de départ,
 * marqueur de réussite, conseil affiché).
 *
 * ─── Sécurité : lire avant de toucher ────────────────────────────────────────
 *
 * Ce flux affiche un navigateur RÉELLEMENT CONNECTÉ aux comptes de
 * l'utilisateur. Quiconque atteint le flux VNC atteint ses comptes. D'où, sans
 * exception :
 *
 *   - `x11vnc` et `websockify` écoutent EXCLUSIVEMENT sur 127.0.0.1. Jamais
 *     0.0.0.0, jamais un port ouvert sur le réseau. Personne d'autre que crabe
 *     lui-même ne peut les joindre ;
 *   - le seul chemin d'accès est le relais de crabe, qui vérifie la session
 *     applicative AVANT d'ouvrir la moindre socket ;
 *   - un jeton à USAGE UNIQUE, lié au couple (utilisateur, connecteur), est
 *     exigé à chaque attachement, et meurt avec la session ;
 *   - le mot de passe VNC est tiré au hasard à chaque session, écrit dans un
 *     fichier en 0600, effacé à l'extinction, et n'apparaît dans AUCUN
 *     journal — ni celui de crabe, ni celui de systemd ;
 *   - aucune capture d'écran, aucun enregistrement du flux, à aucun moment.
 *
 * ─── Robustesse ──────────────────────────────────────────────────────────────
 *
 *   - **une seule session à la fois** sur toute l'instance. Chromium plus Xvfb
 *     pèsent près d'un gigaoctet ; deux en parallèle mettraient le conteneur à
 *     genoux ;
 *   - **dix minutes maximum**, puis extinction d'office. Un onglet fermé ne
 *     doit pas laisser un navigateur tourner jusqu'au prochain redémarrage ;
 *   - **extinction systématique** : succès, échec, abandon, délai dépassé,
 *     fermeture de l'onglet, arrêt du service. Tout passe par `terminate()`,
 *     qui ne lève jamais ;
 *   - **nettoyage au démarrage** : un crabe qui redémarre pendant une session
 *     laisse des orphelins derrière lui. On les tue et on libère les
 *     affichages avant d'accepter quoi que ce soit.
 *
 * ─── Testabilité ─────────────────────────────────────────────────────────────
 *
 * Tout ce qui touche au système passe par un « runtime » injectable : `spawn`,
 * `fs`, `launchBrowser`, `now`. La suite de tests fabrique donc des processus
 * et un navigateur simulés, et vérifie le cycle de vie complet — allocation
 * d'affichage, verrou, délai, extinction — sans qu'aucun Xvfb ni Chromium ne
 * soit lancé. C'est ce qui rend ce module vérifiable en intégration.
 */

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const nodeOs = require('node:os');
const nodeCrypto = require('node:crypto');
const { spawn: nodeSpawn } = require('node:child_process');

const detection = require('./connectors/login-detection');
const identity = require('./connectors/browser-identity');
const cookieBanner = require('./connectors/obstructions');
// La MÊME preuve de connexion que celle du connecteur PrestaShop : deux
// réponses différentes à « est-on connecté ? » seraient deux occasions de se
// tromper (voir connectors/preuve-connexion.js).
const preuve = require('./connectors/preuve-connexion');
const controleSession = require('./connectors/controle-session');
const messagesEchec = require('./connectors/messages-echec');
const sessionState = require('./connectors/session-state');
// Lot 105 (R6) — toute adresse écrite au journal de la fenêtre : l'hôte et le
// chemin masqué (`adresseMasquee`), sans requête ni fragment.
const releve = require('./connectors/releve-navigation');
// Le chemin du profil persistant vient du MODULE PARTAGÉ : le connecteur
// rouvrira exactement ce répertoire (voir connectors/profil-persistant.js).
const profilPersistant = require('./connectors/profil-persistant');
// La cloison de la fenêtre (bilan du 25/10/2026) : environnement réduit,
// `file://` et réseau local refusés, sélecteur de fichier intercepté.
const cloison = require('./cloison-navigateur');
// Le verrou de profil aussi : un profil persistant ne supporte qu'UN Chromium
// à la fois, et la récupération (auth-sncf.js) prend le même verrou. Sans lui,
// « Se connecter » pendant une récupération mourait sur le message brut de
// Playwright (« profile is already in use » — mesuré le 19/08/2026 à 23:39).
const inflight = require('./connectors/inflight');
// Lot 111 — le jugement de la page des commandes que fait la RÉCUPÉRATION
// sur le profil (bouton « Se connecter », mur anti-robot) : la fenêtre qui
// rend la tenue pour preuve juge avec les mêmes fonctions, jamais une copie.
const profilMarchand = require('./connectors/profil-marchand');

// ---------------------------------------------------------------------------
// Constantes d'exploitation
// ---------------------------------------------------------------------------

/**
 * Affichages X réservés à crabe.
 *
 * Le verrou n'en laisse utiliser qu'un à la fois ; la plage donne de la marge
 * pour repartir proprement quand un affichage n'a pas été libéré (processus
 * tué à coups de SIGKILL, conteneur redémarré à chaud).
 */
const DISPLAY_MIN = 99;
const DISPLAY_MAX = 108;

/** Port RFB d'un affichage : la convention X (5900 + numéro d'écran). */
const VNC_PORT_BASE = 5900;
/** Port WebSocket de websockify, hors de la plage RFB pour rester lisible. */
const WS_PORT_BASE = 6180;

/**
 * Dix minutes SANS ACTIVITÉ, puis extinction (lot 110).
 *
 * Jusqu'au lot 109, c'était dix minutes AU TOTAL depuis l'ouverture, jamais
 * relancées : le 17/10/2026, onze connexions à refaire à la suite, des
 * bandeaux de cookies à fermer, un code à attendre — le compte à rebours ne
 * tenait pas compte de ce que l'utilisateur faisait. Désormais chaque geste
 * dans la fenêtre (clic, touche, molette relayés par l'écran ; texte collé ;
 * identifiants saisis ; « Enregistrer » ; page qui change sous ses doigts)
 * relance les dix minutes (`noterActivite`).
 */
const SESSION_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Le plafond absolu d'une fenêtre, quoi qu'il s'y passe (lot 110) : trois
 * fois l'ancien délai total. Un seul affichage sert toute l'instance, et le
 * Chromium de la fenêtre tient le profil du service : une fenêtre oubliée ne
 * doit pas le garder indéfiniment.
 */
const SESSION_PLAFOND_MS = 30 * 60 * 1000;
/** Rythme de surveillance de la page. */
const POLL_MS = 700;
/** Attente maximale de l'apparition de la socket X après le lancement d'Xvfb. */
const XVFB_READY_TIMEOUT_MS = 15_000;
/** Combien de temps une session terminée reste lisible par le client. */
const LINGER_MS = 90_000;

// La patience du contrôle de session : `connectors/controle-session.js` (0.2.8).

/**
 * Sursis accordé à une session dont le flux vient de tomber.
 *
 * Un onglet fermé ne doit pas retenir un Chromium pendant dix minutes ; une
 * coupure de réseau d'une seconde ne doit pas faire tout recommencer. Une
 * minute tranche entre les deux : le client se rebranche avec un jeton neuf,
 * ou la session s'éteint.
 */
const DETACH_GRACE_MS = 60_000;

/**
 * Sursis accordé à un onglet ouvert VIDE par le site avant d'être refermé.
 *
 * Mesuré le 08/09/2026 sur Electro Dépôt : le parcours de connexion ouvre un
 * second onglet qui reste `about:blank` et qui devient l'onglet ACTIF — c'est
 * lui que noVNC montre, et l'utilisateur se retrouve devant un écran blanc
 * pendant que la page « Compte Client » vit dans l'onglet voisin (fenêtre
 * abandonnée au bout de 45 secondes ce jour-là). Un onglet vide n'est jamais
 * une page à montrer ni à juger — mais une fenêtre surgissante OAuth légitime
 * naît vide AUSSI, le temps que son adresse arrive : d'où ce sursis, large,
 * avant la fermeture. Refermer l'onglet vide rend la main à l'onglet du site.
 */
const DELAI_ONGLET_VIDE_MS = 5_000;

/**
 * Patience accordée à `browser.close()` avant de passer en force (lot 48).
 *
 * Le soir du 22/08/2026, l'utilisateur a dû tuer des processus Chromium à la main pour
 * libérer le verrou de profil partagé. Or `shutdown()` ATTENDAIT `close()`
 * sans limite : un Chromium coincé (page lourde, garde anti-robot, processus
 * zombie) suspendait toute l'extinction — auxiliaires jamais arrêtés,
 * affichage jamais rendu, session jamais close. Passé ce délai, l'extinction
 * continue sans lui, et les Chromium restés sur l'affichage reçoivent SIGKILL.
 */
const BROWSER_CLOSE_TIMEOUT_MS = 8_000;

/**
 * Délai avant le SIGKILL des auxiliaires qui ont ignoré le SIGTERM (lot 35).
 *
 * Mesuré le 15/08/2026 : DEUX websockify écoutaient le port 6180 — l'un avait
 * survécu au SIGTERM d'une session précédente, et comme l'affichage (donc le
 * port) est rendu sans attendre la mort réelle, la session suivante a relancé
 * le sien par-dessus. Un SIGTERM n'est qu'une demande polie ; deux secondes
 * plus tard, ce qui vit encore est tué pour de bon.
 */
const KILL_ESCALATION_MS = 2_000;

/** Résolution de l'écran virtuel. Assez large pour un formulaire confortable. */
const SCREEN = { width: 1280, height: 800, depth: 24 };

/**
 * Délai entre deux caractères frappés dans la fenêtre distante.
 *
 * Une frappe instantanée fait perdre des caractères aux formulaires qui
 * écoutent chaque touche — masques de saisie, jauges de force de mot de passe.
 * Douze millisecondes restent imperceptibles (moins d'une seconde pour un mot
 * de passe de soixante caractères) et suffisent partout.
 */
const DELAI_FRAPPE_MS = 12;

/**
 * Longueur maximale d'un texte saisi d'un coup.
 *
 * Un mot de passe, un identifiant ou un code : jamais plus de quelques
 * dizaines de caractères. La borne est large, elle sert à empêcher qu'une
 * requête ne fasse frapper un mégaoctet pendant dix minutes.
 */
const SAISIE_MAX_CARACTERES = 4096;

/**
 * Mémoire à disposer pour lancer Chromium sans risque.
 *
 * Le conteneur a été porté à 4 Go pour ce lot. En dessous d'un gigaoctet et
 * demi de libre, Chromium meurt en cours de route sans rien dire — et c'est
 * exactement ce qu'il ne faut pas laisser arriver en silence.
 */
const MEMOIRE_LIBRE_MINIMALE_MO = 1200;
const MEMOIRE_TOTALE_MINIMALE_MO = 3000;

/** Emplacements possibles du client noVNC, dans l'ordre d'essai. */
const NOVNC_CANDIDATS = ['/usr/share/novnc', '/usr/local/share/novnc', '/usr/share/webapps/novnc'];

/**
 * Répertoire personnel imposé au navigateur, sous `CRABE_DATA_DIR`.
 *
 * ─── Pourquoi ce répertoire existe ───────────────────────────────────────────
 *
 * Le compte système `crabe` est créé avec `--no-create-home` : son `HOME` vaut
 * `/home/crabe`, **qui n'existe pas**. En mode invisible, Chromium s'en
 * accommode. En mode VISIBLE — le seul qui nous intéresse ici — il y installe
 * la base de son gestionnaire de plantage, l'écriture échoue, et le navigateur
 * meurt au lancement sans rien dire d'exploitable :
 *
 *     chrome_crashpad_handler: --database is required
 *     <process did exit: exitCode=null, signal=SIGTRAP>
 *
 * Côté utilisateur, ça donnait « Erreur interne du serveur » à chaque tentative
 * — c'est-à-dire le lot 6 entier inutilisable en production, alors que la suite
 * de tests était au vert et que le connecteur `free` (invisible) fonctionnait.
 *
 * La correction ne dépend donc d'AUCUNE configuration système : le navigateur
 * reçoit un `HOME` que crabe possède, sous `dataDir`, donc couvert par le
 * `ReadWritePaths` de l'unité systemd. `deploy/crabe.service` pose la même
 * valeur en `Environment=HOME=…` pour qu'une installation neuve soit correcte
 * d'emblée, mais le code n'en dépend pas.
 */
const BROWSER_HOME_DIRNAME = 'navigateur';

/**
 * Les noms sous lesquels Chromium apparaît dans /proc (lot 48).
 *
 * Le paquet Playwright livre `chrome` ; les distributions `chromium` ou
 * `chromium-browser` ; le shell headless `headless_shell`. La reconnaissance
 * sert au nettoyage — elle est TOUJOURS croisée avec l'affichage (variable
 * DISPLAY), jamais utilisée seule.
 */
const MOTIF_NOM_CHROMIUM = /^(chrome|chromium|chromium-browser|headless_shell)$/;

/** Binaires système, avec le paquet Debian qui les apporte. */
const BINAIRES = [
  { bin: 'Xvfb', paquet: 'xvfb', role: 'l\'écran X en mémoire' },
  { bin: 'x11vnc', paquet: 'x11vnc', role: 'la diffusion de cet écran en VNC' },
  { bin: 'websockify', paquet: 'websockify', role: 'l\'emballage du VNC en WebSocket' },
];

// ---------------------------------------------------------------------------
// Runtime injectable
// ---------------------------------------------------------------------------

/**
 * Tout ce que ce module emprunte au système. Remplacé en test par des doubles.
 * @returns {object}
 */
function defaultRuntime() {
  return {
    // 0.2.19 (lot l26) : la ligne de chaque fenêtre (connexions-fenetre.js).
    journalFenetre: {
      // Un SERVICE seulement : l'autorisation d'un stockage n'a pas de ligne.
      ouvrir: (userId, connectorId) => (require('./connectors/registry').has(connectorId)
        ? require('./connexions-fenetre').ouvrir(userId, connectorId)
        : null),
      fermer: (id, fin) => require('./connexions-fenetre').fermer(id, fin),
    },
    fs: nodeFs,
    os: nodeOs,
    spawn: nodeSpawn,
    /**
     * Envoi d'un signal à un processus qui n'est pas notre enfant.
     *
     * Injectable, et pas seulement par souci de symétrie : le nettoyage des
     * orphelins lit `/proc` puis tue ce qu'il y trouve. Un test qui simule
     * `/proc` avec des numéros inventés enverrait, sans ce point d'injection,
     * de vrais SIGTERM à de vrais processus de la machine.
     */
    kill: (pid, signal) => process.kill(pid, signal),
    now: () => Date.now(),
    randomBytes: (n) => nodeCrypto.randomBytes(n),
    /** Chemins scrutés pour trouver un binaire (le PATH du service). */
    pathDirs: () => String(process.env.PATH || '').split(nodePath.delimiter).filter(Boolean),
    /** Répertoire de travail des fichiers éphémères (mot de passe VNC). */
    runDir: () => require('./config').config.dataDir,
    /**
     * Répertoire personnel du navigateur. `null` = déduit de `runDir()`.
     * Point d'injection réservé aux tests : la valeur de production est
     * volontairement liée à `dataDir`, seul emplacement inscriptible.
     */
    browserHomeDir: null,
    procDir: () => '/proc',
    x11SocketDir: () => '/tmp/.X11-unix',
    novncDirs: () => [process.env.CRABE_NOVNC_DIR, ...NOVNC_CANDIDATS].filter(Boolean),
    /** Lance un navigateur Playwright. Absent des tests, remplacé par un double. */
    launchBrowser: null,
    /**
     * Journal. Volontairement injectable : rien ne doit fuir en test.
     *
     * Le troisième argument attribue la ligne à un connecteur : la source
     * devient `remote-browser:<id>`, que l'écran « Logs → Connecteurs »
     * affiche avec le journal du connecteur (lot 48). Le soir du 22/08/2026,
     * tout ce que la fenêtre disait dormait sous la source globale
     * `remote-browser`, visible seulement dans « Logs → Application » — et la
     * soirée s'est diagnostiquée à l'aveugle.
     */
    log: (level, message, connectorId = null) => require('./applog')[level](
      connectorId ? `remote-browser:${connectorId}` : 'remote-browser',
      message
    ),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
  };
}

// ---------------------------------------------------------------------------
// Prérequis système
// ---------------------------------------------------------------------------

/** Le binaire est-il présent et exécutable quelque part dans le PATH ? */
function findBinary(runtime, name) {
  for (const dir of runtime.pathDirs()) {
    const candidate = nodePath.join(dir, name);
    try {
      runtime.fs.accessSync(candidate, nodeFs.constants.X_OK);
      return candidate;
    } catch {
      /* pas ici */
    }
  }
  return null;
}

/** Répertoire du client noVNC, reconnu à la présence de son cœur. */
function findNovnc(runtime) {
  for (const dir of runtime.novncDirs()) {
    try {
      if (runtime.fs.existsSync(nodePath.join(dir, 'core', 'rfb.js'))) return dir;
    } catch {
      /* chemin illisible */
    }
  }
  return null;
}

/** Playwright est-il réellement installable en mémoire ? */
function findPlaywright() {
  try {
    require.resolve('playwright');
    return true;
  } catch {
    return false;
  }
}

/**
 * Ce qui manque pour ouvrir un navigateur distant, et comment y remédier.
 *
 * Appelé au démarrage du service ET à chaque affichage de fiche de connecteur :
 * c'est cette réponse qui grise le bouton « Se connecter » avec une
 * explication, plutôt que de le laisser échouer sans dire pourquoi.
 *
 * @param {object} [runtime]
 * @returns {{ok: boolean, missing: Array<object>, memory: object, novncDir: string|null,
 *            playwright: boolean, reason: string|null}}
 */
function checkPrerequisites(runtime = defaultRuntime()) {
  const missing = [];

  const binaries = {};
  for (const { bin, paquet, role } of BINAIRES) {
    const found = findBinary(runtime, bin);
    binaries[bin] = found;
    if (!found) {
      missing.push({
        id: bin,
        label: bin,
        detail: `${bin} assure ${role}.`,
        remedy: `apt install ${paquet}`,
      });
    }
  }

  const novncDir = findNovnc(runtime);
  if (!novncDir) {
    missing.push({
      id: 'novnc',
      label: 'noVNC',
      detail: 'noVNC est le client qui affiche le navigateur dans votre onglet.',
      remedy: 'apt install novnc',
    });
  }

  const playwright = findPlaywright();
  if (!playwright) {
    missing.push({
      id: 'playwright',
      label: 'Playwright',
      detail: 'Playwright pilote le navigateur qui s\'ouvre sur le portail.',
      remedy: 'npm install playwright && npx playwright install chromium',
    });
  }

  const memory = memorySnapshot(runtime);
  if (memory.totalMb < MEMOIRE_TOTALE_MINIMALE_MO) {
    missing.push({
      id: 'memoire',
      label: 'Mémoire',
      detail:
        `Le conteneur dispose de ${memory.totalMb} Mo au total : Chromium et Xvfb en `
        + 'demandent près de 1 Go à eux deux.',
      remedy: 'Porter la mémoire du conteneur à 4 Go (pct set 710 -memory 4096).',
    });
  }

  return {
    ok: missing.length === 0,
    missing,
    memory,
    novncDir,
    playwright,
    binaries,
    reason: missing.length ? describeMissing(missing) : null,
  };
}

/** Phrase affichée sous un bouton grisé : ce qui manque, et quoi faire. */
function describeMissing(missing) {
  const noms = missing.map((m) => m.label).join(', ');
  return (
    `Connexion par navigateur indisponible — il manque : ${noms}. `
    + 'Vous pouvez continuer avec un fichier de session.'
  );
}

/**
 * La mémoire encore disponible sous le plafond du service (0.2.21), en octets,
 * ou `null` quand aucun plafond ne se lit (pas de cgroup v2, aucune limite).
 *
 * `process.availableMemory()` rend le plafond MOINS `memory.current` — et
 * `memory.current` compte le cache des fichiers lus et écrits (documents,
 * copies vers les stockages, base), que le noyau rend dès qu'on lui demande.
 * Mesuré en production le 10/11/2026, une récupération en cours : 1 828 Mo
 * « occupés », dont 983 Mo de cache (736 Mo inactifs) pour 801 Mo de mémoire
 * des programmes. La fenêtre de connexion était refusée pendant toute la
 * série des récupérations planifiées, sur « 846 Mo libres ».
 *
 * Ici, l'occupation est celle qui ne se reprend pas : `memory.current` moins
 * le cache inactif (`inactive_file`), comme le « working set » des outils de
 * supervision des conteneurs. Le plafond est le plus bas de `memory.high` et
 * `memory.max` — le premier fait ralentir le service, le second l'arrête.
 *
 * @param {{fs?: object, dossier?: string|null}} [options] `dossier` : le cgroup
 *   à lire (essais, et mesure depuis l'extérieur du service) ; sinon celui du
 *   processus, lu dans `/proc/self/cgroup`.
 * @returns {{disponible: number, plafond: number, occupe: number, cacheInactif: number}|null}
 */
function memoireDuCgroupe({ fs = nodeFs, dossier = null } = {}) {
  try {
    let chemin = dossier;
    if (!chemin) {
      const ligne = String(fs.readFileSync('/proc/self/cgroup', 'utf8'))
        .split('\n').find((l) => l.startsWith('0::'));
      if (!ligne) return null;
      chemin = nodePath.posix.join('/sys/fs/cgroup', ligne.slice(3).trim());
    }
    const lire = (nom) => String(fs.readFileSync(nodePath.posix.join(chemin, nom), 'utf8')).trim();
    const limite = (nom) => {
      const v = lire(nom);
      return v === 'max' ? Infinity : Number(v);
    };
    const plafond = Math.min(limite('memory.max'), limite('memory.high'));
    if (!Number.isFinite(plafond) || plafond <= 0) return null;
    const courant = Number(lire('memory.current'));
    const cacheInactif = Number(/^inactive_file (\d+)$/m.exec(lire('memory.stat'))?.[1] || 0);
    if (!Number.isFinite(courant) || !Number.isFinite(cacheInactif)) return null;
    const occupe = Math.max(0, courant - cacheInactif);
    return { disponible: Math.max(0, plafond - occupe), plafond, occupe, cacheInactif };
  } catch {
    return null;
  }
}

/**
 * La réserve qu'il faut pour ouvrir la fenêtre : celle de l'administration
 * (0.2.26, `server/memoire.js` — 1 200 Mo tant que rien n'est réglé), ou celle
 * qu'un essai injecte.
 */
function reserveDeLaFenetreMo(runtime) {
  if (Number.isFinite(runtime?.reserveFenetreMo)) return runtime.reserveFenetreMo;
  try {
    return require('./memoire').reglages().fenetreMo;
  } catch {
    return MEMOIRE_LIBRE_MINIMALE_MO;
  }
}

/** Mémoire du conteneur, en mégaoctets. */
function memorySnapshot(runtime) {
  const toMb = (bytes) => Math.round(bytes / (1024 * 1024));
  const totalMb = toMb(runtime.os.totalmem());
  // Bilan du 25/10/2026 : la mémoire disponible POUR CRABE, plafond du service
  // compris (`MemoryMax` de systemd, `mem_limit` de Docker), quand c'est le
  // vrai système qu'on interroge — `os.freemem()` ne voit que la machine
  // entière. Un `os` injecté (essais) fait foi. 0.2.21 : sous le plafond, le
  // cache libérable ne compte plus comme occupé (`memoireDuCgroupe`), et la
  // machine elle-même borne toujours le résultat.
  let libre;
  if (runtime.os === nodeOs) {
    const cgroupe = (runtime.memoireDuCgroupe || memoireDuCgroupe)();
    libre = cgroupe
      ? Math.min(cgroupe.disponible, nodeOs.freemem())
      : typeof process.availableMemory === 'function' ? process.availableMemory() : nodeOs.freemem();
  } else {
    libre = runtime.os.freemem();
  }
  const freeMb = toMb(libre);
  const neededMb = reserveDeLaFenetreMo(runtime);
  return { totalMb, freeMb, neededMb, enough: freeMb >= neededMb };
}

/**
 * Ce qui occupe crabe en ce moment, en une phrase pour l'utilisateur (0.2.21),
 * ou '' quand rien ne tourne. Lu en mémoire, sans sonde : les récupérations
 * en cours et en file (une à la fois pour tout crabe, lot 90), et la visite
 * d'entretien des sessions. Les services d'un AUTRE compte ne sont pas nommés.
 *
 * @param {number} userId
 * @param {{enCours: {userId: number, connectorId: string, startedAt: string}[],
 *          enAttente: {userId: number}[], visite: boolean}} occupations
 * @param {{nom?: (id: string) => string, maintenant?: number}} [options]
 */
function phraseOccupations(userId, { enCours = [], enAttente = [], visite = false } = {}, { nom = (id) => id, maintenant = Date.now() } = {}) {
  const depuis = (iso) => {
    const minutes = Math.floor((maintenant - Date.parse(iso)) / 60000);
    if (!Number.isFinite(minutes)) return '';
    return minutes < 1 ? ' (depuis moins d\'une minute)' : ` (depuis ${minutes} min)`;
  };
  const morceaux = enCours.map((p) => (p.userId === userId
    ? `la récupération ${nom(p.connectorId)}${depuis(p.startedAt)}`
    : 'une récupération d\'un autre compte'));
  if (enAttente.length) {
    morceaux.push(`${enAttente.length} autre${enAttente.length > 1 ? 's' : ''} en attente`);
  }
  if (visite && !enCours.length) morceaux.push('une visite d\'entretien des sessions');
  return morceaux.length ? `En cours : ${morceaux.join(', ')}.` : '';
}

/** Les occupations réelles de crabe, pour `phraseOccupations`. Ne lève jamais. */
function occupationsDeCrabe() {
  try {
    const scheduler = require('./scheduler');
    let visite = false;
    try {
      visite = !!require('./entretien-sessions').visiteEnCours?.();
    } catch {
      visite = false;
    }
    return { enCours: scheduler.runningPairs(), enAttente: scheduler.pairesEnAttente(), visite };
  } catch {
    return { enCours: [], enAttente: [], visite: false };
  }
}

/** Le nom affiché d'un service, son identifiant à défaut. */
function nomDuService(connectorId) {
  try {
    const registry = require('./connectors/registry');
    return registry.has(connectorId) ? registry.manifest(connectorId).name : connectorId;
  } catch {
    return connectorId;
  }
}

// ---------------------------------------------------------------------------
// Affichages
// ---------------------------------------------------------------------------

const vncPortFor = (display) => VNC_PORT_BASE + display;
const wsPortFor = (display) => WS_PORT_BASE + (display - DISPLAY_MIN);

/**
 * Le gestionnaire proprement dit.
 *
 * Une instance par processus (voir le singleton en bas de fichier), mais la
 * fabrique reste exportée : chaque test peut avoir la sienne, avec son propre
 * runtime simulé, sans interférer avec les autres.
 */
/** L'adresse d'une page, ou '' quand elle est illisible (navigation en cours). */
function urlDe(page) {
  try {
    return String(page?.url?.() || '');
  } catch {
    return '';
  }
}

/**
 * Un onglet « vide » : `about:blank` et les écrans internes du navigateur.
 * Jamais une page à juger — il ne dit rien du site ni de la session.
 */
function estOngletVide(url) {
  const adresse = String(url || '').trim();
  return !adresse || adresse.startsWith('about:') || adresse.startsWith('chrome:');
}

/**
 * Un chemin qui n'est qu'un `null`/`undefined` coercé en chaîne — la signature
 * d'une variable absente devenue segment d'adresse : `location = x` avec `x`
 * nul mène le navigateur vers `.../null`, `href = obj.champ` avec un champ
 * manquant vers `.../undefined`.
 */
const MOTIF_SEGMENT_NUL = /^\/(null|undefined)\/?$/i;

/**
 * Refuse une adresse impossible à visiter, avec une phrase qui dit quoi faire.
 *
 * Le 09/09/2026, le navigateur distant de Bricomarché s'est retrouvé sur
 * `www.bricomarche.com/null` — une 404 « La page demandée n'existe pas ». Une
 * adresse dont un morceau est un `null`/`undefined` coercé en chaîne ne mène
 * jamais nulle part de bon : mieux vaut lever ICI, avant la moindre
 * navigation, que d'ouvrir une fenêtre sur une page inexistante et laisser
 * l'utilisateur (et le diagnostic) deviner ce qui a manqué.
 *
 * @param {string} adresse
 * @returns {boolean} vrai si l'adresse est vide, littéralement `null`/
 *   `undefined`, illisible, ou d'un chemin `/null`|`/undefined`.
 */
function adresseInvisitable(adresse) {
  const brut = (adresse === null || adresse === undefined) ? '' : String(adresse).trim();
  if (!brut) return true;
  if (/^(null|undefined)$/i.test(brut)) return true;
  let parsee;
  try {
    parsee = new URL(brut);
  } catch {
    // Une adresse qu'`URL` ne sait pas lire n'est pas navigable : on la refuse
    // plutôt que de la passer telle quelle à `page.goto`, qui la résoudrait de
    // façon imprévisible (relative à la page courante).
    return true;
  }
  return MOTIF_SEGMENT_NUL.test(parsee.pathname);
}

/**
 * Rend l'adresse si elle est visitable, sinon lève une erreur exposable qui
 * nomme le service. La garde générale demandée après le `/null` de Bricomarché
 * (lot 77) : aucune navigation de la fenêtre ne part vers une adresse absente.
 *
 * @param {string} adresse
 * @param {string} service nom du connecteur, pour la phrase
 * @returns {string} l'adresse, inchangée
 */
function exigerAdresseVisitable(adresse, service = 'ce service') {
  if (adresseInvisitable(adresse)) {
    const montrable = (adresse === null || adresse === undefined || String(adresse).trim() === '')
      ? '(vide)'
      : String(adresse).trim();
    const err = new Error(
      `crabe n'ouvre pas la connexion à ${service} : l'adresse à visiter est incomplète `
        + `ou invalide (${montrable}). C'est un défaut de configuration de ce service, pas un `
        + 'problème de votre part — signalez-le à la personne qui administre crabe.'
    );
    err.statusCode = 400;
    err.expose = true;
    err.code = 'adresse-invisitable';
    throw err;
  }
  return String(adresse).trim();
}

/**
 * L'onglet à retenir parmi plusieurs — la leçon d'Electro Dépôt (08/09/2026).
 *
 * Le contrôle de session jugeait le DERNIER onglet ouvert ; le site venait
 * d'en ouvrir un resté `about:blank`, et c'est lui qui était jugé — un onglet
 * vide, à la place de la page « Compte Client » ouverte à côté. La règle,
 * générale parce que tout site qui ouvre un onglet au login est concerné :
 *
 *   - avec une adresse de référence : l'onglet qui PORTE le site (même
 *     domaine), le plus récent si plusieurs le portent ;
 *   - sinon : le plus récent des onglets non vides — un onglet vide n'est
 *     choisi que s'il n'existe rien d'autre ;
 *   - sans référence, on ne préfère PAS le site : la frappe doit atteindre
 *     la fenêtre surgissante d'un fournisseur d'identité (Google), qui vit
 *     sur un autre domaine.
 */
/**
 * Deux onglets portent-ils la MÊME page (origine + chemin) ?
 *
 * La comparaison ignore la requête et le fragment : c'est la page qui compte,
 * pas l'état qu'elle transporte. Sert à reconnaître un DOUBLON — le site qui
 * ouvre un second onglet de sa propre page de connexion (Boulanger,
 * 08/09/2026 : deux onglets « Me connecter », la saisie partie dans l'un,
 * l'utilisateur devant l'autre).
 */
function memeAdresseOnglet(a, b) {
  try {
    const x = new URL(String(a));
    const y = new URL(String(b));
    // Que des pages http(s) : deux `about:blank` partagent l'origine « null »
    // sans être la même page — les onglets vides ont leur règle à eux (lot 70).
    if (!/^https?:$/.test(x.protocol) || !/^https?:$/.test(y.protocol)) return false;
    return x.origin === y.origin
      && x.pathname.replace(/\/$/, '') === y.pathname.replace(/\/$/, '');
  } catch {
    return false;
  }
}

function choisirOnglet(pages, reference = '') {
  const vivantes = (pages || []).filter((p) => {
    try {
      return p && !p.isClosed?.();
    } catch {
      return false;
    }
  });
  if (reference) {
    const surLeSite = vivantes.filter((p) => preuve.memeSite(urlDe(p), reference));
    if (surLeSite.length) return surLeSite[surLeSite.length - 1];
  }
  const nonVides = vivantes.filter((p) => !estOngletVide(urlDe(p)));
  if (nonVides.length) return nonVides[nonVides.length - 1];
  return vivantes.length ? vivantes[vivantes.length - 1] : null;
}

function createManager(overrides = {}) {
  const runtime = { ...defaultRuntime(), ...overrides };
  // Lot 105 (R6) — le filet : quelle que soit la ligne, une adresse écrite au
  // journal de la fenêtre n'y garde que son hôte et son chemin masqué
  // (`releve.masquerAdresses`). Les phrases de preuve le font déjà à la source ;
  // celui-ci couvre les messages d'erreur du navigateur et toute ligne future.
  const journalBrut = runtime.log;
  runtime.log = (niveau, message, ...reste) => journalBrut(niveau, releve.masquerAdresses(message), ...reste);
  const timeoutMs = overrides.timeoutMs || SESSION_TIMEOUT_MS;
  const plafondMs = overrides.plafondMs || SESSION_PLAFOND_MS;
  const pollMs = overrides.pollMs || POLL_MS;
  // Réglable par les tests : attendre deux vraies secondes pour voir un
  // SIGKILL rendrait la preuve du second rideau interminable.
  const escalationMs = overrides.escalationMs || KILL_ESCALATION_MS;
  // Réglable par les tests : prouver qu'un onglet resté vide est refermé ne
  // doit pas coûter cinq vraies secondes.
  const delaiOngletVideMs = overrides.delaiOngletVideMs || DELAI_ONGLET_VIDE_MS;
  // Même raison : la preuve du navigateur qui refuse de se fermer se joue en
  // millisecondes simulées, pas en huit vraies secondes.
  const closeTimeoutMs = overrides.closeTimeoutMs || BROWSER_CLOSE_TIMEOUT_MS;

  /** Affichages pris par CE processus. */
  const reserved = new Set();
  /** La session en cours, ou null. C'est le verrou d'unicité. */
  let current = null;
  /** La dernière session terminée, gardée le temps que le client la relise. */
  let finished = null;

  // -------------------------------------------------------------------------
  // Allocation d'affichage
  // -------------------------------------------------------------------------

  /**
   * Un affichage est libre si crabe ne l'a pas déjà pris ET si le serveur X
   * n'a pas laissé sa socket derrière lui.
   */
  function isDisplayFree(display) {
    if (reserved.has(display)) return false;
    try {
      return !runtime.fs.existsSync(nodePath.join(runtime.x11SocketDir(), `X${display}`));
    } catch {
      // Répertoire absent : aucun serveur X n'a jamais tourné, tout est libre.
      return true;
    }
  }

  /**
   * Réserve le premier affichage libre de la plage.
   * @returns {number}
   * @throws {Error} si les dix sont pris — le signe qu'un nettoyage a échoué
   */
  function allocateDisplay() {
    for (let display = DISPLAY_MIN; display <= DISPLAY_MAX; display++) {
      if (!isDisplayFree(display)) continue;
      reserved.add(display);
      return display;
    }
    const err = new Error(
      `Aucun affichage libre entre :${DISPLAY_MIN} et :${DISPLAY_MAX} — des processus `
        + 'Xvfb ont survécu à une session précédente. Redémarrez le service crabe.'
    );
    err.statusCode = 503;
    err.expose = true;
    throw err;
  }

  /** Rend l'affichage et efface les fichiers que le serveur X a laissés. */
  function releaseDisplay(display) {
    reserved.delete(display);
    for (const file of [
      nodePath.join(runtime.x11SocketDir(), `X${display}`),
      `/tmp/.X${display}-lock`,
    ]) {
      try {
        runtime.fs.rmSync(file, { force: true });
      } catch {
        /* déjà parti, ou pas à nous : sans conséquence */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Nettoyage des orphelins
  // -------------------------------------------------------------------------

  /**
   * Tue les Xvfb, x11vnc et websockify laissés par une session interrompue.
   *
   * Appelé au démarrage du service. Sans lui, un crabe redémarré pendant une
   * connexion laisse un Chromium authentifié tourner indéfiniment sur un
   * affichage que plus personne ne surveille — et le prochain « Se
   * connecter » échoue faute d'affichage libre.
   *
   * La reconnaissance est volontairement stricte : on ne tue QUE des processus
   * dont le nom est l'un des trois attendus ET dont la ligne de commande porte
   * un numéro d'affichage ou un port de la plage réservée à crabe. Un x11vnc
   * lancé par quelqu'un d'autre sur :0 n'est jamais touché.
   *
   * @returns {{killed: Array<object>, displays: number[], errors: string[]}}
   */
  function cleanupOrphans() {
    const killed = [];
    const errors = [];
    const displays = new Set();

    let pids;
    try {
      pids = runtime.fs.readdirSync(runtime.procDir()).filter((n) => /^\d+$/.test(n));
    } catch {
      // Pas de /proc (macOS, test sans double) : rien à nettoyer, et surtout
      // pas de quoi empêcher le service de démarrer.
      return { killed: [], displays: [], errors: [] };
    }

    for (const pid of pids) {
      let argv;
      try {
        argv = String(runtime.fs.readFileSync(nodePath.join(runtime.procDir(), pid, 'cmdline')))
          .split('\0')
          .filter(Boolean);
      } catch {
        continue; // processus disparu entre le listing et la lecture
      }
      if (!argv.length) continue;

      const nom = nodePath.basename(argv[0]);
      let claim = orphanDisplay(nom, argv);
      // Chromium ne dit pas son affichage dans sa ligne de commande : c'est la
      // variable DISPLAY de son environnement qui le porte (lot 48). Le soir
      // du 22/08/2026, des Chromium survivants ont dû être tués à la main —
      // le nettoyage au démarrage ne les reconnaissait pas.
      if (claim === null && MOTIF_NOM_CHROMIUM.test(nom)) {
        claim = displayDeLEnviron(pid);
      }
      if (claim === null) continue;

      displays.add(claim);
      try {
        runtime.kill(Number(pid), 'SIGTERM');
        killed.push({ pid: Number(pid), name: nom, display: claim });
      } catch (err) {
        // ESRCH : il vient de mourir tout seul, tant mieux.
        if (err.code !== 'ESRCH') errors.push(`${nom} (pid ${pid}) : ${err.message}`);
      }
    }

    for (const display of displays) releaseDisplay(display);

    if (killed.length) {
      runtime.log(
        'warn',
        `Nettoyage au démarrage : ${killed.length} processus orphelin(s) de session de connexion `
          + `arrêté(s) — ${killed.map((k) => `${k.name}(:${k.display})`).join(', ')}.`
      );
      // Second rideau, comme à l'extinction d'une session (lot 35) : un
      // orphelin qui ignore SIGTERM garderait son port, et le premier
      // « Se connecter » du service fraîchement redémarré le retrouverait.
      const rideau = setTimeout(() => {
        for (const k of killed) {
          try {
            if (!runtime.fs.existsSync(nodePath.join(runtime.procDir(), String(k.pid)))) continue;
            runtime.kill(k.pid, 'SIGKILL');
            runtime.log('warn', `Orphelin ${k.name} (pid ${k.pid}) : SIGTERM ignoré — SIGKILL envoyé.`);
          } catch {
            /* mort entre-temps : tant mieux */
          }
        }
      }, escalationMs);
      rideau.unref?.();
    }
    for (const message of errors) runtime.log('warn', `Orphelin non arrêté — ${message}`);

    return { killed, displays: [...displays].sort((a, b) => a - b), errors };
  }

  /**
   * Ce processus est-il l'un des nôtres, et sur quel affichage ?
   * @returns {number|null} le numéro d'affichage, ou null si ce n'est pas à nous
   */
  function orphanDisplay(nom, argv) {
    const ligne = argv.join(' ');

    if (nom === 'Xvfb') {
      return displayInRange(/(?:^|\s):(\d+)\b/.exec(ligne)?.[1]);
    }
    if (nom === 'x11vnc') {
      return (
        displayInRange(/-display\s+:(\d+)/.exec(ligne)?.[1])
        ?? portInRange(/-rfbport\s+(\d+)/.exec(ligne)?.[1], VNC_PORT_BASE + DISPLAY_MIN, VNC_PORT_BASE + DISPLAY_MAX, VNC_PORT_BASE)
      );
    }
    if (nom === 'websockify' || (nom === 'python3' && /websockify/.test(ligne))) {
      // websockify 127.0.0.1:6180 127.0.0.1:5999 — le port d'écoute suffit.
      const port = /127\.0\.0\.1:(\d+)/.exec(ligne)?.[1];
      const fromWs = portInRange(port, WS_PORT_BASE, WS_PORT_BASE + (DISPLAY_MAX - DISPLAY_MIN), WS_PORT_BASE - DISPLAY_MIN);
      if (fromWs !== null) return fromWs;
      return portInRange(port, VNC_PORT_BASE + DISPLAY_MIN, VNC_PORT_BASE + DISPLAY_MAX, VNC_PORT_BASE);
    }
    return null;
  }

  /**
   * L'affichage d'un processus, lu dans son environnement.
   *
   * Réservé aux Chromium : eux seuls ne portent pas leur affichage en argument.
   * `environ` n'est lisible que pour les processus du même utilisateur — ceux
   * de crabe, précisément ceux qu'on cherche. Un environnement illisible rend
   * null : on ne tue jamais sur un doute.
   */
  function displayDeLEnviron(pid) {
    try {
      const environ = String(
        runtime.fs.readFileSync(nodePath.join(runtime.procDir(), String(pid), 'environ'))
      ).split('\0');
      for (const variable of environ) {
        const m = /^DISPLAY=:(\d+)/.exec(variable);
        if (m) return displayInRange(m[1]);
      }
    } catch {
      /* processus disparu, ou environnement d'un autre utilisateur */
    }
    return null;
  }

  /**
   * SIGKILL de ce qui reste de Chromium sur UN affichage de crabe (lot 48).
   *
   * Appelé quand `browser.close()` n'a pas rendu la main dans les temps : le
   * navigateur ne s'éteindra pas poliment, et le laisser courir garderait le
   * profil verrouillé — c'est exactement ce qui a forcé les kills à la main
   * du 22/08/2026. La reconnaissance est stricte : un nom de Chromium ET la
   * variable DISPLAY de l'affichage demandé. Un navigateur d'un autre écran
   * n'est jamais touché.
   */
  function tuerChromiumsSurAffichage(display) {
    let pids = [];
    try {
      pids = runtime.fs.readdirSync(runtime.procDir()).filter((n) => /^\d+$/.test(n));
    } catch {
      return [];
    }
    const tues = [];
    for (const pid of pids) {
      try {
        const argv = String(
          runtime.fs.readFileSync(nodePath.join(runtime.procDir(), pid, 'cmdline'))
        ).split('\0').filter(Boolean);
        if (!argv.length || !MOTIF_NOM_CHROMIUM.test(nodePath.basename(argv[0]))) continue;
        if (displayDeLEnviron(pid) !== display) continue;
        runtime.kill(Number(pid), 'SIGKILL');
        tues.push(Number(pid));
      } catch {
        /* disparu entre le listing et le signal : c'est le but */
      }
    }
    if (tues.length) {
      runtime.log(
        'warn',
        `${tues.length} processus Chromium tué(s) de force sur l'affichage :${display} `
          + `(pid ${tues.join(', ')}).`
      );
    }
    return tues;
  }

  /** « 99 » → 99 si l'affichage est dans la plage de crabe, sinon null. */
  function displayInRange(raw) {
    const n = Number(raw);
    return Number.isInteger(n) && n >= DISPLAY_MIN && n <= DISPLAY_MAX ? n : null;
  }

  /** Un port de la plage réservée, ramené au numéro d'affichage. */
  function portInRange(raw, min, max, base) {
    const n = Number(raw);
    return Number.isInteger(n) && n >= min && n <= max ? n - base : null;
  }

  // -------------------------------------------------------------------------
  // Jetons
  // -------------------------------------------------------------------------

  /**
   * Un jeton neuf, à usage unique, pour attacher un flux à la session.
   *
   * À usage unique VRAIMENT : le relais le consomme et l'efface. Un client qui
   * perd sa connexion en redemande un — ce qu'il ne peut faire qu'en étant
   * authentifié comme le propriétaire de la session. Un jeton intercepté ne
   * vaut donc rien dès qu'il a servi, et rien du tout après l'extinction.
   */
  function mintTicket(session) {
    const token = runtime.randomBytes(32).toString('base64url');
    session.tickets.add(token);
    return token;
  }

  /**
   * Consomme un jeton et rend la session, si et seulement si elle appartient
   * bien à cet utilisateur.
   *
   * Le contrôle de propriété est ICI, côté serveur, et pas seulement dans
   * l'interface : un jeton deviné ou volé ne suffit pas, il faut être connecté
   * en tant que son propriétaire.
   *
   * @param {string} token
   * @param {number} userId
   * @returns {{ok: boolean, session: object|null, error: string|null}}
   */
  function consumeTicket(token, userId) {
    const session = current;
    if (!token || !session || !session.tickets.has(token)) {
      return { ok: false, session: null, error: 'Jeton de connexion inconnu ou déjà utilisé.' };
    }
    if (Number(session.userId) !== Number(userId)) {
      // Volontairement le même message : ne pas confirmer qu'un jeton existe.
      return { ok: false, session: null, error: 'Jeton de connexion inconnu ou déjà utilisé.' };
    }
    session.tickets.delete(token);
    session.attachments += 1;
    // Un flux est de retour : le sursis accordé au précédent n'a plus lieu d'être.
    if (session.graceTimer) {
      clearTimeout(session.graceTimer);
      session.graceTimer = null;
    }
    return { ok: true, session, error: null };
  }

  /**
   * Le flux d'affichage vient de se fermer.
   *
   * Onglet fermé, navigateur quitté, Wi-Fi coupé : de l'extérieur, ces trois
   * cas se ressemblent. On accorde donc une minute — le temps qu'un client
   * revenu se rebranche avec un jeton neuf — puis on éteint. Sans ce sursis,
   * un onglet fermé laisserait un Chromium authentifié tourner jusqu'au bout
   * des dix minutes.
   */
  function noteDetach(session) {
    if (!session || session !== current || session.stopped) return;
    session.attachments = Math.max(0, session.attachments - 1);
    if (session.attachments > 0 || session.graceTimer) return;

    session.graceTimer = setTimeout(() => {
      session.graceTimer = null;
      if (session !== current || session.stopped || session.attachments > 0) return;
      terminate(
        session,
        'cancelled',
        'Fenêtre fermée — le navigateur a été arrêté et rien n\'a été enregistré.'
      );
    }, session.sursisDetachementMs || DETACH_GRACE_MS);
    session.graceTimer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Processus
  // -------------------------------------------------------------------------

  /** Lance un processus enfant et le range dans la session pour l'extinction. */
  function launch(session, name, command, args, options = {}) {
    const child = runtime.spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
    session.processes.push({ name, child });

    // Les sorties des trois auxiliaires ne vont NULLE PART : websockify
    // journalise l'URL de chaque connexion, et x11vnc son argumentaire
    // complet — mot de passe compris sur certaines versions. On les lit pour
    // ne pas remplir le tampon du tube, et on les jette.
    child.stdout?.resume?.();
    child.stderr?.resume?.();

    child.on?.('error', (err) => {
      session.processErrors.push(`${name} : ${err.message}`);
    });
    return child;
  }

  /** Attend que le serveur X ait posé sa socket — sinon Chromium ne trouve rien. */
  async function waitForDisplay(display) {
    const socket = nodePath.join(runtime.x11SocketDir(), `X${display}`);
    const limite = runtime.now() + XVFB_READY_TIMEOUT_MS;
    for (;;) {
      try {
        if (runtime.fs.existsSync(socket)) return true;
      } catch {
        /* répertoire absent : on réessaie */
      }
      if (runtime.now() >= limite) return false;
      await runtime.sleep(200);
    }
  }

  /**
   * Répertoire personnel du navigateur, créé s'il manque.
   *
   * Appelé au démarrage du service ET juste avant chaque lancement : un
   * répertoire effacé entre deux (nettoyage de disque, restauration de
   * sauvegarde) ne doit pas casser la connexion suivante.
   *
   * Lève une erreur d'exploitation LISIBLE plutôt que de laisser Chromium
   * mourir sur un `SIGTRAP` — c'est exactement ce qui rendait le lot 6
   * inutilisable en production sans qu'on puisse le voir dans les journaux.
   *
   * @returns {string} le chemin, existant et accessible en écriture
   */
  function ensureBrowserHome() {
    const dir = runtime.browserHomeDir?.() ?? nodePath.join(runtime.runDir(), BROWSER_HOME_DIRNAME);
    try {
      runtime.fs.mkdirSync(dir, { recursive: true });
      runtime.fs.accessSync(dir, nodeFs.constants.W_OK);
    } catch (err) {
      throw fail(
        `Le dossier de travail du navigateur (${dir}) n'est pas accessible en écriture `
          + `(${err.code || err.message}). Vérifiez que ce chemin appartient à l'utilisateur `
          + 'crabe et qu\'il figure en ReadWritePaths dans l\'unité systemd.',
        503
      );
    }
    return dir;
  }

  /** Fichier de mot de passe VNC, en 0600, hors de tout journal. */
  function writeVncPassword(session) {
    const file = nodePath.join(runtime.runDir(), `.vnc-${session.id}`);
    runtime.fs.writeFileSync(file, `${session.vncPassword}\n`, { mode: 0o600 });
    session.vncPasswordFile = file;
    return file;
  }

  // -------------------------------------------------------------------------
  // Cycle de vie
  // -------------------------------------------------------------------------

  /**
   * Ouvre une session de connexion par navigateur distant.
   *
   * @param {object} options
   * @param {number} options.userId          propriétaire — seul lui pourra s'y attacher
   * @param {string} options.connectorId
   * @param {string} options.connectorName   affiché à l'écran
   * @param {string} options.url             page de connexion du fournisseur
   * @param {string} [options.marker]        texte présent une fois connecté
   * @param {string} [options.hint]          conseil affiché sous le navigateur
   * @param {string} [options.identifiant]   pré-rempli dans le formulaire du
   *        site à l'ouverture. **Jamais un mot de passe** : voir
   *        `login-detection.preremplirIdentifiant`.
   * @param {(state: object) => Promise<object>} options.onDetected
   *        appelé avec l'état de session capturé ; c'est lui qui le chiffre et
   *        l'enregistre. Ce qu'il renvoie est remonté au client tel quel.
   * @returns {Promise<object>} vue publique de la session, jeton compris
   */
  async function start({
    userId,
    connectorId,
    connectorName = connectorId,
    url,
    marker = '',
    hint = '',
    identifiant = '',
    // §6 du lot 14 : la page à ESSAYER avec la session capturée avant de
    // l'enregistrer. Déclarée par le manifeste (`remoteLogin.verifyUrl`).
    // Depuis le lot 37, le contrôle est strict pour tout le monde : l'option
    // `verifyStrict` n'existe plus.
    verifyUrl = '',
    // Lot 40 — sur la page d'essai, RESTER est la preuve. Pour les sites
    // sans marqueur générique de compte mais qui redirigent les anonymes
    // hors de la page de contrôle (`remoteLogin.verifyUrlTient`).
    verifyUrlTient = false,
    // Lot 32 — les adresses du site qui ne prouvent RIEN : vérification
    // anti-robot, page d'attente. Sur elles, la détection dit « en cours » au
    // lieu de conclure (`remoteLogin.attendreUrls`, fragments de chemin).
    attendreUrls = [],
    // Lot 21 — les domaines dont la session vaut la peine d'être gardée
    // (`remoteLogin.keepDomains`). Vide = tout est conservé, comme avant ce lot.
    keepDomains = [],
    // Les identifiants enregistrés, saisis dans le formulaire du site sur
    // demande explicite (§7.3a). Le mot de passe ne sort JAMAIS d'ici : ni
    // dans une réponse HTTP, ni dans un journal, ni dans un diagnostic.
    identifiants = null,
    // 0.2.12 : le service range-t-il un identifiant et un mot de passe dans
    // sa fiche ? `{ cleIdentifiant, cleMotDePasse }` (les clés de ses champs),
    // ou null. Si oui, ce qui est tapé dans le formulaire du site est relevé,
    // et proposé à l'enregistrement une fois la connexion confirmée.
    champsIdentifiants = null,
    // Profil PERSISTANT plutôt que session capturée. Déclaré par le manifeste
    // (`remoteLogin.persistent`) pour les sites dont la protection juge le
    // NAVIGATEUR et pas seulement les cookies — Cloudflare en tête. Voir
    // `persistentLauncher`.
    persistent = false,
    // 1.0.3 — un profil TEMPORAIRE, pour une fenêtre qui ne garde rien (le
    // relevé d'un site) : un vrai profil de navigateur, comme celui des
    // connecteurs qui passent DataDome ou Cloudflare, plutôt qu'un contexte
    // éphémère — et effacé avec la fenêtre (`shutdown`). Un chemin absolu,
    // propre à cette fenêtre ; sans effet quand `persistent` est déclaré.
    profilJetable = '',
    // Lot 48 — la preuve de session se lit dans la FENÊTRE visible, jamais
    // dans un contrôle headless (`remoteLogin.preuveSurFenetre`). Pour les
    // sites dont la garde anti-robot juge le navigateur : Boulanger (Akamai)
    // rendait 404 à tout contrôle headless, cookies de session compris —
    // mesuré le 22/08/2026. Voir `essayerSurLaFenetre`.
    preuveSurFenetre = false,
    // Lot 87 — pas de contrôle par rejeu à l'enregistrement
    // (`remoteLogin.rejeuUnique`, nom HISTORIQUE — erratum au lot 89).
    // Mesuré sur impots.gouv.fr le 05/10/2026 : avec l'ancien enchaînement,
    // le rejeu de contrôle suivi d'un autre rejeu quelques secondes plus tard
    // perdait la session (déconnexion de tout le portail) ; cause non isolée
    // — rejeux rapprochés, ou adresse de contrôle sans `?n=0`. Le même jour,
    // sans contrôle, une capture a été rejouée trois fois en huit minutes,
    // toutes servies : « ne supporte qu'UN rejeu » était faux. La parade,
    // elle, tient : pour ces connecteurs, AUCUN navigateur n'est lancé avec
    // la capture — la récupération qui suit l'enregistrement est la preuve
    // de session.
    rejeuUnique = false,
    // Lot 49 — les marqueurs MESURÉS du service, lus sur le DOM déjà affiché
    // (`remoteLogin.marqueursFenetre`) : l'adresse de contrôle a tenu ET l'un
    // d'eux est dans la page, sans aucune requête supplémentaire. Pour les
    // sites dont la garde peut refuser la seconde requête pendant que la
    // fenêtre affiche la page (Darty, 403 DataDome — mesuré le 23/08/2026).
    marqueursFenetre = [],
    // Lot 68 — le renvoi des anonymes, MESURÉ (`remoteLogin.renvoiAnonyme`).
    // Les applications modernes n'ont pas de lien de déconnexion dans leur
    // page, et peuvent réécrire l'adresse demandée (claude.ai ramène
    // `/settings/billing` vers `/new#settings/billing` — mesuré le
    // 28/08/2026, trois refus d'une session pourtant valide). Quand le
    // manifeste atteste que le site renvoie tout anonyme vers son formulaire
    // de connexion (valeur « connexion »), NE PAS y être renvoyé, en restant
    // sur le site, est la preuve — le principe du lot 67 (Free Mobile),
    // rendu déclaratif.
    renvoiAnonyme = '',
    // Lot 73 — le domaine de l'espace client quand il diffère de la boutique
    // (`remoteLogin.domaineEspaceClient`). Les comptes clients Shopify vivent
    // sur `shopify.com`, pas sur la boutique : un connecté qui demande
    // `/account` est renvoyé vers `shopify.com/<boutique>/account/orders`
    // (mesuré sur Atma le 08/09/2026). Le lot 68 jugerait ce renvoi « vers un
    // autre site » et refuserait (garde `memeSite`) ; déclaré, un renvoi vers
    // ce domaine devient la preuve — les gardes du lot 68 restent.
    domaineEspaceClient = '',
    // Lot 34 — fenêtre SANS capture. L'autorisation OAuth d'une destination
    // n'a rien à photographier : la conclusion vient d'un processus extérieur
    // (`rclone authorize` rend son jeton, ou meurt), jamais de l'écran. La
    // fenêtre n'est alors qu'une vitre : pas de détection, pas de sonde, pas
    // de `save()` — et surtout pas de session du FOURNISSEUR enregistrée :
    // l'utilisateur se connecte chez Google ou pCloud dans cette fenêtre, et
    // cette session-là ne regarde pas crabe. Celui qui a ouvert la fenêtre la
    // conclut par `conclure()`.
    capture = true,
    // Lot 91 — le français natif du navigateur plutôt que la langue forcée
    // (`remoteLogin.langueNative`). Voir connectors/browser-identity.js.
    langueNative = false,
    // 1.0.5 — l'identité NATURELLE du navigateur : sa langue native et son
    // agent d'origine, sans surcharge (`identity.optionsNaturelles`).
    // Pour le relevé d'un site, que DataDome refusait (leroymerlin.fr,
    // 27/11/2026) quand le navigateur de la personne passait.
    identiteNaturelle = false,
    // Lot 105 — les origines dont la session vit dans le `sessionStorage`
    // (`remoteLogin.stockageDeSession`, seul Alma) : leur stockage de session
    // est lu dans la fenêtre à la capture et ajouté à l'état enregistré.
    // Vide : rien n'est lu, l'état capturé ne change pas.
    stockageDeSession = [],
    // Prévenu à la toute fin, quel que soit le chemin de sortie (succès,
    // annulation, délai, onglet fermé, arrêt du service). C'est ce qui permet
    // à l'autorisation de TUER son processus rclone plutôt que de le laisser
    // garder le port 53682 ouvert.
    onFin = null,
    // 0.2.20 — les origines locales que cette fenêtre-là peut joindre malgré
    // la cloison : le serveur de retour d'`rclone authorize`, pour la seule
    // autorisation d'un stockage (voir cloison-navigateur.originePermise).
    adressesLocalesPermises = [],
    // 1.0.0 — appelé avec le contexte du navigateur AVANT la première
    // navigation, juste après la cloison : le relevé d'un site (releve-site.js)
    // y branche ses écoutes, pour ne rien manquer de la toute première page.
    // Rien d'autre ne s'en sert ; une erreur ici empêche l'ouverture.
    avantNavigation = null,
    // 1.0.0 — « connexion » : la fenêtre ne recadre (défilement, curseur posé
    // dans le premier champ) que les écrans qui portent un mot de passe. Le
    // relevé d'un site parcourt aussi des pages ordinaires : y sauter d'office
    // sur le premier champ venu (une recherche, une lettre d'information en
    // pied de page) ferait défiler la page sous les yeux de la personne.
    // Par défaut, rien ne change : tout nouveau formulaire est recadré.
    recadrage = 'toujours',
    // 1.0.0 — false : les onglets de même origine et de même chemin ne sont
    // pas refermés. Le relevé d'un site en ouvre exprès (/#/factures/42,
    // index.php?page=pdf), que la garde du lot 71 prendrait pour des doubles.
    // Par défaut, rien ne change.
    doublons = true,
    // 1.0.0 — le sursis accordé à la fenêtre quand son flux tombe (un onglet
    // fermé, une coupure) avant qu'elle s'éteigne : une minute par défaut
    // (`DETACH_GRACE_MS`). Le relevé d'un site en demande cinq — dix minutes
    // de parcours ne se perdent pas pour un onglet fermé par mégarde. Borné :
    // jamais plus que le délai d'inactivité, qui continue de courir.
    sursisDetachementMs = DETACH_GRACE_MS,
    onDetected = async () => ({}),
  }) {
    // La garde du lot 77, avant TOUT le reste : une adresse d'ouverture absente
    // ou réduite à un `null`/`undefined` ne mérite ni fenêtre, ni Xvfb, ni
    // profil verrouillé — elle est refusée d'emblée, avec une phrase qui dit
    // que c'est le service qui est mal configuré (Bricomarché sur `/null`, le
    // 09/09/2026). `capture: false` (autorisation OAuth d'une destination)
    // n'est pas concerné : sa fenêtre part sur l'écran d'un fournisseur tiers,
    // pas sur une adresse déclarée par un connecteur — mais elle reste une URL
    // http(s) ordinaire, donc la garde la laisse passer sans rien changer.
    exigerAdresseVisitable(url, connectorName);
    if (current) {
      const err = new Error(
        current.userId === userId
          ? 'Une connexion par navigateur est déjà ouverte pour votre compte — terminez-la ou annulez-la.'
          : 'Une autre connexion par navigateur est en cours sur ce serveur. '
            + 'Un seul navigateur peut tourner à la fois : réessayez dans quelques minutes.'
      );
      err.statusCode = 409;
      err.expose = true;
      throw err;
    }

    const prerequisites = checkPrerequisites(runtime);
    if (!prerequisites.ok) {
      const err = new Error(prerequisites.reason);
      err.statusCode = 503;
      err.expose = true;
      err.missing = prerequisites.missing;
      throw err;
    }

    // La mémoire se juge à l'instant du lancement, pas au démarrage du
    // service : un Chromium qui meurt à mi-parcours ne dit jamais pourquoi.
    const memory = memorySnapshot(runtime);
    if (!memory.enough) {
      // 0.2.21 : le refus dit CE QUI occupe crabe — « attendez la fin des
      // récupérations en cours » laissait chercher, le 10/11/2026, une série
      // planifiée que rien à l'écran ne montrait.
      const occupations = phraseOccupations(
        userId,
        (runtime.occupations || occupationsDeCrabe)(),
        { nom: runtime.nomDuService || nomDuService, maintenant: runtime.now() }
      );
      const err = new Error(
        `Mémoire insuffisante pour ouvrir un navigateur : ${memory.freeMb} Mo libres, il en faut `
          + `au moins ${memory.neededMb}. `
          + (occupations
            ? `${occupations} Réessayez quand ce sera terminé, ou utilisez un fichier de session.`
            : 'Aucune récupération n\'est en cours : réessayez dans un instant, ou utilisez un '
              + 'fichier de session ; si cela persiste, signalez-le.')
      );
      runtime.log('warn', `Fenêtre refusée faute de mémoire : ${memory.freeMb} Mo libres. ${occupations || 'Rien en cours.'}`);
      err.statusCode = 503;
      err.expose = true;
      throw err;
    }

    // Le profil persistant est peut-être DÉJÀ OUVERT par une récupération en
    // cours (elles partagent la même connexion enregistrée). Refuser ICI,
    // avant d'allouer quoi que ce soit, avec une phrase qui dit quoi attendre
    // — jamais le message brut de Chromium sur son profil.
    const verrouProfil = persistent ? inflight.profilKey(userId, connectorId) : null;
    if (verrouProfil) {
      inflight.profil.acquire(
        verrouProfil,
        inflight.PORTEUR_FENETRE,
        `Une récupération ${connectorName} est en cours sur ce serveur : elle utilise la même `
          + 'connexion enregistrée. Attendez qu\'elle se termine — quelques minutes — puis réessayez.',
        {
          // La fenêtre vit le temps d'un geste humain, qui ne se borne pas au
          // chronomètre (mesuré le 23/08/2026 : plus de vingt minutes sur un
          // mot de passe) : passé le sursis, le verrou ne se reprend que si
          // le Chromium du profil est MORT — y compris tué au `kill`, le
          // `SingletonLock` restant avec un PID mort.
          preuveDeVie: () => profilPersistant.navigateurVivant(
            profilPersistant.chemin(userId, connectorId)
          ),
        }
      );
    }

    let display;
    try {
      display = allocateDisplay();
    } catch (err) {
      // Le verrou vient d'être pris et `terminate` ne le rendra jamais : pas
      // de session. Rendu ici, sans quoi le profil resterait bloqué 15 minutes.
      if (verrouProfil) inflight.profil.release(verrouProfil);
      throw err;
    }
    const session = {
      id: runtime.randomBytes(9).toString('base64url'),
      userId,
      connectorId,
      connectorName,
      persistent,
      // Calculé ici, une fois : le lanceur et le connecteur doivent viser
      // EXACTEMENT le même répertoire, sans quoi la session ouverte à la main
      // ne servirait à rien.
      profil: persistent ? profilPersistant.chemin(userId, connectorId) : (profilJetable || null),
      // 1.0.3 — effacé avec la fenêtre, sur tous les chemins de sortie.
      profilJetable: !persistent && profilJetable ? profilJetable : null,
      // La clé du verrou de profil pris ci-dessus, rendue par `terminate` —
      // le point de sortie unique, quel que soit le chemin (succès, délai,
      // annulation, erreur de lancement).
      verrouProfil,
      url,
      marker,
      hint,
      // Un identifiant, jamais un mot de passe. Il ne sort de cet objet que
      // pour être frappé dans le formulaire du site (voir `preparerPage`).
      identifiant: String(identifiant || ''),
      verifyUrl: String(verifyUrl || ''),
      verifyUrlTient: !!verifyUrlTient,
      preuveSurFenetre: !!preuveSurFenetre,
      // Lot 110 — la ligne qui dit quoi afficher pour que crabe confirme la
      // connexion (`consigneDe`), et la raison du dernier refus d'enregistrer.
      consigne: consigneDe({ capture: capture !== false, preuveSurFenetre, verifyUrl, hint }),
      raisonRefus: '',
      // Lot 87 — connexion à rejeu unique : aucun contrôle par rejeu, jamais.
      rejeuUnique: !!rejeuUnique,
      marqueursFenetre: Array.isArray(marqueursFenetre)
        ? marqueursFenetre.filter((m) => m && (m.selecteur || m.texte))
        : [],
      // Lot 68 — seule la valeur mesurée « connexion » est comprise ; tout le
      // reste vaut « rien de déclaré », comme pour les autres options.
      renvoiAnonyme: renvoiAnonyme === 'connexion' ? 'connexion' : '',
      // Lot 73 — le domaine de l'espace client déclaré, quand il diffère de la
      // boutique : un renvoi VERS lui est la preuve (Shopify, mesuré sur Atma).
      domaineEspaceClient: String(domaineEspaceClient || '').trim(),
      // Vérifications de session restées sans preuve (lot 48) : au troisième
      // échec, l'écran propose explicitement de renoncer.
      echecsVerification: 0,
      verdictCode: null,
      attendreUrls: Array.isArray(attendreUrls) ? attendreUrls.map(String) : [],
      keepDomains: Array.isArray(keepDomains) ? keepDomains.map(String) : [],
      // ⚠ Le seul endroit de crabe où un mot de passe déchiffré séjourne en
      // mémoire hors d'un connecteur. Il n'est lu que par `saisirIdentifiants`,
      // n'apparaît dans AUCUNE vue publique (voir `publicView`), et disparaît
      // avec la session.
      identifiants: identifiants && identifiants.motDePasse
        ? { identifiant: String(identifiants.identifiant || ''), motDePasse: String(identifiants.motDePasse) }
        : null,
      // 0.2.12 : ce qui a été tapé dans le formulaire du site (en mémoire,
      // jamais journalisé), puis la proposition d'enregistrement.
      champsIdentifiants: champsIdentifiants?.cleMotDePasse ? champsIdentifiants : null,
      saisieVue: null,
      proposition: null,
      capture: capture !== false,
      langueNative: !!langueNative,
      identiteNaturelle: !!identiteNaturelle,
      stockageDeSession: (Array.isArray(stockageDeSession) ? stockageDeSession : [])
        .map((o) => sessionState.origineHttps(o))
        .filter(Boolean),
      onFin: typeof onFin === 'function' ? onFin : null,
      adressesLocalesPermises: Array.isArray(adressesLocalesPermises) ? [...adressesLocalesPermises] : [],
      avantNavigation: typeof avantNavigation === 'function' ? avantNavigation : null,
      recadrage: recadrage === 'connexion' ? 'connexion' : 'toujours',
      doublons: doublons !== false,
      sursisDetachementMs: Math.max(1000, Math.min(Number(sursisDetachementMs) || DETACH_GRACE_MS, timeoutMs)),
      display,
      vncPort: vncPortFor(display),
      wsPort: wsPortFor(display),
      vncPassword: runtime.randomBytes(12).toString('base64url').slice(0, 16),
      vncPasswordFile: null,
      tickets: new Set(),
      attachments: 0,
      processes: [],
      processErrors: [],
      browser: null,
      state: 'starting',
      message: 'Préparation du navigateur…',
      detail: '',
      result: null,
      error: null,
      startedAt: runtime.now(),
      expiresAt: runtime.now() + timeoutMs,
      plafondAt: null,
      memory,
      onDetected,
      timer: null,
      plafondTimer: null,
      graceTimer: null,
      watching: false,
    };
    current = session;
    finished = null;
    // 0.2.19 (lot l26) : chaque fenêtre d'un SERVICE a sa ligne — Logs ›
    // Connecteurs, son rapport, la fiche. Jamais bloquant.
    try {
      session.journalId = runtime.journalFenetre.ouvrir(userId, connectorId);
    } catch {
      session.journalId = null;
    }

    try {
      await bringUp(session);
    } catch (err) {
      // Déjà éteinte (annulation pendant la mise en route) : son état dit
      // pourquoi, on ne le remplace pas par une erreur.
      if (session.stopped) await terminate(session);
      else await terminate(session, 'error', err.message);
      throw err;
    }

    // Le compte à rebours démarre APRÈS le lancement : les quelques secondes
    // de mise en route ne doivent pas être prises sur le temps de l'utilisateur.
    // Lot 110 : dix minutes SANS ACTIVITÉ (`armerInactivite`, relancé par
    // `noterActivite`), sous un plafond absolu de trente minutes.
    session.plafondAt = runtime.now() + plafondMs;
    session.plafondTimer = setTimeout(() => {
      terminate(
        session,
        'timeout',
        'Fenêtre fermée au bout de trente minutes — le navigateur a été arrêté et rien n\'a été '
          + 'enregistré. Rouvrez-la pour recommencer.'
      );
    }, plafondMs);
    session.plafondTimer.unref?.();
    armerInactivite(session);

    watch(session).catch((err) => {
      terminate(session, 'error', err.message);
    });

    runtime.log(
      'info',
      `Session de connexion ouverte pour ${connectorName} (compte ${userId}) sur l'affichage `
        + `:${display} — ${memory.freeMb} Mo libres sur ${memory.totalMb}.`,
      connectorId
    );

    return { ...publicView(session), token: mintTicket(session) };
  }

  /**
   * (Ré)arme les dix minutes d'inactivité (lot 110), sans dépasser le plafond.
   * `expiresAt` suit : c'est lui que lit le compte à rebours de l'écran.
   */
  function armerInactivite(session) {
    if (session.timer) clearTimeout(session.timer);
    const reste = session.plafondAt == null ? timeoutMs : session.plafondAt - runtime.now();
    const delai = Math.max(0, Math.min(timeoutMs, reste));
    session.expiresAt = runtime.now() + delai;
    // Ramenée au plafond, cette minuterie part à la même heure que celle du
    // plafond — parfois avant elle (0.2.14, mesuré sous charge) : c'est alors
    // le plafond qui ferme, et son message qui se lit.
    const auPlafond = delai < timeoutMs;
    session.timer = setTimeout(() => {
      terminate(
        session,
        'timeout',
        auPlafond
          ? 'Fenêtre fermée au bout de trente minutes — le navigateur a été arrêté et rien n\'a été '
            + 'enregistré. Rouvrez-la pour recommencer.'
          : 'Fenêtre fermée après dix minutes sans activité — le navigateur a été arrêté et rien '
            + 'n\'a été enregistré.'
      );
    }, delai);
    session.timer.unref?.();
  }

  /**
   * Un geste de l'utilisateur : les dix minutes repartent (lot 110). Sans
   * effet sur une session finie, ou pas encore armée (mise en route).
   */
  function noterActivite(session) {
    if (!session || session !== current || session.stopped || !session.timer) return false;
    if (!['running', 'saving'].includes(session.state)) return false;
    armerInactivite(session);
    return true;
  }

  /**
   * L'écran signale un geste dans la fenêtre (clic, touche, molette). Vérifie
   * la propriété, comme toute lecture ; rend la vue, compte à rebours relancé.
   */
  function activite(userId, connectorId = null) {
    const session = sessionFor(userId, connectorId);
    if (!session || session !== current || session.stopped) return null;
    noterActivite(session);
    return publicView(session);
  }

  /** Lance Xvfb, x11vnc, websockify, puis le navigateur. Dans cet ordre. */
  async function bringUp(session) {
    const { display } = session;

    launch(session, 'Xvfb', 'Xvfb', [
      `:${display}`,
      '-screen', '0', `${SCREEN.width}x${SCREEN.height}x${SCREEN.depth}`,
      // Aucun port TCP : le serveur X n'est joignable que par sa socket Unix.
      '-nolisten', 'tcp',
      '-noreset',
    ]);

    if (!(await waitForDisplay(display))) {
      throw fail(
        `Le serveur d'affichage n'a pas démarré sur :${display} en `
          + `${XVFB_READY_TIMEOUT_MS / 1000} secondes`
          + (session.processErrors.length ? ` (${session.processErrors.join(' ; ')})` : '')
          + '. Vérifiez que le paquet xvfb est installé.'
      );
    }

    writeVncPassword(session);
    launch(session, 'x11vnc', 'x11vnc', [
      '-display', `:${display}`,
      '-rfbport', String(session.vncPort),
      // Deux façons de dire la même chose, et c'est volontaire : cette socket
      // ne doit JAMAIS être joignable depuis le réseau.
      '-localhost',
      '-listen', '127.0.0.1',
      // Mot de passe tiré au hasard pour cette session : il ne protège pas de
      // grand-chose face à crabe lui-même, mais il ferme la porte à tout autre
      // processus du conteneur qui viendrait frapper sur 127.0.0.1.
      '-passwdfile', session.vncPasswordFile,
      // Survit à la déconnexion du client : un flux qui tombe ne doit pas
      // emporter la session de connexion en cours.
      '-forever',
      // Le contrôle d'accès est celui de crabe (jeton à usage unique), pas
      // celui de x11vnc : sans « -shared », une reconnexion après une socket
      // à demi fermée serait refusée et l'utilisateur resterait bloqué.
      '-shared',
      '-noxdamage',
      '-quiet',
    ]);

    launch(session, 'websockify', 'websockify', [
      `127.0.0.1:${session.wsPort}`,
      `127.0.0.1:${session.vncPort}`,
    ]);

    const navigateur = await openBrowser(session);
    // 0.2.22 : annulée (ou service arrêté) pendant les secondes de mise en
    // route, la session est déjà éteinte — sans navigateur à fermer, puisqu'il
    // n'était pas encore là. Celui qui arrive ici n'aurait plus eu personne
    // pour le fermer.
    if (session.stopped) {
      await Promise.resolve().then(() => navigateur.close?.()).catch(() => {});
      throw fail('La fenêtre a été fermée pendant sa mise en route.', 409);
    }
    session.browser = navigateur;
    session.state = 'running';
    session.message = 'Connectez-vous dans la fenêtre ci-dessous.';
  }

  /** Ouvre Chromium sur l'affichage alloué, à la page de connexion. */
  async function openBrowser(session) {
    const launcher = runtime.launchBrowser || defaultLauncher;
    let browser;
    try {
      browser = await launcher({
        display: session.display,
        url: session.url,
        screen: SCREEN,
        // Sans un HOME inscriptible, Chromium visible meurt sur un SIGTRAP.
        // Voir BROWSER_HOME_DIRNAME, en tête de fichier.
        home: ensureBrowserHome(),
        // Non nul → `defaultLauncher` bascule sur `launchPersistentContext`.
        profil: session.profil || null,
        langueNative: !!session.langueNative,
        identiteNaturelle: !!session.identiteNaturelle,
        permises: session.adressesLocalesPermises || [],
        avantNavigation: session.avantNavigation || null,
      });
    } catch (err) {
      // Filet sous le verrou de profil : si un Chromium tient ENCORE le
      // profil (récupération qui ne prend pas le verrou, processus survivant),
      // Chromium meurt sur son « ProcessSingleton ». Ce message technique brut
      // ne doit jamais atteindre l'écran — mesuré le 19/08/2026 à 23:39.
      if (session.profil
        && /Singleton|already running|already in use|existing browser session/i.test(String(err?.message))) {
        throw fail(
          `Le navigateur enregistré de ${session.connectorName} est déjà ouvert sur ce serveur — `
            + 'probablement par une récupération en cours, qui utilise la même connexion. '
            + 'Attendez qu\'elle se termine — quelques minutes — puis réessayez.',
          409
        );
      }
      throw err;
    }
    if (!browser?.page) throw fail('Le navigateur n\'a pas pu être lancé.');
    return browser;
  }

  /**
   * Surveille la page jusqu'à la connexion, puis enregistre.
   *
   * L'écran d'attente est recadré à chaque changement de formulaire : les
   * portails à validation en deux temps enchaînent plusieurs écrans, et sans
   * ça la fenêtre s'ouvre sur la bannière plutôt que sur les champs.
   *
   * ─── La sonde sur changement d'adresse (lot 32) ──────────────────────────
   *
   * Chez Hetzner, l'authentification DÉPOSE l'utilisateur sur une page que la
   * détection ne peut pas juger connectée — et la fenêtre restait ouverte
   * jusqu'à ce qu'il aille lui-même sur la page des factures (constaté quatre
   * fois les 13–14/08/2026 : chaque cérémonie ne s'est conclue qu'une fois
   * `/invoice` atteinte à la main). Or crabe SAIT vérifier une session sans
   * rien demander à l'écran : c'est exactement ce que fait `essayerSession`
   * sur la page de contrôle du manifeste.
   *
   * Donc : à chaque fois que l'adresse de la fenêtre CHANGE alors que la
   * détection ne conclut pas, on essaie la session capturée sur `verifyUrl`,
   * en STRICT — seule une preuve positive (marqueur de compte connecté) vaut
   * enregistrement ; un essai muet ou impossible laisse la fenêtre ouverte,
   * il ne prouve rien. Une navigation est rare (un envoi de formulaire, une
   * redirection), la sonde ne coûte donc que quelques lancements headless par
   * connexion — et jamais pendant que l'utilisateur tape : taper ne change
   * pas l'adresse.
   */
  /**
   * Referme les onglets ouverts par le site et restés vides (lot 70).
   *
   * Chromium montre l'onglet ACTIF — et un `about:blank` ouvert au clic de
   * connexion le devient (Electro Dépôt, 08/09/2026) : l'utilisateur voit un
   * écran blanc pendant que la page du site vit dans l'onglet voisin. Un
   * onglet resté vide au-delà du sursis (une fenêtre surgissante OAuth
   * légitime naît vide, le temps que son adresse arrive) est refermé — la
   * main revient à l'onglet du site. La page surveillée par le moteur n'est
   * jamais refermée, même vide : c'est elle que la détection lit.
   *
   * `vus` retient quand chaque onglet a été vu vide pour la première fois ;
   * un onglet qui a reçu une adresse entre-temps en sort aussitôt.
   */
  async function fermerOngletsVides(session, vus) {
    let pages = [];
    try {
      pages = session.browser?.context?.pages?.() || [];
    } catch {
      return; // contexte fermé : plus rien à trier
    }
    const encoreVides = new Set();
    for (const p of pages) {
      if (p === session.browser?.page) continue;
      let vivante = false;
      try {
        vivante = !p?.isClosed?.();
      } catch {
        vivante = false;
      }
      if (!vivante || !estOngletVide(urlDe(p))) continue;
      encoreVides.add(p);
      const depuis = vus.get(p) ?? Date.now();
      vus.set(p, depuis);
      if (Date.now() - depuis < delaiOngletVideMs) continue;
      try {
        await p.close();
        encoreVides.delete(p);
        runtime.log(
          'info',
          `Session ${session.connectorName} : un onglet ouvert par le site et resté vide a été `
            + 'refermé — il masquait la fenêtre de connexion.',
          session.connectorId
        );
      } catch {
        /* déjà refermé : rien à faire */
      }
    }
    for (const p of [...vus.keys()]) {
      if (!encoreVides.has(p)) vus.delete(p);
    }
  }

  /**
   * Referme les onglets en DOUBLE du site (lot 71).
   *
   * Boulanger, 08/09/2026 : le site ouvre un second onglet de sa propre page
   * de connexion. Deux onglets identiques, et AUCUN signal ne dit lequel est
   * au premier plan — mesuré sur le CT : sous les drapeaux d'automatisation,
   * `document.visibilityState` rend « visible » et `hasFocus()` rend vrai sur
   * les DEUX onglets d'une même fenêtre (Playwright désactive la mise en
   * sommeil des onglets d'arrière-plan). La saisie visait « le dernier onglet
   * non vide » ; l'utilisateur regardait l'autre.
   *
   * Puisque le premier plan ne se lit pas, on supprime l'ambiguïté : un
   * onglet qui duplique la page d'un onglet plus ancien (même origine, même
   * chemin) est refermé passé le même sursis que les onglets vides — le temps
   * qu'une navigation légitime lui donne une adresse à lui. La page
   * surveillée par le moteur n'est jamais refermée, et l'onglet survivant est
   * ramené au premier plan : ce que l'utilisateur voit redevient ce que crabe
   * lit et remplit.
   */
  async function fermerOngletsDoublons(session, vus) {
    let pages = [];
    try {
      pages = session.browser?.context?.pages?.() || [];
    } catch {
      return; // contexte fermé : plus rien à trier
    }
    const vivantes = pages.filter((p) => {
      try {
        return p && !p.isClosed?.() && !estOngletVide(urlDe(p));
      } catch {
        return false;
      }
    });
    const encoreDoubles = new Set();
    for (let i = 0; i < vivantes.length; i++) {
      const p = vivantes[i];
      if (p === session.browser?.page) continue;
      // Un doublon duplique un onglet PLUS ANCIEN (ou la page surveillée,
      // toujours née la première) : c'est le nouveau venu qui se referme,
      // jamais l'onglet où l'utilisateur travaille depuis le début.
      const jumeau = vivantes.find(
        (q, j) => q !== p && (j < i || q === session.browser?.page)
          && memeAdresseOnglet(urlDe(q), urlDe(p))
      );
      if (!jumeau) continue;
      encoreDoubles.add(p);
      const depuis = vus.get(p) ?? Date.now();
      vus.set(p, depuis);
      if (Date.now() - depuis < delaiOngletVideMs) continue;
      try {
        await p.close();
        encoreDoubles.delete(p);
        await jumeau.bringToFront?.().catch?.(() => {});
        runtime.log(
          'info',
          `Session ${session.connectorName} : un onglet en double de la même page a été refermé — `
            + 'la fenêtre revient sur l\'onglet d\'origine, celui que crabe lit et remplit.',
          session.connectorId
        );
      } catch {
        /* déjà refermé : rien à faire */
      }
    }
    for (const p of [...vus.keys()]) {
      if (!encoreDoubles.has(p)) vus.delete(p);
    }
  }

  /**
   * Le remplissage automatique (0.2.11), à chaque NOUVEAU formulaire.
   *
   * Demande de l'utilisateur du 01/11/2026 : que le formulaire du service remplisse
   * seul celui du site. Une connexion en deux pages montre deux formulaires :
   * l'adresse va sur le premier, le mot de passe sur le second. Seuls les
   * champs VIDES sont remplis — jamais par-dessus ce que l'utilisateur a
   * tapé — et rien n'est envoyé : la case du site, un code reçu et la
   * validation restent à l'utilisateur. Ne lève jamais.
   */
  async function remplirAuNouveauFormulaire(session) {
    const rempli = await remplirFormulaire(session, { seulementVides: true, auto: true })
      .catch(() => ({ ok: false }));
    if (rempli.ok) {
      const avant = session.remplissageAuto || {};
      session.remplissageAuto = {
        identifiant: !!(rempli.identifiant || avant.identifiant),
        motDePasse: !!(rempli.motDePasse || avant.motDePasse),
      };
    }
  }

  /**
   * Ce qui est tapé dans le formulaire du site (0.2.12) : la dernière adresse
   * et le dernier mot de passe non vides, relevés à chaque tour — une
   * connexion en deux pages les montre l'un après l'autre. Gardé en mémoire
   * dans la session, jamais journalisé, jamais dans une vue publique. Ne lève
   * jamais.
   */
  async function releverIdentifiants(session) {
    if (!session.champsIdentifiants) return;
    const page = pageActive(session);
    if (!page?.evaluate) return;
    const lu = await page.evaluate((selecteurs) => {
      const visible = (e) => e && e.getBoundingClientRect().height > 0;
      const mdp = [...document.querySelectorAll('input[type="password"]')].find((e) => visible(e) && e.value);
      let id = null;
      for (const sel of selecteurs) {
        id = [...document.querySelectorAll(sel)].find((e) => visible(e) && e.type !== 'password' && e.value.trim());
        if (id) break;
      }
      return { identifiant: id ? id.value.trim() : '', motDePasse: mdp ? mdp.value : '' };
    }, detection.SELECTEURS_IDENTIFIANT).catch(() => null);
    if (!lu || (!lu.identifiant && !lu.motDePasse)) return;
    const vue = session.saisieVue || { identifiant: '', motDePasse: '' };
    if (lu.identifiant && !/[\r\n]/.test(lu.identifiant)) vue.identifiant = lu.identifiant.slice(0, 254);
    if (lu.motDePasse) vue.motDePasse = lu.motDePasse.slice(0, 1024);
    session.saisieVue = vue;
  }

  /**
   * Une fois la connexion confirmée (0.2.12) : si ce qui a été tapé diffère de
   * ce que la fiche garde, la proposition d'enregistrement est préparée, pour
   * le temps où la session reste lisible ; sinon tout est oublié.
   */
  function preparerProposition(session) {
    const vue = session.saisieVue;
    session.saisieVue = null;
    if (!session.champsIdentifiants || !vue?.motDePasse) return;
    const garde = session.identifiants;
    const identifiant = vue.identifiant || garde?.identifiant || '';
    if (garde && garde.motDePasse === vue.motDePasse && garde.identifiant === identifiant) return;
    session.proposition = { identifiant, motDePasse: vue.motDePasse };
    const minuteur = setTimeout(() => { session.proposition = null; }, LINGER_MS);
    minuteur.unref?.();
    runtime.log(
      'info',
      `Session ${session.connectorName} : des identifiants différents de ceux de la fiche ont été tapés `
        + `(identifiant ${identifiant ? 'vu' : 'absent'}, mot de passe vu) — leur enregistrement est proposé.`,
      session.connectorId
    );
  }

  /**
   * La réponse à la proposition (0.2.12) : `enregistrer` rend les identifiants
   * (pour la fiche, une seule fois) ; sinon ils sont oubliés. Dans les deux
   * cas, la proposition disparaît.
   */
  function repondreIdentifiants(userId, connectorId, enregistrer) {
    const session = sessionFor(userId, connectorId);
    const proposition = session?.proposition || null;
    if (session) session.proposition = null;
    if (!proposition) return { ok: false, error: 'Aucune proposition en attente (la fenêtre est fermée depuis trop longtemps).' };
    if (!enregistrer) {
      runtime.log('info', `Session ${session.connectorName} : enregistrement des identifiants refusé, ils sont oubliés.`, session.connectorId);
      return { ok: true };
    }
    return { ok: true, identifiants: proposition, champs: session.champsIdentifiants };
  }

  async function watch(session) {
    session.watching = true;
    const { page } = session.browser;
    let derniereSignature = '';
    let derniereUrl = null;
    let derniereUrlSondee = null;
    // Les onglets vides ouverts par le site, et depuis quand (lot 70).
    const ongletsVides = new Map();
    // Les onglets en double de la même page, et depuis quand (lot 71).
    const ongletsDoubles = new Map();

    await preparerPage(session, page);

    // ─── Fenêtre sans capture (lot 34) ───────────────────────────────────────
    //
    // Rien à détecter, rien à photographier : la conclusion vient de
    // l'extérieur (`conclure()`), jamais de l'écran. On garde UNE seule
    // attention : recadrer le champ actif quand le formulaire change, pour que
    // la saisie parte au bon endroit — les pages d'autorisation enchaînent
    // identifiant, mot de passe, parfois un code. Aucune sonde, aucun
    // `save()` : la garde du lot 33 est respectée par construction, puisque
    // rien ici ne peut fermer la fenêtre.
    if (!session.capture) {
      while (session === current && session.state === 'running') {
        await fermerOngletsVides(session, ongletsVides);
        // 1.0.0 : le relevé d'un site garde ses onglets de même chemin (`doublons`).
        if (session.doublons) await fermerOngletsDoublons(session, ongletsDoubles);
        // L'indice de région (lot 34, pCloud) : la redirection de retour vers
        // le serveur local d'rclone porte `hostname=eapi.pcloud.com` pour un
        // compte européen — une information que le jeton imprimé ne porte pas
        // et que seule cette fenêtre voit passer. On ne retient QUE ce
        // paramètre : le reste de l'URL porte le code d'autorisation, qui ne
        // doit exister nulle part.
        try {
          const adresse = page.url();
          if (/^https?:\/\/(127\.0\.0\.1|localhost):\d+\/\?/.test(adresse)) {
            const indice = new URL(adresse).searchParams.get('hostname');
            if (indice) session.indiceRegion = String(indice);
          }
        } catch {
          /* une page en cours de navigation n'a pas toujours d'URL lisible */
        }

        const signature = await detection.fieldSignature(page).catch(() => '');
        if (signature && signature !== derniereSignature) {
          if (derniereSignature) noterActivite(session);
          derniereSignature = signature;
          // 1.0.0 : en recadrage « connexion », seul un écran à mot de passe
          // est recadré (la signature porte le type de chaque champ visible).
          if (session.recadrage !== 'connexion' || /(^|\|)password/.test(signature)) {
            await detection.focusForm(page).catch(() => {});
          }
          await remplirAuNouveauFormulaire(session);
        }
        await releverIdentifiants(session);
        await runtime.sleep(pollMs);
      }
      return;
    }

    while (session === current && session.state === 'running') {
      // Un onglet vide ouvert par le site cache la fenêtre : il se referme
      // même quand la boucle attend un geste de l'utilisateur (lot 70).
      await fermerOngletsVides(session, ongletsVides);
      await fermerOngletsDoublons(session, ongletsDoubles);
      // Un essai de session a déjà échoué : on n'en relance pas un tous les
      // 700 ms. L'utilisateur finit de se connecter et clique « Enregistrer »
      // — sans quoi on rouvrirait un Chromium en boucle pendant dix minutes.
      if (session.attenteManuelle) {
        await runtime.sleep(pollMs);
        continue;
      }

      const etat = await detection.confirm(page, {
        marker: session.marker,
        urlsEnCours: session.attendreUrls,
        pause: (ms) => runtime.sleep(ms),
      });

      if (etat.ok) return void (await save(session));

      // Le détail dit à l'utilisateur où il en est : « code de validation
      // attendu » vaut mieux qu'un compte à rebours muet.
      session.detail = etat.reason;

      // L'adresse a changé : le site vient de déposer l'utilisateur quelque
      // part. Si la session se prouve sur la page de contrôle, elle est
      // établie — inutile d'attendre un geste que le logiciel sait faire.
      // La première adresse vue (la page de connexion à l'ouverture) ne
      // déclenche rien : personne ne s'y est encore connecté.
      //
      // ─── Et rien avant la PREMIÈRE saisie (lot 38) ───────────────────────
      //
      // Mesuré le 18/08/2026 sur Spotify : la sonde s'est déclenchée ~24 s
      // après l'ouverture, AVANT le mot de passe — la page d'accueil du site
      // avait simplement fini de rediriger. La garde du lot 33 a tenu (la
      // fenêtre est restée ouverte), mais le déclenchement et son message
      // étaient le défaut : un changement d'adresse avant toute saisie est la
      // navigation initiale du site, pas une connexion. Le moteur sait
      // compter les saisies (`session.saisies`, le journal écrit « Texte
      // saisi… N caractère(s) ») : la sonde ne s'arme qu'après la première.
      if (
        etat.url
        && derniereUrl !== null
        && etat.url !== derniereUrl
        && etat.url !== derniereUrlSondee
        && session.verifyUrl
        && (session.saisies || 0) > 0
      ) {
        // ─── Jamais de sonde pendant qu'un écran attend une saisie (lot 33) ──
        //
        // Le 14/08/2026, la sonde a fermé la fenêtre Hetzner devant le champ du
        // code de validation : l'arrivée sur `/2fa` EST un changement
        // d'adresse, et la demi-session (mot de passe passé, code jamais
        // saisi) se prouvait sur la page de contrôle — `/2fa` porte un lien
        // logout. La règle vaut pour tout connecteur : ce que le site répond
        // AILLEURS ne dit rien de ce que l'utilisateur est en train de taper
        // ICI. Quelle que soit la réponse de la sonde, un écran de saisie
        // garde la fenêtre ouverte.
        const saisie = await detection.attendUneSaisie(page);
        if (session !== current || session.state !== 'running') return;
        if (saisie.attend) {
          runtime.log(
            'info',
            `Session ${session.connectorName} : l'adresse a changé mais ${saisie.motif} — `
              + 'pas de sonde, la fenêtre attend l\'utilisateur.',
            session.connectorId
          );
        } else {
          derniereUrlSondee = etat.url;
          const sonde = await sonderSession(session);
          if (session !== current || session.state !== 'running') return;
          if (sonde.ok) return void (await save(session));
          runtime.log(
            'info',
            `Session ${session.connectorName} : l'adresse a changé (${etat.reason}), essai de la `
              + `session sur la page de contrôle — pas encore établie (${sonde.raison}). `
              + 'La fenêtre reste ouverte.',
            session.connectorId
          );
        }
      }
      // Lot 110 — la page qui change sous les doigts de l'utilisateur est un
      // geste : les dix minutes d'inactivité repartent.
      if (etat.url && derniereUrl !== null && etat.url !== derniereUrl) noterActivite(session);
      if (etat.url) derniereUrl = etat.url;

      const signature = await detection.fieldSignature(page);
      if (signature && signature !== derniereSignature) {
        if (derniereSignature) noterActivite(session);
        derniereSignature = signature;
        await detection.focusForm(page);
        await remplirAuNouveauFormulaire(session);
        if (session !== current || session.state !== 'running') return;
      }
      await releverIdentifiants(session);

      await runtime.sleep(pollMs);
    }
  }

  /**
   * La session actuelle se prouve-t-elle, TELLE QUELLE, sur la page de
   * contrôle ? Capture l'état du navigateur visible et le rejoue en strict :
   * seul un marqueur de compte connecté conclut. Ne modifie rien — c'est
   * `save()` qui, sur un oui, refait le chemin complet et enregistre.
   */
  async function sonderSession(session) {
    try {
      // Les cookies tardifs (lot 12) : la redirection qui vient d'avoir lieu
      // peut encore en écrire pendant deux secondes et demie.
      await runtime.sleep(detection.DELAI_COOKIES_TARDIFS_MS);
      // Second regard sur l'écran APRÈS l'attente : au moment du changement
      // d'adresse, la page de validation peut ne pas avoir fini de se rendre —
      // ses champs n'existent pas encore, le premier contrôle de watch() passe
      // à vide. Deux secondes et demie plus tard, ils sont là. Sans ce second
      // regard, la course rejouerait la fermeture du 14/08/2026.
      // L'écran à interroger est celui où l'utilisateur tape — le dernier
      // onglet non vide, jamais un `about:blank` ouvert par le site (lot 70).
      const saisie = await detection.attendUneSaisie(pageActive(session) || session.browser.page);
      if (saisie.attend) {
        return { ok: false, raison: `${saisie.motif} — la fenêtre attend l'utilisateur` };
      }
      const capture = await session.browser.storageState();
      const tri = sessionState.limiterAuxDomaines(capture, session.keepDomains);
      if (!(tri.state.cookies || []).length) {
        return { ok: false, raison: 'aucun cookie à essayer' };
      }
      // SEULE une preuve positive conclut : sur un refus, un doute ou une
      // absence de contrôle, la sonde s'abstient — fermer la fenêtre serait
      // la fermer au nez d'un utilisateur pas encore connecté.
      const essai = await essayerSession(session, tri.state);
      if (essai.verdict === 'confirmee') return { ok: true, preuve: essai.preuve };
      return { ok: false, raison: essai.raison || 'la session ne se prouve pas encore' };
    } catch (err) {
      return { ok: false, raison: `sonde impossible (${err.message})` };
    }
  }

  /**
   * Ce qui est fait dans la fenêtre AVANT de rendre la main à l'utilisateur.
   *
   * Trois gestes, dans cet ordre, et chacun pour une raison précise :
   *
   *   1. **fermer le bandeau de cookies** — la fenêtre s'ouvrait souvent sur un
   *      voile qui cachait le formulaire, et l'utilisateur devait le fermer
   *      lui-même dans un navigateur distant peu réactif. C'est aussi ce qui
   *      empêchait les deux gestes suivants d'atteindre quoi que ce soit ;
   *   2. **pré-remplir l'identifiant** — §3 du lot 13 : quelqu'un qui l'a saisi
   *      dans crabe n'a pas à le retaper ici. Jamais de mot de passe ;
   *   3. **cadrer le formulaire** — seulement si le pré-remplissage n'a pas
   *      déjà placé le curseur, sinon on le déplacerait juste après l'avoir mis
   *      au bon endroit.
   *
   * Aucun des trois ne peut faire échouer l'ouverture : ce sont des conforts.
   */
  async function preparerPage(session, page) {
    await cookieBanner
      .fermer(page, {
        cible: 'input[type="password"], form, button',
        log: (message) => runtime.log('info', message, session.connectorId),
        prefixe: session.connectorName,
      })
      .catch(() => ({ ferme: false }));

    let prerempli = { rempli: false, motDePasseVise: false };
    if (session.identifiant) {
      prerempli = await detection
        .preremplirIdentifiant(page, session.identifiant, { delaiFrappeMs: DELAI_FRAPPE_MS })
        .catch(() => ({ rempli: false, motDePasseVise: false }));

      // L'identifiant lui-même n'est PAS journalisé : c'est une donnée
      // personnelle, et le fait qu'il ait été posé suffit au diagnostic.
      runtime.log(
        'info',
        prerempli.rempli
          ? `Identifiant pré-rempli dans le formulaire de ${session.connectorName}.`
          : `Aucun champ d'identifiant reconnu sur ${session.connectorName} : `
            + 'l\'utilisateur le saisira à la main.',
        session.connectorId
      );
    }

    // 1.0.0 : en recadrage « connexion », la première page n'est pas recadrée
    // d'office non plus — la boucle le fera si elle porte un mot de passe.
    if (!prerempli.motDePasseVise && session.recadrage !== 'connexion') await detection.focusForm(page);
  }

  /**
   * Récupère l'état de session, **l'essaie**, puis l'enregistre.
   *
   * ─── Pourquoi l'essai (lot 14, §6) ────────────────────────────────────────
   *
   * En production, le 11/08/2026 :
   *
   *     03:07:16  Session L'Atelier du Portable capturée — 8 cookie(s).
   *     03:07:19  Votre connexion à L'Atelier du Portable a expiré.
   *
   * Trois secondes. La session enregistrée n'était pas valide **au moment où
   * elle a été enregistrée** — même défaut que les 12 cookies au lieu de 15 du
   * lot 12, mais que la pause `DELAI_COOKIES_TARDIFS_MS` ne suffit pas à
   * couvrir : ici, le parcours de connexion n'était tout simplement pas fini.
   *
   * On ne peut pas le savoir en regardant la page : `detection.confirm` juge
   * ce qui est à l'écran, et un connecteur dont le manifeste ne déclare pas de
   * marqueur (`marker: ""`, le cas de L'Atelier du Portable) se contente de
   * « aucun écran d'authentification visible ». La seule preuve qui vaille est
   * d'ALLER VOIR : rejouer les cookies capturés sur la page des commandes, et
   * y chercher un marqueur de compte.
   *
   * Si l'essai échoue, **on n'enregistre pas** et la fenêtre reste ouverte : à
   * l'utilisateur de finir de se connecter. Un « votre connexion a expiré »
   * dans les secondes qui suivent une capture est le pire compte rendu
   * possible — il accuse le site alors que rien n'a été capturé de valide.
   */
  async function save(session, { manuel = false } = {}) {
    session.state = 'saving';
    session.message = 'Vérification de la connexion…';
    session.detail = '';
    session.raisonRefus = '';

    try {
      // Laisse les cookies de fin de parcours s'écrire avant la photo.
      // 700 ms jusqu'au lot 12, où l'exploration des boutiques a montré qu'une
      // photo trop rapide perd des cookies posés juste après la redirection —
      // 12 au lieu de 15, puis 403 au téléchargement, sans rien pour le dire.
      // Pas de rechargement ici, contrairement à l'outil en ligne de commande :
      // la page affichée appartient à l'utilisateur, qui la regarde.
      await runtime.sleep(detection.DELAI_COOKIES_TARDIFS_MS);
      const capture = await session.browser.storageState();
      // Lot 105 (R4) — le stockage de session des origines DÉCLARÉES, lu dans
      // la fenêtre avec les cookies : `storageState()` ne le porte pas, et le
      // portail d'Alma y garde sa session (mesuré — sans lui, il renvoie vers
      // sa page de connexion). Ajouté à l'état, il est vérifié, enregistré et
      // chiffré avec lui. Sans déclaration : `null`, l'état ne change pas.
      const stockage = await lireStockageDeLaFenetre(session);

      // Lot 21 — on ne garde que les domaines du service, quand le connecteur
      // les déclare. Les premiers services à passer par « Se connecter avec
      // Google » arrivent ici : sans ce tri, la photo emporterait la session
      // Google de l'utilisateur, dont crabe n'a aucun usage. Le tri a lieu
      // AVANT l'essai ci-dessous, pour que ce qui est vérifié soit exactement
      // ce qui sera enregistré — sinon on validerait un état, et on en
      // stockerait un autre.
      const tri = sessionState.limiterAuxDomaines(capture, session.keepDomains);
      const state = stockage ? sessionState.avecStockageDeSession(tri.state, stockage) : tri.state;
      if (tri.retires) {
        runtime.log(
          'info',
          `Session ${session.connectorName} : ${tri.gardes} cookie(s) conservé(s), `
            + `${tri.retires} écarté(s) — hors des domaines déclarés par le connecteur.`,
          session.connectorId
        );
      }

      // `naviguer: true` sur les DEUX chemins — clic « Enregistrer » et fin de
      // connexion détectée. Mesuré le 08/09/2026 sur Boulanger : le site dépose
      // l'utilisateur sur /account/my-orders/in-progress après le login, la
      // vérification automatique jugeait CETTE page (adresse de contrôle non
      // tenue, aucun marqueur — les achats en cours sont vides), déclarait la
      // session « non confirmée » et laissait la fenêtre sur les achats en
      // cours. Or arriver ici, c'est que la connexion est jugée finie
      // (detection.confirm, deux lectures) : conduire la fenêtre vers la page
      // de contrôle avant le verdict est la promesse du lot 49. La sonde sur
      // changement d'adresse (`sonderSession`), elle, ne navigue toujours pas.
      const essai = await essayerSession(session, state, { naviguer: true });
      // La fenêtre a pu être FERMÉE pendant l'essai — abandon de l'utilisateur,
      // arrêt du service (lot 48). Plus rien à enregistrer, et surtout pas un
      // état terminal à écraser : `terminate` a déjà dit le sien.
      if (session.stopped) return;
      // Hotfix 18/08/2026 (soir) — « sans-controle » ne vaut plus acceptation
      // silencieuse. À 20:18, une session SNCF Connect de 12 cookies anonymes
      // a été « capturée » 5 secondes après l'ouverture : marqueur vide dans
      // le manifeste (la détection concluait sur n'importe quelle page sans
      // champ mot de passe), pas de page de contrôle, et cette porte laissait
      // passer. Sans contrôle possible, seule la parole de l'utilisateur
      // (« Enregistrer ») vaut : c'est lui qui affirme avoir fini.
      const sansControleAccepte = essai.verdict === 'sans-controle' && manuel;
      if (essai.verdict !== 'confirmee' && !sansControleAccepte) {
        // On REVIENT à l'état « running » : la fenêtre reste ouverte, le flux
        // continue, et l'utilisateur voit la consigne sous la fenêtre.
        //
        // Chaque verdict a son message, et chaque message dit QUOI FAIRE
        // (lot 48) : le soir du 22/08/2026, « la page de contrôle n'existe pas
        // (404) » invitait à recliquer « Enregistrer » — un conseil qui ne
        // pouvait mener qu'au même refus, quatre fois de suite sur Boulanger.
        // Une adresse morte n'est pas un parcours inachevé : elle se signale,
        // elle ne se réessaie pas.
        session.state = 'running';
        session.echecsVerification = (session.echecsVerification || 0) + 1;
        session.verdictCode = essai.code || essai.verdict;
        if (essai.code === 'sans-preuve') {
          // ⚠ Pas « votre session a expiré », pas « finissez de vous
          // connecter » : dans ce cas précis la connexion a pu parfaitement
          // aboutir — c'est crabe qui ne sait pas le prouver sur ce site
          // (Anthropic, 28/08/2026 : trois refus d'une session valide). Dire
          // « expiré » enverrait se reconnecter en boucle — le piège corrigé
          // pour Darty au lot 51. La phrase distingue honnêtement les deux
          // situations possibles, et dit quoi faire dans chacune.
          session.message =
            'La page ne montre rien qui permette de vérifier votre connexion.';
          session.detail =
            'Si le site affiche bien votre compte dans la fenêtre, ce n\'est pas un problème '
            + 'd\'identifiants : crabe ne sait pas encore vérifier la connexion sur ce site — '
            + 'signalez-le à la personne qui administre crabe. Sinon, finissez de vous '
            + 'connecter, puis cliquez sur Enregistrer.';
        } else if (essai.verdict === 'refusee') {
          session.message = 'La connexion n\'est pas encore terminée.';
          session.detail =
            'Finissez de vous connecter sur le site, puis cliquez sur Enregistrer.';
        } else if (essai.code === 'rejeu-unique') {
          // Lot 87 — pas de contrôle par rejeu sur ce site : un tel contrôle
          // a déjà coûté la session (cause non isolée, voir essayerSession).
          // On ne prétend pas vérifier ; on dit ce qui fera foi.
          session.message = 'La connexion ne sera pas vérifiée d\'avance sur ce site.';
          session.detail =
            'Quand vous êtes connecté dans la fenêtre ci-dessous, cliquez sur '
            + 'Enregistrer : la récupération démarre juste après et confirmera '
            + 'la connexion.';
        } else if (essai.verdict === 'sans-controle') {
          session.message = 'La connexion ne peut pas être vérifiée automatiquement.';
          session.detail =
            'Connectez-vous d\'abord dans la fenêtre ci-dessous. Quand votre '
            + 'compte s\'affiche sur le site, cliquez alors sur Enregistrer.';
        } else if (essai.code === 'adresse-morte') {
          session.message =
            'La page qui sert à vérifier votre connexion n\'existe pas à l\'adresse prévue.';
          session.detail =
            'Ce service a besoin d\'être corrigé — signalez-le à la personne qui '
            + 'administre crabe. Vous pouvez fermer la fenêtre : rien ne sera enregistré.';
        } else if (essai.code === 'erreur-site') {
          session.message = 'Le site a répondu par une erreur pendant la vérification.';
          session.detail =
            'Impossible de dire si votre connexion a été prise en compte. Réessayez '
            + 'dans un instant, ou fermez la fenêtre et revenez plus tard.';
        } else if (essai.code === 'mur') {
          session.message =
            'Le site a masqué la page de vérification (contrôle de sécurité).';
          session.detail =
            'Impossible de dire si votre connexion a été prise en compte. Réessayez '
            + 'dans un instant, ou fermez la fenêtre : rien ne sera enregistré.';
        } else if (essai.code === 'sans-preuve-fenetre') {
          session.message = 'La fenêtre ne montre pas encore un compte connecté.';
          session.detail =
            'Affichez votre espace client dans la fenêtre (votre nom, vos commandes), '
            + 'puis cliquez à nouveau sur Enregistrer.';
        } else {
          session.message = 'La connexion n\'a pas pu être vérifiée.';
          session.detail =
            'Impossible de dire si votre connexion a été prise en compte. Vérifiez '
            + 'dans la fenêtre que vous êtes bien connecté puis réessayez — ou fermez '
            + 'la fenêtre : rien ne sera enregistré.';
        }
        // Lot 110 — la RAISON du refus, dite dans la fenêtre : plus jamais
        // d'attente silencieuse (le journal garde le détail technique).
        session.raisonRefus = raisonLisible(essai);
        // La boucle de surveillance cesse de tenter d'elle-même : sans ça,
        // elle relancerait un Chromium de contrôle toutes les 700 ms pendant
        // dix minutes. C'est « Enregistrer » qui reprendra la main.
        session.attenteManuelle = true;
        runtime.log(
          'warn',
          `Session ${session.connectorName} NON enregistrée : ${essai.raison}. `
            + `${(state.cookies || []).length} cookie(s) capturé(s). La fenêtre reste ouverte `
            + `(${session.echecsVerification} vérification(s) infructueuse(s)).`,
          session.connectorId
        );
        return;
      }

      const result = await session.onDetected(state);
      if (session.stopped) return;

      session.result = result || {};
      preparerProposition(session);
      session.state = 'saved';
      // Le verdict de réussite est un FAIT dicible : combien de cookies sont
      // gardés. C'est ce que l'écran affiche avant de se fermer (lot 48).
      const gardes = result?.summary?.cookieCount ?? (state.cookies || []).length;
      // Lot 87 (connexion à rejeu unique) : rien ne prétend que la connexion a
      // été vérifiée — elle ne l'a pas été, exprès. La phrase dit ce qui fera
      // foi : la récupération qui démarre juste après l'enregistrement.
      session.message = essai.code === 'rejeu-unique'
        ? `Connexion enregistrée — ${gardes} cookie(s) gardé(s). La récupération qui `
          + 'démarre maintenant en fera la preuve.'
        : `Session enregistrée — ${gardes} cookie(s) gardé(s).`;
      runtime.log(
        'info',
        `Session ${session.connectorName} capturée par navigateur distant pour le compte `
          + `${session.userId} — ${result?.summary?.cookieCount ?? '?'} cookie(s), `
          // Lot 105 : un NOMBRE de clés, seulement pour un service qui déclare
          // ce stockage — jamais un nom, jamais une valeur.
          + (stockage ? `${sessionState.nombreDeClesDeStockage(state)} clé(s) du stockage de session, ` : '')
          + (essai.code === 'rejeu-unique'
            ? 'enregistrée SANS contrôle par rejeu (un rejeu de contrôle a déjà coûté la '
              + 'session sur ce site) — la récupération qui suit en fera la preuve.'
            : essai.verdict === 'sans-controle'
              ? 'enregistrée sur votre confirmation — aucun contrôle possible pour ce site.'
              : ligneDeValidite(essai.preuve)),
        session.connectorId
      );
    } catch (err) {
      // Fenêtre fermée pendant l'essai : l'erreur vient de l'extinction
      // elle-même (« browser closed »), pas d'une panne à raconter.
      if (session.stopped) return;
      session.state = 'error';
      session.error = err.message;
      // Rien de brut à l'écran (lot 37) : une erreur d'automatisation est
      // traduite ; le texte complet part au journal juste en dessous.
      session.message = 'Enregistrement impossible : '
        + (messagesEchec.sansJargon(err.message) || 'le navigateur s\'est arrêté avant la fin.');
      runtime.log('error', `Enregistrement de session impossible — ${err.message}`,
        session.connectorId);
    }

    // Le navigateur s'éteint dans tous les cas SAUF l'essai raté : là, la
    // fenêtre doit rester ouverte pour que l'utilisateur puisse finir.
    if (session.state !== 'running') await shutdown(session);
  }

  /**
   * Essaie la session capturée, dans un contexte NEUF.
   *
   * Neuf, et pas celui de l'utilisateur : rejouer les cookies dans un contexte
   * vierge est exactement ce que fera le connecteur au premier passage. Un
   * essai fait dans le contexte d'origine profiterait de son `sessionStorage`,
   * de ses en-têtes et de son historique — et réussirait là où le connecteur
   * échouera.
   *
   * Sans `verifyUrl` déclarée par le manifeste, il n'y a rien à essayer : on
   * laisse passer plutôt que de bloquer une connexion sur une vérification
   * qu'on ne sait pas faire. Le manifeste d'un connecteur à session sérieux en
   * déclare une.
   *
   * ─── Une seule politique : la stricte (lot 37) ───────────────────────────
   *
   * Le contrôle rend l'un de TROIS verdicts, et un seul comportement par
   * verdict :
   *
   *   - `confirmee`       un marqueur de compte connecté est sur la page —
   *                       la session s'enregistre ;
   *   - `refusee`         renvoi vers le formulaire, ou page valide sans
   *                       aucun marqueur — pas d'enregistrement, la fenêtre
   *                       reste ouverte ;
   *   - `non-concluante`  la page ne permet pas de trancher (erreur réseau,
   *                       404, 5xx, page vide) — pas d'enregistrement, la
   *                       fenêtre reste ouverte, le message dit quoi faire.
   *
   * « Non concluant » ne vaut JAMAIS acceptation. Le 18/08/2026, la page de
   * contrôle SoundCloud répondait 404 — une adresse morte — et le contrôle
   * d'alors a « accepté » la session faute de formulaire à l'écran, pendant
   * que le connecteur Qobuz du même lot promettait « le 404 jamais confondu
   * avec une session ». Deux politiques opposées, deux occasions de se
   * tromper : il n'en reste qu'une, la stricte. L'option `verifyStrict` des
   * manifestes n'existe plus — il n'y a plus rien à choisir.
   *
   * Un quatrième cas, `sans-controle`, couvre l'absence de page de contrôle
   * déclarée : il n'y a alors PAS eu de contrôle — ce n'est pas un contrôle
   * non concluant, c'est l'absence d'outil pour le faire. L'enregistrement
   * passe, comme depuis le lot 14 ; la sonde automatique, elle, ne conclut
   * jamais sans preuve positive (voir `sonderSession`).
   *
   * @returns {Promise<{verdict: 'confirmee'|'refusee'|'non-concluante'|'sans-controle',
   *                    raison?: string, preuve?: string}>}
   */
  async function essayerSession(session, state, { naviguer = false } = {}) {
    // ─── Pas de contrôle par rejeu à l'enregistrement (lot 87) ──────────────
    //
    // Mesuré sur impots.gouv.fr le 05/10/2026 : avec l'ancien enchaînement,
    // ce contrôle-ci — un rejeu — suivi de la récupération partie une seconde
    // plus tard (passages n° 638 et 639) laissait la seconde sur la page de
    // déconnexion (« aucune année »), le site fermant alors la session sur
    // TOUT le portail.
    //
    // ⚠ Erratum (lot 89) : la lecture « le site ne sert qu'un rejeu » était
    // fausse — le même jour, sans contrôle, une capture a été rejouée trois
    // fois en huit minutes, toutes servies. La cause n'est pas isolée (rejeux
    // rapprochés ? adresse de contrôle sans `?n=0` ?), mais la parade reste
    // la bonne : ne rien rejouer à l'enregistrement. La clé `rejeuUnique`
    // garde son nom, historique — elle signifie « pas de contrôle par rejeu
    // à l'enregistrement ».
    //
    // Pour un connecteur qui la déclare, AUCUN navigateur n'est lancé avec la
    // capture. Le seul contrôle permis est celui qui se lit dans la fenêtre
    // de connexion ELLE-MÊME, sans navigation et sans requête (lien de
    // déconnexion, marqueurs du lot 49 si l'adresse a tenu) : s'il confirme,
    // tant mieux ; s'il voit un formulaire, le refus est honnête ; sinon, le
    // verdict dit la vérité — pas de contrôle par rejeu, la récupération qui
    // suit l'enregistrement en fera la preuve.
    if (session.rejeuUnique) {
      const fenetre = await essayerSurLaFenetre(session, { naviguer: false });
      if (fenetre.verdict === 'confirmee' || fenetre.verdict === 'refusee') return fenetre;
      return {
        verdict: 'sans-controle',
        code: 'rejeu-unique',
        raison: 'sur ce site, un contrôle par rejeu a déjà coûté la session — aucun contrôle '
          + 'par rejeu, la récupération qui suit l\'enregistrement en fera la preuve',
        preuve: 'connexion non rejouée (un rejeu de contrôle a déjà coûté la session sur ce '
          + 'site) — la récupération qui suit en fera la preuve',
      };
    }

    // ─── La preuve lue dans la FENÊTRE (lot 48) ──────────────────────────────
    //
    // Pour les sites dont la garde anti-robot juge le NAVIGATEUR, rejouer les
    // cookies dans un contexte headless neuf ne peut PAS prouver la session :
    // le mur tombe sur le contrôleur, jamais sur la fenêtre. Mesuré le
    // 22/08/2026 au soir sur Boulanger — la page de contrôle répondait 404 au
    // contrôle headless alors que l'utilisateur était connecté sous ses propres yeux,
    // et la session n'a jamais pu être enregistrée. La preuve forte (lien de
    // déconnexion, preuve-connexion) se lit alors là où la session vit : dans
    // le Chromium visible, sur le profil persistant que le connecteur
    // rouvrira tel quel.
    if (session.preuveSurFenetre) {
      return essayerSurLaFenetre(session, { naviguer });
    }

    // Le rejeu et son jugement : `connectors/controle-session.js` (0.2.8),
    // partagé avec la visite d'entretien des sessions.
    return controleSession.rejouer(session, state, { runtime });
  }

  /**
   * La preuve, lue dans la fenêtre visible (lot 48, généralisée au lot 49).
   *
   * Déclarée par le manifeste (`remoteLogin.preuveSurFenetre`) pour les sites
   * dont la garde anti-robot juge le navigateur : Akamai chez Boulanger rend
   * 404 à tout contrôle headless, cookies de session compris — mesuré le
   * 22/08/2026 au soir, quatre refus pendant que l'utilisateur était connecté
   * à l'écran. Ici, on lit la preuve dans le Chromium VISIBLE, sur le profil
   * persistant — exactement le navigateur que le connecteur rouvrira.
   *
   * Deux preuves valent, dans cet ordre (`lireLaPreuveSurLaFenetre`) :
   *
   *   - la preuve forte générique — le lien de déconnexion ;
   *   - les marqueurs MESURÉS du service (lot 49) : l'adresse de contrôle a
   *     tenu dans la fenêtre ET un marqueur déclaré est dans la page. C'est
   *     la voie normale des services à mur : le 23/08/2026, Darty affichait
   *     la page des commandes pendant que DataDome rendait 403 à la seconde
   *     requête du contrôle — vérifier en redemandant la page est fragile
   *     par construction, la preuve se lit sur le DOM déjà affiché, sans
   *     aucune requête supplémentaire.
   *
   * `naviguer` est vrai au moment d'ENREGISTRER — clic « Enregistrer » ou fin
   * de connexion détectée (lot 72 : le 08/09/2026, Boulanger déposait
   * l'utilisateur sur les achats en cours après le login, et la vérification
   * automatique jugeait cette page-là au lieu de conduire la fenêtre sur la
   * page de contrôle). Si la page courante ne porte pas la preuve, la fenêtre
   * est conduite sur la page de compte déclarée (`verifyUrl`) et relue — sauf
   * si un écran d'authentification est affiché : on n'emporte jamais un
   * formulaire sous les doigts de l'utilisateur. La sonde sur changement
   * d'adresse (`sonderSession`), elle, ne déplace JAMAIS la page.
   */
  async function essayerSurLaFenetre(session, { naviguer = false } = {}) {
    try {
      // La preuve se lit sur l'onglet du SITE, pas sur le dernier-né : un
      // `about:blank` ouvert par le parcours de connexion ne dit rien (lot 70).
      const page = pageDuSite(session);
      if (!page) {
        return {
          verdict: 'non-concluante',
          code: 'interrompu',
          raison: 'la fenêtre ne répond plus — rien ne peut être lu',
        };
      }

      let { fait, resultat } = await lireLaPreuveSurLaFenetre(session, page);
      if (fait) return fait;

      let conduite = false;
      if (naviguer && session.verifyUrl && !resultat.surFormulaire
        && !preuve.adresseTenue(String(resultat.url || ''), session.verifyUrl)) {
        exigerAdresseVisitable(session.verifyUrl, session.connectorName);
        await page.goto(session.verifyUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState?.('networkidle')?.catch?.(() => {});
        // Les boutiques modernes peignent leur en-tête — donc le lien de
        // déconnexion — après coup : le même délai que pour les cookies tardifs.
        await runtime.sleep(detection.DELAI_COOKIES_TARDIFS_MS);
        ({ fait, resultat } = await lireLaPreuveSurLaFenetre(session, page));
        if (fait) return fait;
        conduite = true;
      }

      // Lot 111 — la fenêtre, conduite sur l'adresse de contrôle, en a été
      // RENVOYÉE : pour un site qui éconduit ainsi les anonymes (mesuré,
      // `verifyUrlTient`), c'est un refus net, dit avec l'adresse d'arrivée —
      // le même verdict que celui du contrôle headless, lu cette fois là où la
      // session vit. Seulement quand la tenue est la preuve de ce service
      // (`tenueSurFenetre`) : ailleurs, rien ne change.
      if (conduite && tenueSurFenetre(session) && !resultat.surFormulaire
        && !preuve.adresseTenue(String(resultat.url || ''), session.verifyUrl)) {
        return {
          verdict: 'refusee',
          code: 'refus',
          raison: `la fenêtre, conduite sur la page de contrôle, a été renvoyée vers `
            + `${releve.adresseMasquee(resultat.url)} — c'est ainsi que le site éconduit les `
            + 'visiteurs sans session : session non établie',
          adresse: releve.adresseMasquee(resultat.url),
        };
      }

      if (resultat.surFormulaire || resultat.tenue?.ecranDeConnexion) {
        return {
          verdict: 'refusee',
          code: 'refus',
          raison: preuve.ligneNonConfirmee(session.connectorName, resultat),
        };
      }
      if (resultat.tenue?.mur) {
        return {
          verdict: 'non-concluante',
          code: 'mur',
          raison: 'la fenêtre affiche la vérification de sécurité du site à l\'adresse de contrôle — '
            + 'rien ne peut être conclu',
        };
      }
      return {
        verdict: 'non-concluante',
        code: 'sans-preuve-fenetre',
        raison: preuve.ligneNonConfirmee(session.connectorName, resultat),
      };
    } catch (err) {
      return {
        verdict: 'non-concluante',
        code: 'interrompu',
        raison: `la lecture de la fenêtre a échoué (${err.message})`,
      };
    }
  }

  /**
   * Une lecture de la preuve sur la page affichée — jamais de navigation ici.
   *
   * Rend `{fait, resultat}` : `fait` est le verdict confirmé s'il y en a un,
   * `resultat` la lecture générique (`preuve.verifier`) dont l'appelant tire
   * le refus ou l'indécision. Les deux preuves acceptées :
   *
   *   - le lien de déconnexion (preuve forte générique, lot 48) ;
   *   - un marqueur MESURÉ du manifeste, si l'adresse de contrôle a tenu dans
   *     la fenêtre et que la page n'est pas un formulaire (lot 49). Tout se
   *     lit dans le document déjà affiché : c'est le point — la seconde
   *     requête, elle, peut être refusée par la garde du site pendant que la
   *     fenêtre montre la page (Darty, 403 DataDome, 23/08/2026) ;
   *   - (lot 111) pour un service sans marqueur mesuré dont le site éconduit
   *     les anonymes (`tenueSurFenetre`) : l'adresse de contrôle a tenu dans
   *     la fenêtre, et la page n'est ni un écran de connexion, ni un mur, ni
   *     vide (`lireLaTenue`) — le jugement même de la récupération.
   */
  async function lireLaPreuveSurLaFenetre(session, page) {
    const resultat = await preuve.verifier(page, {});
    if (resultat.confirme) {
      return {
        fait: { verdict: 'confirmee', preuve: preuve.ligneConfirmee(session.connectorName, resultat) },
        resultat,
      };
    }
    // La tenue dans la fenêtre se juge comme au contrôle headless : sans le
    // fragment de l'adresse affichée (lot 68) — un fragment n'est pas un chemin.
    if (session.marqueursFenetre?.length && session.verifyUrl && !resultat.surFormulaire
      && preuve.adresseTenue(String(resultat.url || ''), session.verifyUrl)) {
      const trouves = await preuve.chercherMarqueursMesures(page, session.marqueursFenetre);
      if (trouves.length) {
        return {
          fait: {
            verdict: 'confirmee',
            preuve: `${session.connectorName} : connexion confirmée — la fenêtre affiche `
              + `${releve.adresseMasquee(resultat.url)} (l'adresse de contrôle a tenu) et son marqueur mesuré `
              + `(${trouves[0]}), lu sans requête supplémentaire.`,
          },
          resultat,
        };
      }
    }
    // Lot 111 — la TENUE lue dans la fenêtre, pour un service sans marqueur
    // mesuré dont le site éconduit les anonymes de l'adresse de contrôle.
    if (tenueSurFenetre(session) && !resultat.surFormulaire
      && preuve.adresseTenue(String(resultat.url || ''), session.verifyUrl)) {
      const tenue = await lireLaTenue(page);
      resultat.tenue = tenue;
      if (tenue.servie) {
        return {
          fait: {
            verdict: 'confirmee',
            preuve: `${session.connectorName} : connexion confirmée — la fenêtre affiche `
              + `${releve.adresseMasquee(resultat.url)} : l'adresse de contrôle a tenu, or le site en `
              + 'éconduit les visiteurs sans session (mesuré), et la page ne montre ni écran de connexion, '
              + 'ni bouton « Se connecter », ni vérification de sécurité — lu sans requête supplémentaire.',
          },
          resultat,
        };
      }
    }
    return { fait: null, resultat };
  }

  /**
   * La page affichée par la fenêtre, jugée comme la récupération jugera la
   * même page sur le même profil (lot 111) : `profilMarchand.photographier`
   * (bouton « Se connecter » visible) et `profilMarchand.estMurAntiRobot`, plus
   * ce que la fenêtre seule peut lire — un champ de mot de passe visible, un
   * corps vide, et le code de réponse de la page affichée quand le navigateur
   * le donne (`PerformanceNavigationTiming.responseStatus`) : un mur qui GARDE
   * l'adresse (403) n'est pas une page qui tient. Aucune requête : tout se lit
   * dans le document déjà affiché.
   */
  async function lireLaTenue(page) {
    const vue = await profilMarchand.photographier(page);
    const mur = await profilMarchand.estMurAntiRobot(page);
    const lu = await page.evaluate(() => {
      const visible = (el) => !!(el.offsetWidth || el.offsetHeight);
      let statut = null;
      try {
        const entree = globalThis.performance?.getEntriesByType?.('navigation')?.[0];
        if (entree && Number(entree.responseStatus) > 0) statut = Number(entree.responseStatus);
      } catch {
        statut = null;
      }
      return {
        corpsVide: !document.body || !String(document.body.innerText || '').trim(),
        motDePasse: [...document.querySelectorAll('input[type="password"]')].some(visible),
        statut,
      };
    }).catch(() => ({ illisible: true, corpsVide: false, motDePasse: false, statut: null }));
    const ecranDeConnexion = !!(vue.boutonSeConnecter || lu.motDePasse);
    const erreur = typeof lu.statut === 'number' && lu.statut >= 400;
    return {
      // Une page illisible (navigation en cours) ne prouve rien : jamais servie.
      servie: !lu.illisible && !ecranDeConnexion && !mur && !lu.corpsVide && !erreur,
      ecranDeConnexion,
      mur: mur || (erreur && lu.statut === 403),
      corpsVide: !!lu.corpsVide,
      statut: lu.statut,
    };
  }

  /**
   * Éteint tout : navigateur, websockify, x11vnc, Xvfb, affichage, jetons.
   *
   * Ne lève jamais. C'est le seul chemin de sortie, emprunté par le succès,
   * l'erreur, l'abandon, le délai dépassé et l'arrêt du service.
   *
   * @param {object} session
   * @param {string} [state] état terminal à poser (sinon celui déjà atteint)
   * @param {string} [message]
   */
  async function terminate(session, state = null, message = null) {
    if (!session) return null;
    if (state) {
      session.state = state;
      session.message = message || session.message;
      if (state === 'error') session.error = message;
    }
    await shutdown(session);

    // Le dernier mot, sur TOUS les chemins de sortie — succès, annulation,
    // délai, onglet fermé, arrêt du service. Une seule fois : `shutdown()`
    // protège déjà l'extinction, on protège ici la notification. Ce rappel ne
    // doit jamais faire échouer une extinction qui, elle, a réussi.
    if (session.onFin && !session.onFinAppele) {
      session.onFinAppele = true;
      try {
        await session.onFin(session.state);
      } catch (err) {
        runtime.log('warn', `Rappel de fin de session ${session.connectorName} : ${err.message}`);
      }
    }
    return publicView(session);
  }

  /**
   * Conclut de l'EXTÉRIEUR une fenêtre sans capture (lot 34).
   *
   * C'est le pendant de `save()` pour les sessions dont la réussite ne se lit
   * pas à l'écran : l'autorisation OAuth se conclut quand `rclone authorize`
   * rend son jeton — un événement que la fenêtre ne voit pas. L'appelant est
   * le même module qui a lancé la commande ; personne d'autre n'a de raison
   * d'appeler ceci.
   */
  async function conclure(userId, connectorId, { ok, message }) {
    const session = sessionFor(userId, connectorId);
    if (!session || session.stopped) return null;
    // 0.2.20 : le refus conclu par l'appelant (l'autorisation d'un stockage)
    // est rédigé pour l'utilisateur — l'écran l'affiche tel quel.
    if (!ok) session.erreurExpliquee = true;
    return terminate(session, ok ? 'saved' : 'error', message);
  }

  /** L'extinction proprement dite, sans toucher à l'état affiché. */
  async function shutdown(session) {
    if (session.stopped) return;
    session.stopped = true;

    for (const key of ['timer', 'plafondTimer', 'graceTimer']) {
      if (session[key]) {
        clearTimeout(session[key]);
        session[key] = null;
      }
    }

    // Plus aucun attachement possible, y compris pendant l'extinction.
    session.tickets.clear();

    // Le navigateur d'abord — mais JAMAIS à n'importe quel prix (lot 48). Le
    // soir du 22/08/2026, l'utilisateur a dû tuer des Chromium à la main : un
    // navigateur coincé suspendait `close()` sans limite, et avec lui toute
    // l'extinction — auxiliaires jamais arrêtés, affichage jamais rendu,
    // verrou de profil jamais relâché. Passé le délai, on continue sans lui,
    // et ce qui reste sur CET affichage reçoit SIGKILL.
    let navigateurFerme = true;
    try {
      const fermeture = session.browser?.close?.();
      if (fermeture && typeof fermeture.then === 'function') {
        navigateurFerme = await Promise.race([
          fermeture.then(
            () => true,
            (err) => {
              runtime.log('warn', `Fermeture du navigateur : ${err.message}`, session.connectorId);
              return true;
            }
          ),
          runtime.sleep(closeTimeoutMs).then(() => false),
        ]);
      }
    } catch (err) {
      runtime.log('warn', `Fermeture du navigateur : ${err.message}`, session.connectorId);
    }
    if (!navigateurFerme) {
      runtime.log(
        'warn',
        `Le navigateur de ${session.connectorName} ne s'est pas fermé en `
          + `${Math.round(closeTimeoutMs / 1000)} s — l'extinction continue sans lui, `
          + 'ses processus sont tués sur l\'affichage.',
        session.connectorId
      );
      tuerChromiumsSurAffichage(session.display);
    }

    // Ordre inverse du lancement : le client avant la source, sinon x11vnc
    // passe ses dernières secondes à filmer un écran qui n'existe plus.
    const enfants = [...session.processes].reverse();
    for (const { name, child } of enfants) {
      try {
        child.kill?.('SIGTERM');
      } catch (err) {
        runtime.log('warn', `Arrêt de ${name} : ${err.message}`);
      }
    }
    session.processes = [];

    // ─── Le second rideau (lot 35) ────────────────────────────────────────────
    //
    // Le SIGTERM ci-dessus n'était jamais vérifié : un auxiliaire qui
    // l'ignorait survivait indéfiniment, et comme l'affichage — donc les ports
    // — est rendu juste après, la session suivante relançait un websockify
    // par-dessus le survivant (les deux websockify du port 6180, 15/08/2026).
    // Un vrai ChildProcess encore vivant a `exitCode` ET `signalCode` nuls ;
    // ce qui vit encore après le délai reçoit SIGKILL, et c'est journalisé —
    // un auxiliaire qui ignore SIGTERM est une anomalie qu'on veut voir.
    const rideau = setTimeout(() => {
      for (const { name, child } of enfants) {
        if (child.exitCode != null || child.signalCode != null) continue;
        try {
          child.kill?.('SIGKILL');
          runtime.log('warn',
            `${name} a ignoré SIGTERM pendant ${KILL_ESCALATION_MS / 1000} s — SIGKILL envoyé `
            + `(session ${session.connectorName}).`);
        } catch {
          /* mort entre la vérification et le signal : c'est le but */
        }
      }
    }, escalationMs);
    rideau.unref?.();

    if (session.vncPasswordFile) {
      try {
        runtime.fs.rmSync(session.vncPasswordFile, { force: true });
      } catch {
        /* déjà parti */
      }
      session.vncPasswordFile = null;
    }

    releaseDisplay(session.display);

    if (session.verrouProfil) {
      // Le profil redevient ouvrable — par une récupération comme par une
      // nouvelle fenêtre. Idempotent : rendre un verrou déjà rendu est sans effet.
      inflight.profil.release(session.verrouProfil);
      session.verrouProfil = null;
    }

    if (session.profilJetable) {
      // 1.0.3 — le profil temporaire ne survit pas à sa fenêtre : cookies et
      // stockage du site visité partent avec elle. Un reste (navigateur tué
      // pendant l'effacement) est repris par la purge de la nuit.
      try {
        runtime.fs.rmSync(session.profilJetable, { recursive: true, force: true });
      } catch (err) {
        runtime.log('warn', `Effacement du profil temporaire de ${session.connectorName} : ${err.message}`);
      }
      session.profilJetable = null;
    }

    if (current === session) {
      current = null;
      finished = session;
      session.finishedAt = runtime.now();
    }

    // 0.2.19 (lot l26) : l'issue de la fenêtre, sa raison, ses vérifications.
    if (session.journalId) {
      try {
        runtime.journalFenetre.fermer(session.journalId, {
          etat: session.state,
          message: [session.message, session.detail].filter(Boolean).join(' '),
          verifications: session.echecsVerification || 0,
        });
      } catch {
        /* le journal ne doit jamais empêcher une extinction */
      }
    }

    runtime.log(
      'info',
      `Session de connexion ${session.connectorName} terminée (${session.state}) — `
        + `affichage :${session.display} libéré.`,
      session.connectorId
    );
  }

  /**
   * Saisit un texte dans le champ actif de la fenêtre distante.
   *
   * ─── Pourquoi côté serveur ───────────────────────────────────────────────
   *
   * Le champ « Coller un texte » de la modale existait déjà, et il frappait le
   * texte en envoyant un keysym X11 par caractère à travers le flux noVNC.
   * Ce chemin dépend de trois choses hors de notre portée : la version de
   * noVNC installée sur le LXC (celle du paquet Debian, pas celle du dépôt),
   * la table de keysyms du serveur X — un Xvfb frais n'a ni verrou numérique
   * ni disposition complète —, et le fait que la toile ait bien le focus.
   * Quand l'un des trois manque, la frappe part dans le vide et l'interface
   * annonce quand même « Saisi dans la fenêtre » : le pire des comptes rendus.
   *
   * `page.keyboard.type()` parle directement au navigateur, par le protocole
   * de Playwright. Aucun des trois aléas ci-dessus ne s'applique : les
   * accents, les caractères spéciaux et la ponctuation d'un mot de passe fort
   * passent tels quels, et l'échec, s'il y en a un, est une exception qu'on
   * peut dire.
   *
   * ─── Ce qui n'est jamais fait ────────────────────────────────────────────
   *
   * **Le texte n'est écrit nulle part.** Ni journal applicatif, ni
   * `console.log`, ni message de session, ni longueur : c'est un mot de passe
   * dans la quasi-totalité des cas. Il traverse ce module et disparaît.
   *
   * @param {number} userId
   * @param {string|null} connectorId
   * @param {string} texte
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async function typeText(userId, connectorId, texte) {
    const contenu = String(texte ?? '');
    if (!contenu) return { ok: false, error: 'Aucun texte à saisir.' };
    if (contenu.length > SAISIE_MAX_CARACTERES) {
      return {
        ok: false,
        error: `Texte trop long (${SAISIE_MAX_CARACTERES} caractères au plus).`,
      };
    }

    const session = sessionFor(userId, connectorId);
    if (!session || session !== current || session.stopped) {
      return { ok: false, error: 'La fenêtre de connexion n\'est plus ouverte.' };
    }
    if (session.state !== 'running') {
      return { ok: false, error: 'La fenêtre n\'est pas prête — patientez un instant.' };
    }
    // Lot 110 : un texte collé dans la fenêtre est un geste — les dix minutes repartent.
    noterActivite(session);

    const page = pageActive(session);
    if (typeof page?.keyboard?.insertText !== 'function'
      && typeof page?.keyboard?.type !== 'function') {
      return { ok: false, error: 'Le navigateur ne répond pas. Fermez la fenêtre et recommencez.' };
    }

    // ─── Deux onglets identiques (lot 71, Boulanger 08/09/2026) ─────────────
    //
    // Le premier plan ne se lit pas (voir `fermerOngletsDoublons`) : quand un
    // doublon de la page visée coexiste encore — le temps de son sursis —, la
    // saisie pourrait partir dans l'onglet que l'utilisateur ne regarde pas.
    // On le DIT au journal, et l'onglet visé est ramené au premier plan : ce
    // que l'utilisateur voit est l'endroit où le texte arrive.
    try {
      const doublon = (session.browser?.context?.pages?.() || []).some((p) => {
        try {
          return p && p !== page && !p.isClosed?.()
            && memeAdresseOnglet(urlDe(p), urlDe(page));
        } catch {
          return false;
        }
      });
      if (doublon) {
        runtime.log(
          'info',
          `Session ${session.connectorName} : deux onglets de la même page sont ouverts — `
            + 'la saisie vise le plus récent, ramené au premier plan.',
          session.connectorId
        );
        await page.bringToFront?.().catch?.(() => {});
      }
    } catch {
      /* contexte illisible : la saisie suit son cours normal */
    }

    // ─── Y a-t-il seulement un champ où écrire ? ────────────────────────────
    //
    // C'est LA cause du silence des lots 8, 10 et 12 : sans champ actif, les
    // frappes partent dans le vide, rien n'apparaît, et l'interface annonçait
    // quand même « Saisi dans la fenêtre ». Le contrôle préalable transforme un
    // échec muet en une consigne que l'utilisateur peut suivre.
    const avant = await detection.champActif(page);
    if (!avant) {
      return {
        ok: false,
        error: 'Cliquez d\'abord dans le champ à remplir, dans la fenêtre ci-dessous.',
      };
    }
    if (!avant.editable) {
      return {
        ok: false,
        error:
          'L\'endroit sélectionné dans la fenêtre n\'accepte pas de texte. '
          + 'Cliquez dans le champ à remplir, dans la fenêtre ci-dessous.',
      };
    }

    try {
      // ─── `insertText` plutôt que `type` (lot 14, §7.3b) ─────────────────
      //
      // `insertText` pose le texte d'un coup dans l'élément qui a le focus, en
      // émettant les événements `input` que les formulaires écoutent. C'est
      // exactement le geste d'un collage, et c'est ce que le §7.3b demande.
      //
      // La frappe caractère par caractère reste le repli : elle est plus lente
      // et sensible aux masques de saisie, mais elle existe sur toutes les
      // versions de Playwright. Un dixième de seconde de plus vaut mieux qu'un
      // champ qui reste vide sur une version qu'on n'avait pas prévue.
      if (typeof page.keyboard.insertText === 'function') {
        await page.keyboard.insertText(contenu);
      } else {
        await page.keyboard.type(contenu, { delay: DELAI_FRAPPE_MS });
      }
    } catch {
      // Le message d'erreur de Playwright ne contient pas le texte frappé, mais
      // on ne le remonte pas pour autant : on dit quoi faire.
      runtime.log('warn', 'Saisie dans la fenêtre distante impossible : le navigateur a refusé.',
        session.connectorId);
      return {
        ok: false,
        error: 'La saisie n\'a pas abouti — la fenêtre s\'est peut-être fermée. Réessayez.',
      };
    }

    // ─── Et le texte est-il vraiment arrivé ? ───────────────────────────────
    //
    // On compare des LONGUEURS, jamais des contenus : rien de ce qui transite
    // par ce champ ne doit sortir du navigateur distant, y compris vers crabe.
    const apres = await detection.champActif(page);
    if (!apres?.editable || apres.longueur <= avant.longueur) {
      runtime.log(
        'warn',
        'Saisie dans la fenêtre distante : le champ n\'a pas changé après la frappe. '
          + 'Le site a peut-être repris la main sur le champ.',
        session.connectorId
      );
      return {
        ok: false,
        error:
          'Le texte ne s\'est pas inscrit dans le champ. Cliquez dedans dans la fenêtre '
          + 'ci-dessous, vérifiez que le curseur y clignote, puis réessayez.',
      };
    }

    // ⚠ La LONGUEUR, et rien d'autre (§7.3b). Le contenu est un mot de passe
    // dans la quasi-totalité des cas ; sa longueur, elle, dit si la saisie est
    // partie entière — c'est la seule chose qu'on ait jamais eu besoin de
    // savoir pour diagnostiquer un collage qui « ne marche pas ».
    runtime.log(
      'info',
      `Texte saisi dans la fenêtre de ${session.connectorName} — ${contenu.length} caractère(s).`,
      session.connectorId
    );
    // Le compteur qui arme la sonde (lot 38) : avant la PREMIÈRE saisie, un
    // changement d'adresse est la navigation initiale du site, pas une
    // connexion — la sonde n'a rien à y vérifier.
    session.saisies = (session.saisies || 0) + 1;
    // 0.2.10 : le même texte, dans le presse-papiers de la fenêtre — pour le
    // coller ailleurs par le clic droit ou Ctrl+V (demande du compte observé du 01/11).
    return { ok: true, pressePapiers: await deposerPressePapiers(session, page, contenu) };
  }

  /**
   * Dépose un texte dans le presse-papiers du Chromium distant (0.2.10).
   *
   * Demande de l'utilisateur du 01/11/2026 : le « Coller » du clic droit de la fenêtre
   * ne collait rien. Mesuré le jour même, sur Xvfb + x11vnc + un vrai
   * Chromium : le texte poussé dans la fenêtre visible (`clipboardPasteFrom`, un
   * ClientCutText) est reçu par x11vnc (« xcut_receive … recv-ing it ») mais
   * n'arrive JAMAIS à Chromium — Ctrl+V et Maj+Inser collaient un champ vide.
   * Écrit par la page elle-même (`navigator.clipboard.writeText`, autorisation
   * donnée à l'origine du site), il colle dans tous les champs, au clic droit
   * comme au clavier.
   *
   * Ne lève jamais, ne journalise jamais le texte : rend vrai si le dépôt a
   * réussi. Une page sans origine web (about:blank) n'a pas de presse-papiers.
   */
  async function deposerPressePapiers(session, page, contenu) {
    try {
      const origine = new URL(urlDe(page)).origin;
      if (!/^https?:\/\//.test(origine)) return false;
      const contexte = page.context?.() || session.browser?.context;
      await contexte?.grantPermissions?.(['clipboard-read', 'clipboard-write'], { origin: origine });
      const depose = await page.evaluate(
        (t) => navigator.clipboard.writeText(t).then(() => true, () => false),
        contenu
      );
      return depose === true;
    } catch {
      return false;
    }
  }

  /**
   * Un texte collé dans la page de crabe HORS du champ « Coller un texte »
   * (0.2.10) : déposé dans le presse-papiers de la fenêtre, sans être frappé.
   */
  async function deposerTexte(userId, connectorId, texte) {
    const contenu = String(texte ?? '');
    if (!contenu) return { ok: false, error: 'Aucun texte à déposer.' };
    if (contenu.length > SAISIE_MAX_CARACTERES) {
      return { ok: false, error: `Texte trop long (${SAISIE_MAX_CARACTERES} caractères au plus).` };
    }
    const session = sessionFor(userId, connectorId);
    if (!session || session !== current || session.stopped || session.state !== 'running') {
      return { ok: false, error: 'La fenêtre de connexion n\'est plus ouverte.' };
    }
    noterActivite(session);
    const page = pageActive(session);
    if (!page) return { ok: false, error: 'Le navigateur ne répond pas. Fermez la fenêtre et recommencez.' };
    if (!(await deposerPressePapiers(session, page, contenu))) {
      return { ok: false, error: 'Le presse-papiers de la fenêtre a refusé le texte : collez-le dans le champ « Coller un texte ».' };
    }
    runtime.log('info', `Texte déposé dans le presse-papiers de la fenêtre de ${session.connectorName} — ${contenu.length} caractère(s).`, session.connectorId);
    return { ok: true };
  }

  /**
   * La page qui a la main dans la fenêtre distante.
   *
   * Un portail qui ouvre son formulaire dans un onglet — ou une fenêtre
   * surgissante de fournisseur d'identité — fait naître une seconde page dans
   * le même contexte. Frapper dans la première laisserait l'utilisateur devant
   * un champ qui ne se remplit pas, sans rien pour le comprendre.
   */
  function pageActive(session) {
    try {
      const pages = session.browser?.context?.pages?.() || [];
      // Jamais un onglet vide quand il existe autre chose (lot 70) : le
      // dernier-né peut être un `about:blank` ouvert par le site, et frapper
      // dedans partirait dans le vide.
      const choisie = choisirOnglet(pages);
      if (choisie) return choisie;
    } catch {
      /* contexte fermé : on retombe sur la page d'origine */
    }
    return session.browser?.page || null;
  }

  /**
   * La page qui PORTE le site — celle que le contrôle de session doit juger.
   *
   * Même règle que `pageActive`, avec la préférence de domaine en plus : le
   * verdict se lit sur l'onglet du site (même domaine que l'adresse de
   * contrôle), le plus récent si plusieurs le portent — jamais sur un onglet
   * vide ouvert à côté (Electro Dépôt, 08/09/2026).
   */
  function pageDuSite(session) {
    try {
      const pages = session.browser?.context?.pages?.() || [];
      const choisie = choisirOnglet(pages, session.verifyUrl || session.url || '');
      if (choisie) return choisie;
    } catch {
      /* contexte fermé : on retombe sur la page d'origine */
    }
    return session.browser?.page || null;
  }

  /**
   * Le stockage de session des origines déclarées (lot 105, R4), lu dans la
   * fenêtre — l'onglet du site d'abord, puis les autres. Rend
   * `[{origine, entrees}]` (une origine sans onglet ouvert : liste vide), ou
   * `null` si le connecteur ne déclare rien : rien n'est alors lu. Ne lève
   * jamais — une lecture refusée vaut zéro clé, et la ligne de capture le dit.
   */
  async function lireStockageDeLaFenetre(session) {
    const origines = session.stockageDeSession || [];
    if (!origines.length) return null;
    let pages = [];
    try {
      pages = session.browser?.context?.pages?.() || [];
    } catch {
      pages = [];
    }
    const site = pageDuSite(session);
    const ordre = [site, ...pages.filter((p) => p !== site)].filter(Boolean);
    const lus = [];
    for (const origine of origines) {
      let entrees = [];
      for (const page of ordre) {
        const lu = await Promise.resolve()
          .then(() => page.evaluate(sessionState.LIRE_STOCKAGE_DE_SESSION))
          .catch(() => null);
        if (lu && lu.origine === origine) {
          entrees = lu.entrees;
          break;
        }
      }
      lus.push({ origine, entrees: sessionState.entreesValides(entrees) });
    }
    return lus;
  }

  /**
   * « Saisir mes identifiants » — le serveur remplit le formulaire du site.
   *
   * ─── Pourquoi ce bouton existe (lot 14, §7.3a) ────────────────────────────
   *
   * Le presse-papiers est un cul-de-sac, dans les deux sens :
   *
   *   - **côté crabe**, `navigator.clipboard.readText()` n'existe qu'en
   *     contexte sécurisé. crabe est servi en HTTP sur `http://crabe.local` :
   *     toute lecture du presse-papiers depuis la page échoue EN SILENCE ;
   *   - **côté navigateur distant**, le « Coller » du menu contextuel lit le
   *     presse-papiers X de l'affichage `:99`, que rien ne remplit.
   *
   * Les deux verrous sont indépendants et aucun ne se contourne proprement.
   * On supprime donc le besoin : le navigateur distant est piloté par
   * Playwright, crabe peut écrire directement dans les champs de la page.
   *
   * ─── Le mot de passe ne quitte jamais le serveur ──────────────────────────
   *
   * Il est déchiffré à l'ouverture de la fenêtre, gardé dans l'objet session,
   * et écrit par `fill()`. Il n'apparaît dans aucune réponse HTTP (voir
   * `publicView`), dans aucun journal, et dans aucun diagnostic du §4. Ce que
   * cette fonction rend, ce sont deux booléens.
   *
   * @returns {Promise<{ok: boolean, error?: string, identifiant?: boolean,
   *                    motDePasse?: boolean}>}
   */
  async function saisirIdentifiants(userId, connectorId = null) {
    const session = sessionFor(userId, connectorId);
    if (!session || session !== current || session.stopped) {
      return { ok: false, error: 'La fenêtre de connexion n\'est plus ouverte.' };
    }
    if (session.state !== 'running') {
      return { ok: false, error: 'La fenêtre n\'est pas prête — patientez un instant.' };
    }
    // Lot 110 : demander la saisie des identifiants est un geste.
    noterActivite(session);
    return remplirFormulaire(session);
  }

  /**
   * Le formulaire du site, rempli avec les identifiants enregistrés. Pour le
   * bouton, comme pour le remplissage automatique (0.2.11).
   *
   * `seulementVides` : un champ que l'utilisateur a déjà rempli n'est jamais
   * réécrit — c'est la règle du remplissage automatique, qui part sans geste.
   */
  async function remplirFormulaire(session, { seulementVides = false, auto = false } = {}) {
    if (!session.identifiants) {
      return { ok: false, error: 'Aucun identifiant enregistré pour ce service.' };
    }

    const page = pageActive(session);
    if (!page?.locator) {
      return { ok: false, error: 'Le navigateur ne répond pas. Fermez la fenêtre et recommencez.' };
    }
    const vide = async (champ) => !seulementVides || !(await champ.inputValue().catch(() => ''));

    // Un voile promotionnel recouvre aussi bien un champ qu'un bouton : le
    // même module que partout ailleurs, avant toute interaction.
    await cookieBanner
      .fermer(page, {
        cible: 'input[type="password"], form, button',
        log: (message) => runtime.log('info', message, session.connectorId),
        prefixe: session.connectorName,
      })
      .catch(() => ({ ferme: false }));

    let identifiantPose = false;
    let motDePassePose = false;

    try {
      for (const selecteur of detection.SELECTEURS_IDENTIFIANT) {
        const champ = page.locator(selecteur).first();
        if (!(await champ.count())) continue;
        if (typeof champ.isVisible === 'function' && !(await champ.isVisible())) continue;
        // Un identifiant vide n'efface jamais ce qui est dans le champ.
        if (!session.identifiants.identifiant || !(await vide(champ))) break;
        // `fill` et non `type` : c'est le geste demandé au §7.3a, et il ne
        // risque pas de valider le formulaire au milieu de la saisie.
        await champ.fill(session.identifiants.identifiant);
        identifiantPose = true;
        break;
      }

      const motDePasse = page.locator('input[type="password"]').first();
      if (await motDePasse.count() && await vide(motDePasse)) {
        await motDePasse.fill(session.identifiants.motDePasse);
        motDePassePose = true;
      }
    } catch (err) {
      // ⚠ Le message d'erreur de Playwright peut citer la valeur d'un champ.
      // Il ne remonte donc pas : on dit quoi faire.
      runtime.log('warn', `Saisie des identifiants impossible sur ${session.connectorName}.`,
        session.connectorId);
      return {
        ok: false,
        error: 'La saisie n\'a pas abouti — la page a peut-être changé. Réessayez.',
      };
    }

    if (!identifiantPose && !motDePassePose) {
      return {
        ok: false,
        error: 'Aucun champ à remplir n\'a été trouvé sur cette page. '
          + 'Allez sur le formulaire de connexion du site, puis réessayez.',
      };
    }

    // Ce qui a été POSÉ, jamais ce qui a été écrit.
    runtime.log(
      'info',
      `Identifiants saisis${auto ? ' automatiquement' : ''} dans la fenêtre de ${session.connectorName} — `
        + `identifiant ${identifiantPose ? 'posé' : 'non trouvé'}, `
        + `mot de passe ${motDePassePose ? 'posé' : 'non trouvé'}.`,
      session.connectorId
    );
    return { ok: true, identifiant: identifiantPose, motDePasse: motDePassePose };
  }

  /**
   * « Enregistrer » — l'utilisateur affirme avoir fini de se connecter.
   *
   * N'existe que pour le cas du §6 : un premier essai a montré que la session
   * n'était pas encore valable, et la fenêtre est restée ouverte. Le contrôle
   * est REFAIT à l'identique — cliquer « Enregistrer » ne le contourne pas,
   * sinon il ne servirait à rien.
   */
  async function saveNow(userId, connectorId = null) {
    const session = sessionFor(userId, connectorId);
    // CHAQUE appui sur « Enregistrer » laisse une trace, y compris les refus
    // précoces (lot 48) : le soir du 22/08/2026, les clics restés sans effet
    // n'existaient nulle part, et la soirée s'est diagnostiquée à l'aveugle.
    if (!session || session !== current || session.stopped) {
      runtime.log('info',
        '« Enregistrer » cliqué alors qu\'aucune fenêtre de connexion n\'est ouverte.',
        connectorId);
      return { ok: false, error: 'La fenêtre de connexion n\'est plus ouverte.' };
    }
    if (session.state !== 'running') {
      runtime.log('info',
        `« Enregistrer » cliqué pendant l'état « ${session.state} » — refusé, `
          + 'la fenêtre n\'est pas prête.',
        session.connectorId);
      return { ok: false, error: 'La fenêtre n\'est pas prête — patientez un instant.' };
    }
    // Lot 110 : « Enregistrer » est un geste — les dix minutes repartent.
    noterActivite(session);

    // 19/08/2026 : un clic « Enregistrer » 7 secondes après l'ouverture a
    // enregistré 21 cookies anonymes (OUIGO). Si RIEN n'a été saisi dans la
    // fenêtre, le premier clic demande confirmation ; le second passe — cas
    // légitime d'un profil persistant déjà connecté, sans frappe nécessaire.
    if (!(session.saisies > 0) && !session.confirmationSansSaisie) {
      session.confirmationSansSaisie = true;
      runtime.log('info',
        `« Enregistrer » cliqué sans aucune saisie dans la fenêtre ${session.connectorName} `
          + '— confirmation demandée avant tout enregistrement.',
        session.connectorId);
      return {
        ok: false,
        error:
          'Rien n\'a encore été saisi dans la fenêtre — connectez-vous d\'abord. '
          + 'Si vous étiez déjà connecté (session précédente), cliquez à '
          + 'nouveau sur Enregistrer pour confirmer.',
        view: publicView(session),
      };
    }
    runtime.log('info',
      `« Enregistrer » cliqué pour ${session.connectorName} — vérification de la session.`,
      session.connectorId);
    session.attenteManuelle = false;
    await save(session, { manuel: true });

    // `save` a remis l'état à « running » si le contrôle a de nouveau échoué.
    // Le message ET la consigne partent ensemble : c'est le verdict que
    // l'écran affiche, il doit dire quoi faire, pas seulement que ça a raté.
    if (session.state === 'running') {
      return {
        ok: false,
        error: [session.message, session.detail].filter(Boolean).join(' '),
        view: publicView(session),
      };
    }
    return { ok: true, view: publicView(session) };
  }

  /** Abandon demandé par l'utilisateur. Vérifie la propriété. */
  async function cancel(userId, connectorId = null) {
    const session = sessionFor(userId, connectorId);
    if (!session) return null;
    return terminate(session, 'cancelled', 'Connexion annulée.');
  }

  /** Arrêt du service : plus rien ne doit survivre au processus. */
  async function stopAll() {
    if (current) await terminate(current, 'cancelled', 'Arrêt du service crabe.');
  }

  // -------------------------------------------------------------------------
  // Lecture
  // -------------------------------------------------------------------------

  /**
   * La session d'un utilisateur — en cours, ou tout juste terminée.
   *
   * Un utilisateur ne voit JAMAIS la session d'un autre : ni son état, ni son
   * existence. C'est le même contrôle que pour les jetons, au même endroit.
   */
  function sessionFor(userId, connectorId = null) {
    for (const candidate of [current, finished]) {
      if (!candidate) continue;
      if (Number(candidate.userId) !== Number(userId)) continue;
      if (connectorId && candidate.connectorId !== connectorId) continue;
      if (candidate === finished && runtime.now() - (candidate.finishedAt || 0) > LINGER_MS) {
        continue;
      }
      return candidate;
    }
    return null;
  }

  /** Ce que le client a le droit de savoir. Ni jeton, ni mot de passe VNC. */
  function publicView(session) {
    if (!session) return null;
    return {
      sessionId: session.id,
      connectorId: session.connectorId,
      connectorName: session.connectorName,
      state: session.state,
      message: session.message,
      detail: session.detail || '',
      error: session.error || null,
      // 0.2.20 : `error` est-il une phrase pour l'utilisateur (vrai) ou un
      // incident technique, que l'écran remplace par une consigne (faux) ?
      erreurExpliquee: !!session.erreurExpliquee,
      hint: session.hint || '',
      // Le mot de passe VNC part avec la vue : noVNC en a besoin pour ouvrir
      // le flux, et le canal qui le porte est déjà celui de la session
      // applicative de son propriétaire. Il n'est écrit dans aucun journal.
      vncPassword: session.state === 'running' || session.state === 'starting'
        ? session.vncPassword
        : null,
      screen: { width: SCREEN.width, height: SCREEN.height },
      remainingMs: Math.max(0, session.expiresAt - runtime.now()),
      // Lot 110 — tant que la connexion n'est pas confirmée : ce qu'il faut
      // afficher pour que crabe la confirme, et la raison du dernier refus.
      // Les deux disparaissent dès la confirmation.
      consigne: session.state === 'running' ? session.consigne || '' : '',
      raisonRefus: session.state === 'running' ? session.raisonRefus || '' : '',
      startedAt: new Date(session.startedAt).toISOString(),
      result: session.result || null,
      // Un essai de session a échoué : la fenêtre reste ouverte, et l'interface
      // doit offrir « Enregistrer » plutôt que d'attendre une fermeture qui
      // ne viendra pas d'elle-même (lot 14, §6.3).
      attenteManuelle: !!session.attenteManuelle,
      // Lot 48 : combien de vérifications sont restées sans preuve, et la
      // nature du dernier verdict. Au troisième échec, l'écran propose
      // explicitement de renoncer plutôt que de laisser recliquer sans fin.
      echecsVerification: session.echecsVerification || 0,
      // 0.2.11 : ce que crabe a rempli de lui-même — deux booléens, jamais
      // une valeur.
      remplissageAuto: session.remplissageAuto || null,
      // 0.2.12 : un booléen, jamais les identifiants eux-mêmes.
      proposerIdentifiants: !!session.proposition,
      verdictCode: session.verdictCode || null,
      // Y a-t-il des identifiants enregistrés pour ce couple ? Un booléen, et
      // rien d'autre : ni l'identifiant, ni a fortiori le mot de passe.
      identifiantsDisponibles: !!session.identifiants,
      done: ['saved', 'error', 'cancelled', 'timeout'].includes(session.state),
    };
  }

  /** Vue publique + un jeton neuf, pour (re)brancher un flux. */
  function status(userId, connectorId = null, { withTicket = false } = {}) {
    const session = sessionFor(userId, connectorId);
    if (!session) return null;
    const view = publicView(session);
    if (withTicket && session === current && !session.stopped) {
      view.token = mintTicket(session);
    }
    return view;
  }

  /** 0.2.22 : une fenêtre vit-elle en ce moment, tous comptes confondus ? */
  function ouverte() {
    return !!current && !current.stopped;
  }

  return {
    // cycle de vie
    start,
    ouverte,
    stop: (userId, connectorId) => cancel(userId, connectorId),
    conclure,
    stopAll,
    typeText,
    deposerTexte,
    repondreIdentifiants,
    saisirIdentifiants,
    saveNow,
    activite,
    cleanupOrphans,
    // lecture
    status,
    sessionFor,
    publicView,
    consumeTicket,
    noteDetach,
    checkPrerequisites: () => checkPrerequisites(runtime),
    ensureBrowserHome,
    // exposés pour les tests
    allocateDisplay,
    releaseDisplay,
    isDisplayFree,
    orphanDisplay,
    tuerChromiumsSurAffichage,
    mintTicket,
    runtime,
    get current() {
      return current;
    },
    get reservedDisplays() {
      return [...reserved];
    },
  };
}

/** Erreur d'exploitation : lisible par l'utilisateur, jamais une trace. */
function fail(message, statusCode = 502) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.expose = true;
  return err;
}

/**
 * Lancement réel du navigateur — la seule partie que les tests ne couvrent pas.
 *
 * `headless: false` est le point entier de ce module : c'est ce qui fait
 * exister une vraie fenêtre sur l'affichage X, donc quelque chose à filmer.
 *
 * `--no-sandbox` mérite une explication. Dans un conteneur LXC non privilégié,
 * le bac à sable de Chromium s'appuie sur des espaces de noms utilisateur
 * imbriqués qui ne sont pas disponibles : sans ce drapeau, le navigateur ne
 * démarre pas du tout. Le compromis est assumé et documenté dans le README —
 * le navigateur tourne sous l'utilisateur système `crabe`, sans droits, pour
 * une session de dix minutes au plus. `CRABE_REMOTE_BROWSER_SANDBOX=1` le
 * rétablit sur une installation qui peut se le permettre.
 */
/**
 * Options de lancement de Chromium, isolées pour être vérifiables.
 *
 * Séparé de `defaultLauncher()` parce que le défaut qui a rendu le lot 6
 * inutilisable en production tenait ENTIÈREMENT à ces options : un `HOME`
 * absent de l'environnement transmis. Une fonction pure se teste ; un appel à
 * `chromium.launch()` non.
 *
 * @param {{display: number, screen: object, home: string, env?: object}} options
 */
function browserLaunchOptions({ display, screen, home, env = process.env, langueNative = false, identiteNaturelle = false }) {
  const sandbox = /^(1|true|yes)$/i.test(String(env.CRABE_REMOTE_BROWSER_SANDBOX || '0'));
  // 1.0.5 — l'identité naturelle parle aussi dans sa langue native.
  if (identiteNaturelle) langueNative = true;

  return {
    headless: false,
    env: {
      // Bilan du 25/10/2026 : une liste blanche, plus `...env`. Chromium
      // héritait de tout l'environnement du service, phrase secrète comprise,
      // lisible depuis la fenêtre (`file:///proc/self/environ`).
      ...cloison.environnementDuNavigateur(env),
      DISPLAY: `:${display}`,
      // Le point entier du correctif du lot 7. Voir BROWSER_HOME_DIRNAME.
      HOME: home,
      // Lot 91 — le français natif, pour une fenêtre sans langue forcée
      // (`remoteLogin.langueNative`) : le service tourne en `LANG=C` (mesuré
      // en production), le navigateur serait sinon en anglais.
      ...(langueNative ? identity.ENV_LANGUE_NATIVE : {}),
    },
    args: [
      `--window-size=${screen.width},${screen.height}`,
      '--window-position=0,0',
      '--start-maximized',
      // /dev/shm est minuscule dans un conteneur : Chromium y meurt sinon.
      '--disable-dev-shm-usage',
      // Ceinture et bretelles avec le HOME ci-dessus : crabe n'a AUCUN usage du
      // gestionnaire de plantage de Chromium, et c'est lui qui refusait de
      // démarrer faute de pouvoir écrire sa base.
      '--disable-crashpad',
      '--disable-crash-reporter',
      // ─── Le drapeau qui décide si Google laisse entrer (lot 22) ───────────
      //
      // Il retire `navigator.webdriver`, le marqueur que Chromium expose de
      // lui-même quand il est piloté par automatisation. Google le lit, et
      // quand il le voit il n'affiche même pas le formulaire : « Ce navigateur
      // ou cette application peut ne pas être sécurisé(e) ».
      //
      // Ce drapeau existait dans ce fichier depuis le lot 11, mais AJOUTÉ APRÈS
      // COUP par le seul lanceur à profil persistant — celui d'addons.prestashop,
      // écrit contre Cloudflare. Les connecteurs à session ordinaire ne
      // l'avaient pas, et personne ne pouvait s'en apercevoir : Free Mobile,
      // seul à emprunter ce chemin, ne passe pas par Google.
      //
      // Au lot 21, trois services y sont passés d'un coup (Mistral, Anthropic,
      // Envato) et les trois se sont arrêtés à cet écran, AVANT la moindre
      // saisie — d'où un journal de récupérations vide : le connecteur n'était
      // jamais appelé. Le drapeau est donc ici, dans les options COMMUNES, et
      // plus dans un seul lanceur. Un test le vérifie sur tous (voir
      // test/remote-browser.test.js, « tout lanceur porte le drapeau »).
      '--disable-blink-features=AutomationControlled',
      ...(sandbox ? [] : ['--no-sandbox']),
    ],
  };
}

/**
 * Ouvre la fenêtre de connexion sur un PROFIL PERSISTANT.
 *
 * ─── Pourquoi ce mode existe ──────────────────────────────────────────────
 *
 * Certains sites — addons.prestashop.com en tête — sont protégés par
 * Cloudflare à deux niveaux : un challenge pleine page, et un Turnstile dans
 * le formulaire. Les deux jugent le NAVIGATEUR, pas seulement les cookies.
 *
 * Vérifié le 11/08/2026 : un contexte neuf nourri d'une session capturée est
 * bloqué (« Performing security verification », en boucle), alors que le même
 * site s'ouvre normalement sur un profil persistant — y compris depuis le LXC,
 * dans son Xvfb.
 *
 * Un `storageState` ne transporte que des cookies. Un profil transporte l'état
 * complet : stockage local, base indexée, préférences, et les jetons que
 * Cloudflare y dépose après un challenge résolu.
 *
 * ─── Ce que ça coûte ──────────────────────────────────────────────────────
 *
 * Le profil vit EN CLAIR sur le disque, contrairement aux sessions chiffrées
 * en base. D'où les droits 0700, et un dossier par couple utilisateur/service.
 * C'est un compromis assumé : sans lui, ces sites sont hors de portée.
 *
 * Il pèse quelques mégaoctets, contre quelques kilo-octets pour une session.
 */
async function persistentLauncher({ display, url, screen, home, profil, langueNative = false, identiteNaturelle = false, permises = [], avantNavigation = null }) {
  const { chromium } = require('playwright');

  // 0700, et créé avant le lancement : Chromium ne crée pas l'arborescence.
  nodeFs.mkdirSync(profil, { recursive: true, mode: 0o700 });
  try { nodeFs.chmodSync(profil, 0o700); } catch { /* déjà correct */ }

  // ⚠ Les options viennent d'UN SEUL endroit, `browserLaunchOptions()`, et ce
  // lanceur n'en ajoute plus aucune. C'est lui qui portait à lui seul
  // `--disable-blink-features=AutomationControlled` — celui qui, avec le profil
  // persistant, fait la différence face à Cloudflare, et sans lequel Google
  // refuse d'afficher son formulaire. Un drapeau vital détenu par un seul
  // lanceur est un drapeau que les autres n'ont pas : il est remonté dans les
  // options communes au lot 22, et tout ce qui s'ouvre ici le porte.
  const options = browserLaunchOptions({ display, screen, home, langueNative, identiteNaturelle });
  const context = await chromium.launchPersistentContext(profil, {
    ...options,
    // Lot 91 : sans langue forcée quand le service le déclare — la langue
    // vient alors de l'environnement (voir browserLaunchOptions). 1.0.5 :
    // l'identité naturelle n'impose rien, ni langue ni agent (une fenêtre
    // VISIBLE : son agent d'origine est celui d'un Chrome de bureau).
    ...(identiteNaturelle
      ? identity.optionsNaturelles({ viewport: null })
      : langueNative
        ? identity.optionsSansLangueForcee({ viewport: null })
        : identity.optionsContexte({ viewport: null })),
  });
  // 0.2.22 : un échec entre le lancement et la remise de la page (cloison,
  // onglet) laissait ce Chromium sans personne pour le fermer — la session
  // n'en avait pas encore la poignée.
  let page;
  try {
    // Avant la première navigation : la fenêtre n'ouvre jamais rien hors cloison.
    await cloison.cloisonner(context, { journal: journalDeCloison, permises });
    if (avantNavigation) await avantNavigation(context);

    page = context.pages()[0] || (await context.newPage());
    await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => {});
  } catch (err) {
    await context.close().catch(() => {});
    throw err;
  }

  return {
    page,
    context,
    // Rien à capturer : le profil EST la session, et il est déjà sur disque.
    // On rend quand même l'état pour les appelants qui l'attendent — il sert
    // au contrôle de validité, pas à l'enregistrement.
    storageState: () => context.storageState(),
    persistent: true,
    profil,
    close: () => fermerPagesPuisContexte(context),
  };
}

/**
 * Ferme chaque page AVANT le contexte, au mieux.
 *
 * Un contexte persistant fermé pages ouvertes laisse Chromium mémoriser la
 * pile d'onglets (`Default/Sessions/`), que `restore_on_startup = 1` — posé
 * pour garder les cookies de session, mesure du 12/08/2026 — restaure à
 * l'ouverture suivante : constaté le 19/08/2026 en production, une fenêtre de
 * connexion ouverte sur ~30 onglets. Fermer les pages d'abord laisse une pile
 * vide. Une page qui refuse de se fermer n'empêche rien : l'erreur est avalée,
 * dite au journal, et le contexte se ferme quand même.
 */
async function fermerPagesPuisContexte(context) {
  for (const page of context.pages()) {
    try {
      await page.close();
    } catch (err) {
      try {
        require('./applog').info(
          'remote-browser',
          `Une page n'a pas pu être refermée avant la fermeture du navigateur : ${err?.message || err}`
        );
      } catch {
        /* le journal lui-même est en panne : rien à faire de mieux */
      }
    }
  }
  await context.close();
}

/** Un refus de la cloison, au journal de l'application (une fois par motif et par fenêtre). */
function journalDeCloison(texte) {
  require('./applog').warn('remote-browser', texte);
}

async function defaultLauncher({ display, url, screen, home, profil, langueNative = false, identiteNaturelle = false, permises = [], avantNavigation = null }) {
  // Un connecteur qui déclare `remoteLogin.persistent` passe par le profil
  // persistant : sa session ne survivrait pas autrement.
  if (profil) return persistentLauncher({ display, url, screen, home, profil, langueNative, identiteNaturelle, permises, avantNavigation });

  const { chromium } = require('playwright');
  const browser = await chromium.launch(browserLaunchOptions({ display, screen, home, langueNative, identiteNaturelle }));

  // Même identité que les connecteurs, et pour la même raison : le navigateur
  // distant sert à ouvrir une session sur le portail que le connecteur ira
  // ensuite rejouer. Deux agents différents pour un même compte, c'est
  // exactement le genre d'écart qu'un pare-feu applicatif relève.
  // Ici le mode est VISIBLE, donc pas de « HeadlessChrome » à corriger — mais
  // la session capturée doit ressembler à celle que le connecteur rejouera.
  // 0.2.22 : un échec après le lancement (site injoignable à l'ouverture,
  // cloison) laissait ce Chromium sans personne pour le fermer.
  let context;
  let page;
  try {
    context = await browser.newContext(
      !identiteNaturelle && !langueNative
        ? identity.optionsContexte({ viewport: null }) // la fenêtre fait la loi
        : identiteNaturelle
          ? identity.optionsNaturelles({ viewport: null }) // 1.0.5 : ni agent ni langue imposés
          : identity.optionsSansLangueForcee({ viewport: null }) // lot 91
    );
    // Avant la première navigation : la fenêtre n'ouvre jamais rien hors cloison.
    await cloison.cloisonner(context, { journal: journalDeCloison, permises });
    if (avantNavigation) await avantNavigation(context);
    page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }

  return {
    page,
    context,
    storageState: () => context.storageState(),
    close: () => browser.close(),
  };
}

// ---------------------------------------------------------------------------
// Singleton du service
// ---------------------------------------------------------------------------

let instance = null;

/** Le gestionnaire du processus. Créé à la première demande. */
function manager() {
  if (!instance) instance = createManager();
  return instance;
}

/**
 * La fin de la ligne « Session … capturée » quand le contrôle a confirmé la
 * connexion : « validité vérifiée (<preuve>). ».
 *
 * Lot 95 (R5) : chaque phrase de preuve d'une connexion confirmée finit déjà
 * par un point — les cinq formes de `essayerSession` et `ligneConfirmee`. Les
 * entourer de « (…). » doublait la ponctuation : toutes les lignes de
 * validité finissaient en « ).). » (mesuré en production le 06/10/2026 : 104
 * lignes, 19 connecteurs, dont Gandi). Le point final de la preuve est retiré
 * avant de refermer la parenthèse ; rien d'autre ne change. Pure, testée.
 */
function ligneDeValidite(preuve) {
  return `validité vérifiée (${String(preuve ?? '').replace(/\.\s*$/, '')}).`;
}

/**
 * La tenue de l'adresse de contrôle, lue DANS LA FENÊTRE, vaut-elle preuve
 * pour ce service ? (lot 111) Pure.
 *
 * ─── D'où ça vient ───────────────────────────────────────────────────────────
 *
 * Le 18/10/2026, la fenêtre d'AutoDoc tournait sur le profil persistant que la
 * récupération rouvre — et chaque « Enregistrer » était refusé : le contrôle
 * rejouait les seuls cookies dans un Chromium headless À PART, que le site
 * renvoyait vers son accueil. Ce contrôle-là ne dit rien de ce que verra la
 * récupération, qui ne rejoue aucun cookie : elle rouvre le profil.
 *
 * Trois déclarations du manifeste, toutes nécessaires :
 *
 *   - `preuveSurFenetre` — la preuve se lit dans la fenêtre, jamais dans un
 *     contexte à part (lot 48) ;
 *   - `verifyUrlTient` — MESURÉ : le site éconduit les anonymes de l'adresse
 *     de contrôle ; y rester est la preuve (lot 40), celle-là même que la
 *     récupération applique à la page des commandes (`profil-marchand`,
 *     `redirigeLesAnonymes`) ;
 *   - AUCUN `marqueursFenetre` — dès qu'un repère est mesuré sur le vrai
 *     compte, c'est lui qui est exigé (lot 49) et la tenue seule ne suffit
 *     plus. Darty, qui déclare les trois listes, ne change donc pas.
 */
function tenueSurFenetre(session) {
  return !!(session?.preuveSurFenetre && session.verifyUrlTient && session.verifyUrl
    && !(session.marqueursFenetre || []).length);
}

// ---------------------------------------------------------------------------
// Lot 110 — ce que la fenêtre dit tant que la connexion n'est pas confirmée
// ---------------------------------------------------------------------------

/**
 * La page à afficher, lue dans le conseil du manifeste (`remoteLogin.hint`) :
 * tous les conseils des services à page de contrôle disent « Quand <la page>
 * s'affiche, cliquez sur Enregistrer » — c'est cette page-là. Pure.
 */
function pageDuConseil(hint) {
  const trouve = /\bQuand\s+(.+?)\s+s['’]affichen?t?\b/i.exec(String(hint || ''));
  return trouve ? trouve[1].trim() : '';
}

/** La phrase du conseil qui parle du bandeau de cookies, telle quelle. Pure. */
function phraseCookies(hint) {
  return String(hint || '')
    .split(/(?<=[.!?])\s+/)
    .find((phrase) => /bandeau de cookies/i.test(phrase)) || '';
}

/** La page générique, quand le conseil ne la nomme pas. */
const PAGE_GENERIQUE = 'votre espace client (votre compte, vos commandes)';

/**
 * La consigne d'attente (lot 110) — seulement pour une fenêtre de connexion
 * dont la session se PROUVE (page de contrôle, ou preuve lue dans la
 * fenêtre). Le conseil du manifeste sur le bandeau de cookies y est rappelé
 * tel quel ; la consigne n'ajoute aucun geste automatique. Pure.
 */
function consigneDe({ capture = true, preuveSurFenetre = false, verifyUrl = '', hint = '' } = {}) {
  if (!capture || (!preuveSurFenetre && !verifyUrl)) return '';
  const page = pageDuConseil(hint) || PAGE_GENERIQUE;
  const cookies = phraseCookies(hint);
  return `Pour que crabe confirme votre connexion, affichez ${page} dans la fenêtre, puis cliquez `
    + `sur Enregistrer.${cookies ? ` ${cookies}` : ''}`;
}

/**
 * La raison d'un refus d'enregistrer, en mots simples (lot 110) — à partir du
 * verdict de l'essai, jamais du texte technique (qui reste au journal). Une
 * adresse dite n'a que son hôte et son chemin masqué. Pure.
 */
function raisonLisible(essai) {
  switch (essai?.code) {
    case 'refus':
      return essai.adresse
        ? `la page de contrôle a renvoyé vers ${essai.adresse} au lieu d'afficher votre compte : le site ne vous reconnaît pas encore comme connecté`
        : 'un écran de connexion est encore affiché dans la fenêtre';
    case 'sans-preuve':
    case 'sans-preuve-fenetre':
      return 'la page affichée ne porte pas le repère qui prouve la connexion (le lien « Se déconnecter », ou un repère propre à ce service)';
    case 'mur':
      return 'le site a affiché sa vérification de sécurité à la place de la page de contrôle';
    case 'adresse-morte':
      return 'la page de contrôle n\'existe pas à l\'adresse prévue (erreur 404)';
    case 'erreur-site':
      return 'le site a répondu par une erreur pendant la vérification';
    case 'page-vide':
      return 'la page de contrôle s\'est affichée vide';
    case 'interrompu':
      return 'la vérification n\'a pas pu aller jusqu\'au bout';
    default:
      return '';
  }
}

module.exports = {
  persistentLauncher,
  fermerPagesPuisContexte,
  ligneDeValidite,
  DISPLAY_MIN,
  DISPLAY_MAX,
  SESSION_TIMEOUT_MS,
  SESSION_PLAFOND_MS,
  pageDuConseil,
  phraseCookies,
  consigneDe,
  raisonLisible,
  tenueSurFenetre,
  DELAI_FRAPPE_MS,
  DELAI_ONGLET_VIDE_MS,
  urlDe,
  estOngletVide,
  adresseInvisitable,
  exigerAdresseVisitable,
  MOTIF_SEGMENT_NUL,
  choisirOnglet,
  memeAdresseOnglet,
  SAISIE_MAX_CARACTERES,
  MEMOIRE_LIBRE_MINIMALE_MO,
  MEMOIRE_TOTALE_MINIMALE_MO,
  SCREEN,
  BINAIRES,
  NOVNC_CANDIDATS,
  BROWSER_HOME_DIRNAME,
  createManager,
  defaultRuntime,
  defaultLauncher,
  browserLaunchOptions,
  checkPrerequisites,
  findNovnc,
  // Exporté pour l'essai du bilan du 25/10/2026 (la garde lit le plafond du service).
  memorySnapshot,
  memoireDuCgroupe,
  phraseOccupations,
  occupationsDeCrabe,
  nomDuService,
  vncPortFor,
  wsPortFor,
  manager,
};
