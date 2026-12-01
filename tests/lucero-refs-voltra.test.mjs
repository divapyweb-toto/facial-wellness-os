// 01-12: referencias de Lucero sin "VT-" asociadas al pedido de Voltra por teléfono e importe. Datos inventados.
import assert from 'node:assert/strict'
import { asociarRefsVoltra, exportLuceroAEntregas } from '../src/lib/exportLucero.js'

let n = 0
const t = (nombre, fn) => { fn(); n++; console.log('ok -', nombre) }
const ventas = [
  { n_referencia: 'VT-9109', cliente_telefono: '+595 981 000 111', total: 158000 },
  { n_referencia: 'VT-9112', cliente_telefono: '0981000222', total: 79000 },
  { n_referencia: 'VT-9112', cliente_telefono: '0981000222', total: 33000 }, // pedido de 2 líneas: se suma
  { n_referencia: '9200', cliente_telefono: '0981000333', total: 112000 }, // Facial Wellness con el mismo número
  { n_referencia: 'VT-9200', cliente_telefono: '0981000333', total: 112000 },
]
const item = (codigo, telefono, total, extra = {}) => ({ codigo, referencia: codigo, telefono, total, categoria: 'entregado', estado: 'Entregado', ...extra })

t('"9109" con teléfono e importe iguales → VT-9109, la clave de la fila sigue siendo L-9109', () => {
  const r = asociarRefsVoltra([item('9109', '0981000111', 158000)], ventas)
  assert.equal(r.items[0].referencia, 'VT-9109')
  const [fila] = exportLuceroAEntregas(r.items)
  assert.equal(fila.nro_guia_pap, 'L-9109')
  assert.equal(fila.n_referencia, 'VT-9109')
  assert.equal(fila.tienda, 'voltra')
  assert.deepEqual(r.asociados, [{ codigo: '9109', ref: 'VT-9109' }])
})
t('"9112f" (letra al final) y pedido de 2 líneas: suma el importe', () => {
  const r = asociarRefsVoltra([item('9112f', '0981000222', 112000)], ventas)
  assert.equal(r.items[0].referencia, 'VT-9112')
})
t('teléfono o importe distinto → no se toca y se avisa', () => {
  const r = asociarRefsVoltra([item('9109', '0981999999', 158000), item('9112', '0981000222', 99000)], ventas)
  assert.equal(r.items[0].referencia, '9109')
  assert.equal(r.items[1].referencia, '9112')
  assert.deepEqual(r.dudosos.map((d) => d.motivo), ['el teléfono no coincide', 'el importe no coincide'])
})
t('si también existe la venta de Facial Wellness con ese número, no se adivina', () => {
  const r = asociarRefsVoltra([item('9200', '0981000333', 112000)], ventas)
  assert.equal(r.items[0].referencia, '9200')
  assert.equal(r.dudosos.length, 1)
})
t('sin pedido VT con ese número, o ya con VT-, queda igual y sin aviso', () => {
  const r = asociarRefsVoltra([item('7777', '0981000111', 158000), item('VT-9109', '0981000111', 158000, { referencia: 'VT-9109' })], ventas)
  assert.equal(r.items[0].referencia, '7777')
  assert.equal(r.items[1].referencia, 'VT-9109')
  assert.equal(r.items[1].clave, undefined)
  assert.equal(r.asociados.length + r.dudosos.length, 0)
  assert.equal(exportLuceroAEntregas(r.items)[1].nro_guia_pap, 'L-VT-9109')
})
console.log(`${n} pruebas ok`)
