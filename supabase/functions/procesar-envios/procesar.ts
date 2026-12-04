// procesar-envios · lógica pura (sin red ni base de datos).
// Todo el I/O entra por `Deps`, así los tests no tocan Supabase, Meta, Shopify ni Telegram.
//
// Qué hace con cada fila vencida de envios_programados:
//   - 'ret' / 'canc': no manda WhatsApp. Retiene o cancela el pedido solo si sigue sin respuesta, y avisa
//     por Telegram. 10-10: 'canc' nunca antes de 24 h desde el pedido y de noche se corre a las 8:00; al
//     cancelar OK programa 'cmsg:<id>' (voltra_pedido_cancelado_sin_respuesta). 'avi' = Telegram a Enrique
//     si sigue pendiente. 'ret' queda solo para pedidos con la config vieja.
//   - Mensajes: marketing solo con consentimiento 'si' vigente y en horario (si no, reprograma
//     a la próxima apertura o cancela). Utilidad sale las 24 h. Si la ventana de 24 h está
//     abierta y config_wa.usar_texto_libre_en_ventana = true, va como texto libre (o botones).
//   - Avisos de envío (despachado, entrega hoy, no entregado): solo dentro de
//     config_wa.horario_avisos_envio (8 a 20 h); si vencen de noche (p. ej. el reporte se
//     importó a las 22:00) se reprograman a la próxima apertura (8:00). Confirmación y
//     recordatorio siguen las 24 h.
//   - Errores: 131049 → reintento en 24 h; 131050 (el cliente apagó las ofertas en WhatsApp) → baja de
//     marketing (recompra/baja.ts) y no se reintenta; otros → espera creciente; al máximo, 'fallido'.
//   - voltra_seguimiento_entrega: con config_wa['ola4.factura'].activo, antes se pregunta a factura/io.ts
//     si hay factura emitida con PDF; si la hay, sale esa plantilla en lugar del seguimiento normal.
//   - 12-10: voltra_pago_prioridad (prio:<id>, la programa shopify-webhook cuando llega un pedido del bot de WhatsApp,
//     que nace confirmado): oferta de pagar antes y salir con prioridad, sin descuento. Solo con config_wa.pago_prioridad
//     activo + alias y la ventana de 24 h abierta (texto libre; la plantilla ya no se usa). Ya preparado, con el courier
//     o entregado → se cancela (no se repite). Si salió: tag OFERTA_PAGO_ANTICIPADO (marcarOfertaPrioridad).
//   - 05-11: con config_wa.pago_anticipado.requerido y un cliente con devoluciones previas (Voltra + FW), en lugar de
//     esa oferta sale el pago anticipado OBLIGATORIO (_shared/pago_anticipado.ts). Si salió: marcarPagoRequerido
//     (candado auto_pago_requerido:<id> + tags PAGO_ANTICIPADO_REQUERIDO y OFERTA_PAGO_ANTICIPADO). Si falla el
//     envío: ni tag ni candado, y sale la oferta normal.
//   - 12-10: pedido ya pagado → los avisos de entrega ("Tené Gs …") salen como texto sin monto dentro de la ventana;
//     con la ventana cerrada no salen (mejor nada que pedirle plata a quien ya pagó).

import { avisoParaCourier, datosCourierDesdeRaw } from "../_shared/texto_courier.ts";
import { cantidadActual } from "../_shared/pedido_actual.ts";
import { alas8DeFecha, fechaLocal, leerEntregaProgramada, textoEntregaProgramada, textoFecha } from "../_shared/plazo_zona.ts";
import {
  CLAVE_CONFIG_PAGO_ANTICIPADO,
  CLAVE_CONFIG_PRIORIDAD,
  type CfgPagoPrioridad,
  type CfgRegaloAB,
  grupoRegaloAB,
  leerConfigRegaloAB,
  REGALO_AB_APAGADO,
  regaloABCorre,
  textoRegaloConCorte,
  TAG_OFERTA_REGALO_CONTROL,
  TAG_OFERTA_REGALO_TRANSF,
  type CfgPagoRequerido,
  exigePagoRequerido,
  leerConfigPagoPrioridad,
  leerConfigPagoRequerido,
  montoGs,
  motivoSinOfertaPrioridad,
  pagoParcial,
  pedidoPagado,
  PLANTILLA_PAGO_PRIORIDAD,
  TAG_OFERTA_PAGO,
  TAG_PAGO_REQUERIDO,
  textoOfertaPrioridad,
  textoPagoRequerido,
} from "../_shared/pago_anticipado.ts";
import { PLANTILLAS_RECOMPRA } from "../recompra/calendario.ts";
import type { OpcionesAviso } from "../_shared/telegram_politica.ts";

export type Categoria = "utilidad" | "marketing";

export interface Envio {
  id: string;
  cliente_id: string | null;
  shopify_order_id: number | null;
  plantilla: string;
  variables: unknown;
  categoria: Categoria;
  enviar_desde: string;
  estado: string;
  clave_unica: string | null;
  intentos: number;
  ultimo_error: string | null;
}

export interface Cliente {
  telefono: string | null;
  wa_user_id: string | null;
  nombre: string | null;
}

export interface Pedido {
  shopify_order_id: number;
  nombre: string | null;
  estado_confirmacion: string;
  tags: string[];
  total: number | null;
  raw: unknown;
  /** shopify_pedidos.estado_envio (lo escribe importar-courier). */
  estado_envio?: string | null;
  /** 13-10: shopify_pedidos.courier ('lucero' | 'pap'; lo escribe importar-courier). Nombra al courier en el texto para reenviar. */
  courier?: string | null;
  /** shopify_pedidos.creado_en (10-10: la cancelación nunca antes de 24 h). Manda raw.created_at si está. */
  creado_en?: string | null;
  /** 04-12: shopify_pedidos.confirmado_en: base del corte del regalo ({hasta} del texto). */
  confirmado_en?: string | null;
}

export interface Contexto {
  cliente: Cliente | null;
  pedido: Pedido | null;
  /** Estado de la fila más reciente de wa_consentimientos (tipo 'marketing'), o null si no hay. */
  consentimientoMarketing: "si" | "no" | "baja" | null;
  /** wa_conversaciones.ultima_entrada_en más reciente del cliente. */
  ultimaEntrada: Date | null;
  conversacionId: string | null;
  /** 05-11: pedidos anteriores devueltos / no entregados del cliente (solo para prio:, con el pago obligatorio prendido). */
  devolucionesPrevias?: number | null;
  /** 04-12: stock del inhalador en Voltra OS (solo para prio:, con la prueba regalo_ab prendida). */
  stockInhalador?: number | null;
}

export interface Config {
  horario: { desde: number; hasta: number };
  /** config_wa.horario_avisos_envio: ventana para AVISOS_ENVIO_CON_HORARIO. */
  horarioAvisosEnvio: { desde: number; hasta: number };
  usarTextoLibreEnVentana: boolean;
  /** config_wa.textos_libres: { nombre_plantilla: "Hola {{1}}, ..." } para mandar dentro de la ventana. */
  textosLibres: Record<string, string>;
  lote: number;
  leaseMin: number;
  maxIntentos: number;
  /** Espera (min) antes del reintento N (índice = intentos ya hechos - 1). */
  esperasMin: number[];
  reintento131049H: number;
  /** config_wa['ola4.factura'].activo: seguimiento con la factura adjunta (mejora 7). */
  facturaActiva: boolean;
  /** 12-10: config_wa.pago_prioridad (activo + alias; el alias vive solo en la base). */
  pagoPrioridad: CfgPagoPrioridad;
  /** 04-12: prueba A/B "transferencia + regalo" (config_wa.pago_anticipado.regalo_ab). */
  regaloAB: CfgRegaloAB;
  /** 05-11: config_wa.pago_anticipado.requerido (pago obligatorio con devoluciones previas). */
  pagoRequerido: CfgPagoRequerido;
}

export const CONFIG_DEFECTO: Config = {
  horario: { desde: 8, hasta: 21 },
  horarioAvisosEnvio: { desde: 8, hasta: 20 },
  usarTextoLibreEnVentana: false,
  textosLibres: {},
  lote: 50,
  leaseMin: 10,
  maxIntentos: 3,
  esperasMin: [5, 30],
  reintento131049H: 24,
  facturaActiva: false,
  pagoPrioridad: { activo: false, alias: null, titular: "Voltra E.A.S." },
  regaloAB: REGALO_AB_APAGADO,
  pagoRequerido: { activo: false, min_devoluciones: 1 },
};

export const IDIOMA = "es"; // Meta no tiene es_PY; "es" es el español genérico
const VENTANA_MS = 24 * 3_600_000;

// ─── Catálogo de plantillas (estructura; los textos están en supabase/plantillas/*.json) ───
// `vars`: claves de envios_programados.variables en el orden de {{1}}, {{2}}, ...
// `botones`: prefijo del payload (llega al webhook como "<prefijo>:<shopify_order_id>") y etiqueta.
export interface DefPlantilla {
  vars: string[];
  botones: { prefijo: string; titulo: string }[];
  /** Solo tiene sentido mientras el pedido espera confirmación. */
  soloPendiente?: boolean;
}

