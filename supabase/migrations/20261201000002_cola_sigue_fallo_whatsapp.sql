-- 01-12 (FUNCIONES; lo encontró administración, propuesta de WhatsApp API): envios_programados quedaba en 'enviado'
-- aunque WhatsApp rechazara el mensaje después (estado 'failed' del webhook → wa_mensajes.estado = 'fallido').
-- El 01-12 seis avisos fallaron por 131042 (pago de Meta pendiente) y figuraban enviados.
-- Ahora, cuando el mensaje pasa a 'fallido':
--   · 131042 (pago de Meta pendiente): la fila vuelve a 'pendiente' y se reintenta cada 1 h hasta 72 h desde que se
--     encoló; al pagarse sale sola, y procesar-envios relee el pedido (total, productos, frenos, víspera vencida).
--     Excepción: voltra_entrega_hoy no se reintenta ("hoy te llega" sería falso otro día) → 'fallido'.
--   · cualquier otro código: 'fallido' con el código y el título en ultimo_error.
-- Las filas que ya fallaron antes de esta migración NO se reencolan solas (administración ya corrigió a mano el 01-12).
-- Volver atrás: drop trigger trg_wa_fallido_a_cola on public.wa_mensajes; drop function public.wa_fallido_a_cola();
create or replace function public.wa_fallido_a_cola()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  err jsonb := case jsonb_typeof(NEW.error) when 'array' then NEW.error -> 0 when 'object' then NEW.error else null end;
  codigo text := coalesce(err ->> 'code', '');
  titulo text := left(coalesce(err ->> 'title', err ->> 'message', NEW.error::text, 'sin detalle'), 200);
  env record;
begin
  if NEW.estado is distinct from 'fallido' or OLD.estado is not distinct from 'fallido'
     or NEW.direccion <> 'out' or NEW.wa_message_id is null then
    return NEW;
  end if;
  for env in
    select id, plantilla, creado_en from public.envios_programados
    where wa_message_id = NEW.wa_message_id and estado = 'enviado'
  loop
    if codigo = '131042' and env.plantilla <> 'voltra_entrega_hoy' and now() < env.creado_en + interval '72 hours' then
      update public.envios_programados
         set estado = 'pendiente', enviar_desde = now() + interval '1 hour',
             ultimo_error = '131042 pago de Meta pendiente: se reintenta cada 1 h (hasta 72 h). ' || titulo
       where id = env.id;
    else
      update public.envios_programados
         set estado = 'fallido', ultimo_error = left('WhatsApp rechazó el mensaje: ' || nullif(codigo, '') || ' ' || titulo, 500)
       where id = env.id;
    end if;
  end loop;
  return NEW;
end;
$$;

drop trigger if exists trg_wa_fallido_a_cola on public.wa_mensajes;
create trigger trg_wa_fallido_a_cola
  after update of estado on public.wa_mensajes
  for each row execute function public.wa_fallido_a_cola();

revoke all on function public.wa_fallido_a_cola() from public, anon, authenticated;

-- Las 6 filas del 01-12 (y cualquier otra 'enviado' cuyo mensaje ya está 'fallido'): se corrige el estado a 'fallido'
-- con el código, sin reencolar.
update public.envios_programados e
   set estado = 'fallido',
       ultimo_error = left('WhatsApp rechazó el mensaje (corregido 01-12, sin reintento automático): ' ||
                      coalesce(case jsonb_typeof(m.error) when 'array' then m.error -> 0 ->> 'code' else m.error ->> 'code' end, '') , 500)
  from public.wa_mensajes m
 where m.wa_message_id = e.wa_message_id and m.estado = 'fallido' and e.estado = 'enviado';
