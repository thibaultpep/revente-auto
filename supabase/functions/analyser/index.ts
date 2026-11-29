// Chaîne d'agents « revente-auto »
// 1. Agent produit      : analyse les photos, rédige titres + descriptions
// 2. Agent Vinted       : annonces comparables Vinted -> stats de prix
// 3. Agent Le Bon Coin  : annonces comparables LBC    -> stats de prix   (2 et 3 en parallèle)
// 4. Team lead          : fixe prix affiché + prix plancher par plateforme
//
// Les scrapers Apify sont lancés en asynchrone : Apify rappelle cette fonction (webhook)
// quand les résultats sont prêts. Chaque étape tient ainsi sous la limite de 150 s.
//
// Points d'entrée (POST) :
//   {annonce_id}         + JWT utilisateur  -> lance l'analyse d'une annonce (contrôle par RLS)
//   ?r=<id>&t=<jeton>                       -> retour d'Apify
//
// Secrets requis : GEMINI_API_KEY, APIFY_TOKEN
// Optionnels     : GEMINI_MODELES_VISION, GEMINI_MODELES_RAPIDES (listes séparées par des virgules), VINTED_ACTOR, LBC_ACTOR
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const APIFY_TOKEN = Deno.env.get("APIFY_TOKEN") ?? "";
const VINTED_ACTOR = Deno.env.get("VINTED_ACTOR") ?? "ninhothedev~vinted-scraper";
const LBC_ACTOR = Deno.env.get("LBC_ACTOR") ?? "clearpath~leboncoin-api";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const MIN_COMPARABLES = 5;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Table = "annonces" | "essais";
type Plateforme = "vinted" | "lbc";

// ---------- Utilitaires ----------

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

type Part = { text: string } | { inline_data: { mime_type: string; data: string } };

// Modèles gratuits : le premier de la liste est essayé d'abord, le suivant prend le relais
// en cas de surcharge (429/503), de délai dépassé ou de modèle retiré (404).
const MODELES_VISION = (Deno.env.get("GEMINI_MODELES_VISION") ?? "gemini-3.8-flash,gemini-3.5-flash-lite").split(",");
const MODELES_RAPIDES = (Deno.env.get("GEMINI_MODELES_RAPIDES") ?? "gemini-3.5-flash-lite,gemini-3.8-flash").split(",");

async function appelGemini(modele: string, parts: Part[], etape: string, poussee = false): Promise<{ ok: boolean; reessayable: boolean; data?: any; erreur?: string }> {
  const debut = Date.now();
  const generationConfig: Record<string, unknown> = { responseMimeType: "application/json", temperature: 0.2 };
  // Identification du produit : réflexion poussée (gratuite, juste plus lente). Le reste : réflexion courte.
  if (modele.includes("3.8-flash")) generationConfig.thinkingConfig = { thinkingLevel: poussee ? "high" : "low" };
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modele}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
      signal: AbortSignal.timeout(poussee ? 70_000 : 40_000),
    });
    console.log(`[${etape}] ${modele} ${res.status} en ${Date.now() - debut} ms`);
    if (!res.ok) {
      const texte = (await res.text()).slice(0, 300);
      return { ok: false, reessayable: [404, 429, 500, 503].includes(res.status), erreur: `${modele} ${res.status}: ${texte}` };
    }
    return { ok: true, reessayable: false, data: await res.json() };
  } catch (e) {
    console.log(`[${etape}] ${modele} échec après ${Date.now() - debut} ms : ${msg(e)}`);
    return { ok: false, reessayable: true, erreur: `${modele} : ${msg(e)}` };
  }
}

async function gemini(parts: Part[], etape: string, modeles = MODELES_RAPIDES, poussee = false): Promise<any> {
  const erreurs: string[] = [];
  for (const modele of modeles) {
    const r = await appelGemini(modele.trim(), parts, etape, poussee);
    if (!r.ok) {
      erreurs.push(r.erreur ?? "?");
      if (r.reessayable) continue;
      break;
    }
    const txt = r.data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
    try {
      return JSON.parse(txt.replace(/^```json\s*|```$/g, "").trim());
    } catch {
      erreurs.push(`${modele} : réponse illisible`);
    }
  }
  throw new Error(`Gemini indisponible (${etape}) : ${erreurs.join(" | ")}`);
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return Math.round((sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)) * 100) / 100;
}

