// pedidos-trabados · I/O real: pedidos abiertos de Supabase, candados en eventos_crudos y acciones en Shopify.
import { db } from "../_shared/db.ts";
import { gql } from "../_shared/shopify.ts";
import { enviarTexto } from "../_shared/wa.ts";
import { avisar } from "../_shared/telegram.ts";
import { type Accion, claveCobertura, type Cobertura, coordenadasPin, direccionDesdeNota, type EstadoSinCobertura, type PedidoAbierto, trasAvisoSinCobertura, decidirCiudadPin, notaCiudadPin, TAG_CIUDAD_POR_PIN, TAG_PAGO_REQUERIDO } from "./logica.ts";

type Obj = Record<string, unknown>;
const txt = (v: unknown) => (typeof v === "string" ? v : "");

/** Pedidos de los últimos 14 días, no borrador, ni cancelados ni preparados en Shopify. */
export async function pedidosAbiertos(ahora: Date): Promise<PedidoAbierto[]> {
  const desde = new Date(ahora.getTime() - 14 * 24 * 3_600_000).toISOString();
  const { data, error } = await db().from("shopify_pedidos")
    .select("shopify_order_id,nombre,estado_confirmacion,tags,actualizado_en,raw")
    .eq("es_borrador", false).gte("creado_en", desde);
  if (error) throw new Error(`shopify_pedidos: ${error.message}`);
  return (data ?? []).flatMap((p) => {
    const r = (p.raw ?? {}) as Obj;
    if (r.cancelled_at || r.cancelledAt) return [];
    const ful = txt(r.fulfillment_status || r.displayFulfillmentStatus).toLowerCase();
    if (ful === "fulfilled") return [];
    const dir = (r.shipping_address ?? r.shippingAddress ?? {}) as Obj;
    const attrs = (r.note_attributes ?? r.customAttributes ?? []) as Array<{ name?: string; key?: string; value?: string }>;
    return [{
      shopifyOrderId: Number(p.shopify_order_id),
      nombre: String(p.nombre ?? p.shopify_order_id),
      estado: p.estado_confirmacion ?? null,
      tags: (p.tags ?? []) as string[],
      actualizadoEn: p.actualizado_en ?? null,
      direccion: [txt(dir.address1), txt(dir.address2)].filter(Boolean).join(", "),
      ciudad: txt(dir.city),
      notas: [txt(r.note), ...attrs.map((a) => `${a.name ?? a.key ?? ""}: ${a.value ?? ""}`)].join("\n"),
      productos: ((r.line_items ?? r.lineItems ?? []) as Obj[]).map((l) => txt(l.title ?? l.name)),
    }];
  });
}

/**
 * 20-10: cobertura contra entrega de cada ciudad según la rpc sugerir_courier (tabla tarifas_courier). Una llamada por
 * ciudad distinta, en paralelo. Una ciudad cuya llamada falla queda fuera del mapa (logica.ts usa la lista vieja).
 */
export async function coberturaCiudades(ciudades: string[]): Promise<Map<string, Cobertura>> {
  const unicas = [...new Set(ciudades.map(claveCobertura).filter(Boolean))];
  const mapa = new Map<string, Cobertura>();
  await Promise.all(unicas.map(async (ciudad) => {
    try {
      const { data, error } = await db().rpc("sugerir_courier", { p_ciudad: ciudad, p_cod: true });
      if (error) throw new Error(error.message);
      const r = (data ?? {}) as Obj;
      if (typeof r.sin_cobertura === "boolean" && typeof r.ciudad_reconocida === "boolean") {
        const ops = (Array.isArray(r.opciones) ? r.opciones : []) as Obj[];
        const cobra = (c: string) => ops.some((o) => o.courier === c && o.valido === true);
        mapa.set(ciudad, { sin_cobertura: r.sin_cobertura, ciudad_reconocida: r.ciudad_reconocida, lucero: cobra("lucero"), pap: cobra("pap") });
      }
    } catch (e) {
      console.warn(`pedidos-trabados: sugerir_courier('${ciudad}') falló, uso la lista vieja:`, e instanceof Error ? e.message : e);
    }
  }));
  return mapa;
}

