/**
 * 30-11: Shopify deja `total_price` y `quantity` con lo ORIGINAL cuando se edita un pedido (#1327 y #1332: se
 * quitó la línea de Parches y total_price siguió en 207.000). Lo actual está en `current_total_price` y
 * `current_quantity` (REST) o `currentTotalPriceSet` y `currentQuantity` (GraphQL). Los borradores no los
 * traen: ahí se usa el original. Una línea con cantidad actual 0 ya no va (no se arma, no se cobra).
 * Pedido CANCELADO: Shopify pone current_quantity 0 y current_total_price 0 en todas las líneas (93 de 93 el
 * 30-11); ahí se usa lo original, para que los cancelados sigan diciendo qué y cuánto era.
 */
type Dict = Record<string, unknown>;
const obj = (v: unknown): Dict => (v && typeof v === "object" ? v as Dict : {});
const numero = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const monto = (set: unknown) => numero(obj(obj(set).shopMoney).amount);

/** Cancelado en Shopify (REST cancelled_at o GraphQL cancelledAt). */
export function pedidoCancelado(raw: unknown): boolean {
  const r = obj(raw);
  return !!(r.cancelled_at || r.cancelledAt);
}

/** Total que hay que cobrar hoy: actual → original (REST o GraphQL). Cancelado: el original. null si no hay ninguno. */
export function totalActual(raw: unknown): number | null {
  const r = obj(raw);
  const original = numero(r.total_price) ?? monto(r.totalPriceSet);
  if (pedidoCancelado(r)) return original;
  return numero(r.current_total_price) ?? monto(r.currentTotalPriceSet) ?? original;
}

/** Cantidad actual de una línea (0 si se quitó). Sin dato → la original → 1. Con `pedido` cancelado: la original. */
export function cantidadActual(linea: unknown, pedido?: unknown): number {
  const l = obj(linea);
  const original = numero(l.quantity);
  const n = pedido !== undefined && pedidoCancelado(pedido) ? original : numero(l.current_quantity) ?? numero(l.currentQuantity) ?? original;
  return n === null ? 1 : n;
}

/** Líneas del pedido (REST line_items o GraphQL lineItems.nodes/edges) sin las que quedaron en 0. */
export function lineasActuales(raw: unknown): Dict[] {
  const r = obj(raw);
  const li = obj(r.lineItems);
  const items: unknown[] = Array.isArray(r.line_items) ? r.line_items
    : Array.isArray(li.nodes) ? li.nodes as unknown[]
    : Array.isArray(li.edges) ? (li.edges as unknown[]).map((e) => obj(e).node)
    : [];
  return items.map(obj).filter((l) => cantidadActual(l, r) > 0);
}
