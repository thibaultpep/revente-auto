// Revente — photos → annonce Vinted / Le Bon Coin au bon prix.
// Appli web installable, sans étape de build. Le travail des agents se fait sur Supabase
// (fonction « analyser ») ; ici on gère les photos, le suivi et la publication assistée.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.119.2';
import { CONFIG } from './config.js';

const sb = createClient(CONFIG.supabaseUrl, CONFIG.supabaseKey, {
  auth: { persistSession: true, autoRefreshToken: true },
});

const VERSION = 'v12';
const CHARGEE_A = new Date().toLocaleTimeString('fr-FR');
const app = document.getElementById('app');

// Diagnostic : toute erreur JavaScript s'affiche en bas de l'écran (utile sur téléphone).
function afficherErreur(texte) {
  let zone = document.getElementById('diag');
  if (!zone) {
    zone = document.createElement('pre');
    zone.id = 'diag';
    document.body.append(zone);
  }
  zone.textContent = `${zone.textContent}${new Date().toLocaleTimeString()} ${texte}\n`.slice(-1500);
}
window.addEventListener('error', (e) => afficherErreur(`Erreur : ${e.message}`));
window.addEventListener('unhandledrejection', (e) => afficherErreur(`Erreur : ${e.reason?.message ?? e.reason}`));
const state = { session: null, autorise: false, annonces: [], canal: null, urls: new Map() };

// ---------- Outils ----------

// Construction de DOM sans innerHTML : les textes de l'IA et des annonces sont toujours insérés comme du texte.
function h(tag, attrs = {}, ...enfants) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const e of enfants.flat()) {
    if (e == null || e === false) continue;
    el.append(e instanceof Node ? e : document.createTextNode(String(e)));
  }
  return el;
}

let toastTimer;
function toast(texte) {
  const t = document.getElementById('toast');
  t.textContent = texte;
  t.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('visible'), 2600);
}

async function copier(texte, quoi = 'Copié') {
  try {
    await navigator.clipboard.writeText(texte ?? '');
    toast(`${quoi} ✓`);
  } catch {
    toast('Copie impossible : appui long sur le texte pour le sélectionner');
  }
}

const euros = (n) => (n == null || Number.isNaN(Number(n)) ? '—' : `${Math.round(Number(n))} €`);

const ETATS = {
  neuf_avec_etiquette: 'Neuf avec étiquette',
  neuf_sans_etiquette: 'Neuf sans étiquette',
  tres_bon_etat: 'Très bon état',
  bon_etat: 'Bon état',
  satisfaisant: 'Satisfaisant',
};

const STATUTS = {
  en_attente: { txt: 'En attente', ton: 'neutre' },
  analyse_produit: { txt: 'Analyse des photos…', ton: 'encours' },
  etude_marche: { txt: 'Étude des prix…', ton: 'encours' },
  decision: { txt: 'Choix du prix…', ton: 'encours' },
  pret: { txt: 'Prête à publier', ton: 'ok' },
  erreur: { txt: 'Erreur', ton: 'ko' },
  publie_vinted: { txt: 'Publiée sur Vinted', ton: 'publie' },
  publie_lbc: { txt: 'Publiée sur Le Bon Coin', ton: 'publie' },
  publie_tout: { txt: 'Publiée partout', ton: 'publie' },
};
const EN_COURS = ['en_attente', 'analyse_produit', 'etude_marche', 'decision'];
const PUBLIE = ['publie_vinted', 'publie_lbc', 'publie_tout'];

