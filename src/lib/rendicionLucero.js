// src/lib/rendicionLucero.js
// ═══════════════════════════════════════════════════════════
// RENDICIÓN DE LUCERO DEL ESTE
//
// El archivo de Lucero es MUY distinto al de PaP y bastante mejor: un mismo
// archivo trae la confirmación de entrega, la tarifa REAL que te cobraron y lo
// que te van a depositar. Estructura:
//
//   fila 1: "Resumen de lote"
//   fila 2: Lote | 419 | Empresa | Facial Wellness | Fecha | 31/07/2026 | Estado | pendiente
//   fila 3: Bruto | 196000 | Tarifas | 60000 | Multas | 0 | TotalPago | 136000
//   fila 4: GeneradoEn | 31/07/2026 08:37
//   fila 6: ItemID | EnvioID | Código operación | Cliente recibe | EstadoFinal |
//           Ciudad | Item | Cantidad | Tarifa | TotalCobrar | PagoCliente
//   fila 7+: los datos
//
// El encabezado NO está en la primera fila, así que no se puede leer con
// sheet_to_json normal: hay que buscar dónde arranca la tabla.
//
// IMPORTANTE: los paquetes de Lucero NO existen en la tabla `entregas` (esa la
// llena solo el importador de PaP). Por eso este archivo no solo concilia:
// CREA los registros de entrega que faltan.
// ═══════════════════════════════════════════════════════════

import { esImporteCorrupto } from './estadosPaP'
import { normalizarRef, esRefVoltra } from './referencias'

// Normaliza texto de encabezado: sin tildes, minúscula, sin espacios extra.
const normHeader = (s) => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/\s+/g, ' ').trim()

// Clave de guía DETERMINÍSTICA a partir de la referencia propia (no del EnvioID
// de Lucero, que no se conoce hasta que ellos procesan el envío). Usar la MISMA
// función tanto al crear el placeholder en Despacho como al conciliar la
// rendición es lo que hace que las dos escrituras caigan en la MISMA fila de
// `entregas` (mismo nro_guia_pap = mismo onConflict), en vez de crear una
// fila fantasma en el despacho y otra distinta al rendir.
export function guiaLucero(ref) {
  return `L-${refDesdeCodigoLucero(ref)}`
}

// Registro que se crea EN EL MOMENTO DEL DESPACHO, antes de saber nada de
// Lucero. Dispatch-time record, "Amazon style": el envío existe para el
// sistema desde que sale, no recién cuando alguien te paga por él.
//   venta: { n_referencia, total, ciudad, producto_nombre, cantidad, fecha, costo_envio }
export function placeholderEntregaLucero(venta) {
  const ref = refDesdeCodigoLucero(venta.n_referencia)
  return {
    nro_guia_pap: guiaLucero(ref),
    n_referencia: ref,
    tienda: esRefVoltra(ref) ? 'voltra' : 'fw',
    estado_pap: '',
    categoria: 'en_proceso',
    motivo: '',
    importe: venta.total || 0,
    cobrado: 0,
    // Tarifa ESTIMADA (la misma que se congeló en la venta al despachar). Se
    // sobreescribe con la real en cuanto llega la rendición.
    costo_envio: venta.costo_envio || 0,
    fecha_ingreso: venta.fecha || null,
    fecha_entrega: null,
    dias_entrega: null,
    rendido: false,
    fecha_rendido: null,
    dias_rendicion: null,
    mensajero: '',
    ciudad: venta.ciudad || '',
    producto: venta.producto_nombre || '',
    mes: (venta.fecha || '').slice(0, 7),
    transportadora: 'lucero',
  }
}

// Referencia normalizada: saca el prefijo FW- que le mandamos a Lucero, para
// poder cruzar con la venta, que guarda el número pelado.
export function refDesdeCodigoLucero(codigo) {
  if (codigo == null) return ''
  return normalizarRef(codigo)
}

const num = (v) => {
  if (typeof v === 'number') return Math.round(v)
  const n = parseInt(String(v ?? '').replace(/[^\d-]/g, ''), 10)
  return Number.isFinite(n) ? n : 0
}

