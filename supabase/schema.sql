-- ============================================================
-- Seeker — esquema fase 2 (auth, historial de búsquedas, RLS)
-- Pegar completo en el SQL Editor de Supabase (o correr como
-- migración). Es idempotente: se puede re-ejecutar sin romper.
-- ============================================================

-- ------------------------------------------------------------
-- Tablas
-- ------------------------------------------------------------

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  nombre text,
  rol text not null default 'vendedor' check (rol in ('admin', 'vendedor')),
  created_at timestamptz not null default now()
);

create table if not exists public.searches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  mode text not null check (mode in ('origins', 'zone')),
  params jsonb not null,
  result_count int not null default 0
);

create table if not exists public.search_results (
  id uuid primary key default gen_random_uuid(),
  search_id uuid not null references public.searches (id) on delete cascade,
  name text not null,
  category text,
  lat double precision not null,
  lng double precision not null,
  address text,
  origin_name text,
  distance_m int,
  place_id text
);

create index if not exists searches_user_id_created_at_idx
  on public.searches (user_id, created_at desc);
create index if not exists search_results_search_id_idx
  on public.search_results (search_id);

-- ------------------------------------------------------------
-- Trigger: crea el profile automáticamente al crear un usuario
-- (los usuarios se dan de alta desde el dashboard de Supabase)
-- ------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, nombre, rol)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'nombre', split_part(new.email, '@', 1)),
    coalesce(new.raw_user_meta_data ->> 'rol', 'vendedor')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- ------------------------------------------------------------
-- Helper para las políticas: ¿el usuario actual es admin?
-- (security definer para no recursar sobre las políticas de profiles)
-- ------------------------------------------------------------

create or replace function public.es_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and rol = 'admin'
  );
$$;

-- ------------------------------------------------------------
-- RLS: cada usuario lee/escribe solo lo suyo; admin lee todo
-- ------------------------------------------------------------

alter table public.profiles enable row level security;
alter table public.searches enable row level security;
alter table public.search_results enable row level security;

-- profiles
drop policy if exists "profiles: leer propio o admin" on public.profiles;
create policy "profiles: leer propio o admin"
  on public.profiles for select
  using (id = auth.uid() or public.es_admin());

drop policy if exists "profiles: actualizar propio" on public.profiles;
create policy "profiles: actualizar propio"
  on public.profiles for update
  using (id = auth.uid())
  with check (id = auth.uid() and rol = (select p.rol from public.profiles p where p.id = auth.uid()));

-- searches
drop policy if exists "searches: leer propias o admin" on public.searches;
create policy "searches: leer propias o admin"
  on public.searches for select
  using (user_id = auth.uid() or public.es_admin());

drop policy if exists "searches: insertar propias" on public.searches;
create policy "searches: insertar propias"
  on public.searches for insert
  with check (user_id = auth.uid());

drop policy if exists "searches: borrar propias" on public.searches;
create policy "searches: borrar propias"
  on public.searches for delete
  using (user_id = auth.uid());

-- search_results (heredan la propiedad de su search padre)
drop policy if exists "search_results: leer propias o admin" on public.search_results;
create policy "search_results: leer propias o admin"
  on public.search_results for select
  using (
    exists (
      select 1 from public.searches s
      where s.id = search_id and (s.user_id = auth.uid() or public.es_admin())
    )
  );

drop policy if exists "search_results: insertar en searches propias" on public.search_results;
create policy "search_results: insertar en searches propias"
  on public.search_results for insert
  with check (
    exists (
      select 1 from public.searches s
      where s.id = search_id and s.user_id = auth.uid()
    )
  );

drop policy if exists "search_results: borrar de searches propias" on public.search_results;
create policy "search_results: borrar de searches propias"
  on public.search_results for delete
  using (
    exists (
      select 1 from public.searches s
      where s.id = search_id and s.user_id = auth.uid()
    )
  );

-- ------------------------------------------------------------
-- RPC: guarda una búsqueda + sus resultados en UNA transacción.
-- security invoker: corre con el usuario de la sesión y las
-- políticas RLS de arriba aplican tal cual.
-- ------------------------------------------------------------

create or replace function public.guardar_busqueda(
  p_mode text,
  p_params jsonb,
  p_results jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_search_id uuid;
begin
  insert into public.searches (user_id, mode, params, result_count)
  values (auth.uid(), p_mode, p_params, coalesce(jsonb_array_length(p_results), 0))
  returning id into v_search_id;

  insert into public.search_results
    (search_id, name, category, lat, lng, address, origin_name, distance_m, place_id)
  select
    v_search_id,
    r ->> 'name',
    r ->> 'category',
    (r ->> 'lat')::double precision,
    (r ->> 'lng')::double precision,
    r ->> 'address',
    r ->> 'origin_name',
    (r ->> 'distance_m')::int,
    r ->> 'place_id'
  from jsonb_array_elements(coalesce(p_results, '[]'::jsonb)) as r;

  return v_search_id;
end;
$$;

-- ------------------------------------------------------------
-- Permisos de ejecución (recomendación del linter de Supabase):
-- las funciones no deben quedar expuestas a anon vía /rest/v1/rpc.
-- ------------------------------------------------------------

revoke execute on function public.handle_new_user() from public, anon, authenticated;

revoke execute on function public.es_admin() from public, anon;
grant execute on function public.es_admin() to authenticated;

revoke execute on function public.guardar_busqueda(text, jsonb, jsonb) from public, anon;
grant execute on function public.guardar_busqueda(text, jsonb, jsonb) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 3 — censo de marca y protección de cuota
-- (separada del esquema base; también idempotente)
-- ============================================================

-- El modo 'census' ahora es válido en searches.
alter table public.searches drop constraint if exists searches_mode_check;
alter table public.searches
  add constraint searches_mode_check check (mode in ('origins', 'zone', 'census'));

-- ------------------------------------------------------------
-- usage_limits: consumo diario por usuario (búsquedas y celdas
-- de censo). Los límites llegan por variables de entorno desde
-- /api/search; los admin no tienen límite.
-- ------------------------------------------------------------

create table if not exists public.usage_limits (
  user_id uuid not null references public.profiles (id) on delete cascade,
  date date not null default current_date,
  searches_count int not null default 0,
  cells_count int not null default 0,
  primary key (user_id, date)
);

alter table public.usage_limits enable row level security;

-- Solo lectura del propio consumo (o admin). Las escrituras pasan
-- únicamente por la RPC consumir_cuota (security definer).
drop policy if exists "usage_limits: leer propio o admin" on public.usage_limits;
create policy "usage_limits: leer propio o admin"
  on public.usage_limits for select
  using (user_id = auth.uid() or public.es_admin());

-- ------------------------------------------------------------
-- RPC: consume 1 búsqueda o 1 celda de forma atómica.
-- Regresa {permitido, searches_count, cells_count}; para admin
-- siempre {permitido: true, admin: true} sin registrar consumo.
-- ------------------------------------------------------------

create or replace function public.consumir_cuota(
  p_tipo text,             -- 'busqueda' | 'celda'
  p_max_busquedas int,
  p_max_celdas int
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v usage_limits%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('permitido', false, 'motivo', 'sin_sesion');
  end if;

  if exists (select 1 from public.profiles where id = v_uid and rol = 'admin') then
    return jsonb_build_object('permitido', true, 'admin', true);
  end if;

  insert into public.usage_limits (user_id, date)
  values (v_uid, current_date)
  on conflict (user_id, date) do nothing;

  select * into v
  from public.usage_limits
  where user_id = v_uid and date = current_date
  for update;

  if p_tipo = 'celda' then
    if v.cells_count >= p_max_celdas then
      return jsonb_build_object(
        'permitido', false,
        'searches_count', v.searches_count,
        'cells_count', v.cells_count
      );
    end if;
    update public.usage_limits
      set cells_count = cells_count + 1
      where user_id = v_uid and date = current_date;
    v.cells_count := v.cells_count + 1;
  else
    if v.searches_count >= p_max_busquedas then
      return jsonb_build_object(
        'permitido', false,
        'searches_count', v.searches_count,
        'cells_count', v.cells_count
      );
    end if;
    update public.usage_limits
      set searches_count = searches_count + 1
      where user_id = v_uid and date = current_date;
    v.searches_count := v.searches_count + 1;
  end if;

  return jsonb_build_object(
    'permitido', true,
    'searches_count', v.searches_count,
    'cells_count', v.cells_count
  );
end;
$$;

revoke execute on function public.consumir_cuota(text, int, int) from public, anon;
grant execute on function public.consumir_cuota(text, int, int) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 4 — biblioteca de censos (marca y territorial)
-- ============================================================

create table if not exists public.censuses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  created_at timestamptz not null default now(),
  tipo text not null check (tipo in ('marca', 'territorial')),
  marca_o_categoria text not null,
  alcance_descripcion text not null,
  fuente text not null check (fuente in ('google', 'denue', 'ambas')),
  poi_count int not null default 0,
  params jsonb not null
);

create table if not exists public.census_pois (
  id uuid primary key default gen_random_uuid(),
  census_id uuid not null references public.censuses (id) on delete cascade,
  place_key text not null,
  fuente text not null check (fuente in ('google', 'denue', 'ambas')),
  name text not null,
  lat double precision not null,
  lng double precision not null,
  address text,
  estrato text,
  extra jsonb
);

create index if not exists censuses_user_id_created_at_idx
  on public.censuses (user_id, created_at desc);
create index if not exists census_pois_census_id_idx
  on public.census_pois (census_id);

alter table public.censuses enable row level security;
alter table public.census_pois enable row level security;

drop policy if exists "censuses: leer propios o admin" on public.censuses;
create policy "censuses: leer propios o admin"
  on public.censuses for select
  using (user_id = auth.uid() or public.es_admin());

drop policy if exists "censuses: insertar propios" on public.censuses;
create policy "censuses: insertar propios"
  on public.censuses for insert
  with check (user_id = auth.uid());

drop policy if exists "censuses: borrar propios" on public.censuses;
create policy "censuses: borrar propios"
  on public.censuses for delete
  using (user_id = auth.uid());

drop policy if exists "census_pois: leer propios o admin" on public.census_pois;
create policy "census_pois: leer propios o admin"
  on public.census_pois for select
  using (
    exists (
      select 1 from public.censuses c
      where c.id = census_id and (c.user_id = auth.uid() or public.es_admin())
    )
  );

drop policy if exists "census_pois: insertar en censos propios" on public.census_pois;
create policy "census_pois: insertar en censos propios"
  on public.census_pois for insert
  with check (
    exists (
      select 1 from public.censuses c
      where c.id = census_id and c.user_id = auth.uid()
    )
  );

drop policy if exists "census_pois: borrar de censos propios" on public.census_pois;
create policy "census_pois: borrar de censos propios"
  on public.census_pois for delete
  using (
    exists (
      select 1 from public.censuses c
      where c.id = census_id and c.user_id = auth.uid()
    )
  );

-- RPC: guarda censo + POIs en UNA transacción (security invoker: RLS aplica).
create or replace function public.guardar_censo(
  p_tipo text,
  p_marca_o_categoria text,
  p_alcance_descripcion text,
  p_fuente text,
  p_params jsonb,
  p_pois jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_census_id uuid;
begin
  insert into public.censuses
    (user_id, tipo, marca_o_categoria, alcance_descripcion, fuente, poi_count, params)
  values (
    auth.uid(), p_tipo, p_marca_o_categoria, p_alcance_descripcion, p_fuente,
    coalesce(jsonb_array_length(p_pois), 0), p_params
  )
  returning id into v_census_id;

  insert into public.census_pois
    (census_id, place_key, fuente, name, lat, lng, address, estrato, extra)
  select
    v_census_id,
    r ->> 'place_key',
    r ->> 'fuente',
    r ->> 'name',
    (r ->> 'lat')::double precision,
    (r ->> 'lng')::double precision,
    r ->> 'address',
    r ->> 'estrato',
    r -> 'extra'
  from jsonb_array_elements(coalesce(p_pois, '[]'::jsonb)) as r;

  return v_census_id;
end;
$$;

revoke execute on function public.guardar_censo(text, text, text, text, jsonb, jsonb) from public, anon;
grant execute on function public.guardar_censo(text, text, text, text, jsonb, jsonb) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 5 — PostGIS, AGEBs del Censo 2020 y universos
-- ============================================================

create extension if not exists postgis with schema extensions;

-- AGEBs urbanas del Censo de Población y Vivienda 2020 (INEGI).
-- Se cargan con scripts/ingesta-ageb, una vez por entidad.
create table if not exists public.agebs (
  cvegeo text primary key,          -- EE+MMM+LLLL+AAAA (13 chars)
  entidad text not null,            -- clave de entidad "09", "15", …
  municipio text not null,
  pobtot int,
  p_18ymas int,
  p_18a24 int,
  p_60ymas int,
  graproes numeric,                 -- grado promedio de escolaridad
  tvivhab int,                      -- viviendas habitadas
  vph_autom int,
  vph_inter int,
  vph_pc int,
  nse_proxy numeric,                -- índice socioeconómico aproximado 0-100 (proxy censal)
  geom extensions.geometry(MultiPolygon, 4326) not null
);

create index if not exists agebs_geom_gix on public.agebs using gist (geom);
create index if not exists agebs_entidad_idx on public.agebs (entidad);

alter table public.agebs enable row level security;

drop policy if exists "agebs: leer autenticados" on public.agebs;
create policy "agebs: leer autenticados"
  on public.agebs for select
  to authenticated
  using (true);

alter table public.searches add column if not exists universos jsonb;
alter table public.censuses add column if not exists universos jsonb;

-- ------------------------------------------------------------
-- RPC calcular_universos: interpolación areal sobre la UNIÓN de
-- geocercas (círculos {lat,lng,radio_m} o rectángulos {viewport}).
-- La unión evita contar doble los traslapes.
-- ------------------------------------------------------------

create or replace function public.calcular_universos(
  p_geocercas jsonb,
  p_incluir_agebs boolean default false
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
  v_total jsonb;
  v_por jsonb := '[]'::jsonb;
  v_agebs jsonb := null;
  v_count_agebs int;
begin
  v_n := coalesce(jsonb_array_length(p_geocercas), 0);
  if v_n = 0 or v_n > 2000 then
    return jsonb_build_object('disponible', false, 'motivo', 'geocercas_invalidas');
  end if;

  with gc as (
    select
      coalesce(g.value->>'id', g.ordinality::text) as gid,
      case
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
  ),
  un as (select ST_Union(geom) as geom from gc),
  inter as (
    select a.cvegeo, a.pobtot, a.p_18ymas, a.p_18a24, a.p_60ymas,
           a.tvivhab, a.nse_proxy,
           ST_Area(ST_Intersection(a.geom, un.geom)::geography)
             / nullif(ST_Area(a.geom::geography), 0) as frac
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
  )
  select count(*),
    jsonb_build_object(
      'poblacion',  round(coalesce(sum(pobtot * frac), 0))::int,
      'adultos18',  round(coalesce(sum(p_18ymas * frac), 0))::int,
      'viviendas',  round(coalesce(sum(tvivhab * frac), 0))::int,
      'nse_proxy',  round((sum(nse_proxy * coalesce(pobtot,0) * frac)
                      / nullif(sum(case when nse_proxy is not null then coalesce(pobtot,0) * frac end), 0))::numeric, 1),
      'pct_18a24',  round((100.0 * sum(p_18a24 * frac) / nullif(sum(pobtot * frac), 0))::numeric, 1),
      'pct_60ymas', round((100.0 * sum(p_60ymas * frac) / nullif(sum(pobtot * frac), 0))::numeric, 1)
    )
  into v_count_agebs, v_total
  from inter where frac > 0;

  if coalesce(v_count_agebs, 0) = 0 then
    return jsonb_build_object('disponible', false, 'motivo', 'sin_agebs');
  end if;

  if v_n <= 200 then
    with gc as (
      select
        coalesce(g.value->>'id', g.ordinality::text) as gid,
        g.ordinality as orden,
        case
          when g.value ? 'viewport' then ST_MakeEnvelope(
            (g.value->'viewport'->>'west')::float,
            (g.value->'viewport'->>'south')::float,
            (g.value->'viewport'->>'east')::float,
            (g.value->'viewport'->>'north')::float, 4326)
          else (ST_Buffer(
            ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
            least(greatest((g.value->>'radio_m')::float, 10), 100000)
          ))::geometry
        end as geom
      from jsonb_array_elements(p_geocercas) with ordinality as g
    ),
    porg as (
      select gc.gid, gc.orden,
        round(coalesce(sum(a.pobtot * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0)), 0))::int as poblacion,
        round(coalesce(sum(a.p_18ymas * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0)), 0))::int as adultos18,
        round((sum(a.nse_proxy * coalesce(a.pobtot,0) * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0))
          / nullif(sum(case when a.nse_proxy is not null then coalesce(a.pobtot,0) * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0) end), 0))::numeric, 1) as nse_proxy
      from gc
      left join public.agebs a on a.geom && gc.geom and ST_Intersects(a.geom, gc.geom)
      group by gc.gid, gc.orden
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', gid, 'poblacion', poblacion, 'adultos18', adultos18, 'nse_proxy', nse_proxy
    ) order by orden), '[]'::jsonb)
    into v_por from porg;
  end if;

  if p_incluir_agebs then
    with gc as (
      select case
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
      from jsonb_array_elements(p_geocercas) with ordinality as g
    ),
    un as (select ST_Union(geom) as geom from gc),
    sel as (
      select a.cvegeo, a.pobtot, a.nse_proxy, a.geom
      from public.agebs a, un
      where a.geom && un.geom and ST_Intersects(a.geom, un.geom)
      order by a.pobtot desc nulls last
      limit 1500
    )
    select jsonb_agg(jsonb_build_object(
      'cvegeo', cvegeo, 'pobtot', pobtot, 'nse_proxy', nse_proxy,
      'geometria', ST_AsGeoJSON(geom, 5)::jsonb
    ))
    into v_agebs from sel;
  end if;

  return jsonb_build_object(
    'disponible', true,
    'agebs', v_count_agebs,
    'total', v_total,
    'por_geocerca', v_por,
    'agebs_geo', v_agebs
  );
end;
$$;

revoke execute on function public.calcular_universos(jsonb, boolean) from public, anon;
grant execute on function public.calcular_universos(jsonb, boolean) to authenticated;

-- guardar_busqueda y guardar_censo ahora aceptan universos (se
-- recrean con el parámetro nuevo; el default null mantiene compatibilidad).