// Réduit une photo à 1600 px max en JPEG : envoi plus rapide, analyse moins coûteuse.
// Deux méthodes de décodage ; si aucune ne marche, on garde la photo d'origine.
async function decoder(fichier) {
  try {
    return await createImageBitmap(fichier, { imageOrientation: 'from-image' });
  } catch {
    const url = URL.createObjectURL(fichier);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
}

async function reduirePhoto(fichier, max = 1600) {
  try {
    const src = await decoder(fichier);
    const w = src.naturalWidth ?? src.width, hh = src.naturalHeight ?? src.height;
    const ratio = Math.min(1, max / Math.max(w, hh));
    const c = document.createElement('canvas');
    c.width = Math.round(w * ratio);
    c.height = Math.round(hh * ratio);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    src.close?.();
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
    if (blob && blob.size > 0) return blob;
  } catch (e) {
    console.warn('Réduction impossible, photo d’origine conservée', e);
  }
  if (fichier.size > 10 * 1024 * 1024) throw new Error(`« ${fichier.name} » est trop lourde (plus de 10 Mo)`);
  return fichier;
}

// URLs signées (le stockage des photos est privé), mises en cache 50 min
async function urlsPhotos(chemins) {
  const manquants = chemins.filter((c) => {
    const u = state.urls.get(c);
    return !u || u.expire < Date.now();
  });
  if (manquants.length) {
    const { data } = await sb.storage.from('photos').createSignedUrls(manquants, 3600);
    for (const d of data ?? []) {
      if (d.signedUrl) state.urls.set(d.path, { url: d.signedUrl, expire: Date.now() + 50 * 60_000 });
    }
  }
  return chemins.map((c) => state.urls.get(c)?.url).filter(Boolean);
}

async function lancerAnalyse(id) {
  const { data: { session } } = await sb.auth.getSession();
  const r = await fetch(`${CONFIG.supabaseUrl}/functions/v1/analyser`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: CONFIG.supabaseKey,
      Authorization: `Bearer ${session?.access_token ?? ''}`,
    },
    body: JSON.stringify({ annonce_id: id }),
  });
  const corps = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(corps.erreur ?? `Erreur serveur (${r.status})`);
}

function aller(route) {
  if (location.hash === route) rendre();
  else location.hash = route;
}

// ---------- Écran : connexion ----------

function ecranConnexion() {
  let mode = 'connexion';
  const email = h('input', { type: 'email', autocomplete: 'email', placeholder: 'ton@email.fr', required: true });
  const mdp = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Mot de passe (8 caractères min.)', minlength: 8, required: true });
  const msg = h('p', { class: 'aide' });
  const bouton = h('button', { class: 'btn principal', type: 'submit' }, 'Se connecter');
  const bascule = h('button', { class: 'lien', type: 'button', onclick: () => {
    mode = mode === 'connexion' ? 'creation' : 'connexion';
    bouton.textContent = mode === 'connexion' ? 'Se connecter' : 'Créer mon compte';
    bascule.textContent = mode === 'connexion' ? 'Pas encore de compte ? Créer un compte' : "J'ai déjà un compte";
    mdp.autocomplete = mode === 'connexion' ? 'current-password' : 'new-password';
    msg.textContent = '';
  } }, 'Pas encore de compte ? Créer un compte');

  const form = h('form', { class: 'carte', onsubmit: async (e) => {
    e.preventDefault();
    bouton.disabled = true;
    msg.textContent = '';
    try {
      const args = { email: email.value.trim(), password: mdp.value };
      const { error } = mode === 'connexion' ? await sb.auth.signInWithPassword(args) : await sb.auth.signUp(args);
      if (error) throw error;
      if (mode === 'creation') {
        const { data } = await sb.auth.getSession();
        if (!data.session) msg.textContent = 'Compte créé. Valide le lien reçu par e-mail, puis connecte-toi.';
      }
    } catch (err) {
      msg.textContent = /Invalid login/i.test(err.message) ? 'E-mail ou mot de passe incorrect.' : err.message;
    } finally {
      bouton.disabled = false;
    }
  } }, h('label', {}, 'E-mail', email), h('label', {}, 'Mot de passe', mdp), bouton, msg, bascule);

  app.replaceChildren(
    h('header', { class: 'entete' }, h('h1', {}, 'Revente')),
    h('main', { class: 'page' },
      h('p', { class: 'intro' }, 'Prends ton objet en photo : l’appli rédige l’annonce et trouve le bon prix sur Vinted et Le Bon Coin.'),
      form),
  );
}

// ---------- Écran : liste ----------