const CONF = [
  { prefijo: "conf_si", titulo: "Confirmar" },
  { prefijo: "conf_corregir", titulo: "Corregir datos" },
  { prefijo: "conf_cancelar", titulo: "Cancelar" },
];
const AYUDA = [{ prefijo: "ayuda", titulo: "Necesito ayuda" }];
// 07-10: confirmación con el formato de Facial Wellness (supabase/plantillas/voltra_confirmacion_pedido_v2.json).
const CONF_V2 = [
  { prefijo: "conf_si", titulo: "Confirmar pedido" },
  { prefijo: "conf_cancelar", titulo: "Cancelar pedido" },
  { prefijo: "ayuda", titulo: "Necesito ayuda" },
];
// 12-10: v4 con el día de entrega. "Corregir" (corregir:<id>) deja el chat con el vendedor; no pasa a humano.
const CONF_V4 = [
  { prefijo: "conf_si", titulo: "Confirmo" },
  { prefijo: "corregir", titulo: "Corregir" },
  { prefijo: "conf_cancelar", titulo: "Cancelar pedido" },
];

export const PLANTILLAS: Record<string, DefPlantilla> = {
  voltra_confirmacion_pedido: {
    vars: ["nombre", "productos", "total", "direccion", "ciudad"],
    botones: CONF,
    soloPendiente: true,
  },
  voltra_confirmacion_pedido_v2: {
    vars: ["pedido", "nombre", "productos", "total", "direccion", "ciudad"],
    botones: CONF_V2,
    soloPendiente: true,
  },
  // 07-10: igual que la v2 con las etiquetas en negrita.
  voltra_confirmacion_pedido_v3: {
    vars: ["pedido", "nombre", "productos", "total", "direccion", "ciudad"],
    botones: CONF_V2,
    soloPendiente: true,
  },
  // 12-10: v3 + "Te llega: {{7}}" (diaEntrega). Sale solo con config_wa.plantillas_activas (shopify-webhook).
  voltra_confirmacion_pedido_v4: {
    vars: ["pedido", "nombre", "productos", "total", "direccion", "ciudad", "dia_entrega"],
    botones: CONF_V4,
    soloPendiente: true,
  },
  voltra_recordatorio_confirmacion: { vars: ["nombre", "productos"], botones: CONF, soloPendiente: true },
  voltra_pedido_despachado: { vars: ["nombre", "productos", "courier", "plazo", "total"], botones: AYUDA },
  voltra_entrega_hoy: { vars: ["nombre", "total"], botones: AYUDA },
  // 12-10: víspera de la entrega (Asunción y Central), 18:00 del día de despacho. Botones ent_ok / reprogramar.
  voltra_entrega_manana: {
    vars: ["nombre", "dia_entrega", "total"],
    botones: [{ prefijo: "ent_ok", titulo: "Ok, lo espero" }, { prefijo: "reprogramar", titulo: "Reprogramar" }],
  },
  // 10-10: secuencia de confirmación (contrato con FUNCIONES): último aviso a las 24 h y aviso al cancelar a las 48 h.
  voltra_ultimo_aviso_confirmacion: {
    vars: ["nombre", "productos", "total"],
    botones: [{ prefijo: "conf_si", titulo: "Confirmar pedido" }, { prefijo: "conf_cancelar", titulo: "Cancelar pedido" }],
    soloPendiente: true,
  },
  voltra_pedido_cancelado_sin_respuesta: { vars: ["nombre", "productos"], botones: [{ prefijo: "reactivar", titulo: "Lo quiero igual" }] },
  // 09-10: recordatorio de entrega del interior y pedido de dirección escrita (pedidos con solo el pin).
  voltra_entrega_proxima: { vars: ["nombre", "total"], botones: AYUDA },
  // 10-10: no entregado → se reintenta siempre, sin preguntar (sin botón de cancelar).
  voltra_reintento_entrega_v2: { vars: ["nombre", "productos"], botones: [{ prefijo: "ne_direccion", titulo: "Cambiar dirección" }] },
  voltra_completar_direccion: { vars: ["nombre", "pedido"], botones: [] },
  // 21-10: entrega fallida de Lucero → pedir horario y ubicación para reprogramar (la encola pedidos-trabados/entregas_actuar.ts).
  voltra_entrega_reprogramar: { vars: ["nombre", "complemento"], botones: AYUDA },
  voltra_no_entregado: {
    vars: ["nombre", "productos"],
    botones: [
      { prefijo: "ne_reintentar", titulo: "Volver a intentar" },
      { prefijo: "ne_direccion", titulo: "Cambiar dirección" },
      { prefijo: "ne_cancelar", titulo: "Cancelar" },
    ],
  },
  voltra_seguimiento_entrega: {
    vars: ["nombre", "productos"],
    botones: [
      { prefijo: "seg_bien", titulo: "Todo bien" },
      { prefijo: "seg_problema", titulo: "Tuve un problema" },
    ],
  },
  // 12-10: oferta de pago con prioridad (sin descuento, sin botones). Sale SOLO como texto libre (la plantilla de Meta
  // no se manda); la entrada queda para reconocer las filas prio:<id> y para que el catálogo coincida con el JSON.
  [PLANTILLA_PAGO_PRIORIDAD]: { vars: ["pedido", "alias"], botones: [] },
  // Ola 4 (I1). Hoy la manda recuperar-borradores directo; queda acá por si se programa por cola.
  voltra_recuperar_borrador: { vars: ["nombre", "producto"], botones: [] },
  // Ola 3 (H1): marketing de recompra. Botones mk_* (los atiende wa-webhook; mk_baja → registrarBaja).
  ...PLANTILLAS_RECOMPRA,
};

/** Las de marketing llevan botones aunque el envío no tenga pedido (lanzamiento): payload "<prefijo>:0". */
export const esPlantillaMarketing = (nombre: string) => nombre.startsWith("voltra_mk_");

/** Plantillas de utilidad que no salen de noche (documento de mensajes, sección G). */
export const AVISOS_ENVIO_CON_HORARIO = new Set([
  "voltra_pedido_despachado",
  "voltra_entrega_hoy",
  "voltra_entrega_manana",
  "voltra_entrega_proxima",
  "voltra_reintento_entrega_v2",
  "voltra_completar_direccion",
  "voltra_no_entregado",
  "voltra_entrega_reprogramar",
]);

/** 09-10: avisos previos a la entrega ("ya salió", "hoy te llega", "ya está por llegar"). */
export const AVISOS_PREVIOS_ENTREGA = new Set([
  "voltra_pedido_despachado",
  "voltra_entrega_hoy",
  "voltra_entrega_manana",
  "voltra_entrega_proxima",
]);

/**
 * 12-10: los avisos previos a la entrega dicen "Tené Gs … para pagar al recibir". A un pedido ya pagado le van estos
 * textos (dentro de la ventana de 24 h), con los mismos botones. {clave} = variable de la plantilla.
 */
export const TEXTOS_AVISO_PAGADO: Record<string, string> = {
  voltra_pedido_despachado: "Hola {nombre}, tu pedido de Voltra ({productos}) ya salió con {courier}.\nTe llega en {plazo}. Ya está pagado ✅ no pagás nada al recibir.",
  voltra_entrega_hoy: "Hola {nombre}, hoy te llega tu pedido de Voltra.\nYa está pagado ✅ no pagás nada al recibir.",
  voltra_entrega_manana: "Hola {nombre}, {dia_entrega} te llega tu pedido de Voltra 📦\nYa está pagado ✅ no pagás nada al recibir. El repartidor te contacta antes de salir.",
  voltra_entrega_proxima: "Hola {nombre}, tu pedido de Voltra ya está por llegar.\nYa está pagado ✅ no pagás nada al recibir. Tené el teléfono a mano para cuando te llame el repartidor.",
};

/** 13-10: aviso de "no se pudo entregar" con reintento automático (la v1 voltra_no_entregado ya no se programa). */
export const AVISOS_REINTENTO = new Set(["voltra_reintento_entrega_v2", "voltra_entrega_reprogramar"]);
/** 13-10: con el envío en uno de estos estados ya no hay entrega que reintentar. */
export const ESTADOS_SIN_REINTENTO = new Set(["ENTREGADO", "RENDIDO", "NO_ENTREGADO", "CANCELADO"]);

/** 12-10: "mañana te llega": dice un día concreto (variables.fecha_entrega); el día de la entrega o después ya no sale. */
export const PLANTILLA_ENTREGA_MANANA = "voltra_entrega_manana";

/** true si el aviso de la víspera ya no sirve en `momento` (en Asunción ya es el día de la entrega o después). */
export function visperaVencida(e: Pick<Envio, "plantilla" | "variables">, momento: Date): boolean {
  if (nombrePlantilla(e.plantilla) !== PLANTILLA_ENTREGA_MANANA) return false;
  const f = str(obj(e.variables).fecha_entrega);
  return !!f && fechaLocal(momento) >= f;
}

/**
 * 13-10: guardia de los avisos previos a la entrega de un pedido con entrega programada (atributo entrega_programada
 * en el raw de Shopify, que se refresca con cada orders/updated). Se mira la fecha AL MANDAR, así un cambio de fecha
 * posterior también se respeta:
 * - Fecha ya pasada → "hoy te llega" / "mañana te llega" / "ya está por llegar" se cancelan.
 * - "hoy te llega" o "ya está por llegar" antes del día → se corren a las 8:00 del día programado.
 * - "mañana te llega" de otra fecha (programado antes del cambio) → se corre a las 8:00 del día programado y ese día
 *   sale como "hoy te llega" (el "mañana" diría un día equivocado). Con la misma fecha, sigue la regla de la víspera.
 * - "ya salió" → {plazo} dice el día programado si todavía decía el plazo genérico.
 * null = no es programado o no cambia nada.
 */