function stats(prix: number[]) {
  const s = prix.filter((p) => p > 0).sort((a, b) => a - b);
  return {
    nb: s.length,
    min: s[0] ?? null,
    p25: s.length ? quantile(s, 0.25) : null,
    mediane: s.length ? quantile(s, 0.5) : null,
    p75: s.length ? quantile(s, 0.75) : null,
    max: s[s.length - 1] ?? null,
  };
}

// ---------- Agent 1 : produit ----------

const ETATS = ["neuf_avec_etiquette", "neuf_sans_etiquette", "tres_bon_etat", "bon_etat", "satisfaisant"];

async function agentProduit(photos: Part[], note: string | null) {
  return gemini([
    ...photos,
    {
      text: `Tu es un expert de la revente d'occasion en France (Vinted, Le Bon Coin).
Analyse ces photos d'un objet à vendre.${note ? `\nNote du vendeur (prioritaire sur les photos) : « ${note} »` : ""}

Règles :
- N'invente rien. Si une info (taille, modèle exact, matière) n'est pas lisible, mets null et ajoute une question dans "questions".
- Décris honnêtement les défauts visibles.
- Le MODÈLE exact fait le prix (une enceinte KEF vaut 50 € ou 1 500 € selon le modèle). Identifie-le en 3 temps, dans cet ordre :
  1. "indices_visuels" : décris objectivement ce que tu vois de distinctif (textes et logos lisibles, forme, texture et finition du boîtier, rainures, matières, boutons et leur position, connectique, coloris exact), SANS nommer de modèle.
  2. "gamme_envisagee" : liste les produits de la marque (ou des marques plausibles) du même type, toutes époques et séries confondues, y compris les séries limitées, collaborations et modèles moins connus. Ne te limite pas aux modèles les plus célèbres.
  3. Compare chaque candidat aux indices et explique dans "raisonnement_modele" lequel colle et pourquoi les autres sont écartés (un seul indice contradictoire suffit à écarter un modèle).
- Méfie-toi du réflexe « modèle le plus connu de la marque dans cette couleur » : c'est l'erreur la plus fréquente.
- Si tu n'es pas certain du modèle : mets "modele": null, donne jusqu'à 3 candidats crédibles dans "modeles_possibles" (du plus probable au moins probable), et ajoute dans "questions" une demande de photo précise (ex « Photographie l'étiquette au dos de l'enceinte »).
- Les requêtes de recherche servent à trouver des annonces comparables : courtes (2 à 5 mots), marque + modèle (ou meilleur candidat) + type, sans adjectifs ni quantités (pas de « deux », « lot », « paire de »).

Réponds UNIQUEMENT en JSON, champs dans cet ordre :
{
  "indices_visuels": string[],
  "gamme_envisagee": string[],
  "raisonnement_modele": string,         // 2 à 4 phrases
  "type_objet": string,
  "marque": string|null,
  "modele": string|null,
  "modeles_possibles": string[],         // candidats si le modèle n'est pas certain, sinon []
  "categorie_vinted": string|null,       // ex "Femmes > Vêtements > Manteaux", null si l'objet ne va pas sur Vinted
  "categorie_lbc": string,               // ex "Mode", "Électroménager", "Consoles"
  "taille": string|null,
  "couleur": string|null,
  "matiere": string|null,
  "etat": one of ${JSON.stringify(ETATS)},
  "defauts": string[],
  "adapte_vinted": boolean,              // Vinted = mode, maison, déco, jeux, high-tech et audio expédiables en colis (< 30 kg). false seulement si encombrant ou très lourd
  "titre_vinted": string,                // max 60 caractères
  "titre_lbc": string,                   // max 60 caractères
  "description_vinted": string,          // ton naturel, 3-6 lignes, mots-clés utiles, état, dimensions/taille
  "description_lbc": string,             // idem, + remise en main propre possible
  "requete_recherche": string,
  "requete_recherche_large": string,     // version plus générique si la 1re donne peu de résultats
  "mots_exclus": string[],               // ex ["coque","lot"] pour éviter les faux comparables
  "confiance": number,                   // 0 à 1 sur l'identification
  "questions": string[]
}`,
    },
  ], "produit", MODELES_VISION, true);
}