drop function if exists public.guardar_busqueda(text, jsonb, jsonb);
create or replace function public.guardar_busqueda(
  p_mode text,
  p_params jsonb,
  p_results jsonb,
  p_universos jsonb default null
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_search_id uuid;
begin
  insert into public.searches (user_id, mode, params, result_count, universos)
  values (auth.uid(), p_mode, p_params, coalesce(jsonb_array_length(p_results), 0), p_universos)
  returning id into v_search_id;

  insert into public.search_results
    (search_id, name, category, lat, lng, address, origin_name, distance_m, place_id)
  select
    v_search_id,
    r ->> 'name', r ->> 'category',
    (r ->> 'lat')::double precision, (r ->> 'lng')::double precision,
    r ->> 'address', r ->> 'origin_name', (r ->> 'distance_m')::int, r ->> 'place_id'
  from jsonb_array_elements(coalesce(p_results, '[]'::jsonb)) as r;

  return v_search_id;
end;
$$;

revoke execute on function public.guardar_busqueda(text, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.guardar_busqueda(text, jsonb, jsonb, jsonb) to authenticated;

drop function if exists public.guardar_censo(text, text, text, text, jsonb, jsonb);
create or replace function public.guardar_censo(
  p_tipo text,
  p_marca_o_categoria text,
  p_alcance_descripcion text,
  p_fuente text,
  p_params jsonb,
  p_pois jsonb,
  p_universos jsonb default null
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_census_id uuid;
begin
  insert into public.censuses
    (user_id, tipo, marca_o_categoria, alcance_descripcion, fuente, poi_count, params, universos)
  values (
    auth.uid(), p_tipo, p_marca_o_categoria, p_alcance_descripcion, p_fuente,
    coalesce(jsonb_array_length(p_pois), 0), p_params, p_universos
  )
  returning id into v_census_id;

  insert into public.census_pois
    (census_id, place_key, fuente, name, lat, lng, address, estrato, extra)
  select
    v_census_id,
    r ->> 'place_key', r ->> 'fuente', r ->> 'name',
    (r ->> 'lat')::double precision, (r ->> 'lng')::double precision,
    r ->> 'address', r ->> 'estrato', r -> 'extra'
  from jsonb_array_elements(coalesce(p_pois, '[]'::jsonb)) as r;

  return v_census_id;
end;
$$;

revoke execute on function public.guardar_censo(text, text, text, text, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.guardar_censo(text, text, text, text, jsonb, jsonb, jsonb) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 5b — carga de AGEBs desde la página /admin
-- ============================================================

drop policy if exists "agebs: insertar admin" on public.agebs;
create policy "agebs: insertar admin"
  on public.agebs for insert
  to authenticated
  with check (public.es_admin());

drop policy if exists "agebs: actualizar admin" on public.agebs;
create policy "agebs: actualizar admin"
  on public.agebs for update
  to authenticated
  using (public.es_admin());

drop policy if exists "agebs: borrar admin" on public.agebs;
create policy "agebs: borrar admin"
  on public.agebs for delete
  to authenticated
  using (public.es_admin());

-- Carga por lotes desde /admin (geometrías en GeoJSON). security
-- invoker: las políticas de arriba limitan la escritura a admins.
create or replace function public.admin_upsert_agebs(p_agebs jsonb)
returns int
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
begin
  if coalesce(jsonb_array_length(p_agebs), 0) = 0
     or jsonb_array_length(p_agebs) > 300 then
    raise exception 'Lote inválido: manda entre 1 y 300 AGEBs';
  end if;

  insert into public.agebs
    (cvegeo, entidad, municipio, pobtot, p_18ymas, p_18a24, p_60ymas,
     graproes, tvivhab, vph_autom, vph_inter, vph_pc, nse_proxy, geom)
  select
    r ->> 'cvegeo',
    r ->> 'entidad',
    r ->> 'municipio',
    (r ->> 'pobtot')::int,
    (r ->> 'p_18ymas')::int,
    (r ->> 'p_18a24')::int,
    (r ->> 'p_60ymas')::int,
    (r ->> 'graproes')::numeric,
    (r ->> 'tvivhab')::int,
    (r ->> 'vph_autom')::int,
    (r ->> 'vph_inter')::int,
    (r ->> 'vph_pc')::int,
    (r ->> 'nse_proxy')::numeric,
    ST_Multi(ST_CollectionExtract(ST_MakeValid(
      ST_SetSRID(ST_GeomFromGeoJSON(r -> 'geometria'), 4326)
    ), 3))
  from jsonb_array_elements(p_agebs) as r
  on conflict (cvegeo) do update set
    entidad = excluded.entidad, municipio = excluded.municipio,
    pobtot = excluded.pobtot, p_18ymas = excluded.p_18ymas,
    p_18a24 = excluded.p_18a24, p_60ymas = excluded.p_60ymas,
    graproes = excluded.graproes, tvivhab = excluded.tvivhab,
    vph_autom = excluded.vph_autom, vph_inter = excluded.vph_inter,
    vph_pc = excluded.vph_pc, nse_proxy = excluded.nse_proxy,
    geom = excluded.geom;

  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_upsert_agebs(jsonb) from public, anon;
grant execute on function public.admin_upsert_agebs(jsonb) to authenticated;

-- Resumen de entidades cargadas para la página /admin.
create or replace function public.agebs_resumen()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'entidad', entidad,
    'agebs', n,
    'poblacion', pob,
    'sin_censo', sin_censo
  ) order by entidad), '[]'::jsonb)
  from (
    select entidad, count(*) as n, sum(pobtot) as pob,
           count(*) - count(pobtot) as sin_censo
    from public.agebs
    group by entidad
  ) t;
$$;

revoke execute on function public.agebs_resumen() from public, anon;
grant execute on function public.agebs_resumen() to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 6 — acceso con Google restringido por dominio
-- ============================================================

create table if not exists public.dominios_permitidos (
  dominio text primary key
);

insert into public.dominios_permitidos (dominio)
values ('linkstudio.mx')
on conflict do nothing;

alter table public.dominios_permitidos enable row level security;

drop policy if exists "dominios: leer autenticados" on public.dominios_permitidos;
create policy "dominios: leer autenticados"
  on public.dominios_permitidos for select
  to authenticated
  using (true);

drop policy if exists "dominios: escribir admin" on public.dominios_permitidos;
create policy "dominios: escribir admin"
  on public.dominios_permitidos for all
  to authenticated
  using (public.es_admin())
  with check (public.es_admin());

-- handle_new_user: las altas por OAuth (Google) exigen dominio en
-- dominios_permitidos; si no, la transacción se aborta y el usuario
-- NO se crea. Las altas por email (dashboard) no se filtran.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(new.raw_app_meta_data ->> 'provider', 'email') <> 'email'
     and not exists (
       select 1 from public.dominios_permitidos d
       where lower(split_part(new.email, '@', 2)) = d.dominio
     ) then
    raise exception 'Dominio no autorizado para acceso con Google: %',
      split_part(new.email, '@', 2);
  end if;

  insert into public.profiles (id, email, nombre, rol)
  values (
    new.id,
    new.email,
    coalesce(
      new.raw_user_meta_data ->> 'nombre',
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name',
      split_part(new.email, '@', 1)
    ),
    coalesce(new.raw_user_meta_data ->> 'rol', 'vendedor')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;


-- ============================================================
-- MIGRACIÓN FASE 7 — perfil demográfico ampliado
-- (sexo, 65+, distribución NSE por nivel y tabla por AGEB)
-- ============================================================

-- Nuevas variables del RESAGEBURB: POBFEM, POBMAS y POB65_MAS.
-- Nota: INEGI NO publica rangos adultos 25-34/35-44/45-54/55-64 a
-- nivel AGEB; los rangos reales disponibles son 18-24 (P_18A24),
-- 60+ (P_60YMAS) y 65+ (POB65_MAS) — 25-59 y 60-64 se derivan.
alter table public.agebs add column if not exists pobfem int;
alter table public.agebs add column if not exists pobmas int;
alter table public.agebs add column if not exists pob65_mas int;

-- admin_upsert_agebs con las variables nuevas
create or replace function public.admin_upsert_agebs(p_agebs jsonb)
returns int
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
begin
  if coalesce(jsonb_array_length(p_agebs), 0) = 0
     or jsonb_array_length(p_agebs) > 300 then
    raise exception 'Lote inválido: manda entre 1 y 300 AGEBs';
  end if;

  insert into public.agebs
    (cvegeo, entidad, municipio, pobtot, pobfem, pobmas, p_18ymas,
     p_18a24, p_60ymas, pob65_mas, graproes, tvivhab, vph_autom,
     vph_inter, vph_pc, nse_proxy, geom)
  select
    r ->> 'cvegeo',
    r ->> 'entidad',
    r ->> 'municipio',
    (r ->> 'pobtot')::int,
    (r ->> 'pobfem')::int,
    (r ->> 'pobmas')::int,
    (r ->> 'p_18ymas')::int,
    (r ->> 'p_18a24')::int,
    (r ->> 'p_60ymas')::int,
    (r ->> 'pob65_mas')::int,
    (r ->> 'graproes')::numeric,
    (r ->> 'tvivhab')::int,
    (r ->> 'vph_autom')::int,
    (r ->> 'vph_inter')::int,
    (r ->> 'vph_pc')::int,
    (r ->> 'nse_proxy')::numeric,
    ST_Multi(ST_CollectionExtract(ST_MakeValid(
      ST_SetSRID(ST_GeomFromGeoJSON(r -> 'geometria'), 4326)
    ), 3))
  from jsonb_array_elements(p_agebs) as r
  on conflict (cvegeo) do update set
    entidad = excluded.entidad, municipio = excluded.municipio,
    pobtot = excluded.pobtot, pobfem = excluded.pobfem,
    pobmas = excluded.pobmas, p_18ymas = excluded.p_18ymas,
    p_18a24 = excluded.p_18a24, p_60ymas = excluded.p_60ymas,
    pob65_mas = excluded.pob65_mas, graproes = excluded.graproes,
    tvivhab = excluded.tvivhab, vph_autom = excluded.vph_autom,
    vph_inter = excluded.vph_inter, vph_pc = excluded.vph_pc,
    nse_proxy = excluded.nse_proxy, geom = excluded.geom;

  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_upsert_agebs(jsonb) from public, anon;
grant execute on function public.admin_upsert_agebs(jsonb) to authenticated;

-- calcular_universos ampliado (fase 8: acepta geocercas {cp} que
-- resuelven al polígono real del código postal). Agrega a `total`:
--   pobfem/pobmas          población por sexo (interpolada)
--   edades                 % del universo 18+ por rango REAL del censo:
--                          18-24, 25-59 (derivado), 60-64 (derivado,
--                          solo si hay POB65_MAS) y 65+; pct_60ymas
--                          como respaldo para datos sin POB65_MAS
--   nse_dist               distribución % por nivel tipo NSE ponderada
--                          por población del AGEB (proxy censal, NO
--                          AMAI). Cortes heurísticos — espejo de
--                          lib/nse.ts, cambiar en ambos lados:
--                          AB ≥75 · C+ 65 · C 55 · C- 45 · D+ 35 · DE <35
-- y al nivel raíz `por_ageb`: hasta 300 AGEBs (cvegeo, población
-- interpolada, nse_proxy) para la tabla de detalle.
create or replace function public.calcular_universos(
  p_geocercas jsonb,
  p_incluir_agebs boolean default false
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
  v_total jsonb;
  v_por jsonb := '[]'::jsonb;
  v_por_ageb jsonb := '[]'::jsonb;
  v_agebs jsonb := null;
  v_count_agebs int;
begin
  v_n := coalesce(jsonb_array_length(p_geocercas), 0);
  if v_n = 0 or v_n > 2000 then
    return jsonb_build_object('disponible', false, 'motivo', 'geocercas_invalidas');
  end if;

  with gc as (
    select
      coalesce(g.value->>'id', g.ordinality::text) as gid,
      case
        when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
  ),
  un as (select ST_Union(geom) as geom from gc),
  inter as (
    select a.cvegeo, a.pobtot, a.pobfem, a.pobmas, a.p_18ymas, a.p_18a24,
           a.p_60ymas, a.tvivhab, a.nse_proxy,
           -- fase 11: 65+ por fila — censal si existe, si no reparto
           -- nacional del bloque 60+ (0.673, espejo de lib/edades.ts);
           -- así los seis rangos SIEMPRE suman 100% del universo 18+,
           -- también en zonas mixtas (AGEBs con y sin POB65_MAS)
           coalesce(a.pob65_mas, coalesce(a.p_60ymas, 0) * 0.673) as p65_fila,
           ST_Area(ST_Intersection(a.geom, un.geom)::geography)
             / nullif(ST_Area(a.geom::geography), 0) as frac
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
  ),
  agg as (
    select
      count(*) as n,
      round(coalesce(sum(pobtot * frac), 0))::int as poblacion,
      round(coalesce(sum(p_18ymas * frac), 0))::int as adultos18,
      round(coalesce(sum(tvivhab * frac), 0))::int as viviendas,
      round(sum(pobfem * frac))::int as pobfem,
      round(sum(pobmas * frac))::int as pobmas,
      round((sum(nse_proxy * coalesce(pobtot,0) * frac)
        / nullif(sum(case when nse_proxy is not null then coalesce(pobtot,0) * frac end), 0))::numeric, 1) as nse_proxy,
      round((100.0 * sum(p_18a24 * frac) / nullif(sum(pobtot * frac), 0))::numeric, 1) as pct_18a24,
      round((100.0 * sum(p_60ymas * frac) / nullif(sum(pobtot * frac), 0))::numeric, 1) as pct_60ymas,
      -- rangos de edad como % del universo 18+
      nullif(sum(p_18ymas * frac), 0) as base18,
      sum(p_18a24 * frac) as n_18a24,
      sum(greatest(coalesce(p_18ymas,0) - coalesce(p_18a24,0) - coalesce(p_60ymas,0), 0) * frac) as n_25a59,
      sum(p_60ymas * frac) as n_60ymas,
      sum(p65_fila * frac) as n_65ymas,
      sum(greatest(coalesce(p_60ymas,0) - p65_fila, 0) * frac) as n_60a64,
      -- distribución NSE ponderada por población (solo AGEBs con índice)
      nullif(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy is not null), 0) as w_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 75), 0) as w_ab,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 65 and nse_proxy < 75), 0) as w_cmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 55 and nse_proxy < 65), 0) as w_c,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 45 and nse_proxy < 55), 0) as w_cmenos,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 35 and nse_proxy < 45), 0) as w_dmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy < 35), 0) as w_de
    from inter where frac > 0
  )
  select n, jsonb_build_object(
    'poblacion', poblacion,
    'adultos18', adultos18,
    'viviendas', viviendas,
    'pobfem', pobfem,
    'pobmas', pobmas,
    'nse_proxy', nse_proxy,
    'pct_18a24', pct_18a24,
    'pct_60ymas', pct_60ymas,
    'edades', case when base18 is not null then jsonb_build_object(
      'pct_18a24', round((100.0 * coalesce(n_18a24, 0) / base18)::numeric, 1),
      'pct_25a59', round((100.0 * coalesce(n_25a59, 0) / base18)::numeric, 1),
      'pct_60a64', round((100.0 * coalesce(n_60a64, 0) / base18)::numeric, 1),
      'pct_65ymas', round((100.0 * coalesce(n_65ymas, 0) / base18)::numeric, 1),
      'pct_60ymas', round((100.0 * coalesce(n_60ymas, 0) / base18)::numeric, 1)
    ) end,
    'nse_dist', case when w_nse is not null then jsonb_build_object(
      'ab', round((100.0 * w_ab / w_nse)::numeric, 1),
      'c_mas', round((100.0 * w_cmas / w_nse)::numeric, 1),
      'c', round((100.0 * w_c / w_nse)::numeric, 1),
      'c_menos', round((100.0 * w_cmenos / w_nse)::numeric, 1),
      'd_mas', round((100.0 * w_dmas / w_nse)::numeric, 1),
      'de', round((100.0 * w_de / w_nse)::numeric, 1)
    ) end
  )
  into v_count_agebs, v_total
  from agg;

  if coalesce(v_count_agebs, 0) = 0 then
    return jsonb_build_object('disponible', false, 'motivo', 'sin_agebs');
  end if;

  -- tabla de detalle por AGEB (población interpolada dentro de la zona)
  with gc as (
    select case
      when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
        (g.value->'viewport'->>'west')::float,
        (g.value->'viewport'->>'south')::float,
        (g.value->'viewport'->>'east')::float,
        (g.value->'viewport'->>'north')::float, 4326)
      else (ST_Buffer(
        ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
        least(greatest((g.value->>'radio_m')::float, 10), 100000)
      ))::geometry
    end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
  ),
  un as (select ST_Union(geom) as geom from gc),
  filas as (
    select a.cvegeo,
      round(coalesce(a.pobtot, 0) * ST_Area(ST_Intersection(a.geom, un.geom)::geography)
        / nullif(ST_Area(a.geom::geography), 0))::int as poblacion,
      a.nse_proxy
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
    order by 2 desc nulls last
    limit 300
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'cvegeo', cvegeo, 'poblacion', poblacion, 'nse_proxy', nse_proxy
  )), '[]'::jsonb)
  into v_por_ageb from filas;

  if v_n <= 200 then
    with gc as (
      select
        coalesce(g.value->>'id', g.ordinality::text) as gid,
        g.ordinality as orden,
        case
          when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
            (g.value->'viewport'->>'west')::float,
            (g.value->'viewport'->>'south')::float,
            (g.value->'viewport'->>'east')::float,
            (g.value->'viewport'->>'north')::float, 4326)
          else (ST_Buffer(
            ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
            least(greatest((g.value->>'radio_m')::float, 10), 100000)
          ))::geometry
        end as geom
      from jsonb_array_elements(p_geocercas) with ordinality as g
    ),
    porg as (
      select gc.gid, gc.orden,
        round(coalesce(sum(a.pobtot * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0)), 0))::int as poblacion,
        round(coalesce(sum(a.p_18ymas * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0)), 0))::int as adultos18,
        round((sum(a.nse_proxy * coalesce(a.pobtot,0) * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0))
          / nullif(sum(case when a.nse_proxy is not null then coalesce(a.pobtot,0) * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0) end), 0))::numeric, 1) as nse_proxy
      from gc
      left join public.agebs a on a.geom && gc.geom and ST_Intersects(a.geom, gc.geom)
      group by gc.gid, gc.orden
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', gid, 'poblacion', poblacion, 'adultos18', adultos18, 'nse_proxy', nse_proxy
    ) order by orden), '[]'::jsonb)
    into v_por from porg;
  end if;

  if p_incluir_agebs then
    with gc as (
      select case
        when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
      from jsonb_array_elements(p_geocercas) with ordinality as g
    ),
    un as (select ST_Union(geom) as geom from gc),
    sel as (
      select a.cvegeo, a.pobtot, a.nse_proxy, a.geom
      from public.agebs a, un
      where a.geom && un.geom and ST_Intersects(a.geom, un.geom)
      order by a.pobtot desc nulls last
      limit 1500
    )
    select jsonb_agg(jsonb_build_object(
      'cvegeo', cvegeo, 'pobtot', pobtot, 'nse_proxy', nse_proxy,
      'geometria', ST_AsGeoJSON(geom, 5)::jsonb
    ))
    into v_agebs from sel;
  end if;

  return jsonb_build_object(
    'disponible', true,
    'agebs', v_count_agebs,
    'total', v_total,
    'por_geocerca', v_por,
    'por_ageb', v_por_ageb,
    'agebs_geo', v_agebs
  );
