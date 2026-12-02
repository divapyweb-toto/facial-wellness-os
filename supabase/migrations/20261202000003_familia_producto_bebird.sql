-- 02-12 (FUNCIONES; pedido de administración / Web Setup): el Bebird EarSight Plus está en venta en Voltra desde el 02-12
-- 18:28 y familia_producto() lo mandaba a 'Otros' (reportes, parte-pedidos, ctrl-canal-producto, libro_creativos,
-- pi_pedidos_voltra). Regla nueva al final, igual que stock-shopify/logica.ts familia(): 'bebird' u 'oído/oido' → 'Bebird'.
-- Va después de todas las demás: no cambia ninguna familia existente (probado contra productos, ventas y line_items de 60 días).
-- Volver atrás: recrear la función sin la línea de Bebird (definición anterior en 20261109000001_inhalador.sql).
create or replace function public.familia_producto(t text)
returns text
language sql
immutable
as $function$
  select case
    when t ~* 'inhalador|wakeful|gtrc' then 'Inhalador'
    when t ~* 'kit ?deporte' or (t ~* 'botella' and t ~* 'tira|nasal') then 'Kit Deporte'
    when t ~* 'pack|gudair' then 'Pack'
    when t ~* 'raspador|lengua' then 'Raspador'
    when t ~* 'tira|nasal' then 'Tiras'
    when t ~* 'parche|bucal' then 'Parches'
    when t ~* 'jaw|mand[ií]bula|ejercitador' then 'JawFlex'
    when t ~* 'botella' then 'Botella'
    when t ~* 'bebird|o[ií]do' then 'Bebird'
    else 'Otros' end
$function$;