export function guardiaEntregaProgramada(
  nombre: string,
  variables: unknown,
  pedido: Pick<Pedido, "raw"> | null,
  ahora: Date,
): { decision: Decision } | { plantilla?: string; variables?: unknown } | null {
  if (!AVISOS_PREVIOS_ENTREGA.has(nombre) || !pedido) return null;
  const prog = leerEntregaProgramada(pedido.raw);
  if (!prog) return null;
  const hoy = fechaLocal(ahora);
  const v = obj(variables);
  if (nombre === "voltra_pedido_despachado") {
    const plazo = `la fecha que pediste: ${textoEntregaProgramada(prog)}`;
    // importar-courier lo programa con variables posicionales ([nombre, productos, courier, plazo, total]).
    if (Array.isArray(variables)) {
      const i = PLANTILLAS.voltra_pedido_despachado.vars.indexOf("plazo");
      if (hoy > prog.fecha || String(variables[i] ?? "").includes(textoFecha(prog.fecha))) return null;
      return { variables: variables.map((x, k) => (k === i ? plazo : x)) };
    }
    if (hoy > prog.fecha || String(v.plazo ?? "").includes(textoFecha(prog.fecha))) return null;
    return { variables: { ...v, plazo } };
  }
  if (hoy > prog.fecha) return { decision: { accion: "cancelar", motivo: "entrega_programada_pasada" } };
  const correr: { decision: Decision } = {
    decision: { accion: "reprogramar", enviar_desde: alas8DeFecha(prog.fecha), motivo: `entrega_programada:${prog.fecha}` },
  };
  if (nombre === PLANTILLA_ENTREGA_MANANA) {
    if (str(v.fecha_entrega) === prog.fecha) return null;
    return hoy < prog.fecha ? correr : { plantilla: "voltra_entrega_hoy" };
  }
  return hoy < prog.fecha ? correr : null;
}

/** 09-10: estados de _shared/tipos.ts EstadoEnvio en los que el paquete ya no está en camino al cliente. */
export const ESTADOS_ENVIO_TERMINALES = new Set([
  "ENTREGADO",
  "NO_ENTREGADO_RESCATABLE",
  "NO_ENTREGADO",
  "CANCELADO",
  "RENDIDO",
]);

export const envioTerminal = (estado: string | null | undefined) => !!estado && ESTADOS_ENVIO_TERMINALES.has(estado);

/** Acepta el nombre con o sin prefijo "voltra_". */
export function nombrePlantilla(p: string): string {
  const n = (p ?? "").trim();
  return n.startsWith("voltra_") ? n : `voltra_${n}`;
}

export type Tipo = "ret" | "canc" | "avi" | "mensaje";

/** 'ret' / 'canc' / 'avi': shopify-webhook los programa con plantilla 'accion:retener' / 'accion:cancelar' /
 *  'accion:aviso_enrique' y clave_unica "ret:<id>" / "canc:<id>" / "avi:<id>". Se reconoce cualquiera de las dos marcas. */
export function tipoEnvio(e: Pick<Envio, "plantilla" | "clave_unica">): Tipo {
  const pref = (e.clave_unica ?? "").split(":")[0];
  const p = (e.plantilla ?? "").replace(/^voltra_/, "");
  if (pref === "ret" || p === "accion:retener" || p === "ret") return "ret";
  if (pref === "canc" || p === "accion:cancelar" || p === "canc") return "canc";
  if (pref === "avi" || p === "accion:aviso_enrique") return "avi";
  return "mensaje";
}

// ─── 10-10: confirmación rápida (conf → rec → avi → ult → canc → cmsg) ───

/** Último aviso al cliente: igual que los avisos de envío, no sale de noche (horario_avisos_envio → 8:00). */
export const PLANTILLA_ULTIMO_AVISO = "voltra_ultimo_aviso_confirmacion";
/** "Dimos de baja tu pedido" (botón reactivar): solo si el pedido quedó cancelado_sin_respuesta. */
export const PLANTILLA_CANCELADO_SIN_RESPUESTA = "voltra_pedido_cancelado_sin_respuesta";
/** La cancelación automática nunca sale antes de 24 h desde el pedido. */
export const CANCELAR_MIN_MS = 24 * 3_600_000;
const SIGUE_PENDIENTE = ["pendiente", "retenido"];

/** Momento del pedido: created_at de Shopify (REST o GraphQL) o, si no está, shopify_pedidos.creado_en. */
export function fechaPedido(p: Pedido | null): Date | null {
  if (!p) return null;
  const raw = obj(p.raw);
  for (const v of [raw.created_at, raw.createdAt, p.creado_en]) {
    if (typeof v === "string" && v) {
      const d = new Date(v);
      if (Number.isFinite(d.getTime())) return d;
    }
  }
  return null;
}