async function ecranListe() {
  const liste = h('div', { class: 'liste' }, h('p', { class: 'aide' }, 'Chargement…'));
  app.replaceChildren(
    h('header', { class: 'entete' },
      h('h1', {}, 'Mes annonces'),
      h('button', { class: 'lien', onclick: async () => { await sb.auth.signOut(); } }, 'Déconnexion')),
    h('main', { class: 'page' },
      !state.autorise && h('div', { class: 'alerte' },
        'Ton compte n’est pas encore autorisé à lancer des analyses. Donne cet identifiant à Claude pour l’activer : ',
        h('code', {}, state.session.user.id)),
      liste),
    h('button', { class: 'fab', onclick: () => aller('#/nouveau'), 'aria-label': 'Nouvel objet' }, '+ Nouvel objet'),
  );

  const { data, error } = await sb.from('annonces').select('*').order('created_at', { ascending: false }).limit(100);
  if (error) {
    liste.replaceChildren(h('p', { class: 'alerte' }, `Impossible de charger : ${error.message}`));
    return;
  }
  state.annonces = data;
  if (!data.length) {
    liste.replaceChildren(h('div', { class: 'vide' },
      h('p', {}, 'Aucune annonce pour l’instant.'),
      h('p', { class: 'aide' }, 'Appuie sur « + Nouvel objet » pour commencer.')));
    return;
  }
  const premieres = await urlsPhotos(data.map((a) => a.photos?.[0]).filter(Boolean));
  const parChemin = new Map(data.map((a) => [a.photos?.[0], null]));
  [...parChemin.keys()].filter(Boolean).forEach((c, i) => parChemin.set(c, premieres[i]));

  liste.replaceChildren(...data.map((a) => {
    const st = STATUTS[a.statut] ?? STATUTS.en_attente;
    const prix = a.decision?.vinted?.prix_affiche ?? a.decision?.lbc?.prix_affiche;
    const img = parChemin.get(a.photos?.[0]);
    return h('button', { class: 'ligne', onclick: () => aller(`#/a/${a.id}`) },
      img ? h('img', { src: img, alt: '', loading: 'lazy' }) : h('div', { class: 'vignette-vide' }),
      h('div', { class: 'ligne-txt' },
        h('strong', {}, a.produit?.titre_vinted ?? a.produit?.titre_lbc ?? a.note ?? 'Objet en cours d’analyse'),
        h('span', { class: `badge ${st.ton}` }, st.txt)),
      h('span', { class: 'ligne-prix' }, prix != null ? euros(prix) : ''));
  }));
}

// ---------- Écran : nouvel objet ----------

function ecranNouveau() {
  const photos = []; // { blob, url }
  const grille = h('div', { class: 'grille' });
  const note = h('textarea', { rows: 2, placeholder: 'Facultatif : taille, nb de fois porté, prix neuf, défaut… (ex. « porté 1 fois »)' });
  const envoyer = h('button', { class: 'btn principal', disabled: true }, 'Analyser');
  const progression = h('p', { class: 'aide' });

  const rafraichir = () => {
    grille.replaceChildren(...photos.map((p, i) => h('div', { class: 'vignette' },
      h('img', { src: p.url, alt: `Photo ${i + 1}` }),
      h('button', { class: 'suppr', 'aria-label': 'Retirer la photo', onclick: () => {
        URL.revokeObjectURL(p.url);
        photos.splice(i, 1);
        rafraichir();
      } }, '×'))));
    envoyer.disabled = photos.length === 0;
    envoyer.textContent = photos.length ? `Analyser (${photos.length} photo${photos.length > 1 ? 's' : ''})` : 'Analyser';
  };

  const ajouter = async (input) => {
    const fichiers = [...(input.files ?? [])];
    progression.textContent = `${fichiers.length} photo(s) reçue(s)…`;
    input.value = '';
    if (!fichiers.length) {
      progression.textContent = 'Aucune photo reçue du sélecteur. Réessaie, ou utilise l’autre bouton.';
      return;
    }
    const aTraiter = fichiers.slice(0, 6 - photos.length);
    const erreurs = [];
    for (const [i, f] of aTraiter.entries()) {
      progression.textContent = `Lecture des photos (${i + 1}/${aTraiter.length})…`;
      try {
        const blob = await reduirePhoto(f);
        photos.push({ blob, url: URL.createObjectURL(blob) });
      } catch (e) {
        erreurs.push(e.message);
        afficherErreur(`Photo ${i + 1} (${f.type || 'type inconnu'}, ${Math.round(f.size / 1024)} Ko) : ${e.message}`);
      }
      rafraichir();
    }
    progression.textContent = erreurs.length ? `Photo ignorée : ${erreurs.join(' · ')}` : '';
    if (fichiers.length > aTraiter.length) toast('6 photos maximum');
  };

  // Les champs fichier sont DANS les boutons (balise label) : le toucher ouvre le sélecteur
  // nativement, sans clic simulé. On écoute « change » et « input » (selon les navigateurs).
  const surSelection = (e) => { if (e.target.files?.length) ajouter(e.target); };
  const camera = h('input', { type: 'file', accept: 'image/*', capture: 'environment', class: 'cache', onchange: surSelection, oninput: surSelection });
  const galerie = h('input', { type: 'file', accept: 'image/*', multiple: true, class: 'cache', onchange: surSelection, oninput: surSelection });

  envoyer.addEventListener('click', async () => {
    if (!state.autorise) {
      toast('Compte pas encore autorisé');
      return;
    }
    envoyer.disabled = true;
    try {
      const id = crypto.randomUUID();
      const uid = state.session.user.id;
      progression.textContent = 'Création de l’annonce…';
      const { error: e1 } = await sb.from('annonces').insert({ id, note: note.value.trim() || null });
      if (e1) throw e1;
      const chemins = [];
      for (const [i, p] of photos.entries()) {
        progression.textContent = `Envoi des photos (${i + 1}/${photos.length})…`;
        const chemin = `${uid}/${id}/${i + 1}.jpg`;
        const type = p.blob.type || 'image/jpeg';
        const { error } = await sb.storage.from('photos').upload(chemin, p.blob, { contentType: type, upsert: true });
        if (error) throw error;
        chemins.push(chemin);
      }
      const { error: e2 } = await sb.from('annonces').update({ photos: chemins }).eq('id', id);
      if (e2) throw e2;
      progression.textContent = 'Lancement des agents…';
      await lancerAnalyse(id);
      photos.forEach((p) => URL.revokeObjectURL(p.url));
      aller(`#/a/${id}`);
    } catch (err) {
      progression.textContent = '';
      toast(`Échec : ${err.message}`);
      envoyer.disabled = false;
    }
  });

  app.replaceChildren(
    h('header', { class: 'entete' },
      h('button', { class: 'retour', onclick: () => aller('#/'), 'aria-label': 'Retour' }, '←'),
      h('h1', {}, 'Nouvel objet')),
    h('main', { class: 'page' },
      h('p', { class: 'aide' }, `3 à 6 photos : vue d’ensemble, étiquette ou marque, défauts éventuels. (${VERSION}, page chargée à ${CHARGEE_A})`),
      h('div', { class: 'rangee' },
        h('label', { class: 'btn' }, '📷 Prendre une photo', camera),
        h('label', { class: 'btn' }, '🖼️ Galerie', galerie)),
      grille,
      h('label', {}, 'Note pour les agents', note),
      envoyer, progression),
  );
  rafraichir();
}

