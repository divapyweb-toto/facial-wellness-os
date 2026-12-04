// 12-10: pago anticipado con prioridad, sin descuento. Datos inventados (repo público).
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { claveOfertaPrioridad, leerConfigPagoPrioridad, medioPagoAnticipado, motivoSinOfertaPrioridad, pagadoCompleto, pedidoPagado, textoOfertaPrioridad } from "./pago_anticipado.ts";

const ON = { activo: true, alias: "alias@ejemplo.com", titular: "Voltra E.A.S." };

Deno.test("leerConfigPagoPrioridad: sin clave, rara, apagada o sin alias → apagada; titular por defecto", () => {
  for (const v of [null, "x", [], { activo: false, alias: "alias@ejemplo.com" }, { activo: true }, { activo: true, alias: "  " }, { activo: "true", alias: "a" }]) {
    assertEquals(leerConfigPagoPrioridad(v).activo, false, JSON.stringify(v));
  }
  assertEquals(leerConfigPagoPrioridad(ON), ON);
  assertEquals(leerConfigPagoPrioridad({ activo: true, alias: " alias@ejemplo.com " }), ON);
});

Deno.test("textoOfertaPrioridad: palabras del dueño, sin QR, sin descuento ni demoras inventadas", () => {
  const t = textoOfertaPrioridad(ON);
  assertEquals(
    t,
    "📦 ¡Tu pedido quedó confirmado!\nSi querés recibirlo antes, podés pagarlo ahora por transferencia y sale con prioridad en el primer despacho.\n💳 Transferí a: alias@ejemplo.com — Voltra E.A.S.\nSi preferís, pagás al recibir como siempre 👍",
  );
  assertFalse(/QR|descuento|menos|%|alta demanda|d[ií]as|garant|listo para salir/i.test(t));
  assertEquals(claveOfertaPrioridad(5550001), "prio:5550001");
});

Deno.test("pedidoPagado: PAGO_VERIFICADO, PAGADO, PAGADO_QR o Shopify paid; el resto no", () => {
  for (const tags of [["PAGO_VERIFICADO"], ["pagado"], ["PAGADO_QR"], "CONFIRMADO, PAGADO"]) assert(pedidoPagado({ tags }), JSON.stringify(tags));
  assert(pedidoPagado({ tags: [], raw: { financial_status: "paid" } }));
  assert(pedidoPagado({ tags: [], raw: { displayFinancialStatus: "PAID" } }));
  for (const tags of [[], ["OFERTA_PAGO_ANTICIPADO"], ["PAGO_ANTICIPADO_COMPROBANTE"], ["NO_PAGADO_X"]]) assertFalse(pedidoPagado({ tags }), JSON.stringify(tags));
  assertFalse(pedidoPagado({ tags: null, raw: { financial_status: "pending" } }));
});

Deno.test("motivoSinOfertaPrioridad: pagado, retiro, prueba, mayorista, cancelado, ya salió, comprobante u oferta vieja → no; WhatsApp sí", () => {
  const casos: Array<[Parameters<typeof motivoSinOfertaPrioridad>[0], string | null]> = [
    [{ tags: ["CONFIRMADO"] }, null],
    [{ tags: ["ORIGEN_WHATSAPP", "CONFIRMADO", "OFERTA_PAGO_ANTICIPADO"] }, null], // el vendedor lo pone al crearlo
    [{ tags: ["CONFIRMADO"], estado_envio: "EN_PREPARACION" }, null],
    [{ tags: ["CONFIRMADO", "PAGO_VERIFICADO"] }, "ya_pagado"],
    [{ tags: ["CONFIRMADO", "PAGADO"] }, "ya_pagado"],
    [{ tags: ["CONFIRMADO", "PAGADO_QR"] }, "ya_pagado"],
    [{ tags: ["CONFIRMADO"], raw: { financial_status: "paid" } }, "ya_pagado"],
    [{ tags: ["CONFIRMADO", "RETIRO_EN_CASA"] }, "retiro_en_casa"],
    [{ tags: ["PRUEBA_E2E"] }, "prueba_e2e"],
    [{ tags: ["MAYORISTA", "CONFIRMADO"] }, "mayorista"],
    [{ tags: ["SIN_MENSAJES"] }, "mayorista"],
    [{ tags: ["CONFIRMADO", "SIN_COBERTURA"] }, "sin_cobertura"], // 16-11 (B1): tiene que pagar por adelantado, nunca "pagás al recibir"
    [{ tags: [], raw: { cancelled_at: "2026-10-12T10:00:00-03:00" } }, "cancelado"],
    [{ tags: [], estado_confirmacion: "cancelado_cliente" }, "cancelado"],
    [{ tags: [], estado_envio: "DESPACHADO" }, "envio_DESPACHADO"],
    [{ tags: [], estado_envio: "ENTREGADO" }, "envio_ENTREGADO"],
    [{ tags: ["CONFIRMADO"], raw: { fulfillment_status: "fulfilled" } }, "ya_preparado"], // ya despachado
    [{ tags: ["CONFIRMADO"], raw: { displayFulfillmentStatus: "FULFILLED" } }, "ya_preparado"],
    [{ tags: ["CONFIRMADO", "PAGO_ANTICIPADO_COMPROBANTE"] }, "comprobante_ya_recibido"],
    [{ tags: ["CONFIRMADO", "OFERTA_PAGO_ANTICIPADO"] }, "oferta_ya_enviada"], // web: la oferta vieja al confirmar
  ];
  for (const [p, esperado] of casos) assertEquals(motivoSinOfertaPrioridad(p), esperado, JSON.stringify(p));
});

