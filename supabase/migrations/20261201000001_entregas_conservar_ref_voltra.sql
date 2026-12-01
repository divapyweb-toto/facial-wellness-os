-- 01-12 (FUNCIONES, pedido de administración): una fila de entregas que ya tiene referencia de Voltra (VT-N) no la
-- pierde cuando un import la reescribe sin el prefijo. Lucero quedó con códigos '1109', '1112f' para pedidos VT: el
-- export y la rendición escriben n_referencia = '1109' y tienda = 'fw' en la misma clave (L-1109) y deshacían la
-- asociación hecha a mano o por teléfono e importe (asociarRefsVoltra en src/lib/exportLucero.js).
-- Volver atrás: drop trigger trg_entregas_conservar_ref_voltra on public.entregas; drop function public.entregas_conservar_ref_voltra();
create or replace function public.entregas_conservar_ref_voltra()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if OLD.n_referencia ~* '^VT-[0-9]+$' and coalesce(NEW.n_referencia, '') !~* '^VT-[0-9]+$' then
    NEW.n_referencia := OLD.n_referencia;
    NEW.tienda := OLD.tienda;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trg_entregas_conservar_ref_voltra on public.entregas;
create trigger trg_entregas_conservar_ref_voltra
  before update on public.entregas
  for each row execute function public.entregas_conservar_ref_voltra();
