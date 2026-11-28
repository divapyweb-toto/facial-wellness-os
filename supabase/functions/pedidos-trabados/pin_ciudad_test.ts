// 28-11 · Ciudad del pin desde la base: cómo se lee la respuesta de pin_ciudad (sin red).
import { assertEquals } from "@std/assert";
import { interpretarPin } from "./io.ts";

Deno.test("interpretarPin: ok, pendiente, fallo, fuera y respuestas raras", () => {
  assertEquals(interpretarPin({ estado: "ok", ciudad: " Capiatá ", depto: "Departamento Central", fuente: "photon" }), { estado: "ok", ciudad: "Capiatá", depto: "Departamento Central" });
  assertEquals(interpretarPin({ estado: "ok", ciudad: "Lambaré", depto: null }), { estado: "ok", ciudad: "Lambaré", depto: null });
  assertEquals(interpretarPin({ estado: "pendiente", intentos: 1 }), { estado: "pendiente" });
  assertEquals(interpretarPin({ estado: "fallo", intentos: 4, detalle: "photon 403; nominatim 403; " }), { estado: "fallo", detalle: "sin ciudad después de 4 intentos (photon 403; nominatim 403)" });
  assertEquals(interpretarPin({ estado: "fuera" }), { estado: "fallo", detalle: "el pin no está en Paraguay" });
  // ok sin ciudad o algo inesperado → pendiente (nunca se carga una ciudad vacía ni se gasta el intento)
  assertEquals(interpretarPin({ estado: "ok", ciudad: "" }), { estado: "pendiente" });
  assertEquals(interpretarPin(null), { estado: "pendiente" });
});
