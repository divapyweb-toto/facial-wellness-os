// src/pages/despacho/DespachoPagina.jsx
import { useState, useRef, useMemo, useEffect } from 'react'
import { limpiarTel, refVoltra, normalizarRef } from '../../lib/referencias'
import { esPedidoImportable, filasCsvDesdePedidoShopify, esPagoAnticipado, esRetiroConfirmado, METODO_ENVIO_RETIRO, ENVIO_YA_SALIO, envioEntregado, mapaReemplazos, reemplazosVinculados } from '../../lib/pedidosVoltra'
import { getTienda } from '../../lib/tienda'
import * as XLSX from 'xlsx'
import { Document, Packer, Paragraph, TextRun, AlignmentType, PageBreak, ImageRun, BorderStyle, Table, TableRow, TableCell, WidthType, convertMillimetersToTwip } from 'docx'
import { generarBarcodePNG, codigoPedido } from '../../lib/barcode'
import ModalSalida, { refsEnCourier, pendienteDeSalir } from './ModalSalida'
import { supabase, formatGs } from '../../lib/supabase'
import { categorizarPaP as categoriaPaP, importeSano, esImporteCorrupto, cantidadSana, esCantidadCorrupta } from '../../lib/estadosPaP'
import { costoFleteActual } from '../../lib/flete'
import { getEnvioCliente } from '../../lib/config'
import { tieneCobranzaPaP, zonaPaP } from '../../lib/cobranzaPaP'
import { sugerirTransportadora, ciudadParaPlanillaLucero, labelTransportadora, tarifaDe, tarifaDetalle, transportadorasDisponibles, transportadoraForzada, ciudadesConocidas, coberturaCiudad, TRANSPORTADORAS, hoyParaguay } from '../../lib/transportadoras'
import { leerProgramacion, estadoProgramacion, programacionDesdeShopify } from '../../lib/entregaProgramada'
import { placeholderEntregaLucero, guiaLucero } from '../../lib/rendicionLucero'
import { familiaProducto } from '../../lib/recompra'
import { notaArmado } from '../../lib/armado'
import { contenidoPaquete, direccionGuia, renglonesPaquete } from '../../lib/guia'
import { precioSugerido } from '../../lib/pedidos'
import { fetchAll, fetchAllSafe } from '../../lib/fetchAll'
import { construirHistorialClientes, evaluarRiesgo, motivoRiesgo, normalizarTel } from '../../lib/riesgoCliente'
import { construirHistorialCiudades, evaluarCiudad } from '../../lib/riesgoCiudad'
import { useToast } from '../../lib/toast'
import { prepararEnShopify } from '../../lib/prepararShopify'
import { esPrioridad, ordenarGuias, ordenarPorPrioridad, pagadoPorTags, tienePrioridad } from './prioridad'
import { asegurarTarifasCourier, sugerirCourier } from '../../lib/tarifasCourier'
import { elegirCiudad } from '../../lib/ciudadPedido'
// 29-10 (Enrique: "si no da para despachar es mejor que no se muestre"): la regla "sale hoy / no sale hoy" es UNA sola,
// la misma que usa la lista de despacho de Telegram (supabase/functions/_shared/sale_hoy.js).
import { decidirSalida, direccionUtilizable, esCancelado, esConfirmado } from '../../../supabase/functions/_shared/sale_hoy.js'
import SugerenciaCosto from './SugerenciaCosto'
import LineaMotor from './LineaMotor'
// 21-10: motor de courier (ganancia esperada). Detrás del interruptor config 'motor_courier': apagado = solo sugiere.
import {
  asegurarMotorConfig, motorActivo, decisionGuardada, limpiarCacheMotor, paramsMotorDePedido, paramsMotorDeVenta,
  infoPorReferencia, pedirDecisiones, aplicarMotorAPedido, filasCambioDePedidos, registrarCambiosCourier, resumenPedidosParados, insertarTolerante,
  confirmacionCambioManual, estadoDecision,
} from '../../lib/motorCourier'

