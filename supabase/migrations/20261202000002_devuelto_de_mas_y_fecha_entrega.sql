-- 02-12 (FUNCIONES, OK de Enrique "Sí, las dos"; hallazgos de administración):
--  1) "Devuelto de más": una devolución marcada cuyo pedido después la rendición del courier mostró con cobrado 0 ya no
--     desaparecía en silencio de devoluciones_doble_cobro: aparece con accion 'devuelto_de_mas' (VT-1239 y VT-1256) hasta
--     marcarla resuelta (devoluciones_cliente.de_mas_resuelto).
--  2) La rendición de Lucero del 27-11 (cargada el 02-12 10:51) pisó fecha_entrega de 13 guías con la fecha del lote. Se
--     recupera con shopify_pedidos.entregado_en (cuándo el sistema lo vio entregado; VT-1256 = 19-11, igual a lo que había);
--     la devolución VT-1203 queda sin fecha de entrega (como la deja el export). La web ya no la pisa (conservarFechaEntrega).
-- Volver atrás: recrear la vista desde 20261202000001 (drop view + create); alter table public.devoluciones_cliente drop column de_mas_resuelto;
--   las 13 fechas vuelven a '2026-11-27' (lista en este archivo).
alter table public.devoluciones_cliente add column if not exists de_mas_resuelto boolean not null default false;
comment on column public.devoluciones_cliente.de_mas_resuelto is
  'true = el "devuelto de más" (se devolvió y el courier no había cobrado) ya se resolvió (se recuperó o se decidió no reclamar).';

