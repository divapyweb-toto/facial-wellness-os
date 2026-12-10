// lista-despacho/logica.ts · 27-10. Enrique: "Sacá el aviso por cada pedido. Mandame una sola lista por día de lo que
// hay que despachar, con la nota de armado." Puro, sin red: pedidos de Shopify (shopify_pedidos) → un mensaje.
// Misma regla que Despacho (DespachoPagina.jsx: clasificarEstado, esPagoAnticipado, separarPedidosVoltra):
//   confirmado/ayuda, sin comprobante sin verificar, sin FALTAN_DATOS y con courier que cubra → a despachar
//   (27-10: pagado → "courier libre" aunque nadie cobre en esa ciudad);
//   retiro en persona confirmado → sección Retiro; confirmados trabados → "No despachar" con el motivo.
// Lo que ya pasó por Despacho (EN_PREPARACION, DESPACHADO…, venta con salida o fila en entregas) no se lista.
// 29-10: la decisión "sale / no sale" es la de _shared/sale_hoy.js (la MISMA que usa la web de Despacho), con el
// motivo y quién lo resuelve. Ciudad mal escrita: si la lista vieja no encuentra courier, manda la tabla de tarifas
// (rpc sugerir_courier, misma normalización y alias que la base); una ciudad que la tabla no reconoce NO es "sin
// cobertura" sino "faltan datos: ciudad" (#1150).
import { escaparHtml, notaArmado } from "../_shared/telegram_formato.ts";
import { regalosDe } from "../_shared/regalos.ts";
import { cantidadActual, lineasActuales, totalActual } from "../_shared/pedido_actual.ts";
import { sugerirTransportadora } from "../_shared/transportadoras.js";
import { decidirSalida, direccionUtilizable, esCancelado, esConfirmado } from "../_shared/sale_hoy.js";

export interface PedidoShopify { nombre: string | null; estado_envio: string | null; es_borrador: boolean | null; creado_en: string; raw: Record<string, unknown> | null; /** 28-11: para el aviso de "Ver mapa" > 24 h */ confirmado_en?: string | null }
export interface VentaDespacho { n_referencia: string; transportadora: string | null; despachado_at: string | null }

export const NOTA_ARMADO_KIT = "ARMAR: 1 botella + 1 tiras";
/** Estados de shopify_pedidos que ya pasaron por Despacho (preparado o salido). */
export const YA_PROCESADO = new Set(["EN_PREPARACION", "DESPACHADO", "INTENTO_FALLIDO", "ENTREGADO", "NO_ENTREGADO_RESCATABLE", "NO_ENTREGADO", "RENDIDO", "CANCELADO"]);

const tagsDe = (raw: Record<string, unknown> | null): string[] => {
  const t = raw?.tags;
  return (Array.isArray(t) ? t.map(String) : String(t ?? "").split(",")).map((x) => x.trim().toLowerCase()).filter(Boolean);
};
const tiene = (tags: string[], t: string) => tags.includes(t);
const conPrefijo = (tags: string[], p: string) => tags.find((t) => t.startsWith(p)) ?? null;

