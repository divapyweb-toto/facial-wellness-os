-- 20261128000001 · Ciudad de un pin consultada DESDE LA BASE (pg_net), con reintentos (28-11-2026).
--
-- Por qué: desde el 20-11 la función pedidos-trabados no puede leer la ciudad del pin. Diagnóstico del 28-11 (función
-- temporal en Supabase, ya borrada), con un punto público de Asunción:
--   · Photon (komoot) → 403 Forbidden a las funciones de Supabase.
--   · BigDataCloud (endpoint gratis "client") → 402 "this endpoint does not support server-side operations … your ip
--     address … is now banned".
--   · Nominatim → 403 (ya bloqueaba a Supabase desde el 15-10).
--   Desde la base (pg_net) Photon y Nominatim responden 200 con la ciudad correcta. Por eso la consulta sale de acá.
--
-- Cómo funciona (pg_net manda la consulta cuando termina la transacción y la respuesta llega después):
--   pin_ciudad(lat, lng) → {estado:'ok', ciudad, depto, fuente} si ya se sabe;
--                         → {estado:'pendiente'} si se acaba de pedir o se espera el próximo reintento;
--                         → {estado:'fallo', intentos, detalle} después de 4 intentos (≈ 3 h) sin ciudad;
--                         → {estado:'fuera'} si el punto no está en Paraguay.
--   Cada intento consulta Photon y Nominatim a la vez; gana el primero que dé una ciudad de Paraguay. Reintento cada
--   50 min. La ciudad queda guardada por punto (geo_pin): el mismo pin no se vuelve a consultar.
--   Nominatim: uso mínimo (unos pocos pins por semana), con User-Agent propio, como pide su política.
--
-- Vuelta atrás exacta:
--   drop function if exists public.pin_ciudad(double precision, double precision);
--   drop table if exists public.geo_pin;
--   (y volver a desplegar pedidos-trabados de la versión anterior)

create table if not exists public.geo_pin (
  clave          text primary key,               -- '-25.28220,-57.63510' (5 decimales ≈ 1 m)
  lat            double precision not null,
  lng            double precision not null,
  estado         text not null default 'nuevo' check (estado in ('nuevo', 'pendiente', 'ok', 'fallo')),
  ciudad         text,
  depto          text,
  fuente         text,                           -- photon | nominatim
  intentos       integer not null default 0,
  req_photon     bigint,                         -- id de net.http_get del último intento
  req_nominatim  bigint,
  ultimo_intento timestamptz,
  detalle        text,                           -- qué respondió cada servicio en el último intento
  creado_en      timestamptz not null default now(),
  actualizado_en timestamptz not null default now()
);
comment on table public.geo_pin is 'Ciudad por punto (pin) consultada desde la base con pg_net. La maneja pin_ciudad(); no editar a mano.';
alter table public.geo_pin enable row level security;
revoke all on public.geo_pin from anon, authenticated, public;
grant all on public.geo_pin to service_role;

create or replace function public.pin_ciudad(p_lat double precision, p_lng double precision) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare
  k text; g public.geo_pin%rowtype; r record; j jsonb; c text; d text;
  esperando boolean := false; resumen text := '';
  max_intentos constant integer := 4;
  espera constant interval := interval '50 minutes';