drop view if exists public.devoluciones_doble_cobro;
create view public.devoluciones_doble_cobro with (security_invoker = true) as
with e as (
  -- Entregas de Voltra entregadas y cobradas, con su venta: por venta_id; si no, por n_referencia (venta no anulada).
  select en.transportadora, en.guia_transportadora, en.nro_guia_pap, en.fecha_entrega, en.rendido, en.fecha_rendido,
         en.cobrado, en.created_at, coalesce(vi.n_referencia, vr.n_referencia, en.n_referencia) as ref_venta,
         coalesce(vi.deleted_at, vr.deleted_at) as venta_anulada,
         coalesce(vi.pago_anticipado, vr.pago_anticipado, false) as pago_anticipado
  from public.entregas en
  left join public.ventas vi on vi.id = en.venta_id
  left join lateral (
    select v.n_referencia, v.deleted_at, v.pago_anticipado from public.ventas v
    where vi.id is null and v.n_referencia = en.n_referencia and v.deleted_at is null
    order by v.created_at desc limit 1
  ) vr on true
  where en.tienda = 'voltra' and en.categoria = 'entregado' and coalesce(en.cobrado, 0) > 0
),
c as (
  -- Pedido de Shopify por nombre '#'||número (sin borradores) y sus tags en mayúscula.
  select e.*, p.pagado_en, p.financiero,
         coalesce(p.tags_m, '{}'::text[]) as tags_m
  from e
  left join lateral (
    select sp.pagado_en, sp.raw->>'financial_status' as financiero,
           array(select upper(trim(t)) from unnest(coalesce(sp.tags, '{}'::text[])) t) as tags_m
    from public.shopify_pedidos sp
    where sp.nombre = '#' || regexp_replace(e.ref_venta, '^VT-', '', 'i') and sp.es_borrador = false
    order by sp.creado_en desc nulls last limit 1
  ) p on true
  where e.venta_anulada is null and e.ref_venta is not null
),
s as (
  select c.*,
    case
      when c.tags_m && array['SALDO_PENDIENTE', 'PAGO_PARCIAL'] then 'parcial'
      when c.tags_m && array['PAGO_VERIFICADO', 'PAGADO', 'PAGADO_QR'] or c.pago_anticipado
           or ('PAGO_ANTICIPADO_COMPROBANTE' = any(c.tags_m) and lower(coalesce(c.financiero, '')) = 'paid') then 'pagado'
      when 'CREDITO' = any(c.tags_m) then 'credito'
    end as senal,
    (select substring(t from '^SALDO_(\d+)$')::bigint from unnest(c.tags_m) t where t ~ '^SALDO_\d+$' limit 1) as saldo
  from c
),
m as (
  select s.*,
    case when s.senal = 'parcial' and s.saldo is not null then greatest(s.cobrado - s.saldo, 0) else s.cobrado end::bigint as monto_devolver
  from s
  where s.senal in ('pagado', 'parcial')
)
(
-- Un renglón por pedido (si hubo reenvío, la entrega más nueva).
select distinct on (m.ref_venta)
  m.ref_venta as ref,
  '#' || regexp_replace(m.ref_venta, '^VT-', '', 'i') as pedido,
  m.transportadora as courier,
  coalesce(nullif(trim(m.guia_transportadora), ''),
           case when trim(coalesce(m.nro_guia_pap, '')) <> '' and m.nro_guia_pap !~* '^L-VT-' then trim(m.nro_guia_pap) end) as guia,
  m.fecha_entrega,
  coalesce(m.rendido, false) as rendido,
  m.fecha_rendido,
  m.cobrado::bigint as cobrado,
  m.saldo,
  m.monto_devolver,
  m.pagado_en,
  (d.devuelto_en is not null) as devuelta,
  d.devuelto_en,
  d.nota,
  -- 02-12: qué hacer. Rendido por el courier = la plata llegó dos veces → devolver. Sin rendir, la planilla del courier
  -- repite el monto de la guía en "cobrado" aunque no se haya cobrado (#1335, #1330): si pagó el día de la entrega o
  -- después (transfirió al recibir) → pedir al courier la guía en ₲0; si pagó antes → verificar con el courier/cliente.
  case
    when coalesce(m.rendido, false) then 'devolver'
    when m.pagado_en is not null and m.fecha_entrega is not null
         and (m.pagado_en at time zone 'America/Asuncion')::date >= m.fecha_entrega then 'pedir_cobrado_0'
    else 'verificar'
  end as accion
from m
left join public.devoluciones_cliente d on d.ref = m.ref_venta
where m.monto_devolver > 0 and not coalesce(d.no_doble_cobro, false)
order by m.ref_venta, m.fecha_entrega desc nulls last, m.created_at desc nulls last
)
union all
-- 02-12: DEVUELTO DE MÁS. Se marcó devuelta y después la rendición del courier dijo que no cobró (cobrado 0): Enrique
-- devolvió plata que el cliente no había pagado dos veces (VT-1239 y VT-1256, ₲158.000 cada uno, devueltos el 23-11).
(
select distinct on (d.ref)
  d.ref,
  '#' || regexp_replace(d.ref, '^VT-', '', 'i') as pedido,
  en.transportadora as courier,
  coalesce(nullif(trim(en.guia_transportadora), ''),
           case when trim(coalesce(en.nro_guia_pap, '')) <> '' and en.nro_guia_pap !~* '^L-VT-' then trim(en.nro_guia_pap) end) as guia,
  en.fecha_entrega,
  coalesce(en.rendido, false) as rendido,
  en.fecha_rendido,
  0::bigint as cobrado,
  null::bigint as saldo,
  d.monto::bigint as monto_devolver,
  null::timestamptz as pagado_en,
  true as devuelta,
  d.devuelto_en,
  d.nota,
  'devuelto_de_mas'::text as accion
from public.devoluciones_cliente d
join public.entregas en on en.n_referencia = d.ref and en.tienda = 'voltra' and en.categoria = 'entregado'
where d.devuelto_en is not null and d.monto > 0 and not coalesce(d.no_doble_cobro, false) and not coalesce(d.de_mas_resuelto, false)
  and coalesce(en.rendido, false) and coalesce(en.cobrado, 0) = 0
  and not exists (select 1 from public.entregas x where x.n_referencia = d.ref and x.tienda = 'voltra' and x.categoria = 'entregado' and coalesce(x.cobrado, 0) > 0)
order by d.ref, en.fecha_rendido desc nulls last, en.created_at desc nulls last
);

comment on view public.devoluciones_doble_cobro is
  'Pagados por transferencia que el courier figura cobrado (accion: devolver / pedir_cobrado_0 / verificar) y devueltos de más (devuelto_de_mas).';
revoke all on public.devoluciones_doble_cobro from anon, public;
grant select on public.devoluciones_doble_cobro to authenticated, service_role;


-- 2) Fechas de entrega pisadas por la rendición del 27-11 (13 guías, actualizadas el 02-12 10:51:39). fuente_ultima sigue
--    'rendicion_lucero' para que la plata siga protegida (fuente_plata).
update public.entregas e
   set fecha_entrega = case when e.categoria = 'entregado' then (p.entregado_en at time zone 'America/Asuncion')::date else null end
  from public.shopify_pedidos p
 where p.nombre = '#' || regexp_replace(e.n_referencia, '^VT-', '') and not p.es_borrador
   and e.transportadora = 'lucero' and e.fuente_ultima = 'rendicion_lucero' and e.fecha_rendido = '2026-11-27' and e.fecha_entrega = '2026-11-27'
   and e.nro_guia_pap in ('L-VT-1200','L-VT-1203','L-VT-1224','L-VT-1242','L-VT-1245','L-VT-1248','L-VT-1249','L-VT-1250','L-VT-1252','L-VT-1253','L-VT-1256','L-VT-1260','L-VT-1279')
   and (e.categoria <> 'entregado' or p.entregado_en is not null);