// ---------- Agents 2 & 3 : marché (asynchrone via Apify) ----------

type Comparable = { id: string; titre: string; prix: number; etat: string | null; url: string; vendu?: boolean; favoris?: number; modele_exact?: boolean };

function entreeApify(plateforme: Plateforme, requete: string, produit: any) {
  if (plateforme === "vinted") return { searchQueries: [requete], country: "fr", maxItemsPerSearch: 40, maxItems: 40 };
  return {
    searchQuery: requete,
    adLimit: 30,
    sortBy: "relevance",
    seller_type: "private",
    excludeKeywords: (produit.mots_exclus ?? []).join(", "),
  };
}

function normaliser(plateforme: Plateforme, items: any[], produit: any): Comparable[] {
  const exclus = (produit.mots_exclus ?? []).map((m: string) => m.toLowerCase());
  const liste = plateforme === "vinted"
    ? items.map((i: any): Comparable => ({
      id: String(i.id),
      titre: i.title ?? "",
      prix: Number(i.price_eur ?? i.price ?? 0),
      etat: i.status ?? i.condition ?? null,
      url: i.url ?? "",
      vendu: i.availability === "sold",
      favoris: i.favourite_count ?? undefined,
    }))
    : items.map((i: any): Comparable => ({
      id: String(i.list_id ?? i.id),
      titre: i.subject ?? i.title ?? "",
      prix: Number(i.price_euros ?? (Array.isArray(i.price) ? i.price[0] : i.price) ?? 0),
      etat: i.condition ?? null,
      url: i.url ?? "",
    }));
  return liste.filter((c) => c.prix > 0 && !exclus.some((m: string) => c.titre.toLowerCase().includes(m)));
}

// Filtre par IA : ne garder que les annonces vraiment comparables
async function filtrerComparables(produit: any, liste: Comparable[], plateforme: Plateforme): Promise<Comparable[]> {
  if (liste.length === 0) return [];
  const resume = liste.map((c) => ({ id: c.id, titre: c.titre, prix: c.prix, etat: c.etat }));
  const r = await gemini([{
    text: `Objet à vendre : ${JSON.stringify({ type: produit.type_objet, marque: produit.marque, modele: produit.modele, taille: produit.taille })}
Voici des annonces ${plateforme === "vinted" ? "Vinted" : "Le Bon Coin"}.
Garde celles qui sont de vrais comparables pour fixer un prix : même marque ET même type d'objet, même gamme de prix neuf.
- Une annonce qui ne précise pas le modèle (ex « Casquette Ciele ») est GARDÉE si marque et type correspondent.
- Exclus : autre marque, autre type d'objet, lots, accessoires seuls, pièces détachées, contrefaçons évidentes, annonces enfant si l'objet est adulte (et inversement).
Dans "ids_modele_exact", liste en plus celles qui citent clairement le même modèle.
Annonces : ${JSON.stringify(resume)}
Réponds en JSON : {"ids": string[], "ids_modele_exact": string[]}`,
  }], `filtre-${plateforme}`);
  const ids = new Set<string>((r?.ids ?? []).map(String));
  const exacts = new Set<string>((r?.ids_modele_exact ?? []).map(String));
  return liste.filter((c) => ids.has(c.id) || exacts.has(c.id)).map((c) => ({ ...c, modele_exact: exacts.has(c.id) }));
}

function synthese(comparables: Comparable[], requete: string) {
  const parEtat: Record<string, ReturnType<typeof stats>> = {};
  const etats = [...new Set(comparables.map((c) => c.etat ?? "inconnu"))];
  for (const e of etats) parEtat[e] = stats(comparables.filter((c) => (c.etat ?? "inconnu") === e).map((c) => c.prix));
  const vendus = comparables.filter((c) => c.vendu);
  const exacts = comparables.filter((c) => c.modele_exact);
  return {
    requete,
    global: stats(comparables.map((c) => c.prix)),
    modele_exact: exacts.length ? stats(exacts.map((c) => c.prix)) : null,
    par_etat: parEtat,
    vendus: vendus.length ? stats(vendus.map((c) => c.prix)) : null,
    exemples: [...comparables].sort((a, b) => a.prix - b.prix).slice(0, 12),
  };
}