Deno.test("seed_config_wa.sql: pago_prioridad apagado y sin alias (el alias va solo en la base)", async () => {
  const sql = await Deno.readTextFile(new URL("../../seed_config_wa.sql", import.meta.url));
  const json = (clave: string) => {
    const m = new RegExp(`\\('${clave}',\\s*'([^']*)'::jsonb\\)`).exec(sql);
    return m ? JSON.parse(m[1]) : undefined;
  };
  assertEquals(json("pago_prioridad"), { activo: false, alias: null, titular: "Voltra E.A.S." });
  assertEquals(leerConfigPagoPrioridad(json("pago_prioridad")).activo, false);
  // El descuento sigue apagado en la semilla (y ya no lo lee ningún código).
  assertEquals(json("pago_anticipado_descuento")?.activo, false);
  // La clave vieja pago_anticipado (con los datos de la cuenta en null) está en su propia semilla.
  assertEquals(json("pago_anticipado"), undefined);
});

Deno.test("29-10 pagadoCompleto: tags de pago sin saldo pendiente; Shopify paid NO cuenta; medio para el reembolso", () => {
  assert(pagadoCompleto({ tags: ["PAGADO", "PRIORIDAD"] }));
  assert(pagadoCompleto({ tags: ["pago_verificado"] }));
  assert(pagadoCompleto({ tags: "PAGADO_QR, OTRA" }));
  assertFalse(pagadoCompleto({ tags: ["PAGADO", "SALDO_PENDIENTE"] }));
  assertFalse(pagadoCompleto({ tags: ["PAGO_VERIFICADO", "PAGO_PARCIAL"] }));
  assertFalse(pagadoCompleto({ tags: [] }));
  assertFalse(pagadoCompleto({ tags: ["PAGO_ANTICIPADO_COMPROBANTE"] }));
  assertEquals(medioPagoAnticipado({ tags: ["PAGADO_QR", "PAGO_VERIFICADO"] }), "QR");
  assertEquals(medioPagoAnticipado({ tags: ["PAGADO", "PAGO_VERIFICADO"] }), "transferencia");
  assert(medioPagoAnticipado({ tags: ["PAGADO"] }).includes("sin registrar"));
});