// Helpers locales para el cruce ventas ⋈ entregas del historial de riesgo
const normRefRiesgo = (ref) => {
  if (!ref) return ''
  let r = String(ref).replace(/[#\s.\-/]/g, '').trim()
  if (/^\d+$/.test(r)) r = String(parseInt(r, 10))
  return r
}
import { hoyLocal } from '../../lib/fechas'
import {
  Upload, FileSpreadsheet, FileText, ShoppingBag, CheckCircle, X,
  Download, Eye, Search, AlertTriangle, Package, MapPin, TrendingUp, RefreshCw, Info, ScanLine, MessageSquare, Edit2,
} from 'lucide-react'

// ═══════════════════════════════════════════════════════════
// PARSER CSV ROBUSTO — maneja \r\n, comillas RFC 4180 y saltos
// de línea dentro de celdas (Note Attributes de Releasit COD)
// ═══════════════════════════════════════════════════════════
function parseCSVRobust(text) {
  const input = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rows = []
  let row = [], cell = '', q = false
  for (let i = 0; i < input.length; i++) {
    const c = input[i], n = input[i + 1]
    if (q) {
      if (c === '"' && n === '"') { cell += '"'; i++ }
      else if (c === '"') q = false
      else cell += c
    } else {
      if (c === '"') q = true
      else if (c === ',') { row.push(cell); cell = '' }
      else if (c === '\n') { row.push(cell); cell = ''; if (row.some(x => x.trim())) rows.push(row); row = [] }
      else cell += c
    }
  }
  if (cell || row.length) { row.push(cell); if (row.some(x => x.trim())) rows.push(row) }
  if (rows.length < 2) return []
  const headers = rows[0].map(h => h.trim())
  return rows.slice(1).map(vals => {
    const o = {}
    headers.forEach((h, i) => { o[h] = (vals[i] || '').trim() })
    return o
  }).filter(o => o['Name'] && o['Name'].startsWith('#'))
}

// ─── Extraer un dato del campo Note Attributes ───────────
function extraerNota(notas, clave) {
  if (!notas) return ''
  for (const linea of notas.split('\n')) {
    const l = linea.trim()
    // Se busca la clave solo ANTES de los dos puntos: 'origen: whatsapp' no es el dato 'whatsapp'.
    const i = l.indexOf(':')
    if (i >= 0 && l.slice(0, i).toLowerCase().includes(clave.toLowerCase())) return l.slice(i + 1).trim()
  }
  return ''
}


// ─── Clasificar estado Releasit ──────────────────────────
function clasificarEstado(tags, cancelledAt, financialStatus) {
  const t = (tags || '').toLowerCase()
  // 29-10: cancelado o anulado (cancelled_at, CANCELADO_*, voided, REEMPLAZADO_POR_) = misma regla que lista-despacho.
  // 10-10: ANTERIOR_AL_CORTE (venta mayorista ya entregada y cobrada antes del corte de facturación) también.
  if (esCancelado({ tags, cancelledAt, financialStatus })) return 'cancelado'
  // 09-10: retira en persona o le faltan datos de entrega → no va al courier aunque esté confirmado.
  if (t.includes('retiro_en_casa') || t.includes('faltan_datos')) return 'pending'
  if (t.includes('confirmado')) return 'confirmado'
  if (t.includes('ayuda') || t.includes('help')) return 'ayuda'
  if (t.includes('confirmation pending') || t.includes('pending')) return 'pending'
  return 'pending'
}

const ESTADO_CONFIG = {
  confirmado: { label: '✅ Confirmado', color: 'var(--green)', despachar: true },
  ayuda:      { label: '💬 Ayuda',      color: 'var(--purple)', despachar: true },
  pending:    { label: '⏳ Sin confirmar — no despachar', color: 'var(--yellow)', despachar: false },
  cancelado:  { label: '❌ Cancelado',  color: 'var(--red)',    despachar: false },
}

function getTipo(nombre) {
  const n = (nombre || '').toLowerCase()
  // 26-10: el Kit Deporte menciona botella y tiras: va primero (si no, la guía decía solo "Tiras nasales").
  if (familiaProducto(nombre) === 'inhalador') return 'Inhalador de menta' // 09-11: antes que tiras ("nasal")
  if (familiaProducto(nombre) === 'kit') return 'Kit Deporte'
  if (n.includes('gudair') || (n.includes('tira') && n.includes('parche'))) return 'Pack Gudair'
  if (n.includes('bebird')) return 'Bebird EarSight Plus' // 02-12: el de Voltra es el EarSight Plus · FIX bebird antes de lengua: "Limpiador de Oídos" contiene "limpiador"
  if (n.includes('tira') || n.includes('nasal') || n.includes('nose') || n.includes('strip')) return 'Tiras nasales'
  if (n.includes('raspador') || n.includes('lengua') || n.includes('limpiador') || n.includes('tongue') || n.includes('scraper')) return 'Raspador de lengua'
  if (n.includes('parche') || n.includes('bucal') || n.includes('mouth') || n.includes('tape')) return 'Parche Bucal'
  if (n.includes('jaw') || n.includes('mandíbula') || n.includes('mandibula') || n.includes('ejercitador')) return 'JawFlex Pro'
  if (n.includes('botella') || n.includes('flexible') || n.includes('bottle') || n.includes('flow')) return 'Botella Flexible'
  return nombre || 'Producto'
}

function getDesc(nombre, cantidad) {
  const n = (nombre || '').toLowerCase()
  const u = parseInt(cantidad) || 1
  if (familiaProducto(nombre) === 'inhalador') return `Inhalador de menta (${u} unidad${u > 1 ? 'es' : ''})` // 09-11
  if (familiaProducto(nombre) === 'kit') return `Kit Deporte: Botella Flexible + Tiras nasales (${u} kit${u > 1 ? 's' : ''})`
  if (n.includes('gudair') || (n.includes('tira') && n.includes('parche'))) return `Pack Gudair (${u} unidad${u > 1 ? 'es' : ''})`
  if (n.includes('bebird')) return 'Bebird EarSight Plus - Limpiador de oídos con cámara' // 02-12 · FIX bebird antes de lengua: "Limpiador de Oídos" contiene "limpiador"
  if (n.includes('tira') || n.includes('nasal') || n.includes('nose') || n.includes('strip')) return 'Tiras nasales (30 unidades)'
  if (n.includes('raspador') || n.includes('lengua') || n.includes('limpiador') || n.includes('tongue') || n.includes('scraper')) return 'Limpiador de Lengua Facial Wellness'
  if (n.includes('parche') || n.includes('bucal') || n.includes('mouth') || n.includes('tape')) return 'Parches bucales (30 unidades)'
  if (n.includes('jaw') || n.includes('mandíbula') || n.includes('mandibula') || n.includes('ejercitador')) return `Ejercitadores de Mandíbula - Pack ${u}x JawFlex Pro`
  if (n.includes('botella') || n.includes('flexible') || n.includes('bottle') || n.includes('flow')) return u > 1 ? `Botella Flexible Flow 500 x${u}` : 'Botella Flexible Flow 500 Negro'
  return `${nombre} (${u} unidad${u > 1 ? 'es' : ''})`
}

// ─── Agrupar filas del CSV por número de pedido ──────────
// Shopify exporta UNA FILA POR PRODUCTO: un pedido de 2 productos son 2 filas
// que comparten el mismo 'Name' (#2063). Solo la PRIMERA fila de ese grupo
// trae Nombre/Ciudad/Teléfono/Dirección/Total/Subtotal — las siguientes los
// dejan en blanco. Sin agrupar, el segundo producto queda como un pedido
// roto: sin ciudad, sin teléfono, sin total (ingreso $0), y su stock nunca
// se descuenta.
function agruparFilasPorReferencia(rows) {
  const grupos = new Map()
  const orden = []
  for (const row of rows) {
    const key = (row['Name'] || '').trim()
    if (!key) continue
    if (!grupos.has(key)) { grupos.set(key, []); orden.push(key) }
    grupos.get(key).push(row)
  }
  return orden.map(key => grupos.get(key))
}

// ─── Mapear un GRUPO de filas (mismo pedido) a uno o varios pedidos ──
// Devuelve UN PEDIDO POR PRODUCTO (mantiene el modelo "1 venta = 1 producto"
// que ya usa todo el resto del sistema — stock, COGS, ganancia por familia),
// pero con los datos de envío copiados a los dos, y el total repartido de
// forma proporcional entre los productos (no 100% al primero y $0 al segundo).
//
// El flete es UNA sola vez por paquete físico: solo la primera línea lo lleva
// en costo_envio; las demás van en 0 para no duplicar el costo al sumar.
function mapearGrupoAPedidos(grupoRows) {
  // Dato a nivel de PEDIDO (no de línea): el primer valor no vacío entre
  // todas las filas del grupo — Shopify los deja en blanco en las filas de
  // continuación de un pedido multi-producto.
  const primero = (campo) => {
    for (const row of grupoRows) {
      const v = row[campo]
      if (v != null && String(v).trim() !== '' && v !== '-') return v
    }
    return ''
  }
  const notas = primero('Note Attributes')
  const estado = clasificarEstado(primero('Tags'), primero('Cancelled at'), primero('Financial Status'))
  // 13-10: entrega programada (tag ENTREGA_PROGRAMADA + atributos, o tag viejo ENTREGAR_…). No frena el
  // despacho: sale el mismo día y el courier recibe "Entregar el viernes 16/10 antes de las 12".
  const hoyPy = hoyParaguay()
  const entregaProgramada = estadoProgramacion(
    leerProgramacion({ tags: primero('Tags'), notas, nota: primero('Notes'), hoy: hoyPy }), { hoy: hoyPy })
  // 09-10: el motivo a la vista, para no mandar al courier algo que no va (sigue contando como 'pending').
  const tagsTxt = String(primero('Tags') || '').toLowerCase()
  // 09-10: pago anticipado. Pagado en Shopify (botón "Verifiqué el pago" de Telegram o a mano) → sale como YA PAGADO.
  // Comprobante recibido pero sin verificar → no se despacha hasta verificarlo (ni cobro doble ni envío sin cobrar).
  // 12-10: también el tag PAGADO ("Recibido" del pago con prioridad) y PAGADO_QR → cobro 0.
  // 12-10 (auditoría): 'paid' suelto NO es prepago: en contra entrega Shopify marca 'paid' AL ENTREGAR
  // (VT-1007, VT-1014). Regla en esPagoAnticipado; los tags PAGADO / PAGADO_QR siguen valiendo.
  const pagadoShopify = esPagoAnticipado({ financial: primero('Financial Status'), fulfillment: primero('Fulfillment Status'), tags: primero('Tags') })
    || pagadoPorTags(primero('Tags'), '')
    // 10-10: mayorista a crédito con plazo: el courier NO cobra en la puerta (se cobra después).
    || tagsTxt.includes('credito')
  // 12-10: pagó por adelantado con prioridad → sale primero en la lista y en la cabecera / guías.
  const prioridad = tienePrioridad(primero('Tags'))
  const comprobanteSinVerificar = !pagadoShopify && tagsTxt.includes('pago_anticipado_comprobante')
  const cfg = estado === 'confirmado' && comprobanteSinVerificar
    ? { ...ESTADO_CONFIG.pending, label: '💳 Mandó comprobante: verificá el pago en el banco antes de despachar', color: 'var(--purple)' }
    : estado === 'pending' && tagsTxt.includes('retiro_en_casa')
    ? { ...ESTADO_CONFIG.pending, label: '🏠 Retira en persona — no despachar', color: 'var(--purple)' }
    : estado === 'pending' && tagsTxt.includes('faltan_datos')
      ? { ...ESTADO_CONFIG.pending, label: '📍 Faltan datos — no despachar' }
      : ESTADO_CONFIG[estado]
  const fecha = (primero('Created at') || '').split(' ')[0] || hoyLocal()
  // Voltra (Vendor = VOLTRA PARAGUAY): Shopify numera igual en cualquier tienda,
  // así que el #1003 de Voltra es 'VT-1003' y no puede chocar con el 1003 de FW.
  const esVoltra = /voltra/i.test(String(primero('Vendor') || ''))
  const tienda = esVoltra ? 'voltra' : 'fw'
  const origenWhatsApp = /ORIGEN_WHATSAPP/i.test(String(primero('Tags') || '')) || /whatsapp/i.test(String(extraerNota(notas, 'origen') || ''))
  const ref = esVoltra ? refVoltra(primero('Name')) : (primero('Name') || '').replace('#', '').trim()
  // 12-10: retira en persona y está confirmado → es venta, pero sin courier.
  const retiroConfirmado = esRetiroConfirmado(primero('Tags'), primero('Cancelled at'))
  const nombre = (extraerNota(notas, 'Nombre y apellido') || primero('Billing Name') || primero('Shipping Name') || '').replace(/\s*-\s*$/, '').trim()
  // 05-11 (#1205 "Central", #1150 "Casa"): lo que escribió el cliente solo si es una ciudad que algún courier conoce;
  // si no, el Shipping City de Shopify (que pedidos-trabados corrige con el pin).
  // CIUDAD_POR_PIN: pedidos-trabados ya corroboró la ciudad con el pin y la dejó en el Shipping City: manda esa.
  const ciudad = /(^|[\s,])ciudad_por_pin($|[\s,])/i.test(String(primero('Tags') || '')) && primero('Shipping City')
    ? String(primero('Shipping City')).trim()
    : elegirCiudad(extraerNota(notas, 'ciudad'), primero('Shipping City'))
  const departamento = extraerNota(notas, 'departamento') || ''
  // 15-10 (VT-1047): el CSV de Shopify trae la referencia y el link del mapa en
  // 'Shipping Address2'; antes se leía solo Address1 y al courier le llegaba
  // "Pin de ubicación" pelado. Se unen las dos (el botón ya las trae juntas).
  const a1 = String(primero('Shipping Address1') || '').trim()
  const a2 = String(primero('Shipping Address2') || '').trim()
  const dir = extraerNota(notas, 'Dirección principal') || (a2 && !a1.includes(a2) ? [a1, a2].filter(Boolean).join(', ') : a1)
  // 11-11 (VT-1226/1227): la referencia del bot viene en la nota del pedido (Notes) y en Address2, no en Note Attributes:
  // REFERENCIA de Lucero salía "N/A". Orden: atributo → nota → Address2 (si no es un link o un pin).
  const a2EsRef = a2 && !/https?:\/\/|maps\.|goo\.gl|\bpin\b|-\d{1,2}\.\d{3,}/i.test(a2)
  const refDir = extraerNota(notas, 'Referencia') || extraerNota(primero('Notes'), 'Referencia') || (a2EsRef ? a2 : '')
  const direccion = dir ? (refDir && !dir.includes(refDir) ? `${dir} (${refDir})` : dir) : refDir
  // El primer candidato que dé un número real (los pedidos del vendedor IA lo traen en Phone / Shipping Phone).
  const telefono = [extraerNota(notas, 'Teléfono'), extraerNota(notas, 'whatsapp'), primero('Phone'), primero('Shipping Phone'), primero('Billing Phone')]
    .map(limpiarTel).find(t => t.replace(/\D/g, '').length >= 9) || ''
  // Montos del CSV con tope de sanidad. Un valor imposible (archivo editado,
  // export corrupto) desbordaba el integer de Postgres y tumbaba el insert
  // ENTERO de las ventas — el mismo bug que trajo Lucero con una multa de
  // 2.147.483.647. Se guarda el crudo para poder avisarlo en pantalla.
  const totalCrudo = parseInt((primero('Total') || '0').replace(/[^0-9]/g, '')) || 0
  const subtotalCrudo = parseInt((primero('Subtotal') || '0').replace(/[^0-9]/g, '')) || 0
  const totalOrden = importeSano(totalCrudo)
  const subtotalOrden = importeSano(subtotalCrudo)
  const montosRaros = esImporteCorrupto(totalCrudo) || esImporteCorrupto(subtotalCrudo)

  // Ítems del pedido: Lineitem SIEMPRE está presente en cada fila, aunque el
  // resto de los datos de esa fila estén en blanco.
  const items = grupoRows
    .map(row => ({
      producto_nombre: row['Lineitem name'] || '',
      cantidad: cantidadSana(row['Lineitem quantity']),
      precio: importeSano(parseInt((row['Lineitem price'] || '0').replace(/[^0-9]/g, '')) || 0),
      // Se recuerda si esta línea venía con un dato imposible, para avisarlo.
      lineaRara: esCantidadCorrupta(row['Lineitem quantity'])
        || esImporteCorrupto(parseInt((row['Lineitem price'] || '0').replace(/[^0-9]/g, '')) || 0),
    }))
    .filter(it => it.producto_nombre)
  if (!items.length) return []

  // Reparto proporcional del total (ya incluye envío/descuentos) según el
  // peso de cada línea sobre el subtotal — así cada producto se lleva SU
  // parte real del ingreso (importa para ganancia por familia y ROAS). El
  // último ítem absorbe el redondeo para que la suma sea EXACTA al total.
  // 14-10 (Releasit: ×2/×3 con envío 0 y descuento fijo): el peso es sobre el precio de LISTA de todas las líneas, no sobre
  // el Subtotal (que ya trae el descuento): así los pesos suman 1 y un pedido mixto con descuento no deja al último
  // producto con un monto chico o negativo. El descuento y el envío quedan repartidos en proporción.
  const brutoLineas = items.reduce((s, it) => s + it.precio * it.cantidad, 0)
  const pesoItem = (it) => brutoLineas > 0 ? (it.precio * it.cantidad) / brutoLineas : (subtotalOrden > 0 ? (it.precio * it.cantidad) / subtotalOrden : 1 / items.length)
  let acumulado = 0
  const totales = items.map((it, i) => {
    if (i === items.length - 1) return totalOrden - acumulado
    const t = Math.round(pesoItem(it) * totalOrden)
    acumulado += t
    return t
  })

  // Si CUALQUIER línea tiene transportadora forzada (ej. JawFlex → Lucero),
  // rige para TODO el paquete: es una sola caja física, no se reparte.
  const conRegla = items.find(it => transportadoraForzada(it.producto_nombre))
  const productoParaRuteo = conRegla ? conRegla.producto_nombre : items[0].producto_nombre
  // 20-10: contra entrega salvo que ya esté pagado (PaP no cobra en todas sus ciudades; ya pagado, sí puede ir).
  const codRuteo = !pagadoShopify
  const sugerencia = sugerirTransportadora(ciudad, productoParaRuteo, { cod: codRuteo })
  // 27-10 (Enrique): "ya está pagada no necesita cobranza" → pagado y ningún courier con cobranza en esa ciudad:
  // sale por "otra" (courier libre, cobro 0) en vez de quedar en "sin cobertura".
  const transportadora = sugerencia.transportadora ?? (pagadoShopify ? 'otra' : null)
  const cobranzaOk = transportadora != null
  const faltantes = []
  if (cfg.despachar) {
    if (!nombre) faltantes.push('nombre')
    if (!telefono) faltantes.push('teléfono')
    if (!direccion) faltantes.push('dirección')
  }
  // Un monto o cantidad imposible NO se guarda en silencio: se descarta el
  // valor (para que el resto del pedido entre) y el pedido queda marcado en
  // la pantalla de revisión, que es justo donde mirás antes de despachar.
  if (montosRaros || items.some(it => it.lineaRara)) {
    faltantes.push('importe o cantidad imposible en el archivo — revisá el monto')
  }
  const despachar = cfg.despachar && cobranzaOk
  const multiProducto = items.length > 1
  // Descripción combinada, para cuando se imprime UNA guía/cabecera por
  // paquete: "Tiras nasales (30 unidades) x1 + Limpiador de Lengua x1".
  const descripcionCombinada = multiProducto
    ? items.map((it, i) => `${getDesc(it.producto_nombre, it.cantidad)} x${it.cantidad}`).join(' + ')
    : null
  const tipoCombinado = multiProducto
    ? [...new Set(items.map(it => getTipo(it.producto_nombre)))].join(' + ')
    : null

  // 29-10: datos para la regla única de salida (sale_hoy.js): confirmado, etiquetas que frenan y dirección utilizable
  // (pin, calle de 6 letras o más + ciudad, o zona/barrio + ciudad: la misma que pone FALTAN_DATOS en pedidos-trabados).
  const regla = {
    confirmadoTag: esConfirmado(primero('Tags')),
    comprobanteSinVerificar,
    faltanDatosTag: tagsTxt.includes('faltan_datos'),
    sinCoberturaTag: /(^|[\s,])sin_cobertura($|[\s,])/.test(tagsTxt),
    pagoRequeridoTag: tagsTxt.includes('pago_anticipado_requerido'),
    sinTarifaTag: tagsTxt.includes('ciudad_sin_tarifa'),
    retiroTag: tagsTxt.includes('retiro_en_casa'),
    direccionOk: direccionUtilizable({ direccion, notas: [notas, primero('Notes')].filter(Boolean).join('\n'), ciudad }),
  }

  return items.map((it, i) => ({
    ...regla,
    n_referencia: ref, tienda, origenWhatsApp, cliente_nombre: nombre, ciudad, departamento, direccion,
    // 04-12: regalo por etiqueta (REGALO_INHALADOR, prueba "transferencia + regalo"): la guía y la planilla lo muestran.
    regaloInhalador: /(^|[\s,])regalo_inhalador($|[\s,])/.test(tagsTxt),
    referencia_dir: refDir,          // separada: Lucero la pide en su propia columna
    telefono, producto_nombre: it.producto_nombre, cantidad: it.cantidad,
    total: totales[i], fecha, estado_releasit: estado, pagadoShopify, retiroConfirmado, prioridad,
    entregaProgramada,               // 13-10: null si no es programado (ver lib/entregaProgramada)
    cfg, cobranzaOk, despachar, faltantes,
    transportadora,                  // 'pap' | 'lucero' | 'otra' — editable después en la UI
    motivoTransportadora: !sugerencia.transportadora && transportadora === 'otra' ? 'Ya pagado: courier libre (sin cobranza)' : sugerencia.motivo,
    bloqueadoPorProducto: !!sugerencia.bloqueadoPorProducto,
    fallbackProducto: !!sugerencia.fallbackProducto,
    // Tarifa real de ESA transportadora en ESA ciudad — solo en la primera
    // línea del pedido (una sola caja, un solo flete; el resto va en 0).
    costo_envio: i === 0 ? sugerencia.tarifa : 0,
    // 20-10: flete sacado de la zona (ciudad fuera de la tabla de tarifas) o del flete plano de respaldo.
    flete_estimado: i === 0 ? !!sugerencia.fleteEstimado : false,
    // Con qué supuesto de pago se ruteó y con qué producto (si cambia el pago en pantalla, se vuelve a rutear).
    codRuteo,
    productoRuteo: productoParaRuteo,
    // Se marca explícitamente para que los recálculos posteriores (cambio de
    // ciudad, cambio de transportadora) no le devuelvan el flete a las líneas
    // secundarias. Antes lo hacían y el pedido pagaba el flete N veces.
    lineaPrincipal: i === 0,
    esMultiProducto: multiProducto,
    numLineas: items.length,
    lineaIndice: i,
    totalOrden,
    descripcionCombinada,
    tipoCombinado,
    // 26-10: JawFlex ×3 = kit de 3 niveles (la nota del paquete, aunque el JawFlex sea otra línea).
    armado: items.map(x => notaArmado(x.producto_nombre, x.cantidad)).find(Boolean) || '',
  }))
}

// ─── Match de producto del catálogo (resuelve costo_prod) ───
// Shopify manda el nombre COMERCIAL y el catálogo guarda otro: "Limpiador de
// Lengua Facial Wellness" contra "Raspador de Lengua", "Ejercitadores de
// Mandíbula - Pack JawFlex Pro" contra "Ejercitador de mandibula JawFlex Pro".
// Ninguno de los dos contiene al otro, así que la comparación por texto fallaba
// y la venta quedaba con costo_prod = 0 — o sea, producto GRATIS en la cuenta.
// En agosto eso escondió 1.241.774 Gs de costo (65% de las ventas entregadas).
//
// El tercer intento usa `familiaProducto`, que es el mapeo que el sistema ya
// usa para recompra y para la regla de transportadora por producto. Si dos
// nombres distintos son la misma familia, son el mismo producto.
function matchProducto(nombreVenta, productos) {
  if (!nombreVenta || !productos.length) return null
  const n = nombreVenta.toLowerCase().trim()
  let p = productos.find(x => (x.nombre || '').toLowerCase().trim() === n)
  if (p) return p
  // 26-10: un kit menciona a sus componentes ("Kit Deporte: Botella Flexible + Tiras nasales") y el match parcial
  // elegía "Botella Flexible": se descontaba solo la botella. Los combos se resuelven por familia primero.
  const famCombo = familiaProducto(nombreVenta)
  if (famCombo === 'kit' || famCombo === 'gudair') {
    const combo = productos.find(x => familiaProducto(x.nombre) === famCombo)
    if (combo) return combo
  }
  const cand = productos
    .filter(x => { const c = (x.nombre || '').toLowerCase().trim(); return c && (n.includes(c) || c.includes(n)) })
    .sort((a, b) => (b.nombre || '').length - (a.nombre || '').length)
  if (cand[0]) return cand[0]

  const fam = familiaProducto(nombreVenta)
  if (!fam) return null
  const mismaFamilia = productos.filter(x => familiaProducto(x.nombre) === fam)
  // Con varios de la familia gana el de nombre más corto: es el canónico
  // ("Raspador de Lengua" antes que un pack con nombre largo).
  return mismaFamilia.sort((a, b) => (a.nombre || '').length - (b.nombre || '').length)[0] || null
}

// ═══════════════════════════════════════════════════════════
// CARGA MANUAL (pedidos cerrados por WhatsApp, fuera de Shopify)
//
// Enrique pega el bloque de texto que el cliente le manda por WhatsApp
// ("Nombre completo: ... Ciudad: ... Producto y cantidad: ...") y el sistema
// lo convierte en pedidos que entran por la MISMA tubería que un CSV de
// Shopify: mismo chequeo de riesgo, misma sugerencia de transportadora,
// misma generación de guía y cabecera. No hay una ruta paralela.
//
// LA REFERENCIA — el problema real que resuelve esto: estos pedidos no
// tienen número de Shopify (nunca pasaron por el checkout), y Shopify sigue
// numerando de a 1 en 1 (2060, 2061, 2062...). Ponerles un número cualquiera
// chocaría tarde o temprano con un pedido real de Shopify que llegue a ese
// mismo número. La referencia lleva el prefijo 'WA-' (whatsapp): un pedido
// de Shopify JAMÁS va a tener letras en su número, así que 'WA-0007' nunca
// puede confundirse con un '#0007' de Shopify. Mismo truco que ya usamos
// para los códigos de Lucero (FW-2025).
// ═══════════════════════════════════════════════════════════

// Divide el texto pegado en un bloque por pedido. Un pedido nuevo arranca
// donde aparece "Nombre completo" — tolera mayúsculas/minúsculas y con o sin
// los dos puntos.
function dividirBloquesManual(texto) {
  const marcador = /(?=nombre\s+completo\s*:?)/gi
  return (texto || '')
    .split(marcador)
    .map(b => b.trim())
    .filter(b => b && /nombre\s+completo/i.test(b))
}

// Extrae el valor de una etiqueta dentro de un bloque de texto, tolerando
// variantes de redacción ("Número de contacto" / "Contacto" / "Teléfono").
function extraerCampoManual(bloque, patrones) {
  for (const patron of patrones) {
    const re = new RegExp(patron + '\\s*:?\\s*(.+)', 'i')
    const m = bloque.match(re)
    if (m) {
      // Corta en el salto de línea (el valor no cruza a la siguiente etiqueta)
      return m[1].split('\n')[0].trim()
    }
  }
  return ''
}

// "limpiador de Lengua 1" → 1 | "jawflex pro uno solo" → 1 | sin número → 1
const NUMEROS_TEXTO = { uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 }
function extraerCantidadManual(textoProducto) {
  const n = (textoProducto || '').toLowerCase()
  const digito = n.match(/(\d+)\s*(unidad|u\.?|x)?$/) || n.match(/\bx\s*(\d+)\b/)
  if (digito) { const v = parseInt(digito[1]); if (v > 0 && v < 100) return v }
  for (const [palabra, val] of Object.entries(NUMEROS_TEXTO)) {
    if (new RegExp(`\\b${palabra}\\b`).test(n)) return val
  }
  return 1
}

// Parsea UN bloque de texto a un pedido — mismo formato que produce el
// importador de CSV, para reusar toda la tubería de Despacho sin cambios.
function parsearPedidoManual(bloque, catalogo, nRef) {
  const cliente_nombre = extraerCampoManual(bloque, ['nombre\\s+completo'])
  const ciudad = extraerCampoManual(bloque, ['ciudad'])
  const direccion = extraerCampoManual(bloque, ['direcci[oó]n\\s+exacta', 'direcci[oó]n'])
  const telefono = limpiarTel(extraerCampoManual(bloque, ['n[uú]mero\\s+de\\s+contacto', 'contacto', 'tel[eé]fono', 'whatsapp']))
  const ci = extraerCampoManual(bloque, ['c[ée]dula.*?ruc', 'ci\\s*:.*?ruc', 'c[ée]dula', '\\bci\\b', '\\bruc\\b'])
  let productoTexto = extraerCampoManual(bloque, ['producto\\s+y\\s+cantidad', 'producto'])
  // A veces el cliente pega su CI/RUC de nuevo, pegado en la misma línea del
  // producto ("limpiador de Lengua 1. CI:1234567"). Se corta todo lo que
  // venga después de un separador (".", "-") seguido de CI/RUC o de un
  // número largo (5+ dígitos, que no es una cantidad real de producto).
  productoTexto = productoTexto.replace(/[.\-–]\s*(c[ée]dula|ruc|ci)\b.*$/i, '').trim()
  productoTexto = productoTexto.replace(/\b\d{5,}\b.*$/, '').trim()
  const cantidad = extraerCantidadManual(productoTexto)

  // Orden de matcheo, del más confiable al más frágil:
  //   1. Nombre exacto del catálogo.
  //   2. FAMILIA — entiende sinónimos ("limpiador de lengua" = raspador) y
  //      packs. Va ANTES del match parcial porque un pack MENCIONA a sus
  //      componentes: "pack gudair (tiras nasales + parches bucales)" contiene
  //      el nombre de tres productos, y el match parcial elegía el más largo
  //      ("Parches bucales", 79.000) en vez del pack real (150.000).
  //   3. Coincidencia parcial de texto, como último recurso.
  const nTexto = productoTexto.toLowerCase().trim()
  let prod = catalogo.find(c => (c.nombre || '').toLowerCase().trim() === nTexto) || null
  if (!prod) {
    const familia = familiaProducto(productoTexto)
    if (familia) prod = catalogo.find(c => familiaProducto(c.nombre) === familia) || null
  }
  if (!prod) prod = matchProducto(productoTexto, catalogo)
  const precioBase = prod
    ? (cantidad >= 3 ? (prod.precio_3u || prod.precio_1u) : cantidad === 2 ? (prod.precio_2u || prod.precio_1u) : prod.precio_1u) || 0
    : 0
  const envioCliente = prod?.grupo_envio === 'A' ? getEnvioCliente() : 0
  const total = precioBase + envioCliente

  const sugerencia = sugerirTransportadora(ciudad, productoTexto)
  const transportadora = sugerencia.transportadora
  const faltantes = []
  if (!cliente_nombre) faltantes.push('nombre')
  if (!telefono) faltantes.push('teléfono')
  if (!direccion) faltantes.push('dirección')
  if (!prod) faltantes.push('producto (no matcheó con el catálogo)')

  return {
    n_referencia: nRef, cliente_nombre, ciudad, departamento: '', direccion,
    referencia_dir: '', telefono,
    producto_nombre: prod ? prod.nombre : productoTexto, cantidad,
    armado: notaArmado(prod ? prod.nombre : productoTexto, cantidad),
    total, fecha: hoyLocal(),
    // Ya está confirmado: lo tipeó el propio Enrique después de cerrar la
    // venta — no pasa por el estado de Shopify/Tags.
    estado_releasit: 'confirmado', cfg: ESTADO_CONFIG['confirmado'],
    cobranzaOk: transportadora != null,
    despachar: transportadora != null && faltantes.length === 0,
    faltantes,
    transportadora,
    motivoTransportadora: !sugerencia.transportadora && transportadora === 'otra' ? 'Ya pagado: courier libre (sin cobranza)' : sugerencia.motivo,
    bloqueadoPorProducto: !!sugerencia.bloqueadoPorProducto,
    fallbackProducto: !!sugerencia.fallbackProducto,
    costo_envio: sugerencia.tarifa,
    flete_estimado: !!sugerencia.fleteEstimado,
    // 20-10: se ruteó como contra entrega (en pantalla arranca sin "ya pagado"; si se marca, se vuelve a rutear).
    codRuteo: true,
    // 100% de estos pedidos vienen pagados por transferencia — se marca de
    // entrada (queda editable como cualquier otro prepago en la tabla).
    prepago: true,
    notas: ci ? `CI/RUC: ${ci}` : '',
    origenManual: true,
    // Desde oct-2026 FW no tiene campañas: lo que entra por WhatsApp es de
    // Voltra. Sin esto, filaVentaDePedido lo guardaba como 'fw'.
    tienda: 'voltra',
  }
}

// ─── Cabecera XLSX — formato Lucero del Este ────────────────
// La estructura tiene que ser EXACTA: su importador detecta las columnas por
// nombre. Ojo con las tildes, son inconsistentes en la plantilla original:
// CODIGO / TELEFONO / DIRECCION van SIN tilde, pero UBICACIÓN va CON tilde.
// Copiadas literal del archivo oficial — no "corregir" la ortografía.
const HEADERS_LUCERO = ['CODIGO','EMPRESA','TELEFONO','DIRECCION','NOMBRE Y APELLIDO','CIUDAD','BARRIO','REFERENCIA','CANTIDAD','PRODUCTO','IMPORTE','FECHA','UBICACIÓN','NOTAS']

// Empresa vinculada en el panel de Lucero. Tiene que coincidir exacto.
const EMPRESA_LUCERO = 'Facial Wellness'

// ── CÓDIGO DE LUCERO ──
// Sus códigos chocan entre clientes distintos (el índice único no está scopeado
// por empresa), así que acordamos mandarlo VACÍO y que ellos generen el suyo.
//
// OJO: sin código, su importador pierde la protección anti-duplicados ("si el
// mismo código ya existe, lo omite"). Subir dos veces el mismo archivo crea
// envíos duplicados. Por eso el nombre del archivo lleva el rango de refs y la
// referencia va SIEMPRE en NOTAS, para poder rastrear y detectar repetidos.
//
// Si Lucero acepta códigos con prefijo (FW-2025), poné 'prefijo' acá: es mejor
// solución — no choca con otros clientes Y conserva el anti-duplicados.
const MODO_CODIGO_LUCERO = 'prefijo'    // 'vacio' | 'prefijo' | 'numero'
const PREFIJO_LUCERO = 'FW-'

function codigoLucero(ref) {
  // Voltra ya lleva su prefijo ('VT-1003'): va tal cual, sin anteponer 'FW-'.
  if (/^VT-\d+$/.test(String(ref || '').trim())) return String(ref).trim()
  if (MODO_CODIGO_LUCERO === 'vacio') return ''
  if (MODO_CODIGO_LUCERO === 'prefijo') return `${PREFIJO_LUCERO}${String(ref || '').trim()}`
  const n = parseInt(ref)
  return isNaN(n) ? String(ref || '').trim() : n
}

// Los campos vacíos van como 'N/A', no en blanco: su sistema los rechaza.
// (CODIGO es la excepción: ahí el vacío es intencional.)
const oNA = (v) => { const s = String(v ?? '').trim(); return s === '' ? 'N/A' : s }

// ─── Colapsar líneas hermanas (mismo pedido) en UNA entrada por paquete ──
// La guía y la cabecera son por PAQUETE FÍSICO, no por producto — si un
// pedido de 2 productos llegó como 2 entradas (una por línea, para que stock
// y ganancia por familia funcionen bien), acá se combinan de nuevo en una
// sola fila antes de imprimir. Si ya viene una sola línea, se devuelve tal cual.
function colapsarPorReferencia(pedidos) {
  const grupos = new Map()
  const orden = []
  for (const p of pedidos) {
    const key = p.n_referencia || `_sin_ref_${orden.length}`
    if (!grupos.has(key)) { grupos.set(key, []); orden.push(key) }
    grupos.get(key).push(p)
  }
  return orden.map(key => {
    const items = grupos.get(key)
    // 30-11: contenido del paquete sumado por producto ("Inhalador nasal de menta: 3 unidades + Parches bucales: 1 paquete").
    if (items.length === 1) return { ...items[0], contenido: contenidoPaquete(items) }
    const base = items[0]
    const descripcionCombinada = base.descripcionCombinada
      || items.map(it => `${getDesc(it.producto_nombre, it.cantidad)} x${it.cantidad}`).join(' + ')
    const tipoCombinado = base.tipoCombinado
      || [...new Set(items.map(it => getTipo(it.producto_nombre)))].join(' + ')
    const totalCombinado = base.totalOrden ?? items.reduce((s, it) => s + (it.total || 0), 0)
    // El flete real está en UNA sola línea (las demás quedan en 0 para no
    // duplicar el costo); el máximo entre las líneas del grupo es ese valor,
    // sin depender de que items[0] sea justo esa línea (el orden de fetch de
    // la base no lo garantiza).
    const costoEnvioCombinado = Math.max(...items.map(it => it.costo_envio || 0))
    return {
      ...base,
      esMultiProducto: true,
      numLineas: items.length,
      descripcionCombinada,
      contenido: contenidoPaquete(items),
      renglones: renglonesPaquete(items),
      tipoCombinado,
      armado: items.map(armadoDe).find(Boolean) || '',
      cantidad: 1,           // el paquete es 1 bulto — cada producto ya lleva su "xN" en la descripción
      total: totalCombinado,
      costo_envio: costoEnvioCombinado,
    }
  })
}

// 26-10: nota de armado del paquete (JawFlex ×3). Las ventas ya guardadas no traen `armado`: se calcula.
const armadoDe = (p) => p?.armado || notaArmado(p?.producto_nombre, p?.cantidad)

// 13-10: texto de la entrega programada para el courier ("Entregar el viernes 16/10 antes de las 12"), o ''.
const textoEntrega = (p) => p?.entregaProgramada?.textoCourier || ''

// NOTAS de la planilla de Lucero: aviso de pago, Ref del OS (si el CODIGO va
// vacío) y, 13-10, el día de la entrega programada.
function notasLucero(p) {
  // La referencia va en NOTAS sí o sí: si el CODIGO va vacío, este es el único
  // rastro que queda para cruzar el envío de Lucero con la venta del OS.
  const partes = []
  if (p.prepago) partes.push('YA PAGADO - NO COBRAR')   // primero: es lo urgente
  // La referencia solo se duplica en NOTAS si el CODIGO va vacío. Con prefijo
  // (FW-2025) el código ya la lleva y repetirla solo ensucia la guía.
  if (MODO_CODIGO_LUCERO === 'vacio' && p.n_referencia) partes.push(`Ref ${p.n_referencia}`)
  if (textoEntrega(p)) partes.push(textoEntrega(p))
  return partes.length ? partes.join(' · ') : 'N/A'
}

// DESCRIPCION de la cabecera de Punto a Punto: el producto y, 13-10, el día de
// la entrega programada (la planilla de PaP no tiene columna de observaciones).
// 11-11 (VT-1224/1225): con 1 solo producto y más de 1 unidad, Raspador y Parches salían sin la cantidad (la columna
// CANTIDAD es bultos = 1). Ahora siempre "xN", igual que en el pedido mixto.
// 30-11: mismo contenido que la guía, sumado por producto ("Inhalador nasal de menta: 3 unidades + Parches bucales: 1 paquete (30 u)").
function descProductoCourier(p) {
  return p.contenido || contenidoPaquete([p])
}

function descripcionPaP(p) {
  const desc = descProductoCourier(p)
  return textoEntrega(p) ? `${desc} · ${textoEntrega(p)}` : desc
}

function descargarCabeceraLuceroXLSX(pedidos) {
  const aoa = [HEADERS_LUCERO]
  pedidos.forEach(p => {
    const notas = notasLucero(p)
    aoa.push([
      codigoLucero(p.n_referencia),                    // CODIGO (vacío: lo genera Lucero)
      EMPRESA_LUCERO,                                  // EMPRESA (siempre fijo)
      oNA(p.telefono),                                 // TELEFONO
      oNA(p.direccion),                                // DIRECCION
      oNA(p.cliente_nombre),                           // NOMBRE Y APELLIDO
      ciudadParaPlanillaLucero(p.ciudad),              // CIUDAD (nombre oficial en mayúscula)
      'N/A',                                           // BARRIO (Shopify no lo pide)
      oNA(p.referencia_dir),                           // REFERENCIA (punto de referencia)
      1,                                               // CANTIDAD (siempre 1: es bultos, no unidades)
      oNA(descProductoCourier(p)),                    // PRODUCTO (siempre con "xN")
      p.prepago ? 0 : (p.total || 0),                  // IMPORTE a cobrar
      oNA(p.fecha),                                    // FECHA
      'N/A',                                           // UBICACIÓN (no hay link de maps en Shopify)
      notas,                                           // NOTAS (aviso de pago + Ref del OS + entrega programada)
    ])
  })
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = [{wch:12},{wch:18},{wch:15},{wch:40},{wch:28},{wch:20},{wch:12},{wch:30},{wch:10},{wch:35},{wch:12},{wch:12},{wch:14},{wch:24}]
  // Teléfono como texto: si Excel lo toma como número le come el 0 inicial.
  pedidos.forEach((p, i) => {
    const cell = 'C' + (i + 2)
    if (ws[cell]) { ws[cell].t = 's'; ws[cell].z = '@' }
  })
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Hoja1')
  const refs = pedidos.map(p => p.n_referencia).filter(Boolean)
  XLSX.writeFile(wb, `Lucero_${refs[0]}-${refs[refs.length-1]}.xlsx`)
}

// ─── Generar y descargar Cabecera XLSX (formato Punto a Punto AC) ─
function descargarCabeceraXLSX(pedidos) {
  const headers = ['NOMBRE','CIUDAD','DIRECCIÓN','TELÉFONO','TIPO DE PRODUCTO','CANTIDAD DE BULTOS','PRIORIDAD','FORMA DE PAGO','IMPORTE','N° REFERENCIA','DESCRIPCION']
  const aoa = [headers]
  pedidos.forEach(p => {
    const refNum = parseInt(p.n_referencia)
    aoa.push([
      p.cliente_nombre, p.ciudad, p.direccion, p.telefono,
      p.esMultiProducto ? p.tipoCombinado : getTipo(p.producto_nombre),
      1,
      esPrioridad(p) ? 'urgente' : null,                     // prepago / PRIORIDAD = prioridad urgente
      p.prepago ? 'ya esta pagado' : 'efectivo a cobrar',    // forma de pago
      p.prepago ? 0 : p.total,                               // importe a cobrar (0 si ya pagó)
      isNaN(refNum) ? p.n_referencia : refNum,
      descripcionPaP(p),                                     // 13-10: + "Entregar el viernes 16/10 …"
    ])
  })
  const ws = XLSX.utils.aoa_to_sheet(aoa)
  ws['!cols'] = [{wch:28},{wch:15},{wch:40},{wch:15},{wch:20},{wch:15},{wch:12},{wch:18},{wch:12},{wch:12},{wch:35}]
  pedidos.forEach((p, i) => {
    const cell = 'D' + (i + 2)
    if (ws[cell]) { ws[cell].t = 's'; ws[cell].z = '@' }
  })
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Entregas')
  const refs = pedidos.map(p => p.n_referencia).filter(Boolean)
  XLSX.writeFile(wb, `Cabecera_${refs[0]}-${refs[refs.length-1]}.xlsx`)
}

// ─── Generar y descargar Guías DOCX 15×10cm ──────────────
async function descargarGuiasDOCX(pedidos) {
  const P = (text, size, bold = false) => new Paragraph({
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ text, bold, size: size * 2 })],
    spacing: { after: 40 },
  })
  const VACIO = () => new Paragraph({ children: [new TextRun({ text: '' })] })

  // ── Helpers de etiqueta ──
  const GRIS = '5A5A5A'
  const ANCHO_LABEL = convertMillimetersToTwip(26)
  const ANCHO_VALOR = convertMillimetersToTwip(68)
  const SIN_BORDE = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' }
  const BORDES_TABLA = { top: SIN_BORDE, bottom: SIN_BORDE, left: SIN_BORDE, right: SIN_BORDE, insideHorizontal: SIN_BORDE, insideVertical: SIN_BORDE }

  // Fila "TÍTULO   valor" de la tabla de datos
  const fila = (titulo, valor, opciones = {}) => new TableRow({
    children: [
      new TableCell({
        width: { size: ANCHO_LABEL, type: WidthType.DXA },
        borders: BORDES_TABLA,
        margins: { top: 46, bottom: 46, left: 0, right: 60 },
        children: [new Paragraph({ spacing: { after: 0 }, children: [
          new TextRun({ text: titulo, bold: true, size: 18, color: GRIS, characterSpacing: 12 }),
        ] })],
      }),
      new TableCell({
        width: { size: ANCHO_VALOR, type: WidthType.DXA },
        borders: BORDES_TABLA,
        margins: { top: 46, bottom: 46, left: 0, right: 0 },
        // 30-11: un valor puede ser una lista (una línea por producto en CONTENIDO).
        children: (Array.isArray(valor) && valor.length ? valor : [valor]).map((v) => new Paragraph({ spacing: { after: 0 }, children: [
          new TextRun({ text: String(v || '—'), size: opciones.chico ? 20 : opciones.destacado ? 28 : 25, bold: !!opciones.destacado }),
        ] })),
      }),
    ],
  })

  // Título de sección con línea inferior
  const seccion = (texto) => new Paragraph({
    spacing: { before: 90, after: 60 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 4, color: '333333' } },
    children: [new TextRun({ text: texto, bold: true, size: 20, color: '222222', characterSpacing: 40 })],
  })

  const tabla = (filas) => new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: [ANCHO_LABEL, ANCHO_VALOR],
    borders: BORDES_TABLA,
    rows: filas,
  })

  const children = []
  pedidos.forEach((p, i) => {
    // ── REMITENTE ──
    children.push(
      new Paragraph({
        spacing: { after: 20 },
        children: [new TextRun({ text: 'VOLTRA E.A.S.', bold: true, size: 34 })],
      }),
      new Paragraph({
        spacing: { after: 100 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 8, color: '000000' } },
        children: [new TextRun({ text: 'Ciudad del Este  ·  RUC 80177762-3  ·  Tel. 0995-637-538', size: 18, color: GRIS })],
      }),
    )

    // ── CÓDIGO DE BARRAS ──
    const codigo = codigoPedido(p.n_referencia, p.fecha)
    const bc = codigo ? generarBarcodePNG(codigo, { height: 62, fontSize: 18 }) : null
    if (bc) {
      const ANCHO_MAX = 330 // px ≈ 87mm, entra cómodo en los 94mm útiles
      const escala = Math.min(1.6, ANCHO_MAX / bc.width)
      children.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 60, after: 40 },
        children: [new ImageRun({
          type: 'png',
          data: bc.data,
          transformation: { width: Math.round(bc.width * escala), height: Math.round(bc.height * escala) },
        })],
      }))
    } else {
      children.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 60, after: 40 },
        children: [new TextRun({ text: '— PEDIDO SIN REFERENCIA —', bold: true, size: 20, color: 'AA0000' })],
      }))
    }

    // ── TRANSPORTADORA ──
    // Va grande y arriba: es lo que mira el que arma los paquetes para separar
    // la pila de PAP de la de Lucero.
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 40, after: 80 },
      children: [new TextRun({
        text: `TRANSPORTADORA: ${labelTransportadora(p.transportadora)}`,
        bold: true, size: 26,
      })],
    }))

    // ── DESTINATARIO ──
    // 30-11: la dirección sin links ni coordenadas sueltas, y UN solo link corto al pin (VT-1329 salía con un número
    // suelto y dos links cortados). El punto de referencia, si el cliente lo dio, va aparte.
    const dir = direccionGuia(p.direccion)
    const refDir = String(p.referencia_dir || '').trim()
    children.push(
      seccion('DESTINATARIO'),
      tabla([
        fila('NOMBRE', p.cliente_nombre, { destacado: true }),
        fila('TELÉFONO', p.telefono, { destacado: true }),
        fila('CIUDAD', p.ciudad, { destacado: true }),
        fila('DIRECCIÓN', dir.texto || p.direccion),
        ...(refDir && refDir !== 'N/A' ? [fila('REFERENCIA', refDir)] : []),
        ...(dir.mapa ? [fila('MAPA', dir.mapa, { chico: true })] : []),
      ]),
    )

    // ── PEDIDO ──
    children.push(
      seccion('PEDIDO'),
      tabla([
        // 30-11 (Enrique): "producto A: N unidades + producto B: N", sumado por producto, una línea por producto.
        fila('CONTENIDO', (p.renglones || renglonesPaquete([p])).map((r, k) => `${k ? '+ ' : ''}${r.producto}: ${r.cantidad} ${r.unidad}`), { destacado: true }),
        fila('BULTOS', '1'),
        // 26-10: JawFlex ×3 → uno de cada nivel, para quien arma el paquete.
        ...(armadoDe(p) ? [fila('ARMAR', armadoDe(p).replace(/^ARMAR:\s*/, ''), { destacado: true })] : []),
        // 13-10: entrega programada, bien visible para el repartidor.
        ...(textoEntrega(p) ? [fila('ENTREGA', textoEntrega(p), { destacado: true })] : []),
      ]),
    )

    // ── Recuadro de cobro: COD normal o YA PAGADO ──
    const B = { style: BorderStyle.SINGLE, size: 10, color: '000000' }
    if (p.prepago) {
      // Pago anticipado: el repartidor NO cobra nada. Sin monto para no confundir.
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 100, after: 0 },
          border: { top: B, left: B, right: B },
          children: [new TextRun({ text: 'YA PAGADO', bold: true, size: 34, color: '1a7a3a' })],
        }),
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 20, after: 50 },
          border: { bottom: B, left: B, right: B },
          children: [new TextRun({ text: 'NO COBRAR — ENTREGAR', bold: true, size: 20, color: '1a7a3a', characterSpacing: 20 })],
        }),
      )
    } else {
      // Contra entrega (COD): el repartidor cobra el monto.
      children.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 100, after: 0 },
          border: { top: B, left: B, right: B },
          children: [new TextRun({ text: 'A COBRAR CONTRA ENTREGA', bold: true, size: 18, color: '222222', characterSpacing: 30 })],
        }),
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 30, after: 50 },
          border: { bottom: B, left: B, right: B },
          children: [new TextRun({ text: `Gs. ${Number(p.total || 0).toLocaleString('es-PY')}`, bold: true, size: 40 })],
        }),
      )
    }

    if (i < pedidos.length - 1) children.push(new Paragraph({ children: [new PageBreak()] }))
  })

  const doc = new Document({
    sections: [{
      properties: {
        page: {
          size: { width: convertMillimetersToTwip(100), height: convertMillimetersToTwip(150) },
          margin: {
            top: convertMillimetersToTwip(3), bottom: convertMillimetersToTwip(3),
            left: convertMillimetersToTwip(3), right: convertMillimetersToTwip(3),
          },
        },
      },
      children,
    }],
  })

  const blob = await Packer.toBlob(doc)
  const refs = pedidos.map(p => p.n_referencia).filter(Boolean)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url; a.download = `Guias_${refs[0]}-${refs[refs.length-1]}.docx`; a.click()
  URL.revokeObjectURL(url)
}