/**
 * 21-10: para los pedidos con SIN_COBERTURA, cuándo salió el aviso (candado auto_avisar_sin_cobertura) y si el cliente
 * mandó una foto o un archivo después (posible comprobante).
 */
export async function estadoSinCobertura(pedidos: PedidoAbierto[]): Promise<Map<number, EstadoSinCobertura>> {
  // 05-11: también PAGO_ANTICIPADO_REQUERIDO (candado auto_pago_requerido, lo toma el bot al pedir el pago).
  const tieneTag = (p: PedidoAbierto, x: string) => p.tags.some((t) => t.toUpperCase() === x);
  const candadoDe = new Map(pedidos.filter((p) => tieneTag(p, "SIN_COBERTURA") || tieneTag(p, TAG_PAGO_REQUERIDO))
    .map((p) => [p.shopifyOrderId, tieneTag(p, "SIN_COBERTURA") ? idCandadoAuto("avisar_sin_cobertura", p.shopifyOrderId) : `auto_pago_requerido:${p.shopifyOrderId}`]));
  const ids = [...candadoDe.keys()];
  const mapa = new Map<number, EstadoSinCobertura>();
  if (!ids.length) return mapa;
  const sb = db();
  const [{ data: cand }, { data: peds }] = await Promise.all([
    sb.from("eventos_crudos").select("id_externo,procesado_en,recibido_en").in("id_externo", [...candadoDe.values()]),
    sb.from("shopify_pedidos").select("shopify_order_id,cliente_id").in("shopify_order_id", ids),
  ]);
  for (const id of ids) {
    const c = (cand ?? []).find((x: Obj) => x.id_externo === candadoDe.get(id)) as Obj | undefined;
    const avisoEn = c ? txt(c.procesado_en || c.recibido_en) || null : null;
    const cliente = (peds ?? []).find((x: Obj) => Number(x.shopify_order_id) === id)?.cliente_id as string | undefined;
    let adjuntoDespues = false;
    if (avisoEn && cliente) {
      const { count } = await sb.from("wa_mensajes").select("id", { count: "exact", head: true })
        .eq("cliente_id", cliente).eq("direccion", "in").in("tipo", ["image", "document"]).gte("creado_en", avisoEn);
      adjuntoDespues = (count ?? 0) > 0;
    }
    mapa.set(id, { avisoEn, adjuntoDespues });
  }
  return mapa;
}