// 04-12: prueba A/B "transferencia + regalo". Datos inventados.
import { corteRegalo as _corte, evaluarRegaloPago as _evalRegalo, grupoRegaloAB as _grupo, leerConfigRegaloAB as _leerRab, regaloABCorre as _corre, textoHastaRegalo as _hasta, textoRegaloConCorte as _conCorte } from "./pago_anticipado.ts";
Deno.test("04-12 regalo_ab: grupo par/impar, fecha y stock mínimo", () => {
  assertEquals([_grupo("#1342"), _grupo("#1343"), _grupo(""), _grupo(null)], ["B", "A", null, null]);
  const c = _leerRab({ requerido: {}, regalo_ab: { activo: true, desde: "2026-12-09", texto: "🎁", stock_min: 50 } });
  assertEquals([_corre(c, "2026-12-08", 200), _corre(c, "2026-12-09", 200), _corre(c, "2026-12-09", 50), _corre(c, "2026-12-09", null)], [false, true, false, false]);
  assertEquals(_leerRab({ regalo_ab: { activo: true, desde: "9/12", texto: "🎁" } }).activo, false);
  assertEquals(_leerRab(null).activo, false);
});
Deno.test("04-12 regalo_ab: corte = primer día hábil a las 12:00 de Paraguay desde la confirmación", () => {
  // miércoles 09-12 10:00 PY (13:00 UTC) → ese mismo día 12:00 PY (15:00 UTC)
  assertEquals(_corte(new Date("2026-12-09T13:00:00Z")).toISOString(), "2026-12-09T15:00:00.000Z");
  // miércoles 13:00 PY → jueves 12:00
  assertEquals(_corte(new Date("2026-12-09T16:00:00Z")).toISOString(), "2026-12-10T15:00:00.000Z");
  // viernes 15:00 PY y sábado → lunes 12:00
  assertEquals(_corte(new Date("2026-12-11T18:00:00Z")).toISOString(), "2026-12-14T15:00:00.000Z");
  assertEquals(_corte(new Date("2026-12-12T13:00:00Z")).toISOString(), "2026-12-14T15:00:00.000Z");
  // viernes 23:30 PY (sábado 02:30 UTC) → lunes
  assertEquals(_corte(new Date("2026-12-12T02:30:00Z")).toISOString(), "2026-12-14T15:00:00.000Z");
  assertEquals(_hasta(new Date("2026-12-14T15:00:00Z")), "las 12:00 del lunes 14/12");
  assertEquals(_conCorte("🎁 Si lo pagás por transferencia antes de {hasta}, te regalamos un Inhalador.", new Date("2026-12-11T18:00:00Z")),
    "🎁 Si lo pagás por transferencia antes de las 12:00 del lunes 14/12, te regalamos un Inhalador.");
});
Deno.test("04-12 regalo_ab: al pagar → regalo antes del corte; tarde después, preparado o con courier; nada si no es B", () => {
  const B = { tags: ["CONFIRMADO", "OFERTA_REGALO_TRANSF"], confirmado_en: "2026-12-09T13:00:00Z" }; // corte 09-12 15:00 UTC
  const antes = new Date("2026-12-09T14:30:00Z"), despues = new Date("2026-12-09T15:30:00Z");
  assertEquals(_evalRegalo(B, antes), "regalo");
  assertEquals(_evalRegalo(B, despues), "tarde");
  assertEquals(_evalRegalo({ ...B, raw: { fulfillment_status: "fulfilled" } }, antes), "tarde");
  assertEquals(_evalRegalo({ ...B, estado_envio: "DESPACHADO" }, antes), "tarde");
  assertEquals(_evalRegalo({ ...B, courier: "lucero" }, antes), "tarde");
  assertEquals(_evalRegalo({ ...B, confirmado_en: null }, antes), "tarde"); // sin fecha no se asegura
  assertEquals(_evalRegalo({ ...B, tags: ["CONFIRMADO", "OFERTA_REGALO_CONTROL"] }, antes), null);
  assertEquals(_evalRegalo({ ...B, tags: [...B.tags, "REGALO_INHALADOR"] }, antes), null);
  assertEquals(_evalRegalo({ ...B, raw: { cancelled_at: "2026-12-09T14:00:00Z" } }, antes), null);
  assertEquals(_evalRegalo({ ...B, tags: [...B.tags, "REEMPLAZADO_POR_#9"] }, antes), null);
});

import { textoRegaloAB as _textoAB } from "./pago_anticipado.ts";
Deno.test("04-12 regalo_ab: textoRegaloAB arma {hasta} desde la confirmación (o ahora)", () => {
  const cfg = { activo: true, desde: "2026-12-09", texto: "🎁 Si lo pagás antes de {hasta}, va de regalo.", stockMin: 50 };
  assertEquals(_textoAB(cfg, { confirmado_en: "2026-12-11T18:00:00Z" }, new Date("2026-12-11T19:00:00Z")), "🎁 Si lo pagás antes de las 12:00 del lunes 14/12, va de regalo.");
  assertEquals(_textoAB(cfg, null, new Date("2026-12-09T13:00:00Z")), "🎁 Si lo pagás antes de las 12:00 del miércoles 09/12, va de regalo.");
  assertEquals(_textoAB({ ...cfg, texto: null }, null, new Date()), null);
});