// Monto de plata, con el mismo tope de sanidad que el resto del sistema.
// Lucero manda valores basura: se vio una multa con 2.147.483.647 (el máximo
// de un entero de 32 bits, o sea un dato sin inicializar de su sistema). Si
// eso llega a Postgres, rechaza el lote ENTERO y no entra ni una rendición.
// Basura → 0: acá no hay estimación previa que preservar, y un 0 visible se
// corrige a mano; un lote que no entra no se ve.
const montoSano = (v) => {
  const n = num(v)
  return esImporteCorrupto(n) ? 0 : n
}

// Fecha de Lucero: "31/07/2026 08:37" o "31/07/2026" → ISO 'YYYY-MM-DD'
export function fechaLucero(v) {
  if (!v) return null
  if (v instanceof Date && !isNaN(v)) return v.toISOString().split('T')[0]
  const s = String(v).trim()
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return iso ? iso[0] : null
}

// ¿Estas filas son una rendición de Lucero? Se detecta por la tabla de detalle,
// que es lo único que no puede faltar.
export function esRendicionLucero(rowsRaw) {
  return (rowsRaw || []).some(fila =>
    (fila || []).some(c => normHeader(c) === 'codigo operacion') &&
    (fila || []).some(c => normHeader(c) === 'pagocliente')
  )
}

// Lee los pares etiqueta/valor del bloque de resumen (filas antes de la tabla).
function leerResumen(rowsRaw, filaTabla) {
  const res = {}
  for (let i = 0; i < filaTabla; i++) {
    const fila = rowsRaw[i] || []
    for (let j = 0; j < fila.length - 1; j++) {
      const k = normHeader(fila[j])
      if (!k) continue
      const v = fila[j + 1]
      if (v === '' || v == null) continue
      if (!(k in res)) res[k] = v
    }
  }
  return res
}

// Parsea el archivo completo.
// rowsRaw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' })
export function parsearRendicionLucero(rowsRaw) {
  const filas = rowsRaw || []
  const filaTabla = filas.findIndex(f =>
    (f || []).some(c => normHeader(c) === 'codigo operacion'))
  if (filaTabla < 0) throw new Error('No se encontró la tabla de detalle (falta la columna "Código operación")')

  const headers = (filas[filaTabla] || []).map(normHeader)
  const col = (nombre) => headers.indexOf(nombre)
  const iCodigo = col('codigo operacion')
  // 10-12: el formato nuevo de Lucero trae "ID" (= número de guía) en lugar de ItemID + EnvioID.
  const iEnvio  = col('envioid') >= 0 ? col('envioid') : col('id')
  const iItemId = col('itemid')
  const iCli    = col('cliente recibe')
  const iEstado = col('estadofinal')
  const iCiudad = col('ciudad')
  const iItem   = col('item')
  const iCant   = col('cantidad')
  const iTarifa = col('tarifa')
  const iCobrar = col('totalcobrar')
  const iPago   = col('pagocliente')
  const iFulfil = col('fulfillment')

  const resumen = leerResumen(filas, filaTabla)
  // 10-12: el formato nuevo no trae la fila "Lote | N": el número viene en el título ("Rendición lote #1788").
  if (resumen['lote'] == null) {
    for (let i = 0; i < filaTabla && resumen['lote'] == null; i++) {
      for (const c of (filas[i] || [])) {
        const m = /lote\s*#?\s*(\d+)/i.exec(String(c ?? ''))
        if (m) { resumen['lote'] = m[1]; break }
      }
    }
  }
  const estadoLote = String(resumen['estado'] ?? '').toLowerCase().trim()
  // El lote se considera COBRADO solo si Lucero dice que ya pagó. 'pendiente'
  // significa que la rendición está emitida pero la plata todavía no llegó.
  const pagado = /pagad|deposit|acredit|liquidad/.test(estadoLote)

  const items = []
  for (let i = filaTabla + 1; i < filas.length; i++) {
    const f = filas[i] || []
    const codigo = iCodigo >= 0 ? f[iCodigo] : ''
    if (codigo === '' || codigo == null) continue
    const estadoFinal = String((iEstado >= 0 ? f[iEstado] : '') ?? '').toLowerCase().trim()
    items.push({
      itemId: iItemId >= 0 ? f[iItemId] : null,
      envioId: iEnvio >= 0 ? String(f[iEnvio] ?? '').trim() : '',
      codigo: String(codigo).trim(),
      referencia: refDesdeCodigoLucero(codigo),
      cliente: iCli >= 0 ? String(f[iCli] ?? '').trim() : '',
      estadoFinal,
      ciudad: iCiudad >= 0 ? String(f[iCiudad] ?? '').trim() : '',
      producto: iItem >= 0 ? String(f[iItem] ?? '').trim() : '',
      cantidad: iCant >= 0 ? (num(f[iCant]) || 1) : 1,
      tarifa: iTarifa >= 0 ? montoSano(f[iTarifa]) : 0,          // flete REAL que cobró Lucero
      totalCobrar: iCobrar >= 0 ? montoSano(f[iCobrar]) : 0,      // lo que pagó el cliente
      pagoCliente: iPago >= 0 ? montoSano(f[iPago]) : 0,          // lo que te deposita Lucero
      fulfillment: iFulfil >= 0 ? montoSano(f[iFulfil]) : 0,      // 10-12: cargo de depósito/armado (formato nuevo)
    })
  }

  return {
    lote: String(resumen['lote'] ?? '').trim(),
    empresa: String(resumen['empresa'] ?? '').trim(),
    fecha: fechaLucero(resumen['fecha']),
    generadoEn: fechaLucero(resumen['generadoen']),
    estadoLote: estadoLote || 'pendiente',
    pagado,
    // 10-12: null = la cabecera NO trae ese total (formato nuevo sin "Bruto"). No es lo mismo que 0:
    // con 0 se comparaba contra la suma del detalle y daba un falso "no cuadra".
    bruto: 'bruto' in resumen ? num(resumen['bruto']) : null,
    tarifas: num(resumen['tarifas']),
    multas: num(resumen['multas']),
    fulfillment: 'fulfillment' in resumen ? num(resumen['fulfillment']) : null,
    totalPago: num(resumen['totalpago']),
    items,
  }
}