// 16-11: destildar "ya pagado" en un pedido que Shopify da por pagado (etiqueta de pago) lo pasa a COBRAR: se pide
// confirmación. Volver a tildarlo, o destildar uno marcado a mano sin etiqueta, no pregunta. → texto | null.
function avisoDestildarPago(p) {
  if (!p?.prepago || !p?.pagadoShopify) return null
  return `#${p.n_referencia}: Shopify lo da por PAGADO (etiqueta de pago). Si lo pasás a contra entrega, el courier va a cobrar ${formatGs(p.totalOrden ?? p.total ?? 0)}\n¿Confirmás que NO está pagado?`
}

// ─── Map venta DB → formato pedido (para XLSX/DOCX) ─────
function ventaAPedido(v) {
  // 16-11: pagado = la venta (pago_anticipado) o las etiquetas de pago de Shopify (pagadoShopify, ver clasificarVentasPendientes).
  const pagado = !!v.pago_anticipado || !!v.pagadoShopify
  // Si la venta ya tiene transportadora guardada (despachada antes), se respeta.
  // Si no, se sugiere por ciudad — así las ventas viejas también salen ruteadas.
  const sug = sugerirTransportadora(v.ciudad || '', v.producto_nombre || '', { cod: !pagado })
  const transportadora = v.transportadora || sug.transportadora
  return {
    n_referencia: v.n_referencia || '',
    cliente_nombre: v.cliente_nombre || '—',
    ciudad: v.ciudad || '',
    departamento: '',
    direccion: v.cliente_direccion || '',
    referencia_dir: extraerNota(v.notas, 'Referencia'), // 11-11: la guarda Despacho al cargar la venta
    telefono: v.cliente_telefono || '',
    producto_nombre: v.producto_nombre || '',
    cantidad: v.cantidad || 1,
    total: v.total || 0,
    fecha: v.fecha || '',
    estado_releasit: v.estado_releasit || '',
    cfg: ESTADO_CONFIG[v.estado_releasit] || ESTADO_CONFIG['pending'],
    despachar: transportadora != null,
    faltantes: [],
    transportadora,
    motivoTransportadora: sug.motivo,
    bloqueadoPorProducto: !!sug.bloqueadoPorProducto,
    fallbackProducto: !!sug.fallbackProducto,
    costo_envio: v.costo_envio ?? sug.tarifa,
    // Sin esto, una venta ya pagada salía como "efectivo a cobrar" en la
    // cabecera y la guía, y el courier le cobraba de nuevo al cliente.
    // 16-11: también con etiqueta de pago en Shopify (PAGO_VERIFICADO, PAGADO, PAGADO_QR, CREDITO): importe ₲0 y
    // "YA PAGADO - NO COBRAR" aunque la venta haya quedado en false (pago marcado por otro camino).
    prepago: pagado,
    // 12-10: Ventas no guarda tags: lo pagado por adelantado (pago con prioridad) va primero.
    prioridad: pagado,
    regaloInhalador: !!v.regaloInhalador, // 04-12: etiqueta REGALO_INHALADOR del pedido (clasificarVentasPendientes)
    tienda: v.tienda || undefined,
    // 13-10: entrega programada leída de Shopify (ver programadasPorRef).
    entregaProgramada: v.entregaProgramada || null,
  }
}

// Columnas de "Desde Ventas". Las extra (prepago, transportadora, flete,
// tienda) van aparte: si alguna no existiera en la base, se reintenta sin
// ellas en vez de dejar la pantalla vacía.
const COLS_VENTAS_PEND_BASE = 'id, n_referencia, fecha, cliente_nombre, cliente_telefono, cliente_direccion, ciudad, producto_nombre, cantidad, total, estado_releasit, notas'
const COLS_VENTAS_PEND_EXTRA = 'pago_anticipado, transportadora, costo_envio, tienda'
// 12-10: marca de retiro en persona (no sale por courier).
const COLS_VENTAS_PEND_RETIRO = 'metodo_envio_nombre'
const esErrorColumnaFaltante = (e) => /column .* does not exist|Could not find the .* column|42703/i.test(`${e?.message || ''} ${e?.code || ''}`)

// 'otra' no tiene tarifario: si no se tipeó el flete se guardaba 0 y la
// ganancia del pedido quedaba inflada. Sin flete > 0, no se despacha.
const faltaFleteOtra = (transportadora, costoManual) =>
  transportadora === 'otra' && !(parseInt(costoManual) > 0)

// Un pedido multiproducto trae N filas con la misma referencia. pedidos_releasit
// tiene n_referencia único: dos filas iguales en el mismo upsert hacen que
// Postgres rechace el lote ENTERO. Se combinan sumando el total.
function deduplicarHistorico(registros) {
  const porRef = new Map()
  for (const r of registros) {
    const k = String(r.n_referencia)
    if (!porRef.has(k)) porRef.set(k, { ...r })
    else { const acc = porRef.get(k); acc.total = (acc.total || 0) + (r.total || 0) }
  }
  return [...porRef.values()]
}

// Próximo número WA- a partir de la referencia más alta (o null si no hay).
function siguienteNumeroWA(refMax) {
  const n = parseInt(String(refMax || '').replace(/^WA-/i, ''), 10)
  return isNaN(n) ? 1 : n + 1
}

// ═══════════════════════════════════════════════════════════
// COMPONENTE
// ═══════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════
// MODAL DE CORRECCIÓN DE PEDIDO
//
// Los datos vienen del checkout de Shopify o de un texto de WhatsApp, así que
// los escribe el cliente: ciudades mal escritas, teléfonos incompletos,
// direcciones a medias. Corregirlos ANTES de cargar la venta evita despachar
// a la ciudad equivocada (y pagar la tarifa equivocada).
//
// La ciudad se elige de una lista de ciudades conocidas en vez de tipear
// libre: si se corrige un typo con otro typo, el pedido queda sin cobertura y
// el problema se traslada en vez de resolverse.
// ═══════════════════════════════════════════════════════════
function ModalEditarPedido({ pedido, onGuardar, onCerrar }) {
  const [f, setF] = useState({
    cliente_nombre: pedido.cliente_nombre || '',
    telefono: pedido.telefono || '',
    ciudad: pedido.ciudad || '',
    direccion: pedido.direccion || '',
    referencia_dir: pedido.referencia_dir || '',
    cantidad: pedido.cantidad || 1,
    total: pedido.total || 0,
  })
  const ciudades = useMemo(() => ciudadesConocidas(), [])
  const set = (k, v) => setF(prev => ({ ...prev, [k]: v }))

  // Efecto de la ciudad elegida: se muestra ANTES de guardar, para que la
  // corrección sea una decisión informada y no a ciegas.
  const cod = !pedido.prepago
  const cobertura = useMemo(() => coberturaCiudad(f.ciudad, { cod }), [f.ciudad, cod])
  const sug = useMemo(
    () => sugerirTransportadora(f.ciudad, pedido.producto_nombre, { cod }),
    [f.ciudad, pedido.producto_nombre, cod]
  )
  const cambioCiudad = f.ciudad !== (pedido.ciudad || '')

  return (
    <div className="modal-overlay" onClick={onCerrar}>
      <div className="modal" style={{ maxWidth: 560 }} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h3 style={{ margin: 0, fontSize: 15 }}>
            Corregir pedido {pedido.n_referencia ? `#${pedido.n_referencia}` : ''}
          </h3>
          <button className="btn btn-ghost btn-sm" onClick={onCerrar}><X size={15} /></button>
        </div>
        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label className="form-label">Nombre y apellido</label>
            <input className="form-input" value={f.cliente_nombre} onChange={e => set('cliente_nombre', e.target.value)} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label className="form-label">Teléfono</label>
              <input className="form-input" type="tel" inputMode="numeric" autoComplete="tel" value={f.telefono} onChange={e => set('telefono', e.target.value)} placeholder="0981234567" />
            </div>
            <div>
              <label className="form-label">Ciudad</label>
              <input
                className="form-input" list="ciudades-conocidas"
                value={f.ciudad} onChange={e => set('ciudad', e.target.value)}
                placeholder="Empezá a escribir…"
              />
              <datalist id="ciudades-conocidas">
                {ciudades.map(c => <option key={c} value={c} />)}
              </datalist>
            </div>
          </div>
          <div>
            <label className="form-label">Dirección</label>
            <input className="form-input" value={f.direccion} onChange={e => set('direccion', e.target.value)} />
          </div>
          <div>
            <label className="form-label">Referencia de la dirección <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(opcional)</span></label>
            <input className="form-input" value={f.referencia_dir} onChange={e => set('referencia_dir', e.target.value)} placeholder="frente a la farmacia…" />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label className="form-label">Cantidad</label>
              <input className="form-input" type="number" min="1" value={f.cantidad} onChange={e => set('cantidad', parseInt(e.target.value) || 1)} />
            </div>
            <div>
              <label className="form-label">Total a cobrar</label>
              <input className="form-input" type="number" value={f.total} onChange={e => set('total', parseInt(e.target.value) || 0)} />
            </div>
          </div>

          {/* Efecto de la corrección de ciudad */}
          {cambioCiudad && (
            <div style={{
              padding: '10px 12px', borderRadius: 8, fontSize: 12,
              border: `1px solid ${sug.transportadora ? 'var(--border)' : 'var(--red)'}`,
              background: 'var(--bg-hover)',
            }}>
              {sug.transportadora ? (
                <>
                  <div style={{ fontWeight: 700, marginBottom: 2 }}>
                    Pasa a {labelTransportadora(sug.transportadora)}
                    {sug.tarifa != null ? ` · ${formatGs(sug.tarifa)}` : ''}
                  </div>
                  <div style={{ color: 'var(--text-muted)' }}>{sug.motivo}</div>
                </>
              ) : (
                <div style={{ color: 'var(--red)', fontWeight: 600 }}>
                  Ninguna transportadora cubre esa ciudad — el pedido no se va a poder despachar.
                </div>
              )}
              <div style={{ color: 'var(--text-muted)', marginTop: 4, fontSize: 11 }}>
                Cobertura: {cobertura.pap ? 'PaP ✓' : 'PaP ✗'} · {cobertura.lucero ? `Lucero ✓ (${formatGs(cobertura.tarifaLucero)})` : 'Lucero ✗'}
              </div>
            </div>
          )}
        </div>
        <div className="modal-footer" style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={onCerrar}>Cancelar</button>
          <button className="btn btn-primary" onClick={() => onGuardar(f)}>Guardar corrección</button>
        </div>
      </div>
    </div>
  )
}

function filaVentaDePedido(p, catalogo) {
  const prod = matchProducto(p.producto_nombre, catalogo)
  // ── Cierre automático: prepago + transportadora sin reporte ──
  // TSI, Multienvíos y cualquier courier convencional NO entregan reporte
  // de estados, así que estas ventas nunca podrían salir de 'pendiente':
  // no hay archivo que importar ni rendición que las cierre. Quedarían
  // restando flete sin sumar nunca el ingreso, hundiendo la ganancia.
  // Como además están 100% pagadas por adelantado (la plata YA entró y no
  // depende de que el cliente reciba), se marcan entregadas al despachar.
  // OJO: solo aplica a 'otra'. PaP y Lucero SÍ tienen reporte — esas se
  // cierran con el dato real, no por suposición.
  const cierreAutomatico = p.prepago && p.transportadora === 'otra'
  const fila = {
    fecha: p.fecha,
    producto_nombre: prod ? prod.nombre : p.producto_nombre,
    cantidad: p.cantidad,
    // 12-10: precio UNITARIO (antes guardaba el total del pedido).
    precio_unit: Math.round((p.total || 0) / (p.cantidad || 1)),
    total: p.total,
    n_referencia: p.n_referencia,
    tienda: p.tienda || 'fw',
    estado: cierreAutomatico ? 'entregado' : 'pendiente',
    // Los pedidos cargados a mano NO vinieron de Shopify — dejarlos como
    // "Shopify Orgánico" ensuciaría cualquier reporte por canal de origen.
    canal_origen: (p.origenManual || p.origenWhatsApp) ? 'WhatsApp' : 'Shopify Orgánico',
    ciudad: p.ciudad,
    cliente_nombre: p.cliente_nombre,
    cliente_telefono: p.telefono,
    cliente_direccion: p.direccion,
    producto_id: prod ? prod.id : null,
    costo_prod: prod ? (prod.costo_unit || 0) * (p.cantidad || 1) : 0,
    // Lo que la lista sugería para esa cantidad, al momento de importar.
    // Guardarlo es lo que permite ver después si el pedido llevó descuento
    // o upsell: descuento = precio_lista − total. Sin esto, un precio
    // rebajado es indistinguible de un error de carga.
    precio_lista: prod ? precioSugerido(prod, p.cantidad || 1) : null,
    // Flete REAL de la transportadora elegida en ESA ciudad. Se congela acá:
    // si mañana cambia la tarifa, los reportes viejos no se mueven.
    costo_envio: p.costo_envio ?? tarifaDe(p.transportadora || 'pap', p.ciudad) ?? costoFleteActual(),
    // 20-10: true = el flete no es el de la tabla para esa ciudad (zona o flete plano de respaldo).
    flete_estimado: p.costo_envio != null ? !!p.flete_estimado : (tarifaDetalle(p.transportadora || 'pap', p.ciudad)?.estimado ?? true),
    transportadora: p.transportadora || 'pap',
    envio_cliente: 0,
    metodo_envio_nombre: (TRANSPORTADORAS[p.transportadora] || TRANSPORTADORAS.pap).nombre,
    metodo_pago_nombre: p.prepago ? 'Transferencia (anticipado)' : 'Efectivo COD',
    pago_anticipado: !!p.prepago,  // pagó por adelantado (transferencia verificada)
    estado_releasit: p.estado_releasit,
    // CI/RUC del pedido manual (columna opcional — ver nota de guardado tolerante abajo).
    notas: [p.notas, p.referencia_dir ? `Referencia: ${p.referencia_dir}` : ''].filter(Boolean).join('\n') || null,
  }
  // 21-10: lo que decidió el motor de courier (aunque esté apagado: queda para medir). Columnas opcionales: si no
  // existieran, el insert tolerante las saca y reintenta.
  if (p.courier_motor) { fila.courier_motor = p.courier_motor; fila.courier_regla = p.courier_regla || null }
  // 12-10: RETIRO_EN_CASA confirmado. Venta sin courier: transportadora 'otra'
  // (la columna no acepta null), flete 0 y método "Retiro en persona", que la
  // deja fuera de la planilla, las guías y la salida. Entregada si Shopify ya
  // la marcó ENTREGADO; si no, queda pendiente (sin courier).
  if (p.retiroEnPersona) {
    return {
      ...fila,
      transportadora: 'otra', costo_envio: 0, flete_estimado: false, envio_cliente: 0,
      metodo_envio_nombre: METODO_ENVIO_RETIRO,
      estado: p.entregadoRetiro ? 'entregado' : 'pendiente',
      estado_releasit: 'confirmado',
    }
  }
  return fila
}

// 21-10: completa con el motor de courier los pedidos que están por guardarse como venta NUEVA (CSV, WhatsApp, "Traer de
// Voltra"): espera las decisiones que falten (tope de 4 s por una; si fallan, el pedido queda como hoy) y deja anotado
// courier_motor / courier_regla. Con el motor activo asigna el ganador, salvo lo elegido a mano (p.transpManual).
// Las ventas ya cargadas no pasan por acá. Nunca tira.
async function aplicarMotorLote(lista) {
  try {
    await asegurarMotorConfig().catch(() => {})
    const activo = motorActivo()
    const codDe = (p) => (p.prepago != null ? !p.prepago : (p.codRuteo ?? true))
    await pedirDecisiones(lista.filter(p => p.cfg?.despachar !== false && !p.retiroEnPersona && !p.retiroConfirmado && p.ciudad)
      .map(p => paramsMotorDePedido(p, codDe(p))))
    return lista.map((p) => {
      const dec = decisionGuardada(paramsMotorDePedido(p, codDe(p)))
      // 16-11: motor activo sin respuesta (más de 4 s o error) → queda la lista de respaldo, pero MARCADO para avisar.
      if (!dec) return activo && p.cfg?.despachar !== false && !p.retiroEnPersona && !p.retiroConfirmado && p.ciudad ? { ...p, motorSinRespuesta: true } : p
      return aplicarMotorAPedido(p, dec, {
        activo,
        manual: p.transpManual ? p.transportadora : null,
        disponibles: activo ? transportadorasDisponibles(p.ciudad, { cod: codDe(p) }) : undefined,
        detalleTarifa: tarifaDetalle,
      })
    })
  } catch (e) {
    console.warn('Motor de courier no aplicado:', e?.message)
    return lista
  }
}

