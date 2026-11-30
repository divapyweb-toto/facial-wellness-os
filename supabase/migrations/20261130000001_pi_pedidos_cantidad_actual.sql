-- 30-11 (FUNCIONES): pi_pedidos_voltra contaba las unidades con line_items.quantity, que Shopify deja con lo ORIGINAL
-- cuando se edita un pedido (#1327 y #1332: se quitó la línea de Parches y quedó quantity 1, current_quantity 0).
-- Ahora usa current_quantity (con respaldo a quantity) y saca las líneas que quedaron en 0. Pedido CANCELADO: Shopify pone
-- current_quantity 0 en todas sus líneas (93 de 93 el 30-11), así que ahí sigue la cantidad original (si no, desaparecen). Mismas columnas: las vistas
-- que dependen (pi_base_operativa, pi_resultado_experimentos, pi_tasa_acierto) no cambian.
-- Volver atrás: la definición anterior está en 20261119000001_pi_modulo.sql (create or replace con 'quantity').
create or replace view public.pi_pedidos_voltra with (security_invoker = true) as
 WITH pedidos AS (
         SELECT p.shopify_order_id AS oid,
            p.nombre,
            'VT-'::text || regexp_replace(p.nombre, '\D'::text, ''::text, 'g'::text) AS ref,
            (p.creado_en AT TIME ZONE 'America/Asuncion'::text)::date AS fecha,
                CASE
                    WHEN 'ORIGEN_WHATSAPP'::text = ANY (p.tags) THEN 'WA'::text
                    ELSE 'Web'::text
                END AS canal,
            p.total::bigint AS ticket,
            (p.raw ->> 'cancelled_at'::text) IS NOT NULL AS cancelado,
            COALESCE(p.estado_confirmacion, 'pendiente'::text) AS estado_confirmacion,
            p.estado_envio,
            p.tags,
            p.raw
           FROM shopify_pedidos p
          WHERE NOT p.es_borrador AND p.nombre !~* 'prueba'::text AND NOT (EXISTS ( SELECT 1
                   FROM unnest(p.tags) t(t)
                  WHERE upper(t.t) ~~ '%PRUEBA%'::text OR upper(t.t) ~~ 'REEMPLAZADO%'::text))
        ), lineas AS (
         SELECT q_1.oid,
            familia_producto(x.li ->> 'title'::text) AS fam,
            sum((CASE WHEN (q_1.raw ->> 'cancelled_at'::text) IS NOT NULL THEN x.li ->> 'quantity'::text ELSE COALESCE(x.li ->> 'current_quantity'::text, x.li ->> 'quantity'::text) END)::integer) AS u,
            min(x.ord) AS ord
           FROM pedidos q_1,
            LATERAL jsonb_array_elements(q_1.raw -> 'line_items'::text) WITH ORDINALITY x(li, ord)
          WHERE COALESCE(CASE WHEN (q_1.raw ->> 'cancelled_at'::text) IS NOT NULL THEN x.li ->> 'quantity'::text ELSE COALESCE(x.li ->> 'current_quantity'::text, x.li ->> 'quantity'::text) END, '1'::text)::integer > 0
          GROUP BY q_1.oid, (familia_producto(x.li ->> 'title'::text))
        ), costos AS (
         SELECT familia_producto(productos.nombre) AS fam,
            max(productos.costo_unit) AS costo
           FROM productos
          WHERE productos.activo
          GROUP BY (familia_producto(productos.nombre))
        ), pp AS (
         SELECT l.oid,
            COALESCE(max(l.fam) FILTER (WHERE l.fam = 'Raspador'::text), (array_agg(l.fam ORDER BY l.ord))[1]) AS familia,
            count(*) > 1 AS es_mixto,
            sum(l.u)::integer AS unidades_total,
            sum(l.u * c.costo)::bigint AS costo_total,
            COALESCE(sum(l.u) FILTER (WHERE l.fam = 'Raspador'::text), (array_agg(l.u ORDER BY l.ord))[1]::numeric)::integer AS unidades_principal
           FROM lineas l
             JOIN costos c USING (fam)
          GROUP BY l.oid
        ), ven AS (
         SELECT ventas.n_referencia AS ref,
            max(ventas.estado) AS estado,
            sum(ventas.costo_envio) AS flete
           FROM ventas
          WHERE ventas.tienda = 'voltra'::text AND ventas.deleted_at IS NULL
          GROUP BY ventas.n_referencia
        ), ent AS (
         SELECT entregas.n_referencia AS ref,
            bool_or(entregas.categoria = 'entregado'::text) AS entregado,
            bool_or(entregas.categoria = 'devuelto'::text) AS devuelto,
            bool_and(entregas.categoria = 'no_despachado'::text) AS solo_borrador
           FROM entregas
          WHERE entregas.tienda = 'voltra'::text
          GROUP BY entregas.n_referencia
        ), anuncio AS (
         SELECT o.shopify_order_id AS oid,
            COALESCE(
                CASE
                    WHEN o.origen = 'whatsapp'::text THEN o.anuncio_wa
                    ELSE NULL::text
                END,
                CASE
                    WHEN o.utm_content ~ '^\d{10,}$'::text THEN o.utm_content
                    ELSE NULL::text
                END, ( SELECT c.ad_id
                   FROM creativos_diario c
                  WHERE c.ad_nombre = o.utm_content
                  ORDER BY c.fecha DESC
                 LIMIT 1)) AS ad_id,
            o.adset_id_utm
           FROM pedidos_origen_anuncio_todos o
        )
 SELECT q.oid AS shopify_order_id,
    q.nombre,
    q.ref,
    q.fecha,
    q.canal,
    q.ticket,
    q.cancelado,
    q.estado_confirmacion,
    q.estado_confirmacion = ANY (ARRAY['confirmado'::text, 'cancelado_cliente'::text]) AS confirmado,
    pp.familia,
    pp.es_mixto,
    pp.unidades_total,
    pp.unidades_principal,
    pp.costo_total,
    v.flete,
        CASE
            WHEN v.ref IS NULL AND e.ref IS NULL AND q.cancelado THEN 'cancelado_antes'::text
            WHEN v.estado = 'entregado'::text OR e.entregado OR q.estado_envio = 'ENTREGADO'::text THEN 'entregado'::text
            WHEN v.estado = 'devuelto'::text OR e.devuelto THEN 'devuelto'::text
            WHEN v.ref IS NULL THEN 'sin_despachar'::text
            WHEN e.solo_borrador THEN 'guia_borrador'::text
            ELSE 'en_transito'::text
        END AS estado_final,
    a.ad_id,
    COALESCE(a.adset_id_utm, ( SELECT g.adset_id
           FROM gasto_ads_anuncio_diario g
          WHERE g.ad_id = a.ad_id
          ORDER BY g.fecha DESC
         LIMIT 1), ( SELECT c.adset_id
           FROM creativos_diario c
          WHERE c.ad_id = a.ad_id
          ORDER BY c.fecha DESC
         LIMIT 1)) AS adset_id
   FROM pedidos q
     JOIN pp USING (oid)
     LEFT JOIN ven v ON v.ref = q.ref
     LEFT JOIN ent e ON e.ref = q.ref
     LEFT JOIN anuncio a ON a.oid = q.oid;
