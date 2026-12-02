-- 02-12 (FUNCIONES, OK de Enrique "Sí, las dos"; dato de administración): la vista daba por cobrado lo que la planilla
-- de Lucero repite como "cobrado" (= importe de la guía) aunque el repartidor no cobró. #1335 y #1330 salían "devolver
-- ₲241.000" y pagaron una sola vez (transfirieron al recibir).
--   · devoluciones_cliente.no_doble_cobro: marca "no fue doble cobro" (sale de la lista y no vuelve a avisar).
--   · columna nueva `accion`: 'devolver' (rendido) | 'pedir_cobrado_0' (pagó el día de la entrega o después, sin rendir) |
--     'verificar' (pagó antes, sin rendir). Misma regla que pedidos-trabados/pagados_con_cobro.ts (accionCobrado).
--   · #1335 y #1330 marcados no_doble_cobro (verificados por administración el 02-12).
-- Volver atrás: recrear la vista desde 20261121000001 (create or replace sin `accion` necesita drop view primero);
--   alter table public.devoluciones_cliente drop column no_doble_cobro;
alter table public.devoluciones_cliente add column if not exists no_doble_cobro boolean not null default false;
comment on column public.devoluciones_cliente.no_doble_cobro is
  'true = se verificó que NO hubo doble cobro (el courier no cobró aunque su planilla diga cobrado): sale de devoluciones_doble_cobro.';

create or replace view public.devoluciones_doble_cobro with (security_invoker = true) as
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
order by m.ref_venta, m.fecha_entrega desc nulls last, m.created_at desc nulls last;

insert into public.devoluciones_cliente (ref, monto, no_doble_cobro, nota, actualizado_por)
values ('VT-1335', 0, true, 'No fue doble cobro: transfirió y el repartidor no cobró (cliente: "Nono"). Pedir a Lucero guía 24991 en ₲0. Verificado por administración 02-12', 'FUNCIONES'),
       ('VT-1330', 0, true, 'No fue doble cobro: pagó por transferencia al recibir, una sola vez. Pedir a Lucero guía 24994 en ₲0. Verificado por administración 02-12', 'FUNCIONES')
on conflict (ref) do update set no_doble_cobro = true, nota = excluded.nota, actualizado_en = now(), actualizado_por = 'FUNCIONES'
  where public.devoluciones_cliente.devuelto_en is null;