/** 21-10: 48 h sin pago tras el aviso de "sin cobertura" → cancelar en Shopify, mensaje amable (ventana abierta) y Telegram. */
async function cancelarSinCobertura(orderId: number, requerido = false): Promise<string | null> {
  const sb = db();
  const { data: ped } = await sb.from("shopify_pedidos").select("nombre,cliente_id,telefono,raw").eq("shopify_order_id", orderId).maybeSingle();
  if (!ped) return "pedido no encontrado";
  const e = await cancelarEnShopify(orderId);
  if (e) {
    await avisar(`⚠️ <b>${ped.nombre}</b>: no lo pude cancelar en Shopify (${requerido ? "pago anticipado pedido" : "sin cobertura"}, 48 h sin pago): ${e}`, undefined,
      { tipo: "sin_cobertura_cancelar_fallo", destino: "admin", pedido: ped.nombre, unaVezPorDia: true, clave: String(orderId) }).catch(() => null);
    return e;
  }
  await etiqueta(orderId, requerido ? "PAGO_REQUERIDO_CANCELADO" : "SIN_COBERTURA_CANCELADO", true);
  let enviado = false, motivo = "";
  const { data: conv } = ped.cliente_id
    ? await sb.from("wa_conversaciones").select("id,ultima_entrada_en").eq("cliente_id", ped.cliente_id).order("ultima_entrada_en", { ascending: false, nullsFirst: false }).limit(1).maybeSingle()
    : { data: null };
  const abierta = conv?.ultima_entrada_en && Date.now() - Date.parse(conv.ultima_entrada_en) < 23 * 3_600_000;
  if (!ped.telefono) motivo = "sin teléfono";
  else if (!abierta) motivo = "ventana de 24 h cerrada";
  else {
    const dir = (((ped.raw ?? {}) as Obj).shipping_address ?? {}) as Obj;
    const primer = txt(dir.first_name) || txt(dir.name).split(" ")[0] || "";
    // 05-11: texto propuesto por WhatsApp API para el pago anticipado pedido (no menciona devoluciones).
    const texto = requerido
      ? `${primer ? `${primer}, como` : "Como"} no nos llegó el pago, dimos de baja tu pedido ${ped.nombre}. Si todavía lo querés, escribinos por acá y lo armamos de nuevo 🙌`
      : `Como no pudimos coordinar el pago, cancelamos el pedido ${ped.nombre}. Si querés retomarlo, escribinos cuando quieras 🙌`;
    const r = await enviarTexto(String(ped.telefono).replace(/\D/g, ""), texto,
      { clienteId: ped.cliente_id, conversacionId: conv?.id ?? null });
    enviado = r.ok;
    if (!r.ok) motivo = `WhatsApp: ${r.error ?? "falló"}`;
  }
  await avisar(`❌ <b>${ped.nombre}</b> cancelado: ${requerido ? "se le pidió pago anticipado (devoluciones previas)" : "sin cobertura contra entrega"} y 48 h sin pago anticipado.\n` +
    (enviado ? "Le avisé al cliente." : `No le avisé al cliente (${motivo}).`), undefined,
    { tipo: "sin_cobertura_cancelado", destino: "admin", pedido: ped.nombre }).catch(() => null);
  return null;
}

/** 21-10: mandó foto o archivo después del aviso → no se cancela; Enrique revisa si es el comprobante (una vez). */
async function revisarComprobanteSinCobertura(orderId: number, requerido = false): Promise<string | null> {
  const { data: ped } = await db().from("shopify_pedidos").select("nombre,telefono").eq("shopify_order_id", orderId).maybeSingle();
  if (!ped) return "pedido no encontrado";
  const tel = String(ped.telefono ?? "").replace(/\D/g, "");
  await avisar(`🧾 <b>${ped.nombre}</b> (${requerido ? "pago anticipado pedido" : "sin cobertura"}): pasaron 48 h y el cliente mandó una foto o un archivo. No lo cancelé: ` +
    `revisá si es el comprobante y marcalo PAGADO, o cancelalo a mano.${tel ? ` https://wa.me/${tel}` : ""}`, undefined,
    { tipo: "sin_cobertura_revisar_comprobante", destino: "enrique", pedido: ped.nombre });
  return null;
}

/**
 * 21-10: JawFlex va por PaP porque Lucero no llega a la ciudad (lo asigna Despacho). Telegram, una vez por pedido; si
 * Telegram falla 3 veces se suelta el candado y el cron lo reintenta en 10 min.
 */
async function avisarJawflexPap(orderId: number): Promise<string | null> {
  const { data: ped } = await db().from("shopify_pedidos").select("nombre,raw").eq("shopify_order_id", orderId).maybeSingle();
  if (!ped) return "pedido no encontrado";
  const ciudad = txt((((ped.raw as Obj | null)?.shipping_address ?? {}) as Obj).city);
  const texto = `⚠ JawFlex ${ped.nombre} → PaP (Lucero no llega a ${ciudad || "esa ciudad"}). Entrega histórica PaP 60%. Si no querés mandarlo, avisá antes del despacho.`;
  let ultimo = "";
  for (let i = 0; i < 3; i++) {
    const r = await avisar(texto, undefined, { tipo: "jawflex_por_pap", destino: "admin", pedido: ped.nombre });
    if (r.ok) return null;
    ultimo = r.error ?? "Telegram falló";
    await new Promise((z) => setTimeout(z, 1500));
  }
  await db().from("eventos_crudos").delete().eq("fuente", "shopify").eq("id_externo", idCandadoAuto("avisar_jawflex_pap", orderId));
  return `Telegram: ${ultimo}`;
}