// 12-10: separa lo que trae "Traer pedidos de Voltra":
//   · listos: confirmados con transportadora → Ventas, como siempre.
//   · retiros: RETIRO_EN_CASA confirmados → Ventas SIN courier.
//   · sinCobertura: confirmados sin transportadora que cubra (ciudad o regla
//     de producto) → NO se insertan con PaP por defecto: decide Enrique a mano.
// 29-10: la regla única (sale_hoy.js) aplicada a un pedido de Despacho. `o.cubierto` = tiene courier que llega (o lo
// forzaste a mano); `o.prepago` = ya pagado (courier libre). Ciudad sin courier: la tabla de tarifas dice si la ciudad
// existe (sin cobertura) o no se reconoce (faltan datos: la ciudad), nunca "sin cobertura" a una ciudad mal escrita.
// → { sale, courier } | { sale: false, clave, motivo, quien, detalle } | { oculto: true } (cancelado: en ningún lado).
function salidaDePedido(p, o = {}) {
  const cubierto = o.cubierto ?? !!(p.cfg?.despachar && p.cobranzaOk)
  const prepago = o.prepago ?? !!p.pagadoShopify
  const tabla = !cubierto && !prepago && p.ciudad ? sugerirCourier(p.ciudad) : null
  const r = decidirSalida({
    cancelado: p.estado_releasit === 'cancelado',
    retiro: !!(p.retiroTag ?? p.retiroConfirmado),
    confirmado: p.confirmadoTag ?? (p.estado_releasit === 'confirmado' || p.estado_releasit === 'ayuda'),
    pagado: prepago,
    comprobante: !!p.comprobanteSinVerificar,
    faltanDatos: !!p.faltanDatosTag || !!(p.origenManual && (p.faltantes || []).length),
    direccionOk: p.direccionOk,
    courier: cubierto ? (o.transportadora ?? p.transportadora ?? 'otra') : null,
    sinCoberturaTag: !!p.sinCoberturaTag,
    pagoRequeridoTag: !!p.pagoRequeridoTag,
    sinTarifaTag: !!p.sinTarifaTag,
    // Sin la tabla cargada: con SIN_COBERTURA (lo pone pedidos-trabados solo a ciudades reconocidas) es sin cobertura;
    // si no, la ciudad está por confirmar (nunca "sin cobertura" a una ciudad que nadie reconoce).
    ciudadReconocida: tabla ? tabla.ciudad_reconocida : !!p.sinCoberturaTag,
    bloqueadoRiesgo: !!o.bloqueadoRiesgo,
    bloqueadoCiudad: !!o.bloqueadoCiudad,
    sinFlete: !!o.sinFlete,
  })
  return r
}

// 29-10: "No sale hoy" de los pedidos de Voltra que no pasan a Ventas: uno por referencia, de los últimos `dias` días,
// sin los cancelados (en ningún lado), sin los que ya salieron y sin los que ya están en Ventas.
function noSaleVoltra(pedidos, { envioPorRef = new Map(), enVentas = new Set(), forzados = new Set(), hoy = hoyParaguay(), dias = 14 } = {}) {
  const desde = new Date(Date.parse(hoy) - dias * 86400000).toISOString().slice(0, 10)
  const vistos = new Set(), out = []
  for (const p of pedidos || []) {
    const ref = String(p.n_referencia)
    if (vistos.has(ref)) continue
    vistos.add(ref)
    if (enVentas.has(ref) || forzados.has(ref) || String(p.fecha || '').slice(0, 10) < desde) continue
    const envio = envioPorRef.get(ref)?.estado_envio
    if (ENVIO_YA_SALIO.includes(envio) || envio === 'EN_PREPARACION' || envio === 'CANCELADO') continue
    const r = salidaDePedido(p, { cubierto: !!p.transportadora && !!p.cfg?.despachar })
    if (r.sale || r.oculto || r.retiro) continue
    // 05-11: el pedido viaja con la fila para poder corregirlo (lápiz) o forzar la salida desde "No sale hoy".
    out.push({ ref, pedido: p, ciudad: p.ciudad, total: p.totalOrden ?? p.total, fecha: p.fecha, clave: r.clave, motivo: r.motivo, quien: r.quien, detalle: r.detalle,
      dias: Math.max(0, Math.round((Date.parse(hoy) - Date.parse(String(p.fecha || hoy).slice(0, 10))) / 86400000)) })
  }
  return out
}

// 29-10: un paquete cancelado que el courier ya devolvió (o cerró) no es un aviso: ya no hay nada que hacer.
const estadoCourierFinal = (e) => /devuel|cancel|rendid|entregad|anulad/i.test(String(e || ''))

// 29-10: "3 los resuelve el bot · 1 el sistema · 2 vos" (para la línea de "No sale hoy").
function resumenQuien(motivos) {
  const n = { bot: 0, sistema: 0, Enrique: 0 }
  for (const m of motivos || []) if (m && n[m.quien] != null) n[m.quien]++
  return [n.bot && `${n.bot} el bot`, n.sistema && `${n.sistema} el sistema`, n.Enrique && `${n.Enrique} vos`].filter(Boolean).join(' · ')
    .replace(/^/, (n.bot || n.sistema || n.Enrique) ? 'resuelve: ' : '')
}

// 29-10: ventas pendientes de Voltra cruzadas con su pedido de Shopify (tags, cancelado, pago) → { sale, noSale }.
// Puro: `filasShopify` = [{ nombre: '#1001', tags, cancelado, fin }]. Las ventas sin pedido en Shopify (FW, WA-) salen.
function clasificarVentasPendientes(ventas, filasShopify) {
  const porRef = new Map((filasShopify || []).map(f => [normalizarRef(refVoltra(f.nombre)), f]))
  const sale = [], noSale = []
  for (const v of ventas || []) {
    const f = porRef.get(normalizarRef(v.n_referencia))
    if (!f) { sale.push(v); continue }
    const tags = listaTagsVenta(f.tags)
    if (esCancelado({ tags, cancelledAt: f.cancelado, financialStatus: f.fin })) continue // en ningún lado
    // 16-11: CREDITO (mayorista a plazo) tampoco se cobra en la puerta, igual que en "Traer pedidos de Voltra".
    const pagadoTags = pagadoPorTags(tags, '') || tags.some(t => t.includes('credito'))
    const pagado = !!v.pago_anticipado || pagadoTags
    const r = decidirSalida({
      confirmado: true, pagado, faltanDatos: tags.includes('faltan_datos'),
      courier: tags.includes('sin_cobertura') && !pagado ? null : (v.transportadora || 'pap'), sinCoberturaTag: tags.includes('sin_cobertura'),
      pagoRequeridoTag: tags.includes('pago_anticipado_requerido'),
    })
    // 16-11: la marca viaja con la venta (solo en memoria; la base no se toca) para que ventaAPedido ponga ₲0.
    // 04-12: regalo por etiqueta (REGALO_INHALADOR): la guía y la planilla lo muestran.
    const conRegalo = tags.includes('regalo_inhalador') ? { regaloInhalador: true } : {}
    if (r.sale) sale.push(pagadoTags && !v.pago_anticipado ? { ...v, pagadoShopify: true, ...conRegalo } : { ...v, ...conRegalo })
    else noSale.push({ ref: v.n_referencia, ciudad: v.ciudad, total: v.total, fecha: v.fecha, clave: r.clave, motivo: r.motivo, quien: r.quien, detalle: r.detalle,
      dias: Math.max(0, Math.round((Date.parse(hoyParaguay()) - Date.parse(String(v.fecha || hoyParaguay()).slice(0, 10))) / 86400000)) })
  }
  return { sale, noSale }
}
const listaTagsVenta = (t) => (Array.isArray(t) ? t : String(t || '').split(',')).map(x => String(x).trim().toLowerCase()).filter(Boolean)

async function separarVentasPorShopify(ventas) {
  const nombres = [...new Set((ventas || []).filter(v => /^VT-\d+$/i.test(String(v.n_referencia || ''))).map(v => `#${String(v.n_referencia).replace(/^VT-/i, '')}`))]
  if (!nombres.length) return { sale: ventas || [], noSale: [] }
  try {
    const { data, error } = await supabase.from('shopify_pedidos').select('nombre, tags, cancelado:raw->>cancelled_at, fin:raw->>financial_status').in('nombre', nombres).eq('es_borrador', false)
    if (error) throw error
    return clasificarVentasPendientes(ventas, data || [])
  } catch (e) {
    console.warn('Despacho: no se pudo cruzar Ventas con Shopify (se muestran todas):', e?.message || e)
    return { sale: ventas || [], noSale: [] }
  }
}

// 05-11 ("NO ME SALE EL DESPACHAR IGUAL"): correcciones y salida forzada desde "No sale hoy" de Desde Ventas.
// Corregir la ciudad recalcula el courier; forzar lo manda igual: con el courier que tenga, o el primero que llegue
// a la ciudad aunque no cobre ahí, o "otra". La decisión es de Enrique: lo elegido queda como manual (el motor no lo toca).
function ajustarPedidoVoltra(p, edit, forzado) {
  let q = edit ? { ...p, ...edit } : p
  if (edit?.ciudad && edit.ciudad !== p.ciudad) {
    const sug = sugerirTransportadora(q.ciudad, q.productoRuteo || q.producto_nombre, { cod: q.codRuteo !== false })
    const transportadora = sug.transportadora ?? (q.pagadoShopify ? 'otra' : null)
    q = { ...q, transportadora, cobranzaOk: transportadora != null, motivoTransportadora: sug.motivo,
      costo_envio: q.lineaPrincipal === false ? 0 : sug.tarifa }
  }
  if (forzado) {
    const t = q.transportadora || transportadorasDisponibles(q.ciudad, { cod: false }).find(x => x !== 'otra') || 'otra'
    q = { ...q, forzado: true, transpManual: true, transportadora: t, cobranzaOk: true, cfg: { ...(q.cfg || {}), despachar: true },
      costo_envio: q.lineaPrincipal === false ? 0 : (q.costo_envio ?? tarifaDe(t, q.ciudad)) }
  }
  return q
}

function separarPedidosVoltra(pedidos, envioPorRef = new Map()) {
  const listos = [], retiros = [], sinCobertura = []
  for (const p of pedidos || []) {
    if (p.retiroConfirmado) {
      retiros.push({ ...p, retiroEnPersona: true, entregadoRetiro: envioEntregado(envioPorRef.get(p.n_referencia)) })
    } else if (p.cfg?.despachar) {
      if (p.transportadora) listos.push(p)
      else sinCobertura.push(p)
    }
  }
  return { listos, retiros, sinCobertura }
}

// 12-10: "Desde Ventas" solo muestra lo que todavía tiene que salir: de la
// tienda elegida, sin salida escaneada, sin fila real en `entregas`, que no
// sea retiro en persona y que Shopify no dé como despachado/entregado.
function pendientesDesdeVentas(ventas, { tienda = 'todas', enCourier = new Set(), salidasShopify = new Set() } = {}) {
  return (ventas || []).filter(v =>
    (tienda === 'todas' || (v.tienda || 'fw') === tienda)
    && pendienteDeSalir({ ...v, estado: v.estado || 'pendiente' }, enCourier)
    && !salidasShopify.has(normalizarRef(v.n_referencia)))
}

// Shopify (Voltra): filas { nombre: '#1011', estado_envio } → refs que ya salieron.
function refsSalidasShopify(filas) {
  const set = new Set()
  for (const f of filas || []) {
    if (!ENVIO_YA_SALIO.includes(f?.estado_envio)) continue
    const r = normalizarRef(refVoltra(f?.nombre))
    if (r) set.add(r)
  }
  return set
}

// 13-10: Shopify (Voltra): filas { nombre, raw } → Map ref normalizada →
// entrega programada (estadoProgramacion). Ventas no guarda tags: "Desde
// Ventas" la cruza por referencia para mostrar la fecha y pasarla al courier.
function programadasPorRef(filas, hoy = hoyParaguay()) {
  const m = new Map()
  for (const f of filas || []) {
    const est = estadoProgramacion(programacionDesdeShopify(f?.raw, hoy), { hoy })
    const r = normalizarRef(refVoltra(f?.raw?.name || f?.nombre))
    if (est && r) m.set(r, est)
  }
  return m
}

// 21-10: JawFlex (o cualquier producto de "solo un courier") que va por el otro porque el suyo no llega: nota visible.
function NotaFallbackProducto({ ciudad, producto, cod, transportadora }) {
  const sug = sugerirTransportadora(ciudad || '', producto || '', { cod })
  if (!sug.fallbackProducto || !transportadora || sug.transportadora !== transportadora) return null
  return <div style={{ marginTop: 3, fontSize: 10, fontWeight: 700, whiteSpace: 'normal', color: 'var(--yellow)' }}>⚠ {sug.motivo}</div>
}

// 13-10: badge de la entrega programada en las listas (no frena el despacho).
function BadgeEntrega({ e }) {
  if (!e) return null
  return (
    <div style={{ marginTop: 3, fontSize: 10, fontWeight: 700, whiteSpace: 'normal', color: e.aviso ? 'var(--yellow)' : 'var(--accent)' }}>
      {e.badge}
    </div>
  )
}