// ---------- Écran : détail d'une annonce ----------

async function ecranDetail(id) {
  const zone = h('main', { class: 'page' }, h('p', { class: 'aide' }, 'Chargement…'));
  app.replaceChildren(
    h('header', { class: 'entete' },
      h('button', { class: 'retour', onclick: () => aller('#/'), 'aria-label': 'Retour' }, '←'),
      h('h1', {}, 'Annonce')),
    zone);

  const { data: a, error } = await sb.from('annonces').select('*').eq('id', id).maybeSingle();
  if (error || !a) {
    zone.replaceChildren(h('p', { class: 'alerte' }, 'Annonce introuvable.'));
    return;
  }

  // Suivi en temps réel de l'avancement des agents
  state.canal?.unsubscribe();
  state.canal = sb.channel(`annonce-${id}`)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'annonces', filter: `id=eq.${id}` },
      // le message temps réel omet les gros champs inchangés : on relit la ligne complète
      () => relire())
    .subscribe();

  // Filet de sécurité : le temps réel peut se couper quand l'appli passe en arrière-plan.
  // On relit au retour sur l'appli, et toutes les 5 s tant que les agents travaillent.
  let dernierStatut = a.statut, dernierMaj = a.updated_at;
  async function relire() {
    if (location.hash !== `#/a/${id}`) return;
    const { data } = await sb.from('annonces').select('*').eq('id', id).maybeSingle();
    if (data && (data.updated_at !== dernierMaj || data.statut !== dernierStatut)) {
      dernierStatut = data.statut;
      dernierMaj = data.updated_at;
      afficher(data);
    }
  }
  clearInterval(state.sondage);
  state.sondage = setInterval(() => {
    if (location.hash !== `#/a/${id}`) return clearInterval(state.sondage);
    if (EN_COURS.includes(dernierStatut)) relire();
  }, 5000);
  document.onvisibilitychange = () => { if (document.visibilityState === 'visible') relire(); };

  // onglet par défaut : la plateforme conseillée par le team lead
  let plateforme = a.decision?.plateforme_conseillee === 'lbc' || a.produit?.adapte_vinted === false ? 'lbc' : 'vinted';
  const urls = await urlsPhotos(a.photos ?? []);

  async function enregistrer(champs) {
    const { error: e } = await sb.from('annonces').update(champs).eq('id', id);
    if (e) toast(`Non enregistré : ${e.message}`);
  }

  function afficher(a) {
    dernierStatut = a.statut;
    dernierMaj = a.updated_at;
    const st = STATUTS[a.statut] ?? STATUTS.en_attente;
    const bloc = [];

    bloc.push(h('div', { class: 'galerie' }, urls.map((u, i) => h('img', { src: u, alt: `Photo ${i + 1}` }))));
    bloc.push(h('span', { class: `badge ${st.ton}` }, st.txt));

    if (EN_COURS.includes(a.statut)) {
      const etapes = [
        ['analyse_produit', 'Agent produit : lecture des photos'],
        ['etude_marche', 'Agents Vinted et Le Bon Coin : annonces comparables'],
        ['decision', 'Team lead : choix du prix'],
      ];
      const idx = Math.max(0, etapes.findIndex(([s]) => s === a.statut));
      bloc.push(h('ol', { class: 'etapes' }, etapes.map(([, txt], i) =>
        h('li', { class: i < idx ? 'fait' : i === idx ? 'actif' : '' }, txt))));
      bloc.push(h('p', { class: 'aide' }, 'Compte 30 s à 2 min. Tu peux fermer l’appli, l’analyse continue.'));
    }

    if (a.statut === 'erreur') {
      bloc.push(h('div', { class: 'alerte' }, a.erreur ?? 'Erreur inconnue'));
      bloc.push(boutonRelancer(a, true));
    }

    const p = a.produit, d = a.decision;
    if (p && d && !EN_COURS.includes(a.statut)) {
      const marche = plateforme === 'vinted' ? a.marche_vinted : a.marche_lbc;
      const prix = { ...(d[plateforme] ?? {}) };
      // garde-fou si l'IA a mal nommé le champ : plancher = 85 % du prix affiché
      if (prix.prix_plancher == null && prix.prix_affiche != null) prix.prix_plancher = Math.round(prix.prix_affiche * 0.85);
      const cleTitre = `titre_${plateforme}`, cleDesc = `description_${plateforme}`;

      // Modèle inconnu : le prix n'est qu'un ordre de grandeur, on demande le modèle en priorité
      if (!p.modele) bloc.push(carteModele(a));

      bloc.push(h('div', { class: 'onglets', role: 'tablist' },
        ['vinted', 'lbc'].map((pl) => h('button', {
          class: pl === plateforme ? 'actif' : '', role: 'tab', 'aria-selected': String(pl === plateforme),
          onclick: () => { plateforme = pl; afficher(a); },
        }, pl === 'vinted' ? 'Vinted' : 'Le Bon Coin'))));

      if (plateforme === 'vinted' && p.adapte_vinted === false) {
        bloc.push(h('p', { class: 'alerte' }, 'L’agent produit juge cet objet peu adapté à Vinted : vise plutôt Le Bon Coin.'));
      }

      // Prix
      const prixAff = h('input', { type: 'number', inputmode: 'numeric', min: 0, value: prix.prix_affiche ?? '', class: 'prix',
        onchange: (e) => {
          const nd = structuredClone(d);
          nd[plateforme] = { ...(nd[plateforme] ?? {}), prix_affiche: Number(e.target.value) || null };
          enregistrer({ decision: nd });
        } });
      const confiance = Math.round((d.confiance ?? 0) * 100);
      bloc.push(h('section', { class: 'carte' },
        h('div', { class: 'prix-ligne' },
          h('label', { class: 'prix-label' }, 'Prix affiché', h('span', { class: 'prix-champ' }, prixAff, '€')),
          h('div', { class: 'plancher' }, 'Plancher', h('strong', {}, euros(prix.prix_plancher)))),
        h('p', { class: 'aide' }, `Accepte les offres jusqu’au plancher. Confiance ${confiance} % · ${d.nb_comparables ?? '?'} comparables · conseillé : ${
          { vinted: 'Vinted', lbc: 'Le Bon Coin', les_deux: 'les deux' }[d.plateforme_conseillee] ?? '—'}`),
        d.justification && h('p', {}, d.justification),
        [...(d.alertes ?? []), ...(p.questions ?? [])].length > 0 && h('ul', { class: 'avertissements' },
          [...(d.alertes ?? []), ...(p.questions ?? [])].map((t) => h('li', {}, t)))));

      // Titre + description éditables
      const titre = h('input', { type: 'text', maxlength: 80, value: p[cleTitre] ?? '',
        onchange: (e) => enregistrer({ produit: { ...p, [cleTitre]: e.target.value } }) });
      const desc = h('textarea', { rows: 7,
        onchange: (e) => enregistrer({ produit: { ...p, [cleDesc]: e.target.value } }) });
      desc.value = p[cleDesc] ?? '';
      bloc.push(h('section', { class: 'carte' },
        h('div', { class: 'champ-titre' }, h('span', {}, 'Titre'), h('button', { class: 'lien', onclick: () => copier(titre.value, 'Titre copié') }, 'Copier')),
        titre,
        h('div', { class: 'champ-titre' }, h('span', {}, 'Description'), h('button', { class: 'lien', onclick: () => copier(desc.value, 'Description copiée') }, 'Copier')),
        desc,
        h('dl', { class: 'infos' },
          infos('État', ETATS[p.etat] ?? p.etat),
          infos('Catégorie', plateforme === 'vinted' ? p.categorie_vinted : p.categorie_lbc),
          infos('Marque', p.marque), infos('Modèle', p.modele), infos('Taille', p.taille), infos('Couleur', p.couleur),
          infos('Défauts', (p.defauts ?? []).join(', ') || 'Aucun visible'))));

      // Publication assistée
      bloc.push(h('section', { class: 'carte publier' },
        h('h2', {}, `Publier sur ${plateforme === 'vinted' ? 'Vinted' : 'Le Bon Coin'}`),
        h('ol', { class: 'aide' },
          h('li', {}, '« Préparer » enregistre les photos sur ton téléphone et copie le titre + la description.'),
          h('li', {}, `Ouvre ${plateforme === 'vinted' ? 'Vinted' : 'Le Bon Coin'}, ajoute les photos (dossier Téléchargements), colle le texte, mets le prix.`)),
        h('button', { class: 'btn principal', onclick: () => preparer(urls, titre.value, desc.value) }, '📥 Préparer (photos + texte)'),
        h('button', { class: 'btn', onclick: () => copier(`${titre.value}\n\n${desc.value}`, 'Texte copié') }, 'Recopier le texte'),
        h('a', { class: 'btn', href: plateforme === 'vinted' ? 'https://www.vinted.fr/items/new' : 'https://www.leboncoin.fr/deposer-une-annonce',
          target: '_blank', rel: 'noopener' }, `Ouvrir ${plateforme === 'vinted' ? 'Vinted' : 'Le Bon Coin'}`),
        h('button', { class: 'btn', onclick: () => marquerPublie(a, plateforme) },
          estPublie(a.statut, plateforme) ? '✓ Publiée ici' : 'Marquer comme publiée ici')));

      // Comparables
      if (marche?.erreur) {
        bloc.push(h('p', { class: 'alerte' }, `Recherche ${plateforme === 'vinted' ? 'Vinted' : 'Le Bon Coin'} en échec : ${marche.erreur}`));
      } else if (marche?.global) {
        const g = marche.global;
        bloc.push(h('section', { class: 'carte' },
          h('h2', {}, `Le marché (${g.nb} annonce${g.nb > 1 ? 's' : ''} comparable${g.nb > 1 ? 's' : ''})`),
          g.nb ? h('p', {}, `Min ${euros(g.min)} · médiane ${euros(g.mediane)} · max ${euros(g.max)}`)
            : h('p', { class: 'aide' }, 'Aucune annonce comparable trouvée.'),
          h('p', { class: 'aide' }, `Recherche : « ${marche.requete} »`),
          h('ul', { class: 'comparables' }, (marche.exemples ?? []).map((c) => h('li', {},
            h('a', { href: c.url, target: '_blank', rel: 'noopener' }, c.titre),
            h('span', {}, `${euros(c.prix)}${c.etat ? ` · ${c.etat}` : ''}${c.vendu ? ' · vendu' : ''}${c.modele_exact ? ' · même modèle' : ''}`))))));
      }

      bloc.push(formulaireCorrection(a));
    }

    bloc.push(h('button', { class: 'btn danger', onclick: () => supprimer(a) }, 'Supprimer l’annonce'));
    zone.replaceChildren(...bloc);
  }

  function infos(cle, val) {
    return val ? [h('dt', {}, cle), h('dd', {}, val)] : [];
  }

  function boutonRelancer(a, toutRefaire) {
    return h('button', { class: 'btn principal', onclick: async () => {
      // On garde le modèle que l'utilisateur a confirmé : l'IA ne doit pas le remplacer
      if (toutRefaire) {
        const p = a.produit;
        await enregistrer({ produit: p?.modele_confirme
          ? { _a_refaire: true, modele_confirme: p.modele_confirme, marque_confirmee: p.marque_confirmee ?? p.marque ?? null }
          : null });
      }
      try {
        await lancerAnalyse(a.id);
        toast('Analyse relancée'); setTimeout(relire, 1500);
      } catch (e) {
        toast(e.message);
      }
    } }, toutRefaire ? 'Relire les photos (tout refaire)' : 'Relancer l’étude de prix');
  }

  // Choix du modèle : un toucher sur un candidat (ou saisie libre) relance l'étude de prix
  function carteModele(a) {
    const p = a.produit;
    const saisie = h('input', { type: 'text', placeholder: 'Ex. LSX II, Q150… (souvent sur l’étiquette au dos)' });
    const valider = async (modele) => {
      modele = (modele ?? '').trim();
      if (!modele) return toast('Indique un modèle');
      // si l'utilisateur a tapé la marque dans le modèle (« KEF Coda W »), on ne la répète pas
      if (p.marque && modele.toLowerCase().startsWith(p.marque.toLowerCase() + ' ')) modele = modele.slice(p.marque.length + 1).trim();
      const marque = p.marque ? `${p.marque} ` : '';
      const np = {
        ...p,
        modele,
        modele_confirme: modele,
        marque_confirmee: p.marque ?? null,
        modeles_possibles: [],
        requete_recherche: `${marque}${modele}`.trim(),
        requete_recherche_large: `${marque}${modele.split(' ')[0]}`.trim(),
      };
      await enregistrer({ produit: np });
      try { await lancerAnalyse(a.id); toast(`Étude de prix relancée pour ${modele}`); setTimeout(relire, 1500); } catch (e) { toast(e.message); }
    };
    return h('section', { class: 'carte modele' },
      h('h2', {}, 'Quel modèle exactement ?'),
      h('p', { class: 'aide' }, 'Sans le modèle, le prix n’est qu’un ordre de grandeur. Choisis ou saisis-le, l’étude de prix se relance.'),
      (p.modeles_possibles ?? []).length > 0 && h('div', { class: 'puces' },
        p.modeles_possibles.map((m) => h('button', { class: 'puce', onclick: () => valider(m) }, m))),
      h('div', { class: 'saisie-modele' }, saisie, h('button', { class: 'btn principal', onclick: () => valider(saisie.value) }, 'OK')));
  }

  // L'utilisateur corrige ce que l'agent produit a mal lu ; on relance seulement l'étude de prix.
  function formulaireCorrection(a) {
    const p = a.produit;
    const champs = {
      marque: h('input', { value: p.marque ?? '' }),
      modele: h('input', { value: p.modele ?? '' }),
      taille: h('input', { value: p.taille ?? '' }),
      requete_recherche: h('input', { value: p.requete_recherche ?? '' }),
      requete_recherche_large: h('input', { value: p.requete_recherche_large ?? '' }),
    };
    const etat = h('select', {}, Object.entries(ETATS).map(([k, v]) => h('option', { value: k, selected: p.etat === k }, v)));
    return h('details', { class: 'carte' },
      h('summary', {}, 'L’agent s’est trompé ? Corriger et relancer'),
      h('label', {}, 'Marque', champs.marque),
      h('label', {}, 'Modèle', champs.modele),
      h('label', {}, 'Taille', champs.taille),
      h('label', {}, 'État', etat),
      h('label', {}, 'Recherche précise', champs.requete_recherche),
      h('label', {}, 'Recherche large', champs.requete_recherche_large),
      h('div', { class: 'rangee' },
        h('button', { class: 'btn principal', onclick: async () => {
          const np = { ...p, etat: etat.value };
          for (const [k, el] of Object.entries(champs)) np[k] = el.value.trim() || null;
          if (np.modele && np.modele !== p.modele) {
            np.modele_confirme = np.modele; np.marque_confirmee = np.marque; np.modeles_possibles = [];
            // si l'utilisateur n'a pas touché aux recherches, on les recale sur le nouveau modèle
            if (np.requete_recherche === p.requete_recherche) np.requete_recherche = [np.marque, np.modele].filter(Boolean).join(' ');
            if (np.requete_recherche_large === p.requete_recherche_large) np.requete_recherche_large = [np.marque, np.modele.split(' ')[0]].filter(Boolean).join(' ');
          }
          await enregistrer({ produit: np });
          try { await lancerAnalyse(a.id); toast('Nouvelle étude de prix lancée'); setTimeout(relire, 1500); } catch (e) { toast(e.message); }
        } }, 'Relancer l’étude de prix'),
        boutonRelancer(a, true)));
  }

  afficher(a);
}

