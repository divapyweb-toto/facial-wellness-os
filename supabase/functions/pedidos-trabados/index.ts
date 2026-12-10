// pedidos-trabados · Edge Function (solo service role). 12-10-2026. Reglas en logica.ts, I/O en io.ts.
// Cron cada 10 min (body {origen:"pg_cron"}): corrige en Shopify lo que no coincide con Voltra OS (CONFIRMADO,
// cancelados por el cliente, FALTAN_DATOS). {modo:"simular"}: lista qué haría, sin tocar nada.
// A mano: {acciones: [{pedido: "#1016", quitar_etiqueta: "FALTAN_DATOS"}, {pedido: "#1005", agregar_etiqueta: "CONFIRMADO"}, {pedido: "#1019", cancelar: true}]}.
import { conServiceRole } from "../_shared/auth_servicio.ts";
import { db } from "../_shared/db.ts";
import { marcarPreparado } from "../_shared/shopify_preparar.ts";
import { cancelarEnShopify, candadosTomados, coberturaCiudades, ejecutar, estadoSinCobertura, etiqueta, idCandadoAuto, pedidosAbiertos, PIN_PENDIENTE, registrarError, soltarCandado, tomarCandado } from "./io.ts";
import { accionesPara, revisarCoberturaDe } from "./logica.ts";
import { avisoRutaPap } from "./aviso_ruta_pap.ts";
import { sincronizarCancelaciones } from "./cancelaciones_ventas.ts";
import { leerCanalCourier } from "../_shared/aviso_courier_wa_io.ts";
import { activarPlantillaReprogramar, depsReales as depsPlantilla } from "./plantilla_reprogramar.ts";
import { entregasParaActuar } from "./entregas_actuar_io.ts";
import { alertaPlazoPap } from "./plazo_pap_io.ts";
import { casosParaCourier, sembrarYaAvisados } from "./casos_courier_envio_io.ts";
import { alertaPagadosConCobro } from "./pagados_con_cobro_io.ts";
import { alertaMontoGuia } from "./monto_guia_io.ts";

type AccionManual = { pedido: string; quitar_etiqueta?: string; agregar_etiqueta?: string; cancelar?: boolean; preparar?: boolean };

async function automatico(simular: boolean) {
  const ahora = new Date();
  const pedidos = await pedidosAbiertos(ahora);
  const tomados = await candadosTomados(pedidos.map((p) => p.shopifyOrderId));
  // 20-10: cobertura contra entrega desde la tabla de tarifas (rpc sugerir_courier), solo de las ciudades que importan.
  const coberturas = await coberturaCiudades(pedidos.filter(revisarCoberturaDe).map((p) => p.ciudad)); // 16-11: + SIN_COBERTURA que pueden volver
  const sinCob = await estadoSinCobertura(pedidos).catch((e) => (console.warn("pedidos-trabados sin cobertura:", e instanceof Error ? e.message : e), new Map()));
  const hechos: Array<{ pedido: string; accion: string; ok: boolean; error?: string }> = [];
  let pinsEstaCorrida = 0;
  for (const p of pedidos) {
    const puse = tomados.has(idCandadoAuto("agregar_faltan_datos", p.shopifyOrderId));
    // 29-10: si ya se buscó la ciudad del pin una vez y sigue sin reconocerse, se le pide al cliente (pedir_ciudad).
    const pinIntentado = tomados.has(idCandadoAuto("ciudad_desde_pin", p.shopifyOrderId));
    // 05-11: la ciudad se corrobora con el pin una vez por pedido (máx. 5 por corrida: cada una consulta Photon).
    const pinCorroborado = tomados.has(idCandadoAuto("corroborar_ciudad_pin", p.shopifyOrderId)) || pinsEstaCorrida >= 5;
    // 10-12: ya se le pidió la ciudad al cliente (con pin y sigue desconocida → CIUDAD_SIN_TARIFA).
    const pedirCiudadHecho = tomados.has(idCandadoAuto("pedir_ciudad", p.shopifyOrderId));
    for (const a of accionesPara(p, ahora, puse, coberturas, sinCob, pinIntentado, pinCorroborado, pedirCiudadHecho)) {
      if (a === "corroborar_ciudad_pin") pinsEstaCorrida++;
      const id = idCandadoAuto(a, p.shopifyOrderId);
      if (tomados.has(id)) continue; // ya se hizo una vez: si alguien lo deshizo a mano, se respeta
      if (simular) {
        hechos.push({ pedido: p.nombre, accion: a, ok: true });
        continue;
      }
      if (!(await tomarCandado(id, { pedido: p.nombre, accion: a }))) continue;
      const e = await ejecutar(a, p.shopifyOrderId, p.notas, p.direccion, p.ciudad).catch((x) => String(x));
      // 28-11: la ciudad del pin todavía se está consultando (desde la base): se suelta el candado y se reintenta.
      if (e === PIN_PENDIENTE) {
        await soltarCandado(id).catch((x) => registrarError(id, `no se pudo soltar el candado: ${x}`));
        hechos.push({ pedido: p.nombre, accion: a, ok: true, error: "pendiente: se reintenta" });
        continue;
      }
      if (e) await registrarError(id, e);
      hechos.push({ pedido: p.nombre, accion: a, ok: !e, ...(e ? { error: e } : {}) });
    }
  }
  // 19-10: aviso "en recorrido de reparto" para PaP (aviso_ruta_pap.ts). Un error acá no frena lo demás.
  const ruta = await avisoRutaPap(ahora, simular).catch((e) => ({ activo: true, error: e instanceof Error ? e.message : String(e), hechos: [] }));
  // 21-10: pedido cancelado en Shopify → la venta de Voltra OS se entera (cancelaciones_ventas.ts). Un error acá no frena lo demás.
  const cancelaciones = await leerCanalCourier().then((canal) => sincronizarCancelaciones(simular, canal)).catch((e) => [{ pedido: "-", clase: "error", resultado: e instanceof Error ? e.message : String(e) }]);
  // 21-10: que nada quede parado: entregas fallidas de Lucero, última chance de PaP, pedidos parados (9:00) y rendición atrasada (entregas_actuar.ts).
  const actuar = await entregasParaActuar(ahora, simular).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  // 22-10: activa sola la plantilla de reprogramación de Lucero cuando Meta la aprueba (un error acá no frena lo demás).
  const plantilla = await activarPlantillaReprogramar(depsPlantilla, simular).catch((e) => ({ resultado: `error: ${e instanceof Error ? e.message : String(e)}` }));
  // 26-10: PaP con más de 5 días hábiles en oficina / ruta / borrador → Telegram una vez por pedido (plazo_pap.ts).
  const plazoPap = await alertaPlazoPap(ahora, simular).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  // 04-11: casos para el courier (casos_courier_envio.ts): un Telegram por courier lun–sáb 08:30 y 14:00; urgentes ya.
  const casos = await casosParaCourier(ahora, simular).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  // 16-11: pagado por adelantado con guía a cobrar → Telegram una vez por pedido y caso (pagados_con_cobro.ts).
  const pagadosCobro = await alertaPagadosConCobro(ahora, simular).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  // 02-12: guía en camino con un monto distinto del pedido → aviso "monto_corregido" al courier (monto_guia.ts).
  const montoGuia = await alertaMontoGuia(ahora, simular).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  return { revisados: pedidos.length, acciones: hechos, aviso_ruta_pap: ruta, plantilla_reprogramar: plantilla, cancelaciones, que_nada_quede_parado: actuar, plazo_pap: plazoPap, casos_courier: casos, pagados_con_cobro: pagadosCobro, monto_guia: montoGuia };
}

