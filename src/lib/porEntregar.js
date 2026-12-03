// 03-12 (administración, Enrique abrió Reportes de diciembre el día 3 y lo vio "negativo"): la utilidad FIRME del mes cuenta
// solo lo entregado y resta Meta y fijos al día, así que todos los meses arrancan en rojo. Sin tocar ese cálculo, acá se arma
// lo que falta ENTREGAR: las ventas pendientes del mes y los pedidos confirmados de Shopify que todavía no tienen venta
// cargada, con su facturación y lo que dejarían si se entregan a la tasa histórica (fórmula COD: la tasa multiplica solo
// precio − costo de producto; el flete se paga por todos y Meta no entra acá porque ya está restado en la firme).
import { familiaProducto } from './recompra'

const mayus = (tags) => (Array.isArray(tags) ? tags : String(tags || '').split(',')).map(t => String(t).trim().toUpperCase()).filter(Boolean)

/** '#1342' → 'VT-1342'. null si el nombre no es un pedido numerado de Shopify. */
export function refVoltraDe(nombre) {
  const m = /^#(\d+)$/.exec(String(nombre || '').trim())
  return m ? `VT-${parseInt(m[1], 10)}` : null
}

/** Etiquetas que sacan un pedido de "por entregar": pruebas, reemplazados, cancelados. */
const fuera = (tags) => mayus(tags).some(t => t.includes('PRUEBA') || t.startsWith('REEMPLAZADO') || t.startsWith('CANCELADO'))

/**
 * Pedidos confirmados de Shopify que todavía no tienen venta en Voltra OS (todavía no se despacharon).
 * `pedidos`: filas de shopify_pedidos { nombre, total, estado_confirmacion, es_borrador, tags, cancelado, test, line_items }.
 * `refsConVenta`: Set de n_referencia con venta (cualquier fecha, sin papelera).
 */
export function pedidosSinVenta(pedidos, refsConVenta) {
  const con = refsConVenta instanceof Set ? refsConVenta : new Set(refsConVenta || [])
  return (pedidos || []).filter(p => {
    const ref = refVoltraDe(p?.nombre)
    if (!ref || con.has(ref)) return false
    if (p.es_borrador || p.cancelado || p.test) return false
    if (String(p.estado_confirmacion || '') !== 'confirmado') return false
    if (fuera(p.tags)) return false
    return Number(p.total) > 0
  }).map(p => ({ ...p, ref: refVoltraDe(p.nombre) }))
}

/** Costo de producto de un pedido por sus líneas actuales (cantidad actual; una línea quitada al editar no cuenta). */
export function costoDeLineas(lineItems, costoPorFamilia) {
  return (Array.isArray(lineItems) ? lineItems : []).reduce((s, li) => {
    const cant = Number(li?.current_quantity ?? li?.quantity ?? 1)
    if (!(cant > 0)) return s
    const fam = familiaProducto(li?.title || li?.name || '')
    return s + (fam && costoPorFamilia?.[fam] ? costoPorFamilia[fam] * cant : 0)
  }, 0)
}

/** { familia: costo_unit } con los productos activos (el más caro de cada familia, para no subestimar). */
export function costosPorFamilia(productos) {
  const out = {}
  for (const p of productos || []) {
    const fam = familiaProducto(p?.nombre)
    const c = Number(p?.costo_unit) || 0
    if (fam && c > (out[fam] || 0)) out[fam] = c
  }
  return out
}

/**
 * Resumen de lo que falta entregar.
 * `ventasPendientes`: líneas de `ventas` del mes sin resolver (ni entregadas, ni devueltas, ni canceladas).
 * `sinVenta`: salida de pedidosSinVenta. `fletePromedio`: flete por pedido para los que no tienen venta (todavía sin courier).
 * `tasa`: tasa de entrega histórica (0-1). `utilidadFirme`: la utilidad firme del mes, ya con Meta y fijos restados.
 */
export function resumenPorEntregar({ ventasPendientes = [], sinVenta = [], costoPorFamilia = {}, fletePromedio = 0, tasa = 0, utilidadFirme = 0 }) {
  const refsPend = new Set(ventasPendientes.map(v => v.n_referencia || v.ref).filter(Boolean))
  const facVentas = ventasPendientes.reduce((s, v) => s + (Number(v.total) || 0), 0)
  const costoVentas = ventasPendientes.reduce((s, v) => s + (Number(v.costo_prod) || 0), 0)
  const fleteVentas = ventasPendientes.reduce((s, v) => s + (Number(v.costo_envio) || 0), 0)
  const facSin = sinVenta.reduce((s, p) => s + (Number(p.total) || 0), 0)
  const costoSin = sinVenta.reduce((s, p) => s + costoDeLineas(p.line_items, costoPorFamilia), 0)
  const fleteSin = sinVenta.length * (Number(fletePromedio) || 0)
  const facturacion = facVentas + facSin
  const costoProd = costoVentas + costoSin
  const flete = fleteVentas + fleteSin
  const t = Math.min(1, Math.max(0, Number(tasa) || 0))
  const aporteEsperado = t * (facturacion - costoProd) - flete
  return {
    n: refsPend.size + sinVenta.length,
    nVentas: refsPend.size,
    nSinVenta: sinVenta.length,
    facturacion, costoProd, flete, tasa: t,
    aporteEsperado,
    utilidadEsperada: (Number(utilidadFirme) || 0) + aporteEsperado,
    // IVA (10%) que ya viene adentro de lo que se cobra: informativo, no se resta (ni en la firme ni en la esperada).
    ivaIncluido: Math.round(t * facturacion / 11),
  }
}