end;
$$;

revoke execute on function public.calcular_universos(jsonb, boolean) from public, anon;
grant execute on function public.calcular_universos(jsonb, boolean) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 8 — búsqueda por código postal (polígono real)
-- ============================================================

-- Polígonos oficiales de códigos postales (Correos de México /
-- datos.gob.mx), cargados por entidad desde /admin. El CP es texto
-- de 5 dígitos SIEMPRE (preserva ceros a la izquierda: "01000").
create table if not exists public.cp_poligonos (
  codigo_postal text primary key check (codigo_postal ~ '^\d{5}$'),
  entidad text not null,
  geom extensions.geometry(MultiPolygon, 4326) not null
);

create index if not exists cp_poligonos_geom_gix on public.cp_poligonos using gist (geom);
create index if not exists cp_poligonos_entidad_idx on public.cp_poligonos (entidad);

alter table public.cp_poligonos enable row level security;

drop policy if exists "cps: leer autenticados" on public.cp_poligonos;
create policy "cps: leer autenticados"
  on public.cp_poligonos for select
  to authenticated
  using (true);

drop policy if exists "cps: insertar admin" on public.cp_poligonos;
create policy "cps: insertar admin"
  on public.cp_poligonos for insert
  to authenticated
  with check (public.es_admin());

drop policy if exists "cps: actualizar admin" on public.cp_poligonos;
create policy "cps: actualizar admin"
  on public.cp_poligonos for update
  to authenticated
  using (public.es_admin());

drop policy if exists "cps: borrar admin" on public.cp_poligonos;
create policy "cps: borrar admin"
  on public.cp_poligonos for delete
  to authenticated
  using (public.es_admin());

-- Carga por lotes desde /admin. security invoker: las políticas de
-- arriba limitan la escritura a admins.
create or replace function public.admin_upsert_cps(p_entidad text, p_cps jsonb)
returns int
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
begin
  if p_entidad !~ '^\d{2}$' then
    raise exception 'Entidad inválida: usa la clave INEGI de dos dígitos';
  end if;
  if coalesce(jsonb_array_length(p_cps), 0) = 0
     or jsonb_array_length(p_cps) > 300 then
    raise exception 'Lote inválido: manda entre 1 y 300 CPs';
  end if;

  insert into public.cp_poligonos (codigo_postal, entidad, geom)
  select
    r ->> 'codigo_postal',
    p_entidad,
    ST_Multi(ST_CollectionExtract(ST_MakeValid(
      ST_SetSRID(ST_GeomFromGeoJSON(r -> 'geometria'), 4326)
    ), 3))
  from jsonb_array_elements(p_cps) as r
  on conflict (codigo_postal) do update set
    entidad = excluded.entidad,
    geom = excluded.geom;

  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_upsert_cps(text, jsonb) from public, anon;
grant execute on function public.admin_upsert_cps(text, jsonb) to authenticated;

-- Resumen de entidades con CPs cargados, para /admin.
create or replace function public.cps_resumen()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'entidad', entidad,
    'cps', n
  ) order by entidad), '[]'::jsonb)
  from (
    select entidad, count(*) as n
    from public.cp_poligonos
    group by entidad
  ) t;
$$;

revoke execute on function public.cps_resumen() from public, anon;
grant execute on function public.cps_resumen() to authenticated;

-- Busca los polígonos de una lista de CPs. Regresa encontrados (con
-- bbox y, opcionalmente, geometría GeoJSON para dibujar en el mapa)
-- y la lista de no encontrados — un CP inexistente no bloquea al resto.
create or replace function public.buscar_cps(
  p_cps text[],
  p_incluir_geometria boolean default true
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_enc jsonb;
  v_no jsonb;
begin
  if coalesce(array_length(p_cps, 1), 0) = 0 or array_length(p_cps, 1) > 500 then
    raise exception 'Manda entre 1 y 500 códigos postales';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'codigo_postal', c.codigo_postal,
    'entidad', c.entidad,
    'bbox', jsonb_build_object(
      'north', ST_YMax(c.geom), 'south', ST_YMin(c.geom),
      'east', ST_XMax(c.geom), 'west', ST_XMin(c.geom)
    ),
    'geometria', case when p_incluir_geometria
      then ST_AsGeoJSON(c.geom, 5)::jsonb end
  ) order by c.codigo_postal), '[]'::jsonb)
  into v_enc
  from public.cp_poligonos c
  where c.codigo_postal = any(p_cps);

  select coalesce(jsonb_agg(cp order by cp), '[]'::jsonb)
  into v_no
  from unnest(p_cps) as cp
  where not exists (
    select 1 from public.cp_poligonos c where c.codigo_postal = cp
  );

  return jsonb_build_object('encontrados', v_enc, 'no_encontrados', v_no);
end;
$$;

revoke execute on function public.buscar_cps(text[], boolean) from public, anon;
grant execute on function public.buscar_cps(text[], boolean) to authenticated;

-- Filtro espacial: de una lista de puntos [{id, lat, lng}], regresa
-- SOLO los que caen dentro de alguno de los CPs pedidos, con el CP
-- que los contiene ([{id, cp}]). Un punto en la frontera de dos CPs
-- se asigna al de clave menor.
create or replace function public.puntos_en_cps(
  p_cps text[],
  p_puntos jsonb
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_res jsonb;
begin
  if coalesce(array_length(p_cps, 1), 0) = 0 or array_length(p_cps, 1) > 500 then
    raise exception 'Manda entre 1 y 500 códigos postales';
  end if;
  if coalesce(jsonb_array_length(p_puntos), 0) = 0
     or jsonb_array_length(p_puntos) > 5000 then
    raise exception 'Manda entre 1 y 5000 puntos';
  end if;

  with pts as (
    select p ->> 'id' as id,
      ST_SetSRID(ST_MakePoint((p ->> 'lng')::float, (p ->> 'lat')::float), 4326) as g
    from jsonb_array_elements(p_puntos) as p
  ),
  sel as (
    select distinct on (pts.id) pts.id, c.codigo_postal
    from pts
    join public.cp_poligonos c
      on c.codigo_postal = any(p_cps)
     and c.geom && pts.g
     and ST_Intersects(c.geom, pts.g)
    order by pts.id, c.codigo_postal
  )
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'cp', codigo_postal)), '[]'::jsonb)
  into v_res from sel;

  return v_res;
end;
$$;

revoke execute on function public.puntos_en_cps(text[], jsonb) from public, anon;
grant execute on function public.puntos_en_cps(text[], jsonb) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 8b — cobertura por celdas en el modo por CP
-- ============================================================

-- Filtro de celdas de cobertura: de una lista de celdas circulares
-- [{lat, lng, radio_m}], regresa los ÍNDICES (base 0, en el orden
-- recibido) de las que intersectan el polígono REAL de alguno de los
-- CPs pedidos. Las celdas del bounding box que caen fuera del
-- polígono se descartan aquí, sin gastar llamadas a Google.
create or replace function public.celdas_en_cps(
  p_cps text[],
  p_celdas jsonb
)
returns int[]
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_res int[];
begin
  if coalesce(array_length(p_cps, 1), 0) = 0 or array_length(p_cps, 1) > 500 then
    raise exception 'Manda entre 1 y 500 códigos postales';
  end if;
  if coalesce(jsonb_array_length(p_celdas), 0) = 0
     or jsonb_array_length(p_celdas) > 2000 then
    raise exception 'Manda entre 1 y 2000 celdas';
  end if;

  select coalesce(array_agg(idx order by idx), '{}')
  into v_res
  from (
    select (c.ordinality - 1)::int as idx
    from jsonb_array_elements(p_celdas) with ordinality as c
    where exists (
      select 1 from public.cp_poligonos cp
      where cp.codigo_postal = any(p_cps)
        and ST_DWithin(
          cp.geom::geography,
          ST_SetSRID(ST_MakePoint(
            (c.value ->> 'lng')::float, (c.value ->> 'lat')::float
          ), 4326)::geography,
          least(greatest((c.value ->> 'radio_m')::float, 10), 50000)
        )
    )
  ) t;

  return v_res;
end;
$$;

revoke execute on function public.celdas_en_cps(text[], jsonb) from public, anon;
grant execute on function public.celdas_en_cps(text[], jsonb) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 9 — geometrías válidas (reparación una vez)
-- ============================================================
-- La simplificación de la ingesta puede dejar self-intersections;
-- una geometría inválida hace tronar ST_Intersection en
-- calcular_universos para cualquier zona que la toque. Los upserts
-- de arriba ya escriben con ST_MakeValid; esto repara lo cargado
-- antes de esta migración (aplicado al proyecto el 2026-08-27:
-- 29 AGEBs y 180 CPs reparados).

update public.agebs
set geom = extensions.ST_Multi(extensions.ST_CollectionExtract(extensions.ST_MakeValid(geom), 3))
where not extensions.ST_IsValid(geom);

update public.cp_poligonos
set geom = extensions.ST_Multi(extensions.ST_CollectionExtract(extensions.ST_MakeValid(geom), 3))
where not extensions.ST_IsValid(geom);


-- ============================================================
-- MIGRACIÓN FASE 10 — catálogo CP → colonias (Correos de México)
-- ============================================================

create table if not exists public.cp_colonias (
  codigo_postal text not null check (codigo_postal ~ '^\d{5}$'),
  colonia text not null,
  tipo_asentamiento text,
  municipio text,
  estado text,
  primary key (codigo_postal, colonia)
);

create index if not exists cp_colonias_cp_idx on public.cp_colonias (codigo_postal);

alter table public.cp_colonias enable row level security;

drop policy if exists "colonias: leer autenticados" on public.cp_colonias;
create policy "colonias: leer autenticados"
  on public.cp_colonias for select
  to authenticated
  using (true);

drop policy if exists "colonias: escribir admin" on public.cp_colonias;
create policy "colonias: escribir admin"
  on public.cp_colonias for all
  to authenticated
  using (public.es_admin())
  with check (public.es_admin());

create or replace function public.admin_upsert_colonias(p_colonias jsonb)
returns int
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_n int;
begin
  if coalesce(jsonb_array_length(p_colonias), 0) = 0
     or jsonb_array_length(p_colonias) > 2000 then
    raise exception 'Lote inválido: manda entre 1 y 2000 colonias';
  end if;

  insert into public.cp_colonias
    (codigo_postal, colonia, tipo_asentamiento, municipio, estado)
  select
    r ->> 'codigo_postal',
    r ->> 'colonia',
    r ->> 'tipo_asentamiento',
    r ->> 'municipio',
    r ->> 'estado'
  from jsonb_array_elements(p_colonias) as r
  on conflict (codigo_postal, colonia) do update set
    tipo_asentamiento = excluded.tipo_asentamiento,
    municipio = excluded.municipio,
    estado = excluded.estado;

  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_upsert_colonias(jsonb) from public, anon;
grant execute on function public.admin_upsert_colonias(jsonb) to authenticated;

-- buscar_cps con datos del catálogo para el popup del mapa:
-- colonias (máx 6), total_colonias, municipio y estado.
create or replace function public.buscar_cps(
  p_cps text[],
  p_incluir_geometria boolean default true
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_enc jsonb;
  v_no jsonb;
begin
  if coalesce(array_length(p_cps, 1), 0) = 0 or array_length(p_cps, 1) > 500 then
    raise exception 'Manda entre 1 y 500 códigos postales';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'codigo_postal', c.codigo_postal,
    'entidad', c.entidad,
    'bbox', jsonb_build_object(
      'north', ST_YMax(c.geom), 'south', ST_YMin(c.geom),
      'east', ST_XMax(c.geom), 'west', ST_XMin(c.geom)
    ),
    'geometria', case when p_incluir_geometria
      then ST_AsGeoJSON(c.geom, 5)::jsonb end,
    'colonias', (
      select jsonb_agg(s.colonia order by s.colonia)
      from (
        select k.colonia from public.cp_colonias k
        where k.codigo_postal = c.codigo_postal
        order by k.colonia limit 6
      ) s
    ),
    'total_colonias', (
      select count(*) from public.cp_colonias k
      where k.codigo_postal = c.codigo_postal
    ),
    'municipio', (
      select k.municipio from public.cp_colonias k
      where k.codigo_postal = c.codigo_postal limit 1
    ),
    'estado', (
      select k.estado from public.cp_colonias k
      where k.codigo_postal = c.codigo_postal limit 1
    )
  ) order by c.codigo_postal), '[]'::jsonb)
  into v_enc
  from public.cp_poligonos c
  where c.codigo_postal = any(p_cps);

  select coalesce(jsonb_agg(cp order by cp), '[]'::jsonb)
  into v_no
  from unnest(p_cps) as cp
  where not exists (
    select 1 from public.cp_poligonos c where c.codigo_postal = cp
  );

  return jsonb_build_object('encontrados', v_enc, 'no_encontrados', v_no);
end;
$$;

revoke execute on function public.buscar_cps(text[], boolean) from public, anon;
grant execute on function public.buscar_cps(text[], boolean) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 12 — población rural por localidad (ITER 2020)
-- ============================================================
-- La base demográfica solo tenía AGEBs URBANAS (RESAGEBURB): las
-- localidades rurales (<2,500 hab) aportaban población CERO a los
-- universos aunque tienen habitantes. Se complementa con las
-- localidades del ITER 2020 (INEGI) como PUNTOS con población, que
-- se SUMAN cuando caen dentro de la geometría del análisis. No hay
-- doble conteo: el ITER que se carga excluye localidades urbanas.
-- El NSE sigue siendo SOLO urbano (el ITER no trae las variables del
-- proxy) — se anota en la metodología, no se inventa.

create table if not exists public.localidades_rurales (
  cvegeo text primary key,          -- EE+MMM+LLLL (9 chars)
  entidad text not null,            -- clave de entidad "09", "15", …
  nom_ent text,
  mun text,
  nom_mun text,
  loc text,
  nom_loc text,
  pobtot int,
  pobfem int,
  pobmas int,
  p_18ymas int,                     -- null = confidencial INEGI (no cero)
  p_18a24 int,
  p_60ymas int,
  vivtot int,
  tvivhab int,
  geom extensions.geometry(Point, 4326) not null
);

create index if not exists localidades_rurales_geom_gix
  on public.localidades_rurales using gist (geom);
create index if not exists localidades_rurales_entidad_idx
  on public.localidades_rurales (entidad);

alter table public.localidades_rurales enable row level security;

drop policy if exists "localidades: leer autenticados" on public.localidades_rurales;
create policy "localidades: leer autenticados"
  on public.localidades_rurales for select
  to authenticated
  using (true);

drop policy if exists "localidades: insertar admin" on public.localidades_rurales;
create policy "localidades: insertar admin"
  on public.localidades_rurales for insert
  to authenticated
  with check (public.es_admin());

drop policy if exists "localidades: actualizar admin" on public.localidades_rurales;
create policy "localidades: actualizar admin"
  on public.localidades_rurales for update
  to authenticated
  using (public.es_admin());

drop policy if exists "localidades: borrar admin" on public.localidades_rurales;
create policy "localidades: borrar admin"
  on public.localidades_rurales for delete
  to authenticated
  using (public.es_admin());

-- Carga por lotes desde /admin. security invoker: las políticas de
-- arriba limitan la escritura a admins. Valores confidenciales del
-- ITER llegan como null (celda vacía), NUNCA como cero.
create or replace function public.admin_upsert_localidades(p_localidades jsonb)
returns int
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
begin
  if coalesce(jsonb_array_length(p_localidades), 0) = 0
     or jsonb_array_length(p_localidades) > 5000 then
    raise exception 'Lote inválido: manda entre 1 y 5000 localidades';
  end if;

  insert into public.localidades_rurales
    (cvegeo, entidad, nom_ent, mun, nom_mun, loc, nom_loc,
     pobtot, pobfem, pobmas, p_18ymas, p_18a24, p_60ymas,
     vivtot, tvivhab, geom)
  select
    r ->> 'cvegeo',
    r ->> 'entidad',
    r ->> 'nom_ent',
    r ->> 'mun',
    r ->> 'nom_mun',
    r ->> 'loc',
    r ->> 'nom_loc',
    (r ->> 'pobtot')::int,
    (r ->> 'pobfem')::int,
    (r ->> 'pobmas')::int,
    (r ->> 'p_18ymas')::int,
    (r ->> 'p_18a24')::int,
    (r ->> 'p_60ymas')::int,
    (r ->> 'vivtot')::int,
    (r ->> 'tvivhab')::int,
    ST_SetSRID(ST_MakePoint((r ->> 'lng')::float, (r ->> 'lat')::float), 4326)
  from jsonb_array_elements(p_localidades) as r
  on conflict (cvegeo) do update set
    entidad = excluded.entidad, nom_ent = excluded.nom_ent,
    mun = excluded.mun, nom_mun = excluded.nom_mun,
    loc = excluded.loc, nom_loc = excluded.nom_loc,
    pobtot = excluded.pobtot, pobfem = excluded.pobfem,
    pobmas = excluded.pobmas, p_18ymas = excluded.p_18ymas,
    p_18a24 = excluded.p_18a24, p_60ymas = excluded.p_60ymas,
    vivtot = excluded.vivtot, tvivhab = excluded.tvivhab,
    geom = excluded.geom;

  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_upsert_localidades(jsonb) from public, anon;
grant execute on function public.admin_upsert_localidades(jsonb) to authenticated;

-- Resumen para /admin: total nacional y desglose por entidad.
create or replace function public.localidades_resumen()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'total', coalesce(sum(n), 0),
    'poblacion', coalesce(sum(pob), 0),
    'entidades', count(*)
  )
  from (
    select entidad, count(*) as n, sum(pobtot) as pob
    from public.localidades_rurales
    group by entidad
  ) t;
$$;

revoke execute on function public.localidades_resumen() from public, anon;
grant execute on function public.localidades_resumen() to authenticated;

