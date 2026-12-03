// 03-12: lo que falta entregar en Reportes (ventas pendientes + confirmados sin venta). Datos inventados.
import assert from 'node:assert/strict'
import { costoDeLineas, costosPorFamilia, pedidosSinVenta, refVoltraDe, resumenPorEntregar } from '../src/lib/porEntregar.js'

let n = 0
const t = (nombre, fn) => { fn(); n++; console.log('ok -', nombre) }
const P = (o = {}) => ({ nombre: '#9101', total: 158000, estado_confirmacion: 'confirmado', es_borrador: false, tags: ['CONFIRMADO'], cancelado: false, test: false,
  line_items: [{ title: 'Raspador de Lengua', quantity: 2 }], ...o })

t('referencia: #9101 → VT-9101; nombres raros → null', () => {
  assert.equal(refVoltraDe('#9101'), 'VT-9101')
  assert.equal(refVoltraDe('#D12'), null)
  assert.equal(refVoltraDe(''), null)
})
t('sin venta: solo confirmados, sin venta, sin cancelar, sin prueba, sin reemplazado, sin borrador', () => {
  const ps = [
    P(), P({ nombre: '#9102' }), P({ nombre: '#9103', estado_confirmacion: 'pendiente' }), P({ nombre: '#9104', cancelado: true }),
    P({ nombre: '#9105', tags: ['CONFIRMADO', 'PRUEBA'] }), P({ nombre: '#9106', tags: ['REEMPLAZADO_POR_#9107'] }),
    P({ nombre: '#9108', es_borrador: true }), P({ nombre: '#9109', tags: 'CONFIRMADO, CANCELADO_CLIENTE' }), P({ nombre: '#9110', test: true }),
  ]
  assert.deepEqual(pedidosSinVenta(ps, new Set(['VT-9102'])).map(p => p.ref), ['VT-9101'])
})
t('costo por líneas actuales y familia (línea quitada no cuenta)', () => {
  const cpf = costosPorFamilia([{ nombre: 'Raspador de Lengua', costo_unit: 12000 }, { nombre: 'Parches bucales', costo_unit: 9000 }])
  assert.equal(costoDeLineas([{ title: 'Raspador de Lengua', quantity: 2, current_quantity: 2 }, { title: 'Parches bucales', quantity: 1, current_quantity: 0 }], cpf), 24000)
  assert.equal(costoDeLineas([{ title: 'Producto desconocido', quantity: 1 }], cpf), 0)
})
t('resumen: tasa solo sobre precio − costo; flete sobre todos; suma a la firme', () => {
  const cpf = { lengua: 12000 }
  const r = resumenPorEntregar({
    ventasPendientes: [{ n_referencia: 'VT-9001', total: 79000, costo_prod: 12000, costo_envio: 30000 }, { n_referencia: 'VT-9001', total: 79000, costo_prod: 12000, costo_envio: 0 }],
    sinVenta: [{ ref: 'VT-9101', total: 158000, line_items: [{ title: 'Raspador de Lengua', quantity: 2 }] }],
    costoPorFamilia: cpf, fletePromedio: 30000, tasa: 0.8, utilidadFirme: -200000,
  })
  assert.equal(r.n, 2) // VT-9001 (2 líneas) + VT-9101
  assert.deepEqual([r.nVentas, r.nSinVenta], [1, 1])
  assert.equal(r.facturacion, 316000)
  assert.equal(r.costoProd, 48000)
  assert.equal(r.flete, 60000)
  assert.equal(r.aporteEsperado, 0.8 * (316000 - 48000) - 60000) // 154.400
  assert.equal(r.utilidadEsperada, -200000 + 154400)
  assert.equal(r.ivaIncluido, Math.round(0.8 * 316000 / 11))
})
t('sin nada por entregar: aporte 0 y la esperada es la firme', () => {
  const r = resumenPorEntregar({ utilidadFirme: 50000, tasa: 0.85 })
  assert.deepEqual([r.n, r.aporteEsperado, r.utilidadEsperada], [0, 0, 50000])
})
console.log(`${n} pruebas ok`)
