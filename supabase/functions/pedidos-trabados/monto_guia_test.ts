// 02-12: guía en camino con monto distinto del pedido → un aviso "monto_corregido" al courier. Datos inventados.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { armarFilasMonto, claveCandadoMonto, configMontoGuia, type EntregaMonto, type PedidoMonto, procesarMontoGuia, textoCourierMonto } from "./monto_guia.ts";
import type { DepsActuar } from "./entregas_actuar.ts";

const E = (o: Partial<EntregaMonto> = {}): EntregaMonto => ({
  n_referencia: "VT-9327", transportadora: "lucero", categoria: "en_proceso", importe: 207000, guia_transportadora: "24997",
  nro_guia_pap: "L-VT-9327", estado_pap: "Fallido", created_at: "2026-11-30T10:00:00Z", tienda: "voltra", ...o,
});
const P = (o: Partial<PedidoMonto> = {}): PedidoMonto => ({ nombre: "#9327", total: 158000, tags: ["CONFIRMADO"], financiero: "pending", cancelado: false, ...o });

Deno.test("guía en camino con monto viejo (pedido editado) → fila con los dos montos", () => {
  const [f] = armarFilasMonto([E()], [P()]);
  assertEquals([f.ref, f.importe, f.total, f.guia, f.courier], ["VT-9327", 207000, 158000, "24997", "lucero"]);
  assertStringIncludes(textoCourierMonto(f), "el monto a cobrar correcto es Gs 158.000 (no Gs 207.000)");
});
Deno.test("no entra: monto igual, entregado/devuelto, pagado, parcial, crédito, retiro, cancelado, guía en 0, sin pedido, otra tienda", () => {
  assertEquals(armarFilasMonto([E({ importe: 158000 })], [P()]).length, 0);
  assertEquals(armarFilasMonto([E({ categoria: "entregado" })], [P()]).length, 0);
  assertEquals(armarFilasMonto([E({ categoria: "devuelto" })], [P()]).length, 0);
  assertEquals(armarFilasMonto([E()], [P({ tags: ["CONFIRMADO", "PAGO_VERIFICADO"] })]).length, 0);
  assertEquals(armarFilasMonto([E()], [P({ tags: ["SALDO_PENDIENTE"] })]).length, 0);
  assertEquals(armarFilasMonto([E()], [P({ tags: ["CREDITO"] })]).length, 0);
  assertEquals(armarFilasMonto([E()], [P({ tags: ["RETIRO_EN_CASA"] })]).length, 0);
  assertEquals(armarFilasMonto([E()], [P({ cancelado: true })]).length, 0);
  assertEquals(armarFilasMonto([E({ importe: 0 })], [P()]).length, 0);
  assertEquals(armarFilasMonto([E()], []).length, 0);
  assertEquals(armarFilasMonto([E({ tienda: "fw" })], [P()]).length, 0);
});
Deno.test("se mira la última guía del pedido; la vieja no_despachado no cuenta", () => {
  const vieja = E({ categoria: "no_despachado", importe: 999000, created_at: "2026-12-01T10:00:00Z" });
  assertEquals(armarFilasMonto([E(), vieja], [P()]).map((f) => f.importe), [207000]);
  const nueva = E({ importe: 158000, created_at: "2026-12-01T12:00:00Z" });
  assertEquals(armarFilasMonto([E(), nueva], [P()]).length, 0); // ya se corrigió en una guía más nueva
});
Deno.test("un aviso por guía + monto; si el monto vuelve a cambiar, otro aviso", async () => {
  const candados = new Set<string>(); const tg: string[] = [];
  const d: DepsActuar = {
    tomarCandado: (id: string) => Promise.resolve(candados.has(id) ? false : (candados.add(id), true)),
    soltarCandado: (id: string) => Promise.resolve(void candados.delete(id)),
    existeCandado: (id: string) => Promise.resolve(candados.has(id)),
    avisar: (t: string) => { tg.push(t); return Promise.resolve({ ok: true }); },
    esperar: () => Promise.resolve(),
  } as unknown as DepsActuar;
  const filas = armarFilasMonto([E()], [P()]);
  assertEquals((await procesarMontoGuia(filas, new Date(), d))[0].resultado, "avisado");
  assertEquals((await procesarMontoGuia(filas, new Date(), d))[0].resultado, "ya_avisado");
  assertEquals(tg.length, 1);
  assertStringIncludes(tg[0], "figura a cobrar");
  assert(candados.has(claveCandadoMonto(filas[0])));
  const otra = armarFilasMonto([E()], [P({ total: 129000 })]);
  await procesarMontoGuia(otra, new Date(), d);
  assertEquals(tg.length, 2);
  // simular no toca nada
  const r = await procesarMontoGuia(armarFilasMonto([E({ n_referencia: "VT-9400" })], [P({ nombre: "#9400" })]), new Date(), d, true);
  assertEquals([r[0].resultado, tg.length], ["simulado", 2]);
});
Deno.test("interruptor: sin fila = prendido; apagado lo apaga", () => {
  assertEquals(configMontoGuia(null).activo, true);
  assertEquals(configMontoGuia("apagado").activo, false);
  assertEquals(configMontoGuia({ activo: false }).activo, false);
  assertEquals(configMontoGuia('{"activo": true}').activo, true);
});