// Mapea el estado final de Lucero a las categorías internas del sistema.
// Contraparte de la categoriaLucero() de exportLucero.js — ver la nota de allá.
// Esta lee el archivo de RENDICIÓN, que es el cierre: acá 'fallido' ya no se
// reintenta, es una devolución. Por eso las dos difieren y está bien.
export function categoriaLucero(estadoFinal) {
  const e = String(estadoFinal || '').toLowerCase()
  if (e.includes('entregado')) return 'entregado'
  if (e.includes('devuelt') || e.includes('fallid') || e.includes('cancelad') || e.includes('rechaz')) return 'devuelto'
  if (e.includes('borrador') || e.includes('cargado')) return 'no_despachado'
  return 'en_proceso'
}

// Convierte la rendición en registros para la tabla `entregas`.
// Usa el MISMO esquema que el importador de PaP para que todo el resto del
// sistema (reportes, ganancia, tasa de entrega) los lea sin cambios.
//
// CLAVE: se usa `guiaLucero(referencia)`, la MISMA función que arma el
// placeholder en Despacho. Así el upsert (onConflict: nro_guia_pap) actualiza
// la fila que ya existía desde el despacho, en vez de crear una duplicada.
//
// rendido = true SIEMPRE: confirmado que la plata cae al banco ~30 min después
// de que aparece este archivo. Es un lag irrelevante frente a los 7-20 días de
// PaP, así que no se modela un estado "pendiente" intermedio — el archivo ES
// el evento de cobro.
//
// OJO campos que se OMITEN a propósito (fecha_ingreso, mensajero...): si el
// placeholder del despacho ya los tenía, un upsert de Supabase con esos campos
// ausentes del objeto los deja como estaban. Si se incluyeran en null, los
// borrarían.
export function rendicionLuceroAEntregas(parsed) {
  const { items, fecha } = parsed
  return (items || []).map(it => {
    const cat = categoriaLucero(it.estadoFinal)
    return {
      nro_guia_pap: guiaLucero(it.referencia),
      n_referencia: it.referencia,
      tienda: esRefVoltra(it.referencia) ? 'voltra' : 'fw',
      estado_pap: it.estadoFinal,
      categoria: cat,
      // 16-11: sin `motivo`. La rendición no trae motivo y mandaba '' → borraba el que había puesto el export
      // (#1054, #1155). Sin la clave, el upsert conserva el motivo guardado.
      // Bruto REAL cobrado al cliente (dato de Lucero, pisa la estimación del despacho).
      importe: it.totalCobrar,
      cobrado: cat === 'entregado' ? it.totalCobrar : 0,
      // Tarifa REAL de Lucero para esa ciudad — pisa la estimación del despacho.
      costo_envio: it.tarifa,
      // NETO que efectivamente cae al banco (bruto − tarifa − multa de ESE item).
      // Es el número que hay que mirar para saber cuánta plata real tenés, no
      // el bruto — eso es justo lo que pediste.
      neto_depositado: it.pagoCliente,
      // ID interno de Lucero, guardado solo para referencia/auditoría — NO se
      // usa como clave de cruce (eso lo hace guiaLucero con la referencia).
      // 10-12: sin número de guía en el archivo, la clave no va: mandar null borraba la guía guardada.
      ...(it.envioId ? { guia_transportadora: it.envioId } : {}),
      // Mejor proxy disponible (Lucero no manda fecha de entrega separada), solo para entregados. 02-12: si la fila ya tenía
      // fecha de entrega, conservarFechaEntrega la saca del upsert y no se pisa (VT-1256 pasó del 19-11 al 27-11).
      fecha_entrega: cat === 'entregado' ? fecha : null,
      rendido: true,              // ver nota arriba: el archivo mismo es el evento de cobro
      fecha_rendido: fecha,
      ciudad: it.ciudad,
      producto: it.producto,
      transportadora: 'lucero',
      mes: (fecha || '').slice(0, 7),
    }
  })
}