export const idCandadoAuto = (accion: Accion, orderId: number) => `auto_${accion}:${orderId}`;

/** Candados auto_* ya tomados para estos pedidos. */
export async function candadosTomados(ids: number[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const claves = ids.flatMap((id) => (["agregar_confirmado", "cancelar", "agregar_faltan_datos", "quitar_faltan_datos", "completar_direccion", "ciudad_desde_pin", "corroborar_ciudad_pin", "cancelar_pago_requerido", "revisar_comprobante_pago_requerido", "avisar_sin_cobertura", "cancelar_sin_cobertura", "revisar_comprobante_sin_cobertura", "avisar_jawflex_pap", "pedir_ciudad", "marcar_ciudad_sin_tarifa", "quitar_ciudad_sin_tarifa"] as Accion[]).map((a) => idCandadoAuto(a, id)));
  const { data, error } = await db().from("eventos_crudos").select("id_externo").eq("fuente", "shopify").in("id_externo", claves);
  if (error) throw new Error(`eventos_crudos: ${error.message}`);
  return new Set((data ?? []).map((x) => x.id_externo as string));
}

/** Toma el candado (false si ya existía). */
export async function tomarCandado(id: string, payload: Obj): Promise<boolean> {
  const { error } = await db().from("eventos_crudos").insert({ fuente: "shopify", id_externo: id, payload, procesado_en: new Date().toISOString() });
  if (!error) return true;
  if (error.code === "23505") return false;
  throw new Error(`eventos_crudos: ${error.message}`);
}

export async function registrarError(id: string, mensaje: string): Promise<void> {
  await db().from("eventos_crudos").update({ error: mensaje }).eq("fuente", "shopify").eq("id_externo", id);
}

const errores = (u: Array<{ message: string }> | undefined) => (u ?? []).map((e) => e.message).join("; ") || null;

export async function etiqueta(orderId: number, tag: string, agregar: boolean): Promise<string | null> {
  const m = agregar ? "tagsAdd" : "tagsRemove";
  const r = await gql<Record<string, { userErrors: Array<{ message: string }> }>>(
    `mutation($id: ID!, $tags: [String!]!) { ${m}(id: $id, tags: $tags) { userErrors { message } } }`,
    { id: `gid://shopify/Order/${orderId}`, tags: [tag] },
  );
  return errores(r[m]?.userErrors);
}

/** Cancela en Shopify sin avisar al cliente, sin reembolso (COD: no cobró) y devolviendo el stock. */
export async function cancelarEnShopify(orderId: number): Promise<string | null> {
  const r = await gql<{ orderCancel: { orderCancelUserErrors: Array<{ message: string }> } }>(
    `mutation($id: ID!) { orderCancel(orderId: $id, reason: CUSTOMER, refund: false, restock: true, notifyCustomer: false) { orderCancelUserErrors { message } } }`,
    { id: `gid://shopify/Order/${orderId}` },
  );
  return errores(r.orderCancel.orderCancelUserErrors);
}

/** 15-10: carga en Shopify la dirección que el vendedor dejó en la nota (ver direccionDesdeNota). */
export async function completarDireccion(orderId: number, notas: string): Promise<string | null> {
  const d = direccionDesdeNota(notas);
  if (!d) return "la nota no tiene ciudad y calle o mapa";
  const r = await gql<{ orderUpdate: { userErrors: Array<{ message: string }> } }>(
    `mutation($i: OrderInput!) { orderUpdate(input: $i) { userErrors { message } } }`,
    { i: { id: `gid://shopify/Order/${orderId}`, shippingAddress: { ...d, countryCode: "PY" } } },
  );
  return errores(r.orderUpdate.userErrors);
}

/**
 * 28-11: ciudad (y departamento) de un pin, consultada DESDE LA BASE (rpc pin_ciudad, migración 20261128000001). Desde
 * las funciones de Supabase Photon da 403, BigDataCloud bloqueó la IP ("no server-side") y Nominatim da 403; desde la
 * base (pg_net) Photon y Nominatim responden. La respuesta llega después: 'pendiente' = se reintenta en la próxima corrida
 * (la base reintenta cada 50 min, hasta 4 veces). Un error de la base también cuenta como pendiente (no gasta el intento).
 */
export type ResultadoPin = { estado: "ok"; ciudad: string; depto: string | null } | { estado: "pendiente" } | { estado: "fallo"; detalle: string };
export async function ciudadDePin(lat: number, lng: number): Promise<ResultadoPin> {
  const { data, error } = await db().rpc("pin_ciudad", { p_lat: lat, p_lng: lng });
  if (error) { console.warn("pin_ciudad:", error.message); return { estado: "pendiente" }; }
  return interpretarPin(data);
}

/** Respuesta de pin_ciudad → resultado (exportado para las pruebas). */
export function interpretarPin(data: unknown): ResultadoPin {
  const o = (data ?? {}) as Obj;
  const limpio = (x: unknown) => (typeof x === "string" ? x.trim() : "");
  const ciudad = limpio(o.ciudad);
  if (o.estado === "ok" && ciudad) return { estado: "ok", ciudad, depto: limpio(o.depto) || null };
  if (o.estado === "pendiente") return { estado: "pendiente" };
  if (o.estado === "fuera") return { estado: "fallo", detalle: "el pin no está en Paraguay" };
  if (o.estado === "fallo") return { estado: "fallo", detalle: `sin ciudad después de ${Number(o.intentos) || 0} intentos (${limpio(o.detalle).replace(/;$/, "") || "sin detalle"})` };
  return { estado: "pendiente" };
}

/** 28-11: lo devuelve una acción del pin cuando la consulta sigue en curso: se suelta el candado y se reintenta. */
export const PIN_PENDIENTE = "pin_pendiente";

/** 28-11: suelta un candado auto_* (para reintentar en la próxima corrida). */
export async function soltarCandado(id: string): Promise<void> {
  const { error } = await db().from("eventos_crudos").delete().eq("fuente", "shopify").eq("id_externo", id);
  if (error) throw new Error(`eventos_crudos (soltar): ${error.message}`);
}

/** 05-11: nombre de la ciudad según la tabla de tarifas (PaP sin estimar o Lucero); null si ningún courier la tiene. */
async function ciudadDeTabla(ciudad: string): Promise<string | null> {
  if (!ciudad.trim()) return null;
  for (const courier of ["pap", "lucero"]) {
    const { data } = await db().rpc("tarifa_courier", { p_courier: courier, p_ciudad: ciudad });
    const t = (data ?? null) as Obj | null;
    if (t && t.estimado !== true && txt(t.ciudad)) return txt(t.ciudad);
  }
  return null;
}

/**
 * 05-11: compara la ciudad escrita con la del pin (una vez por pedido, candado auto_corroborar_ciudad_pin). Si hay que
 * corregir: Shipping City (y departamento) en Shopify, etiqueta CIUDAD_POR_PIN y una línea en la nota del pedido.
 */
async function corroborarCiudadPin(orderId: number, p: Pick<PedidoAbierto, "direccion" | "notas" | "ciudad">): Promise<string | null> {
  const c = coordenadasPin(p);
  if (!c) return null;
  const res = await ciudadDePin(c.lat, c.lng);
  if (res.estado === "pendiente") return PIN_PENDIENTE;
  const lugar = res.estado === "ok" ? res : null;
  const [canonEscrita, canonPin] = await Promise.all([ciudadDeTabla(p.ciudad), lugar ? ciudadDeTabla(lugar.ciudad) : Promise.resolve(null)]);
  const d = decidirCiudadPin({ escrita: p.ciudad, pin: lugar?.ciudad ?? null, canonEscrita, canonPin });
  if (!d.cambiar) return null;
  const { data: ped } = await db().from("shopify_pedidos").select("raw").eq("shopify_order_id", orderId).maybeSingle();
  const notaVieja = txt(((ped?.raw ?? {}) as Obj).note);
  const linea = notaCiudadPin(p.ciudad, d.nueva);
  const r = await gql<{ orderUpdate: { userErrors: Array<{ message: string }> } }>(
    `mutation($i: OrderInput!) { orderUpdate(input: $i) { userErrors { message } } }`,
    { i: { id: `gid://shopify/Order/${orderId}`, shippingAddress: { city: d.nueva, ...(lugar?.depto ? { province: lugar.depto } : {}) },
      note: notaVieja ? `${notaVieja}\n${linea}` : linea } },
  );
  return errores(r.orderUpdate.userErrors) ?? await etiqueta(orderId, TAG_CIUDAD_POR_PIN, true);
}

async function cargarCiudadDePin(orderId: number, p: Pick<PedidoAbierto, "direccion" | "notas">): Promise<string | null> {
  const c = coordenadasPin(p);
  if (!c) return "sin pin";
  const res = await ciudadDePin(c.lat, c.lng);
  if (res.estado === "pendiente") return PIN_PENDIENTE;
  if (res.estado === "fallo") return `no se pudo leer la ciudad del pin: ${res.detalle}`;
  const lugar = res;
  const r = await gql<{ orderUpdate: { userErrors: Array<{ message: string }> } }>(
    `mutation($i: OrderInput!) { orderUpdate(input: $i) { userErrors { message } } }`,
    { i: { id: `gid://shopify/Order/${orderId}`, shippingAddress: { city: lugar.ciudad, ...(lugar.depto ? { province: lugar.depto } : {}) } } },
  );
  return errores(r.orderUpdate.userErrors);
}

const gs = (n: number) => n.toLocaleString("es-PY").replace(/,/g, ".");

/**
 * 15-10 (Enrique, #1056): ciudad sin cobertura contra entrega → al cliente, si la ventana de 24 h está abierta, se le
 * ofrece pagar por adelantado y mandarlo por una transportadora que llegue.
 * 02-11 (#1176): SIN_COBERTURA y las 48 h arrancan solo si el aviso salió. Si no salió (ventana cerrada, sin teléfono, sin
 * alias, error de WhatsApp) no se etiqueta, se suelta el candado para reintentar en la próxima corrida y se avisa a
 * Enrique una vez por día. Mientras tanto la cobertura frena el despacho (lista-despacho y Despacho miran la tabla).
 */
async function avisarSinCobertura(orderId: number): Promise<string | null> {
  const sb = db();
  const { data: ped } = await sb.from("shopify_pedidos").select("nombre,cliente_id,telefono,total,raw").eq("shopify_order_id", orderId).maybeSingle();
  if (!ped) return "pedido no encontrado";
  const dir = ((ped.raw as Obj | null)?.shipping_address ?? {}) as Obj;
  const ciudad = txt(dir.city), primer = txt(dir.first_name) || txt(dir.name).split(" ")[0] || "";
  const total = Number(ped.total ?? 0);
  let enviado = false, motivo = "";
  const { data: conv } = ped.cliente_id
    ? await sb.from("wa_conversaciones").select("id,ultima_entrada_en").eq("cliente_id", ped.cliente_id).order("ultima_entrada_en", { ascending: false, nullsFirst: false }).limit(1).maybeSingle()
    : { data: null };
  const abierta = conv?.ultima_entrada_en && Date.now() - Date.parse(conv.ultima_entrada_en) < 23 * 3_600_000;
  const { data: cfg } = await sb.from("config_wa").select("valor").eq("clave", "pago_prioridad").maybeSingle();
  const pago = (cfg?.valor ?? {}) as { alias?: string; titular?: string };
  if (!ped.telefono) motivo = "sin teléfono";
  else if (!abierta) motivo = "ventana de 24 h cerrada";
  else if (!pago.alias) motivo = "falta el alias en config_wa.pago_prioridad";
  else {
    const texto = `${primer ? `${primer}, te` : "Te"} escribo por tu pedido ${ped.nombre} 🙌\n` +
      `Nuestras transportadoras con pago al recibir no llegan a ${ciudad}.\n` +
      `Si lo pagás por adelantado, te lo mandamos por una transportadora que sí llega a tu ciudad, por el mismo total de Gs ${gs(total)}.\n` +
      `💳 Transferí a: ${pago.alias}${pago.titular ? ` — ${pago.titular}` : ""}\n` +
      "Mandame el comprobante por acá y lo despachamos.";
    const r = await enviarTexto(String(ped.telefono).replace(/\D/g, ""), texto, { clienteId: ped.cliente_id, conversacionId: conv?.id ?? null });
    enviado = r.ok;
    if (!r.ok) motivo = `WhatsApp: ${r.error ?? "falló"}`;
  }
  const { etiquetar, soltarCandado } = trasAvisoSinCobertura(enviado);
  const e = etiquetar ? await etiqueta(orderId, "SIN_COBERTURA", true) : null;
  if (soltarCandado) await sb.from("eventos_crudos").delete().eq("fuente", "shopify").eq("id_externo", idCandadoAuto("avisar_sin_cobertura", orderId));
  const tel = String(ped.telefono ?? "").replace(/\D/g, "");
  await avisar(
    `📍 <b>${ped.nombre}</b>: ${ciudad} no tiene cobertura contra entrega (ni PaP ni Lucero).\n` +
      (enviado ? "Ya le ofrecí pagar por adelantado y mandarlo por otra transportadora. Si manda el comprobante, despachalo forzado en Despacho."
        : `No le pude escribir (${motivo}). Escribile vos: https://wa.me/${tel}`),
    undefined,
    // 27-10: si el sistema ya le escribió al cliente es informativo (admin); si no pudo, Enrique tiene que escribirle.
    enviado ? { tipo: "sin_cobertura_avisado", destino: "admin", pedido: ped.nombre }
      : { tipo: "sin_cobertura_escribile", destino: "enrique", pedido: ped.nombre, unaVezPorDia: true, clave: String(orderId) },
  ).catch(() => null);
  return e ?? (enviado || motivo === "ventana de 24 h cerrada" ? null : motivo);
}

/** 29-10: texto libre para pedir la ciudad (ventana de 24 h abierta). El pin primero: con el pin la ciudad sale sola. */
export function textoPedirCiudad(primerNombre: string, pedido: string): string {
  return `${primerNombre ? `${primerNombre}, para` : "Para"} despachar tu pedido ${pedido} nos falta saber la ciudad 🙌\n` +
    "¿Nos mandás tu ubicación 📍 por acá, o el nombre de tu ciudad?";
}

/**
 * 29-10 (#1150 ciudad "Casa"): la ciudad no está en las tablas y no hay pin (o el pin no alcanzó) → se le pide al
 * cliente, UNA vez (candado auto_pedir_ciudad). Con la ventana de 24 h abierta, texto libre; si no, la plantilla
 * aprobada voltra_completar_direccion por la cola (envios_programados, clave dir:<id>: la misma que usa
 * seguimiento-chat para FALTAN_DATOS, así el cliente no recibe dos pedidos de datos). Sin teléfono o sin chat →
 * Telegram a Enrique (lo único que el sistema no puede hacer solo). Nunca pone SIN_COBERTURA.
 */
async function pedirCiudad(orderId: number): Promise<string | null> {
  const sb = db();
  const { data: ped } = await sb.from("shopify_pedidos").select("nombre,cliente_id,telefono,raw").eq("shopify_order_id", orderId).maybeSingle();
  if (!ped) return "pedido no encontrado";
  const dir = ((ped.raw as Obj | null)?.shipping_address ?? {}) as Obj;
  const ciudad = txt(dir.city), crudo = txt(dir.first_name) || txt(dir.name).split(" ")[0] || "";
  const primer = crudo ? crudo[0].toUpperCase() + crudo.slice(1).toLowerCase() : "";
  const tel = String(ped.telefono ?? "").replace(/\D/g, "");
  const { data: conv } = ped.cliente_id
    ? await sb.from("wa_conversaciones").select("id,ultima_entrada_en").eq("cliente_id", ped.cliente_id).order("ultima_entrada_en", { ascending: false, nullsFirst: false }).limit(1).maybeSingle()
    : { data: null };
  const abierta = conv?.ultima_entrada_en && Date.now() - Date.parse(conv.ultima_entrada_en) < 23 * 3_600_000;
  const fila = (estado: "pendiente" | "cancelado", nota: string | null) => ({
    cliente_id: ped.cliente_id, shopify_order_id: orderId, plantilla: "voltra_completar_direccion",
    variables: { nombre: primer || "Hola", pedido: ped.nombre ?? `#${orderId}` }, categoria: "utilidad",
    enviar_desde: new Date().toISOString(), clave_unica: `dir:${orderId}`, estado, ultimo_error: nota,
  });
  if (tel && ped.cliente_id && abierta) {
    const r = await enviarTexto(tel, textoPedirCiudad(primer, String(ped.nombre)), { clienteId: ped.cliente_id, conversacionId: conv?.id ?? null });
    if (r.ok) {
      // Se ocupa la clave dir:<id> (cancelada) para que seguimiento-chat no le mande además la plantilla de dirección.
      await sb.from("envios_programados").upsert([fila("cancelado", "pedir_ciudad: ya se le preguntó por texto")], { onConflict: "clave_unica", ignoreDuplicates: true });
      return null;
    }
  }
  if (tel && ped.cliente_id) {
    const { error } = await sb.from("envios_programados").upsert([fila("pendiente", null)], { onConflict: "clave_unica", ignoreDuplicates: true });
    if (!error) return null;
  }
  const r = await avisar(`📍 <b>${ped.nombre}</b>: la ciudad "${ciudad || "vacía"}" no figura en las tablas de los couriers y no hay pin. ` +
    `No le pude pedir la ciudad al cliente (sin teléfono o sin chat).${tel ? ` Escribile vos: https://wa.me/${tel}` : ""}`, undefined,
    { tipo: "pedir_ciudad_escribile", destino: "enrique", pedido: ped.nombre }).catch((e) => ({ ok: false, error: String(e) }));
  return r.ok ? null : `Telegram: ${r.error ?? "falló"}`;
}

export async function ejecutar(accion: Accion, orderId: number, notas = "", direccion = "", ciudad = ""): Promise<string | null> {
  if (accion === "pedir_ciudad") return await pedirCiudad(orderId);
  if (accion === "avisar_sin_cobertura") return await avisarSinCobertura(orderId);
  if (accion === "avisar_jawflex_pap") return await avisarJawflexPap(orderId);
  if (accion === "cancelar_sin_cobertura") return await cancelarSinCobertura(orderId);
  if (accion === "revisar_comprobante_sin_cobertura") return await revisarComprobanteSinCobertura(orderId);
  if (accion === "cancelar_pago_requerido") return await cancelarSinCobertura(orderId, true);
  if (accion === "revisar_comprobante_pago_requerido") return await revisarComprobanteSinCobertura(orderId, true);
  if (accion === "ciudad_desde_pin") return await cargarCiudadDePin(orderId, { direccion, notas });
  if (accion === "corroborar_ciudad_pin") return await corroborarCiudadPin(orderId, { direccion, notas, ciudad });
  if (accion === "completar_direccion") return await completarDireccion(orderId, notas);
  if (accion === "agregar_confirmado") return await etiqueta(orderId, "CONFIRMADO", true);
  if (accion === "agregar_faltan_datos") return await etiqueta(orderId, "FALTAN_DATOS", true);
  if (accion === "quitar_faltan_datos") return await etiqueta(orderId, "FALTAN_DATOS", false);
  if (accion === "marcar_ciudad_sin_tarifa") return await etiqueta(orderId, "CIUDAD_SIN_TARIFA", true);
  if (accion === "quitar_ciudad_sin_tarifa") return await etiqueta(orderId, "CIUDAD_SIN_TARIFA", false);
  // 16-11: vuelve a contra entrega: primero la marca nueva, después se quita SIN_COBERTURA (si falla, queda como estaba).
  if (accion === "recuperar_cobertura") return (await etiqueta(orderId, "COBERTURA_RECUPERADA", true)) ?? await etiqueta(orderId, "SIN_COBERTURA", false);
  return await cancelarEnShopify(orderId);
}
