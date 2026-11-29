-- Schéma de la base « revente-auto » (Supabase / Postgres)

create table public.annonces (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  statut text not null default 'en_attente'
    check (statut in ('en_attente','analyse_produit','etude_marche','decision','pret','erreur','publie_vinted','publie_lbc','publie_tout')),
  photos text[] not null default '{}',
  note text,
  produit jsonb,        -- sortie de l'agent produit (modifiable par l'utilisateur)
  marche_vinted jsonb,  -- sortie de l'agent Vinted
  marche_lbc jsonb,     -- sortie de l'agent Le Bon Coin
  decision jsonb,       -- sortie du team lead
  erreur text
);
create index annonces_user_created_idx on public.annonces (user_id, created_at desc);
alter table public.annonces enable row level security;
create policy "lecture de ses annonces" on public.annonces for select to authenticated using ((select auth.uid()) = user_id);
create policy "creation de ses annonces" on public.annonces for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "modif de ses annonces" on public.annonces for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "suppression de ses annonces" on public.annonces for delete to authenticated using ((select auth.uid()) = user_id);

create or replace function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin new.updated_at = now(); return new; end; $$;
create trigger annonces_updated_at before update on public.annonces for each row execute function public.touch_updated_at();

-- Photos : bucket privé, chemin = <user_id>/<annonce_id>/<n>.jpg
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', false, 10485760, array['image/jpeg','image/png','image/webp','image/heic']);
create policy "photos: lecture perso" on storage.objects for select to authenticated using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "photos: envoi perso" on storage.objects for insert to authenticated with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "photos: suppression perso" on storage.objects for delete to authenticated using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Suivi en direct de l'avancement dans l'appli
alter publication supabase_realtime add table public.annonces;

-- Recherches Apify en cours (accès serveur uniquement)
create table public.recherches (
  id uuid primary key default gen_random_uuid(),
  jeton uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now(),
  cible text not null check (cible in ('annonces','essais')),
  ligne_id uuid not null,
  plateforme text not null check (plateforme in ('vinted','lbc')),
  requete text not null,
  tentative int not null default 1,
  run_id text,
  statut text not null default 'lancee'
);
create index recherches_ligne_idx on public.recherches (ligne_id);
alter table public.recherches enable row level security;

-- Comptes autorisés à lancer des analyses
create table public.autorises (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.autorises enable row level security;
create policy "voir son autorisation" on public.autorises for select to authenticated using ((select auth.uid()) = user_id);

-- Inscriptions fermées : seuls les e-mails listés peuvent créer un compte
-- (ajouter un e-mail : insert into public.inscriptions_autorisees values ('x@y.fr');)
create table public.inscriptions_autorisees (email text primary key);
alter table public.inscriptions_autorisees enable row level security;

create or replace function public.bloquer_inscriptions() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.inscriptions_autorisees where lower(email) = lower(new.email)) then
    raise exception 'Inscriptions fermées';
  end if;
  return new;
end; $$;
revoke execute on function public.bloquer_inscriptions() from public, anon, authenticated;
create trigger bloquer_inscriptions before insert on auth.users
  for each row execute function public.bloquer_inscriptions();