// Resumen para mostrar antes de guardar (que el usuario vea qué va a pasar).
export function resumenRendicionLucero(parsed) {
  const items = parsed.items || []
  const porCat = {}
  items.forEach(it => {
    const c = categoriaLucero(it.estadoFinal)
    porCat[c] = (porCat[c] || 0) + 1
  })
  // OJO con qué se compara contra qué — cada total de la cabecera tiene un
  // alcance distinto, y confundirlos genera falsos "no cuadra":
  //
  //   Bruto     = solo lo COBRADO, o sea los ENTREGADOS. Un devuelto trae su
  //               TotalCobrar (el valor del pedido) pero nunca se cobró, así
  //               que no entra. Sumar todo daba una diferencia igual al monto
  //               de las devoluciones.
  //   Tarifas   = TODOS los ítems, incluidos los devueltos: Lucero cobra el
  //               flete de ida aunque el paquete vuelva.
  //   TotalPago = TODOS los ítems. Los prepagos y devueltos suman NEGATIVO
  //               (te descuentan el flete de lo que te depositan).
  const sumaTarifas = items.reduce((s, i) => s + i.tarifa, 0)
  const sumaCobrar = items
    .filter(i => categoriaLucero(i.estadoFinal) === 'entregado')
    .reduce((s, i) => s + i.totalCobrar, 0)
  const sumaPago = items.reduce((s, i) => s + i.pagoCliente, 0)
  // Valor de lo devuelto: no entra en el bruto, pero sirve para mostrarlo.
  const montoDevuelto = items
    .filter(i => categoriaLucero(i.estadoFinal) === 'devuelto')
    .reduce((s, i) => s + i.totalCobrar, 0)
  // Chequeo de integridad contra el encabezado del propio archivo.
  // Se guarda el DETALLE de cada diferencia, no solo un sí/no: cuando un lote
  // no cuadra hay que poder decir exactamente qué campo y por cuánto, para
  // reclamárselo a Lucero con el número en la mano.
  const comparar = (etiqueta, cabecera, calculado) => ({
    etiqueta, cabecera, calculado,
    diferencia: (cabecera || 0) - (calculado || 0),
    ok: (cabecera || 0) === (calculado || 0),
  })
  const sumaFulfillment = items.reduce((s, i) => s + (i.fulfillment || 0), 0)
  // 10-12: solo se compara lo que la cabecera trae (el formato nuevo no tiene "Bruto").
  const detalle = [
    parsed.bruto == null ? null : comparar('Bruto cobrado', parsed.bruto, sumaCobrar),
    comparar('Tarifas', parsed.tarifas, sumaTarifas),
    parsed.fulfillment == null ? null : comparar('Fulfillment', parsed.fulfillment, sumaFulfillment),
    comparar('Total a depositar', parsed.totalPago, sumaPago),
  ].filter(Boolean)
  const okDe = (et) => (detalle.find(d => d.etiqueta === et) || { ok: true }).ok
  const cuadra = {
    bruto: okDe('Bruto cobrado'), tarifas: okDe('Tarifas'), totalPago: okDe('Total a depositar'),
  }
  const diferencias = detalle.filter(d => !d.ok)
  return {
    cantidad: items.length,
    porCat,
    sumaTarifas, sumaCobrar, sumaPago, sumaFulfillment,
    brutoEnCabecera: parsed.bruto != null,
    cuadra, detalle, diferencias, montoDevuelto,
    todoCuadra: diferencias.length === 0,
  }
}