begin
  -- Paraguay con margen: lat −27,7…−19,2 · lng −62,7…−54,2.
  if p_lat is null or p_lng is null or p_lat not between -27.7 and -19.2 or p_lng not between -62.7 and -54.2 then
    return jsonb_build_object('estado', 'fuera');
  end if;
  k := round(p_lat::numeric, 5)::text || ',' || round(p_lng::numeric, 5)::text;
  insert into public.geo_pin (clave, lat, lng) values (k, p_lat, p_lng) on conflict (clave) do nothing;
  select * into g from public.geo_pin where clave = k for update;
  if g.estado = 'ok' then
    return jsonb_build_object('estado', 'ok', 'ciudad', g.ciudad, 'depto', g.depto, 'fuente', g.fuente);
  end if;

  -- Respuestas del último intento.
  if g.req_photon is not null then
    select status_code, content, timed_out, error_msg into r from net._http_response where id = g.req_photon;
    if not found then
      esperando := true;
    else
      resumen := resumen || 'photon ' || coalesce(r.status_code::text, case when r.timed_out then 'timeout' else left(coalesce(r.error_msg, 'sin respuesta'), 60) end) || '; ';
      if r.status_code = 200 then
        begin j := (r.content::jsonb) -> 'features' -> 0 -> 'properties'; exception when others then j := null; end;
        if j is not null and upper(coalesce(j ->> 'countrycode', '')) = 'PY' then
          c := coalesce(nullif(btrim(j ->> 'city'), ''), nullif(btrim(j ->> 'town'), ''), nullif(btrim(j ->> 'village'), ''), nullif(btrim(j ->> 'county'), ''));
          d := nullif(btrim(j ->> 'state'), '');
          if c is not null then
            update public.geo_pin set estado = 'ok', ciudad = c, depto = d, fuente = 'photon', detalle = resumen, actualizado_en = now() where clave = k;
            return jsonb_build_object('estado', 'ok', 'ciudad', c, 'depto', d, 'fuente', 'photon');
          end if;
        end if;
      end if;
    end if;
  end if;
  if g.req_nominatim is not null then
    select status_code, content, timed_out, error_msg into r from net._http_response where id = g.req_nominatim;
    if not found then
      esperando := true;
    else
      resumen := resumen || 'nominatim ' || coalesce(r.status_code::text, case when r.timed_out then 'timeout' else left(coalesce(r.error_msg, 'sin respuesta'), 60) end) || '; ';
      if r.status_code = 200 then
        begin j := (r.content::jsonb) -> 'address'; exception when others then j := null; end;
        if j is not null and lower(coalesce(j ->> 'country_code', '')) = 'py' then
          c := coalesce(nullif(btrim(j ->> 'city'), ''), nullif(btrim(j ->> 'town'), ''), nullif(btrim(j ->> 'village'), ''),
                        nullif(btrim(j ->> 'municipality'), ''), nullif(btrim(j ->> 'county'), ''));
          d := nullif(btrim(j ->> 'state'), '');
          if c is not null then
            update public.geo_pin set estado = 'ok', ciudad = c, depto = d, fuente = 'nominatim', detalle = resumen, actualizado_en = now() where clave = k;
            return jsonb_build_object('estado', 'ok', 'ciudad', c, 'depto', d, 'fuente', 'nominatim');
          end if;
        end if;
      end if;
    end if;
  end if;

  -- Todavía no llegó la respuesta (y el pedido es reciente): esperar a la próxima corrida.
  if esperando and g.ultimo_intento > now() - interval '10 minutes' then
    return jsonb_build_object('estado', 'pendiente', 'intentos', g.intentos);
  end if;
  if g.intentos >= max_intentos then
    update public.geo_pin set estado = 'fallo', detalle = nullif(resumen, ''), actualizado_en = now() where clave = k;
    return jsonb_build_object('estado', 'fallo', 'intentos', g.intentos, 'detalle', nullif(resumen, ''));
  end if;
  if g.ultimo_intento is not null and g.ultimo_intento > now() - espera then
    update public.geo_pin set detalle = coalesce(nullif(resumen, ''), detalle), actualizado_en = now() where clave = k;
    return jsonb_build_object('estado', 'pendiente', 'intentos', g.intentos, 'reintento_desde', g.ultimo_intento + espera);
  end if;

  -- Nuevo intento: los dos servicios a la vez.
  update public.geo_pin set
    req_photon = net.http_get(
      url := 'https://photon.komoot.io/reverse',
      params := jsonb_build_object('lat', p_lat::text, 'lon', p_lng::text),
      headers := jsonb_build_object('User-Agent', 'VoltraOS/1.0'),
      timeout_milliseconds := 15000),
    req_nominatim = net.http_get(
      url := 'https://nominatim.openstreetmap.org/reverse',
      params := jsonb_build_object('format', 'jsonv2', 'zoom', '10', 'addressdetails', '1', 'accept-language', 'es', 'lat', p_lat::text, 'lon', p_lng::text),
      headers := jsonb_build_object('User-Agent', 'VoltraOS/1.0 (+https://divapyweb-toto.github.io/facial-wellness-os/)'),
      timeout_milliseconds := 15000),
    intentos = intentos + 1, ultimo_intento = now(), estado = 'pendiente',
    detalle = coalesce(nullif(resumen, ''), detalle), actualizado_en = now()
  where clave = k;
  return jsonb_build_object('estado', 'pendiente', 'intentos', g.intentos + 1);
end;
$$;
revoke all on function public.pin_ciudad(double precision, double precision) from anon, authenticated, public;
grant execute on function public.pin_ciudad(double precision, double precision) to service_role;
