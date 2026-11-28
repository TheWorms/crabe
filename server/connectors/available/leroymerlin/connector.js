'use strict';

/**
 * Connecteur Leroy Merlin — les factures des tickets de caisse (1.0.7, 1.0.8).
 *
 * ─── D'où il vient ──────────────────────────────────────────────────────────
 *
 * Écrit sur le relevé « Proposer un service » du 27/11/2026 (dix-sept pages,
 * une facture générée puis téléchargée). Le site est derrière DataDome : la
 * fenêtre de crabe y a été refusée en direct, puis admise en arrivant par une
 * recherche. D'où le modèle de Darty, l'autre enseigne derrière DataDome : un
 * PROFIL de navigateur gardé entre deux passages (`remoteLogin.persistent`),
 * rouvert par la récupération dans un navigateur visible (`surLeProfil`).
 *
 * Ce que le relevé a montré :
 *
 *   - `/espace-client/mes-achats/historique.html` liste les tickets de caisse,
 *     par année (`[data-testid^="receipt.filter.year."]`, six années). L'année
 *     en cours est rendue AVEC la page, sans rien demander ; la page ne demande
 *     sa liste à `…/api/purchase-receipts?yearOffset=…&page=…` (JSON :
 *     `groups[].receipts[]`, chacun `id`, `date`, `number`… ; `totalPages`)
 *     qu'au choix d'une année (1.0.8, mesuré sur la première récupération
 *     réelle du 28/11/2026 : l'année en cours vide, « Pas d'achat effectué au
 *     cours de cette année », et aucun appel à l'ouverture) ;
 *   - le détail d'un ticket vit sur `/espace-client/mes-achats/historique/<id>`
 *     et se demande à `…/customer-after-sales-backend/me/receipts/<id>` (JSON :
 *     `invoicesCount`, `invoices`, `invoiceable`) ;
 *   - un ticket n'a PAS de facture tant qu'on ne l'a pas générée : « Générer
 *     une facture » (`receipt.detail.invoice.generate`), le destinataire
 *     (« Moi-même », puis `invoice.recipient.next`), puis « Générer la
 *     facture » (`invoice.individual.generate`, `POST …/api/invoice`) ;
 *   - « Télécharger ma facture » (`receipt.detail.invoice.download`) rend le
 *     PDF par un appel de la page (`…/me/receipts/<id>/invoices`), que la page
 *     enregistre elle-même.
 *
 * ─── Ce que le connecteur fait, et ce qu'il ne fait jamais ──────────────────
 *
 * Choix retenu (27/11/2026) : la facture d'un ticket qui n'en a pas est
 * GÉNÉRÉE, à son nom (« Moi-même »), avec l'adresse de facturation que son
 * compte porte déjà — trois clics, ceux que la personne ferait. Rien d'autre
 * n'est cliqué ni soumis : jamais un profil, une adresse, un panier, un retour.
 * Un ticket que le site dit non facturable (`invoiceable` faux) est compté, et
 * laissé tel quel.
 *
 * Les commandes en ligne (« Commandes et retours ») ne sont pas lues : le
 * relevé ne les a pas parcourues.
 *
 * ─── L'ancre d'idempotence ──────────────────────────────────────────────────
 *
 * `leroymerlin-<identifiant du ticket>` : l'identifiant que la liste donne, le
 * même que la page de détail. Un ticket déjà déposé n'est pas rouvert.
 */

const profilMarchand = require('../../profil-marchand');
const clicDocument = require('../../clic-document');
const pageDocs = require('../../documents-de-page');

const ID = 'leroymerlin';
const NOM = 'Leroy Merlin';
const HOTE = 'www.leroymerlin.fr';