// ═══════════════════════════════════════════════════════════
// 16-11 · PROTECCIÓN DE FILAS YA RENDIDAS (paquete d)
// La misma fila de Lucero tiene dos fuentes: la rendición (cierre contable, lo que Lucero depositó) y el export
// de seguimiento (monto de la guía). Ganaba la última que se subía: una rendición con ₲0 a cobrar y neto −tarifa
// quedaba pisada por el export con el total de la guía. La base tiene un trigger (migración
// 20261116000001_entregas_proteccion) que conserva la plata; esto hace lo mismo en la web ANTES de guardar, para
// poder MOSTRAR la diferencia en vez de pisar en silencio.
// ═══════════════════════════════════════════════════════════

// Lo que cada pantalla manda en `fuente_ultima`. El trigger solo mira 'export_lucero' y 'rendicion_lucero'.
export const FUENTES = {
  EXPORT_LUCERO: 'export_lucero',
  RENDICION_LUCERO: 'rendicion_lucero',
  EXCEL_PAP: 'excel_pap',
  MANUAL: 'manual',
}

// Plata y fechas que manda la rendición. Misma lista que el trigger.
export const CAMPOS_PLATA = [
  'importe', 'cobrado', 'neto_depositado', 'costo_envio',
  'fecha_entrega', 'dias_entrega', 'rendido', 'fecha_rendido', 'dias_rendicion',
]

// Columnas que hay que leer de la fila guardada para decidir (las 2 últimas existen desde la migración del 16-11).
export const COLS_PREVIO_PROTECCION = ['nro_guia_pap', 'categoria', ...CAMPOS_PLATA, 'fuente_plata', 'corregido_manual']

// ¿La plata de esta fila ya no la puede pisar el export? Corregida a mano, o rendida por la rendición de Lucero.
export function filaProtegida(prev) {
  if (!prev) return false
  if (prev.corregido_manual === true) return true
  return prev.fuente_plata === FUENTES.RENDICION_LUCERO && prev.rendido === true
}

// Compara sin que "−40000" (numeric de Postgres) y -40000 o '2026-11-13' y '2026-11-13T00:00' parezcan distintos.
const valorComparable = (v) => {
  if (v == null || v === '') return null
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v
  const s = String(v).trim()
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  return s.slice(0, 10)
}

// Para cada fila del export que cae sobre una fila protegida: pone en el registro los valores GUARDADOS (no borra
// la clave: en un upsert de varias filas una clave ausente se escribe NULL) y junta la diferencia para mostrarla.
// Modifica `regs` en el lugar. Devuelve [{ nro_guia_pap, n_referencia, por: 'rendicion'|'manual', cambios: [{campo, archivo, guardado}] }].
export function protegerRendidas(regs, previoPorGuia) {
  const diferencias = []
  for (const r of regs || []) {
    const prev = previoPorGuia?.get(String(r.nro_guia_pap))
    if (!filaProtegida(prev)) continue
    const cambios = []
    for (const campo of CAMPOS_PLATA) {
      if (!(campo in r)) continue
      if (valorComparable(r[campo]) !== valorComparable(prev[campo])) {
        cambios.push({ campo, archivo: r[campo] ?? null, guardado: prev[campo] ?? null })
      }
      r[campo] = prev[campo] ?? null
    }
    if (cambios.length) {
      diferencias.push({
        nro_guia_pap: r.nro_guia_pap,
        n_referencia: r.n_referencia || prev.n_referencia || r.nro_guia_pap,
        por: prev.corregido_manual === true ? 'manual' : 'rendicion',
        cambios,
      })
    }
  }
  return diferencias
}