-- calcular_universos ampliado (fase 12): SUMA la población rural de
-- las localidades ITER cuyo punto cae dentro de la unión de
-- geometrías (ST_Within). Agrega a `total`:
--   pob_urbana / pob_rural           desglose del universo total
--   adultos18_urbana / adultos18_rural
-- y al nivel raíz `rurales` (conteo de localidades sumadas).
-- El NSE (proxy y distribución) sigue siendo SOLO URBANO: el ITER no
-- trae las variables del proxy — se anota en la metodología.
-- Edades: p_18a24 y p_60ymas del ITER son directos; 25-59 se deriva;
-- el bloque 60+ rural se reparte 60-64/65+ con estructura nacional
-- (0.327/0.673, espejo de lib/edades.ts) para que los seis rangos
-- SIGAN sumando 100% del universo 18+.
create or replace function public.calcular_universos(
  p_geocercas jsonb,
  p_incluir_agebs boolean default false
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
  v_total jsonb;
  v_por jsonb := '[]'::jsonb;
  v_por_ageb jsonb := '[]'::jsonb;
  v_agebs jsonb := null;
  v_count_agebs int;
  v_count_rurales int;
begin
  v_n := coalesce(jsonb_array_length(p_geocercas), 0);
  if v_n = 0 or v_n > 2000 then
    return jsonb_build_object('disponible', false, 'motivo', 'geocercas_invalidas');
  end if;

  with gc as (
    select
      coalesce(g.value->>'id', g.ordinality::text) as gid,
      case
        when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
  ),
  un as (select ST_Union(geom) as geom from gc),
  inter as (
    select a.cvegeo, a.pobtot, a.pobfem, a.pobmas, a.p_18ymas, a.p_18a24,
           a.p_60ymas, a.tvivhab, a.nse_proxy,
           -- fase 11: 65+ por fila — censal si existe, si no reparto
           -- nacional del bloque 60+ (0.673, espejo de lib/edades.ts)
           coalesce(a.pob65_mas, coalesce(a.p_60ymas, 0) * 0.673) as p65_fila,
           ST_Area(ST_Intersection(a.geom, un.geom)::geography)
             / nullif(ST_Area(a.geom::geography), 0) as frac
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
  ),
  agg as (
    select
      count(*) as n,
      round(coalesce(sum(pobtot * frac), 0))::int as poblacion,
      round(coalesce(sum(p_18ymas * frac), 0))::int as adultos18,
      round(coalesce(sum(tvivhab * frac), 0))::int as viviendas,
      round(sum(pobfem * frac))::int as pobfem,
      round(sum(pobmas * frac))::int as pobmas,
      round((sum(nse_proxy * coalesce(pobtot,0) * frac)
        / nullif(sum(case when nse_proxy is not null then coalesce(pobtot,0) * frac end), 0))::numeric, 1) as nse_proxy,
      nullif(sum(p_18ymas * frac), 0) as base18,
      sum(p_18a24 * frac) as n_18a24,
      sum(greatest(coalesce(p_18ymas,0) - coalesce(p_18a24,0) - coalesce(p_60ymas,0), 0) * frac) as n_25a59,
      sum(p_60ymas * frac) as n_60ymas,
      sum(p65_fila * frac) as n_65ymas,
      sum(greatest(coalesce(p_60ymas,0) - p65_fila, 0) * frac) as n_60a64,
      nullif(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy is not null), 0) as w_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 75), 0) as w_ab,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 65 and nse_proxy < 75), 0) as w_cmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 55 and nse_proxy < 65), 0) as w_c,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 45 and nse_proxy < 55), 0) as w_cmenos,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 35 and nse_proxy < 45), 0) as w_dmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy < 35), 0) as w_de
    from inter where frac > 0
  ),
  -- localidades rurales (ITER 2020): puntos DENTRO de la unión. Los
  -- valores confidenciales son null: cuentan cero al sumar (sum los
  -- ignora) y no distorsionan promedios (aquí solo hay sumas).
  rur as (
    select
      count(*) as n_loc,
      round(coalesce(sum(l.pobtot), 0))::int as poblacion,
      round(coalesce(sum(l.p_18ymas), 0))::int as adultos18,
      round(coalesce(sum(l.tvivhab), 0))::int as viviendas,
      sum(l.pobfem) as pobfem_sum,
      sum(l.pobmas) as pobmas_sum,
      coalesce(sum(l.p_18a24), 0)::numeric as n_18a24,
      coalesce(sum(greatest(coalesce(l.p_18ymas,0) - coalesce(l.p_18a24,0) - coalesce(l.p_60ymas,0), 0)), 0)::numeric as n_25a59,
      coalesce(sum(l.p_60ymas), 0)::numeric as n_60ymas,
      coalesce(sum(l.p_18ymas), 0)::numeric as base18
    from public.localidades_rurales l, un
    where un.geom is not null and l.geom && un.geom and ST_Within(l.geom, un.geom)
  )
  select agg.n, rur.n_loc, jsonb_build_object(
    'poblacion', agg.poblacion + rur.poblacion,
    'adultos18', agg.adultos18 + rur.adultos18,
    'viviendas', agg.viviendas + rur.viviendas,
    'pobfem', case when agg.pobfem is not null or rur.pobfem_sum is not null
      then coalesce(agg.pobfem, 0) + round(coalesce(rur.pobfem_sum, 0))::int end,
    'pobmas', case when agg.pobmas is not null or rur.pobmas_sum is not null
      then coalesce(agg.pobmas, 0) + round(coalesce(rur.pobmas_sum, 0))::int end,
    'pob_urbana', agg.poblacion,
    'pob_rural', rur.poblacion,
    'adultos18_urbana', agg.adultos18,
    'adultos18_rural', rur.adultos18,
    'nse_proxy', agg.nse_proxy,
    'pct_18a24', round((100.0 * (coalesce(agg.n_18a24, 0) + rur.n_18a24)
      / nullif(agg.poblacion + rur.poblacion, 0))::numeric, 1),
    'pct_60ymas', round((100.0 * (coalesce(agg.n_60ymas, 0) + rur.n_60ymas)
      / nullif(agg.poblacion + rur.poblacion, 0))::numeric, 1),
    'edades', case when coalesce(agg.base18, 0) + rur.base18 > 0 then jsonb_build_object(
      'pct_18a24', round((100.0 * (coalesce(agg.n_18a24, 0) + rur.n_18a24) / (coalesce(agg.base18, 0) + rur.base18))::numeric, 1),
      'pct_25a59', round((100.0 * (coalesce(agg.n_25a59, 0) + rur.n_25a59) / (coalesce(agg.base18, 0) + rur.base18))::numeric, 1),
      'pct_60a64', round((100.0 * (coalesce(agg.n_60a64, 0) + rur.n_60ymas * 0.327) / (coalesce(agg.base18, 0) + rur.base18))::numeric, 1),
      'pct_65ymas', round((100.0 * (coalesce(agg.n_65ymas, 0) + rur.n_60ymas * 0.673) / (coalesce(agg.base18, 0) + rur.base18))::numeric, 1),
      'pct_60ymas', round((100.0 * (coalesce(agg.n_60ymas, 0) + rur.n_60ymas) / (coalesce(agg.base18, 0) + rur.base18))::numeric, 1)
    ) end,
    'nse_dist', case when agg.w_nse is not null then jsonb_build_object(
      'ab', round((100.0 * agg.w_ab / agg.w_nse)::numeric, 1),
      'c_mas', round((100.0 * agg.w_cmas / agg.w_nse)::numeric, 1),
      'c', round((100.0 * agg.w_c / agg.w_nse)::numeric, 1),
      'c_menos', round((100.0 * agg.w_cmenos / agg.w_nse)::numeric, 1),
      'd_mas', round((100.0 * agg.w_dmas / agg.w_nse)::numeric, 1),
      'de', round((100.0 * agg.w_de / agg.w_nse)::numeric, 1)
    ) end
  )
  into v_count_agebs, v_count_rurales, v_total
  from agg, rur;

  -- sin AGEBs urbanas Y sin localidades rurales = falta cargar datos;
  -- con cualquiera de las dos el universo sí se calcula
  if coalesce(v_count_agebs, 0) = 0 and coalesce(v_count_rurales, 0) = 0 then
    return jsonb_build_object('disponible', false, 'motivo', 'sin_agebs');
  end if;

  -- tabla de detalle por AGEB (población interpolada dentro de la zona)
  with gc as (
    select case
      when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
        (g.value->'viewport'->>'west')::float,
        (g.value->'viewport'->>'south')::float,
        (g.value->'viewport'->>'east')::float,
        (g.value->'viewport'->>'north')::float, 4326)
      else (ST_Buffer(
        ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
        least(greatest((g.value->>'radio_m')::float, 10), 100000)
      ))::geometry
    end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
  ),
  un as (select ST_Union(geom) as geom from gc),
  filas as (
    select a.cvegeo,
      round(coalesce(a.pobtot, 0) * ST_Area(ST_Intersection(a.geom, un.geom)::geography)
        / nullif(ST_Area(a.geom::geography), 0))::int as poblacion,
      a.nse_proxy
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
    order by 2 desc nulls last
    limit 300
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'cvegeo', cvegeo, 'poblacion', poblacion, 'nse_proxy', nse_proxy
  )), '[]'::jsonb)
  into v_por_ageb from filas;

  if v_n <= 200 then
    with gc as (
      select
        coalesce(g.value->>'id', g.ordinality::text) as gid,
        g.ordinality as orden,
        case
          when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
            (g.value->'viewport'->>'west')::float,
            (g.value->'viewport'->>'south')::float,
            (g.value->'viewport'->>'east')::float,
            (g.value->'viewport'->>'north')::float, 4326)
          else (ST_Buffer(
            ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
            least(greatest((g.value->>'radio_m')::float, 10), 100000)
          ))::geometry
        end as geom
      from jsonb_array_elements(p_geocercas) with ordinality as g
    ),
    porg as (
      select gc.gid, gc.orden,
        round(coalesce(sum(a.pobtot * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0)), 0))::int as poblacion,
        round(coalesce(sum(a.p_18ymas * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0)), 0))::int as adultos18,
        round((sum(a.nse_proxy * coalesce(a.pobtot,0) * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0))
          / nullif(sum(case when a.nse_proxy is not null then coalesce(a.pobtot,0) * ST_Area(ST_Intersection(a.geom, gc.geom)::geography) / nullif(ST_Area(a.geom::geography),0) end), 0))::numeric, 1) as nse_proxy
      from gc
      left join public.agebs a on a.geom && gc.geom and ST_Intersects(a.geom, gc.geom)
      group by gc.gid, gc.orden
    ),
    -- rural por geocerca: puntos dentro de CADA geocerca (para que la
    -- barra de población por zona/CP cuadre con el total combinado)
    porr as (
      select gc.gid,
        round(coalesce(sum(l.pobtot), 0))::int as pob_r,
        round(coalesce(sum(l.p_18ymas), 0))::int as ad_r
      from gc
      left join public.localidades_rurales l
        on l.geom && gc.geom and ST_Within(l.geom, gc.geom)
      group by gc.gid
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', porg.gid,
      'poblacion', porg.poblacion + coalesce(porr.pob_r, 0),
      'adultos18', porg.adultos18 + coalesce(porr.ad_r, 0),
      'nse_proxy', porg.nse_proxy
    ) order by porg.orden), '[]'::jsonb)
    into v_por from porg left join porr on porr.gid = porg.gid;
  end if;

  if p_incluir_agebs then
    with gc as (
      select case
        when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
      from jsonb_array_elements(p_geocercas) with ordinality as g
    ),
    un as (select ST_Union(geom) as geom from gc),
    sel as (
      select a.cvegeo, a.pobtot, a.nse_proxy, a.geom
      from public.agebs a, un
      where a.geom && un.geom and ST_Intersects(a.geom, un.geom)
      order by a.pobtot desc nulls last
      limit 1500
    )
    select jsonb_agg(jsonb_build_object(
      'cvegeo', cvegeo, 'pobtot', pobtot, 'nse_proxy', nse_proxy,
      'geometria', ST_AsGeoJSON(geom, 5)::jsonb
    ))
    into v_agebs from sel;
  end if;

  return jsonb_build_object(
    'disponible', true,
    'agebs', v_count_agebs,
    'rurales', v_count_rurales,
    'total', v_total,
    'por_geocerca', v_por,
    'por_ageb', v_por_ageb,
    'agebs_geo', v_agebs
  );
end;
$$;

revoke execute on function public.calcular_universos(jsonb, boolean) from public, anon;
grant execute on function public.calcular_universos(jsonb, boolean) to authenticated;


-- ============================================================
-- MIGRACIÓN FASE 13 — universos a escala (lotes de geocercas)
-- ============================================================
-- Con cientos/miles de buffers dispersos a nivel nacional, la
-- interpolación areal de calcular_universos sobre la UNIÓN completa
-- excede el timeout (la unión abarca todo el país y el bbox && deja
-- de filtrar). Solución: el cliente agrupa las geocercas POR
-- PROXIMIDAD en lotes chicos, llama este RPC por lote (cada unión es
-- local y el índice GIST sí filtra) y AGREGA las sumas crudas al
-- final. Este RPC regresa SUMAS CRUDAS (no porcentajes) para que la
-- agregación entre lotes sea exacta — las identidades de edades se
-- conservan y los seis rangos siguen sumando 100% del universo 18+.
-- La deduplicación de traslapes ocurre DENTRO de cada lote (ST_Union
-- por lote); agrupando por proximidad los lotes no se traslapan.
create or replace function public.calcular_universos_crudo(p_geocercas jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v jsonb;
begin
  if coalesce(jsonb_array_length(p_geocercas), 0) = 0
     or jsonb_array_length(p_geocercas) > 500 then
    return jsonb_build_object('ok', false, 'motivo', 'geocercas_invalidas');
  end if;

  with gc as (
    select case
      when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
      when g.value ? 'viewport' then ST_MakeEnvelope(
        (g.value->'viewport'->>'west')::float,
        (g.value->'viewport'->>'south')::float,
        (g.value->'viewport'->>'east')::float,
        (g.value->'viewport'->>'north')::float, 4326)
      else (ST_Buffer(
        ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
        least(greatest((g.value->>'radio_m')::float, 10), 100000)
      ))::geometry
    end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
  ),
  un as (select ST_Union(geom) as geom from gc),
  inter as (
    select a.pobtot, a.pobfem, a.pobmas, a.p_18ymas, a.p_18a24,
           a.p_60ymas, a.tvivhab, a.nse_proxy,
           coalesce(a.pob65_mas, coalesce(a.p_60ymas, 0) * 0.673) as p65_fila,
           ST_Area(ST_Intersection(a.geom, un.geom)::geography)
             / nullif(ST_Area(a.geom::geography), 0) as frac
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
  ),
  agg as (
    select
      count(*) as n,
      coalesce(sum(pobtot * frac), 0) as pob,
      coalesce(sum(p_18ymas * frac), 0) as adultos,
      coalesce(sum(tvivhab * frac), 0) as viv,
      sum(pobfem * frac) as pobfem,
      sum(pobmas * frac) as pobmas,
      coalesce(sum(p_18a24 * frac), 0) as e18a24,
      coalesce(sum(greatest(coalesce(p_18ymas,0) - coalesce(p_18a24,0) - coalesce(p_60ymas,0), 0) * frac), 0) as e25a59,
      coalesce(sum(greatest(coalesce(p_60ymas,0) - p65_fila, 0) * frac), 0) as e60a64,
      coalesce(sum(p65_fila * frac), 0) as e65,
      coalesce(sum(p_60ymas * frac), 0) as e60,
      coalesce(sum(nse_proxy * coalesce(pobtot,0) * frac), 0) as s_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy is not null), 0) as w_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 75), 0) as w_ab,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 65 and nse_proxy < 75), 0) as w_cmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 55 and nse_proxy < 65), 0) as w_c,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 45 and nse_proxy < 55), 0) as w_cmenos,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 35 and nse_proxy < 45), 0) as w_dmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy < 35), 0) as w_de
    from inter where frac > 0
  ),
  rur as (
    select
      count(*) as n_loc,
      coalesce(sum(l.pobtot), 0) as pob,
      coalesce(sum(l.p_18ymas), 0) as adultos,
      coalesce(sum(l.tvivhab), 0) as viv,
      sum(l.pobfem) as pobfem,
      sum(l.pobmas) as pobmas,
      coalesce(sum(l.p_18a24), 0) as e18a24,
      coalesce(sum(greatest(coalesce(l.p_18ymas,0) - coalesce(l.p_18a24,0) - coalesce(l.p_60ymas,0), 0)), 0) as e25a59,
      coalesce(sum(l.p_60ymas), 0) as e60
    from public.localidades_rurales l, un
    where un.geom is not null and l.geom && un.geom and ST_Within(l.geom, un.geom)
  )
  select jsonb_build_object(
    'ok', true,
    'agebs', agg.n,
    'rurales', rur.n_loc,
    'pob_u', agg.pob, 'adultos_u', agg.adultos, 'viv_u', agg.viv,
    'pobfem_u', agg.pobfem, 'pobmas_u', agg.pobmas,
    'e18a24_u', agg.e18a24, 'e25a59_u', agg.e25a59,
    'e60a64_u', agg.e60a64, 'e65_u', agg.e65, 'e60_u', agg.e60,
    's_nse', agg.s_nse,
    'w_nse', agg.w_nse, 'w_ab', agg.w_ab, 'w_cmas', agg.w_cmas,
    'w_c', agg.w_c, 'w_cmenos', agg.w_cmenos, 'w_dmas', agg.w_dmas,
    'w_de', agg.w_de,
    'pob_r', rur.pob, 'adultos_r', rur.adultos, 'viv_r', rur.viv,
    'pobfem_r', rur.pobfem, 'pobmas_r', rur.pobmas,
    'e18a24_r', rur.e18a24, 'e25a59_r', rur.e25a59, 'e60_r', rur.e60
  )
  into v from agg, rur;
  return v;
end;
$$;

revoke execute on function public.calcular_universos_crudo(jsonb) from public, anon;
grant execute on function public.calcular_universos_crudo(jsonb) to authenticated;

-- ============================================================
-- MIGRACIÓN FASE 14 — inventario de pantallas OOH/DOOH
-- ============================================================
-- Réplica evolucionada de Plot Matrix: la agencia carga su inventario
-- de pantallas (billboard/espectacular, muro digital, mall, urbano,
-- aeropuerto, transporte) desde /admin y la pestaña OOH cruza por
-- proximidad pantalla ↔ PDVs del cliente (planeación Geo-PDOOH). El
-- cruce corre en el cliente con Haversine; el geom + GIST queda para
-- consultas territoriales (p. ej. universos) sin re-geocodificar.

create table if not exists public.screens (
  clave text primary key,           -- clave única del inventario (upsert)
  nombre text,
  tipo text not null default 'otro',-- espectacular | muro_digital | mall |
                                    -- urbano | aeropuerto | transporte | otro
  medio text,                       -- vendor / propietario de la pantalla
  ciudad text,
  digital boolean,                  -- true digital, false estática, null s/d
  impresiones bigint,               -- impresiones mensuales (opcional)
  costo numeric,                    -- costo mensual (opcional)
  direccion text,
  lote text not null default 'inventario', -- nombre de la carga (listar/borrar)
  lat double precision not null,
  lng double precision not null,
  geom extensions.geometry(Point, 4326) not null,
  created_at timestamptz not null default now()
);

create index if not exists screens_geom_gix
  on public.screens using gist (geom);
create index if not exists screens_lote_idx on public.screens (lote);
create index if not exists screens_tipo_idx on public.screens (tipo);