function estPublie(statut, plateforme) {
  return statut === 'publie_tout' || statut === `publie_${plateforme}`;
}

async function marquerPublie(a, plateforme) {
  const autre = plateforme === 'vinted' ? 'lbc' : 'vinted';
  let statut;
  if (estPublie(a.statut, plateforme)) statut = a.statut === 'publie_tout' ? `publie_${autre}` : 'pret';
  else statut = estPublie(a.statut, autre) ? 'publie_tout' : `publie_${plateforme}`;
  const { error } = await sb.from('annonces').update({ statut }).eq('id', a.id);
  if (error) return toast(error.message);
  toast(statut === 'pret' ? 'Marquée comme non publiée' : 'C’est noté ✓');
  rendre(); // au cas où le temps réel tarde
}

// Vinted et Le Bon Coin n'acceptent pas les photos partagées depuis une autre appli :
// on les enregistre dans les Téléchargements du téléphone et on copie le texte.
async function preparer(urls, titre, desc) {
  try {
    await navigator.clipboard.writeText(`${titre}\n\n${desc}`).catch(() => {});
    const base = (titre || 'annonce').toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    for (const [i, u] of urls.entries()) {
      const blob = await (await fetch(u)).blob();
      const lien = document.createElement('a');
      lien.href = URL.createObjectURL(blob);
      lien.download = `${base}-${i + 1}.jpg`;
      document.body.append(lien);
      lien.click();
      lien.remove();
      setTimeout(() => URL.revokeObjectURL(lien.href), 10_000);
      await new Promise((r) => setTimeout(r, 400)); // Chrome bloque les téléchargements trop rapprochés
    }
    toast(`${urls.length} photo${urls.length > 1 ? 's' : ''} enregistrée${urls.length > 1 ? 's' : ''} + texte copié ✓`);
  } catch (e) {
    toast(`Échec : ${e.message}`);
  }
}