/** 28-11: un pedido confirmado con ciudad "Ver mapa" (o vacía) hace 24 h o más ya no lo resuelve el sistema solo. */
export const QUIEN_VER_MAPA = "administración";
/** Texto de cuánto hace ("26 h", "3 días") si la ciudad es "Ver mapa"/vacía y pasaron ≥ 24 h desde `desde`; si no, null. */
export function verMapaTrabado(ciudad: string, desde: string | null | undefined, ahora: Date): string | null {
  if (!/^(ver mapa)?$/i.test(String(ciudad ?? "").trim())) return null;
  const t = Date.parse(String(desde ?? ""));
  if (!Number.isFinite(t)) return null;
  const h = Math.floor((ahora.getTime() - t) / 3_600_000);
  if (h < 24) return null;
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} días`;
}

/** '#1135' → 'VT-1135'. */
export const refVoltra = (nombre: string | null) => `VT-${String(nombre ?? "").replace(/^#/, "").trim()}`;

export function esKit(nombre: string): boolean {
  const t = nombre.toLowerCase();
  if (/inhalador|wakeful|gtrc/.test(t)) return false; // 09-11: "Botella + Inhalador nasal" no es el Kit Deporte
  return /kit ?deporte/.test(t) || (/botella/.test(t) && /tira|nasal/.test(t));
}

interface Linea { nombre: string; cantidad: number }
export interface PedidoLista {
  nombre: string; ref: string; ciudad: string; /** 05-11: Shipping City de Shopify (el que corrige el pin). */ ciudadEnvio?: string;
  lineas: Linea[]; total: number; pagado: boolean; prioridad: boolean;
  factura: string | null; programado: boolean; reemplaza: string | null; totalDistinto: string | null; sinPin: boolean;
  courier: string | null; armado: string[]; creado_en: string;
  /** 05-11: dirección utilizable (pin, o calle/zona + ciudad); la lee seguimiento-chat/pedidos_48h para saber qué pedir. */
  direccionOk?: boolean;
  /** 16-11: motor activo que no respondió: el courier es el de la lista de respaldo y la lista avisa "revisar courier". */
  motorSinRespuesta?: boolean;
}
export interface NoDespachar { p: PedidoLista; motivo: string; clave: string; quien: string }
export interface ListaDespacho { porCourier: Map<string, PedidoLista[]>; retiros: PedidoLista[]; noDespachar: NoDespachar[]; sinConfirmar: number }
/** 29-10: cobertura de la tabla de tarifas (rpc sugerir_courier) por ciudad tal cual viene (sin espacios de los costados). */
export interface CoberturaCiudad { ciudad_reconocida: boolean; sin_cobertura: boolean; sugerido: string | null }

// ─── 16-11: motor de courier (misma rpc motor_courier que Despacho) ──────────────────────────────────────────────────
// Para los pedidos que todavía no tienen courier en Ventas, el courier sale del motor y no de la lista vieja (la lista
// decía PaP en 16 ciudades donde el motor asigna Lucero). Mapa clave → decisión; null = el motor no respondió.
// Sin mapa (motor apagado) todo queda como antes.
export interface DecisionMotor { ganador: string | null; sin_cobertura: boolean }
export type DecisionesMotor = ReadonlyMap<string, DecisionMotor | null>;
export interface ConsultaMotor { ciudad: string; producto: string; cobro: number; cod: boolean }
const normMotor = (t: unknown) => String(t ?? "").trim().toLowerCase();
/** Misma clave que la web (motorCourier.js claveDecision): ciudad + producto + cobro + cod. */
export const claveMotor = (ciudad: string, producto: string, cobro: number, cod: boolean) =>
  [normMotor(ciudad), normMotor(producto), Math.round(Number(cobro) || 0), cod === false ? 0 : 1].join("|");

/** Respuesta de la rpc → decisión, o null si no tiene la forma esperada (como normalizarDecision de la web). */
export function normalizarMotor(d: unknown): DecisionMotor | null {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const o = d as Record<string, unknown>;
  const ganador = o.ganador === "pap" || o.ganador === "lucero" ? o.ganador : null;
  const sinCob = o.sin_cobertura === true || o.regla === "sin_cobertura";
  return ganador || sinCob ? { ganador, sin_cobertura: sinCob } : null;
}

/** Interruptor config.motor_courier (texto JSON): activo y, si hay "desde", ya llegó en hora de Paraguay. Raro = apagado. */
export function motorRige(valor: unknown, ahora = new Date()): boolean {
  try {
    const o = typeof valor === "string" ? JSON.parse(valor) : valor;
    if (!o || typeof o !== "object" || Array.isArray(o) || (o as Record<string, unknown>).activo !== true) return false;
    const desde = (o as Record<string, unknown>).desde;
    const hoy = new Date(ahora.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
    return !(typeof desde === "string" && /^\d{4}-\d{2}-\d{2}/.test(desde.trim())) || hoy >= desde.trim().slice(0, 10);
  } catch { return false; }
}

function lineaDe(nota: string, etiqueta: RegExp): string | null {
  const l = nota.split(/\n/).find((x) => etiqueta.test(x));
  return l ? l.replace(etiqueta, "").trim() || null : null;
}

function atributo(raw: Record<string, unknown>, nombre: RegExp): string | null {
  const lista = [...(Array.isArray(raw.note_attributes) ? raw.note_attributes : []), ...(Array.isArray(raw.customAttributes) ? raw.customAttributes : [])] as Record<string, unknown>[];
  const a = lista.find((x) => nombre.test(String(x?.name ?? x?.key ?? "")));
  const v = a ? String(a.value ?? "").trim() : "";
  return v || null;
}

/** Pagado antes de la entrega (igual que Despacho: 'paid' suelto con envío ya preparado NO es prepago). */
export function pagadoAntes(raw: Record<string, unknown>, tags: string[]): boolean {
  if (tiene(tags, "pago_verificado") || tiene(tags, "pagado") || tiene(tags, "pagado_qr") || tags.some((t) => t.includes("credito"))) return true;
  if (String(raw.financial_status ?? "").toLowerCase() !== "paid") return false;
  if (tiene(tags, "pago_anticipado_comprobante")) return true;
  const ff = String(raw.fulfillment_status ?? "").toLowerCase();
  return ff === "" || ff === "unfulfilled" || ff === "null";
}

/** Producto que decide el ruteo (el de la regla de producto si hay: JawFlex rige para toda la caja; si no, el primero). */
const productoRuteo = (lineas: Linea[]) => lineas.find((l) => /jaw|mand[ií]bula|ejercitador/i.test(l.nombre))?.nombre ?? lineas[0]?.nombre ?? "";
/** Venta con courier propio (se respeta: el motor nunca reasigna lo cargado). */
const courierDeVenta = (venta: VentaDespacho | undefined) => venta?.transportadora && venta.transportadora !== "otra" ? venta.transportadora : null;

function aPedido(f: PedidoShopify, venta: VentaDespacho | undefined, ciudadElegida?: string, motor?: DecisionesMotor): PedidoLista & { tags: string[]; direccionOk: boolean; ciudadEnvio: string } {
  const raw = f.raw ?? {};
  const tags = tagsDe(raw);
  const dir = (raw.shipping_address ?? raw.billing_address ?? {}) as Record<string, unknown>;
  // 30-11: cantidades y total ACTUALES (pedido editado: #1327/#1332 sin la línea de Parches, 158.000 y no 207.000).
  const lineas = lineasActuales(raw).map((li) => ({ nombre: String(li.name ?? li.title ?? ""), cantidad: cantidadActual(li, raw) }));
  const nota = String(raw.note ?? "");
  // 05-11: el atributo "Ciudad" de Releasit es lo que escribió el cliente; el Shipping City lo corrige el sistema con el
  // pin (CIUDAD_POR_PIN manda). Si el atributo no es una ciudad conocida, armarLista cambia al Shipping City (#1150, #1205).
  const ciudadEnvio = String(dir.city ?? "").trim();
  const ciudad = ciudadElegida ?? (tiene(tags, "ciudad_por_pin") && ciudadEnvio ? ciudadEnvio : (atributo(raw, /^ciudad$/i) ?? ciudadEnvio));
  const pagado = pagadoAntes(raw, tags);
  // 25-11: regalo por etiqueta (REGALO_INHALADOR, Black Friday): va en la nota de armado, no como línea.
  const armado = [...new Set([...lineas.flatMap((l) => [esKit(l.nombre) ? NOTA_ARMADO_KIT : "", notaArmado(l.nombre, l.cantidad)]),
    ...regalosDe(tags).map((r) => r.nota)].filter(Boolean))];
  const forzado = productoRuteo(lineas);
  const total = Math.round(totalActual(raw) ?? 0) || 0;
  // 16-11: sin courier en Ventas → el motor (si está activo). Sin respuesta del motor → lista de respaldo, marcado.
  let courier = courierDeVenta(venta);
  let motorSinRespuesta = false;
  if (!courier) {
    const dec = motor ? motor.get(claveMotor(ciudad, forzado, total, !pagado)) ?? null : undefined;
    if (dec?.ganador) courier = dec.ganador;
    else if (dec?.sin_cobertura) courier = null;
    else {
      courier = sugerirTransportadora(ciudad, forzado, { cod: !pagado }).transportadora ?? null;
      motorSinRespuesta = motor !== undefined;
    }
  }
  const direccion = [dir.address1, dir.address2].map((x) => String(x ?? "").trim()).filter(Boolean).join(", ");
  const notas = [nota, ...[...(Array.isArray(raw.note_attributes) ? raw.note_attributes : []), ...(Array.isArray(raw.customAttributes) ? raw.customAttributes : [])]
    .map((a: Record<string, unknown>) => `${a?.name ?? a?.key ?? ""}: ${a?.value ?? ""}`)].join("\n");
  return {
    direccionOk: direccionUtilizable({ direccion, notas, ciudad }),
    nombre: String(raw.name ?? f.nombre ?? ""), ref: refVoltra(String(raw.name ?? f.nombre ?? "")), ciudad, ciudadEnvio, lineas,
    total, pagado, prioridad: tiene(tags, "prioridad") || pagado,
    factura: lineaDe(nota, /^\s*factura\s*:\s*/i) ?? atributo(raw, /facturar/i), programado: tiene(tags, "entrega_programada"),
    reemplaza: conPrefijo(tags, "reemplaza_a_")?.replace("reemplaza_a_", "").toUpperCase() ?? null,
    totalDistinto: tiene(tags, "total_distinto") ? (lineaDe(nota, /^\s*total distinto\s*:\s*/i) ?? "revisar el total") : null,
    sinPin: tiene(tags, "sin_pin"), courier, armado, creado_en: f.creado_en, tags,
    ...(motorSinRespuesta ? { motorSinRespuesta: true } : {}),
  };
}

/** 16-11: qué preguntarle al motor: pedidos sin courier en Ventas (una consulta por clave; ciudad escrita y Shipping City). */
export function consultasMotor(filas: PedidoShopify[], ventas: VentaDespacho[]): ConsultaMotor[] {
  const ventaPorRef = new Map(ventas.map((v) => [v.n_referencia, v]));
  const out = new Map<string, ConsultaMotor>();
  for (const f of filas) {
    const raw = f.raw ?? {};
    if (f.es_borrador || raw.test === true || !Array.isArray(raw.line_items) || !raw.line_items.length) continue;
    if (YA_PROCESADO.has(String(f.estado_envio ?? ""))) continue;
    const venta = ventaPorRef.get(refVoltra(String(raw.name ?? f.nombre ?? "")));
    if (courierDeVenta(venta) || venta?.despachado_at) continue;
    const p = aPedido(f, venta);
    const producto = productoRuteo(p.lineas);
    for (const ciudad of new Set([p.ciudad, p.ciudadEnvio].map((c) => String(c ?? "").trim()).filter(Boolean))) {
      const q = { ciudad, producto, cobro: p.total, cod: !p.pagado };
      out.set(claveMotor(q.ciudad, q.producto, q.cobro, q.cod), q);
    }
  }
  return [...out.values()];
}

/** Clasifica los pedidos de los últimos días en lo que hay que despachar hoy. `coberturas` (29-10): tabla de tarifas por ciudad. */
export function armarLista(filas: PedidoShopify[], ventas: VentaDespacho[], refsEnCourier: Set<string>, ahora = new Date(), coberturas?: ReadonlyMap<string, CoberturaCiudad>, motor?: DecisionesMotor): ListaDespacho {
  const limiteRetiro = new Date(ahora.getTime() - 7 * 86400_000).toISOString();
  const ventaPorRef = new Map(ventas.map((v) => [v.n_referencia, v]));
  const out: ListaDespacho = { porCourier: new Map(), retiros: [], noDespachar: [], sinConfirmar: 0 };
  for (const f of filas) {
    const raw = f.raw ?? {};
    if (f.es_borrador || raw.test === true || !Array.isArray(raw.line_items) || !raw.line_items.length) continue;
    if (YA_PROCESADO.has(String(f.estado_envio ?? ""))) continue;
    const tags = tagsDe(raw);
    // Cancelado o anulado (cancelled_at, CANCELADO_*, voided, ANTERIOR_AL_CORTE, REEMPLAZADO_POR_): en ningún lado.
    if (esCancelado({ tags, cancelledAt: raw.cancelled_at, financialStatus: raw.financial_status })) continue;
    if (tiene(tags, "despachado") || tiene(tags, "entregado")) continue;
    // Ya preparado en Shopify (Despacho crea el fulfillment al marcar "preparado"): #1060.
    if (String(raw.fulfillment_status ?? "").toLowerCase() === "fulfilled") continue;
    const ref = refVoltra(String(raw.name ?? f.nombre ?? ""));
    const venta = ventaPorRef.get(ref);
    if (venta?.despachado_at || refsEnCourier.has(ref)) continue;
    let p = aPedido(f, venta, undefined, motor);
    // 05-11: ciudad escrita que la tabla no reconoce y Shipping City que sí → se usa el Shipping City.
    if (p.ciudadEnvio && p.ciudadEnvio !== p.ciudad && coberturas?.get(p.ciudad.trim())?.ciudad_reconocida === false
      && coberturas?.get(p.ciudadEnvio)?.ciudad_reconocida === true) p = aPedido(f, venta, p.ciudadEnvio, motor);
    const cob = coberturas?.get(p.ciudad.trim());
    // La lista vieja no encontró courier pero la tabla sí (ciudad mal escrita que la tabla reconoce por alias o fonética).
    if (!p.courier && !p.pagado && cob?.ciudad_reconocida && !cob.sin_cobertura && cob.sugerido) p.courier = cob.sugerido;
    // 02-11 (#1176): la lista vieja no da cobranza que la tabla no da. Lo ya cargado en Ventas se respeta.
    if (!venta && !p.pagado && cob && (!cob.ciudad_reconocida || cob.sin_cobertura)) p.courier = null;
    const r = decidirSalida({
      cancelado: false,
      retiro: tiene(tags, "retiro_en_casa"),
      confirmado: esConfirmado(tags),
      pagado: p.pagado,
      comprobante: tiene(tags, "pago_anticipado_comprobante"),
      // Enrique 27-10: "si tiene pin o solo tiene calle y ciudad sin pin igual ya se puede despachar". FALTAN_DATOS lo
      // pone pedidos-trabados con esta misma regla (direccionUtilizable); SIN_PIN solo no frena.
      faltanDatos: tiene(tags, "faltan_datos"),
      direccionOk: p.direccionOk,
      courier: tiene(tags, "sin_cobertura") && !p.pagado ? null : p.courier,
      sinCoberturaTag: tiene(tags, "sin_cobertura"),
      pagoRequeridoTag: tiene(tags, "pago_anticipado_requerido"),
      sinTarifaTag: tiene(tags, "ciudad_sin_tarifa"),
      // Sin dato de la tabla y sin SIN_COBERTURA: la lista vieja tampoco la conoce → ciudad por confirmar, no "sin cobertura".
      ciudadReconocida: cob ? cob.ciudad_reconocida : tiene(tags, "sin_cobertura"),
    });
    if (r.retiro) {
      // Retiros: hasta 7 días (uno viejo sin marcar entregado no se repite todos los días: #1089).
      if (esConfirmado(tags) && new Date(p.creado_en).toISOString() >= limiteRetiro) out.retiros.push(p); else if (!esConfirmado(tags)) out.sinConfirmar++;
      continue;
    }
    if (!r.sale) {
      if (r.clave === "sin_confirmar") out.sinConfirmar++;
      else {
        const trabado = verMapaTrabado(p.ciudad, f.confirmado_en ?? f.creado_en, ahora);
        out.noDespachar.push(trabado
          ? { p, clave: r.clave, quien: QUIEN_VER_MAPA, motivo: `⚠️ hace ${trabado} con ciudad "Ver mapa": el sistema no pudo leer la ciudad del pin · resuelve ${QUIEN_VER_MAPA} (cargá la ciudad del pin en Shopify)` }
          : { p, clave: r.clave, quien: r.quien, motivo: `${r.motivo}: ${r.detalle} · resuelve ${r.quien}` });
      }
      continue;
    }
    // Enrique 27-10: "ya está pagada no necesita cobranza" → pagado sin courier con cobranza: va por el que llegue.
    p.courier = r.courier;
    if (!out.porCourier.has(p.courier!)) out.porCourier.set(p.courier!, []);
    out.porCourier.get(p.courier!)!.push(p);
  }
  for (const l of out.porCourier.values()) l.sort((a, b) => Number(b.prioridad) - Number(a.prioridad) || a.creado_en.localeCompare(b.creado_en));
  return out;
}

/** 29-10: ciudades de los "no despachar" por cobertura o ciudad, para consultar la tabla de tarifas (rpc). */
// 02-11 (#1176): también lo que iba a salir contra entrega: la lista vieja puede darle courier a una ciudad sin cobranza.
export const ciudadesAConsultar = (l: ListaDespacho) =>
  [...new Set([
    ...l.noDespachar.filter((x) => x.clave === "sin_cobertura" || x.clave === "ciudad" || x.clave === "ciudad_sin_tarifa").flatMap((x) => [x.p.ciudad.trim(), String(x.p.ciudadEnvio ?? "").trim()]),
    ...[...l.porCourier.values()].flat().filter((p) => !p.pagado).map((p) => p.ciudad.trim()),
  ].filter(Boolean))];

const NOMBRE_COURIER: Record<string, string> = { lucero: "Lucero del Este", pap: "Punto a Punto", libre: "Courier libre (ya pagado)" };
const gs = (n: number) => `Gs ${n.toLocaleString("es-PY")}`;
const producto = (l: Linea) => `${escaparHtml(l.nombre.split(":")[0].trim())} ×${l.cantidad}`;
const diaCorto = (iso: string) => { const d = new Date(new Date(iso).getTime() - 3 * 3600_000); return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };

function bloque(p: PedidoLista, hoyISO: string): string {
  const l = [`<b>${escaparHtml(p.nombre)}</b> · ${escaparHtml(p.ciudad || "sin ciudad")} · ${p.lineas.map(producto).join(" + ")}`];
  l.push(p.pagado ? "💳 PAGADO · cobrar 0 · courier libre" : `Cobrar ${gs(p.total)}`);
  for (const a of p.armado) l.push(`<b>${escaparHtml(a)}</b>`);
  const extra: string[] = [];
  if (p.prioridad) extra.push("⚡ prioridad");
  if (p.factura) extra.push(`🧾 factura: ${escaparHtml(p.factura)}`);
  if (p.programado) extra.push("📅 entrega programada (ver Despacho)");
  if (p.reemplaza) extra.push(`reemplaza a ${escaparHtml(p.reemplaza)}`);
  if (p.totalDistinto) extra.push(`⚠ total distinto: ${escaparHtml(p.totalDistinto)}`);
  if (p.sinPin) extra.push("📍 sin pin");
  if (p.motorSinRespuesta) extra.push("⚠ motor sin respuesta: revisar courier");
  if (p.creado_en.slice(0, 10) < hoyISO) extra.push(`desde ${diaCorto(p.creado_en)}`);
  if (extra.length) l.push(extra.join(" · "));
  return l.join("\n");
}

/** Texto del mensaje (null = no hay nada para despachar ni retiros ni trabados: no se manda). */
export function textoLista(lista: ListaDespacho, ahora: Date, prueba = false): string | null {
  const total = [...lista.porCourier.values()].reduce((s, l) => s + l.length, 0);
  if (!total && !lista.retiros.length && !lista.noDespachar.length) return null;
  const py = new Date(ahora.getTime() - 3 * 3600_000);
  const hoyISO = py.toISOString().slice(0, 10);
  const partes = [`${prueba ? "🧪 PRUEBA · " : ""}<b>📦 Lista de despacho · ${diaCorto(ahora.toISOString())}</b>\n${total} para despachar${lista.retiros.length ? ` · ${lista.retiros.length} retiro(s)` : ""}${lista.noDespachar.length ? ` · ${lista.noDespachar.length} no despachar` : ""}`];
  for (const [c, l] of [...lista.porCourier.entries()].sort((a, b) => b[1].length - a[1].length)) {
    partes.push(`<b>🚚 ${escaparHtml(NOMBRE_COURIER[c] ?? c)} (${l.length})</b>\n\n${l.map((p) => bloque(p, hoyISO)).join("\n\n")}`);
  }
  if (lista.retiros.length) partes.push(`<b>🏠 Retiro en persona (${lista.retiros.length})</b>\n\n${lista.retiros.map((p) => bloque(p, hoyISO)).join("\n\n")}`);
  if (lista.noDespachar.length) partes.push(`<b>⛔ No despachar (${lista.noDespachar.length})</b>\n${lista.noDespachar.map(({ p, motivo }) => `• <b>${escaparHtml(p.nombre)}</b> · ${escaparHtml(p.ciudad || "sin ciudad")}: ${escaparHtml(motivo)}`).join("\n")}`);
  if (lista.sinConfirmar) partes.push(`<i>${lista.sinConfirmar} sin confirmar todavía (no van).</i>`);
  return partes.join("\n\n");
}