alter table public.screens enable row level security;

drop policy if exists "screens: leer autenticados" on public.screens;
create policy "screens: leer autenticados"
  on public.screens for select
  to authenticated
  using (true);

drop policy if exists "screens: insertar admin" on public.screens;
create policy "screens: insertar admin"
  on public.screens for insert
  to authenticated
  with check (public.es_admin());

drop policy if exists "screens: actualizar admin" on public.screens;
create policy "screens: actualizar admin"
  on public.screens for update
  to authenticated
  using (public.es_admin());

drop policy if exists "screens: borrar admin" on public.screens;
create policy "screens: borrar admin"
  on public.screens for delete
  to authenticated
  using (public.es_admin());

-- Carga por lotes desde /admin. security invoker: las políticas de
-- arriba limitan la escritura a admins. Upsert por clave: la carga es
-- acumulativa y re-subir un inventario actualiza sus pantallas.
create or replace function public.admin_upsert_screens(p_pantallas jsonb)
returns int
language plpgsql
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
begin
  if coalesce(jsonb_array_length(p_pantallas), 0) = 0
     or jsonb_array_length(p_pantallas) > 2000 then
    raise exception 'Lote inválido: manda entre 1 y 2000 pantallas';
  end if;

  insert into public.screens
    (clave, nombre, tipo, medio, ciudad, digital, impresiones, costo,
     direccion, lote, lat, lng, geom)
  select
    r ->> 'clave',
    r ->> 'nombre',
    coalesce(nullif(r ->> 'tipo', ''), 'otro'),
    r ->> 'medio',
    r ->> 'ciudad',
    (r ->> 'digital')::boolean,
    (r ->> 'impresiones')::bigint,
    (r ->> 'costo')::numeric,
    r ->> 'direccion',
    coalesce(nullif(r ->> 'lote', ''), 'inventario'),
    (r ->> 'lat')::float,
    (r ->> 'lng')::float,
    ST_SetSRID(ST_MakePoint((r ->> 'lng')::float, (r ->> 'lat')::float), 4326)
  from jsonb_array_elements(p_pantallas) as r
  on conflict (clave) do update set
    nombre = excluded.nombre, tipo = excluded.tipo,
    medio = excluded.medio, ciudad = excluded.ciudad,
    digital = excluded.digital, impresiones = excluded.impresiones,
    costo = excluded.costo, direccion = excluded.direccion,
    lote = excluded.lote, lat = excluded.lat, lng = excluded.lng,
    geom = excluded.geom;

  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_upsert_screens(jsonb) from public, anon;
grant execute on function public.admin_upsert_screens(jsonb) to authenticated;

-- Resumen para /admin y la pestaña OOH: un renglón por lote con
-- conteos por tipo y ciudades distintas.
create or replace function public.screens_resumen()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'lote', lote,
        'total', total,
        'digitales', digitales,
        'impresiones', impresiones,
        'ciudades', ciudades,
        'tipos', tipos,
        'cargado', cargado
      )
      order by cargado desc
    ),
    '[]'::jsonb
  )
  from (
    select
      lote,
      count(*) as total,
      count(*) filter (where digital) as digitales,
      coalesce(sum(impresiones), 0) as impresiones,
      count(distinct ciudad) filter (where ciudad is not null) as ciudades,
      (
        select jsonb_object_agg(t.tipo, t.n)
        from (
          select tipo, count(*) as n
          from public.screens s2
          where s2.lote = s.lote
          group by tipo
        ) t
      ) as tipos,
      max(created_at) as cargado
    from public.screens s
    group by lote
  ) resumen;
$$;

revoke execute on function public.screens_resumen() from public, anon;
grant execute on function public.screens_resumen() to authenticated;

-- ============================================================
-- MIGRACIÓN FASE 15 — universos a escala (clip) + cuotas
-- ============================================================
-- (a) calcular_universos_crudo v2: una geocerca puede traer "clip"
--     (círculo lat/lng/radio_m). La geometría queda como la
--     INTERSECCIÓN de la base (viewport/círculo/cp) con el clip: así
--     el cliente subdivide un círculo o viewport GRANDE en celdas
--     chicas EXACTAS (celda ∩ círculo) que se reparten en lotes sin
--     traslape ni doble conteo — mismos totales que la geometría
--     completa, pero cada lote es barato y no excede el timeout.
--     (Validado en vivo: círculo de 12 km CDMX == 40 celdas clipeadas
--     en 2 lotes, población/adultos/edades idénticos al habitante.)
-- (b) app_config: configuración editable desde /admin (tope diario de
--     celdas por usuario). consumir_cuota v2 lee el tope de ahí (el
--     parámetro queda de respaldo) y regresa el tope efectivo.
-- (c) cuota_estado(): saldo del usuario para avisar ANTES de ejecutar.
-- (d) admin_consumo_api(): consumo por usuario hoy y en el mes.

create or replace function public.calcular_universos_crudo(p_geocercas jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v jsonb;
begin
  if coalesce(jsonb_array_length(p_geocercas), 0) = 0
     or jsonb_array_length(p_geocercas) > 500 then
    return jsonb_build_object('ok', false, 'motivo', 'geocercas_invalidas');
  end if;

  with gc as (
    select case
      when g.value ? 'clip' then ST_Intersection(
        base.geom,
        (ST_Buffer(
          ST_SetSRID(ST_MakePoint(
            (g.value->'clip'->>'lng')::float,
            (g.value->'clip'->>'lat')::float), 4326)::geography,
          least(greatest((g.value->'clip'->>'radio_m')::float, 10), 100000)
        ))::geometry
      )
      else base.geom
    end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
    cross join lateral (
      select case
        when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
    ) base
  ),
  un as (select ST_Union(geom) as geom from gc),
  inter as (
    select a.pobtot, a.pobfem, a.pobmas, a.p_18ymas, a.p_18a24,
           a.p_60ymas, a.tvivhab, a.nse_proxy,
           coalesce(a.pob65_mas, coalesce(a.p_60ymas, 0) * 0.673) as p65_fila,
           ST_Area(ST_Intersection(a.geom, un.geom)::geography)
             / nullif(ST_Area(a.geom::geography), 0) as frac
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
  ),
  agg as (
    select
      count(*) as n,
      coalesce(sum(pobtot * frac), 0) as pob,
      coalesce(sum(p_18ymas * frac), 0) as adultos,
      coalesce(sum(tvivhab * frac), 0) as viv,
      sum(pobfem * frac) as pobfem,
      sum(pobmas * frac) as pobmas,
      coalesce(sum(p_18a24 * frac), 0) as e18a24,
      coalesce(sum(greatest(coalesce(p_18ymas,0) - coalesce(p_18a24,0) - coalesce(p_60ymas,0), 0) * frac), 0) as e25a59,
      coalesce(sum(greatest(coalesce(p_60ymas,0) - p65_fila, 0) * frac), 0) as e60a64,
      coalesce(sum(p65_fila * frac), 0) as e65,
      coalesce(sum(p_60ymas * frac), 0) as e60,
      coalesce(sum(nse_proxy * coalesce(pobtot,0) * frac), 0) as s_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy is not null), 0) as w_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 75), 0) as w_ab,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 65 and nse_proxy < 75), 0) as w_cmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 55 and nse_proxy < 65), 0) as w_c,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 45 and nse_proxy < 55), 0) as w_cmenos,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 35 and nse_proxy < 45), 0) as w_dmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy < 35), 0) as w_de
    from inter where frac > 0
  ),
  rur as (
    select
      count(*) as n_loc,
      coalesce(sum(l.pobtot), 0) as pob,
      coalesce(sum(l.p_18ymas), 0) as adultos,
      coalesce(sum(l.tvivhab), 0) as viv,
      sum(l.pobfem) as pobfem,
      sum(l.pobmas) as pobmas,
      coalesce(sum(l.p_18a24), 0) as e18a24,
      coalesce(sum(greatest(coalesce(l.p_18ymas,0) - coalesce(l.p_18a24,0) - coalesce(l.p_60ymas,0), 0)), 0) as e25a59,
      coalesce(sum(l.p_60ymas), 0) as e60
    from public.localidades_rurales l, un
    where un.geom is not null and l.geom && un.geom and ST_Within(l.geom, un.geom)
  )
  select jsonb_build_object(
    'ok', true,
    'agebs', agg.n,
    'rurales', rur.n_loc,
    'pob_u', agg.pob, 'adultos_u', agg.adultos, 'viv_u', agg.viv,
    'pobfem_u', agg.pobfem, 'pobmas_u', agg.pobmas,
    'e18a24_u', agg.e18a24, 'e25a59_u', agg.e25a59,
    'e60a64_u', agg.e60a64, 'e65_u', agg.e65, 'e60_u', agg.e60,
    's_nse', agg.s_nse,
    'w_nse', agg.w_nse, 'w_ab', agg.w_ab, 'w_cmas', agg.w_cmas,
    'w_c', agg.w_c, 'w_cmenos', agg.w_cmenos, 'w_dmas', agg.w_dmas,
    'w_de', agg.w_de,
    'pob_r', rur.pob, 'adultos_r', rur.adultos, 'viv_r', rur.viv,
    'pobfem_r', rur.pobfem, 'pobmas_r', rur.pobmas,
    'e18a24_r', rur.e18a24, 'e25a59_r', rur.e25a59, 'e60_r', rur.e60
  )
  into v from agg, rur;
  return v;
end;
$$;

revoke execute on function public.calcular_universos_crudo(jsonb) from public, anon;
grant execute on function public.calcular_universos_crudo(jsonb) to authenticated;