// Lance un run Apify ; Apify rappellera ?r=<id>&t=<jeton> à la fin
async function lancerRecherche(
  admin: SupabaseClient, cible: Table, ligneId: string, plateforme: Plateforme,
  requete: string, tentative: number, produit: any,
) {
  const { data: rec, error } = await admin.from("recherches")
    .insert({ cible, ligne_id: ligneId, plateforme, requete, tentative })
    .select().single();
  if (error || !rec) throw new Error(`Recherche non enregistrée : ${error?.message}`);

  const webhooks = btoa(JSON.stringify([{
    eventTypes: ["ACTOR.RUN.SUCCEEDED", "ACTOR.RUN.FAILED", "ACTOR.RUN.TIMED_OUT", "ACTOR.RUN.ABORTED"],
    requestUrl: `${SUPABASE_URL}/functions/v1/analyser?r=${rec.id}&t=${rec.jeton}`,
  }]));
  const acteur = plateforme === "vinted" ? VINTED_ACTOR : LBC_ACTOR;
  const res = await fetch(`https://api.apify.com/v2/acts/${acteur}/runs?timeout=240&webhooks=${encodeURIComponent(webhooks)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${APIFY_TOKEN}` },
    body: JSON.stringify(entreeApify(plateforme, requete, produit)),
  });
  if (!res.ok) {
    await admin.from("recherches").update({ statut: "echec" }).eq("id", rec.id);
    throw new Error(`Apify ${acteur} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const run = await res.json();
  await admin.from("recherches").update({ run_id: run?.data?.id ?? null }).eq("id", rec.id);
}

const colonne = (p: Plateforme) => (p === "vinted" ? "marche_vinted" : "marche_lbc");

// Enregistre le résultat d'une plateforme ; si les deux sont là, le team lead prend la main
async function terminerPlateforme(admin: SupabaseClient, cible: Table, ligneId: string, plateforme: Plateforme, resultat: unknown) {
  await admin.from(cible).update({ [colonne(plateforme)]: resultat }).eq("id", ligneId);
  // Mise à jour conditionnelle atomique : un seul appel gagne le passage à "decision"
  const { data: gagne } = await admin.from(cible)
    .update({ statut: "decision" })
    .eq("id", ligneId).eq("statut", "etude_marche")
    .not("marche_vinted", "is", null).not("marche_lbc", "is", null)
    .select();
  if (!gagne?.length) return;
  const ligne = gagne[0];
  try {
    const decision = normaliserDecision(await teamLead(ligne.produit, ligne.marche_vinted, ligne.marche_lbc));
    // Garde-fou : la confiance ne peut pas dépasser ce que permet le nombre de comparables
    const nb = (ligne.marche_vinted?.global?.nb ?? 0) + (ligne.marche_lbc?.global?.nb ?? 0);
    let plafond = nb < 3 ? 0.4 : nb < 6 ? 0.6 : nb < 10 ? 0.8 : 1;
    // Modèle inconnu + prix très dispersés : le prix proposé n'est qu'un ordre de grandeur
    const g = ligne.marche_lbc?.global?.nb ? ligne.marche_lbc.global : ligne.marche_vinted?.global;
    const disperse = g?.p25 && g?.p75 && g.p75 / g.p25 > 2.5;
    const exacts = (ligne.marche_vinted?.modele_exact?.nb ?? 0) + (ligne.marche_lbc?.modele_exact?.nb ?? 0);
    if (ligne.produit?.modele && exacts === 0) {
      plafond = Math.min(plafond, 0.3);
      decision.alertes = [`Aucune annonce de ${ligne.produit.marque ?? ""} ${ligne.produit.modele} trouvée : ce prix n'est qu'un ordre de grandeur tiré de modèles voisins. Vérifie le prix neuf et ajuste.`.replace("  ", " "), ...decision.alertes];
    }
    if (!ligne.produit?.modele && disperse) {
      plafond = Math.min(plafond, 0.3);
      decision.alertes = [`Modèle inconnu : les prix comparables vont de ${g.min} à ${g.max} €. Indique le modèle pour un prix fiable.`, ...decision.alertes];
    }
    if (typeof decision?.confiance === "number" && decision.confiance > plafond) decision.confiance = plafond;
    decision.nb_comparables = nb;
    await admin.from(cible).update({ decision, statut: "pret" }).eq("id", ligneId);
  } catch (e) {
    await admin.from(cible).update({ statut: "erreur", erreur: `Team lead : ${msg(e)}` }).eq("id", ligneId);
  }
}

async function retourApify(admin: SupabaseClient, rec: any, corps: any) {
  const cible = rec.cible as Table;
  const plateforme = rec.plateforme as Plateforme;
  try {
    const { data: ligne } = await admin.from(cible).select("produit").eq("id", rec.ligne_id).single();
    const produit = ligne?.produit;
    if (!produit) throw new Error("Produit introuvable");

    const run = corps?.resource ?? {};
    if (run.status !== "SUCCEEDED") throw new Error(`Scraper ${plateforme} : ${run.status ?? corps?.eventType ?? "échec"}`);

    const r = await fetch(`https://api.apify.com/v2/datasets/${run.defaultDatasetId}/items?clean=true&format=json`, {
      headers: { Authorization: `Bearer ${APIFY_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`Lecture des résultats Apify ${r.status}`);
    const items = await r.json();
    console.log(`[retour-${plateforme}] ${Array.isArray(items) ? items.length : 0} annonces reçues`);
    const comparables = await filtrerComparables(produit, normaliser(plateforme, Array.isArray(items) ? items : [], produit), plateforme);
    await admin.from("recherches").update({ statut: "terminee", resultat: comparables }).eq("id", rec.id);

    // Trop peu de résultats : 2e tentative avec la requête large
    if (comparables.length < MIN_COMPARABLES && rec.tentative === 1 && produit.requete_recherche_large
      && produit.requete_recherche_large !== rec.requete) {
      await lancerRecherche(admin, cible, rec.ligne_id, plateforme, produit.requete_recherche_large, 2, produit);
      return;
    }
    // 2e tentative : on fusionne avec les annonces précises de la 1re (souvent le modèle exact)
    let tous = comparables, requetes = rec.requete;
    if (rec.tentative === 2) {
      const { data: premiere } = await admin.from("recherches").select("resultat, requete")
        .eq("ligne_id", rec.ligne_id).eq("plateforme", plateforme).eq("tentative", 1)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      const precis: Comparable[] = premiere?.resultat ?? [];
      const vus = new Set(precis.map((c) => c.id));
      tous = [...precis, ...comparables.filter((c) => !vus.has(c.id))];
      if (premiere?.requete) requetes = `${premiere.requete} + ${rec.requete}`;
    }
    await terminerPlateforme(admin, cible, rec.ligne_id, plateforme, synthese(tous, requetes));
  } catch (e) {
    await admin.from("recherches").update({ statut: "echec" }).eq("id", rec.id);
    await terminerPlateforme(admin, cible, rec.ligne_id, plateforme, { erreur: msg(e) });
  }
}

// ---------- Agent 4 : team lead ----------

// L'IA écrit parfois mal un nom de champ : on remet les prix au format attendu.
function normaliserDecision(d: any) {
  const prixDe = (o: any) => {
    if (!o || typeof o !== "object") return { prix_affiche: null, prix_plancher: null };
    const affiche = Number(o.prix_affiche ?? o.prix ?? NaN);
    const cle = Object.keys(o).find((k) => k.startsWith("prix_plan"));
    const plancher = Number(cle ? o[cle] : NaN);
    const a = Number.isFinite(affiche) && affiche > 0 ? Math.round(affiche) : null;
    const p = Number.isFinite(plancher) && plancher > 0 ? Math.round(plancher) : (a ? Math.round(a * 0.85) : null);
    return { prix_affiche: a, prix_plancher: p && a ? Math.min(p, a) : p };
  };
  return {
    ...d,
    vinted: prixDe(d?.vinted),
    lbc: prixDe(d?.lbc),
    alertes: Array.isArray(d?.alertes) ? d.alertes : [],
  };
}

async function teamLead(produit: any, vinted: any, lbc: any) {
  return gemini([{
    text: `Tu es le chef d'équipe d'un revendeur. Fixe les prix à partir des données ci-dessous.

Produit : ${JSON.stringify(produit)}
Marché Vinted : ${JSON.stringify(vinted)}
Marché Le Bon Coin : ${JSON.stringify(lbc)}

Méthode :
- Si "modele_exact" existe, il pèse plus que "global" (même modèle). Sinon, base-toi sur "global" et "par_etat", en tenant compte que ce sont des modèles différents (gamme de prix neuf plus haute ou plus basse que l'objet) : ne reprends pas leur médiane telle quelle.
- Base-toi sur les annonces du même état (par_etat). Les annonces "vendus" valent plus que les annonces en ligne (un prix affiché n'est pas un prix de vente).
- Objectif : vendre en 1 à 3 semaines. Vise autour de la médiane de l'état équivalent, un peu en dessous s'il y a beaucoup d'offres.
- Sur Vinted, les acheteurs négocient souvent ~10-20 % : prix affiché légèrement au-dessus du prix visé, prix plancher = prix visé.
- Sur Le Bon Coin, prix ronds, marge de négo ~10 %.
- Si une plateforme a moins de 3 comparables, estime son prix à partir de l'autre plateforme, dis-le et baisse la confiance.
- Prix entiers en euros.

Réponds UNIQUEMENT en JSON :
{
  "vinted": {"prix_affiche": number|null, "prix_plancher": number|null},
  "lbc": {"prix_affiche": number, "prix_plancher": number},
  "plateforme_conseillee": "vinted"|"lbc"|"les_deux",
  "justification": string,        // 2-4 phrases, chiffres à l'appui
  "confiance": number,            // 0 à 1
  "alertes": string[]             // ex "peu de comparables", "vérifier la taille"
}`,
  }], "team-lead");
}

// ---------- Orchestration ----------

async function photosDepuisStockage(admin: SupabaseClient, chemins: string[]): Promise<Part[]> {
  const photos: Part[] = [];
  for (const chemin of chemins.slice(0, 6)) {
    const { data, error } = await admin.storage.from("photos").download(chemin);
    if (error || !data) throw new Error(`Photo introuvable : ${chemin}`);
    photos.push({ inline_data: { mime_type: data.type || "image/jpeg", data: toBase64(await data.arrayBuffer()) } });
  }
  return photos;
}

async function demarrer(admin: SupabaseClient, cible: Table, ligne: any, chargerPhotos: () => Promise<Part[]>) {
  const maj = (champs: Record<string, unknown>) => admin.from(cible).update(champs).eq("id", ligne.id);
  try {
    await maj({ statut: "analyse_produit", erreur: null, marche_vinted: null, marche_lbc: null, decision: null });

    // Si le produit est déjà décrit (correction manuelle ou test), on saute l'agent produit
    // Analyse complète si pas encore de produit, ou si l'utilisateur l'a redemandée (_a_refaire).
    // Un modèle confirmé par l'utilisateur n'est jamais remis en cause par l'IA.
    let produit = ligne.produit;
    if (!produit || produit._a_refaire) {
      const confirme = produit?.modele_confirme as string | undefined;
      const marqueConfirmee = produit?.marque_confirmee as string | undefined;
      const photos = await chargerPhotos();
      if (!photos.length) throw new Error("Aucune photo");
      const note = [ligne.note, confirme ? `Modèle confirmé par le vendeur, à utiliser tel quel : ${[marqueConfirmee, confirme].filter(Boolean).join(" ")}` : null]
        .filter(Boolean).join("\n");
      produit = await agentProduit(photos, note || null);
      if (confirme) {
        const marque = marqueConfirmee ?? produit.marque;
        produit = {
          ...produit,
          marque,
          modele: confirme,
          modele_confirme: confirme,
          marque_confirmee: marqueConfirmee,
          modeles_possibles: [],
          requete_recherche: [marque, confirme].filter(Boolean).join(" "),
          requete_recherche_large: [marque, String(confirme).split(" ")[0]].filter(Boolean).join(" "),
        };
      }
    }
    // Modèle confirmé par l'utilisateur mais textes écrits pour un autre modèle : on les réécrit
    if (produit.modele_confirme && ![produit.titre_vinted, produit.titre_lbc].some((t: string) =>
      (t ?? "").toLowerCase().includes(String(produit.modele_confirme).toLowerCase()))) {
      try {
        const textes = await gemini([{
          text: `Réécris ces textes d'annonce pour qu'ils parlent du bon modèle : ${[produit.marque, produit.modele_confirme].filter(Boolean).join(" ")}.
Retire toute mention d'un autre modèle. Garde l'état, les défauts et le ton. N'invente aucune caractéristique technique.
${JSON.stringify({ titre_vinted: produit.titre_vinted, titre_lbc: produit.titre_lbc, description_vinted: produit.description_vinted, description_lbc: produit.description_lbc })}
Réponds en JSON avec les 4 mêmes champs (titres : 60 caractères max).`,
        }], "textes-modele");
        for (const k of ["titre_vinted", "titre_lbc", "description_vinted", "description_lbc"]) {
          if (typeof textes?.[k] === "string" && textes[k].trim()) produit[k] = textes[k].trim();
        }
        produit.questions = (produit.questions ?? []).filter((q: string) => !/mod[eè]le|étiquette/i.test(q));
      } catch (e) {
        console.log(`[textes-modele] ${msg(e)}`);
      }
    }
    await maj({ produit, statut: "etude_marche" });

    // Agents Vinted et LBC lancés en parallèle ; la suite arrive par les retours Apify
    const plateformes: Plateforme[] = produit.adapte_vinted === false ? ["lbc"] : ["vinted", "lbc"];
    if (produit.adapte_vinted === false) {
      await maj({ marche_vinted: { ignore: true, raison: "Objet peu adapté à Vinted" } });
    }
    await Promise.all(plateformes.map((p) =>
      lancerRecherche(admin, cible, ligne.id, p, produit.requete_recherche, 1, produit)
        .catch((e) => terminerPlateforme(admin, cible, ligne.id, p, { erreur: msg(e) }))
    ));
  } catch (e) {
    await maj({ statut: "erreur", erreur: msg(e) });
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ erreur: "POST uniquement" }, 405);
  if (!GEMINI_KEY || !APIFY_TOKEN) return json({ erreur: "Secrets GEMINI_API_KEY / APIFY_TOKEN manquants" }, 500);

  const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const params = new URL(req.url).searchParams;

  // 1) Retour d'Apify (webhook) : authentifié par le jeton propre à chaque recherche
  if (params.get("r")) {
    const id = params.get("r") ?? "", jeton = params.get("t") ?? "";
    if (!/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f-]{36}$/.test(jeton)) return json({ erreur: "Interdit" }, 403);
    // Prise en charge atomique : si Apify renvoie 2 fois le même retour, un seul est traité
    const { data: rec } = await admin.from("recherches").update({ statut: "traitement" })
      .eq("id", id).eq("jeton", jeton).eq("statut", "lancee").select().maybeSingle();
    if (!rec) return json({ ok: true, ignore: true });
    const corps = await req.json().catch(() => ({}));
    EdgeRuntime.waitUntil(retourApify(admin, rec, corps));
    return json({ ok: true });
  }

  const { annonce_id } = await req.json().catch(() => ({}));

  // 2) Appli : le jeton de l'utilisateur + la RLS garantissent qu'il ne lance que ses annonces
  if (!annonce_id) return json({ erreur: "annonce_id requis" }, 400);
  const user = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: annonce, error } = await user.from("annonces").select("*").eq("id", annonce_id).single();
  if (error || !annonce) return json({ erreur: "Annonce introuvable" }, 404);
  // Seuls les comptes autorisés consomment les quotas Gemini / Apify
  const { data: autorise } = await admin.from("autorises").select("user_id").eq("user_id", annonce.user_id).maybeSingle();
  if (!autorise) return json({ erreur: "Compte pas encore autorisé" }, 403);

  EdgeRuntime.waitUntil(demarrer(admin, "annonces", annonce, () => photosDepuisStockage(admin, annonce.photos)));
  return json({ ok: true, statut: "lance" }, 202);
});
