// 10-12: formato nuevo de la rendición de Lucero (lote en el título, sin "Bruto", columna "ID" = guía, "Fulfillment").
// Datos inventados con la misma forma que el archivo real.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsearRendicionLucero, resumenRendicionLucero, rendicionLuceroAEntregas, corregirFechaLote, fechaDesdeNombreArchivo } from '../src/lib/rendicionLucero.js'

const filas = [
  ['Rendición lote #9802', '', '', '', '', '', '', '', '', '', ''],
  ['Empresa', 'Facial Wellness', 'Fecha', '04/11/2026', 'Estado', 'pendiente', '', '', '', '', ''],
  ['Tarifas', 80000, 'Fulfillment', 0, 'TotalPago', 48000, '', '', '', '', ''],
  ['ID', 'Código operación', 'Cliente recibe', 'EstadoFinal', 'Ciudad', 'Item', 'Cantidad', 'Tarifa', 'Fulfillment', 'TotalCobrar', 'PagoCliente'],
  [90001, 'VT-9001', 'Cliente A', 'devuelto', 'LUQUE', 'x1', 1, 50000, 0, 0, -50000],
  [90002, 'VT-9002', 'Cliente B', 'entregado', 'ASUNCION', 'x2', 1, 30000, 0, 128000, 98000],
]

test('lee lote del título, guía de la columna ID y no inventa un Bruto 0', () => {
  const p = parsearRendicionLucero(filas)
  assert.equal(p.lote, '9802')
  assert.equal(p.bruto, null)
  assert.equal(p.fulfillment, 0)
  assert.equal(p.items[1].envioId, '90002')
  assert.equal(p.fecha, '2026-11-04')
})

test('sin Bruto en la cabecera: cuadra con Tarifas, Fulfillment y TotalPago', () => {
  const r = resumenRendicionLucero(parsearRendicionLucero(filas))
  assert.equal(r.todoCuadra, true)
  assert.equal(r.brutoEnCabecera, false)
  assert.equal(r.sumaCobrar, 128000)
})

test('un descuadre real se sigue avisando', () => {
  const mal = filas.map((f, i) => i === 2 ? ['Tarifas', 80000, 'Fulfillment', 0, 'TotalPago', 50000] : f)
  const r = resumenRendicionLucero(parsearRendicionLucero(mal))
  assert.equal(r.todoCuadra, false)
  assert.deepEqual(r.diferencias.map(d => d.etiqueta), ['Total a depositar'])
})

test('formato viejo con Bruto sigue comparando el Bruto', () => {
  const viejo = [
    ['Resumen de lote'],
    ['Lote', 419, 'Empresa', 'Facial Wellness', 'Fecha', '31/07/2026', 'Estado', 'pendiente'],
    ['Bruto', 100000, 'Tarifas', 30000, 'Multas', 0, 'TotalPago', 70000],
    ['ItemID', 'EnvioID', 'Código operación', 'Cliente recibe', 'EstadoFinal', 'Ciudad', 'Item', 'Cantidad', 'Tarifa', 'TotalCobrar', 'PagoCliente'],
    [1, 555, 'VT-9003', 'X', 'entregado', 'LUQUE', 'x1', 1, 30000, 112000, 82000],
  ]
  const p = parsearRendicionLucero(viejo)
  assert.equal(p.lote, '419')
  assert.equal(p.items[0].envioId, '555')
  const r = resumenRendicionLucero(p)
  assert.deepEqual(r.diferencias.map(d => d.etiqueta), ['Bruto cobrado', 'Total a depositar'])
})

test('sin número de guía en el archivo no se borra la guía guardada', () => {
  const sinId = filas.map((f, i) => i === 3 ? f.map(c => c === 'ID' ? 'Otro' : c) : f)
  const [, fila] = rendicionLuceroAEntregas(parsearRendicionLucero(sinId))
  assert.equal('guia_transportadora' in fila, false)
  const [, conId] = rendicionLuceroAEntregas(parsearRendicionLucero(filas))
  assert.equal(conId.guia_transportadora, '90002')
})

test('fecha de lote anterior a sus entregas → fecha del archivo', () => {
  const p = parsearRendicionLucero(filas)
  const f = fechaDesdeNombreArchivo('rendicion_Facial_Wellness_9802_20261210_143044.xlsx')
  assert.equal(f, '2026-12-10')
  const c = corregirFechaLote(p, { 'L-VT-9002': '2026-11-30' }, f)
  assert.equal(c.fecha, '2026-12-10')
  assert.equal(c.fechaOriginal, '2026-11-04')
  assert.equal(c.fechaCorregida, true)
  assert.equal(rendicionLuceroAEntregas(c)[1].fecha_rendido, '2026-12-10')
})

test('fecha de lote posible no se toca; sin archivo usa la última entrega', () => {
  const p = { ...parsearRendicionLucero(filas), fecha: '2026-12-04' }
  assert.equal(corregirFechaLote(p, { 'L-VT-9002': '2026-11-26' }, '2026-12-10').fecha, '2026-12-04')
  const q = parsearRendicionLucero(filas)
  assert.equal(corregirFechaLote(q, { 'L-VT-9002': '2026-11-30' }, null).fecha, '2026-11-30')
})