-- ------------------------------------------------------------
-- app_config: configuración editable desde /admin
-- ------------------------------------------------------------
create table if not exists public.app_config (
  clave text primary key,
  valor jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.app_config enable row level security;

drop policy if exists "config: leer autenticados" on public.app_config;
create policy "config: leer autenticados"
  on public.app_config for select
  to authenticated
  using (true);

drop policy if exists "config: insertar admin" on public.app_config;
create policy "config: insertar admin"
  on public.app_config for insert
  to authenticated
  with check (public.es_admin());

drop policy if exists "config: actualizar admin" on public.app_config;
create policy "config: actualizar admin"
  on public.app_config for update
  to authenticated
  using (public.es_admin());

insert into public.app_config (clave, valor)
values ('cuotas', '{"tope_celdas_dia": 2500}'::jsonb)
on conflict (clave) do nothing;

-- ------------------------------------------------------------
-- consumir_cuota v2: el tope de celdas configurado en app_config
-- MANDA sobre el parámetro (que queda de respaldo). Regresa el tope
-- efectivo para que el mensaje del cliente sea correcto.
-- ------------------------------------------------------------
create or replace function public.consumir_cuota(
  p_tipo text,             -- 'busqueda' | 'celda'
  p_max_busquedas int,
  p_max_celdas int
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v usage_limits%rowtype;
  v_tope_celdas int;
begin
  if v_uid is null then
    return jsonb_build_object('permitido', false, 'motivo', 'sin_sesion');
  end if;

  if exists (select 1 from public.profiles where id = v_uid and rol = 'admin') then
    return jsonb_build_object('permitido', true, 'admin', true);
  end if;

  v_tope_celdas := coalesce(
    (select (valor ->> 'tope_celdas_dia')::int from public.app_config where clave = 'cuotas'),
    p_max_celdas
  );

  insert into public.usage_limits (user_id, date)
  values (v_uid, current_date)
  on conflict (user_id, date) do nothing;

  select * into v
  from public.usage_limits
  where user_id = v_uid and date = current_date
  for update;

  if p_tipo = 'celda' then
    if v.cells_count >= v_tope_celdas then
      return jsonb_build_object(
        'permitido', false,
        'searches_count', v.searches_count,
        'cells_count', v.cells_count,
        'tope_celdas', v_tope_celdas
      );
    end if;
    update public.usage_limits
      set cells_count = cells_count + 1
      where user_id = v_uid and date = current_date;
    v.cells_count := v.cells_count + 1;
  else
    if v.searches_count >= p_max_busquedas then
      return jsonb_build_object(
        'permitido', false,
        'searches_count', v.searches_count,
        'cells_count', v.cells_count,
        'tope_celdas', v_tope_celdas
      );
    end if;
    update public.usage_limits
      set searches_count = searches_count + 1
      where user_id = v_uid and date = current_date;
    v.searches_count := v.searches_count + 1;
  end if;

  return jsonb_build_object(
    'permitido', true,
    'searches_count', v.searches_count,
    'cells_count', v.cells_count,
    'tope_celdas', v_tope_celdas
  );
end;
$$;

revoke execute on function public.consumir_cuota(text, int, int) from public, anon;
grant execute on function public.consumir_cuota(text, int, int) to authenticated;

-- ------------------------------------------------------------
-- cuota_estado(): saldo del usuario actual, para avisar ANTES de
-- ejecutar ("esta búsqueda usará ~N celdas; te quedan M hoy").
-- ------------------------------------------------------------
create or replace function public.cuota_estado()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'es_admin', public.es_admin(),
    'celdas_hoy', coalesce((
      select cells_count from public.usage_limits
      where user_id = auth.uid() and date = current_date
    ), 0),
    'busquedas_hoy', coalesce((
      select searches_count from public.usage_limits
      where user_id = auth.uid() and date = current_date
    ), 0),
    'tope_celdas', coalesce(
      (select (valor ->> 'tope_celdas_dia')::int from public.app_config where clave = 'cuotas'),
      2500
    )
  );
$$;

revoke execute on function public.cuota_estado() from public, anon;
grant execute on function public.cuota_estado() to authenticated;

-- ------------------------------------------------------------
-- admin_consumo_api(): consumo por usuario hoy y en el mes (solo
-- admin), para monitorear el gasto real de la API y calibrar el tope.
-- ------------------------------------------------------------
create or replace function public.admin_consumo_api()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v jsonb;
begin
  if not public.es_admin() then
    return '[]'::jsonb;
  end if;
  select coalesce(jsonb_agg(fila order by celdas_mes desc, celdas_hoy desc), '[]'::jsonb)
  into v
  from (
    select jsonb_build_object(
      'user_id', p.id,
      'email', p.email,
      'nombre', p.nombre,
      'rol', p.rol,
      'celdas_hoy', coalesce(sum(u.cells_count) filter (where u.date = current_date), 0),
      'busquedas_hoy', coalesce(sum(u.searches_count) filter (where u.date = current_date), 0),
      'celdas_mes', coalesce(sum(u.cells_count) filter (where u.date >= date_trunc('month', current_date)), 0),
      'busquedas_mes', coalesce(sum(u.searches_count) filter (where u.date >= date_trunc('month', current_date)), 0)
    ) as fila,
    coalesce(sum(u.cells_count) filter (where u.date >= date_trunc('month', current_date)), 0) as celdas_mes,
    coalesce(sum(u.cells_count) filter (where u.date = current_date), 0) as celdas_hoy
    from public.profiles p
    left join public.usage_limits u on u.user_id = p.id
    group by p.id, p.email, p.nombre, p.rol
    having coalesce(sum(u.cells_count), 0) + coalesce(sum(u.searches_count), 0) > 0
        or p.rol = 'admin'
  ) t;
  return v;
end;
$$;

revoke execute on function public.admin_consumo_api() from public, anon;
grant execute on function public.admin_consumo_api() to authenticated;

-- ============================================================
-- MIGRACIÓN FASE 16 — PLANNER, fundación (F1)
-- ============================================================
-- Modo "Planner" ADITIVO sobre Seeker: proyectos por cliente que
-- organizan levantamientos con rol (POI propio, competencia,
-- proximidad, OOH), guardan todo automáticamente y al final generan
-- el plan completo. Esta fase crea SOLO la estructura: las tablas de
-- historial/censos actuales no se tocan y el modo consulta queda
-- intacto. RLS: cualquier usuario AUTENTICADO del equipo lee y
-- escribe (el login ya es interno de Link Studio) — preparado para
-- afinar por rol en fases posteriores. Validado en vivo: anon ve 0
-- filas y no puede insertar; borrar un proyecto arrastra en cascada
-- sus levantamientos, puntos, universos y estado de plan.

-- ---- proyectos (un plan por cliente)
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  nombre_cliente text not null,
  titulo text,                       -- título opcional del plan
  creado_por uuid not null references public.profiles (id) on delete cascade,
  -- 'cliente' (default) o 'exploracion': plan personal de búsquedas
  -- libres por usuario (v2 F1, reemplaza al modo consulta viejo)
  tipo text not null default 'cliente'
    check (tipo in ('cliente', 'exploracion')),
  status text not null default 'activo'
    check (status in ('activo', 'archivado')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists projects_status_idx on public.projects (status, updated_at desc);
create index if not exists projects_tipo_creado_idx on public.projects (creado_por, tipo);

-- ---- levantamientos dentro del proyecto (la lógica llega en F2/F3)
create table if not exists public.surveys (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  rol text not null
    -- 'exploracion' es LEGADO (fusión Buscador+POIs, oct-2026): los
    -- existentes se migraron a 'poi_propio' con traza en
    -- configuracion.fusionado_de y el código ya no lo crea; sigue
    -- permitido solo para no romper inserts en vuelo
    -- 'geotargeting': cobertura de CPs + bulk de keywords (config jsonb)
    check (rol in ('poi_propio', 'competencia', 'proximidad', 'ooh', 'exploracion', 'geotargeting')),
  fuente text,                       -- google | denue | ambas | inventario
  configuracion jsonb not null default '{}'::jsonb, -- modo, términos, categorías, radio, geografía
  status text not null default 'en_progreso'
    check (status in ('en_progreso', 'completado', 'interrumpido')),
  progreso jsonb,                    -- estado de reanudación (celda/lote)
  created_at timestamptz not null default now()
);
create index if not exists surveys_project_idx on public.surveys (project_id, created_at);

-- ---- puntos levantados (POIs/pantallas de cada levantamiento)
create table if not exists public.survey_points (
  id bigint generated always as identity primary key,
  survey_id uuid not null references public.surveys (id) on delete cascade,
  place_id text not null,
  nombre text not null,
  direccion text,
  lat double precision not null,
  lng double precision not null,
  cp text,
  categoria text,                    -- categoría o término que lo capturó
  metadata jsonb                     -- fuente, estrato, capa, distancia...
);
create index if not exists survey_points_survey_idx on public.survey_points (survey_id);

-- ---- universos demográficos calculados por levantamiento
create table if not exists public.survey_universes (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys (id) on delete cascade,
  resultados jsonb not null,         -- universo, urbano/rural, NSE, edades, zonas
  created_at timestamptz not null default now()
);
create index if not exists survey_universes_survey_idx on public.survey_universes (survey_id);

-- ---- estado del plan (UI + tácticas), uno por proyecto
create table if not exists public.plan_state (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null unique references public.projects (id) on delete cascade,
  estado jsonb not null default '{}'::jsonb,
  tacticas_seleccionadas jsonb,
  updated_at timestamptz not null default now()
);

-- ---- updated_at automático
create or replace function public.tocar_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists projects_tocar_updated on public.projects;
create trigger projects_tocar_updated
  before update on public.projects
  for each row execute function public.tocar_updated_at();

drop trigger if exists plan_state_tocar_updated on public.plan_state;
create trigger plan_state_tocar_updated
  before update on public.plan_state
  for each row execute function public.tocar_updated_at();

-- ---- RLS: equipo completo (autenticados) lee y escribe; anónimos nada
do $$
declare
  t text;
begin
  foreach t in array array['projects', 'surveys', 'survey_points', 'survey_universes', 'plan_state']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "%s: equipo lee" on public.%I', t, t);
    execute format(
      'create policy "%s: equipo lee" on public.%I for select to authenticated using (true)', t, t);
    execute format('drop policy if exists "%s: equipo inserta" on public.%I', t, t);
    execute format(
      'create policy "%s: equipo inserta" on public.%I for insert to authenticated with check (true)', t, t);
    execute format('drop policy if exists "%s: equipo actualiza" on public.%I', t, t);
    execute format(
      'create policy "%s: equipo actualiza" on public.%I for update to authenticated using (true)', t, t);
    execute format('drop policy if exists "%s: equipo borra" on public.%I', t, t);
    execute format(
      'create policy "%s: equipo borra" on public.%I for delete to authenticated using (true)', t, t);
  end loop;
end;
$$;

-- ============================================================
-- MIGRACIÓN FASE 17 — PLANNER F4: universos consolidados
-- ============================================================
-- El universo TOTAL del proyecto: la unión deduplicada de las
-- geometrías de los surveys seleccionados (ST_Union vía la maquinaria
-- de lotes existente — dos surveys sobre Polanco no cuentan a los
-- polanqueños dos veces) y los TRASLAPES entre roles calculados por
-- inclusión-exclusión: pob(A∩B) = pob(A) + pob(B) − pob(A∪B), exacto
-- con las mismas sumas crudas. Validado en vivo (Polanco, círculos de
-- 2 km traslapados): unión 207,297 < suma simple 275,417; traslape
-- 68,119 personas. Cada fila guarda qué surveys la componen y cuándo
-- se calculó (indicador de desactualizado).

create table if not exists public.project_universes (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  tipo text not null check (tipo in ('consolidado', 'traslape')),
  survey_ids jsonb not null default '[]'::jsonb,
  resultados jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists project_universes_project_idx
  on public.project_universes (project_id, tipo);

alter table public.project_universes enable row level security;

drop policy if exists "project_universes: equipo lee" on public.project_universes;
create policy "project_universes: equipo lee"
  on public.project_universes for select to authenticated using (true);
drop policy if exists "project_universes: equipo inserta" on public.project_universes;
create policy "project_universes: equipo inserta"
  on public.project_universes for insert to authenticated with check (true);
drop policy if exists "project_universes: equipo actualiza" on public.project_universes;
create policy "project_universes: equipo actualiza"
  on public.project_universes for update to authenticated using (true);
drop policy if exists "project_universes: equipo borra" on public.project_universes;
create policy "project_universes: equipo borra"
  on public.project_universes for delete to authenticated using (true);

-- ==================================================================
-- FASE 18 — DETALLE POR PUNTO (universo y NSE del buffer individual)
-- Aplicada en vivo como migración fase18_detalle_por_punto.
-- universo_individual: adultos 18+ del buffer del punto con el radio
-- del análisis; nse_dominante: nivel NSE (proxy censal) de su zona.
-- Se calculan batched con por_geocerca del RPC calcular_universos y
-- se persisten para no recalcular en cada export.
-- ==================================================================

alter table public.survey_points
  add column if not exists universo_individual integer,
  add column if not exists nse_dominante text;

-- ==================================================================
-- BLINDAJE DE COSTOS GOOGLE — caché de consultas, log de consumo en
-- MXN, límite global diario y solicitudes de corridas grandes.
-- Aplicada en vivo como migración blindaje_costos.
-- ==================================================================

-- (a) CACHÉ de consultas a Google: misma consulta (método + query +
--     ubicación + radio) dentro del TTL = $0. Compartido por el equipo.
create table if not exists public.google_cache (
  clave text primary key,            -- sha256 de método+parámetros
  metodo text not null,              -- text | nearby | geocode
  consulta text,                     -- legible, para depurar
  resultados jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists google_cache_created_idx
  on public.google_cache (created_at);

alter table public.google_cache enable row level security;
drop policy if exists "cache: leer autenticados" on public.google_cache;
create policy "cache: leer autenticados"
  on public.google_cache for select to authenticated using (true);
drop policy if exists "cache: insertar autenticados" on public.google_cache;
create policy "cache: insertar autenticados"
  on public.google_cache for insert to authenticated with check (true);
drop policy if exists "cache: actualizar autenticados" on public.google_cache;
create policy "cache: actualizar autenticados"
  on public.google_cache for update to authenticated using (true);
drop policy if exists "cache: borrar autenticados" on public.google_cache;
create policy "cache: borrar autenticados"
  on public.google_cache for delete to authenticated using (true);

-- (b) LOG de consumo por llamada a la API (el gasto visible HOY,
--     no en la factura del mes siguiente).
create table if not exists public.api_usage_log (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles (id) on delete set null,
  metodo text not null,              -- text | nearby | geocode | autocomplete_sesion
  contexto text,                     -- 'census: domino''s · MTY', 'planner:competencia', ...
  consultas int not null default 0,  -- llamadas PAGADAS a Google
  de_cache int not null default 0,   -- consultas servidas del caché ($0)
  costo_mxn numeric(12,4) not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists api_usage_log_fecha_idx
  on public.api_usage_log (created_at);
create index if not exists api_usage_log_user_idx
  on public.api_usage_log (user_id, created_at);

alter table public.api_usage_log enable row level security;
drop policy if exists "log api: leer propio o admin" on public.api_usage_log;
create policy "log api: leer propio o admin"
  on public.api_usage_log for select
  using (user_id = auth.uid() or public.es_admin());
-- las escrituras pasan SOLO por la RPC registrar_consumo_api

-- (c) SOLICITUDES de corridas grandes (flujo de aprobación, no bloqueo)
create table if not exists public.run_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles (id) on delete cascade,
  proyecto_id uuid references public.projects (id) on delete set null,
  origen text not null,              -- planner_competencia | censo | censo_cp | origenes
  titulo text not null,
  firma text not null,               -- hash de la config (matching al reintentar)
  configuracion jsonb not null default '{}'::jsonb,
  consultas_estimadas int not null,
  costo_estimado_mxn numeric(12,2) not null,
  status text not null default 'pendiente'
    check (status in ('pendiente','aprobada','rechazada','ejecutada','cancelada')),
  nota_admin text,
  resuelto_por uuid references public.profiles (id),
  resuelto_en timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists run_requests_status_idx
  on public.run_requests (status, created_at desc);
create index if not exists run_requests_user_idx
  on public.run_requests (user_id, firma, status);

alter table public.run_requests enable row level security;
drop policy if exists "solicitudes: leer propio o admin" on public.run_requests;
create policy "solicitudes: leer propio o admin"
  on public.run_requests for select
  using (user_id = auth.uid() or public.es_admin());
drop policy if exists "solicitudes: crear propio" on public.run_requests;
create policy "solicitudes: crear propio"
  on public.run_requests for insert
  with check (user_id = auth.uid());
drop policy if exists "solicitudes: actualizar propio o admin" on public.run_requests;
create policy "solicitudes: actualizar propio o admin"
  on public.run_requests for update
  using (user_id = auth.uid() or public.es_admin());

-- (d) configuración de costos (tarifas por SKU en USD/1000, tipo de
--     cambio, límite global diario y umbral de aprobación) — editable
--     en /admin; las tarifas se calibran contra la consola de Google.
insert into public.app_config (clave, valor)
values ('costos', '{
  "usd_text_por_mil": 32,
  "usd_nearby_por_mil": 32,
  "usd_geocode_por_mil": 5,
  "usd_sesion_autocomplete_por_mil": 17,
  "tipo_cambio_mxn": 18.5,
  "factor_paginacion": 1.5,
  "limite_global_mxn_dia": 500,
  "umbral_aprobacion_consultas": 1500,
  "umbral_aprobacion_mxn": 300
}'::jsonb)
on conflict (clave) do nothing;

-- (e) registrar_consumo_api: log + suma de consultas PAGADAS al tope
--     diario del usuario (unificación: el tope de "celdas" ahora cuenta
--     CONSULTAS a Google; los admin no acumulan tope).
create or replace function public.registrar_consumo_api(
  p_metodo text,
  p_contexto text,
  p_consultas int,
  p_de_cache int,
  p_costo_mxn numeric
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    return;
  end if;
  if coalesce(p_consultas, 0) <= 0 and coalesce(p_de_cache, 0) <= 0 then
    return;
  end if;
  insert into public.api_usage_log (user_id, metodo, contexto, consultas, de_cache, costo_mxn)
  values (
    v_uid,
    left(coalesce(p_metodo, 'desconocido'), 40),
    left(p_contexto, 160),
    greatest(coalesce(p_consultas, 0), 0),
    greatest(coalesce(p_de_cache, 0), 0),
    greatest(coalesce(p_costo_mxn, 0), 0)
  );
  -- las cargas del mapa (maps_js, costo 0) se loguean pero NO
  -- consumen la cuota diaria de celdas del usuario
  if coalesce(p_consultas, 0) > 0
     and coalesce(p_metodo, '') <> 'maps_js'
     and not exists (select 1 from public.profiles where id = v_uid and rol = 'admin') then
    insert into public.usage_limits (user_id, date, cells_count)
    values (v_uid, current_date, p_consultas)
    on conflict (user_id, date) do update
      set cells_count = public.usage_limits.cells_count + excluded.cells_count;
  end if;
end;
$$;

revoke execute on function public.registrar_consumo_api(text, text, int, int, numeric) from public, anon;
grant execute on function public.registrar_consumo_api(text, text, int, int, numeric) to authenticated;

-- (f) verificar_gasto: preflight de una request que pagará ~p_consultas.
--     Aplica el tope diario del usuario (ahora en consultas) y el LÍMITE
--     GLOBAL de la plataforma en MXN. Los admin y las corridas con
--     solicitud APROBADA pueden exceder ambos (la aprobación ES la
--     autorización del gasto).
create or replace function public.verificar_gasto(
  p_consultas int,
  p_solicitud uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_es_admin boolean;
  v_inicio timestamptz := date_trunc('day', now() at time zone 'America/Mexico_City') at time zone 'America/Mexico_City';
  v_cfg jsonb := coalesce((select valor from public.app_config where clave = 'costos'), '{}'::jsonb);
  v_limite numeric := coalesce((v_cfg ->> 'limite_global_mxn_dia')::numeric, 500);
  v_gasto numeric;
  v_tope int := coalesce(
    (select (valor ->> 'tope_celdas_dia')::int from public.app_config where clave = 'cuotas'),
    2500
  );
  v_consumo int;
  v_aprobada boolean := false;
begin
  if v_uid is null then
    return jsonb_build_object('permitido', false, 'motivo', 'sin_sesion');
  end if;
  v_es_admin := exists (select 1 from public.profiles where id = v_uid and rol = 'admin');
  v_gasto := coalesce(
    (select sum(costo_mxn) from public.api_usage_log where created_at >= v_inicio), 0
  );
  v_consumo := coalesce(
    (select cells_count from public.usage_limits where user_id = v_uid and date = current_date), 0
  );
  if p_solicitud is not null then
    v_aprobada := exists (
      select 1 from public.run_requests
      where id = p_solicitud and user_id = v_uid
        and status in ('aprobada', 'ejecutada')
    );
  end if;

  if not v_es_admin and not v_aprobada
     and v_consumo + greatest(coalesce(p_consultas, 0), 0) > v_tope then
    return jsonb_build_object(
      'permitido', false, 'motivo', 'limite_usuario',
      'consumo', v_consumo, 'tope', v_tope,
      'gasto_mxn', round(v_gasto, 2), 'limite_mxn', v_limite
    );
  end if;
  if not v_es_admin and not v_aprobada and v_gasto >= v_limite then
    return jsonb_build_object(
      'permitido', false, 'motivo', 'limite_global',
      'gasto_mxn', round(v_gasto, 2), 'limite_mxn', v_limite
    );
  end if;
  return jsonb_build_object(
    'permitido', true, 'es_admin', v_es_admin, 'aprobada', v_aprobada,
    'gasto_mxn', round(v_gasto, 2), 'limite_mxn', v_limite,
    'consumo', v_consumo, 'tope', v_tope
  );
end;
$$;

revoke execute on function public.verificar_gasto(int, uuid) from public, anon;
grant execute on function public.verificar_gasto(int, uuid) to authenticated;

-- (g) gasto_api_hoy: para la confirmación reforzada del admin y el
--     letrero de estado ("esta corrida: ~$450 · hoy llevas $120 de $500")
create or replace function public.gasto_api_hoy()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with inicio as (
    select date_trunc('day', now() at time zone 'America/Mexico_City') at time zone 'America/Mexico_City' as t
  )
  select jsonb_build_object(
    'mxn_hoy_global', round(coalesce((
      select sum(costo_mxn) from public.api_usage_log, inicio where created_at >= inicio.t
    ), 0), 2),
    'mxn_hoy_usuario', round(coalesce((
      select sum(costo_mxn) from public.api_usage_log, inicio
      where user_id = auth.uid() and created_at >= inicio.t
    ), 0), 2),
    'consultas_hoy_global', coalesce((
      select sum(consultas) from public.api_usage_log, inicio where created_at >= inicio.t
    ), 0),
    'limite_global_mxn_dia', coalesce(
      (select (valor ->> 'limite_global_mxn_dia')::numeric from public.app_config where clave = 'costos'),
      500
    ),
    'es_admin', public.es_admin()
  );
$$;

revoke execute on function public.gasto_api_hoy() from public, anon;
grant execute on function public.gasto_api_hoy() to authenticated;

-- (h) gasto_resumen_admin: consumo de HOY y del MES por usuario, por
--     método y por contexto (búsqueda/plan), en MXN — solo admin.
create or replace function public.gasto_resumen_admin()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_inicio_dia timestamptz := date_trunc('day', now() at time zone 'America/Mexico_City') at time zone 'America/Mexico_City';
  v_inicio_mes timestamptz := date_trunc('month', now() at time zone 'America/Mexico_City') at time zone 'America/Mexico_City';
  v jsonb;
begin
  if not public.es_admin() then
    return '{}'::jsonb;
  end if;
  select jsonb_build_object(
    'hoy_mxn', round(coalesce(sum(costo_mxn) filter (where created_at >= v_inicio_dia), 0), 2),
    'mes_mxn', round(coalesce(sum(costo_mxn) filter (where created_at >= v_inicio_mes), 0), 2),
    'hoy_consultas', coalesce(sum(consultas) filter (where created_at >= v_inicio_dia), 0),
    'mes_consultas', coalesce(sum(consultas) filter (where created_at >= v_inicio_mes), 0),
    'hoy_cache', coalesce(sum(de_cache) filter (where created_at >= v_inicio_dia), 0),
    'mes_cache', coalesce(sum(de_cache) filter (where created_at >= v_inicio_mes), 0),
    'usuarios', (
      select coalesce(jsonb_agg(fila order by mes_mxn desc), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'email', p.email, 'nombre', p.nombre,
          'hoy_mxn', round(coalesce(sum(l.costo_mxn) filter (where l.created_at >= v_inicio_dia), 0), 2),
          'mes_mxn', round(coalesce(sum(l.costo_mxn) filter (where l.created_at >= v_inicio_mes), 0), 2),
          'hoy_consultas', coalesce(sum(l.consultas) filter (where l.created_at >= v_inicio_dia), 0),
          'mes_consultas', coalesce(sum(l.consultas) filter (where l.created_at >= v_inicio_mes), 0)
        ) as fila,
        coalesce(sum(l.costo_mxn) filter (where l.created_at >= v_inicio_mes), 0) as mes_mxn
        from public.api_usage_log l
        join public.profiles p on p.id = l.user_id
        where l.created_at >= v_inicio_mes
        group by p.id, p.email, p.nombre
      ) t
    ),
    'metodos', (
      select coalesce(jsonb_agg(fila order by mes_mxn desc), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'metodo', metodo,
          'hoy_mxn', round(coalesce(sum(costo_mxn) filter (where created_at >= v_inicio_dia), 0), 2),
          'mes_mxn', round(coalesce(sum(costo_mxn) filter (where created_at >= v_inicio_mes), 0), 2),
          'hoy_consultas', coalesce(sum(consultas) filter (where created_at >= v_inicio_dia), 0),
          'mes_consultas', coalesce(sum(consultas) filter (where created_at >= v_inicio_mes), 0),
          'mes_cache', coalesce(sum(de_cache) filter (where created_at >= v_inicio_mes), 0)
        ) as fila,
        coalesce(sum(costo_mxn) filter (where created_at >= v_inicio_mes), 0) as mes_mxn
        from public.api_usage_log
        where created_at >= v_inicio_mes
        group by metodo
      ) t
    ),
    'contextos', (
      select coalesce(jsonb_agg(fila order by mes_mxn desc), '[]'::jsonb)
      from (
        select jsonb_build_object(
          'contexto', coalesce(contexto, '(sin contexto)'),
          'mes_mxn', round(coalesce(sum(costo_mxn), 0), 2),
          'mes_consultas', coalesce(sum(consultas), 0),
          'mes_cache', coalesce(sum(de_cache), 0),
          'cache_pct', case
            when coalesce(sum(consultas), 0) + coalesce(sum(de_cache), 0) > 0
            then round(100.0 * coalesce(sum(de_cache), 0)
                 / (coalesce(sum(consultas), 0) + coalesce(sum(de_cache), 0)))
            else 0
          end,
          'ultima_pagada', max(created_at) filter (where consultas > 0)
        ) as fila,
        coalesce(sum(costo_mxn), 0) as mes_mxn
        from public.api_usage_log
        where created_at >= v_inicio_mes
        group by coalesce(contexto, '(sin contexto)')
        order by coalesce(sum(costo_mxn), 0) desc
        limit 25
      ) t
    )
  ) into v
  from public.api_usage_log
  where created_at >= v_inicio_mes;
  return coalesce(v, '{}'::jsonb);
end;
$$;

revoke execute on function public.gasto_resumen_admin() from public, anon;
grant execute on function public.gasto_resumen_admin() to authenticated;

-- ==================================================================
-- FIX UNIVERSOS EXACTOS — aplicada en vivo como migración
-- universos_exactos. El camino por lotes sumaba lotes cuyas geometrías
-- se traslapaban (buffers metropolitanos): doble/triple conteo (plan
-- Domino's GDL: 7.49M adultos reportados vs techo real ~3.4M ZMG).
-- (a) calcular_universos_crudo v3: acepta "clips" (VARIOS círculos) —
--     geometría = base ∩ ST_Union(buffers) — y regresa ageb_ids /
--     rural_ids para contar zonas DISTINTAS entre lotes. Validado en
--     vivo: celda con clips [A,B] == unión directa de A+B al decimal
--     (98,811.33 adultos), mientras la suma de lotes separados daba
--     132,787 (+34%).
-- (b) techo_universo(bbox): cota superior de sanidad — población 18+
--     de los AGEBs que intersectan la envolvente (+ rural dentro).

create or replace function public.calcular_universos_crudo(p_geocercas jsonb)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v jsonb;
begin
  if coalesce(jsonb_array_length(p_geocercas), 0) = 0
     or jsonb_array_length(p_geocercas) > 500 then
    return jsonb_build_object('ok', false, 'motivo', 'geocercas_invalidas');
  end if;

  with gc as (
    select case
      -- clips MÚLTIPLES: base ∩ unión de los círculos (celda de malla
      -- global tocada por varios buffers → su cobertura exacta)
      when g.value ? 'clips' then ST_Intersection(
        base.geom,
        (select ST_Union((ST_Buffer(
          ST_SetSRID(ST_MakePoint(
            (c.value->>'lng')::float,
            (c.value->>'lat')::float), 4326)::geography,
          least(greatest((c.value->>'radio_m')::float, 10), 100000)
        ))::geometry)
        from jsonb_array_elements(g.value->'clips') as c)
      )
      when g.value ? 'clip' then ST_Intersection(
        base.geom,
        (ST_Buffer(
          ST_SetSRID(ST_MakePoint(
            (g.value->'clip'->>'lng')::float,
            (g.value->'clip'->>'lat')::float), 4326)::geography,
          least(greatest((g.value->'clip'->>'radio_m')::float, 10), 100000)
        ))::geometry
      )
      else base.geom
    end as geom
    from jsonb_array_elements(p_geocercas) with ordinality as g
    cross join lateral (
      select case
        when g.value ? 'cp' then (select c.geom from public.cp_poligonos c where c.codigo_postal = g.value->>'cp')
        when g.value ? 'viewport' then ST_MakeEnvelope(
          (g.value->'viewport'->>'west')::float,
          (g.value->'viewport'->>'south')::float,
          (g.value->'viewport'->>'east')::float,
          (g.value->'viewport'->>'north')::float, 4326)
        else (ST_Buffer(
          ST_SetSRID(ST_MakePoint((g.value->>'lng')::float, (g.value->>'lat')::float), 4326)::geography,
          least(greatest((g.value->>'radio_m')::float, 10), 100000)
        ))::geometry
      end as geom
    ) base
  ),
  un as (select ST_Union(geom) as geom from gc),
  inter as (
    select a.cvegeo, a.pobtot, a.pobfem, a.pobmas, a.p_18ymas, a.p_18a24,
           a.p_60ymas, a.tvivhab, a.nse_proxy,
           coalesce(a.pob65_mas, coalesce(a.p_60ymas, 0) * 0.673) as p65_fila,
           ST_Area(ST_Intersection(a.geom, un.geom)::geography)
             / nullif(ST_Area(a.geom::geography), 0) as frac
    from public.agebs a, un
    where un.geom is not null and a.geom && un.geom and ST_Intersects(a.geom, un.geom)
  ),
  agg as (
    select
      count(*) as n,
      coalesce(jsonb_agg(cvegeo) filter (where frac > 0), '[]'::jsonb) as ids,
      coalesce(sum(pobtot * frac), 0) as pob,
      coalesce(sum(p_18ymas * frac), 0) as adultos,
      coalesce(sum(tvivhab * frac), 0) as viv,
      sum(pobfem * frac) as pobfem,
      sum(pobmas * frac) as pobmas,
      coalesce(sum(p_18a24 * frac), 0) as e18a24,
      coalesce(sum(greatest(coalesce(p_18ymas,0) - coalesce(p_18a24,0) - coalesce(p_60ymas,0), 0) * frac), 0) as e25a59,
      coalesce(sum(greatest(coalesce(p_60ymas,0) - p65_fila, 0) * frac), 0) as e60a64,
      coalesce(sum(p65_fila * frac), 0) as e65,
      coalesce(sum(p_60ymas * frac), 0) as e60,
      coalesce(sum(nse_proxy * coalesce(pobtot,0) * frac), 0) as s_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy is not null), 0) as w_nse,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 75), 0) as w_ab,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 65 and nse_proxy < 75), 0) as w_cmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 55 and nse_proxy < 65), 0) as w_c,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 45 and nse_proxy < 55), 0) as w_cmenos,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy >= 35 and nse_proxy < 45), 0) as w_dmas,
      coalesce(sum(coalesce(pobtot,0) * frac) filter (where nse_proxy < 35), 0) as w_de
    from inter where frac > 0
  ),
  rur as (
    select
      count(*) as n_loc,
      coalesce(jsonb_agg(l.cvegeo), '[]'::jsonb) as ids,
      coalesce(sum(l.pobtot), 0) as pob,
      coalesce(sum(l.p_18ymas), 0) as adultos,
      coalesce(sum(l.tvivhab), 0) as viv,
      sum(l.pobfem) as pobfem,
      sum(l.pobmas) as pobmas,
      coalesce(sum(l.p_18a24), 0) as e18a24,
      coalesce(sum(greatest(coalesce(l.p_18ymas,0) - coalesce(l.p_18a24,0) - coalesce(l.p_60ymas,0), 0)), 0) as e25a59,
      coalesce(sum(l.p_60ymas), 0) as e60
    from public.localidades_rurales l, un
    where un.geom is not null and l.geom && un.geom and ST_Within(l.geom, un.geom)
  )
  select jsonb_build_object(
    'ok', true,
    'agebs', agg.n,
    'ageb_ids', agg.ids,
    'rurales', rur.n_loc,
    'rural_ids', rur.ids,
    'pob_u', agg.pob, 'adultos_u', agg.adultos, 'viv_u', agg.viv,
    'pobfem_u', agg.pobfem, 'pobmas_u', agg.pobmas,
    'e18a24_u', agg.e18a24, 'e25a59_u', agg.e25a59,
    'e60a64_u', agg.e60a64, 'e65_u', agg.e65, 'e60_u', agg.e60,
    's_nse', agg.s_nse,
    'w_nse', agg.w_nse, 'w_ab', agg.w_ab, 'w_cmas', agg.w_cmas,
    'w_c', agg.w_c, 'w_cmenos', agg.w_cmenos, 'w_dmas', agg.w_dmas,
    'w_de', agg.w_de,
    'pob_r', rur.pob, 'adultos_r', rur.adultos, 'viv_r', rur.viv,
    'pobfem_r', rur.pobfem, 'pobmas_r', rur.pobmas,
    'e18a24_r', rur.e18a24, 'e25a59_r', rur.e25a59, 'e60_r', rur.e60
  )
  into v from agg, rur;
  return v;