// Agrega la fuente a cada registro (después de soloColumnasEntregas, que la sacaría).
export function conFuente(regs, fuente) {
  return (regs || []).map(r => ({ ...r, fuente_ultima: fuente }))
}

// Lotes para upsert donde TODAS las filas tienen las mismas claves. supabase-js arma `columns` con la unión de las
// claves del lote y la clave que falta en una fila se escribe NULL: así quedaron 22 filas de Lucero con rendido y
// costo_envio NULL (el export omite esas claves cuando no hay dato, justamente para no pisarlas).
export function lotesUniformes(regs, tam = 100) {
  const grupos = new Map()
  for (const r of regs || []) {
    const firma = Object.keys(r).sort().join(',')
    if (!grupos.has(firma)) grupos.set(firma, [])
    grupos.get(firma).push(r)
  }
  const lotes = []
  for (const g of grupos.values()) for (let i = 0; i < g.length; i += tam) lotes.push(g.slice(i, i + tam))
  return lotes
}

// id_externo del rastro de una carga de rendición en eventos_crudos (fuente 'courier'). Prefijo propio: post-entrega
// lee 'lucero:%' esperando filas del export, y la rendición tiene otra forma.
export async function idEventoRendicion(cuerpo) {
  const bytes = new TextEncoder().encode(JSON.stringify(cuerpo))
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return 'rendicion_lucero:' + Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('')
}

// 02-12 (administración): la rendición pisaba entregas.fecha_entrega con la fecha de la rendición (las 13 guías del lote
// del 27-11). Si la fila ya tenía fecha de entrega, se omite la clave: el upsert conserva la guardada.
export function conservarFechaEntrega(registros, fechaPorGuia) {
  const f = fechaPorGuia || {}
  return (registros || []).map(r => {
    if (!r || !f[r.nro_guia_pap]) return r
    const o = { ...r }
    delete o.fecha_entrega
    delete o.dias_entrega
    return o
  })
}

// ═══════════════════════════════════════════════════════════
// 10-12 · FECHA DEL LOTE IMPOSIBLE
// Lucero mandó el lote #1802 con fecha 04-11 cuando sus entregas eran del 27 al 30-11 (y el lote anterior, #1788,
// era del 04-12). Esa fecha iba a fecha_rendido y ponía en noviembre plata depositada en diciembre. Un lote no
// puede rendirse antes de su última entrega: si pasa, se usa la fecha del nombre del archivo
// (rendicion_..._AAAAMMDD_HHMMSS.xlsx) o, si no hay, la última entrega; y se avisa en pantalla.
// ═══════════════════════════════════════════════════════════
export function fechaDesdeNombreArchivo(nombre) {
  const m = /_(\d{4})(\d{2})(\d{2})_\d{6}/.exec(String(nombre || ''))
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null
}

export function corregirFechaLote(lote, fechaEntregaPorGuia = {}, fechaArchivo = null) {
  const entregas = (lote.items || [])
    .map(it => fechaEntregaPorGuia[guiaLucero(it.referencia)])
    .filter(Boolean).map(f => String(f).slice(0, 10)).sort()
  const ultimaEntrega = entregas.length ? entregas[entregas.length - 1] : null
  const sinFecha = !lote.fecha
  const imposible = !!(lote.fecha && ultimaEntrega && lote.fecha < ultimaEntrega)
  if (!sinFecha && !imposible) return lote
  const nueva = (fechaArchivo && (!ultimaEntrega || fechaArchivo >= ultimaEntrega)) ? fechaArchivo : ultimaEntrega
  if (!nueva) return lote
  return { ...lote, fecha: nueva, fechaOriginal: lote.fecha || null, fechaCorregida: true, ultimaEntrega }
}
