// pedidos-trabados · 02-12 (Enrique aprobó en WhatsApp API "Sí, las 3"; caso #1327: guía en 207.000, pedido editado a
// 158.000, salió a reparto con el monto viejo y terminó Fallido). Guía ACTIVA (en_proceso) con un importe distinto del total
// actual del pedido → UN aviso al courier ("el monto a cobrar correcto es Gs X (no Y)"), tipo "monto_corregido".
// Misma regla que socio/consultas/ctrl-montos.sql ("GUÍA ≠ Shopify"). No entra: pagado, pago parcial o crédito (eso lo maneja
// pagados_con_cobro.ts), retiro en persona, cancelado, guía en 0 o sin monto. Un aviso por guía + monto nuevo (candado).
// Interruptor: config.alerta_monto_guia (sin fila = prendido; "apagado" o {"activo": false} lo apaga).
import { escaparHtml, formatearGuaranies } from "../_shared/telegram_formato.ts";
import { avisarUnaVez, type DepsActuar, pedidoDeRef } from "./entregas_actuar.ts";
import { avisarPorCourier, type CanalCourier } from "../_shared/aviso_courier_wa.ts";
import { senalPago } from "./pagados_con_cobro.ts";

export const CLAVE_CFG_MONTO_GUIA = "alerta_monto_guia";
export interface FilaMontoGuia { ref: string; courier: string; guia: string | null; importe: number; total: number; estadoCourier: string | null }
export interface HechoMontoGuia { ref: string; importe: number; total: number; resultado: string }
export type DepsMontoGuia = DepsActuar & { canalCourier?: CanalCourier };

export function configMontoGuia(valor: unknown): { activo: boolean } {
  if (valor == null) return { activo: true };
  let v: unknown = valor;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return { activo: !/apagad/i.test(String(valor)) }; } }
  if (typeof v === "string") return { activo: !/apagad/i.test(v) };
  if (v && typeof v === "object" && (v as Record<string, unknown>).activo === false) return { activo: false };
  return { activo: true };
}

export interface EntregaMonto {
  n_referencia: string | null; transportadora: string | null; categoria: string | null; importe: number | null;
  guia_transportadora: string | null; nro_guia_pap: string | null; estado_pap: string | null; created_at: string | null; tienda: string | null;
}
export interface PedidoMonto { nombre: string; total: number | null; tags: unknown; financiero: string | null; cancelado: boolean }

const mayus = (tags: unknown) => (Array.isArray(tags) ? tags : []).map((t) => String(t).trim().toUpperCase());

/** Última guía de cada pedido (sin las viejas no_despachado) que sigue en camino y cuyo monto no coincide con el pedido. */
export function armarFilasMonto(entregas: EntregaMonto[], pedidos: PedidoMonto[]): FilaMontoGuia[] {
  const ultima = new Map<string, EntregaMonto>();
  for (const e of entregas) {
    const ref = String(e.n_referencia ?? "");
    if (e.tienda !== "voltra" || !/^VT-\d+$/i.test(ref) || e.categoria === "no_despachado") continue;
    const ya = ultima.get(ref);
    if (!ya || String(e.created_at ?? "") > String(ya.created_at ?? "")) ultima.set(ref, e);
  }
  const pedidoDe = new Map(pedidos.map((p) => [p.nombre, p]));
  const filas: FilaMontoGuia[] = [];
  for (const [ref, e] of ultima) {
    if (e.categoria !== "en_proceso") continue;
    const importe = Math.round(Number(e.importe) || 0);
    const p = pedidoDe.get(pedidoDeRef(ref));
    if (!p || p.cancelado || importe <= 0 || p.total == null) continue;
    const total = Math.round(Number(p.total));
    if (!(total > 0) || importe === total) continue;
    if (senalPago({ tags: p.tags, financiero: p.financiero }) != null) continue; // pagado / parcial / crédito: pagados_con_cobro
    if (mayus(p.tags).includes("RETIRO_EN_CASA")) continue;
    const guiaPropia = String(e.nro_guia_pap ?? "").trim();
    filas.push({
      ref, courier: String(e.transportadora ?? ""), importe, total, estadoCourier: e.estado_pap ?? null,
      guia: String(e.guia_transportadora ?? "").trim() || (guiaPropia && !/^L-VT-/i.test(guiaPropia) ? guiaPropia : null),
    });
  }
  return filas.sort((a, b) => a.ref.localeCompare(b.ref));
}

const nombreCourier = (c: string) => (c === "pap" ? "Punto a Punto" : c === "lucero" ? "Lucero" : c || "el courier");
const gs = (n: number) => `Gs ${Math.round(n).toLocaleString("es-PY").replace(/,/g, ".")}`;

/** Texto plano para el courier (el que va por WhatsApp o el que Enrique reenvía). Sin datos del cliente. */
export function textoCourierMonto(f: FilaMontoGuia, esc: (s: string) => string = (s) => s): string {
  const guia = f.guia ? ` (guía ${esc(f.guia)})` : "";
  return `Hola, el pedido ${esc(f.ref)}${guia}: el monto a cobrar correcto es ${gs(f.total)} (no ${gs(f.importe)}). ` +
    "Por favor corrijan la guía y avisen al repartidor. Gracias.";
}
/** Telegram para Enrique (si no sale por WhatsApp). */
export function textoMonto(f: FilaMontoGuia): string {
  const n = escaparHtml(pedidoDeRef(f.ref)), c = nombreCourier(f.courier);
  return `💰 ${n}: la guía de ${c}${f.guia ? ` (${escaparHtml(f.guia)})` : ""} figura a cobrar ${formatearGuaranies(f.importe)} y el pedido vale ` +
    `${formatearGuaranies(f.total)}. Pedile a ${c} que la corrija. Reenviale esto:\n\n<pre>${textoCourierMonto(f, escaparHtml)}</pre>`;
}

export const claveCandadoMonto = (f: Pick<FilaMontoGuia, "ref" | "importe" | "total">) => `auto_monto_guia:${f.ref}:${f.importe}:${f.total}`;

export async function procesarMontoGuia(filas: FilaMontoGuia[], ahora: Date, d: DepsMontoGuia, simular = false): Promise<HechoMontoGuia[]> {
  void ahora;
  const hechos: HechoMontoGuia[] = [];
  for (const f of filas) {
    const id = claveCandadoMonto(f);
    const dd: DepsActuar = d.canalCourier?.activo
      ? { ...d, avisar: avisarPorCourier(d.canalCourier, d.avisar, { courier: f.courier, ref: f.ref, textoCourier: textoCourierMonto(f), clave: `monto_corregido:${f.ref}:${f.total}`, plazoLecturaH: 3, tipo: "monto_corregido" }) }
      : d;
    const resultado = await avisarUnaVez(dd, id, { ref: f.ref, importe: f.importe, total: f.total }, textoMonto(f), simular,
      { tipo: "monto_guia", destino: "enrique", pedido: pedidoDeRef(f.ref) });
    hechos.push({ ref: f.ref, importe: f.importe, total: f.total, resultado });
  }
  return hechos;
}
