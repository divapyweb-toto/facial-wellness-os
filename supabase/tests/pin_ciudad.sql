-- Prueba de pin_ciudad (20261128000001) con respuestas simuladas en net._http_response. Todo en begin/rollback: las
-- consultas de pg_net de una transacción deshecha nunca salen. Puntos inventados dentro de Paraguay.
begin;
create temp table res (n serial, paso text, obtenido text, esperado text);
-- 1. fuera de Paraguay
insert into res (paso, obtenido, esperado) select '1 fuera de Paraguay', pin_ciudad(0, 0)->>'estado', 'fuera';
-- 2. pin nuevo → pide (intento 1)
insert into res (paso, obtenido, esperado) select '2 pin nuevo: pendiente, intento 1', (pin_ciudad(-25.30001, -57.50001))::text, '{"estado": "pendiente", "intentos": 1}';
-- 3. sin respuesta todavía (intento reciente) → sigue pendiente sin volver a pedir
insert into res (paso, obtenido, esperado) select '3 sin respuesta: pendiente sin repetir', (pin_ciudad(-25.30001, -57.50001)->>'intentos'), '1';
-- 4. Photon 403 + Nominatim 200 con ciudad de PY → ok por Nominatim
insert into net._http_response (id, status_code, content, timed_out, created) values
  (990000000001, 403, '<html>403 Forbidden</html>', false, now()),
  (990000000002, 200, '{"address":{"city":"Ciudad Demo","state":"Departamento Demo","country_code":"py"}}', false, now());
update geo_pin set req_photon = 990000000001, req_nominatim = 990000000002 where clave = '-25.30001,-57.50001';
insert into res (paso, obtenido, esperado) select '4 photon 403 + nominatim ok', (pin_ciudad(-25.30001, -57.50001) = '{"depto": "Departamento Demo", "estado": "ok", "fuente": "nominatim", "ciudad": "Ciudad Demo"}'::jsonb)::text, 'true';
-- 5. ya guardada: no vuelve a consultar
insert into res (paso, obtenido, esperado) select '5 guardada: ok sin consultar', (select intentos::text from geo_pin where clave = '-25.30001,-57.50001') || ' ' || (pin_ciudad(-25.30001, -57.50001)->>'ciudad'), '1 Ciudad Demo';
-- 6. Photon 200 con ciudad (town) de PY → ok por Photon
select pin_ciudad(-25.40002, -57.40002);
insert into net._http_response (id, status_code, content, timed_out, created) values
  (990000000003, 200, '{"features":[{"properties":{"town":"Pueblo Demo","state":"Depto Demo","countrycode":"PY"}}]}', false, now()),
  (990000000004, 403, 'Access denied', false, now());
update geo_pin set req_photon = 990000000003, req_nominatim = 990000000004 where clave = '-25.40002,-57.40002';
insert into res (paso, obtenido, esperado) select '6 photon ok (town)', pin_ciudad(-25.40002, -57.40002)->>'fuente' || ' ' || (pin_ciudad(-25.40002, -57.40002)->>'ciudad'), 'photon Pueblo Demo';
-- 7. ciudad de otro país → no se acepta
select pin_ciudad(-25.50003, -57.30003);
insert into net._http_response (id, status_code, content, timed_out, created) values
  (990000000005, 200, '{"features":[{"properties":{"city":"Ciudad Extranjera","countrycode":"AR"}}]}', false, now()),
  (990000000006, 200, '{"address":{"city":"Ciudad Extranjera","country_code":"ar"}}', false, now());
update geo_pin set req_photon = 990000000005, req_nominatim = 990000000006, ultimo_intento = now() - interval '20 minutes' where clave = '-25.50003,-57.30003';
insert into res (paso, obtenido, esperado) select '7 otro país: no acepta, espera reintento', pin_ciudad(-25.50003, -57.30003)->>'estado', 'pendiente';
-- 8. falló y pasaron 50 min → nuevo intento
update geo_pin set ultimo_intento = now() - interval '55 minutes' where clave = '-25.50003,-57.30003';
insert into res (paso, obtenido, esperado) select '8 pasaron 50 min: intento 2', pin_ciudad(-25.50003, -57.30003)->>'intentos', '2';
-- 9. 4 intentos fallidos → fallo con el detalle
update geo_pin set intentos = 4, req_photon = 990000000001, req_nominatim = 990000000004, ultimo_intento = now() - interval '2 hours' where clave = '-25.50003,-57.30003';
insert into res (paso, obtenido, esperado) select '9 cuatro intentos: fallo', (pin_ciudad(-25.50003, -57.30003) = '{"estado": "fallo", "detalle": "photon 403; nominatim 403; ", "intentos": 4}'::jsonb)::text, 'true';
-- 10. permisos: anon y authenticated no pueden llamarla
insert into res (paso, obtenido, esperado) select '10 anon/authenticated sin permiso', has_function_privilege('anon', 'public.pin_ciudad(double precision, double precision)', 'execute')::text || ' ' || has_function_privilege('authenticated', 'public.pin_ciudad(double precision, double precision)', 'execute')::text, 'false false';
select n, paso, case when obtenido = esperado then 'OK' else 'MAL: ' || coalesce(obtenido, 'null') end resultado from res order by n;
rollback;