export default function DespachoPagina() {
  const { toast } = useToast()
  // 16-11: el motor no respondió (4 s) para algún pedido que se carga: se avisa con las referencias (antes, en silencio).
  const avisarMotorSinRespuesta = (lista) => {
    const refs = [...new Set((lista || []).filter(p => p.motorSinRespuesta).map(p => `#${p.n_referencia}`))]
    if (refs.length) toast(`⚠ Motor sin respuesta: revisar courier de ${refs.join(', ')} (quedó el de la lista de respaldo)`, 'error')
  }
  const fileRef = useRef()

  // ── Estado CSV ─────────────────────────────────────────
  const [todos, setTodos] = useState([])
  const [cargando, setCargando] = useState(false)
  const [resultado, setResultado] = useState(null)
  const [step, setStep] = useState('upload')
  const [busqueda, setBusqueda] = useState('')
  const [nombreArchivo, setNombreArchivo] = useState('')

  // ── Modo (CSV / Ventas) ────────────────────────────────
  const [modo, setModo] = useState('csv')
  const [textoManual, setTextoManual] = useState('')
  const [procesandoManual, setProcesandoManual] = useState(false)
  const [modalSalida, setModalSalida] = useState(false)

  // ── Estado Desde Ventas ────────────────────────────────
  const [ventasPend, setVentasPend] = useState([])
  const [selVentas, setSelVentas] = useState(new Set())
  const [cargVentas, setCargVentas] = useState(false)
  const [trayendoVoltra, setTrayendoVoltra] = useState(false)
  const trayendoVoltraRef = useRef(false)   // candado: el estado tarda un render, el ref no
  // 12-10: pedidos de Voltra confirmados sin transportadora que cubra: no se pasan a Ventas.
  // 29-10: ahora es todo lo que "No sale hoy" (con motivo y quién lo resuelve), de Shopify y de Ventas.
  const [voltraNoSale, setVoltraNoSale] = useState([])
  // 05-11: correcciones y salidas forzadas de "No sale hoy" (Desde Ventas). En refs: traerPedidosVoltra las lee al correr.
  const forzadosVoltraRef = useRef(new Set())
  const edicionesVoltraRef = useRef({})
  const [editandoVoltra, setEditandoVoltra] = useState(null)
  const [ventasNoSale, setVentasNoSale] = useState([])
  // 28-10 (caso #1089: se retiró y cobró en la oficina y nunca se registró): retiros en persona confirmados sin cerrar.
  const [retirosAbiertos, setRetirosAbiertos] = useState([])
  const [formRetiro, setFormRetiro] = useState({})
  const [cerrandoRetiro, setCerrandoRetiro] = useState(null)
  async function cargarRetirosAbiertos() {
    const desde = new Date(Date.now() - 60 * 86400000).toISOString()
    const { data, error } = await supabase.from('shopify_pedidos')
      .select('shopify_order_id, nombre, es_borrador, raw, estado_envio, entregado_en, tags, total, creado_en')
      .contains('tags', ['RETIRO_EN_CASA', 'CONFIRMADO']).gte('creado_en', desde)
    if (error) { console.warn('retiros abiertos:', error.message); return }
    setRetirosAbiertos((data || []).filter(f => !f.es_borrador && !f.raw?.cancelled_at &&
      !(f.tags || []).some(t => /^RETIRADO_|^REEMPLAZADO_POR_/i.test(t))))
  }
  useEffect(() => { cargarRetirosAbiertos() }, [])
  // "Retirado y cobrado": Shopify (función retiro-cobrado: pagado + etiquetas + preparado sin aviso) y la venta con el
  // mismo armado de Despacho (retiro: transportadora 'otra', flete 0, entregada en la fecha elegida, stock descontado).
  async function cerrarRetiro(fila) {
    const f = formRetiro[fila.shopify_order_id] || {}
    const fecha = f.fecha || hoyParaguay(), medio = f.medio || 'efectivo'
    if (!window.confirm(`${fila.nombre}: ¿lo retiró el ${fecha} y pagó por ${medio}? Se marca pagado y preparado en Shopify (sin aviso al cliente) y se carga la venta entregada.`)) return
    setCerrandoRetiro(fila.shopify_order_id)
    try {
      const { data, error } = await supabase.functions.invoke('retiro-cobrado', { body: { pedido: fila.nombre, fecha, medio } })
      if (error || !data?.ok) throw new Error(data?.error || error?.message || 'no respondió')
      const { data: catalogo, error: errCat } = await supabase.from('productos')
        .select('id, nombre, costo_unit, precio_1u, precio_2u, precio_3u, es_combo, grupo_envio').eq('activo', true)
      if (errCat) throw errCat
      const pedidos = agruparFilasPorReferencia(filasCsvDesdePedidoShopify(fila)).flatMap(mapearGrupoAPedidos)
      const nota = `Retirado en la oficina el ${fecha} y cobrado por ${medio} (botón Retirado y cobrado).`
      const filas = pedidos.map(p => ({
        ...filaVentaDePedido({ ...p, fecha, prepago: medio === 'transferencia', retiroEnPersona: true, entregadoRetiro: true }, catalogo || []),
        ...(medio === 'efectivo' ? { metodo_pago_nombre: 'Efectivo (retiro en oficina)', pago_anticipado: false } : {}),
        notas: nota,
      }))
      const ref = filas[0]?.n_referencia
      const { data: ya, error: errYa } = await supabase.from('ventas').select('id').eq('n_referencia', ref).is('deleted_at', null)
      if (errYa) throw errYa
      if ((ya || []).length) {
        const { error: eu } = await supabase.from('ventas').update({
          estado: 'entregado', fecha, transportadora: 'otra', costo_envio: 0, flete_estimado: false, metodo_envio_nombre: METODO_ENVIO_RETIRO,
          metodo_pago_nombre: filas[0].metodo_pago_nombre, pago_anticipado: filas[0].pago_anticipado, notas: nota,
        }).in('id', ya.map(v => v.id))
        if (eu) throw eu
      } else {
        const { error: ei } = await supabase.from('ventas').insert(filas)
        if (ei) throw ei
      }
      toast(`${fila.nombre} cerrado: retirado ${fecha}, ${medio}.${data.notas?.length ? ' Ojo: ' + data.notas.join('; ') : ''}`, data.notas?.length ? 'info' : 'success')
      await cargarRetirosAbiertos()
    } catch (e) {
      toast(`${fila.nombre}: no se pudo cerrar el retiro (${e.message || e}). Si Shopify ya quedó pagado, la venta se carga con "Traer pedidos de Voltra".`, 'error')
    } finally { setCerrandoRetiro(null) }
  }
  // 21-10: ventas de pedidos cancelados en Shopify que YA están en el courier (no se cancelan solas).
  const [canceladosEnCourier, setCanceladosEnCourier] = useState([])
  const [busqVentas, setBusqVentas] = useState('')
  // 21-10: pedidos confirmados de más de 24 h que todavía no salieron (vista pedidos_parados). Si la vista falla, queda vacío.
  const [pedidosParados, setPedidosParados] = useState([])

  // ── Memos CSV ──────────────────────────────────────────
  // Pedidos que el usuario fuerza a despachar aunque la ciudad no matchee
  // cobranza (porque él sabe que PaP igual llega, o corrigió el nombre).
  const [forzados, setForzados] = useState(new Set())

  // Pedidos que el cliente PAGÓ POR ADELANTADO (transferencia verificada en
  // WhatsApp). El repartidor no cobra: la guía dice "YA PAGADO" y la cabecera
  // va con importe 0. El usuario los marca a mano acá.
  const [prepagos, setPrepagos] = useState(new Set())

  // Historial de riesgo de clientes (tel normalizado → historial). Se llena al
  // cargar el CSV. Vacío = todos OK (sin datos, beneficio de la duda).
  const [historialRiesgo, setHistorialRiesgo] = useState(new Map())
  // Pedidos que el admin habilitó manualmente pese al riesgo (override).
  const [riesgoHabilitado, setRiesgoHabilitado] = useState(new Set())
  // Transportadora elegida a mano por pedido (pisa la sugerencia automática).
  const [transpOverride, setTranspOverride] = useState({})
  // Costo de flete tipeado a mano cuando la transportadora es 'otra' (no hay
  // tarifario para un courier arbitrario).
  const [costoOtraManual, setCostoOtraManual] = useState({})
  // Correcciones hechas a mano sobre un pedido del CSV/WhatsApp antes de
  // cargarlo (típico: el cliente escribió mal su ciudad). Se guardan por
  // referencia y se aplican en el memo, así el ruteo se RECALCULA con el dato
  // corregido en vez de quedar con la transportadora de la ciudad equivocada.
  const [ediciones, setEdiciones] = useState({})
  const [editando, setEditando] = useState(null)   // pedido abierto en el modal
  // Historial de entrega por ciudad + ciudades forzadas a mano por el admin.
  const [historialCiudad, setHistorialCiudad] = useState(new Map())
  const [ciudadHabilitada, setCiudadHabilitada] = useState(new Set())
  // 20-10: tabla de tarifas por courier y ciudad. Se carga al iniciar la app; si todavía no estaba (p. ej. la app
  // arrancó sin sesión), se pide acá. Mientras no carga, rige el flete plano de Config, como antes.
  const [tarifasListas, setTarifasListas] = useState(false)
  useEffect(() => {
    let vivo = true
    asegurarTarifasCourier().then(ok => { if (vivo) setTarifasListas(ok) })
    return () => { vivo = false }
  }, [])

  // 21-10: MOTOR DE COURIER. motorOn = interruptor (config 'motor_courier'); motorVer sube cada vez que llegan decisiones
  // (así los memos releen la caché). Apagado: solo muestra la sugerencia. Si el interruptor o la rpc fallan, todo sigue como hoy.
  const [motorOn, setMotorOn] = useState(() => motorActivo())
  const [motorVer, setMotorVer] = useState(0)
  useEffect(() => {
    let vivo = true
    asegurarMotorConfig().then(() => { if (vivo) setMotorOn(motorActivo()) }, () => {})
    return () => { vivo = false }
  }, [])

  // Aplica los overrides: despacho forzado + marca de prepago + riesgo cliente.
  // Todo esto está indexado por n_referencia y vale SOLO para el archivo que
  // está en pantalla. Si no se limpia, una marca "YA PAGADO", una tarifa
  // manual o una corrección de ciudad del archivo anterior se le pegan a un
  // pedido distinto que casualmente tenga la misma referencia.
  const limpiarMarcasDelArchivo = () => {
    setForzados(new Set())
    setPrepagos(new Set())
    setRiesgoHabilitado(new Set())
    setCiudadHabilitada(new Set())
    setTranspOverride({})
    setCostoOtraManual({})
    setEdiciones({})
  }

  const todosConOverride = useMemo(
    () => todos.map(pOriginal => {
      // 1) Se aplican las correcciones manuales ANTES de cualquier cálculo.
      const edit = ediciones[pOriginal.n_referencia]
      let p = edit ? { ...pOriginal, ...edit } : pOriginal
      // 20-10: PaP no cobra contra entrega en todas sus ciudades: el ruteo depende de si ya está pagado
      // (misma regla que el campo prepago de abajo).
      const cod = !(p.pagadoShopify ? !prepagos.has(p.n_referencia) : prepagos.has(p.n_referencia))
      // 2) Si se corrigió la ciudad, el ruteo se recalcula por completo: la
      //    ciudad decide cobertura, transportadora y tarifa. Sin esto, el
      //    pedido quedaría con los datos de la ciudad equivocada.
      if (edit && edit.ciudad && edit.ciudad !== pOriginal.ciudad) {
        const sug = sugerirTransportadora(p.ciudad, p.productoRuteo || p.producto_nombre, { cod })
        const faltantes = []
        if (!p.cliente_nombre) faltantes.push('nombre')
        if (!p.telefono) faltantes.push('teléfono')
        if (!p.direccion) faltantes.push('dirección')
        p = {
          ...p,
          transportadora: sug.transportadora,
          motivoTransportadora: sug.motivo,
          bloqueadoPorProducto: !!sug.bloqueadoPorProducto,
          fallbackProducto: !!sug.fallbackProducto,
          costo_envio: p.lineaPrincipal === false ? 0 : sug.tarifa,
          cobranzaOk: sug.transportadora != null,
          faltantes,
          despachar: p.cfg?.despachar !== false && sug.transportadora != null && faltantes.length === 0,
        }
      } else if (p.codRuteo != null && p.codRuteo !== cod) {
        // 20-10: se marcó o desmarcó "ya pagado" en pantalla: se vuelve a rutear con ese supuesto
        // (ej. San Juan Nepomuceno: contra entrega no va por PaP; ya pagado, sí).
        const sug = sugerirTransportadora(p.ciudad, p.productoRuteo || p.producto_nombre, { cod })
        p = {
          ...p,
          transportadora: sug.transportadora,
          motivoTransportadora: sug.motivo,
          bloqueadoPorProducto: !!sug.bloqueadoPorProducto,
          fallbackProducto: !!sug.fallbackProducto,
          costo_envio: p.lineaPrincipal === false ? 0 : sug.tarifa,
          cobranzaOk: sug.transportadora != null,
          despachar: p.cfg?.despachar !== false && sug.transportadora != null && (!p.origenManual || !(p.faltantes || []).length),
        }
      }
      p = { ...p, editado: !!edit }
      // 21-10: motor de courier. Apagado: solo anota la decisión (sugerencia + registro). Activo: asigna el ganador salvo
      // que Enrique haya elegido a mano (transpOverride gana siempre) o el courier no cubra la ciudad.
      const paramsMotor = paramsMotorDePedido(p, cod)
      const decMotor = decisionGuardada(paramsMotor)
      // 16-11: motor activo que no respondió (4 s o error) → aviso visible en la fila, no la lista vieja en silencio.
      if (!decMotor && motorOn && p.cfg?.despachar !== false && !p.retiroConfirmado && p.ciudad && estadoDecision(paramsMotor) === 'fallo') {
        p = { ...p, motorSinRespuesta: true }
      }
      if (decMotor) {
        p = aplicarMotorAPedido(p, decMotor, {
          activo: motorOn,
          manual: transpOverride[p.n_referencia] || null,
          disponibles: motorOn ? transportadorasDisponibles(p.ciudad, { cod }) : undefined,
          detalleTarifa: tarifaDetalle,
        })
      }
      const tel = normalizarTel(p.telefono)
      const ev = evaluarRiesgo(historialRiesgo.get(tel))
      const habilitado = riesgoHabilitado.has(p.n_referencia)
      // Un pedido bloqueado por riesgo NO se despacha salvo que el admin lo habilite.
      const bloqueadoPorRiesgo = ev.nivel === 'bloqueado' && !habilitado
      const despacharBase = (p.despachar || forzados.has(p.n_referencia))
      // Transportadora: la elegida a mano, o la sugerida por ciudad.
      const transportadora = transpOverride[p.n_referencia] || p.transportadora
      const detalleTarifa = transportadora && transportadora !== 'otra' ? tarifaDetalle(transportadora, p.ciudad) : null
      const tarifa = transportadora === 'otra'
        ? (parseInt(costoOtraManual[p.n_referencia]) || 0)
        : (detalleTarifa?.precio ?? null)
      // Riesgo de la CIUDAD con esa transportadora (0% de entrega = plata quemada).
      const evCiudad = evaluarCiudad(historialCiudad, p.ciudad, transportadora)
      const ciudadOk = ciudadHabilitada.has(p.n_referencia)
      const bloqueadoPorCiudad = evCiudad.nivel === 'bloqueado' && !ciudadOk
      const sinFleteOtra = faltaFleteOtra(transportadora, costoOtraManual[p.n_referencia])
      // Pagado en Shopify → prepago por defecto; tocar el botón lo invierte (el Set guarda los cambios a mano).
      const prepago = p.pagadoShopify ? !prepagos.has(p.n_referencia) : prepagos.has(p.n_referencia)
      // 29-10: la regla única decide si sale hoy (y, si no, el motivo y quién lo resuelve). "Forzar" sigue valiendo
      // para la cobertura; riesgo de cliente o de ciudad y el flete de "otra" frenan como antes.
      const regla = salidaDePedido(p, { cubierto: despacharBase, prepago, transportadora, bloqueadoRiesgo: bloqueadoPorRiesgo, bloqueadoCiudad: bloqueadoPorCiudad, sinFlete: sinFleteOtra })
      return {
        ...p,
        faltantes: sinFleteOtra ? [...(p.faltantes || []), 'flete de otra transportadora'] : p.faltantes,
        riesgo: ev,
        riesgoHabilitado: habilitado,
        bloqueadoPorRiesgo,
        riesgoCiudad: evCiudad,
        ciudadHabilitada: ciudadOk,
        bloqueadoPorCiudad,
        despachar: regla.sale === true,
        noSale: regla.sale ? null : regla,
        oculto: !!regla.oculto,
        forzado: forzados.has(p.n_referencia),
        prepago,
        // Pagado sin courier con cobranza: va por el que llegue ("otra", courier libre), como dice la regla del 27-10.
        transportadora: transportadora || (regla.courier === 'libre' ? 'otra' : transportadora),
        transpManual: !!transpOverride[p.n_referencia],
        // Si la transportadora elegida no cubre la ciudad, tarifa queda null y
        // se avisa en la UI en vez de guardar un costo inventado.
        // Las líneas secundarias de un pedido multiproducto van en 0: es una
        // sola caja y un solo flete.
        costo_envio: p.lineaPrincipal === false ? 0 : tarifa,
        flete_estimado: p.lineaPrincipal === false ? false : !!detalleTarifa?.estimado,
      }
    }),
    // tarifasListas: cuando termina de cargar la tabla de tarifas, se recalcula el flete con ella.
    [todos, forzados, prepagos, historialRiesgo, riesgoHabilitado, transpOverride, historialCiudad, ciudadHabilitada, costoOtraManual, ediciones, tarifasListas, motorOn, motorVer]
  )

  // 21-10: pide la decisión del motor de cada pedido a despachar (en paralelo, una vez por clave; la caché evita repetir).
  // Se basa en lo mismo que el memo de arriba (ediciones y prepagos), pero sin depender de él.
  const paramsMotorCsv = useMemo(() => {
    const out = []
    for (const pO of todos) {
      const edit = ediciones[pO.n_referencia]
      const p = edit ? { ...pO, ...edit } : pO
      if (p.cfg?.despachar === false || p.retiroConfirmado || !p.ciudad) continue
      const cod = !(p.pagadoShopify ? !prepagos.has(p.n_referencia) : prepagos.has(p.n_referencia))
      out.push(paramsMotorDePedido(p, cod))
    }
    return out
  }, [todos, ediciones, prepagos])
  useEffect(() => {
    let vivo = true
    pedirDecisiones(paramsMotorCsv, { activo: () => vivo, alTerminarTanda: () => setMotorVer(v => v + 1) }).catch(() => {})
    return () => { vivo = false }
  }, [paramsMotorCsv])

  // 12-10: PRIORIDAD primero (lista, cabecera y guías salen en este orden).
  const paraDespacho = useMemo(() => ordenarPorPrioridad(todosConOverride.filter(p => p.despachar)), [todosConOverride])
  // 29-10: "No sale hoy" = lo que no sale, sin los cancelados (esos no se muestran en ningún lado).
  const excluidos = useMemo(() => todosConOverride.filter(p => !p.despachar && !p.oculto), [todosConOverride])

  const toggleForzar = (ref) => {
    setForzados(prev => {
      const s = new Set(prev)
      if (s.has(ref)) s.delete(ref); else s.add(ref)
      return s
    })
  }

  const togglePrepago = (ref) => {
    setPrepagos(prev => {
      const s = new Set(prev)
      if (s.has(ref)) s.delete(ref); else s.add(ref)
      return s
    })
  }

  // El admin habilita (o vuelve a bloquear) un pedido marcado por riesgo.
  // Forzar el envío a una ciudad bloqueada (decisión consciente del admin).
  const toggleCiudad = (ref) => {
    setCiudadHabilitada(prev => {
      const s = new Set(prev)
      if (s.has(ref)) s.delete(ref); else s.add(ref)
      return s
    })
  }

  const toggleRiesgo = (ref) => {
    setRiesgoHabilitado(prev => {
      const s = new Set(prev)
      if (s.has(ref)) s.delete(ref); else s.add(ref)
      return s
    })
  }
  const stats = useMemo(() => ({
    confirmados: todos.filter(p => p.estado_releasit === 'confirmado').length,
    ayuda: todos.filter(p => p.estado_releasit === 'ayuda').length,
    pending: todos.filter(p => p.estado_releasit === 'pending').length,
    cancelados: todos.filter(p => p.estado_releasit === 'cancelado').length,
    // Confirmados/ayuda pero de ciudad SIN cobranza PaP (no se pueden despachar)
    // Confirmados/ayuda de ciudad SIN cobranza que NO fueron forzados a despachar
    fueraCobertura: todos.filter(p => p.cfg.despachar && !p.cobranzaOk && !forzados.has(p.n_referencia)).length,
    // De los que se despachan, cuántos pagaron por adelantado (transferencia)
    prepagos: paraDespacho.filter(p => p.prepago).length,
    montoPrepago: paraDespacho.filter(p => p.prepago).reduce((s, p) => s + (p.total || 0), 0),
    // Clientes riesgosos entre los pedidos del CSV
    bloqueados: todosConOverride.filter(p => p.riesgo?.nivel === 'bloqueado' && !p.riesgoHabilitado).length,
    enRiesgo: todosConOverride.filter(p => p.riesgo?.nivel === 'riesgo').length,
    total: todos.length,
    valorDespacho: paraDespacho.reduce((s, p) => s + p.total, 0),
    ticketProm: paraDespacho.length ? Math.round(paraDespacho.reduce((s, p) => s + p.total, 0) / paraDespacho.length) : 0,
  }), [todos, todosConOverride, paraDespacho, forzados])
  const porProducto = useMemo(() => {
    const m = {}
    paraDespacho.forEach(p => { const t = getTipo(p.producto_nombre); m[t] = (m[t] || 0) + p.cantidad })
    return Object.entries(m).sort((a, b) => b[1] - a[1])
  }, [paraDespacho])
  const porCiudad = useMemo(() => {
    const m = {}
    paraDespacho.forEach(p => { const c = p.ciudad || 'Sin ciudad'; m[c] = (m[c] || 0) + 1 })
    return Object.entries(m).sort((a, b) => b[1] - a[1])
  }, [paraDespacho])
  const conFaltantes = useMemo(() => paraDespacho.filter(p => p.faltantes.length > 0), [paraDespacho])
  const tablaFiltrada = useMemo(() => {
    // 12-10: PRIORIDAD primero en la lista.
    // 29-10: cancelados o anulados no aparecen en ningún lado.
    const visibles = todosConOverride.filter(p => !p.oculto)
    if (!busqueda.trim()) return ordenarPorPrioridad(visibles)
    const q = busqueda.toLowerCase()
    return ordenarPorPrioridad(visibles).filter(p =>
      p.cliente_nombre.toLowerCase().includes(q) ||
      p.ciudad.toLowerCase().includes(q) ||
      p.n_referencia.includes(q) ||
      p.telefono.includes(q) ||
      getTipo(p.producto_nombre).toLowerCase().includes(q)
    )
  }, [todosConOverride, busqueda])

  // ── Procesar el texto pegado de WhatsApp → pedidos ──────
  const procesarPedidosManual = async () => {
    const bloques = dividirBloquesManual(textoManual)
    if (!bloques.length) {
      toast('No se encontró ningún pedido — cada uno necesita "Nombre completo:"', 'error')
      return
    }
    setProcesandoManual(true)
    try {
      // Sin catálogo los precios y productos salían en 0 sin aviso: se corta.
      const { data: catalogo, error: errCat } = await supabase
        .from('productos').select('id, nombre, costo_unit, grupo_envio, precio_1u, precio_2u, precio_3u')
        .eq('activo', true)
      if (errCat) throw new Error('no se pudo leer el catálogo (' + errCat.message + ')')

      // Próximo número de la serie WA-: se toma el mayor ya usado en toda la
      // base (no solo lo que está en pantalla) para no repetir nunca, ni
      // siquiera entre sesiones distintas. Se pide solo el máximo: traer todas
      // cortaba en 1.000 filas y podía repetir números. El orden es de texto,
      // vale mientras la serie use 4 dígitos (WA-0001…WA-9999).
      const { data: maxWA, error: errWA } = await supabase
        .from('ventas').select('n_referencia').like('n_referencia', 'WA-%')
        .order('n_referencia', { ascending: false }).limit(1)
      if (errWA) throw new Error('no se pudo leer la serie WA- (' + errWA.message + ')')
      let siguiente = siguienteNumeroWA(maxWA?.[0]?.n_referencia)

      const pedidos = bloques.map(bloque => {
        const nRef = `WA-${String(siguiente).padStart(4, '0')}`
        siguiente++
        return parsearPedidoManual(bloque, catalogo || [], nRef)
      })

      limpiarMarcasDelArchivo()
      limpiarCacheMotor()
      setTodos(pedidos)
      setStep('preview')
      toast(`${pedidos.length} pedido${pedidos.length > 1 ? 's' : ''} procesado${pedidos.length > 1 ? 's' : ''}`, 'success')
    } catch (e) {
      toast('Error procesando el texto: ' + e.message, 'error')
    } finally {
      setProcesandoManual(false)
    }
  }

  // ── Memos Ventas ───────────────────────────────────────
  // 29-10: "No sale hoy" en Desde Ventas = pedidos de Voltra que no pasaron a Ventas + ventas cuyo pedido ya no sale.
  const noSaleVentas = useMemo(() => {
    const vistos = new Set(), out = []
    for (const x of [...ventasNoSale, ...voltraNoSale]) {
      const k = normalizarRef(x.ref)
      if (vistos.has(k)) continue
      vistos.add(k); out.push(x)
    }
    // Lo que resuelve Enrique primero; después el sistema y el bot (eso se mueve solo).
    const orden = { Enrique: 0, sistema: 1, bot: 2 }
    return out.sort((a, b) => (orden[a.quien] ?? 3) - (orden[b.quien] ?? 3) || (b.dias ?? 0) - (a.dias ?? 0))
  }, [ventasNoSale, voltraNoSale])
  const ventasFiltradas = useMemo(() => {
    // 12-10: lo pagado por adelantado (pago con prioridad) primero.
    const base = ordenarPorPrioridad(ventasPend.map(v => ({ ...v, prioridad: !!v.pago_anticipado || !!v.pagadoShopify })))
    if (!busqVentas.trim()) return base
    const q = busqVentas.toLowerCase()
    return base.filter(v =>
      (v.cliente_nombre || '').toLowerCase().includes(q) ||
      (v.ciudad || '').toLowerCase().includes(q) ||
      (v.n_referencia || '').includes(q) ||
      (v.cliente_telefono || '').includes(q) ||
      (v.producto_nombre || '').toLowerCase().includes(q)
    )
  }, [ventasPend, busqVentas])
  const pedidosSeleccionados = useMemo(
    () => ordenarPorPrioridad(ventasPend.filter(v => selVentas.has(v.id)).map(ventaAPedido)),
    [ventasPend, selVentas]
  )
  const todosSeleccionados = ventasFiltradas.length > 0 && ventasFiltradas.every(v => selVentas.has(v.id))
  const valorSeleccionado = pedidosSeleccionados.reduce((s, p) => s + p.total, 0)

  // 21-10: motor de courier en "Desde Ventas". Las ventas ya cargadas NUNCA se reasignan (se respeta v.transportadora):
  // acá el motor solo muestra su sugerencia por pedido. Una decisión por pedido (todas sus líneas = una caja).
  const infoMotorVentas = useMemo(() => infoPorReferencia(ventasPend, transportadoraForzada), [ventasPend])
  const paramsMotorVentas = useMemo(() => {
    const vistos = new Set(), out = []
    for (const v of ventasPend) {
      const ref = String(v.n_referencia ?? '')
      if (!ref || vistos.has(ref) || !v.ciudad || v.metodo_envio_nombre === METODO_ENVIO_RETIRO) continue
      vistos.add(ref)
      out.push(paramsMotorDeVenta(v, infoMotorVentas.get(ref)))
    }
    return out
  }, [ventasPend, infoMotorVentas])
  useEffect(() => {
    let vivo = true
    if (modo === 'ventas') pedirDecisiones(paramsMotorVentas, { activo: () => vivo, alTerminarTanda: () => setMotorVer(x => x + 1) }).catch(() => {})
    return () => { vivo = false }
  }, [paramsMotorVentas, modo])
  const decisionDeVenta = (v) => decisionGuardada(paramsMotorDeVenta(v, infoMotorVentas.get(String(v.n_referencia ?? ''))))   // se relee en cada render: motorVer lo dispara

  // ── Handlers CSV ───────────────────────────────────────
  const handleFile = (file) => {
    if (!file?.name.endsWith('.csv')) { toast('Solo archivos .csv', 'error'); return }
    limpiarMarcasDelArchivo()
    limpiarCacheMotor()   // 21-10: archivo nuevo → decisiones del motor frescas
    setNombreArchivo(file.name)
    const reader = new FileReader()
    reader.onload = (e) => {
      const rows = parseCSVRobust(e.target.result)
      const mapped = agruparFilasPorReferencia(rows).flatMap(mapearGrupoAPedidos).filter(p => p.producto_nombre)
      if (!mapped.length) { toast('No se encontraron pedidos válidos en el CSV', 'error'); return }
      setTodos(mapped)
      setStep('preview')
      setResultado(null)
      setBusqueda('')
      cargarHistorialRiesgo(mapped)  // evaluar riesgo de los clientes del CSV
      toast(`${mapped.length} pedidos procesados`, 'success')
    }
    reader.readAsText(file)
  }

  // Historial de riesgo de los clientes del CSV. Se cruza el teléfono de cada
  // pedido contra el historial de ventas/entregas para detectar clientes que
  // no reciben (devoluciones repetidas).
  const cargarHistorialRiesgo = async (pedidos) => {
    try {
      // Teléfonos únicos del CSV
      const tels = [...new Set(pedidos.map(p => normalizarTel(p.telefono)).filter(Boolean))]
      if (!tels.length) { setHistorialRiesgo(new Map()); return }

      // Traer las ventas históricas de esos clientes (columnas livianas)
      const ventasHist = await fetchAll(() => supabase.from('ventas')
        .select('cliente_telefono, n_referencia, estado, fecha, producto_nombre')
        .is('deleted_at', null).in('cliente_telefono', tels), { columnaOrden: 'fecha' })

      // Estado real de PaP para esas ventas (más preciso que ventas.estado)
      const refs = [...new Set((ventasHist || []).map(v => v.n_referencia).filter(Boolean))]
      let estadoPaP = {}
      if (refs.length) {
        try {
          const ents = await fetchAll(() => supabase.from('entregas')
            .select('n_referencia, nro_guia_ref, estado_pap, motivo')
            .in('n_referencia', refs), { columnaOrden: 'nro_guia_pap' })
          for (const eItem of (ents || [])) {
            const k = normRefRiesgo(eItem.n_referencia) || normRefRiesgo(eItem.nro_guia_ref)
            if (k) estadoPaP[k] = categoriaPaP(eItem.estado_pap, eItem.motivo)
          }
        } catch (err) { /* si falla, se usa ventas.estado */ }
      }
      setHistorialRiesgo(construirHistorialClientes(ventasHist || [], estadoPaP))
    } catch (e) {
      setHistorialRiesgo(new Map())  // ante cualquier error, no bloquear nada
    }

    // ── Historial de entrega POR CIUDAD (para bloquear ciudades que no entregan) ──
    // Se carga aparte y con su propio try: si falla, no se bloquea ninguna ciudad.
    try {
      const [ents, vts] = await Promise.all([
        fetchAllSafe(() => supabase.from('entregas').select('n_referencia, ciudad, estado_pap, motivo'), { columnaOrden: 'nro_guia_pap' }),
        // Se pagina por id (único): n_referencia se repite en pedidos
        // multiproducto y paginar por ella puede saltear o repetir filas.
        fetchAllSafe(() => supabase.from('ventas').select('n_referencia, transportadora').is('deleted_at', null), { columnaOrden: 'id' }),
      ])
      const listaEnt = (ents?.data ?? ents) || []
      const listaVta = (vts?.data ?? vts) || []
      // La transportadora sale de la VENTA (ahí se decidió al despachar).
      const transpPorRef = {}
      listaVta.forEach(v => {
        const k = normRefRiesgo(v.n_referencia)
        if (k) transpPorRef[k] = v.transportadora || 'pap'
      })
      const paraHist = listaEnt.map(e => ({
        n_referencia: e.n_referencia,
        ciudad: e.ciudad,
        categoria: categoriaPaP(e.estado_pap, e.motivo),
      }))
      setHistorialCiudad(construirHistorialCiudades(paraHist, transpPorRef))
    } catch (e) {
      setHistorialCiudad(new Map())
    }
  }

  const cargarVentas = async () => {
    if (!paraDespacho.length) return
    setCargando(true)
    let ok = 0, fail = 0
    try {
      const histRegistros = deduplicarHistorico(todos
        .filter(p => p.n_referencia)
        .map(p => ({
          n_referencia: p.n_referencia,
          fecha: p.fecha,
          mes: (p.fecha || '').slice(0, 7),
          estado_releasit: p.estado_releasit,
          total: p.total,
          producto: getTipo(p.producto_nombre),
          ciudad: p.ciudad,
        })))
      const { error: errHist } = await supabase
        .from('pedidos_releasit')
        .upsert(histRegistros, { onConflict: 'n_referencia' })
      if (errHist) throw errHist
    } catch (e) {
      // No bloquea la carga de ventas, pero se avisa: antes fallaba en silencio.
      console.warn('Histórico Releasit no guardado:', e?.message)
      toast('Histórico Releasit no guardado: ' + (e?.message || ''), 'error')
    }

    const refs = paraDespacho.map(p => p.n_referencia).filter(Boolean)
    // Se cuenta CUÁNTAS líneas de cada referencia ya existen en la base — no
    // un simple sí/no. Un pedido de 2 productos son 2 filas con la MISMA
    // referencia: con un Set booleano, la segunda línea se marcaría como
    // "duplicada" de la primera y se perdería. Contando, además, un CSV viejo
    // (de antes de este fix) que solo cargó la primera línea se puede volver
    // a subir para recuperar la línea que faltaba, sin duplicar la que ya está.
    // Si este chequeo falla NO se sigue: cargar "sin filtro" duplicaba ventas
    // y descontaba stock dos veces. Las borradas no cuentan como existentes.
    let countExistentePorRef = new Map()
    try {
      const { data, error } = await supabase.from('ventas').select('n_referencia')
        .in('n_referencia', refs).is('deleted_at', null)
      if (error) throw error
      ;(data || []).forEach(d => {
        const r = String(d.n_referencia)
        countExistentePorRef.set(r, (countExistentePorRef.get(r) || 0) + 1)
      })
    } catch (e) {
      setCargando(false)
      toast('No se pudo verificar duplicados, no se cargó nada: ' + (e?.message || ''), 'error')
      return
    }

    // Set simple derivado del conteo — para el chequeo de "esta ref ya existe"
    // (marcar prepago en ventas ya cargadas), que no necesita el conteo fino.
    const refsExistentes = new Set(countExistentePorRef.keys())

    const vistosPorRef = new Map()   // cuántas líneas de esta ref ya se procesaron EN ESTE lote
    let nuevas = []
    const duplicados = []
    for (const p of paraDespacho) {
      const ref = String(p.n_referencia)
      const yaExistentes = countExistentePorRef.get(ref) || 0
      const vistasEnLote = vistosPorRef.get(ref) || 0
      if (vistasEnLote < yaExistentes) { duplicados.push(ref) }
      else { nuevas.push(p) }
      vistosPorRef.set(ref, vistasEnLote + 1)
    }

    // Ventas que YA estaban cargadas pero ahora marcaste como prepago:
    // actualizar su flag para que reportes y guías queden consistentes.
    const prepagoExistentes = paraDespacho
      .filter(p => p.prepago && refsExistentes.has(String(p.n_referencia)))
      .map(p => String(p.n_referencia))
    if (prepagoExistentes.length) {
      // 12-10: por tienda (el 1003 de FW no es el VT-1003) y mirando `error`:
      // supabase no tira excepción, antes una falla pasaba en silencio.
      const porTienda = new Map()
      for (const p of paraDespacho) {
        if (!p.prepago || !refsExistentes.has(String(p.n_referencia))) continue
        const t = p.tienda || 'fw'
        if (!porTienda.has(t)) porTienda.set(t, new Set())
        porTienda.get(t).add(String(p.n_referencia))
      }
      for (const [t, refsT] of porTienda) {
        const { error: errPre } = await supabase.from('ventas')
          .update({ pago_anticipado: true, metodo_pago_nombre: 'Transferencia (anticipado)' })
          .eq('tienda', t).in('n_referencia', [...refsT]).is('deleted_at', null)
        if (errPre) {
          console.warn('No se pudo actualizar prepago existentes:', errPre.message)
          toast('No se pudo marcar como pagadas por adelantado las ventas ya cargadas: ' + (errPre.message || ''), 'error')
        }
      }
    }

    if (!nuevas.length) {
      setResultado({ ok: 0, fail: 0, duplicados })
      setCargando(false)
      toast(`Todas ya estaban cargadas (${duplicados.length} duplicados)`, 'error')
      return
    }

    // Sin catálogo las ventas se guardaban con costo_prod 0 (ganancia inflada):
    // se corta la carga y se avisa.
    let catalogo = []
    try {
      const { data, error } = await supabase.from('productos').select('id, nombre, costo_unit').eq('activo', true)
      if (error) throw error
      catalogo = data || []
    } catch (e) {
      setCargando(false)
      toast('No se pudo leer el catálogo, no se cargó nada: ' + (e?.message || ''), 'error')
      return
    }

    // 21-10: motor de courier. Anota courier_motor/courier_regla y, si está ACTIVO, asigna el ganador a lo que todavía no
    // tenía decisión a tiempo (lo elegido a mano no se toca). Si el motor deja un pedido sin cobertura que antes tenía
    // courier, NO se carga (no se lo manda por PaP sin cobranza): queda para decidir a mano.
    const nuevasAntes = nuevas
    const nuevasMotor = await aplicarMotorLote(nuevasAntes)
    avisarMotorSinRespuesta(nuevasMotor)
    const sinCoberturaMotor = nuevasMotor.filter((p, i) => nuevasAntes[i].transportadora && !p.transportadora)
    if (sinCoberturaMotor.length) {
      nuevas = nuevasMotor.filter((p, i) => !(nuevasAntes[i].transportadora && !p.transportadora))
      toast(`${new Set(sinCoberturaMotor.map(p => p.n_referencia)).size} pedido(s) sin cobertura según el motor de courier: no se cargaron (pago anticipado o decidir a mano)`, 'error')
      if (!nuevas.length) { setResultado({ ok: 0, fail: 0, duplicados }); setCargando(false); return }
    } else {
      nuevas = nuevasMotor
    }

    const ventasArr = nuevas.map(p => filaVentaDePedido(p, catalogo))
    const insertadas = []   // solo las filas que la base aceptó (para los placeholders de Lucero)
    for (let i = 0; i < ventasArr.length; i += 50) {
      // Guardado tolerante: si la tabla todavía no tiene alguna columna opcional (`notas`, `courier_motor`…; falta correr
      // la migración), se reintenta sin ese campo en vez de perder el lote entero — igual patrón que ya usamos para Lucero.
      const { error, filas: chunk } = await insertarTolerante(supabase, 'ventas', ventasArr.slice(i, i + 50))
      if (error) fail += chunk.length
      else { ok += chunk.length; insertadas.push(...chunk) }
    }
    // 21-10: si el courier final difiere del que eligió el motor (cambio manual), queda registrado para medirlo.
    // (solo con el motor ACTIVO: apagado, la diferencia contra el motor queda en ventas.courier_motor, no es un "cambio manual")
    if (motorActivo()) await registrarCambiosCourier(filasCambioDePedidos(nuevas, new Set(insertadas.map(v => String(v.n_referencia)))))

    // ── Placeholder en `entregas` para cada venta de Lucero ──
    // "Estilo Amazon": el envío existe para el sistema desde el momento en que
    // sale, no recién cuando Lucero te rinde. Sin esto, un paquete de Lucero es
    // invisible (no aparece en Entregas, tasa de entrega, nada) hasta que por
    // fin aparece en un archivo de rendición semanas después.
    // Best-effort: si falla, no bloquea el despacho — ventas ya se guardó bien.
    // Solo para ventas que SÍ se guardaron: si un lote falló, un placeholder
    // sin venta dejaba un envío fantasma "en camino" en Entregas.
    const deLuceroNuevas = insertadas.filter(v => v.transportadora === 'lucero')
    if (deLuceroNuevas.length) {
      try {
        // Un pedido de varios productos genera varias filas de venta con la
        // MISMA referencia (ver fix de multi-producto). El placeholder es UNO
        // por paquete físico — si no se combinan acá antes del upsert,
        // Postgres rechaza el batch ENTERO por clave repetida ("ON CONFLICT
        // DO UPDATE command cannot affect row a second time"), y se pierde el
        // placeholder de ese pedido y de cualquier otro que compartiera el
        // mismo lote de 50.
        const porRef = new Map()
        for (const v of deLuceroNuevas) {
          const key = String(v.n_referencia)
          if (!porRef.has(key)) porRef.set(key, { ...v })
          else {
            const acc = porRef.get(key)
            acc.total = (acc.total || 0) + (v.total || 0)
            // Solo una línea lleva el flete real (las demás van en 0); el
            // máximo entre las líneas del pedido es ese valor real.
            acc.costo_envio = Math.max(acc.costo_envio || 0, v.costo_envio || 0)
          }
        }
        const placeholders = [...porRef.values()].map(placeholderEntregaLucero)
        for (let i = 0; i < placeholders.length; i += 50) {
          const { error: errPh } = await supabase.from('entregas')
            .upsert(placeholders.slice(i, i + 50), { onConflict: 'nro_guia_pap' })
          if (errPh) throw errPh   // supabase no tira excepción: hay que mirar error
        }
      } catch (e) {
        console.warn('No se pudo crear el placeholder de Lucero en entregas:', e?.message)
        toast('Ventas cargadas, pero no se creó el seguimiento de Lucero: ' + (e?.message || ''), 'error')
      }
    }
    setResultado({ ok, fail, duplicados })
    setCargando(false)
    if (ok > 0) toast(`${ok} ventas cargadas${duplicados.length ? ` · ${duplicados.length} duplicados omitidos` : ''}`, 'success')
    if (fail > 0) toast(`${fail} fallaron`, 'error')
  }

  // Descarga una cabecera POR transportadora: cada una tiene su propio formato
  // y su propio panel. Si todos los pedidos van por la misma, baja un solo archivo.
  const descargarExcel = () => {
    if (!paraDespacho.length) return
    prepararEnShopify(paraDespacho, toast)
    const colapsados = colapsarPorReferencia(paraDespacho)
    const dePaP = colapsados.filter(p => (p.transportadora || 'pap') === 'pap')
    const deLucero = colapsados.filter(p => p.transportadora === 'lucero')
    const deOtra = colapsados.filter(p => p.transportadora === 'otra')
    if (dePaP.length) descargarCabeceraXLSX(dePaP)
    if (deLucero.length) descargarCabeceraLuceroXLSX(deLucero)
    const partes = []
    if (dePaP.length) partes.push(`${dePaP.length} PAP`)
    if (deLucero.length) partes.push(`${deLucero.length} Lucero`)
    if (deOtra.length) partes.push(`${deOtra.length} Otra (sin cabecera, solo guía)`)
    toast(`Cabecera descargada — ${partes.join(' · ')}`, 'success')
  }

  // Un solo documento de guías (como se venía imprimiendo), pero ORDENADO por
  // transportadora: así salen de la impresora ya separadas en dos pilas.
  const descargarGuiasDoc = async () => {
    if (!paraDespacho.length) return
    try {
      prepararEnShopify(paraDespacho, toast)
      const colapsados = colapsarPorReferencia(paraDespacho)
      // Por transportadora y, dentro de cada una, PRIORIDAD primero (12-10).
      const ordenadas = ordenarGuias(colapsados)
      await descargarGuiasDOCX(ordenadas)
      toast('Guías Word (.docx) descargadas', 'success')
    } catch (e) {
      toast('Error generando las guías: ' + e.message, 'error')
    }
  }

  const reset = () => {
    setTodos([]); setResultado(null); setStep('upload'); setBusqueda(''); setNombreArchivo('')
    limpiarMarcasDelArchivo()
  }

  // ── Handlers Ventas ────────────────────────────────────
  const fetchVentasPendientes = async () => {
    setCargVentas(true)
    try {
      // Se excluyen las ventas borradas (antes salían en la lista y en las guías).
      const consulta = (cols) => fetchAllSafe(() => supabase
        .from('ventas')
        .select(cols)
        .eq('estado', 'pendiente')
        .is('deleted_at', null)
        .is('despachado_at', null)   // 12-10: lo escaneado en "Confirmar salida" ya salió
        .order('fecha', { ascending: false }))
      // 12-10: en paralelo, lo que ya está en manos del courier (entregas) y lo
      // que Shopify da como despachado: no se vuelve a imprimir ni despachar.
      const [res, resEnt, resShop, resProg] = await Promise.all([
        consulta(`${COLS_VENTAS_PEND_BASE}, ${COLS_VENTAS_PEND_EXTRA}, ${COLS_VENTAS_PEND_RETIRO}`),
        fetchAllSafe(() => supabase.from('entregas').select('n_referencia, estado_pap'), { columnaOrden: 'nro_guia_pap' }),
        fetchAllSafe(() => supabase.from('shopify_pedidos').select('shopify_order_id, nombre, estado_envio').in('estado_envio', ENVIO_YA_SALIO), { columnaOrden: 'shopify_order_id' }),
        // 13-10: pedidos de Voltra con entrega programada (tag ENTREGA_PROGRAMADA o viejo ENTREGAR_…).
        fetchAllSafe(() => supabase.from('shopify_pedidos').select('shopify_order_id, nombre, raw').ilike('raw->>tags', '%entrega%'), { columnaOrden: 'shopify_order_id' }),
      ])
      let { data, error } = res
      if (error && esErrorColumnaFaltante(error)) {
        console.warn('Desde Ventas: falta alguna columna extra, se reintenta sin ellas:', error.message)
        ;({ data, error } = await consulta(COLS_VENTAS_PEND_BASE))
      }
      if (error) throw error
      if (resEnt.error || resShop.error) {
        toast('No se pudo cruzar con Entregas/Shopify: la lista puede incluir pedidos que ya salieron', 'error')
      }
      if (resProg.error) {
        toast('No se pudieron leer las entregas programadas de Shopify: revisá las fechas antes de despachar', 'error')
      }
      const programadas = programadasPorRef(resProg.data || [])
      const pendientes = pendientesDesdeVentas(data || [], {
        tienda: getTienda(),
        enCourier: refsEnCourier(resEnt.data || []),
        salidasShopify: refsSalidasShopify(resShop.data || []),
      }).map(v => ({ ...v, entregaProgramada: programadas.get(normalizarRef(v.n_referencia)) || null }))
      // 29-10: misma regla que la lista de Telegram. Venta de Voltra cuyo pedido de Shopify se canceló o anuló → no se
      // muestra en ningún lado; con FALTAN_DATOS o SIN_COBERTURA (sin pagar) → "No sale hoy". Si la consulta falla, como antes.
      const { sale, noSale } = await separarVentasPorShopify(pendientes)
      setVentasPend(sale)
      setVentasNoSale(noSale)
      setSelVentas(new Set())
      setBusqVentas('')
      // 21-10: pedidos cancelados en Shopify cuyo paquete ya está en el courier (la vista los calcula; no bloquea nada).
      supabase.from('ventas_cancelacion_shopify').select('nombre, courier_real, transportadora, estado_courier').eq('clase', 'cancelado_en_courier')
        // 29-10 (#1091): si el courier ya lo devolvió o lo cerró, no hay nada que hacer: no se muestra.
        .then(({ data: cc }) => setCanceladosEnCourier((cc || []).filter(c => !estadoCourierFinal(c.estado_courier)).map(c => ({ nombre: c.nombre, courier: c.courier_real || c.transportadora, estado: c.estado_courier }))),
          () => setCanceladosEnCourier([]))
      // 21-10: pedidos confirmados de más de 24 h que todavía no salieron (vista pedidos_parados). Si falla, no se muestra.
      supabase.from('pedidos_parados').select('ref, nombre, ciudad, horas, dias, etapa, courier, producto').order('horas', { ascending: false }).limit(200)
        .then(({ data: pp, error: ePP }) => setPedidosParados(ePP ? [] : (pp || [])), () => setPedidosParados([]))
    } catch (e) {
      toast('Error al cargar ventas pendientes: ' + (e.message || ''), 'error')
    }
    setCargVentas(false)
  }

  // Pasa a Ventas los pedidos de Voltra que entraron por Shopify/WhatsApp y
  // todavía no están. Usa EXACTAMENTE el mismo camino que el CSV de Shopify
  // (mismas filas → mismo mapeo → misma fila de venta), así las dos vías dan
  // el mismo resultado y no se duplican: el pedido #1003 es 'VT-1003' en las dos,
  // y lo que ya existe en ventas con esa referencia se saltea.
  const traerPedidosVoltra = async ({ silencioso = false } = {}) => {
    // Dos corridas en paralelo (entrar a Ventas + botón) leían "ya existe"
    // antes de que la otra insertara, y cargaban el mismo pedido dos veces.
    if (trayendoVoltraRef.current) return
    trayendoVoltraRef.current = true
    setTrayendoVoltra(true)
    try {
      // 20-10: el ruteo y el flete que se guardan usan la tabla de tarifas; si todavía no cargó, se espera
      // (no tira: si falla, sigue con el flete plano de Config, como antes).
      await asegurarTarifasCourier()
      const desde = new Date(Date.now() - 90 * 86400000).toISOString()
      const { data: filas, error } = await fetchAllSafe(() => supabase
        .from('shopify_pedidos').select('shopify_order_id, nombre, es_borrador, raw, estado_envio, entregado_en')
        .gte('creado_en', desde), { columnaOrden: 'shopify_order_id' })
      if (error) throw error
      // 12-10: estado del envío por referencia (retiro en persona ya entregado).
      const envioPorRef = new Map((filas || []).map(f => [refVoltra(f.raw?.name || f.nombre), f]))

      const forzadosV = forzadosVoltraRef.current
      const pedidos = (filas || []).filter(esPedidoImportable)
        .flatMap(f => agruparFilasPorReferencia(filasCsvDesdePedidoShopify(f)).flatMap(mapearGrupoAPedidos))
        .filter(p => p.producto_nombre)
        .map(p => ajustarPedidoVoltra(p, edicionesVoltraRef.current[p.n_referencia], forzadosV.has(p.n_referencia)))
      // Solo los confirmados (o con ayuda): igual que Despacho, un pedido sin
      // confirmar no se despacha, así que tampoco entra a Ventas todavía.
      // 12-10: los retiros en persona confirmados entran SIN courier, y los
      // que no tienen transportadora que cubra NO entran (antes iban como PaP
      // con flete de respaldo sin que nadie lo decidiera).
      let { listos: conCourier, retiros, sinCobertura } = separarPedidosVoltra(pedidos, envioPorRef)
      let listos = [...conCourier, ...retiros]
      const sinConfirmar = new Set(pedidos.filter(p => !p.cfg?.despachar && !p.retiroConfirmado && p.estado_releasit !== 'cancelado').map(p => p.n_referencia)).size
      // 29-10: lo que no sale hoy (sin confirmar, faltan datos, ciudad, sin cobertura…), con motivo y quién lo resuelve.
      const candidatosNoSale = noSaleVoltra(pedidos, { envioPorRef, forzados: forzadosV })
      if (!listos.length && !sinCobertura.length && !candidatosNoSale.length) {
        setVoltraNoSale([])
        if (!silencioso) toast(sinConfirmar ? `Hay ${sinConfirmar} pedido(s) de Voltra sin confirmar todavía` : 'No hay pedidos de Voltra para traer', 'info')
        return
      }

      const refs = [...new Set([...listos, ...sinCobertura].map(p => p.n_referencia).concat(candidatosNoSale.map(c => c.ref)))]
      const cuenta = new Map()
      const { data: ya, error: errYa } = await supabase.from('ventas').select('n_referencia').in('n_referencia', refs).is('deleted_at', null)
      // Sin saber qué ya existe, insertar duplicaría ventas: se aborta.
      if (errYa) throw errYa
      ;(ya || []).forEach(d => cuenta.set(String(d.n_referencia), (cuenta.get(String(d.n_referencia)) || 0) + 1))
      // 21-10: motor de courier, SOLO para pedidos que todavía no están en Ventas (los ya cargados no se reasignan nunca).
      // Anota courier_motor/courier_regla y, si el interruptor está activo, asigna el ganador; un pedido puede pasar de
      // "con courier" a "sin cobertura" (y al revés). Si el motor falla o tarda, todo queda como hoy.
      const conMotorDe = new Map()
      {
        const frescos = [...conCourier, ...sinCobertura].filter(p => !cuenta.has(String(p.n_referencia)))
        if (frescos.length) {
          const conMotor = await aplicarMotorLote(frescos)
          avisarMotorSinRespuesta(conMotor)
          frescos.forEach((p, i) => conMotorDe.set(p, conMotor[i]))
          const todosP = [...conCourier, ...sinCobertura].map(p => conMotorDe.get(p) || p)
          conCourier = todosP.filter(p => p.transportadora)
          sinCobertura = todosP.filter(p => !p.transportadora)
          listos = [...conCourier, ...retiros]
        }
      }
      // 12-10 / 29-10: sin cobertura (o ciudad no reconocida) y todavía fuera de Ventas → "No sale hoy" con el motivo.
      const noSale = noSaleVoltra(pedidos.map(p => conMotorDe.get(p) || p), { envioPorRef, enVentas: new Set(cuenta.keys()), forzados: forzadosV })
      setVoltraNoSale(noSale)
      const decidir = noSale.filter(x => x.clave === 'sin_cobertura' || x.clave === 'ciudad' || x.clave === 'ciudad_sin_tarifa').length
      if (decidir && !silencioso) {
        toast(`${decidir} pedido(s) de Voltra sin courier todavía: ver "No sale hoy" (no se pasaron a Ventas)`, 'info')
      }
      if (!listos.length) { if (!silencioso) toast(sinConfirmar ? `Hay ${sinConfirmar} pedido(s) de Voltra sin confirmar todavía` : 'No hay pedidos de Voltra para traer', 'info'); return }
      // 21-10: un pedido nuevo que REEMPLAZA a otro (etiqueta REEMPLAZA_A_#n) cuyo paquete ya está en el courier NO se
      // carga como envío nuevo: se vincula a la venta existente (nota) y no aparece doble en Despacho.
      const reemplazaA = mapaReemplazos(filas)
      const vinculados = new Set()
      if (reemplazaA.size) {
        const viejas = [...new Set(reemplazaA.values())]
        const [{ data: vv }, { data: ee }] = await Promise.all([
          supabase.from('ventas').select('id, n_referencia, despachado_at, notas').in('n_referencia', viejas).is('deleted_at', null),
          supabase.from('entregas').select('n_referencia, estado_pap').in('n_referencia', viejas),
        ])
        const enCourierViejas = new Set([
          ...(vv || []).filter(v => v.despachado_at).map(v => v.n_referencia),
          ...(ee || []).filter(e => String(e.estado_pap || '').trim()).map(e => e.n_referencia),
        ])
        const ligados = reemplazosVinculados(reemplazaA, new Set((vv || []).map(v => v.n_referencia)), enCourierViejas)
        for (const nuevo of ligados) {
          vinculados.add(nuevo)
          const viejo = reemplazaA.get(nuevo)
          const fila = (vv || []).find(v => v.n_referencia === viejo)
          if (fila && !String(fila.notas || '').includes(`Reemplazado por ${nuevo}`)) {
            await supabase.from('ventas').update({ notas: [fila.notas, `Reemplazado por ${nuevo} (mismo paquete, ya en el courier)`].filter(Boolean).join('\n') }).eq('id', fila.id)
          }
        }
        if (vinculados.size && !silencioso) toast(`${vinculados.size} pedido(s) reemplazan a uno que ya está en el courier: no se cargaron como envío nuevo`, 'info')
      }
      const vistas = new Map()
      const nuevas = []
      for (const p of listos.filter(x => !vinculados.has(x.n_referencia))) {
        const r = String(p.n_referencia)
        const v = vistas.get(r) || 0
        if (v >= (cuenta.get(r) || 0)) nuevas.push(p)
        vistas.set(r, v + 1)
      }
      if (!nuevas.length) { if (!silencioso) toast('Todos los pedidos de Voltra ya están en Ventas', 'info'); return }

      // Sin catálogo se guardaría costo_prod 0: se aborta.
      const { data: catalogo, error: errCat } = await supabase.from('productos').select('id, nombre, costo_unit').eq('activo', true)
      if (errCat) throw errCat
      // Guardado tolerante a columnas opcionales que falten (notas, courier_motor, courier_regla…).
      const { error: errIns } = await insertarTolerante(supabase, 'ventas', nuevas.map(p => filaVentaDePedido(p, catalogo || [])))
      if (errIns) throw errIns
      // 21-10: si el courier final difiere del que eligió el motor, queda registrado para medirlo (mejor esfuerzo).
      if (motorActivo()) await registrarCambiosCourier(filasCambioDePedidos(nuevas))
      const nPedidos = new Set(nuevas.map(p => p.n_referencia)).size
      toast(`${nPedidos} pedido${nPedidos === 1 ? '' : 's'} de Voltra pasaron a Ventas`, 'success')
      fetchVentasPendientes()
    } catch (e) {
      toast('No se pudieron traer los pedidos de Voltra: ' + (e.message || ''), 'error')
    } finally { trayendoVoltraRef.current = false; setTrayendoVoltra(false) }
  }

  const irAVentas = () => {
    setModo('ventas')
    // Al entrar se traen solos los pedidos nuevos de Voltra (sin avisos si no hay).
    traerPedidosVoltra({ silencioso: true }).then(() => {}, () => {})
    if (!ventasPend.length && !cargVentas) fetchVentasPendientes()
  }

  const toggleSelVenta = (id) => {
    setSelVentas(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleTodosVentas = () => {
    if (todosSeleccionados) setSelVentas(new Set())
    else setSelVentas(new Set(ventasFiltradas.map(v => v.id)))
  }

  const descargarExcelVentas = async () => {
    if (!pedidosSeleccionados.length) { toast('Seleccioná al menos una venta', 'error'); return }
    prepararEnShopify(pedidosSeleccionados, toast)
    const colapsados = colapsarPorReferencia(pedidosSeleccionados)
    const dePaP = colapsados.filter(p => (p.transportadora || 'pap') === 'pap')
    const deLucero = colapsados.filter(p => p.transportadora === 'lucero')
    if (dePaP.length) descargarCabeceraXLSX(dePaP)
    if (deLucero.length) descargarCabeceraLuceroXLSX(deLucero)
    // Backfill: si esta venta de Lucero es de antes de que existiera el
    // placeholder automático, se crea recién ahora. SOLO para las que todavía
    // no tienen fila en `entregas` — si ya se rindió, un upsert acá la
    // regresaría a "en camino" y le borraría que ya estaba cobrada.
    if (deLucero.length) {
      try {
        const claves = deLucero.map(p => guiaLucero(p.n_referencia))
        const { data: existentes, error: errEx } = await supabase.from('entregas')
          .select('nro_guia_pap').in('nro_guia_pap', claves)
        // Si no se sabe cuáles existen, un upsert podría devolver a "en camino"
        // un envío ya rendido: mejor no crear nada.
        if (errEx) throw errEx
        const yaExisten = new Set((existentes || []).map(e => e.nro_guia_pap))
        const faltantes = deLucero.filter(p => !yaExisten.has(guiaLucero(p.n_referencia)))
        if (faltantes.length) {
          const placeholders = faltantes.map(placeholderEntregaLucero)
          for (let i = 0; i < placeholders.length; i += 50) {
            const { error: errPh } = await supabase.from('entregas')
              .upsert(placeholders.slice(i, i + 50), { onConflict: 'nro_guia_pap' })
            if (errPh) throw errPh
          }
        }
      } catch (e) {
        console.warn('No se pudo backfillear placeholder de Lucero:', e?.message)
        toast('No se creó el seguimiento de Lucero: ' + (e?.message || ''), 'error')
      }
    }
    const partes = []
    if (dePaP.length) partes.push(`${dePaP.length} PAP`)
    if (deLucero.length) partes.push(`${deLucero.length} Lucero`)
    const deOtraV = colapsados.filter(p => p.transportadora === 'otra')
    if (deOtraV.length) partes.push(`${deOtraV.length} Otra (sin cabecera, solo guía)`)
    toast(`Cabecera descargada — ${partes.join(' · ')}`, 'success')
  }

  const descargarGuiasVentas = async () => {
    if (!pedidosSeleccionados.length) { toast('Seleccioná al menos una venta', 'error'); return }
    try {
      prepararEnShopify(pedidosSeleccionados, toast)
      const colapsados = colapsarPorReferencia(pedidosSeleccionados)
      // Por transportadora y, dentro de cada una, PRIORIDAD primero (12-10).
      const ordenadas = ordenarGuias(colapsados)
      await descargarGuiasDOCX(ordenadas)
      toast('Guías Word (.docx) descargadas', 'success')
    } catch (e) {
      toast('Error al generar las guías: ' + e.message, 'error')
    }
  }

  // ── 29-10: tabla de Despacho = "Para despachar hoy"; lo que no sale va cerrado en "No sale hoy (N)" ──
  const paraDespachoTabla = tablaFiltrada.filter(p => p.despachar)
  const noSaleTabla = tablaFiltrada.filter(p => !p.despachar)
  const encabezadoPedidos = (
                <thead>
                  <tr>
                    <th>Ref.</th>
                    <th>Fecha</th>
                    <th>Nombre</th>
                    <th>Ciudad</th>
                    <th>Teléfono</th>
                    <th>Producto</th>
                    <th>Cant.</th>
                    <th>Total</th>
                    <th>Estado</th>
                    <th>Transportadora</th>
                    <th>Cliente</th>
                    <th>Despacho</th>
                    <th>Pago</th>
                    <th></th>
                  </tr>
                </thead>
  )
  const filaPedido = (p, i) => (
                    <tr key={`${p.n_referencia}-${i}`} style={{ opacity: p.despachar ? 1 : 0.7 }}>
                      <td data-label="Ref." className="mono">#{p.n_referencia}</td>
                      <td data-label="Fecha" className="muted" style={{ fontSize: 11 }}>{p.fecha}</td>
                      <td data-label="Nombre" style={{ fontWeight: 500 }}>
                        {p.cliente_nombre || '—'}
                        {p.faltantes.length > 0 && <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--yellow)' }} title={`Falta ${p.faltantes.join(', ')}`}>⚠</span>}
                      </td>
                      <td data-label="Ciudad" className="muted">{p.ciudad || '—'}</td>
                      <td data-label="Teléfono" className="muted">{p.telefono || '—'}</td>
                      <td data-label="Producto" style={{ fontSize: 12 }}>{getTipo(p.producto_nombre)}{armadoDe(p) && <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--purple)' }}>{armadoDe(p)}</div>}</td>
                      <td data-label="Cant.">{p.cantidad}</td>
                      <td data-label="Total" style={{ fontWeight: 600 }}>{formatGs(p.total)}</td>
                      <td data-label="Estado">
                        {p.noSale ? (
                          <span title={p.noSale.detalle} style={{ fontSize: 11, fontWeight: 600, color: 'var(--yellow)', whiteSpace: 'nowrap' }}>
                            ⛔ {p.noSale.motivo}
                            <span style={{ display: 'block', fontSize: 10, fontWeight: 500, color: 'var(--text-muted)' }}>resuelve: {p.noSale.quien}</span>
                          </span>
                        ) : (
                          <span style={{ fontSize: 11, fontWeight: 600, color: p.cfg.color, whiteSpace: 'nowrap' }}>
                            {p.cfg.label}
                          </span>
                        )}
                        <BadgeEntrega e={p.entregaProgramada} />
                      </td>
                      <td data-label="Transportadora" onClick={e => e.stopPropagation()}>
                        {(() => {
                          const disponibles = transportadorasDisponibles(p.ciudad, { cod: !p.prepago })
                          if (!disponibles.length) {
                            return (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <span style={{ fontSize: 10, color: 'var(--red)', fontWeight: 600 }}>Sin cobertura</span>
                                <SugerenciaCosto ciudad={p.ciudad} cod={!p.prepago} asignada={p.transportadora} />
                                <LineaMotor decision={p.motorDecision} asignada={p.transportadora} activo={motorOn} />
                              </div>
                            )
                          }
                          const cubre = p.transportadora && disponibles.includes(p.transportadora)
                          return (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <select
                                className="form-input"
                                value={p.transportadora || ''}
                                onChange={e => {
                                  const val = e.target.value
                                  // 16-11: contra el motor, se confirma con lo que se gana o se pierde (no se bloquea).
                                  const aviso = confirmacionCambioManual(p.motorDecision, val, { activo: motorOn })
                                  if (aviso && !window.confirm(`#${p.n_referencia}: ${aviso}`)) return
                                  setTranspOverride(prev => ({ ...prev, [p.n_referencia]: val }))
                                  // Nudge: si se está pisando un bloqueo de producto a mano,
                                  // se sugiere pago anticipado (la razón de fondo del bloqueo
                                  // era justamente evitar mandar este producto en COD). Queda
                                  // togglear normal después si el admin decide lo contrario.
                                  if (!p.transportadora && p.bloqueadoPorProducto && !prepagos.has(p.n_referencia)) {
                                    togglePrepago(p.n_referencia)
                                  }
                                }}
                                style={{ fontSize: 11, padding: '3px 6px', height: 'auto', minWidth: 96 }}
                              >
                                {Object.values(TRANSPORTADORAS).map(t => (
                                  <option key={t.id} value={t.id}>
                                    {t.label}{disponibles.includes(t.id) ? '' : ' (no cubre)'}
                                  </option>
                                ))}
                              </select>
                              <span style={{ fontSize: 9, color: cubre ? 'var(--text-dim)' : 'var(--red)', whiteSpace: 'nowrap' }}>
                                {!p.transportadora && p.bloqueadoPorProducto
                                  ? 'Solo Lucero — no cubre acá'
                                  : !cubre
                                    ? 'No cubre esta ciudad'
                                    : p.transportadora === 'otra'
                                      ? null
                                      : `${formatGs(p.costo_envio || 0)}${p.flete_estimado ? ' · estimado' : ''}${p.transpManual ? ' · manual' : ''}`}
                              </span>
                              {p.fallbackProducto && <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--yellow)', whiteSpace: 'normal' }}>⚠ {p.motivoTransportadora}</div>}
                              <SugerenciaCosto ciudad={p.ciudad} cod={!p.prepago} asignada={p.transportadora} />
                              <LineaMotor decision={p.motorDecision} asignada={p.transportadora} activo={motorOn} />
                              {p.motorSinRespuesta && <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--red)', whiteSpace: 'normal' }}>⚠ motor sin respuesta: revisar courier</div>}
                              {p.transportadora === 'otra' && (
                                <input
                                  type="number"
                                  className="form-input"
                                  placeholder="Costo flete"
                                  value={costoOtraManual[p.n_referencia] ?? ''}
                                  onChange={e => setCostoOtraManual(prev => ({ ...prev, [p.n_referencia]: e.target.value }))}
                                  style={{ fontSize: 10, padding: '2px 6px', height: 'auto', width: 90 }}
                                />
                              )}
                              {!p.transportadora && p.bloqueadoPorProducto && (
                                <span style={{ fontSize: 9, color: 'var(--text-muted)' }}>
                                  Elegí transportadora a mano + marcá pago anticipado
                                </span>
                              )}
                              {p.riesgoCiudad?.nivel === 'bloqueado' && (
                                <button
                                  onClick={() => toggleCiudad(p.n_referencia)}
                                  title={p.riesgoCiudad.motivo}
                                  style={{
                                    fontSize: 9, padding: '2px 6px', borderRadius: 4, cursor: 'pointer',
                                    border: '1px solid var(--red)', whiteSpace: 'nowrap',
                                    background: p.ciudadHabilitada ? 'var(--red)' : 'transparent',
                                    color: p.ciudadHabilitada ? '#fff' : 'var(--red)',
                                  }}
                                >
                                  {p.ciudadHabilitada
                                    ? '⚠ Forzado'
                                    : `Ciudad ${Math.round((p.riesgoCiudad.tasa ?? 0) * 100)}% · forzar`}
                                </button>
                              )}
                              {p.riesgoCiudad?.nivel === 'riesgo' && (
                                <span style={{ fontSize: 9, color: 'var(--orange, #f59e0b)', whiteSpace: 'nowrap' }} title={p.riesgoCiudad.motivo}>
                                  {p.riesgoCiudad.alternativa
                                    ? `↔ Mejor por ${labelTransportadora(p.riesgoCiudad.alternativa.transportadora)} (${Math.round(p.riesgoCiudad.alternativa.tasa * 100)}%)`
                                    : `Ciudad ${Math.round((p.riesgoCiudad.tasa ?? 0) * 100)}% entrega`}
                                </span>
                              )}
                            </div>
                          )
                        })()}
                      </td>
                      <td data-label="Cliente">
                        {p.riesgo?.nivel === 'bloqueado' ? (
                          <button
                            onClick={() => toggleRiesgo(p.n_referencia)}
                            title={`${motivoRiesgo(p.riesgo)}\n\nClic para habilitar el despacho bajo tu criterio.`}
                            style={{ cursor: 'pointer', borderRadius: 20, padding: '3px 10px', fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap',
                              border: `1px solid ${p.riesgoHabilitado ? 'var(--green)' : 'var(--red)'}`,
                              background: p.riesgoHabilitado ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)',
                              color: p.riesgoHabilitado ? 'var(--green)' : 'var(--red)' }}
                          >
                            {p.riesgoHabilitado ? '✓ Habilitado' : `🚫 ${p.riesgo.fallos}/${p.riesgo.pedidos} no recibió`}
                          </button>
                        ) : p.riesgo?.nivel === 'riesgo' ? (
                          <span
                            title={motivoRiesgo(p.riesgo)}
                            style={{ borderRadius: 20, padding: '3px 10px', fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap',
                              background: 'rgba(234,179,8,0.15)', color: 'var(--yellow)', border: '1px solid var(--yellow)' }}
                          >
                            ⚠ {p.riesgo.fallos}/{p.riesgo.pedidos} · conviene prepago
                          </span>
                        ) : (
                          <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>—</span>
                        )}
                      </td>
                      <td data-label="Despacho">
                        {p.forzado ? (
                          <button
                            onClick={() => toggleForzar(p.n_referencia)}
                            title="Forzado por vos. Clic para volver a excluir."
                            style={{ cursor: 'pointer', border: '1px solid var(--green)', background: 'rgba(34,197,94,0.12)', color: 'var(--green)', borderRadius: 20, padding: '3px 10px', fontSize: 10, fontWeight: 700 }}
                          >
                            ✓ Despachar (forzado)
                          </button>
                        ) : p.despachar ? (
                          <span className="badge badge-green" style={{ fontSize: 10 }}>✓ Despachar</span>
                        ) : (p.cfg.despachar && !p.cobranzaOk) ? (
                          <button
                            onClick={() => toggleForzar(p.n_referencia)}
                            title="PaP no figura con cobranza en esta ciudad. Si sabés que igual llega, clic para despacharlo."
                            style={{ cursor: 'pointer', background: 'rgba(234,179,8,0.15)', color: 'var(--yellow)', border: '1px solid var(--yellow)', borderRadius: 20, padding: '3px 10px', fontSize: 10, fontWeight: 600 }}
                          >
                            📍 Sin cobranza · forzar
                          </button>
                        ) : (
                          <span className="badge badge-red" style={{ fontSize: 10 }}>✗ Excluido</span>
                        )}
                      </td>
                      <td data-label="" onClick={e => e.stopPropagation()} style={{ textAlign: 'right' }}>
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => setEditando(p)}
                          title="Corregir datos del pedido (ciudad, teléfono, dirección…)"
                          style={{ padding: '3px 7px' }}
                        >
                          <Edit2 size={13} />
                        </button>
                      </td>
                      <td data-label="Pago">
                        {p.despachar ? (
                          <button
                            onClick={() => {
                              // 16-11: con etiqueta de pago, pasarlo a cobrar pide confirmación.
                              const aviso = avisoDestildarPago(p)
                              if (aviso && !window.confirm(aviso)) return
                              togglePrepago(p.n_referencia)
                            }}
                            title={p.prepago ? 'Pagó por transferencia. Clic para volver a contra entrega.' : 'Marcar como pagado por adelantado (transferencia). El repartidor no cobra.'}
                            style={{
                              cursor: 'pointer', borderRadius: 20, padding: '3px 10px', fontSize: 10, fontWeight: 700,
                              display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap',
                              border: `1px solid ${p.prepago ? 'var(--green)' : 'var(--border)'}`,
                              background: p.prepago ? 'rgba(34,197,94,0.12)' : 'transparent',
                              color: p.prepago ? 'var(--green)' : 'var(--text-muted)',
                            }}
                          >
                            {p.prepago ? '💳 Ya pagó' : '💳 Contra entrega'}
                          </button>
                        ) : (
                          <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>—</span>
                        )}
                        {p.prioridad && (
                          <span title="Pagó por adelantado con prioridad: sale primero" style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: 'var(--green)', whiteSpace: 'nowrap' }}>
                            ⚡ Prioridad
                          </span>
                        )}
                      </td>
                    </tr>
  )

  // ── Subtítulo dinámico ─────────────────────────────────
  const subtitle = modo === 'ventas'
    ? `${ventasPend.length} para despachar hoy${noSaleVentas.length ? ` · ${noSaleVentas.length} no salen` : ''}`
    : step === 'preview'
      ? `${modo === 'manual' ? 'Cargados por WhatsApp' : nombreArchivo} · ${todos.length} pedido${todos.length === 1 ? '' : 's'} procesado${todos.length === 1 ? '' : 's'}`
      : modo === 'manual'
        ? 'Pegá el pedido tal como te lo manda el cliente'
        : 'CSV de Shopify o selección manual desde Ventas'

  // ═══════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>

      {/* ─── HEADER con tab switcher ─────────────────────── */}
      <div className="page-header">
        <div>
          <h1 className="page-title">Despacho</h1>
          <p className="page-subtitle">{subtitle}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" onClick={() => setModalSalida(true)} title="Escanear las cajas al entregarlas al courier">
            <ScanLine size={14} /> Confirmar salida
          </button>
          {/* Tab switcher */}
          <div style={{ display: 'flex', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
            <button
              onClick={() => setModo('csv')}
              style={{
                padding: '6px 14px', fontSize: 12, fontWeight: 600, border: 'none', cursor: 'pointer',
                background: modo === 'csv' ? 'var(--accent)' : 'var(--bg-card)',
                color: modo === 'csv' ? '#fff' : 'var(--text-secondary)',
                display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              <Upload size={12} /> Desde CSV
            </button>
            <button
              onClick={irAVentas}
              style={{
                padding: '6px 14px', fontSize: 12, fontWeight: 600, border: 'none',
                borderLeft: '1px solid var(--border)', cursor: 'pointer',
                background: modo === 'ventas' ? 'var(--accent)' : 'var(--bg-card)',
                color: modo === 'ventas' ? '#fff' : 'var(--text-secondary)',
                display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              <ShoppingBag size={12} /> Desde Ventas
            </button>
            <button
              onClick={() => { setModo('manual'); setStep('upload') }}
              style={{
                padding: '6px 14px', fontSize: 12, fontWeight: 600, border: 'none',
                borderLeft: '1px solid var(--border)', cursor: 'pointer',
                background: modo === 'manual' ? 'var(--accent)' : 'var(--bg-card)',
                color: modo === 'manual' ? '#fff' : 'var(--text-secondary)',
                display: 'flex', alignItems: 'center', gap: 5,
              }}
            >
              <MessageSquare size={12} /> WhatsApp
            </button>
          </div>
          {modo === 'csv' && step === 'preview' && (
            <button className="btn btn-ghost btn-sm" onClick={reset}><X size={13} /> Cargar otro CSV</button>
          )}
          {modo === 'manual' && step === 'preview' && (
            <button className="btn btn-ghost btn-sm" onClick={() => { reset(); setTextoManual('') }}><X size={13} /> Cargar otro pedido</button>
          )}
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════
          MODO: DESDE VENTAS
      ═══════════════════════════════════════════════════ */}
      {modo === 'ventas' && (
        <div className="ultra-split" style={{ gap: 20 }}>
          {/* Ultrawide: tabla a la izquierda, avisos + barra de acción en el riel. Abajo de 1900 px los envoltorios no existen y se ve igual. */}
          <div className="ultra-rail ultra-contents" style={{ gridColumn: 2, gridRow: 1 }}>
          {/* 28-10: retiros en la oficina confirmados que nadie cerró (caso #1089) */}
          {retirosAbiertos.length > 0 && (
            <div className="alert" style={{ background: 'rgba(168,85,247,0.10)', border: '1px solid rgba(168,85,247,0.45)', borderRadius: 10, padding: '10px 14px', display: 'grid', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                <strong>🏠 {retirosAbiertos.length} retiro{retirosAbiertos.length === 1 ? '' : 's'} en la oficina sin cerrar.</strong> Cuando lo retiren y paguen, tocá "Retirado y cobrado".
              </span>
              {retirosAbiertos.map(f => {
                const id = f.shopify_order_id, v = formRetiro[id] || {}
                const prods = (f.raw?.line_items || []).map(li => `${String(li.name || li.title || '').split(':')[0]} ×${li.quantity ?? 1}`).join(' + ')
                return (
                  <div key={id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12 }}>
                    <strong>{f.nombre}</strong><span style={{ color: 'var(--text-secondary)' }}>{prods} · {formatGs(Number(f.total) || 0)}</span>
                    <input type="date" value={v.fecha || hoyParaguay()} max={hoyParaguay()} onChange={e => setFormRetiro(s => ({ ...s, [id]: { ...v, fecha: e.target.value } }))} style={{ fontSize: 12 }} />
                    <select value={v.medio || 'efectivo'} onChange={e => setFormRetiro(s => ({ ...s, [id]: { ...v, medio: e.target.value } }))} style={{ fontSize: 12 }}>
                      <option value="efectivo">Efectivo</option>
                      <option value="transferencia">Transferencia</option>
                    </select>
                    <button className="btn btn-primary" style={{ fontSize: 12, padding: '4px 10px' }} disabled={cerrandoRetiro === id} onClick={() => cerrarRetiro(f)}>
                      {cerrandoRetiro === id ? 'Cerrando…' : 'Retirado y cobrado'}
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          {/* 12-10 → 29-10: los pedidos de Voltra sin cobertura (o con la ciudad sin reconocer) ya no van en un aviso rojo:
              están en "No sale hoy", abajo de la lista, con el motivo y quién lo resuelve. */}

          {/* 21-10: confirmados hace más de 24 h que todavía no salieron (vista pedidos_parados) */}
          {pedidosParados.length > 0 && (() => {
            const r = resumenPedidosParados(pedidosParados)
            return (
              <div className="alert ultra-o2" style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.45)', borderRadius: 10, display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 14px' }}>
                <AlertTriangle size={14} color="var(--red)" style={{ flexShrink: 0, marginTop: 1 }} />
                <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                  <strong>{r.n} pedido{r.n === 1 ? '' : 's'} sin despachar hace +24 h:</strong>{' '}{r.texto}.
                </span>
              </div>
            )
          })()}

          {/* 21-10: cancelado por el cliente pero con el paquete ya en el courier: no se cancela solo */}
          {canceladosEnCourier.length > 0 && (
            <div className="alert ultra-o3" style={{ background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.45)', borderRadius: 10, display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 14px' }}>
              <AlertTriangle size={14} color="var(--red)" style={{ flexShrink: 0, marginTop: 1 }} />
              <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                <strong>Cancelado con paquete en courier:</strong>{' '}
                {canceladosEnCourier.map(c => `${c.nombre} (${labelTransportadora(c.courier)}${c.estado ? ` · ${c.estado}` : ''})`).join(' · ')}.{' '}
                El cliente canceló pero el paquete ya salió: pedí al courier que lo retenga o lo devuelva.
              </span>
            </div>
          )}

          {/* Aviso: solo si hay ventas seleccionadas SIN dirección */}
          {(() => {
            const sinDir = pedidosSeleccionados.filter(p => !p.direccion).length
            if (selVentas.size === 0 || sinDir === 0) return null
            return (
              <div className="alert ultra-o4" style={{ background: 'var(--yellow-dim)', border: '1px solid rgba(245,158,11,0.25)', borderRadius: 10, display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 14px' }}>
                <AlertTriangle size={14} color="var(--yellow)" style={{ flexShrink: 0, marginTop: 1 }} />
                <span style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                  {sinDir} de las {selVentas.size} ventas seleccionadas no tienen dirección guardada (ventas viejas cargadas antes de esta función). En la Cabecera y las Guías ese campo saldrá vacío — completalo a mano en Excel, o editá la venta para cargarle la dirección.
                </span>
              </div>
            )
          })()}

          {/* Barra de acción */}
          <div className="card card-sm ultra-o5" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 16px' }}>
            <span style={{ fontSize: 13 }}>
              {selVentas.size > 0
                ? <><b style={{ color: 'var(--text-primary)' }}>{selVentas.size}</b><span style={{ color: 'var(--text-muted)' }}> seleccionadas</span> · <b style={{ color: 'var(--green)' }}>{formatGs(valorSeleccionado)}</b></>
                : <span style={{ color: 'var(--text-muted)' }}>{cargVentas ? 'Cargando…' : `${ventasPend.length} ventas pendientes`}</span>
              }
            </span>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                className="btn btn-ghost btn-sm"
                onClick={fetchVentasPendientes}
                disabled={cargVentas}
                style={{ display: 'flex', alignItems: 'center', gap: 5 }}
              >
                <RefreshCw size={12} style={{ animation: cargVentas ? 'spin 1s linear infinite' : 'none' }} />
                {cargVentas ? 'Cargando…' : 'Recargar'}
              </button>
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => traerPedidosVoltra()}
                disabled={trayendoVoltra}
                title="Pasa a Ventas los pedidos de Voltra que entraron por la web o WhatsApp"
                style={{ display: 'flex', alignItems: 'center', gap: 5 }}
              >
                <ShoppingBag size={12} /> {trayendoVoltra ? 'Trayendo…' : 'Traer pedidos de Voltra'}
              </button>
              <button
                className="btn btn-secondary btn-sm"
                onClick={descargarExcelVentas}
                disabled={!selVentas.size}
                style={{ display: 'flex', alignItems: 'center', gap: 5 }}
              >
                <FileSpreadsheet size={12} /> Cabecera Excel
              </button>
              <button
                className="btn btn-primary btn-sm"
                onClick={descargarGuiasVentas}
                disabled={!selVentas.size}
                style={{ display: 'flex', alignItems: 'center', gap: 5 }}
              >
                <FileText size={12} /> Guías Word
              </button>
            </div>
          </div>

          </div>

          {/* Tabla de ventas pendientes */}
          <div className="ultra-main ultra-contents" style={{ gridColumn: 1, gridRow: 1 }}>
          <div className="card ultra-o6" style={{ padding: 0 }}>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>Para despachar hoy ({ventasPend.length})</span>
              <Search size={13} color="var(--text-muted)" />
              <input
                value={busqVentas}
                onChange={e => setBusqVentas(e.target.value)}
                placeholder="Buscar nombre, ciudad, ref, teléfono, producto…"
                style={{ padding: '6px 10px', fontSize: 12, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-card)', color: 'var(--text-primary)', width: 260 }}
              />
              <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 'auto' }}>
                {ventasFiltradas.length} resultado{ventasFiltradas.length !== 1 ? 's' : ''}
              </span>
            </div>

            {cargVentas ? (
              <div style={{ padding: 48, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                Cargando ventas pendientes…
              </div>
            ) : ventasFiltradas.length === 0 ? (
              <div style={{ padding: 48, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                {ventasPend.length === 0
                  ? 'Hoy no hay nada para despachar.'
                  : 'Sin resultados para esa búsqueda.'}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="tabla-responsive">
                  <thead>
                    <tr>
                      <th style={{ width: 40, textAlign: 'center', padding: '8px 8px 8px 16px' }}>
                        <input
                          type="checkbox"
                          checked={todosSeleccionados}
                          onChange={toggleTodosVentas}
                          title={todosSeleccionados ? 'Deseleccionar todos' : 'Seleccionar todos'}
                          style={{ cursor: 'pointer', accentColor: 'var(--accent)', width: 14, height: 14 }}
                        />
                      </th>
                      <th>Ref.</th>
                      <th>Fecha</th>
                      <th>Nombre</th>
                      <th>Ciudad</th>
                      <th>Dirección</th>
                      <th>Teléfono</th>
                      <th>Producto</th>
                      <th>Cant.</th>
                      <th>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ventasFiltradas.map(v => (
                      <tr
                        key={v.id}
                        onClick={() => toggleSelVenta(v.id)}
                        style={{
                          cursor: 'pointer',
                          background: selVentas.has(v.id) ? 'var(--accent-dim)' : 'transparent',
                          transition: 'background 0.1s',
                        }}
                      >
                        <td style={{ textAlign: 'center', padding: '8px 8px 8px 16px' }}>
                          <input
                            type="checkbox"
                            checked={selVentas.has(v.id)}
                            onChange={() => toggleSelVenta(v.id)}
                            onClick={e => e.stopPropagation()}
                            style={{ cursor: 'pointer', accentColor: 'var(--accent)', width: 14, height: 14 }}
                          />
                        </td>
                        <td data-label="Ref." className="mono">#{v.n_referencia}</td>
                        <td data-label="Fecha" className="muted" style={{ fontSize: 11 }}>{v.fecha}</td>
                        <td data-label="Nombre" style={{ fontWeight: 500 }}>
                          {v.cliente_nombre || '—'}
                          <BadgeEntrega e={v.entregaProgramada} />
                        </td>
                        <td data-label="Ciudad" className="muted">
                          {v.ciudad || '—'}
                          <NotaFallbackProducto ciudad={v.ciudad} producto={v.producto_nombre} cod={!(v.pago_anticipado || v.pagadoShopify)} transportadora={v.transportadora} />
                          <SugerenciaCosto ciudad={v.ciudad} cod={!(v.pago_anticipado || v.pagadoShopify)} asignada={v.transportadora} />
                          <LineaMotor decision={decisionDeVenta(v)} asignada={v.transportadora} activo={motorOn} />
                        </td>
                        <td data-label="Dirección" className="muted" style={{ maxWidth: 200, whiteSpace: 'normal', fontSize: 11 }}>
                          {v.cliente_direccion
                            ? v.cliente_direccion
                            : <span style={{ color: 'var(--yellow)' }} title="Sin dirección — completar en Excel o editar la venta">⚠ falta</span>}
                        </td>
                        <td data-label="Teléfono" className="muted">{v.cliente_telefono || '—'}</td>
                        <td data-label="Producto" style={{ fontSize: 12 }}>{getTipo(v.producto_nombre)}{armadoDe(v) && <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--purple)' }}>{armadoDe(v)}</div>}</td>
                        <td data-label="Cant.">{v.cantidad}</td>
                        <td data-label="Total" style={{ fontWeight: 600 }}>
                          {formatGs(v.total)}
                          {(v.pago_anticipado || v.pagadoShopify) && (
                            <div title={v.pagadoShopify ? 'Etiqueta de pago en Shopify: la planilla y la guía van con ₲0' : 'Venta pagada por adelantado: la planilla y la guía van con ₲0'}
                              style={{ fontSize: 10, fontWeight: 700, color: 'var(--green)', whiteSpace: 'nowrap' }}>
                              YA PAGADO - NO COBRAR (₲0)
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 29-10: lo que NO sale hoy, cerrado por defecto: motivo en pocas palabras y quién lo resuelve. Cancelados: en ningún lado. */}
          {noSaleVentas.length > 0 && (
            <details className="card ultra-o7" style={{ padding: 0 }}>
              <summary style={{ padding: '12px 16px', cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                No sale hoy ({noSaleVentas.length})
                <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)', marginLeft: 8 }}>{resumenQuien(noSaleVentas)}</span>
              </summary>
              <div style={{ overflowX: 'auto', borderTop: '1px solid var(--border)' }}>
                <table className="tabla-responsive">
                  <thead>
                    <tr><th>Ref.</th><th>Ciudad</th><th>Total</th><th>Motivo</th><th>Resuelve</th><th>Qué pasa</th><th>Días</th><th></th></tr>
                  </thead>
                  <tbody>
                    {noSaleVentas.map(x => (
                      <tr key={x.ref}>
                        <td data-label="Ref." className="mono">{String(x.ref).startsWith('#') ? x.ref : `#${x.ref}`}</td>
                        <td data-label="Ciudad" className="muted">{x.ciudad || '—'}</td>
                        <td data-label="Total">{x.total ? formatGs(x.total) : '—'}</td>
                        <td data-label="Motivo" style={{ fontWeight: 600, color: 'var(--yellow)', whiteSpace: 'nowrap' }}>⛔ {x.motivo}</td>
                        <td data-label="Resuelve" style={{ whiteSpace: 'nowrap' }}>{x.quien === 'Enrique' ? 'vos' : x.quien}</td>
                        <td data-label="Qué pasa" className="muted" style={{ fontSize: 11, whiteSpace: 'normal', maxWidth: 320 }}>{x.detalle}</td>
                        <td data-label="Días" className="muted">{x.dias ?? '—'}</td>
                        <td data-label="" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {x.pedido && (
                            <>
                              <button className="btn btn-ghost btn-sm" onClick={() => setEditandoVoltra(x.pedido)}
                                title="Corregir ciudad, dirección o teléfono y volver a calcular" style={{ padding: '3px 7px' }}>
                                <Edit2 size={13} />
                              </button>
                              <button className="btn btn-ghost btn-sm" disabled={trayendoVoltra}
                                onClick={() => { forzadosVoltraRef.current.add(x.ref); traerPedidosVoltra(); toast(`#${String(x.ref).replace(/^#/, '')}: sale igual, se pasa a Ventas`, 'info') }}
                                title="Despacharlo igual: pasa a Ventas con su courier (o el que llegue a la ciudad)"
                                style={{ padding: '3px 9px', marginLeft: 4, color: 'var(--yellow)', border: '1px solid var(--yellow)', borderRadius: 20, fontSize: 11 }}>
                                Despachar igual
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          </div>
        </div>
      )}

      {/* ═══════════════════════════════════════════════════
          MODO: CSV — UPLOAD
      ═══════════════════════════════════════════════════ */}
      {modo === 'csv' && step === 'upload' && (
        <>
          {/* Ultrawide: instrucciones y zona del CSV lado a lado */}
          <div className="ultra-split ultra-split-mitad" style={{ gap: 20, alignItems: 'stretch' }}>
          <div className="card">
            <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 14 }}>¿Cómo exportar desde Shopify?</div>
            {['Shopify → Pedidos','Seleccioná los pedidos a despachar','Exportar → "Archivo CSV sin formato"','Subí ese archivo acá'].map((p,i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                <div style={{ width: 22, height: 22, borderRadius: '50%', background: 'var(--accent-dim)', color: 'var(--accent)', fontSize: 11, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{i+1}</div>
                <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{p}</span>
              </div>
            ))}
          </div>
          <div
            onClick={() => fileRef.current?.click()}
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); handleFile(e.dataTransfer.files[0]) }}
            style={{ border: '2px dashed var(--border)', borderRadius: 14, padding: '60px 20px', textAlign: 'center', cursor: 'pointer', background: 'var(--bg-card)', transition: 'all 0.2s' }}
            onMouseEnter={e => { e.currentTarget.style.borderColor='var(--accent)'; e.currentTarget.style.background='var(--accent-dim)' }}
            onMouseLeave={e => { e.currentTarget.style.borderColor='var(--border)'; e.currentTarget.style.background='var(--bg-card)' }}
          >
            <input ref={fileRef} type="file" accept=".csv" style={{ display: 'none' }} onChange={e => handleFile(e.target.files[0])} />
            <Upload size={40} color="var(--text-muted)" style={{ margin: '0 auto 12px' }} />
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 6 }}>Arrastrá el CSV de Shopify acá</div>
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>o hacé clic para seleccionar</div>
          </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
            {[
              { icon: ShoppingBag, color: 'var(--purple)', bg: 'var(--purple-dim)', title: '1. Carga ventas', desc: 'Solo confirmados y ayuda — como pendiente' },
              { icon: FileSpreadsheet, color: 'var(--green)', bg: 'var(--green-dim)', title: '2. Cabecera Excel', desc: 'Solo los que se despachan — formato Punto a Punto AC' },
              { icon: FileText, color: 'var(--accent)', bg: 'var(--accent-dim)', title: '3. Guías Word', desc: 'Solo los que se despachan — Word 15×10cm para imprimir' },
            ].map((item, i) => (
              <div key={i} className="card card-sm" style={{ textAlign: 'center' }}>
                <div style={{ width: 40, height: 40, borderRadius: 10, background: item.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                  <item.icon size={20} color={item.color} />
                </div>
                <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 4 }}>{item.title}</div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{item.desc}</div>
              </div>
            ))}
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          MODO: MANUAL (WhatsApp) — PEGAR TEXTO
      ═══════════════════════════════════════════════════ */}
      {modo === 'manual' && step === 'upload' && (
        <>
          <div className="card" style={{ padding: 20 }}>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>
              Pegá el pedido tal cual te lo pasa el cliente. Podés pegar varios seguidos, uno abajo del otro —
              cada uno arranca donde dice <b>"Nombre completo"</b>.
            </div>
            <textarea
              className="form-input"
              value={textoManual}
              onChange={e => setTextoManual(e.target.value)}
              placeholder={'Nombre completo: María Ejemplo Pérez\nCI: 1234567\nCiudad: Encarnación\nDirección exacta: Calle Ejemplo 123 entre Calle Uno y Calle Dos\nNúmero de contacto: 0981000014\nProducto y cantidad: Limpiador de Lengua 1'}
              style={{ width: '100%', minHeight: 220, fontFamily: 'monospace', fontSize: 13, resize: 'vertical' }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
              <button
                className="btn btn-primary"
                disabled={procesandoManual || !textoManual.trim()}
                onClick={procesarPedidosManual}
              >
                {procesandoManual ? 'Procesando…' : 'Procesar pedido(s)'}
              </button>
            </div>
          </div>
          <div className="card card-sm" style={{ padding: 14, fontSize: 12, color: 'var(--text-muted)' }}>
            <Info size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            Se asigna automáticamente una referencia <b>WA-0001, WA-0002...</b> — nunca choca con la numeración
            de Shopify (que es solo números). Se marca como <b>pago anticipado</b> por defecto: destildalo en la
            tabla si algún caso no lo es.
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          MODO: CSV / MANUAL — PREVIEW (comparten toda la tabla y el despacho)
      ═══════════════════════════════════════════════════ */}
      {(modo === 'csv' || modo === 'manual') && step === 'preview' && (
        <>
          {/* Alerta de datos faltantes */}
          {conFaltantes.length > 0 && (
            <div className="alert alert-warning">
              <AlertTriangle size={15} />
              <div>
                <div style={{ fontWeight: 600 }}>{conFaltantes.length} pedido(s) a despachar con datos faltantes</div>
                <div style={{ fontSize: 12, marginTop: 4 }}>
                  {conFaltantes.map(p => `#${p.n_referencia} (falta ${p.faltantes.join(', ')})`).join(' · ')}
                </div>
                <div style={{ fontSize: 11, marginTop: 4, color: 'var(--text-muted)' }}>Revisá estos antes de generar las guías o el Excel.</div>
              </div>
            </div>
          )}

          {/* Ultrawide: tabla de pedidos a la izquierda; números, bultos y las 3 acciones en el riel */}
          <div className="ultra-split" style={{ gap: 20 }}>
          <div className="ultra-rail ultra-rail-libre ultra-contents" style={{ gridColumn: 2, gridRow: 1 }}>
          {/* KPIs */}
          <div className="kpi-grid ultra-o1">
            <div className="kpi-card">
              <div className="kpi-label">📦 Para despachar</div>
              <div className="kpi-value accent">{paraDespacho.length}</div>
              <div className="kpi-sub">Confirmados + Ayuda</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">💰 Valor a cobrar</div>
              <div className="kpi-value green">{formatGs(stats.valorDespacho)}</div>
              <div className="kpi-sub">Total COD a despachar</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">🎯 Ticket promedio</div>
              <div className="kpi-value">{formatGs(stats.ticketProm)}</div>
              <div className="kpi-sub">Por pedido</div>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">📊 Tasa confirmación</div>
              <div className="kpi-value accent">{stats.total ? Math.round((stats.confirmados + stats.ayuda) / stats.total * 100) : 0}%</div>
              <div className="kpi-sub">{stats.confirmados + stats.ayuda} de {stats.total}</div>
            </div>
          </div>

          {/* Barra de estados */}
          {stats.total > 0 && (
            <div className="card card-sm ultra-o2">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>Distribución de estados</span>
              </div>
              <div style={{ height: 8, background: 'var(--bg-hover)', borderRadius: 4, overflow: 'hidden', display: 'flex' }}>
                <div style={{ width: `${stats.confirmados / stats.total * 100}%`, background: 'var(--green)', transition: 'width 0.5s' }} />
                <div style={{ width: `${stats.ayuda / stats.total * 100}%`, background: 'var(--purple)', transition: 'width 0.5s' }} />
                <div style={{ width: `${stats.pending / stats.total * 100}%`, background: 'var(--yellow)', transition: 'width 0.5s' }} />
                <div style={{ width: `${stats.cancelados / stats.total * 100}%`, background: 'var(--red)', transition: 'width 0.5s' }} />
              </div>
              <div style={{ display: 'flex', gap: 16, marginTop: 8, fontSize: 11, flexWrap: 'wrap' }}>
                {[
                  { color: 'var(--green)', label: `Confirmados ${stats.confirmados}` },
                  { color: 'var(--purple)', label: `Ayuda ${stats.ayuda}` },
                  { color: 'var(--yellow)', label: `Pendiente ${stats.pending}` },
                  { color: 'var(--red)', label: `Cancelados ${stats.cancelados}` },
                ].map((l, i) => (
                  <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: l.color, flexShrink: 0 }} />
                    <span style={{ color: 'var(--text-secondary)' }}>{l.label}</span>
                  </span>
                ))}
              </div>
              {stats.fueraCobertura > 0 && (
                <div style={{ marginTop: 12, padding: '10px 14px', borderRadius: 8, background: 'rgba(234,179,8,0.1)', border: '1px solid var(--yellow)', display: 'flex', alignItems: 'center', gap: 10 }}>
                  <MapPin size={16} color="var(--yellow)" style={{ flexShrink: 0 }} />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    <strong style={{ color: 'var(--yellow)' }}>{stats.fueraCobertura} pedido{stats.fueraCobertura === 1 ? '' : 's'} confirmado{stats.fueraCobertura === 1 ? '' : 's'} pero fuera de cobertura PaP.</strong> Punto a Punto no figura con cobranza en esas ciudades, así que no se despachan. Buscalos abajo marcados con 📍 — si sabés que PaP igual llega, tocá el botón para despacharlos igual.
                  </span>
                </div>
              )}
              {(stats.bloqueados > 0 || stats.enRiesgo > 0) && (
                <div style={{ marginTop: 12, padding: '10px 14px', borderRadius: 8, background: 'rgba(239,68,68,0.1)', border: '1px solid var(--red)', display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                  <AlertTriangle size={16} color="var(--red)" style={{ flexShrink: 0, marginTop: 1 }} />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {stats.bloqueados > 0 && <><strong style={{ color: 'var(--red)' }}>{stats.bloqueados} pedido{stats.bloqueados === 1 ? '' : 's'} bloqueado{stats.bloqueados === 1 ? '' : 's'} por historial de no recepción.</strong> Esos clientes ya no recibieron varias veces — no se despachan. Buscalos con 🚫: podés habilitarlos bajo tu criterio o exigir pago anticipado. </>}
                    {stats.enRiesgo > 0 && <>{stats.bloqueados > 0 ? '' : <strong style={{ color: 'var(--yellow)' }}>Atención: </strong>}<span style={{ color: 'var(--yellow)' }}>{stats.enRiesgo} cliente{stats.enRiesgo === 1 ? '' : 's'} con algún antecedente (⚠) — conviene pedirles pago anticipado.</span></>}
                  </span>
                </div>
              )}
              {stats.prepagos > 0 && (
                <div style={{ marginTop: 12, padding: '10px 14px', borderRadius: 8, background: 'var(--green-dim)', border: '1px solid var(--green)', display: 'flex', alignItems: 'center', gap: 10 }}>
                  <CheckCircle size={16} color="var(--green)" style={{ flexShrink: 0 }} />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    <strong style={{ color: 'var(--green)' }}>{stats.prepagos} pedido{stats.prepagos === 1 ? '' : 's'} pagado{stats.prepagos === 1 ? '' : 's'} por adelantado ({formatGs(stats.montoPrepago)}).</strong> En la guía dirán "YA PAGADO — NO COBRAR" y en la cabecera van con importe 0. El repartidor no cobra nada de esos.
                  </span>
                </div>
              )}
            </div>
          )}
          {paraDespacho.length > 0 && (
            <div className="ultra-o3" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="card card-sm">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, marginBottom: 12 }}>
                  <Package size={15} color="var(--accent)" /> Bultos a preparar
                </div>
                {porProducto.map(([prod, cant], i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: i < porProducto.length - 1 ? '1px solid var(--border)' : 'none' }}>
                    <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{prod}</span>
                    <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--accent)', fontFamily: 'var(--font-display)' }}>{cant} u</span>
                  </div>
                ))}
              </div>
              <div className="card card-sm">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 700, marginBottom: 12 }}>
                  <MapPin size={15} color="var(--green)" /> Por ciudad
                </div>
                {porCiudad.slice(0, 6).map(([ciudad, cant], i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', borderBottom: i < Math.min(porCiudad.length, 6) - 1 ? '1px solid var(--border)' : 'none' }}>
                    <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{ciudad}</span>
                    <span style={{ fontSize: 14, fontWeight: 800, color: 'var(--green)', fontFamily: 'var(--font-display)' }}>{cant}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 3 acciones */}
          <div className="ultra-o4" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
            <div className="card" style={{ textAlign: 'center', padding: '20px 16px' }}>
              <div style={{ width: 44, height: 44, borderRadius: 12, background: 'var(--purple-dim)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                <ShoppingBag size={22} color="var(--purple)" />
              </div>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Cargar Ventas</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 14 }}>
                {paraDespacho.length} pedidos como pendiente (solo confirmados + ayuda)
              </div>
              {resultado ? (
                <div>
                  {resultado.ok > 0 && (
                    <div style={{ fontSize: 12, color: 'var(--green)', fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                      <CheckCircle size={14} /> {resultado.ok} cargadas {resultado.fail > 0 && <span style={{ color: 'var(--red)' }}>· {resultado.fail} fallaron</span>}
                    </div>
                  )}
                  {resultado.duplicados && resultado.duplicados.length > 0 && (
                    <div style={{ fontSize: 11, color: 'var(--yellow)', marginTop: 6, lineHeight: 1.4 }}>
                      ⚠ {resultado.duplicados.length} duplicado(s) ya cargado(s), omitidos:<br />
                      <span style={{ color: 'var(--text-muted)' }}>{resultado.duplicados.map(r => `#${r}`).join(', ')}</span>
                    </div>
                  )}
                </div>
              ) : (
                <button className="btn btn-secondary" style={{ width: '100%', justifyContent: 'center' }} onClick={cargarVentas} disabled={cargando || !paraDespacho.length}>
                  {cargando ? 'Cargando...' : `Cargar ${paraDespacho.length} ventas`}
                </button>
              )}
            </div>

            <div className="card" style={{ textAlign: 'center', padding: '20px 16px' }}>
              <div style={{ width: 44, height: 44, borderRadius: 12, background: 'var(--green-dim)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                <FileSpreadsheet size={22} color="var(--green)" />
              </div>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Cabecera Excel</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 14 }}>
                {paraDespacho.length} filas — formato exacto Punto a Punto AC
              </div>
              <button className="btn btn-secondary" style={{ width: '100%', justifyContent: 'center' }} onClick={descargarExcel} disabled={!paraDespacho.length}>
                <Download size={13} /> Descargar Excel
              </button>
            </div>

            <div className="card" style={{ textAlign: 'center', padding: '20px 16px' }}>
              <div style={{ width: 44, height: 44, borderRadius: 12, background: 'var(--accent-dim)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 10px' }}>
                <FileText size={22} color="var(--accent)" />
              </div>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Guías Word</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 14 }}>
                {paraDespacho.length} guías 15×10cm en Word — abrí e imprimí
              </div>
              <button className="btn btn-primary" style={{ width: '100%', justifyContent: 'center' }} onClick={descargarGuiasDoc} disabled={!paraDespacho.length}>
                <Download size={13} /> Descargar Guías
              </button>
            </div>
          </div>

          </div>

          {/* Tabla con búsqueda */}
          <div className="ultra-main ultra-contents" style={{ gridColumn: 1, gridRow: 1 }}>
          <div className="card ultra-o5" style={{ padding: 0 }}>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <Eye size={14} color="var(--text-muted)" />
              <span style={{ fontSize: 13, fontWeight: 600 }}>Para despachar hoy ({paraDespachoTabla.length})</span>
              <div style={{ position: 'relative', marginLeft: 'auto', display: 'flex', alignItems: 'center' }}>
                <Search size={13} color="var(--text-muted)" style={{ position: 'absolute', left: 9 }} />
                <input
                  value={busqueda}
                  onChange={e => setBusqueda(e.target.value)}
                  placeholder="Buscar nombre, ciudad, ref..."
                  style={{ padding: '6px 10px 6px 28px', fontSize: 12, borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-card)', color: 'var(--text-primary)', width: 200 }}
                />
              </div>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {paraDespacho.length} salen hoy · {excluidos.length} no salen
              </span>
            </div>
            {paraDespachoTabla.length === 0 ? (
              <div style={{ padding: 32, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                {busqueda.trim() ? 'Sin resultados para esa búsqueda.' : 'Hoy no hay nada para despachar.'}
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="tabla-responsive">
                  {encabezadoPedidos}
                  <tbody>
                    {paraDespachoTabla.map(filaPedido)}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 29-10: lo que NO sale hoy, cerrado por defecto, con el motivo y quién lo resuelve (cancelados: en ningún lado) */}
          {noSaleTabla.length > 0 && (
            <details className="card ultra-o6" style={{ padding: 0 }}>
              <summary style={{ padding: '12px 16px', cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                No sale hoy ({noSaleTabla.length})
                <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)', marginLeft: 8 }}>{resumenQuien(noSaleTabla.map(p => p.noSale))}</span>
              </summary>
              <div style={{ overflowX: 'auto', borderTop: '1px solid var(--border)' }}>
                <table className="tabla-responsive">
                  {encabezadoPedidos}
                  <tbody>
                    {noSaleTabla.map(filaPedido)}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          </div>
          </div>
        </>
      )}

      {editando && (
        <ModalEditarPedido
          pedido={editando}
          onCerrar={() => setEditando(null)}
          onGuardar={(campos) => {
            setEdiciones(prev => ({ ...prev, [editando.n_referencia]: campos }))
            setEditando(null)
            toast('Pedido corregido — se recalculó la transportadora', 'success')
          }}
        />
      )}

      {editandoVoltra && (
        <ModalEditarPedido
          pedido={editandoVoltra}
          onCerrar={() => setEditandoVoltra(null)}
          onGuardar={(campos) => {
            edicionesVoltraRef.current = { ...edicionesVoltraRef.current, [editandoVoltra.n_referencia]: campos }
            setEditandoVoltra(null)
            traerPedidosVoltra()
            toast('Pedido corregido: se volvió a calcular', 'success')
          }}
        />
      )}

      {modalSalida && (
        <ModalSalida
          onClose={() => setModalSalida(false)}
          onConfirmado={() => { if (modo === 'ventas') fetchVentasPendientes() }}
        />
      )}
    </div>
  )
}
