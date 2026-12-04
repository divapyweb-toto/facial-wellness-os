// 30-11 (Enrique): la guía tiene que decir el contenido claro, por producto y con la cantidad total:
// "Inhalador nasal de menta: 3 unidades + Parches bucales: 1 paquete (30 u)". Antes salía una línea por cada
// renglón del pedido con la cantidad repetida ("Inhalador de menta (2 unidades) x2 + Inhalador de menta (1 unidad) x1")
// y el nombre viejo del catálogo ("Limpiador de Lengua Facial Wellness").
import { familiaProducto } from './recompra.js'

// Nombre en la guía y cómo se cuenta cada familia (singular, plural).
const FAMILIAS = {
  inhalador: { nombre: 'Inhalador nasal de menta', uno: 'unidad', varios: 'unidades' },
  lengua: { nombre: 'Raspador de lengua', uno: 'unidad', varios: 'unidades' },
  parche: { nombre: 'Parches bucales', uno: 'paquete (30 u)', varios: 'paquetes (30 u c/u)' },
  nasal: { nombre: 'Tiras nasales', uno: 'paquete (30 u)', varios: 'paquetes (30 u c/u)' },
  jaw: { nombre: 'JawFlex Pro (ejercitador de mandíbula)', uno: 'par', varios: 'pares' },
  botella: { nombre: 'Botella Flexible', uno: 'unidad', varios: 'unidades' },
  kit: { nombre: 'Kit Deporte (botella + tiras nasales)', uno: 'kit', varios: 'kits' },
  gudair: { nombre: 'Pack Gudair (tiras + parches)', uno: 'pack', varios: 'packs' },
  // 02-12: el Bebird que vende Voltra es el EarSight Plus (Shopify 15531098341459), no el Pro de Facial Wellness.
  bebird: { nombre: 'Bebird EarSight Plus (limpiador de oídos con cámara)', uno: 'unidad', varios: 'unidades' },
}

const cantidadDe = (c) => {
  const n = parseInt(c)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** Renglones del paquete, sumados por producto y en el orden en que aparecen: [{ producto, cantidad, unidad }].
 *  04-12: con `regaloInhalador` (etiqueta REGALO_INHALADOR del pedido) se suma "Inhalador de Menta (regalo): 1 unidad". */
export function renglonesPaquete(items, opciones = {}) {
  const orden = []
  const porClave = new Map()
  for (const it of items || []) {
    const fam = familiaProducto(it?.producto_nombre)
    const clave = fam || String(it?.producto_nombre || 'Producto').trim()
    if (!porClave.has(clave)) { porClave.set(clave, { fam, nombre: clave, cantidad: 0 }); orden.push(clave) }
    porClave.get(clave).cantidad += cantidadDe(it?.cantidad)
  }
  const renglones = orden.map((k) => {
    const r = porClave.get(k)
    const f = r.fam ? FAMILIAS[r.fam] : null
    const unidad = f ? (r.cantidad === 1 ? f.uno : f.varios) : (r.cantidad === 1 ? 'unidad' : 'unidades')
    return { producto: f ? f.nombre : r.nombre, cantidad: r.cantidad, unidad }
  })
  const regalo = opciones.regaloInhalador ?? (items || []).some(it => it?.regaloInhalador)
  if (regalo) renglones.push({ producto: 'Inhalador de Menta (regalo)', cantidad: 1, unidad: 'unidad' })
  return renglones
}

/** "Inhalador nasal de menta: 3 unidades + Parches bucales: 1 paquete (30 u)". */
export function contenidoPaquete(items, opciones = {}) {
  return renglonesPaquete(items, opciones).map((r) => `${r.producto}: ${r.cantidad} ${r.unidad}`).join(' + ')
}

const COORDS = '(-?\\d{1,2}\\.\\d{3,})\\s*,\\s*(-?\\d{1,3}\\.\\d{3,})'

/**
 * Dirección para la guía: el texto sin links ni coordenadas sueltas, y UN solo link corto al mapa.
 * Si hay "Pin:" (la ubicación que mandó el cliente) manda ese; si no, el primer link o par de coordenadas.
 * VT-1329 traía dos links y un "Pin:" pegados: en la guía salía un número suelto y dos links cortados.
 */
export function direccionGuia(direccion) {
  const crudo = String(direccion || '')
  const par = crudo.match(new RegExp('pin\\s*:\\s*' + COORDS, 'i'))
    || crudo.match(new RegExp('[?&](?:q|query|ll)=' + COORDS, 'i'))
    || crudo.match(new RegExp(COORDS))
  const corto = (v) => String(Number(Number(v).toFixed(6)))
  const mapa = par ? `maps.google.com/?q=${corto(par[1])},${corto(par[2])}` : null
  let texto = crudo
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(new RegExp('pin\\s*:\\s*' + COORDS, 'gi'), ' ')
    .replace(new RegExp(COORDS, 'g'), ' ')
    .replace(/\b(mapa|pin)\s*:/gi, ' ')
    .replace(/pin de ubicaci[oó]n/gi, ' ')
    .replace(/\s+([.,;])/g, '$1')
    .replace(/([.,;])(\s*[.,;])+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s.,;:-]+|[\s,;:-]+$/g, '')
  if (!texto || /^[.]+$/.test(texto)) texto = mapa ? 'Ubicación por pin (ver mapa)' : ''
  return { texto, mapa }
}
