import { assertEquals } from "jsr:@std/assert@1";
import { cantidadActual, lineasActuales, totalActual } from "./pedido_actual.ts";

const editado = {
  total_price: "207000.00", current_total_price: "158000.00",
  line_items: [
    { title: "Raspador", quantity: 2, current_quantity: 2 },
    { title: "Parches", quantity: 1, current_quantity: 0 },
  ],
};

Deno.test("total: pedido editado usa el actual, no el original", () => {
  assertEquals(totalActual(editado), 158000);
});
Deno.test("total: sin current (borrador) usa total_price", () => {
  assertEquals(totalActual({ total_price: "129000.00" }), 129000);
});
Deno.test("total: GraphQL usa currentTotalPriceSet y si falta totalPriceSet", () => {
  assertEquals(totalActual({ totalPriceSet: { shopMoney: { amount: "207000.0" } }, currentTotalPriceSet: { shopMoney: { amount: "158000.0" } } }), 158000);
  assertEquals(totalActual({ totalPriceSet: { shopMoney: { amount: "129000.0" } } }), 129000);
});
Deno.test("total: current 0 sin cancelar (pagado y reembolsado entero) es 0, no el original", () => {
  assertEquals(totalActual({ total_price: "129000", current_total_price: "0.00" }), 0);
});
Deno.test("total: sin datos → null", () => {
  assertEquals(totalActual({}), null);
  assertEquals(totalActual(null), null);
});
Deno.test("cantidad: actual, si falta la original, si falta 1", () => {
  assertEquals(cantidadActual({ quantity: 1, current_quantity: 0 }), 0);
  assertEquals(cantidadActual({ quantity: 3 }), 3);
  assertEquals(cantidadActual({ quantity: 2, currentQuantity: 1 }), 1);
  assertEquals(cantidadActual({}), 1);
});
Deno.test("líneas: saca las quitadas (REST y GraphQL)", () => {
  assertEquals(lineasActuales(editado).map((l) => l.title), ["Raspador"]);
  assertEquals(lineasActuales({ lineItems: { nodes: [{ title: "A", quantity: 1, currentQuantity: 0 }, { title: "B", quantity: 1 }] } }).map((l) => l.title), ["B"]);
  assertEquals(lineasActuales({ lineItems: { edges: [{ node: { title: "C", quantity: 1 } }] } }).map((l) => l.title), ["C"]);
  assertEquals(lineasActuales({}), []);
});

const cancelado = {
  cancelled_at: "2026-11-20T10:00:00-03:00", total_price: "158000.00", current_total_price: "0.00",
  line_items: [{ title: "Raspador", quantity: 2, current_quantity: 0 }],
};
Deno.test("cancelado: Shopify pone todo en 0 → se usa lo original (REST y GraphQL)", () => {
  assertEquals(totalActual(cancelado), 158000);
  assertEquals(cantidadActual(cancelado.line_items[0], cancelado), 2);
  assertEquals(lineasActuales(cancelado).map((l) => l.title), ["Raspador"]);
  const g = { cancelledAt: "2026-11-20T13:00:00Z", totalPriceSet: { shopMoney: { amount: "129000.0" } }, currentTotalPriceSet: { shopMoney: { amount: "0.0" } } };
  assertEquals(totalActual(g), 129000);
});