end;
$$;

revoke execute on function public.calcular_universos_crudo(jsonb) from public, anon;
grant execute on function public.calcular_universos_crudo(jsonb) to authenticated;

-- ------------------------------------------------------------
-- techo_universo: VALIDACIÓN DE SANIDAD. La población 18+ de los
-- AGEBs que intersectan la ENVOLVENTE de la geometría (más la rural
-- dentro de ella) es una cota superior estricta de cualquier
-- interpolación areal válida sobre esa geometría. Si un cálculo la
-- excede, hay doble conteo — warning visible, nunca a un PDF.
-- ------------------------------------------------------------
create or replace function public.techo_universo(p_bbox jsonb)
returns jsonb
language sql
stable
security invoker
set search_path = public, extensions
as $$
  with env as (
    select ST_MakeEnvelope(
      (p_bbox->>'west')::float,
      (p_bbox->>'south')::float,
      (p_bbox->>'east')::float,
      (p_bbox->>'north')::float, 4326) as geom
  )
  select jsonb_build_object(
    'adultos_techo',
      coalesce((select sum(a.p_18ymas) from public.agebs a, env
                where a.geom && env.geom and ST_Intersects(a.geom, env.geom)), 0)
      + coalesce((select sum(l.p_18ymas) from public.localidades_rurales l, env
                  where l.geom && env.geom and ST_Within(l.geom, env.geom)), 0),
    'agebs_techo',
      coalesce((select count(*) from public.agebs a, env
                where a.geom && env.geom and ST_Intersects(a.geom, env.geom)), 0)
  );
$$;

revoke execute on function public.techo_universo(jsonb) from public, anon;
grant execute on function public.techo_universo(jsonb) to authenticated;

-- ==================================================================
-- GESTIÓN DE DESCARTADOS — aplicada en vivo como migración
-- descartados. Los puntos que los filtros tiraron ya se PAGARON: se
-- guardan asociados al levantamiento (retención 30 días, limpieza
-- oportunista del cliente) para revisarlos, rescatarlos y
-- re-filtrarlos sin volver a pagar.
-- ==================================================================

create table if not exists public.discarded_points (
  id bigint generated always as identity primary key,
  survey_id uuid not null references public.surveys (id) on delete cascade,
  run_id text,                       -- hermana los descartes de un run multi-capa
  place_id text not null,
  nombre text not null,
  direccion text,
  lat double precision not null,
  lng double precision not null,
  types jsonb,
  termino text,                      -- término que lo capturó (null = ninguno)
  motivo text not null check (motivo in ('nombre', 'exclusion', 'calidad')),
  created_at timestamptz not null default now()
);
create index if not exists discarded_points_survey_idx
  on public.discarded_points (survey_id);
create index if not exists discarded_points_run_idx
  on public.discarded_points (run_id);
create index if not exists discarded_points_created_idx
  on public.discarded_points (created_at);

alter table public.discarded_points enable row level security;
drop policy if exists "descartados: equipo lee" on public.discarded_points;
create policy "descartados: equipo lee"
  on public.discarded_points for select to authenticated using (true);
drop policy if exists "descartados: equipo inserta" on public.discarded_points;
create policy "descartados: equipo inserta"
  on public.discarded_points for insert to authenticated with check (true);
drop policy if exists "descartados: equipo borra" on public.discarded_points;
create policy "descartados: equipo borra"
  on public.discarded_points for delete to authenticated using (true);

-- Conteo de descartados por survey (badge "Ver descartados (N)").
-- Aplicada en vivo como migración descartados_conteo.
create or replace function public.descartados_conteo(p_survey_ids uuid[])
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_object_agg(survey_id::text, n), '{}'::jsonb)
  from (
    select survey_id, count(*) as n
    from public.discarded_points
    where survey_id = any(p_survey_ids)
    group by survey_id
  ) t;
$$;

revoke execute on function public.descartados_conteo(uuid[]) from public, anon;
grant execute on function public.descartados_conteo(uuid[]) to authenticated;

-- Marca EN MASA los surveys cuyos universos se calcularon antes de una
-- fecha (p. ej. el fix de geometría disjunta del 29-sep) como
-- "universos_desactualizados". Solo admin. Aplicada en vivo como
-- migración recalcular_universos_antiguos.
create or replace function public.admin_marcar_universos_antiguos(p_antes timestamptz)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
begin
  if not public.es_admin() then
    return -1;
  end if;
  update public.surveys s
  set configuracion = coalesce(s.configuracion, '{}'::jsonb)
    || jsonb_build_object(
         'universos_desactualizados', true,
         'depurado_en', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
       )
  where exists (
    select 1 from public.survey_universes u
    where u.survey_id = s.id and u.created_at < p_antes
  );
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke execute on function public.admin_marcar_universos_antiguos(timestamptz) from public, anon;
grant execute on function public.admin_marcar_universos_antiguos(timestamptz) to authenticated;

-- ------------------------------------------------------------------
-- MÓDULO USUARIOS de /admin (reestructura en módulos): lista con
-- último acceso (auth.users) y consumo del mes, y cambio de rol.
-- El RLS de profiles impide cambiar roles directamente — estas RPCs
-- (security definer) lo habilitan SOLO para administradores.
-- ------------------------------------------------------------------

create or replace function public.admin_usuarios()
returns table (
  user_id uuid,
  email text,
  nombre text,
  rol text,
  ultimo_acceso timestamptz,
  creado timestamptz,
  consultas_mes bigint,
  gasto_mes_mxn numeric
)
language sql
security definer
set search_path = public
as $$
  select
    p.id,
    p.email,
    p.nombre,
    p.rol,
    u.last_sign_in_at,
    u.created_at,
    coalesce(l.consultas, 0),
    coalesce(l.gasto, 0)
  from public.profiles p
  join auth.users u on u.id = p.id
  left join lateral (
    select sum(consultas)::bigint as consultas, sum(costo_mxn) as gasto
    from public.api_usage_log
    where user_id = p.id
      and created_at >= date_trunc('month', now())
  ) l on true
  where public.es_admin()
  order by u.last_sign_in_at desc nulls last;
$$;

revoke execute on function public.admin_usuarios() from public, anon;
grant execute on function public.admin_usuarios() to authenticated;

create or replace function public.admin_set_rol(p_user uuid, p_rol text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.es_admin() then
    return false;
  end if;
  if p_rol not in ('admin', 'vendedor') then
    raise exception 'Rol inválido: %', p_rol;
  end if;
  -- guardarraíl: un admin no puede quitarse el rol a sí mismo (evita
  -- dejar la plataforma sin administradores por accidente)
  if p_user = auth.uid() and p_rol <> 'admin' then
    raise exception 'No puedes quitarte el rol admin a ti mismo';
  end if;
  update public.profiles set rol = p_rol where id = p_user;
  return found;
end;
$$;

revoke execute on function public.admin_set_rol(uuid, text) from public, anon;
grant execute on function public.admin_set_rol(uuid, text) to authenticated;


-- ------------------------------------------------------------------
-- GEO-TARGETING: CPs por radios — todos los códigos postales cuyo
-- polígono intersecta los radios de los PDVs. Consulta local PostGIS,
-- cero APIs externas. Pre-filtro por bbox (índice gist) + verificación
-- exacta en geografía; contexto del catálogo de colonias si está
-- cargado. Validado en vivo: CDMX centro 3 km → 73 CPs; MTY 3 km → 35.
-- ------------------------------------------------------------------
create or replace function public.cps_por_radios(
  p_centros jsonb,
  p_radio_m int,
  p_incluir_geometria boolean default true
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public, extensions
as $$
declare
  v_n int;
  v_deg float8;
  v_cps jsonb;
begin
  v_n := coalesce(jsonb_array_length(p_centros), 0);
  if v_n < 1 or v_n > 500 then
    raise exception 'Manda entre 1 y 500 centros';
  end if;
  if p_radio_m is null or p_radio_m < 100 or p_radio_m > 20000 then
    raise exception 'Radio entre 100 y 20,000 metros';
  end if;
  -- margen generoso en grados para el pre-filtro por índice
  v_deg := p_radio_m / 100000.0;

  with centros as (
    select
      (c.ord - 1)::int as idx,
      ST_SetSRID(
        ST_MakePoint((c.val->>'lng')::float8, (c.val->>'lat')::float8), 4326
      ) as pt
    from jsonb_array_elements(p_centros) with ordinality as c(val, ord)
    where (c.val->>'lat') is not null and (c.val->>'lng') is not null
  ),
  -- v2: además de la cobertura, la RELACIÓN origen→CP ('origenes':
  -- índices de p_centros que cubren cada CP) — base del desglose
  -- tienda×CP; un CP repetido entre tiendas cercanas es correcto
  cobertura as (
    select
      cp.codigo_postal,
      cp.entidad,
      cp.geom,
      array_agg(ct.idx order by ct.idx) as origenes
    from public.cp_poligonos cp
    join centros ct
      on cp.geom && ST_Expand(ct.pt, v_deg)
     and ST_DWithin(cp.geom::geography, ct.pt::geography, p_radio_m)
    group by cp.codigo_postal, cp.entidad, cp.geom
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'codigo_postal', cb.codigo_postal,
    'entidad', cb.entidad,
    'origenes', to_jsonb(cb.origenes),
    'municipio', col.municipio,
    'colonias', to_jsonb(col.colonias),
    'total_colonias', col.total,
    'bbox', jsonb_build_object(
      'north', ST_YMax(cb.geom), 'south', ST_YMin(cb.geom),
      'east', ST_XMax(cb.geom), 'west', ST_XMin(cb.geom)
    ),
    'geometria', case when p_incluir_geometria
      -- ST_MakeValid: geometrías sin self-intersections para los
      -- exports GeoJSON (carga directa en DSP/GIS)
      then ST_AsGeoJSON(
        ST_SimplifyPreserveTopology(ST_MakeValid(cb.geom), 0.0004), 5
      )::jsonb end
  ) order by cb.codigo_postal), '[]'::jsonb)
  into v_cps
  from cobertura cb
  left join lateral (
    select
      max(cc.municipio) as municipio,
      (array_agg(cc.colonia order by cc.colonia))[1:3] as colonias,
      count(*)::int as total
    from public.cp_colonias cc
    where cc.codigo_postal = cb.codigo_postal
  ) col on true;

  return jsonb_build_object(
    'cps', v_cps,
    'total', coalesce(jsonb_array_length(v_cps), 0)
  );
end;
$$;

revoke execute on function public.cps_por_radios(jsonb, int, boolean) from public, anon;
grant execute on function public.cps_por_radios(jsonb, int, boolean) to authenticated;

-- ==================================================================
-- CIUDAD TIPADA EN survey_points — municipio/entidad por
-- point-in-polygon sobre el catálogo propio (cp_poligonos +
-- cp_colonias). Reemplaza el parseo de formatted_address (producía
-- basura: "C.P.", colonias, calles). Aplicada en vivo como migración
-- survey_points_municipio_entidad. En CDMX el municipio es la
-- alcaldía. Nota: tras aplicar se corrió el UPDATE retroactivo
--   update public.survey_points sp
--     set (municipio, entidad) = (
--       select r.municipio, r.entidad
--       from public.resolver_municipio(sp.lat, sp.lng) r)
--   where sp.municipio is null;
-- (68,206 de 68,647 puntos resueltos; 441 fuera de todo polígono).
-- ==================================================================

alter table public.survey_points
  add column if not exists municipio text,
  add column if not exists entidad text;

-- (a) resolver UN punto: primer polígono de CP que lo contiene →
--     municipio/estado oficiales de cp_colonias. security definer: el
--     catálogo no está expuesto por RLS a los usuarios.
create or replace function public.resolver_municipio(
  p_lat double precision,
  p_lng double precision
) returns table (municipio text, entidad text)
language sql stable security definer
set search_path = public, extensions
as $$
  select k.municipio, k.estado
  from public.cp_poligonos c
  cross join lateral (
    select kk.municipio, kk.estado
    from public.cp_colonias kk
    where kk.codigo_postal = c.codigo_postal
    limit 1
  ) k
  where c.geom && ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)
    and ST_Contains(c.geom, ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326))
  limit 1;