const URL_HISTORIQUE = `https://${HOTE}/espace-client/mes-achats/historique.html`;
const CHEMIN_LISTE = /\/espace-client\/mes-achats\/historique(?:\.html)?(?:[?#]|$)/;
const urlDetail = (id) => `https://${HOTE}/espace-client/mes-achats/historique/${encodeURIComponent(id)}`;

/** Les appels que la page fait elle-même — relevés le 27/11/2026. */
const MOTIF_API_LISTE = /\/api\/purchase-receipts(?:\?|$)/;
const MOTIF_API_DETAIL = /\/customer-after-sales-backend\/me\/receipts\/([^/?#]+)(?:\?|$)/;
const MOTIF_API_GENERATION = /\/api\/invoice(?:\?|$)/;

/** Les repères de la page, relevés le 27/11/2026. */
const SELECTEURS = Object.freeze({
  lienTicket: '[data-testid="receipt.list.item.link"]',
  annee: '[data-testid^="receipt.filter.year."]',
  generer: '[data-testid="receipt.detail.invoice.generate"]',
  suivant: '[data-testid="invoice.recipient.next"]',
  confirmer: '[data-testid="invoice.individual.generate"]',
  telecharger: '[data-testid="receipt.detail.invoice.download"]',
});
/** Le destinataire de la facture : la personne elle-même (choix retenu le 27/11/2026). */
const MOTIF_MOI_MEME = /moi[-\s]?m[êe]me/i;

/** Bornes : années, pages par année, tickets par passage. */
const ANNEES_MAX = 10;
const PAGES_PAR_ANNEE_MAX = 50;
const DELAI_APPEL_MS = 30_000;
const DELAI_ETAPE_MS = 20_000;

/** La limite d'une exécution, telle que l'ordonnanceur l'applique, et la part que le connecteur s'accorde. */
const LIMITE_EXECUTION_DEFAUT_MS = 45 * 60 * 1000;
const PART_DU_TEMPS = 2 / 3;

function budgetMs() {
  const demande = Number.parseInt(process.env.CRABE_LIMITE_EXECUTION_MS || '', 10);
  const limite = Number.isFinite(demande) && demande > 0 ? demande : LIMITE_EXECUTION_DEFAUT_MS;
  return Math.floor(limite * PART_DU_TEMPS);
}

/** L'heure : remplaçable par les essais. */
// L'horloge, et l'attente de l'appel de la liste après le choix d'une année (essais).
const ouverture = { maintenant: () => Date.now(), delaiListeMs: DELAI_APPEL_MS };

/**
 * La page de connexion de Leroy Merlin : `/login.html` (un retour OpenID,
 * relevé avec `state` et `nonce`), ou une adresse d'autorisation. Pure.
 */
function estPageAuthentification(url) {
  try {
    const u = new URL(String(url ?? ''));
    return /\/login(?:\.html)?(?:\/|$)|\/oauth2?\/|\/authorize(?:\/|$)/i.test(u.pathname)
      || (u.hostname !== HOTE && /(^|\.)(auth|login|connect|sso|idp)[.-]/i.test(u.hostname));
  } catch {
    return false;
  }
}

/** Un identifiant de ticket dicible dans une ancre et une adresse, ou `null`. Pure. */
function identifiantSur(id) {
  const s = String(id ?? '').trim();
  return /^[A-Za-z0-9_-]{4,80}$/.test(s) ? s : null;
}

function remoteIdPour(id) {
  return `${ID}-${id}`;
}

/**
 * La date d'un ticket : une date ISO (« 2026-10-14T10:12:00 ») lue telle
 * quelle — `dateDepuisTexte` n'y voit pas de mot entier, et la prenait pour
 * un mois —, sinon un texte de date. Pure.
 */
function dateDuTicket(valeur) {
  const texte = String(valeur ?? '').slice(0, 60);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(texte);
  return iso ? `${iso[1]}-${iso[2]}-${iso[3]}` : pageDocs.dateDepuisTexte(texte);
}

/** Les tickets d'une réponse de la liste (`groups[].receipts[]`), dédoublonnés. Pure. */
function ticketsDeLaReponse(json) {
  const vus = new Map();
  for (const groupe of Array.isArray(json?.groups) ? json.groups : []) {
    for (const r of Array.isArray(groupe?.receipts) ? groupe.receipts : []) {
      const id = identifiantSur(r?.id);
      if (!id || vus.has(id)) continue;
      vus.set(id, { id, issuedOn: dateDuTicket(r?.date) });
    }
  }
  return [...vus.values()];
}

/** L'adresse d'une page de la liste : celle que la page a demandée, l'année et la page remplacées. Pure. */
function adresseDeLaListe(base, { annee, page }) {
  const u = new URL(base);
  u.searchParams.set('yearOffset', String(annee));
  u.searchParams.set('page', String(page));
  return u.href;
}

/** Les en-têtes d'un appel de la page, rejouables par `fetch` : ni cookie, ni ce que le navigateur pose lui-même. Pure. */
function entetesRejouables(entetes) {
  const garde = {};
  for (const [cle, valeur] of Object.entries(entetes || {})) {
    const k = cle.toLowerCase();
    if (k.startsWith(':') || k.startsWith('sec-') || ['cookie', 'host', 'content-length', 'connection', 'accept-encoding',
      'user-agent', 'referer', 'origin', 'priority'].includes(k)) continue;
    garde[k] = String(valeur).slice(0, 2000);
  }
  return garde;
}

const pluriel = (n, un, plusieurs) => `${n} ${n > 1 ? plusieurs : un}`;

function erreurPageInconnue(raison) {
  const err = new Error(
    `${NOM} a bien ouvert votre espace client, mais crabe n'a pas su lire vos tickets de caisse : `
      + 'la page ne ressemble pas à celle qu\'il attend. Votre connexion n\'est pas en cause. '
      + 'Signalez-le pour que la lecture soit mise à jour ; la prochaine récupération réessaiera d\'elle-même.'
  );
  err.precision = raison;
  return err;
}

// ---------------------------------------------------------------------------
// La page
// ---------------------------------------------------------------------------

/** Le mur anti-robot, ou un renvoi vers la connexion, sur la page affichée. */
async function refusDeLaPage(page) {
  let url = '';
  try {
    url = page.url();
  } catch {
    url = '';
  }
  if (estPageAuthentification(url)) return 'authentification';
  if (await profilMarchand.estMurAntiRobot(page)) return 'mur';
  return null;
}

/** Un appel JSON fait DEPUIS la page, avec les en-têtes que la page avait posés. */
async function lireJson(page, url, entetes) {
  return page.evaluate(async ({ url: adresse, entetes: e }) => {
    try {
      const r = await fetch(adresse, { credentials: 'include', headers: e });
      const type = r.headers.get('content-type') || '';
      return { statut: r.status, json: r.ok && /json/.test(type) ? await r.json() : null };
    } catch (err) {
      return { statut: 0, json: null, erreur: String((err && err.message) || err).slice(0, 120) };
    }
  }, { url, entetes }).catch(() => ({ statut: 0, json: null }));
}

/** L'appel de la liste, tel que la page le fait. */
const estAppelDeLaListe = (r) => MOTIF_API_LISTE.test(r.url()) && r.request().method() === 'GET';

/**
 * L'appel que la page fait à sa liste, provoqué comme la personne le ferait :
 * en choisissant une année — la précédente d'abord (l'année en cours est déjà
 * affichée : la choisir peut ne rien demander), l'année en cours sinon. Rend
 * la réponse, ou `null` si aucun choix n'a fait demander la liste.
 */
async function provoquerLaListe(page, nombreAnnees) {
  for (const rang of nombreAnnees > 1 ? [1, 0] : [0]) {
    const attente = page.waitForResponse(estAppelDeLaListe, { timeout: ouverture.delaiListeMs }).catch(() => null);
    try {
      await cliquer(page, `[data-testid="receipt.filter.year.${rang}"]`);
    } catch {
      continue;
    }
    const reponse = await attente;
    if (reponse) return reponse;
  }
  return null;
}

/**
 * Tous les tickets : crabe choisit une année en écoutant l'appel que la page
 * fait alors à sa liste, puis demande chaque année et chaque page de la même
 * façon, avec les mêmes en-têtes.
 */
async function lireLesTickets(page, log) {
  const filtres = page.locator(SELECTEURS.annee);
  await filtres.first().waitFor({ state: 'visible', timeout: DELAI_ETAPE_MS }).catch(() => {});
  const nombreAnnees = await filtres.count().catch(() => 0);
  if (!nombreAnnees) throw erreurPageInconnue('la page des tickets n\'offre pas le choix d\'une année (aucun filtre « receipt.filter.year »)');
  const reponse = await provoquerLaListe(page, nombreAnnees);
  if (!reponse) throw erreurPageInconnue('la page des tickets n\'a pas demandé leur liste au choix d\'une année (aucun appel « purchase-receipts »)');
  const premier = await reponse.json().catch(() => null);
  if (!premier || !Array.isArray(premier.groups)) throw erreurPageInconnue('la liste des tickets n\'a pas la forme attendue (groups[].receipts[])');
  const base = reponse.url();
  const entetes = entetesRejouables(await reponse.request().allHeaders().catch(() => ({})));
  const depart = new URL(base);
  const anneeDepart = Number(depart.searchParams.get('yearOffset') || 0);
  const pageDepart = Number(depart.searchParams.get('page') || 0);
  const annees = Math.min(ANNEES_MAX, nombreAnnees);

  const tickets = new Map();
  const ajouter = (json) => {
    for (const t of ticketsDeLaReponse(json)) if (!tickets.has(t.id)) tickets.set(t.id, t);
  };
  let pagesLues = 0;
  for (let annee = 0; annee < annees; annee++) {
    let total = 1;
    for (let rang = 0; rang < Math.min(total, PAGES_PAR_ANNEE_MAX); rang++) {
      const numero = pageDepart + rang;
      const json = annee === anneeDepart && numero === pageDepart
        ? premier
        : (await lireJson(page, adresseDeLaListe(base, { annee, page: numero }), entetes)).json;
      if (!json) {
        log(`${ID} : une page de la liste n'a pas pu être lue (année ${annee + 1}, page ${rang + 1}) — on continue.`);
        break;
      }
      pagesLues++;
      total = Math.max(1, Number(json.totalPages) || 1);
      ajouter(json);
    }
  }
  log(`${ID} : ${pluriel(tickets.size, 'ticket lu', 'tickets lus')} sur ${pluriel(annees, 'année', 'années')} (${pagesLues} page(s) de liste).`);
  return [...tickets.values()];
}

/** Ouvre le détail d'un ticket en écoutant l'appel qui le décrit ; rend ce que dit le site. */
async function ouvrirLeDetail(page, ticket) {
  const attente = page.waitForResponse((r) => {
    const m = MOTIF_API_DETAIL.exec(r.url());
    return !!m && decodeURIComponent(m[1]) === ticket.id && r.request().method() === 'GET';
  }, { timeout: DELAI_APPEL_MS }).catch(() => null);
  await page.goto(urlDetail(ticket.id), { waitUntil: 'domcontentloaded' }).catch(() => {});
  // Le mur ou la connexion à la place du détail : inutile d'attendre l'appel qui ne viendra pas.
  const refus = await refusDeLaPage(page);
  if (refus) return { refus };
  const reponse = await attente;
  if (!reponse) return { illisible: 'le détail du ticket n\'a pas été demandé par la page' };
  const json = await reponse.json().catch(() => null);
  if (!json) return { illisible: `le détail du ticket a répondu HTTP ${reponse.status()} sans JSON` };
  const factures = Number(json.invoicesCount) || (Array.isArray(json.invoices) ? json.invoices.length : 0);
  return { factures, facturable: json.invoiceable === true };
}

/** Un repère de la page, attendu puis cliqué — borné. */
async function cliquer(page, selecteur) {
  const cible = page.locator(selecteur).first();
  await cible.waitFor({ state: 'visible', timeout: DELAI_ETAPE_MS });
  await cible.click({ timeout: DELAI_ETAPE_MS });
}

/**
 * Génère la facture du ticket ouvert, au nom de la personne (« Moi-même »),
 * avec l'adresse que son compte porte. Rend `{ ok }` ou `{ ok: false, grief }`.
 */
async function genererLaFacture(page) {
  try {
    await cliquer(page, SELECTEURS.generer);
    // Le destinataire : la personne elle-même, choisi s'il ne l'est pas déjà.
    const moi = page.getByText(MOTIF_MOI_MEME).first();
    if (await moi.isVisible({ timeout: 3_000 }).catch(() => false)) await moi.click({ timeout: DELAI_ETAPE_MS }).catch(() => {});
    await cliquer(page, SELECTEURS.suivant);
    const [generation] = await Promise.all([
      page.waitForResponse((r) => MOTIF_API_GENERATION.test(r.url()) && r.request().method() === 'POST', { timeout: DELAI_APPEL_MS }),
      cliquer(page, SELECTEURS.confirmer),
    ]);
    const corps = await generation.json().catch(() => null);
    if (!generation.ok() || corps?.success === false) {
      return { ok: false, grief: `la génération a répondu HTTP ${generation.status()}${corps?.success === false ? ' (refusée)' : ''}` };
    }
    await page.locator(SELECTEURS.telecharger).first().waitFor({ state: 'visible', timeout: DELAI_ETAPE_MS });
    return { ok: true };
  } catch (err) {
    return { ok: false, grief: `une étape n'a pas répondu (${String(err?.message || err).split('\n')[0].slice(0, 120)})` };
  }
}

/** Télécharge la facture du ticket ouvert : le clic sur « Télécharger ma facture », la voie relevée par `clic-document`. */
async function telechargerLaFacture(page, context) {
  return clicDocument.documentDuClic(page, context, async () => {
    await cliquer(page, SELECTEURS.telecharger);
    return true;
  }, {
    adressePermise: (adresse) => {
      try {
        const u = new URL(String(adresse));
        return u.protocol === 'blob:' || u.hostname === HOTE || u.hostname.endsWith('.leroymerlin.fr');
      } catch {
        return /^blob:/i.test(String(adresse));
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Contrat de connecteur
// ---------------------------------------------------------------------------

/** L'ossature commune : le profil ouvert, la page des tickets atteinte et jugée. */
async function surLesTickets(ctx, fn) {
  const log = ctx?.log || (() => {});
  return profilMarchand.surLeProfil(
    { id: ID, nom: NOM, ctx, urlDepart: URL_HISTORIQUE, estAuthentification: estPageAuthentification },
    async (page, context) => {
      const { etat } = await profilMarchand.jugerLaListe(page, {
        cheminListe: CHEMIN_LISTE,
        estAuthentification: estPageAuthentification,
        redirigeLesAnonymes: true,
        selecteurRepere: SELECTEURS.lienTicket,
      });
      if (!etat.servie) {
        log(`${ID} : ${etat.raison}.`);
        if (etat.sessionAbsente) throw profilMarchand.erreurRenvoiVersAuthentification(NOM, etat.raison);
        throw erreurPageInconnue(etat.raison);
      }
      return fn(page, context, etat);
    }
  );
}

async function test(config, ctx = {}) {
  return surLesTickets(ctx, async (page, context, etat) => ({
    ok: true,
    accountId: null,
    message: `Connexion valide — la page de vos tickets de caisse ${NOM} s'ouvre (${pluriel(etat.reperes || 0, 'ticket visible', 'tickets visibles')}).`,
  }));
}

async function fetchInvoices(config, ctx = {}) {
  const log = ctx.log || (() => {});
  const connus = new Set((ctx.knownRemoteIds || []).map(String));
  const echeance = ouverture.maintenant() + budgetMs();

  return surLesTickets(ctx, async (page, context, etat) => {
    ctx.preuveDeListe?.({
      session: `page des tickets de caisse servie au compte connecté (${etat.raison})`,
      liste: URL_HISTORIQUE,
      elements: etat.reperes || 0,
    });
    const tickets = await lireLesTickets(page, log);
    const bilan = { tickets: tickets.length, deja: 0, generees: 0, nonFacturables: 0, manquees: 0, interruption: null };
    const invoices = [];
    let illisiblesDeSuite = 0;

    for (let rang = 0; rang < tickets.length; rang++) {
      const ticket = tickets[rang];
      const remoteId = remoteIdPour(ticket.id);
      if (connus.has(remoteId)) {
        bilan.deja++;
        continue;
      }
      if (ouverture.maintenant() > echeance) {
        bilan.interruption = 'temps';
        break;
      }
      const detail = await ouvrirLeDetail(page, ticket);
      if (detail.refus) {
        bilan.interruption = detail.refus;
        log(`${ID} : ticket ${rang + 1}/${tickets.length} — ${detail.refus === 'mur'
          ? 'la vérification anti-robot du site est revenue' : 'le site a renvoyé vers sa connexion'} au milieu du parcours. `
          + `La récupération s'arrête ici : ${pluriel(invoices.length, 'facture déjà prise est gardée', 'factures déjà prises sont gardées')}.`);
        if (detail.refus === 'authentification' && !invoices.length) {
          throw profilMarchand.erreurRenvoiVersAuthentification(NOM, 'renvoyé vers la connexion en ouvrant un ticket');
        }
        if (detail.refus === 'mur' && !invoices.length) throw new Error(profilMarchand.messageMur(NOM));
        break;
      }
      if (detail.illisible) {
        bilan.manquees++;
        log(`${ID} : ticket ${rang + 1}/${tickets.length} — ${detail.illisible}.`);
        if (++illisiblesDeSuite >= 2) {
          if (!invoices.length) throw erreurPageInconnue(detail.illisible);
          bilan.interruption = 'illisible';
          break;
        }
        continue;
      }
      illisiblesDeSuite = 0;

      if (!detail.factures) {
        if (!detail.facturable) {
          bilan.nonFacturables++;
          continue;
        }
        const generee = await genererLaFacture(page);
        if (!generee.ok) {
          bilan.manquees++;
          log(`${ID} : ticket ${rang + 1}/${tickets.length} — la facture n'a pas pu être générée : ${generee.grief}.`);
          continue;
        }
        bilan.generees++;
        log(`${ID} : ticket ${rang + 1}/${tickets.length} — facture générée à votre nom.`);
      }

      const obtenu = await telechargerLaFacture(page, context);
      if (!obtenu.ok) {
        bilan.manquees++;
        log(`${ID} : ticket ${rang + 1}/${tickets.length} — la facture n'a pas été lue (${obtenu.grief}).`);
        continue;
      }
      connus.add(remoteId);
      invoices.push({
        remoteId,
        filename: pageDocs.nomFichier(ID, { issuedOn: ticket.issuedOn, remoteId }),
        issuedOn: ticket.issuedOn,
        buffer: obtenu.buffer,
      });
    }

    log(`${ID} : bilan — ${bilan.tickets} ticket(s), ${invoices.length} facture(s) prise(s) dont ${bilan.generees} générée(s), `
      + `${bilan.deja} déjà dans l'archive, ${bilan.nonFacturables} non facturable(s), ${bilan.manquees} manquée(s)`
      + `${bilan.interruption ? ` (interrompu : ${bilan.interruption})` : ''}.`);

    const sortie = {
      accountId: null,
      invoices,
      couverture: {
        complete: !bilan.interruption && !bilan.manquees,
        detail: `les tickets de caisse ${NOM}, ${pluriel(bilan.tickets, 'ticket', 'tickets')}`,
      },
    };
    if (bilan.manquees) sortie.manquees = bilan.manquees;
    if (!bilan.tickets) {
      sortie.aucunDocument = `Votre compte ${NOM} a bien été lu : aucun ticket de caisse pour l'instant.`;
    } else {
      const phrases = [`— ${NOM} : ${pluriel(bilan.tickets, 'ticket de caisse lu', 'tickets de caisse lus')}`
        + (bilan.generees ? `, ${pluriel(bilan.generees, 'facture générée à votre nom', 'factures générées à votre nom')}` : '')
        + (bilan.nonFacturables ? `, ${pluriel(bilan.nonFacturables, 'ticket que le site ne permet pas de facturer', 'tickets que le site ne permet pas de facturer')}` : '')
        + '.'];
      if (bilan.interruption === 'temps') phrases.push('La récupération a pris tout le temps permis : la suite viendra au prochain passage.');
      if (bilan.interruption === 'mur') phrases.push('Le site a présenté sa vérification anti-robot en cours de route : la suite viendra au prochain passage.');
      sortie.precision = phrases.join(' ');
    }
    return sortie;
  });
}

module.exports = {
  test,
  fetchInvoices,
  estPageAuthentification,
  identifiantSur,
  remoteIdPour,
  ticketsDeLaReponse,
  dateDuTicket,
  adresseDeLaListe,
  entetesRejouables,
  erreurPageInconnue,
  budgetMs,
  urlDetail,
  URL_HISTORIQUE,
  CHEMIN_LISTE,
  MOTIF_API_LISTE,
  MOTIF_API_DETAIL,
  MOTIF_API_GENERATION,
  SELECTEURS,
  HOTE,
  ouverture,
};