/** "10/10 07:21" en hora de Paraguay. */
export function horaParaguay(d: Date): string {
  const f = new Intl.DateTimeFormat("es-PY", {
    timeZone: "America/Asuncion",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const dd = (x: string) => x.padStart(2, "0");
  return `${dd(p.day)}/${dd(p.month)} ${dd(p.hour)}:${dd(p.minute)}`;
}

/** Texto y botones del aviso a Enrique (pedido sin confirmar). `escapar` = escaparHtml. */
export function armarAvisoEnrique(
  e: Envio,
  ctx: Contexto,
  ahora: Date,
  escapar: (s: unknown) => string,
): { texto: string; botones: BotonTg[][] } {
  const id = e.shopify_order_id as number;
  const v = obj(e.variables);
  const extra = datosDesdePedido(ctx.pedido);
  const productos = str(v.productos) ?? (extra.productos as string | undefined) ?? "?";
  const totalNum = typeof v.total === "number" ? v.total : ctx.pedido?.total ?? null;
  const total = str(v.total_texto) ?? (totalNum != null ? formatearGs(totalNum) : "?");
  const creado = fechaPedido(ctx.pedido);
  const horas = creado ? Math.max(0, Math.round((ahora.getTime() - creado.getTime()) / 3_600_000)) : null;
  const tel = (ctx.cliente?.telefono ?? ctx.cliente?.wa_user_id ?? str(v.telefono) ?? "").replace(/\D/g, "");
  const link = tel ? `https://wa.me/${tel}` : null;
  const lineas = [
    `⏰ <b>Pedido ${escapar(ctx.pedido?.nombre ?? `#${id}`)} sin confirmar${horas != null ? ` (${horas} h)` : ""}</b>`,
    `Productos: ${escapar(productos)}`,
    `Total: Gs ${escapar(total)}`,
    `Hecho: ${creado ? horaParaguay(creado) : "?"} (hora de Paraguay)`,
    link ? `Cliente: <a href="${link}">${link}</a>` : "Cliente: sin teléfono",
  ];
  const botones: BotonTg[][] = [[{ texto: "Le escribo yo", callback: `escribo:${id}` }, { texto: "Cancelar ya", callback: `cancelar:${id}` }]];
  if (link) botones.push([{ texto: "Abrir WhatsApp", url: link }]);
  return { texto: lineas.join("\n"), botones };
}

// ─── Variables ───

/** 129000 → "129.000" (separador de miles de Paraguay). */
export function formatearGs(n: number): string {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** Meta rechaza parámetros con saltos de línea, tabulaciones o más de 4 espacios seguidos. */
export function limpiarParametro(v: unknown): string {
  if (typeof v === "number" && Number.isFinite(v)) return formatearGs(v);
  return String(v ?? "").replace(/[\n\r\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === "object" && !Array.isArray(x) ? x as Obj : {});
const str = (x: unknown): string | null => (typeof x === "string" && x.trim() ? x.trim() : null);

/** Datos que se pueden sacar del pedido guardado (raw REST del webhook o nodo GraphQL). */
export function datosDesdePedido(p: Pedido | null): Obj {
  if (!p) return {};
  const raw = obj(p.raw);
  const ship = obj(raw.shipping_address ?? raw.shippingAddress);
  const cust = obj(raw.customer);
  const items: unknown[] = Array.isArray(raw.line_items)
    ? raw.line_items
    : Array.isArray(obj(raw.lineItems).nodes)
    ? obj(raw.lineItems).nodes as unknown[]
    : Array.isArray(obj(raw.lineItems).edges)
    ? (obj(raw.lineItems).edges as unknown[]).map((e) => obj(e).node)
    : [];
  const productos = items
    .map((i) => {
      const it = obj(i);
      const titulo = str(it.title) ?? str(it.name);
      const cant = cantidadActual(it, raw); // 30-11: línea quitada al editar = 0 → no va
      return titulo && cant > 0 ? `${cant} ${titulo}` : null;
    })
    .filter(Boolean)
    .join(", ");
  const direccion = [str(ship.address1), str(ship.address2)].filter(Boolean).join(" ");
  const out: Obj = {};
  if (productos) out.productos = productos;
  if (direccion) out.direccion = direccion;
  if (str(ship.city)) out.ciudad = str(ship.city);
  const nombre = str(ship.first_name) ?? str(ship.firstName) ?? str(cust.first_name) ?? str(cust.firstName);
  if (nombre) out.nombre = nombre;
  if (p.total != null) out.total = p.total;
  return out;
}

/**
 * Arma los parámetros {{1}}..{{n}}. `variables` puede ser un arreglo posicional
 * o un objeto con nombres (nombre, productos, total, ...) o con claves "1", "2", ...
 * Lo que falte se completa con el pedido guardado. Devuelve null y la clave faltante si no alcanza.
 */
export function armarParametros(
  def: DefPlantilla,
  variables: unknown,
  pedido: Pedido | null,
  cliente: Cliente | null,
): { ok: true; valores: string[] } | { ok: false; falta: string } {
  if (Array.isArray(variables)) {
    const valores = variables.map(limpiarParametro);
    if (valores.length !== def.vars.length || valores.some((v) => !v)) {
      return { ok: false, falta: `se esperaban ${def.vars.length} variables` };
    }
    return { ok: true, valores };
  }
  const v = obj(variables);
  const extra = datosDesdePedido(pedido);
  const valores: string[] = [];
  for (const [i, clave] of def.vars.entries()) {
    // shopify-webhook guarda `total` (número) y `total_texto` ("129.000"): manda el texto si está.
    let x = (clave === "total" ? v.total_texto ?? v.total : v[clave]) ?? v[String(i + 1)] ?? extra[clave];
    if (clave === "nombre") x = x ?? cliente?.nombre;
    if (clave === "nombre" && typeof x === "string") x = x.trim().split(/\s+/)[0]; // solo el primer nombre
    const s = limpiarParametro(x);
    if (!s) return { ok: false, falta: clave };
    valores.push(s);
  }
  return { ok: true, valores };
}

/** Componentes de la plantilla para la API de mensajes (body + payload dinámico de cada botón). */
export function construirComponentes(def: DefPlantilla, valores: string[], orderId: number | null): unknown[] {
  const comps: unknown[] = [];
  if (valores.length) {
    comps.push({ type: "body", parameters: valores.map((text) => ({ type: "text", text })) });
  }
  if (orderId != null) {
    def.botones.forEach((b, i) => {
      comps.push({
        type: "button",
        sub_type: "quick_reply",
        index: String(i),
        parameters: [{ type: "payload", payload: `${b.prefijo}:${orderId}` }],
      });
    });
  }
  return comps;
}

export function rellenarTexto(plantillaTexto: string, valores: string[]): string {
  return plantillaTexto.replace(/\{\{(\d+)\}\}/g, (_, n) => valores[Number(n) - 1] ?? "");
}

// ─── Decisión ───

export type Decision =
  | { accion: "plantilla"; to: string; nombre: string; idioma: string; componentes: unknown[]; valores?: string[]; /** 06-11: pago obligatorio con la ventana cerrada. */ pagoRequerido?: { devoluciones: number } }
  | { accion: "texto"; to: string; texto: string; /** 05-11: es el pago obligatorio (prio:). */ pagoRequerido?: { devoluciones: number }; /** 04-12: etiquetas extra si sale (prueba regalo_ab). */ etiquetas?: string[] }
  | { accion: "botones"; to: string; texto: string; botones: { id: string; titulo: string }[] }
  | { accion: "reprogramar"; enviar_desde: Date; motivo: string }
  | { accion: "cancelar"; motivo: string }
  | { accion: "fallar"; motivo: string }
  | { accion: "retener" }
  | { accion: "cancelar_pedido" }
  | { accion: "aviso_enrique" };

const CANCELADOS = ["cancelado_cliente", "cancelado_sin_respuesta"];

export function ventanaAbierta(ultimaEntrada: Date | null, ahora: Date): boolean {
  return !!ultimaEntrada && ahora.getTime() - ultimaEntrada.getTime() < VENTANA_MS;
}

export interface Horario {
  dentro(d: Date, cfg: { desde: number; hasta: number }): boolean;
  proxima(d: Date, cfg: { desde: number; hasta: number }): Date;
}

/** 20-10: envío programado de texto libre (variables.texto). */
export const PLANTILLA_TEXTO_LIBRE = "texto_libre";

/** 01-12: etiqueta que frena los avisos de despacho y entrega (pedido esperando stock) hasta que se la saca. */
export const TAG_ESPERA_STOCK = "EN_ESPERA_STOCK";

/**
 * 01-12 (administración): un aviso de "ya salió / te llega" no corresponde si el pedido está esperando stock
 * (EN_ESPERA_STOCK) o si se desmarcó como preparado en Shopify: tiene fulfillments y todos quedaron cancelados
 * (#1280, #1299, #1334 y #1337 el 30-11: recibieron "tu pedido fue despachado" sin haber salido). Un pedido que nunca
 * se marcó (aviso de importar-courier) no se frena. Al volver a marcarlo, shopify-webhook encola avisos nuevos.
 */
export function frenoAvisoDespacho(pedido: Pick<Pedido, "tags" | "raw"> | null): string | null {
  if (!pedido) return null;
  if ((pedido.tags ?? []).some((t) => String(t).trim().toUpperCase() === TAG_ESPERA_STOCK)) return "en_espera_stock";
  const raw = obj(pedido.raw);
  const fs = String(raw.fulfillment_status ?? "").toLowerCase();
  const fuls = Array.isArray(raw.fulfillments) ? raw.fulfillments.map(obj) : [];
  if (fs !== "fulfilled" && fs !== "partial" && fuls.length > 0 && fuls.every((f) => String(f.status ?? "").toLowerCase() === "cancelled")) {
    return "despacho_desmarcado";
  }
  return null;
}

/**
 * 01-12 (administración): la cola guarda productos y total del momento en que se encoló. Si después se editó el
 * pedido (#1327 y #1332: se quitó la línea de Parches, de 207.000 a 158.000), al enviar manda lo ACTUAL del pedido
 * guardado (shopify_pedidos.total ya sigue current_total_price; los productos salen de las cantidades actuales).
 * Sin pedido, o sin dato actual, queda lo que se guardó.
 */
export function variablesActuales(def: DefPlantilla, variables: unknown, pedido: Pedido | null): unknown {
  if (!pedido) return variables;
  const total = typeof pedido.total === "number" && Number.isFinite(pedido.total) ? pedido.total : null;
  const productos = str(datosDesdePedido(pedido).productos) ?? null;
  const iTotal = def.vars.indexOf("total");
  const iProd = def.vars.indexOf("productos");
  if (Array.isArray(variables)) {
    return variables.map((x, k) => (k === iTotal && total != null ? formatearGs(total) : k === iProd && productos ? productos : x));
  }
  if (!variables || typeof variables !== "object") return variables;
  const v = { ...obj(variables) };
  if (iTotal >= 0 && total != null) {
    v.total = formatearGs(total);
    v.total_texto = formatearGs(total);
  }
  if (iProd >= 0 && productos) v.productos = productos;
  return v;
}

export function decidir(e: Envio, ctx: Contexto, cfg: Config, ahora: Date, horario: Horario): Decision {
  const tipo = tipoEnvio(e);
  const estadoPedido = ctx.pedido?.estado_confirmacion ?? null;

  if (tipo === "ret") {
    if (!ctx.pedido) return { accion: "cancelar", motivo: "pedido_no_encontrado" };
    return estadoPedido === "pendiente"
      ? { accion: "retener" }
      : { accion: "cancelar", motivo: `pedido_${estadoPedido}` };
  }
  if (tipo === "canc") {
    if (!ctx.pedido) return { accion: "cancelar", motivo: "pedido_no_encontrado" };
    // 'retenido' también es "sigue sin respuesta": lo puso la retención de las 48 h.
    if (!SIGUE_PENDIENTE.includes(estadoPedido ?? "")) return { accion: "cancelar", motivo: `pedido_${estadoPedido}` };
    // 10-10: nunca antes de 24 h desde el pedido, y de noche se corre a las 8:00 (horario_avisos_envio).
    const creado = fechaPedido(ctx.pedido);
    if (creado && ahora.getTime() < creado.getTime() + CANCELAR_MIN_MS) {
      return { accion: "reprogramar", enviar_desde: new Date(creado.getTime() + CANCELAR_MIN_MS), motivo: "cancelacion_antes_de_24h" };
    }
    if (!horario.dentro(ahora, cfg.horarioAvisosEnvio)) {
      return { accion: "reprogramar", enviar_desde: horario.proxima(ahora, cfg.horarioAvisosEnvio), motivo: "fuera_de_horario_avisos_envio" };
    }
    return { accion: "cancelar_pedido" };
  }
  if (tipo === "avi") {
    // 10-10: no manda WhatsApp; Telegram a Enrique solo si el pedido sigue sin confirmar.
    if (!ctx.pedido) return { accion: "cancelar", motivo: "pedido_no_encontrado" };
    return SIGUE_PENDIENTE.includes(estadoPedido ?? "")
      ? { accion: "aviso_enrique" }
      : { accion: "cancelar", motivo: `pedido_${estadoPedido}` };
  }

  // 20-10: texto libre programado (aprobado por Enrique caso por caso, ej. el recordatorio del retiro del #1089).
  // Sale por el envío normal (queda en wa_mensajes) solo con la ventana de 24 h abierta; si se cerró, se cancela.
  if (e.plantilla === PLANTILLA_TEXTO_LIBRE) {
    const texto = String((e.variables as { texto?: unknown } | null)?.texto ?? "").trim();
    if (!texto) return { accion: "fallar", motivo: "texto_libre_vacio" };
    if (ctx.pedido && CANCELADOS.includes(estadoPedido ?? "")) return { accion: "cancelar", motivo: `pedido_${estadoPedido}` };
    if (!ventanaAbierta(ctx.ultimaEntrada, ahora)) return { accion: "cancelar", motivo: "texto_libre_ventana_cerrada" };
    const to = ctx.cliente?.telefono ?? ctx.cliente?.wa_user_id ?? null;
    if (!to) return { accion: "fallar", motivo: "sin_destino" };
    return { accion: "texto", to, texto };
  }
  let nombre = nombrePlantilla(e.plantilla);
  let def = PLANTILLAS[nombre];
  if (!def) return { accion: "fallar", motivo: `plantilla_desconocida:${nombre}` };
  if (nombre === PLANTILLA_PAGO_PRIORIDAD) return decidirOfertaPrioridad(ctx, cfg, ahora, horario);

  // 10-10: "dimos de baja tu pedido" solo si lo canceló la acción canc (cancelado_sin_respuesta).
  if (nombre === PLANTILLA_CANCELADO_SIN_RESPUESTA && estadoPedido !== "cancelado_sin_respuesta") {
    return { accion: "cancelar", motivo: `pedido_${estadoPedido ?? "no_encontrado"}` };
  }

  if (e.shopify_order_id != null && estadoPedido && nombre !== PLANTILLA_CANCELADO_SIN_RESPUESTA) {
    if (CANCELADOS.includes(estadoPedido)) return { accion: "cancelar", motivo: `pedido_${estadoPedido}` };
    if (def.soloPendiente && estadoPedido !== "pendiente" && estadoPedido !== "retenido") {
      return { accion: "cancelar", motivo: `pedido_${estadoPedido}` };
    }
  }
  // 09-10: no avisar "hoy te llega" si el courier ya lo entregó o lo devolvió.
  if (AVISOS_PREVIOS_ENTREGA.has(nombre) && envioTerminal(ctx.pedido?.estado_envio)) {
    return { accion: "cancelar", motivo: `envio_${ctx.pedido?.estado_envio}` };
  }
  // 01-12: esperando stock o desmarcado en Shopify → no se avisa que salió ni que llega.
  if (AVISOS_PREVIOS_ENTREGA.has(nombre)) {
    const freno = frenoAvisoDespacho(ctx.pedido);
    if (freno) return { accion: "cancelar", motivo: freno };
  }
  // 13-10: entrega programada → ningún "hoy / mañana te llega" en un día que no es el programado.
  let variables = e.variables;
  const guardia = guardiaEntregaProgramada(nombre, e.variables, ctx.pedido, ahora);
  if (guardia && "decision" in guardia) return guardia.decision;
  if (guardia?.plantilla) {
    nombre = guardia.plantilla;
    def = PLANTILLAS[nombre];
  }
  if (guardia?.variables) variables = guardia.variables;
  // 12-10: un "mañana te llega" que no salió a tiempo (error, reintento) ya no se manda: sería falso. 13-10: salvo el
  // "mañana" de otra fecha que la guardia corrió al día programado: ese sale como "hoy te llega".
  if (!guardia?.plantilla && visperaVencida(e, ahora)) return { accion: "cancelar", motivo: "vispera_vencida" };
  // 13-10: el aviso de reintento quedó en cola (de noche se corre a las 8:00) y mientras tanto el pedido se entregó,
  // se devolvió o se canceló, o es de retiro en persona → ya no corresponde.
  if (AVISOS_REINTENTO.has(nombre) && ctx.pedido) {
    const ee = ctx.pedido.estado_envio ?? "";
    if (ESTADOS_SIN_REINTENTO.has(ee)) return { accion: "cancelar", motivo: `envio_${ee}` };
    if ((ctx.pedido.tags ?? []).some((t) => String(t).toUpperCase() === "RETIRO_EN_CASA")) {
      return { accion: "cancelar", motivo: "retiro_en_casa" };
    }
  }

  const to = ctx.cliente?.telefono ?? ctx.cliente?.wa_user_id ?? null;
  if (!to) return { accion: "fallar", motivo: "cliente_sin_telefono" };

  if (e.categoria === "marketing") {
    if (ctx.consentimientoMarketing !== "si") {
      return { accion: "cancelar", motivo: `sin_consentimiento_marketing:${ctx.consentimientoMarketing ?? "ninguno"}` };
    }
    if (!horario.dentro(ahora, cfg.horario)) {
      return { accion: "reprogramar", enviar_desde: horario.proxima(ahora, cfg.horario), motivo: "fuera_de_horario" };
    }
  }

  // 10-10: el último aviso de confirmación tampoco sale de noche (se corre a las 8:00, como los avisos de envío).
  if ((AVISOS_ENVIO_CON_HORARIO.has(nombre) || nombre === PLANTILLA_ULTIMO_AVISO) && !horario.dentro(ahora, cfg.horarioAvisosEnvio)) {
    const proxima = horario.proxima(ahora, cfg.horarioAvisosEnvio);
    // 12-10: si la próxima apertura ya es el día de la entrega, el "mañana te llega" no se corre: se cancela.
    if (visperaVencida(e, proxima)) return { accion: "cancelar", motivo: "vispera_fuera_de_horario" };
    return {
      accion: "reprogramar",
      enviar_desde: proxima,
      motivo: "fuera_de_horario_avisos_envio",
    };
  }

  // 01-12: total y productos del pedido de HOY, no los del momento en que se encoló el aviso.
  if (e.shopify_order_id != null) variables = variablesActuales(def, variables, ctx.pedido);
  const p = armarParametros(def, variables, ctx.pedido, ctx.cliente);
  if (!p.ok) return { accion: "fallar", motivo: `falta_variable:${p.falta}` };

  // 28-10 (#1027): pago parcial → la plantilla diría "Tené listo Gs <total>" y el courier no cobra eso: no sale.
  if (AVISOS_PREVIOS_ENTREGA.has(nombre) && ctx.pedido && pagoParcial(ctx.pedido) && !pedidoPagado(ctx.pedido)) {
    return { accion: "cancelar", motivo: "pago_parcial_aviso_con_monto" };
  }
  // 12-10: pedido ya pagado (pago con prioridad, QR o transferencia): el aviso no le pide plata.
  if (AVISOS_PREVIOS_ENTREGA.has(nombre) && ctx.pedido && pedidoPagado(ctx.pedido)) {
    const base = TEXTOS_AVISO_PAGADO[nombre];
    if (!base || !ventanaAbierta(ctx.ultimaEntrada, ahora)) return { accion: "cancelar", motivo: "pedido_pagado_sin_ventana" };
    const vals: Record<string, string> = Object.fromEntries(def.vars.map((k, i) => [k, p.valores[i]]));
    const texto = base.replace(/\{(\w+)\}/g, (_, k: string) => vals[k] ?? "");
    if (def.botones.length && e.shopify_order_id != null) {
      return { accion: "botones", to, texto, botones: def.botones.map((b) => ({ id: `${b.prefijo}:${e.shopify_order_id}`, titulo: b.titulo })) };
    }
    return { accion: "texto", to, texto };
  }

  const textoLibre = cfg.textosLibres[nombre];
  if (
    e.categoria === "utilidad" && cfg.usarTextoLibreEnVentana && textoLibre &&
    ventanaAbierta(ctx.ultimaEntrada, ahora)
  ) {
    const texto = rellenarTexto(textoLibre, p.valores);
    if (def.botones.length && e.shopify_order_id != null) {
      return {
        accion: "botones",
        to,
        texto,
        botones: def.botones.map((b) => ({ id: `${b.prefijo}:${e.shopify_order_id}`, titulo: b.titulo })),
      };
    }
    if (!def.botones.length) return { accion: "texto", to, texto };
  }

  return {
    accion: "plantilla",
    to,
    nombre,
    idioma: IDIOMA,
    componentes: construirComponentes(
      def,
      p.valores,
      e.shopify_order_id ?? (esPlantillaMarketing(nombre) ? 0 : null),
    ),
    valores: p.valores,
  };
}

/**
 * 12-10: oferta de pago con prioridad (prio:<id>, pedido del bot recién confirmado). Apagada o sin alias, pedido que
 * ya no corresponde (pagado, cancelado, retiro, prueba, mayorista, ya preparado / con el courier / entregado) o
 * ventana de 24 h cerrada → se cancela: no se repite nunca. Sin horario: va pegada a la confirmación, que el cliente
 * acaba de hacer chateando. Solo texto libre (la plantilla voltra_pago_prioridad no se usa).
 */
/** 06-11: plantilla aprobada para pedir el pago obligatorio con la ventana cerrada; sale solo de 08:00 a 20:00. */
export const PLANTILLA_PAGO_REQUERIDO = "voltra_pago_anticipado_requerido";
export const HORARIO_PAGO_REQUERIDO = { desde: 8, hasta: 20 };

function decidirOfertaPrioridad(ctx: Contexto, cfg: Config, ahora: Date, horario?: Horario): Decision {
  const pp = cfg.pagoPrioridad;
  if (!pp.activo) return { accion: "cancelar", motivo: pp.alias ? "pago_prioridad_apagado" : "pago_prioridad_sin_alias_o_apagado" };
  if (!ctx.pedido) return { accion: "cancelar", motivo: "pedido_no_encontrado" };
  const motivo = motivoSinOfertaPrioridad(ctx.pedido);
  if (motivo) return { accion: "cancelar", motivo: `sin_oferta:${motivo}` };
  const to = ctx.cliente?.telefono ?? ctx.cliente?.wa_user_id ?? null;
  if (!to) return { accion: "fallar", motivo: "cliente_sin_telefono" };
  if (!ventanaAbierta(ctx.ultimaEntrada, ahora)) {
    // 06-11 (Enrique, "Frenar y crear"): con la ventana cerrada la oferta opcional no sale, pero el pago OBLIGATORIO sí,
    // con la plantilla aprobada y de 08:00 a 20:00. Las 48 h arrancan recién cuando sale (marcarPagoRequerido).
    const n0 = ctx.devolucionesPrevias;
    if (n0 == null || !exigePagoRequerido(cfg.pagoRequerido, n0, ctx.pedido)) return { accion: "cancelar", motivo: "ventana_cerrada" };
    if (horario && !horario.dentro(ahora, HORARIO_PAGO_REQUERIDO)) {
      return { accion: "reprogramar", enviar_desde: horario.proxima(ahora, HORARIO_PAGO_REQUERIDO), motivo: "pago_requerido_fuera_de_horario" };
    }
    const nombre = (ctx.cliente?.nombre ?? "").trim().split(/\s+/)[0] || "Hola";
    const valores = [nombre, ctx.pedido.nombre ?? `#${ctx.pedido.shopify_order_id}`, montoGs(ctx.pedido.total)!, `${pp.alias} — ${pp.titular}`];
    return {
      accion: "plantilla", to, nombre: PLANTILLA_PAGO_REQUERIDO, idioma: "es", valores, pagoRequerido: { devoluciones: n0 },
      componentes: [{ type: "body", parameters: valores.map((text) => ({ type: "text", text })) }],
    };
  }
  // 05-11: cliente con devoluciones previas (procesarUno las cuenta solo con el interruptor prendido) → pago obligatorio.
  const n = ctx.devolucionesPrevias;
  if (n != null && exigePagoRequerido(cfg.pagoRequerido, n, ctx.pedido)) {
    const texto = textoPagoRequerido(pp, { pedido: ctx.pedido.nombre ?? `#${ctx.pedido.shopify_order_id}`, total: montoGs(ctx.pedido.total)! });
    return { accion: "texto", to, texto, pagoRequerido: { devoluciones: n } };
  }
  // 04-12: prueba A/B "transferencia + regalo": B (pedido par) suma el texto del regalo; A (impar) sale igual. Las dos
  // llevan su etiqueta para medir. Sin prueba (apagada, antes de la fecha o con poco stock) sale como siempre, sin etiqueta.
  const rab = cfg.regaloAB;
  if (regaloABCorre(rab, fechaLocal(ahora), ctx.stockInhalador)) {
    const grupo = grupoRegaloAB(ctx.pedido.nombre ?? String(ctx.pedido.shopify_order_id));
    // {hasta} = el corte del regalo (primer día hábil 12:00 desde la confirmación): la misma cuenta que hace el pago verificado.
    const base = ctx.pedido.confirmado_en && !Number.isNaN(Date.parse(ctx.pedido.confirmado_en)) ? new Date(ctx.pedido.confirmado_en) : ahora;
    if (grupo === "B") return { accion: "texto", to, texto: `${textoOfertaPrioridad(pp)}\n${textoRegaloConCorte(rab.texto ?? "", base)}`, etiquetas: [TAG_OFERTA_REGALO_TRANSF] };
    if (grupo === "A") return { accion: "texto", to, texto: textoOfertaPrioridad(pp), etiquetas: [TAG_OFERTA_REGALO_CONTROL] };
  }
  return { accion: "texto", to, texto: textoOfertaPrioridad(pp) };
}

// ─── Errores y reintentos ───

/** Código de error de Meta desde el texto de wa.ts ("131049: mensaje") o un objeto {code}. */
export function codigoError(error: unknown): number | null {
  if (error && typeof error === "object") {
    const c = (error as { code?: unknown }).code ?? (error as { error?: { code?: unknown } }).error?.code;
    return typeof c === "number" ? c : typeof c === "string" && /^\d+$/.test(c) ? Number(c) : null;
  }
  const m = String(error ?? "").match(/^\s*(\d{3,})\b/);
  return m ? Number(m[1]) : null;
}

export interface CambioEnvio {
  estado: "pendiente" | "enviado" | "cancelado" | "fallido";
  intentos?: number;
  enviar_desde?: string;
  ultimo_error?: string | null;
  /** Requiere la columna envios_programados.wa_message_id (index.ts la omite si no existe). */
  wa_message_id?: string;
}

/** Meta: el usuario dejó de recibir mensajes de marketing de la empresa. */
export const CODIGO_BAJA_META = 131050;

export function cambioPorError(e: Envio, error: unknown, ahora: Date, cfg: Config): CambioEnvio {
  const intentos = (e.intentos ?? 0) + 1;
  const texto = typeof error === "string" ? error : JSON.stringify(error);
  const ultimo_error = String(texto).slice(0, 500);
  if (intentos >= cfg.maxIntentos) return { estado: "fallido", intentos, ultimo_error };
  const espera = codigoError(error) === 131049
    ? cfg.reintento131049H * 60
    : cfg.esperasMin[Math.min(intentos - 1, cfg.esperasMin.length - 1)] ?? 30;
  return {
    estado: "pendiente",
    intentos,
    ultimo_error,
    enviar_desde: new Date(ahora.getTime() + espera * 60_000).toISOString(),
  };
}

// ─── Orquestación ───

export type ResultadoEnvio = { ok: boolean; wa_message_id?: string; error?: string };
export type Resultado = { ok: boolean; error?: string };
export type BotonTg = { texto: string; callback?: string; url?: string };

export interface Deps {
  ahora(): Date;
  cfg: Config;
  horario: Horario;
  /** Toma hasta `lote` filas 'pendiente' vencidas y las bloquea (lease) para esta ejecución. */
  reclamar(lote: number, leaseMin: number): Promise<Envio[]>;
  contexto(e: Envio): Promise<Contexto>;
  actualizarEnvio(id: string, cambio: CambioEnvio): Promise<void>;
  enviarPlantilla(to: string, nombre: string, idioma: string, comps: unknown[], op: Opciones): Promise<ResultadoEnvio>;
  enviarTexto(to: string, texto: string, op: Opciones): Promise<ResultadoEnvio>;
  enviarBotones(
    to: string,
    texto: string,
    botones: { id: string; titulo: string }[],
    op: Opciones,
  ): Promise<ResultadoEnvio>;
  /** Tag RETENIDO_SIN_RESPUESTA en Shopify + estado_confirmacion 'retenido'. */
  retenerPedido(orderId: number): Promise<Resultado>;
  /** cancelarPedido en Shopify + estado_confirmacion 'cancelado_sin_respuesta' + cancela envíos pendientes. */
  cancelarPedidoSinRespuesta(orderId: number): Promise<Resultado>;
  /** Telegram (texto ya escapado para HTML). */
  avisar(texto: string, botones?: BotonTg[][], opts?: OpcionesAviso): Promise<unknown>;
  escapar(s: unknown): string;
  /** Error 131050: baja de marketing del cliente (recompra/baja.ts, origen 'meta_131050'). Opcional. */
  registrarBaja?(clienteId: string): Promise<{ ok: boolean; error?: string }>;
  /** factura/io.ts envioSeguimientoParaPedido: plantilla con la factura o null. Solo con cfg.facturaActiva. */
  seguimientoConFactura?(
    orderId: number,
    variables: { nombre: string | null; productos: string | null },
  ): Promise<{ plantilla: string; idioma: string; componentes: unknown[] } | null>;
  /** Pausa entre reintentos del update tras un envío OK (los tests la pasan instantánea). */
  esperar?(ms: number): Promise<void>;
  /** 10-10: insert en envios_programados (on conflict clave_unica do nothing). Lo usa la cancelación para el cmsg. */
  programarEnvio?(fila: FilaNueva): Promise<void>;
  /** 12-10: salió la oferta de pago con prioridad → tag OFERTA_PAGO_ANTICIPADO en Shopify y en shopify_pedidos. */
  marcarOfertaPrioridad?(orderId: number, etiquetasExtra?: string[]): Promise<Resultado>;
  /** 05-11: devoluciones previas del cliente (Voltra + FW, sin el pedido actual). Sin esto no se exige el pago. */
  devolucionesPrevias?(e: Envio, ctx: Contexto): Promise<number>;
  /** 04-12: stock del inhalador en Voltra OS (prueba regalo_ab). null si no se pudo leer (la prueba no corre). */
  stockInhalador?(): Promise<number | null>;
  /**
   * 05-11: salió el pago obligatorio → candado eventos_crudos auto_pago_requerido:<id> (48 h) + tags
   * PAGO_ANTICIPADO_REQUERIDO y OFERTA_PAGO_ANTICIPADO (Shopify y shopify_pedidos). Sin esto no se exige el pago.
   */
  marcarPagoRequerido?(orderId: number, payload: Record<string, unknown>): Promise<Resultado>;
}

export type FilaNueva = {
  cliente_id: string;
  shopify_order_id: number;
  plantilla: string;
  variables: unknown;
  categoria: Categoria;
  enviar_desde: string;
  clave_unica: string;
};

export type Opciones = { clienteId?: string | null; conversacionId?: string | null };

export interface Resumen {
  tomados: number;
  enviados: number;
  reprogramados: number;
  cancelados: number;
  reintentos: number;
  fallidos: number;
  acciones: number;
}

export async function procesarLote(d: Deps): Promise<Resumen> {
  const r: Resumen = {
    tomados: 0,
    enviados: 0,
    reprogramados: 0,
    cancelados: 0,
    reintentos: 0,
    fallidos: 0,
    acciones: 0,
  };
  const envios = await d.reclamar(d.cfg.lote, d.cfg.leaseMin);
  r.tomados = envios.length;
  for (const e of envios) {
    try {
      await procesarUno(e, d, r);
    } catch (err) {
      // Error inesperado (base, red): cuenta como intento fallido y no frena el lote.
      const cambio = cambioPorError(
        e,
        `excepcion: ${err instanceof Error ? err.message : String(err)}`,
        d.ahora(),
        d.cfg,
      );
      await d.actualizarEnvio(e.id, cambio).catch(() => {});
      cambio.estado === "fallido" ? r.fallidos++ : r.reintentos++;
    }
  }
  return r;
}

async function procesarUno(e: Envio, d: Deps, r: Resumen): Promise<void> {
  const ahora = d.ahora();
  const ctx = await d.contexto(e);
  let dec = decidir(e, ctx, d.cfg, ahora, d.horario);
  // 05-11: la oferta de prioridad va a salir → con el pago obligatorio prendido se cuentan las devoluciones previas y
  // se vuelve a decidir (si no se pudo contar, sale la oferta normal).
  const esPrio = nombrePlantilla(e.plantilla) === PLANTILLA_PAGO_PRIORIDAD;
  // 06-11: también con la ventana cerrada (dec = cancelar ventana_cerrada): puede salir la plantilla del pago obligatorio.
  const ventanaCerrada = dec.accion === "cancelar" && dec.motivo === "ventana_cerrada";
  if (esPrio && (dec.accion === "texto" || ventanaCerrada) && d.cfg.pagoRequerido.activo && d.devolucionesPrevias && d.marcarPagoRequerido) {
    ctx.devolucionesPrevias = await d.devolucionesPrevias(e, ctx).catch((err) => {
      console.error("pago anticipado obligatorio: no pude contar devoluciones:", err instanceof Error ? err.message : err);
      return null;
    });
    dec = decidir(e, ctx, d.cfg, ahora, d.horario);
  }
  // 04-12: prueba regalo_ab prendida y la oferta opcional va a salir → se lee el stock del inhalador y se vuelve a decidir.
  if (esPrio && dec.accion === "texto" && !dec.pagoRequerido && d.cfg.regaloAB.activo && d.stockInhalador) {
    ctx.stockInhalador = await d.stockInhalador().catch(() => null);
    dec = decidir(e, ctx, d.cfg, ahora, d.horario);
  }
  const pedidoTxt = d.escapar(ctx.pedido?.nombre ?? `#${e.shopify_order_id ?? "?"}`);
  const op: Opciones = { clienteId: e.cliente_id, conversacionId: ctx.conversacionId };

  switch (dec.accion) {
    case "cancelar":
      r.cancelados++;
      return d.actualizarEnvio(e.id, { estado: "cancelado", ultimo_error: dec.motivo });
    case "reprogramar":
      r.reprogramados++;
      return d.actualizarEnvio(e.id, {
        estado: "pendiente",
        enviar_desde: dec.enviar_desde.toISOString(),
        ultimo_error: dec.motivo,
      });
    case "fallar":
      r.fallidos++;
      await d.actualizarEnvio(e.id, { estado: "fallido", intentos: (e.intentos ?? 0) + 1, ultimo_error: dec.motivo });
      await d.avisar(
        `Envío fallido ${d.escapar(nombrePlantilla(e.plantilla))} · pedido ${pedidoTxt}: ${d.escapar(dec.motivo)}`,
        undefined,
        { tipo: "envio_fallido", destino: "admin", pedido: pedidoNombre(ctx, e), unaVezPorDia: true, clave: e.id },
      );
      return;
    case "retener":
    case "cancelar_pedido": {
      const id = e.shopify_order_id as number;
      const res = dec.accion === "retener" ? await d.retenerPedido(id) : await d.cancelarPedidoSinRespuesta(id);
      if (!res.ok) return aplicarError(e, res.error ?? "error_shopify", d, r, pedidoTxt);
      r.acciones++;
      await d.actualizarEnvio(e.id, { estado: "enviado", intentos: (e.intentos ?? 0) + 1, ultimo_error: null });
      if (dec.accion === "retener") {
        await d.avisar(
          `Pedido ${pedidoTxt} retenido: 48 h sin confirmar. Se cancela solo a las 72 h si no responde.`,
          [[{ texto: "Le escribo yo", callback: `escribo:${id}` }, {
            texto: "Cancelar ya",
            callback: `cancelar:${id}`,
          }]],
          { tipo: "pedido_retenido_sin_confirmar", destino: "admin", pedido: pedidoNombre(ctx, e) },
        );
      } else {
        await d.avisar(`Pedido ${pedidoTxt} cancelado: 48 h sin confirmar.`, undefined,
          { tipo: "pedido_cancelado_sin_confirmar", destino: "admin", pedido: pedidoNombre(ctx, e) });
        // 10-10: recién ahora (cancelación OK) se programa el "dimos de baja tu pedido" con el botón reactivar.
        // Si falla, la cancelación ya quedó: solo se avisa.
        if (d.programarEnvio && e.cliente_id) {
          try {
            await d.programarEnvio({
              cliente_id: e.cliente_id,
              shopify_order_id: id,
              plantilla: PLANTILLA_CANCELADO_SIN_RESPUESTA,
              variables: e.variables,
              categoria: "utilidad",
              enviar_desde: ahora.toISOString(),
              clave_unica: `cmsg:${id}`,
            });
          } catch (err) {
            await d.avisar(
              `No se programó el aviso de baja al cliente del pedido ${pedidoTxt}: ${d.escapar(err instanceof Error ? err.message : err)}`,
              undefined,
              { tipo: "aviso_baja_no_programado", destino: "admin", pedido: pedidoNombre(ctx, e), unaVezPorDia: true, clave: String(id) },
            ).catch(() => {});
          }
        }
      }
      return;
    }
    case "aviso_enrique": {
      const a = armarAvisoEnrique(e, ctx, ahora, d.escapar);
      const t = await d.avisar(a.texto, a.botones, { tipo: "pedido_sin_confirmar", destino: "admin", pedido: pedidoNombre(ctx, e) }) as
        | { ok?: boolean; error?: string }
        | undefined;
      if (t?.ok === false) return aplicarError(e, `telegram: ${t.error ?? "error"}`, d, r, pedidoTxt);
      r.acciones++;
      await d.actualizarEnvio(e.id, { estado: "enviado", intentos: (e.intentos ?? 0) + 1, ultimo_error: null });
      return;
    }
    default: {
      if (
        dec.accion === "plantilla" && dec.nombre === "voltra_seguimiento_entrega" && d.cfg.facturaActiva &&
        d.seguimientoConFactura && e.shopify_order_id != null
      ) {
        // Si falla la consulta de la factura, sale el seguimiento normal (no se pierde el mensaje).
        const conFactura = await d.seguimientoConFactura(e.shopify_order_id, {
          nombre: dec.valores?.[0] ?? null,
          productos: dec.valores?.[1] ?? null,
        }).catch((err) => {
          console.error("seguimiento con factura:", err);
          return null;
        });
        if (conFactura) {
          Object.assign(dec, { nombre: conFactura.plantilla, idioma: conFactura.idioma, componentes: conFactura.componentes });
        }
      }
      let res = dec.accion === "plantilla"
        ? await d.enviarPlantilla(dec.to, dec.nombre, dec.idioma, dec.componentes, op)
        : dec.accion === "botones"
        ? await d.enviarBotones(dec.to, dec.texto, dec.botones, op)
        : await d.enviarTexto(dec.to, dec.texto, op);
      // 05-11: el pago obligatorio no salió → ni tag ni candado; sale la oferta normal (comportamiento de siempre).
      let requerido = dec.accion === "texto" || dec.accion === "plantilla" ? dec.pagoRequerido ?? null : null;
      if (!res.ok && requerido && dec.accion === "texto") {
        console.error(`pago anticipado obligatorio ${e.id}: ${res.error}; sale la oferta normal`);
        requerido = null;
        res = await d.enviarTexto(dec.to, textoOfertaPrioridad(d.cfg.pagoPrioridad), op);
      }
      if (!res.ok) return aplicarError(e, res.error ?? "error_desconocido", d, r, pedidoTxt);
      r.enviados++;
      // 12-10: oferta de pago con prioridad → primero se marca enviada (no se repite) y después el tag del pedido,
      // que es lo que hace que wa-webhook reconozca el comprobante.
      if (esPrio && e.shopify_order_id != null) {
        await marcarEnviado(e, res.wa_message_id, d, pedidoTxt);
        if (requerido && d.marcarPagoRequerido) {
          const t = await d.marcarPagoRequerido(e.shopify_order_id, {
            pedido: ctx.pedido?.nombre ?? null, shopify_order_id: e.shopify_order_id, devoluciones: requerido.devoluciones,
            total: Math.round(Number(ctx.pedido?.total)), canal: "procesar-envios", wa_message_id: res.wa_message_id ?? null,
          }).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          if (!t.ok) {
            await d.avisar(
              `Salió el pedido de pago anticipado OBLIGATORIO del ${pedidoTxt} pero no se pudo registrar ` +
                `(${d.escapar(t.error ?? "error")}). Revisá los tags ${TAG_PAGO_REQUERIDO} y ${TAG_OFERTA_PAGO} en Shopify.`,
              undefined,
              { tipo: "pago_requerido_sin_marca", destino: "admin", pedido: pedidoNombre(ctx, e), unaVezPorDia: true, clave: String(e.shopify_order_id) },
            ).catch(() => {});
          }
          return;
        }
        if (d.marcarOfertaPrioridad) {
          // 04-12: la etiqueta del grupo de la prueba solo si salió la oferta opcional (no el pago obligatorio).
          const extra = dec.accion === "texto" && !requerido ? dec.etiquetas ?? [] : [];
          const t = await d.marcarOfertaPrioridad(e.shopify_order_id, extra)
            .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          if (!t.ok) {
            await d.avisar(
              `Salió la oferta de pago con prioridad del pedido ${pedidoTxt} pero no se pudo poner el tag ${TAG_OFERTA_PAGO} ` +
                `(${d.escapar(t.error ?? "error")}). Si manda el comprobante no lo reconozco solo: agregá el tag en Shopify.`,
              undefined,
              { tipo: "oferta_prioridad_sin_tag", destino: "admin", pedido: pedidoNombre(ctx, e), unaVezPorDia: true, clave: String(e.shopify_order_id) },
            ).catch(() => {});
          }
        }
        return;
      }
      // 10-10: reintento de entrega → a Enrique le llega el texto listo para reenviar al courier.
      // 27-10 (#37 + #41 + #42): UN solo aviso por falla. Lucero ya lo manda pedidos-trabados (entrega fallida + este mismo
      // texto para Lucero), así que acá solo PaP / otros. Mismo tipo y clave: si igual coinciden el mismo día, sale uno.
      if (nombrePlantilla(e.plantilla) === "voltra_reintento_entrega_v2" && ctx.pedido && avisoReintentoDesdeAca(ctx.pedido.courier)) {
        const nombre = ctx.pedido.nombre ?? pedidoTxt;
        const dc = datosCourierDesdeRaw(nombre, (ctx.pedido.raw ?? null) as Record<string, unknown> | null, ctx.cliente?.telefono ?? null);
        await d.avisar(
          avisoParaCourier(dc, "No se pudo entregar: volver a intentar el próximo día hábil. Coordinar día, hora y lugar con el cliente.", ctx.pedido.courier ?? null),
          undefined,
          { tipo: "no_entregado_reintentar", destino: "enrique", pedido: nombre, unaVezPorDia: true, clave: claveNoEntregado(nombre) },
        ).catch(() => {});
      }
      return marcarEnviado(e, res.wa_message_id, d, pedidoTxt);
    }
  }
}

/** 27-10: nombre del pedido para el aviso ('#1135'), o null. */
function pedidoNombre(ctx: Contexto, e: Envio): string | null {
  return ctx.pedido?.nombre ?? (e.shopify_order_id != null ? `#${e.shopify_order_id}` : null);
}

/** 27-10: clave común del aviso "no entregado: volver a intentar" ('#1135' / 'VT-1135' → '1135'), igual que pedidos-trabados. */
export const claveNoEntregado = (pedido: string) => pedido.replace(/^(#|VT-)/i, "");

/** 27-10: Lucero → el aviso único sale de pedidos-trabados (entregas_para_actuar); acá, PaP y el resto. */
export const avisoReintentoDesdeAca = (courier: string | null | undefined) => String(courier ?? "").toLowerCase() !== "lucero";

/** Esperas antes de cada reintento del update (2 reintentos). */
export const ESPERAS_MARCAR_MS = [500, 2000];

/**
 * 09-10: el WhatsApp ya salió. Si el update falla se reintenta; si sigue fallando NO se tira la excepción
 * (el catch del lote lo reprogramaría y el cliente recibiría el mensaje dos veces): se avisa por Telegram.
 */
async function marcarEnviado(e: Envio, waId: string | undefined, d: Deps, pedidoTxt: string): Promise<void> {
  const cambio: CambioEnvio = { estado: "enviado", intentos: (e.intentos ?? 0) + 1, ultimo_error: null };
  if (waId) cambio.wa_message_id = waId;
  const esperar = d.esperar ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  let ultimo: unknown = null;
  for (let i = 0; i <= ESPERAS_MARCAR_MS.length; i++) {
    if (i > 0) await esperar(ESPERAS_MARCAR_MS[i - 1]);
    try {
      return await d.actualizarEnvio(e.id, cambio);
    } catch (err) {
      ultimo = err;
    }
  }
  const msg = ultimo instanceof Error ? ultimo.message : String(ultimo);
  console.error(`marcarEnviado ${e.id} (wa ${waId ?? "?"}):`, msg);
  await d.avisar(
    `WhatsApp enviado pero no se pudo marcar en la base: ${d.escapar(nombrePlantilla(e.plantilla))} · pedido ${pedidoTxt} ` +
      `(envío ${d.escapar(e.id)}). Puede repetirse en 10 min.\n${d.escapar(msg)}`,
    undefined,
    { tipo: "envio_no_marcado", destino: "admin", unaVezPorDia: true, clave: e.id },
  ).catch(() => {});
}

async function aplicarError(e: Envio, error: string, d: Deps, r: Resumen, pedidoTxt: string): Promise<void> {
  if (codigoError(error) === CODIGO_BAJA_META) {
    // El cliente apagó "Ofertas y anuncios": no se reintenta y se registra la baja de marketing.
    r.cancelados++;
    await d.actualizarEnvio(e.id, {
      estado: "cancelado",
      intentos: (e.intentos ?? 0) + 1,
      ultimo_error: `meta_131050: ${String(error).slice(0, 400)}`,
    });
    if (e.cliente_id && d.registrarBaja) {
      const b = await d.registrarBaja(e.cliente_id).catch((x) => ({ ok: false, error: String(x) }));
      if (!b.ok) console.error(`registrarBaja (131050) cliente ${e.cliente_id}:`, b.error);
    }
    return;
  }
  const cambio = cambioPorError(e, error, d.ahora(), d.cfg);
  await d.actualizarEnvio(e.id, cambio);
  if (cambio.estado === "fallido") {
    r.fallidos++;
    await d.avisar(
      `Envío fallido tras ${cambio.intentos} intentos: ${
        d.escapar(nombrePlantilla(e.plantilla))
      } · pedido ${pedidoTxt}\n${d.escapar(error)}`,
      undefined,
      { tipo: "envio_fallido", destino: "admin", unaVezPorDia: true, clave: e.id },
    );
  } else r.reintentos++;
}

/** Arma la config desde las filas de config_wa (lo que falte queda en el valor por defecto). */
export function configDesdeFilas(filas: { clave: string; valor: unknown }[]): Config {
  const m = new Map(filas.map((f) => [f.clave, f.valor]));
  const cfg: Config = { ...CONFIG_DEFECTO, textosLibres: {} };
  const h = obj(m.get("horario_marketing"));
  if (typeof h.desde === "number" && typeof h.hasta === "number") cfg.horario = { desde: h.desde, hasta: h.hasta };
  const ha = obj(m.get("horario_avisos_envio"));
  if (typeof ha.desde === "number" && typeof ha.hasta === "number") {
    cfg.horarioAvisosEnvio = { desde: ha.desde, hasta: ha.hasta };
  }
  const flag = m.get("usar_texto_libre_en_ventana");
  cfg.usarTextoLibreEnVentana = flag === true || obj(flag).activo === true;
  const t = obj(m.get("textos_libres"));
  for (const [k, v] of Object.entries(t)) if (typeof v === "string") cfg.textosLibres[nombrePlantilla(k)] = v;
  const pe = obj(m.get("procesar_envios"));
  const num = (x: unknown, def: number) => (typeof x === "number" && x > 0 ? x : def);
  cfg.lote = num(pe.lote, cfg.lote);
  cfg.leaseMin = num(pe.lease_min, cfg.leaseMin);
  cfg.maxIntentos = num(pe.max_intentos, cfg.maxIntentos);
  cfg.reintento131049H = num(pe.reintento_131049_h, cfg.reintento131049H);
  cfg.facturaActiva = obj(m.get("ola4.factura")).activo === true;
  // 12-10: oferta de pago con prioridad (activo + alias).
  cfg.pagoPrioridad = leerConfigPagoPrioridad(m.get(CLAVE_CONFIG_PRIORIDAD));
  // 05-11: pago anticipado obligatorio con devoluciones previas (config_wa.pago_anticipado.requerido).
  cfg.pagoRequerido = leerConfigPagoRequerido(m.get(CLAVE_CONFIG_PAGO_ANTICIPADO));
  // 04-12: prueba A/B "transferencia + regalo" (misma fila de config_wa, clave regalo_ab).
  cfg.regaloAB = leerConfigRegaloAB(m.get(CLAVE_CONFIG_PAGO_ANTICIPADO));
  if (Array.isArray(pe.esperas_min) && pe.esperas_min.every((x) => typeof x === "number")) {
    cfg.esperasMin = pe.esperas_min as number[];
  }
  return cfg;
}