async function supprimer(a) {
  if (!confirm('Supprimer cette annonce et ses photos ?')) return;
  if (a.photos?.length) await sb.storage.from('photos').remove(a.photos);
  const { error } = await sb.from('annonces').delete().eq('id', a.id);
  if (error) return toast(error.message);
  toast('Annonce supprimée');
  aller('#/');
}

// ---------- Navigation ----------

async function rendre() {
  if (!state.session) return ecranConnexion();
  const route = location.hash || '#/';
  if (!route.startsWith('#/a/')) {
    state.canal?.unsubscribe();
    state.canal = null;
  }
  if (route === '#/nouveau') return ecranNouveau();
  if (route.startsWith('#/a/')) return ecranDetail(route.slice(4));
  return ecranListe();
}

async function verifierAutorisation() {
  if (!state.session) return (state.autorise = false);
  const { data } = await sb.from('autorises').select('user_id').eq('user_id', state.session.user.id).maybeSingle();
  state.autorise = !!data;
}

window.addEventListener('hashchange', rendre);

// Supabase renvoie « SIGNED_IN » à chaque fois que l'onglet redevient visible (par exemple au
// retour de la galerie photo). On ne redessine l'écran que si l'utilisateur a vraiment changé,
// sinon on effacerait les photos en cours de sélection.
let premierRendu = true;
sb.auth.onAuthStateChange((evt, session) => {
  const avant = state.session?.user?.id;
  state.session = session;
  if (!premierRendu && avant === session?.user?.id) return;
  premierRendu = false;
  // différé : les appels Supabase faits directement dans ce rappel peuvent se bloquer
  setTimeout(async () => {
    await verifierAutorisation();
    rendre();
  }, 0);
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