async function manual(acciones: AccionManual[]) {
  const res: Array<{ pedido: string; accion: string; ok: boolean; error?: string }> = [];
  for (const a of acciones) {
    const { data } = await db().from("shopify_pedidos").select("shopify_order_id").eq("nombre", a.pedido).eq("es_borrador", false).maybeSingle();
    const id = data ? Number(data.shopify_order_id) : null;
    if (!id) {
      res.push({ pedido: a.pedido, accion: "buscar", ok: false, error: "no está en shopify_pedidos" });
      continue;
    }
    const pasos: Array<[string, () => Promise<string | null>]> = [];
    if (a.quitar_etiqueta) pasos.push([`quitar ${a.quitar_etiqueta}`, () => etiqueta(id, a.quitar_etiqueta!, false)]);
    if (a.agregar_etiqueta) pasos.push([`agregar ${a.agregar_etiqueta}`, () => etiqueta(id, a.agregar_etiqueta!, true)]);
    if (a.cancelar) pasos.push(["cancelar", () => cancelarEnShopify(id)]);
    // Preparado sin aviso al cliente (mismo camino que Despacho). Ej.: retiro en persona ya entregado.
    if (a.preparar) pasos.push(["preparar", async () => { const r = await marcarPreparado(id); return r.ok ? null : (r.error ?? "no se pudo"); }]);
    for (const [nombre, f] of pasos) {
      const e = await f().catch((x) => String(x));
      res.push({ pedido: a.pedido, accion: nombre, ok: !e, ...(e ? { error: e } : {}) });
    }
  }
  return { acciones: res };
}

Deno.serve(conServiceRole(async (req: Request) => {
  try {
    const b = await req.json().catch(() => ({})) as { origen?: string; modo?: string; acciones?: AccionManual[]; sembrar_casos_avisados?: boolean };
    // 04-11: siembra única de los casos que Enrique mandó a mano (casos_courier_envio_io.ts); sin modo "aplicar" solo simula.
    const r = b.sembrar_casos_avisados ? await sembrarYaAvisados(b.modo !== "aplicar") : b.acciones?.length ? await manual(b.acciones) : await automatico(b.origen !== "pg_cron" && b.modo !== "aplicar");
    console.log("pedidos-trabados", JSON.stringify(r));
    return Response.json({ ok: true, ...r });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("pedidos-trabados:", msg);
    return Response.json({ ok: false, error: msg }, { status: 500 });
  }
}));