$$;

revoke execute on function public.resolver_municipio(double precision, double precision) from public, anon;
grant execute on function public.resolver_municipio(double precision, double precision) to authenticated;

-- (b) trigger BEFORE INSERT: llena municipio/entidad si vienen null —
--     cubre TODOS los caminos de guardado (autosave, reescritura,
--     puntos crudos del cruce OOH, cargas futuras).
create or replace function public.survey_point_municipio()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  if new.municipio is null or new.entidad is null then
    select r.municipio, r.entidad into new.municipio, new.entidad
    from public.resolver_municipio(new.lat, new.lng) r;
  end if;
  return new;
end;
$$;

drop trigger if exists survey_points_municipio_trg on public.survey_points;
create trigger survey_points_municipio_trg
  before insert on public.survey_points
  for each row execute function public.survey_point_municipio();

-- (c) RPC batch para datos vivos (resultados de búsqueda sin guardar,
--     panel de descartados): 1-5000 puntos [{id, lat, lng}] →
--     [{id, municipio, entidad}] solo de los que caen en algún
--     polígono (el cliente pone "—" o el respaldo Google al resto).
create or replace function public.municipios_de_puntos(p_puntos jsonb)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v jsonb;
begin
  if coalesce(jsonb_array_length(p_puntos), 0) = 0
     or jsonb_array_length(p_puntos) > 5000 then
    raise exception 'Manda entre 1 y 5000 puntos';
  end if;
  with pts as (
    select p ->> 'id' as id,
      ST_SetSRID(ST_MakePoint((p ->> 'lng')::float, (p ->> 'lat')::float), 4326) as g
    from jsonb_array_elements(p_puntos) as p
  ),
  dentro as (
    select distinct on (pts.id) pts.id, c.codigo_postal
    from pts
    join public.cp_poligonos c
      on c.geom && pts.g and ST_Contains(c.geom, pts.g)
    order by pts.id, c.codigo_postal
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id,
    'municipio', k.municipio,
    'entidad', k.estado
  )), '[]'::jsonb)
  into v
  from dentro d
  cross join lateral (
    select kk.municipio, kk.estado
    from public.cp_colonias kk
    where kk.codigo_postal = d.codigo_postal
    limit 1
  ) k;
  return v;
end;
$$;

revoke execute on function public.municipios_de_puntos(jsonb) from public, anon;
grant execute on function public.municipios_de_puntos(jsonb) to authenticated;

-- ==================================================================
-- PUNTOS BORRADOS EN REVISIÓN — vista "Puntos" de cada levantamiento.
-- Aplicada en vivo como migración puntos_excluidos.
-- Para el usuario la acción es "Borrar"; el registro NO se elimina:
-- queda como estado 'excluido' con usuario y fecha (pestaña "Borrados"
-- con "Restaurar"). Un punto excluido deja de contar para todo —
-- universos, consolidado, traslapes, mapa, PDF y Excel leen solo los
-- 'activo' — y el plan recalcula con la maquinaria de universos
-- existente, sin consultas a Google.
-- ==================================================================

alter table public.survey_points
  add column if not exists estado text not null default 'activo',
  add column if not exists excluido_por uuid references public.profiles (id) on delete set null,
  add column if not exists excluido_en timestamptz;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'survey_points_estado_chk'
  ) then
    alter table public.survey_points
      add constraint survey_points_estado_chk
      check (estado in ('activo', 'excluido'));
  end if;
end;
$$;

create index if not exists survey_points_survey_estado_idx
  on public.survey_points (survey_id, estado);

-- ==================================================================
-- MAPA GOOGLE (Map ID + deck.gl) — capas pesadas y log de cargas.
-- Aplicada en vivo como migración capas_mapa_google.
-- Las capas de contexto del mapa (AGEBs por NSE, localidades rurales)
-- se sirven POR ENTIDAD en arreglos compactos para pintarlas con
-- deck.gl; registrar_uso_mapa lleva al log de gasto las cargas de
-- mapa dinámico (Dynamic Maps), las imágenes de Static Maps de los
-- PDFs y los panoramas de Street View, con el costo calculado en el
-- servidor según las tarifas de app_config('costos')
-- (usd_mapa_dinamico_por_mil 7, usd_mapa_estatico_por_mil 2,
-- usd_street_view_por_mil 14 por default). No consumen la cuota
-- diaria de consultas del usuario.
-- ==================================================================

-- (a) AGEBs de una entidad, listos para pintar (deck.gl): arreglo
--     compacto [cvegeo, pobtot, p_18ymas, nse_proxy, geometría GeoJSON].
create or replace function public.capa_agebs(p_entidad text)
returns jsonb
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(jsonb_agg(jsonb_build_array(
    cvegeo, pobtot, p_18ymas, nse_proxy, st_asgeojson(geom, 5)::jsonb
  )), '[]'::jsonb)
  from public.agebs
  where entidad = p_entidad;
$$;

revoke execute on function public.capa_agebs(text) from public, anon;
grant execute on function public.capa_agebs(text) to authenticated;

-- (b) Localidades rurales de una entidad: [lng, lat, pobtot, nombre].
create or replace function public.capa_localidades(p_entidad text)
returns jsonb
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(jsonb_agg(jsonb_build_array(
    round(st_x(st_centroid(geom))::numeric, 5),
    round(st_y(st_centroid(geom))::numeric, 5),
    pobtot, nom_loc
  )), '[]'::jsonb)
  from public.localidades_rurales
  where entidad = p_entidad;
$$;

revoke execute on function public.capa_localidades(text) from public, anon;
grant execute on function public.capa_localidades(text) to authenticated;

-- (c) Entidades con AGEBs dentro de la vista del mapa (la capa se
--     carga por estado conforme el usuario navega).
create or replace function public.capa_entidades_en_bbox(
  p_oeste double precision,
  p_sur double precision,
  p_este double precision,
  p_norte double precision
)
returns text[]
language sql
stable
security invoker
set search_path = public, extensions
as $$
  select coalesce(array_agg(distinct entidad order by entidad), '{}')
  from public.agebs
  where geom && st_makeenvelope(p_oeste, p_sur, p_este, p_norte, 4326);
$$;

revoke execute on function public.capa_entidades_en_bbox(double precision, double precision, double precision, double precision) from public, anon;
grant execute on function public.capa_entidades_en_bbox(double precision, double precision, double precision, double precision) to authenticated;

-- (d) registrar_uso_mapa: cargas de mapa dinámico (Dynamic Maps),
--     imágenes de Static Maps y panoramas de Street View al log de
--     gasto. El costo lo calcula el SERVIDOR con las tarifas de
--     app_config('costos'); no consume la cuota diaria de consultas.
create or replace function public.registrar_uso_mapa(
  p_metodo text,
  p_contexto text,
  p_n int default 1
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_cfg jsonb := coalesce((select valor from public.app_config where clave = 'costos'), '{}'::jsonb);
  v_n int := least(greatest(coalesce(p_n, 1), 1), 200);
  v_usd numeric;
begin
  if v_uid is null then
    return;
  end if;
  if p_metodo = 'mapa_dinamico' then
    v_usd := coalesce((v_cfg ->> 'usd_mapa_dinamico_por_mil')::numeric, 7);
  elsif p_metodo = 'mapa_estatico' then
    v_usd := coalesce((v_cfg ->> 'usd_mapa_estatico_por_mil')::numeric, 2);
  elsif p_metodo = 'street_view' then
    v_usd := coalesce((v_cfg ->> 'usd_street_view_por_mil')::numeric, 14);
  else
    return;
  end if;
  insert into public.api_usage_log (user_id, metodo, contexto, consultas, de_cache, costo_mxn)
  values (
    v_uid, p_metodo, left(p_contexto, 160), v_n, 0,
    round(v_n * v_usd / 1000 * coalesce((v_cfg ->> 'tipo_cambio_mxn')::numeric, 18.5), 4)
  );
end;
$$;

revoke execute on function public.registrar_uso_mapa(text, text, int) from public, anon;
grant execute on function public.registrar_uso_mapa(text, text, int) to authenticated;

-- ==================================================================
-- SEEKER IA — FASE A, BLOQUE 1: CAPA DE HERRAMIENTAS DEL AGENTE
-- Aplicada en vivo como migración agente_herramientas.
-- (a) agent_tool_calls: bitácora de TODA llamada a una herramienta.
-- (b) registrar_llamada_agente: única vía de escritura; además manda
--     al log de gasto (api_usage_log) los costos NO-Google del agente
--     (búsqueda web, Claude) para que el Admin los vea como un
--     proveedor más. Los costos de Google ya los registra el caché.
-- (c) agent_mapas: mapas que el agente arma (render_mapa).
-- (d) bucket privado agente-exports (exportar → url firmada).
-- (e) universos sobre POLÍGONO libre: geocerca {"poligono": GeoJSON}.
-- ==================================================================

create table if not exists public.agent_tool_calls (
  id bigint generated always as identity primary key,
  user_id uuid references public.profiles (id) on delete set null,
  conversacion text,                 -- id de conversación del agente
  plan_id uuid references public.projects (id) on delete set null,
  herramienta text not null,
  input_resumen text,
  creditos_estimados numeric(12,2) not null default 0,
  costo_usd numeric(12,6) not null default 0,
  costo_mxn numeric(12,4) not null default 0,
  duracion_ms int not null default 0,
  cache_hits int not null default 0,
  cache_misses int not null default 0,
  error text,
  created_at timestamptz not null default now()
);
create index if not exists agent_tool_calls_fecha_idx
  on public.agent_tool_calls (created_at);
create index if not exists agent_tool_calls_conv_idx
  on public.agent_tool_calls (conversacion, created_at);
create index if not exists agent_tool_calls_user_idx
  on public.agent_tool_calls (user_id, created_at);

alter table public.agent_tool_calls enable row level security;
drop policy if exists "agente llamadas: leer propio o admin" on public.agent_tool_calls;
create policy "agente llamadas: leer propio o admin"
  on public.agent_tool_calls for select
  using (user_id = auth.uid() or public.es_admin());
-- las escrituras pasan SOLO por la RPC registrar_llamada_agente

create or replace function public.registrar_llamada_agente(p jsonb)
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_id bigint;
  v_herr text := left(coalesce(p ->> 'herramienta', 'desconocida'), 60);
  e jsonb;
begin
  if v_uid is null then
    return null;
  end if;
  insert into public.agent_tool_calls (
    user_id, conversacion, plan_id, herramienta, input_resumen,
    creditos_estimados, costo_usd, costo_mxn, duracion_ms,
    cache_hits, cache_misses, error
  ) values (
    v_uid,
    left(p ->> 'conversacion', 120),
    (select id from public.projects where id::text = p ->> 'plan_id'),
    v_herr,
    left(p ->> 'input_resumen', 600),
    greatest(coalesce((p ->> 'creditos_estimados')::numeric, 0), 0),
    greatest(coalesce((p ->> 'costo_usd')::numeric, 0), 0),
    greatest(coalesce((p ->> 'costo_mxn')::numeric, 0), 0),
    greatest(coalesce((p ->> 'duracion_ms')::int, 0), 0),
    greatest(coalesce((p ->> 'cache_hits')::int, 0), 0),
    greatest(coalesce((p ->> 'cache_misses')::int, 0), 0),
    left(p ->> 'error', 600)
  )
  returning id into v_id;
  -- costos de proveedores NO-Google → historial de gasto del Admin
  -- (NO consumen la cuota diaria de celdas del usuario)
  for e in select * from jsonb_array_elements(coalesce(p -> 'externos', '[]'::jsonb))
  loop
    if e ->> 'metodo' in ('agente_busqueda_web', 'agente_claude') then
      insert into public.api_usage_log (user_id, metodo, contexto, consultas, de_cache, costo_mxn)
      values (
        v_uid, e ->> 'metodo', left('agente · ' || v_herr, 160),
        greatest(coalesce((e ->> 'consultas')::int, 0), 0), 0,
        greatest(coalesce((e ->> 'costo_mxn')::numeric, 0), 0)
      );
    end if;
  end loop;
  return v_id;
end;
$$;
revoke execute on function public.registrar_llamada_agente(jsonb) from public, anon;
grant execute on function public.registrar_llamada_agente(jsonb) to authenticated;

create table if not exists public.agent_mapas (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  conversacion text,
  titulo text not null,
  contenido jsonb not null,          -- {puntos, poligonos, radio_m}
  created_at timestamptz not null default now()
);
create index if not exists agent_mapas_user_idx on public.agent_mapas (user_id, created_at desc);
alter table public.agent_mapas enable row level security;
drop policy if exists "agente mapas: equipo lee" on public.agent_mapas;
create policy "agente mapas: equipo lee"
  on public.agent_mapas for select to authenticated using (true);
drop policy if exists "agente mapas: inserta propio" on public.agent_mapas;
create policy "agente mapas: inserta propio"
  on public.agent_mapas for insert to authenticated with check (user_id = auth.uid());

insert into storage.buckets (id, name, public)
values ('agente-exports', 'agente-exports', false)
on conflict (id) do nothing;
drop policy if exists "agente exports: sube a su carpeta" on storage.objects;
create policy "agente exports: sube a su carpeta"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'agente-exports' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "agente exports: lee su carpeta" on storage.objects;
create policy "agente exports: lee su carpeta"
  on storage.objects for select to authenticated
  using (bucket_id = 'agente-exports' and (storage.foldername(name))[1] = auth.uid()::text);

-- (e) Geocerca por POLÍGONO libre en calcular_universos y
-- calcular_universos_crudo: rama ADITIVA antes de 'viewport' (las
-- geocercas existentes no cambian). Parche idempotente sobre la
-- definición vigente.
do $$
declare
  f record;
  v_def text;
  v_viejo text := 'when g.value ? ''viewport'' then ST_MakeEnvelope(';
  v_nuevo text := 'when g.value ? ''poligono'' then ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(g.value->>''poligono''), 4326))
        when g.value ? ''viewport'' then ST_MakeEnvelope(';
begin
  for f in
    select p.oid from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('calcular_universos', 'calcular_universos_crudo')
  loop
    v_def := pg_get_functiondef(f.oid);
    if position('g.value ? ''poligono''' in v_def) = 0 then
      execute replace(v_def, v_viejo, v_nuevo);
    end if;
  end loop;
end $$;


-- ==================================================================
-- MIGRACIÓN agente_operador (Fase A, bloque 2): conversaciones y
-- mensajes del agente + resumen de gasto para el Admin.
-- ==================================================================
-- ==================================================================
-- SEEKER IA — FASE A, BLOQUE 2: AGENTE OPERADOR
-- Aplicada en vivo como migración agente_operador.
-- (a) agent_conversations: una fila por conversación — historial que
--     se le reenvía al modelo, conjuntos de datos (listas de puntos y
--     páginas que el modelo referencia por id) y aprobaciones de gasto.
-- (b) agent_messages: los mensajes como los ve el usuario (bloques).
-- (c) agente_gasto_resumen: gasto del agente por modelo y herramienta
--     para la fila "Agente IA" del Admin.
-- ==================================================================

create table if not exists public.agent_conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  plan_id uuid references public.projects (id) on delete set null,
  titulo text not null default 'Nueva consulta',
  estado jsonb not null default '{}'::jsonb,  -- {historial, conjuntos, aprobaciones, ...}
  creditos numeric(12,2) not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agent_conversations_user_idx
  on public.agent_conversations (user_id, updated_at desc);

alter table public.agent_conversations enable row level security;
drop policy if exists "agente conv: propias" on public.agent_conversations;
create policy "agente conv: propias"
  on public.agent_conversations for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create table if not exists public.agent_messages (
  id bigint generated always as identity primary key,
  conversacion_id uuid not null references public.agent_conversations (id) on delete cascade,
  rol text not null check (rol in ('usuario', 'agente')),
  bloques jsonb not null default '[]'::jsonb,
  creditos numeric(12,2) not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists agent_messages_conv_idx
  on public.agent_messages (conversacion_id, id);

alter table public.agent_messages enable row level security;
drop policy if exists "agente msj: de conversaciones propias" on public.agent_messages;
create policy "agente msj: de conversaciones propias"
  on public.agent_messages for all to authenticated
  using (exists (
    select 1 from public.agent_conversations c
    where c.id = conversacion_id and c.user_id = auth.uid()))
  with check (exists (
    select 1 from public.agent_conversations c
    where c.id = conversacion_id and c.user_id = auth.uid()));

-- Gasto del agente (solo admin). Las filas 'modelo:<id>' de
-- agent_tool_calls son las llamadas a Claude del propio agente; el
-- resto son herramientas. OJO: lo que el agente gasta en Google ya
-- está también en las filas de Google del historial general.
create or replace function public.agente_gasto_resumen()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_hoy timestamptz := date_trunc('day', now() at time zone 'America/Mexico_City') at time zone 'America/Mexico_City';
  v_mes timestamptz := date_trunc('month', now() at time zone 'America/Mexico_City') at time zone 'America/Mexico_City';
begin
  if not public.es_admin() then
    return null;
  end if;
  return jsonb_build_object(
    'hoy_mxn', (select coalesce(sum(costo_mxn), 0) from agent_tool_calls where created_at >= v_hoy),
    'mes_mxn', (select coalesce(sum(costo_mxn), 0) from agent_tool_calls where created_at >= v_mes),
    'llamadas_mes', (select count(*) from agent_tool_calls where created_at >= v_mes),
    'conversaciones_mes', (select count(distinct conversacion) from agent_tool_calls where created_at >= v_mes),
    'por_modelo', (
      select coalesce(jsonb_agg(f order by (f ->> 'mes_mxn')::numeric desc), '[]'::jsonb) from (
        select jsonb_build_object(
          'nombre', substr(herramienta, 8),
          'llamadas', count(*),
          'hoy_mxn', coalesce(sum(costo_mxn) filter (where created_at >= v_hoy), 0),
          'mes_mxn', coalesce(sum(costo_mxn), 0)) as f
        from agent_tool_calls
        where created_at >= v_mes and herramienta like 'modelo:%'
        group by herramienta) t),
    'por_herramienta', (
      select coalesce(jsonb_agg(f order by (f ->> 'mes_mxn')::numeric desc), '[]'::jsonb) from (
        select jsonb_build_object(
          'nombre', herramienta,
          'llamadas', count(*),
          'errores', count(*) filter (where error is not null),
          'hoy_mxn', coalesce(sum(costo_mxn) filter (where created_at >= v_hoy), 0),
          'mes_mxn', coalesce(sum(costo_mxn), 0)) as f
        from agent_tool_calls
        where created_at >= v_mes and herramienta not like 'modelo:%'
        group by herramienta) t)
  );
end;
$$;
revoke execute on function public.agente_gasto_resumen() from public, anon;
grant execute on function public.agente_gasto_resumen() to authenticated;
