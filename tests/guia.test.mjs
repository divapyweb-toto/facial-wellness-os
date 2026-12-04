// Datos inventados (repo público): coordenadas y calles de ejemplo, ningún cliente real.
import assert from 'node:assert/strict'
import { contenidoPaquete, direccionGuia, renglonesPaquete } from '../src/lib/guia.js'

let n = 0
const t = (nombre, fn) => { fn(); n++; console.log('ok -', nombre) }

t('dos renglones del mismo inhalador se suman (2 + 1 = 3 unidades)', () => {
  assert.equal(contenidoPaquete([{ producto_nombre: 'Inhalador de menta', cantidad: 2 }, { producto_nombre: 'Inhalador de menta', cantidad: 1 }]),
    'Inhalador nasal de menta: 3 unidades')
})
t('pedido mixto: producto A cantidad + producto B cantidad, en orden', () => {
  assert.equal(contenidoPaquete([{ producto_nombre: 'Inhalador de menta', cantidad: 3 }, { producto_nombre: 'Parches bucales', cantidad: 1 }]),
    'Inhalador nasal de menta: 3 unidades + Parches bucales: 1 paquete (30 u)')
})
t('nombre viejo del catálogo sale con el nombre de hoy, sin "Facial Wellness"', () => {
  assert.equal(contenidoPaquete([{ producto_nombre: 'Limpiador de Lengua Facial Wellness', cantidad: 2 }]), 'Raspador de lengua: 2 unidades')
})
t('JawFlex en pares, tiras en paquetes, singular y plural', () => {
  assert.equal(contenidoPaquete([{ producto_nombre: 'JawFlex Pro', cantidad: 3 }]), 'JawFlex Pro (ejercitador de mandíbula): 3 pares')
  assert.equal(contenidoPaquete([{ producto_nombre: 'Tiras nasales', cantidad: 2 }]), 'Tiras nasales: 2 paquetes (30 u c/u)')
  assert.equal(contenidoPaquete([{ producto_nombre: 'Botella Flexible', cantidad: 1 }]), 'Botella Flexible: 1 unidad')
})
t('Kit Deporte no se confunde con tiras ni botella; producto desconocido va con su nombre', () => {
  assert.equal(contenidoPaquete([{ producto_nombre: 'Kit Deporte Botella + Tiras', cantidad: 1 }]), 'Kit Deporte (botella + tiras nasales): 1 kit')
  assert.equal(contenidoPaquete([{ producto_nombre: 'Organizador', cantidad: 2 }]), 'Organizador: 2 unidades')
})
t('cantidad rara o vacía cuenta 1', () => {
  assert.deepEqual(renglonesPaquete([{ producto_nombre: 'Botella Flexible', cantidad: '' }]), [{ producto: 'Botella Flexible', cantidad: 1, unidad: 'unidad' }])
})
t('dos links + "Pin:" → texto limpio y un solo link (el del pin del cliente)', () => {
  const d = direccionGuia('Pin de ubicación, Mapa: https://maps.google.com/?q=-25.111111111111,-57.222222222222. Pin: -25.333333333333,-57.444444444444 https://maps.google.com/?q=-25.333333333333,-57.444444444444')
  assert.equal(d.mapa, 'maps.google.com/?q=-25.333333,-57.444444')
  assert.equal(d.texto, 'Ubicación por pin (ver mapa)')
})
t('un link solo', () => {
  const d = direccionGuia('Pin de ubicación, Mapa: https://maps.google.com/?q=-25.1234567,-57.7654321')
  assert.equal(d.mapa, 'maps.google.com/?q=-25.123457,-57.765432')
  assert.equal(d.texto, 'Ubicación por pin (ver mapa)')
})
t('calle escrita + link: queda la calle y el link aparte', () => {
  const d = direccionGuia('Calle Inventada 123 casi Otra, portón negro. https://maps.google.com/?q=-25.5,-54.6')
  assert.equal(d.texto, 'Calle Inventada 123 casi Otra, portón negro.')
  assert.equal(d.mapa, null) // 1 decimal no es un pin: no se inventa un link
})
t('calle escrita + link con coordenadas reales de formato', () => {
  const d = direccionGuia('Calle Inventada 456. https://maps.google.com/?q=-25.5000,-54.6000')
  assert.equal(d.texto, 'Calle Inventada 456.')
  assert.equal(d.mapa, 'maps.google.com/?q=-25.5,-54.6')
})
t('sin mapa: la dirección queda igual', () => {
  assert.deepEqual(direccionGuia('Barrio Ejemplo, calle Inventada y Otra'), { texto: 'Barrio Ejemplo, calle Inventada y Otra', mapa: null })
  assert.deepEqual(direccionGuia(''), { texto: '', mapa: null })
})
t('04-12: con REGALO_INHALADOR se suma el inhalador de regalo como renglón aparte', () => {
  assert.equal(contenidoPaquete([{ producto_nombre: 'Raspador de Lengua', cantidad: 2, regaloInhalador: true }]),
    'Raspador de lengua: 2 unidades + Inhalador de Menta (regalo): 1 unidad')
  assert.equal(contenidoPaquete([{ producto_nombre: 'Inhalador de menta', cantidad: 1 }], { regaloInhalador: true }),
    'Inhalador nasal de menta: 1 unidad + Inhalador de Menta (regalo): 1 unidad')
  assert.equal(contenidoPaquete([{ producto_nombre: 'Raspador de Lengua', cantidad: 2 }]), 'Raspador de lengua: 2 unidades')
})
console.log(`${n} pruebas ok`)
