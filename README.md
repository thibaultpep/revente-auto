# Revente

Tu prends un objet en photo, et l'appli rédige l'annonce et trouve le bon prix pour Vinted et Le Bon Coin.

C'est une appli web installable (PWA) : sur Android, ouvre le site dans Chrome puis « Ajouter à l'écran d'accueil ».

## Comment ça marche

1. **Agent produit** (Gemini, vision) : il lit les photos et ta note, puis donne la marque, le modèle, la taille, l'état et les défauts. Il rédige aussi un titre et une description pour chaque plateforme.
2. **Agent Vinted** et **agent Le Bon Coin**, en parallèle : ils récupèrent des annonces similaires via Apify. Gemini écarte celles qui ne sont pas comparables, puis l'agent calcule le minimum, la médiane et le maximum, par état et pour le modèle exact. S'il trouve moins de 5 comparables, il relance avec une recherche plus large.
3. **Team lead** (Gemini) : il fixe un prix affiché et un prix plancher par plateforme, avec sa justification et les points à vérifier. Sa confiance est plafonnée selon le nombre de comparables.
4. **Publication assistée** : le bouton « Préparer » enregistre les photos dans les Téléchargements du téléphone et copie le texte ; un autre bouton ouvre la page de dépôt. Vinted et Le Bon Coin n'acceptent pas les photos partagées depuis une autre appli. La publication reste manuelle : aucune des deux plateformes n'ouvre d'API aux particuliers, et un robot de publication ferait risquer la suspension du compte.

Les scrapers Apify sont lancés en asynchrone : Apify rappelle la fonction quand les résultats sont prêts. Chaque étape tient ainsi sous la limite de 150 s des fonctions Supabase gratuites.

## Organisation du code

- `index.html`, `css/`, `js/` : l'appli, en JavaScript sans framework ni étape de build.
- `sw.js` : le service worker (coquille hors ligne).
- `supabase/schema.sql` : tables, règles d'accès (RLS) et stockage des photos.
- `supabase/functions/analyser` : la chaîne d'agents (fonction Supabase, Deno).

## Sécurité

- Chaque compte ne voit que ses annonces et ses photos (RLS). Le stockage des photos est privé, l'appli affiche les photos par des liens signés valables 1 h.
- Les inscriptions sont fermées : seuls les e-mails de la table `inscriptions_autorisees` peuvent créer un compte.
- Seuls les comptes de la table `autorises` peuvent lancer une analyse, ce qui protège les quotas Gemini et Apify.
- Les retours d'Apify sont authentifiés par un jeton unique à chaque recherche.
- Les clés Gemini et Apify sont des secrets Supabase. Elles ne figurent pas dans ce dépôt.
- Les textes de l'IA et des annonces sont toujours insérés comme du texte, jamais comme du HTML.

## Hébergement et coûts (0 €)

- Site : GitHub Pages.
- Base, photos et fonction : Supabase, offre gratuite.
- IA : API Gemini, offre gratuite. Gemini 3.8 Flash lit les photos, Gemini 3.5 Flash-Lite trie les annonces et fixe le prix, et chacun sert de secours à l'autre.
- Annonces comparables : Apify, offre gratuite (5 $ de crédit par mois), avec les scrapers `ninhothedev/vinted-scraper` et `clearpath/leboncoin-api`.

## Secrets Supabase

`GEMINI_API_KEY`, `APIFY_TOKEN`. Facultatifs : `GEMINI_MODELES_VISION`, `GEMINI_MODELES_RAPIDES` (listes de modèles séparés par des virgules), `VINTED_ACTOR`, `LBC_ACTOR`.
