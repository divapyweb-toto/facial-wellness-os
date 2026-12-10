import { assert, assertEquals } from "@std/assert";
import { armarLista, ciudadesAConsultar, esKit, NOTA_ARMADO_KIT, textoLista } from "./logica.ts";
import { NOTA_ARMADO_JAWFLEX } from "../_shared/telegram_formato.ts";

const AHORA = new Date("2026-10-27T15:30:00Z");

const ped = (n: number, tags: string, prods: [string, number][], extra: Record<string, unknown> = {}, estado: string | null = null, ciudad = "Asunción") => ({
  nombre: `#${n}`, estado_envio: estado, es_borrador: false, creado_en: "2026-10-27T10:00:00-03:00",
  raw: { name: `#${n}`, tags, financial_status: "pending", total_price: "158000", shipping_address: { city: ciudad, address1: "Calle Inventada 123" },
    line_items: prods.map(([name, quantity]) => ({ name, quantity })), ...extra },
});

Deno.test("confirmado sale agrupado por courier; sin confirmar, cancelado, reemplazado y ya preparado no", () => {
  const l = armarLista([
    ped(1, "CONFIRMADO, releasit_cod_form", [["Raspador de Lengua: aliento más limpio", 1]]),
    ped(2, "releasit_cod_form", [["Raspador de Lengua: aliento más limpio", 1]]),
    ped(3, "CANCELADO_CLIENTE", [["Parches Bucales: dormí por la nariz", 1]]),
    ped(4, "CONFIRMADO, REEMPLAZADO_POR_#1128", [["Parches Bucales: dormí por la nariz", 1]]),
    ped(5, "CONFIRMADO", [["Parches Bucales: dormí por la nariz", 3]], {}, "EN_PREPARACION"),
    ped(6, "CONFIRMADO, DESPACHADO", [["Parches Bucales: dormí por la nariz", 2]], {}, "DESPACHADO"),
    ped(9, "CONFIRMADO", [["Raspador de Lengua", 1]], { fulfillment_status: "fulfilled" }),
  ], [], new Set(), AHORA);
  const todos = [...l.porCourier.values()].flat();
  assertEquals(todos.map((p) => p.nombre), ["#1"]);
  assertEquals(l.sinConfirmar, 1);
});

Deno.test("retiro de más de 7 días no se repite", () => {
  const viejo = { ...ped(50, "CONFIRMADO, RETIRO_EN_CASA", [["Pack GUDAIR", 1]]), creado_en: "2026-10-19T10:00:00-03:00" };
  assertEquals(armarLista([viejo], [], new Set(), AHORA).retiros.length, 0);
});

Deno.test("ya con salida en ventas o fila en entregas no se lista", () => {
  const l = armarLista([ped(7, "CONFIRMADO", [["Raspador de Lengua", 1]]), ped(8, "CONFIRMADO", [["Raspador de Lengua", 1]])],
    [{ n_referencia: "VT-7", transportadora: "lucero", despachado_at: "2026-10-27T13:00:00Z" }], new Set(["VT-8"]));
  assertEquals([...l.porCourier.values()].flat().length, 0);
});

Deno.test("nota de armado: JawFlex ×3 por pares y Kit Deporte; JawFlex ×2 sin nota", () => {
  const l = armarLista([
    ped(10, "CONFIRMADO", [["Ejercitador de Mandíbula: entrená en minutos", 3]]),
    ped(11, "CONFIRMADO", [["Kit Deporte: Botella Deportiva + Tiras Nasales", 1]]),
    ped(12, "CONFIRMADO", [["Ejercitador de Mandíbula: entrená en minutos", 2]]),
  ], [], new Set());
  const p = new Map([...l.porCourier.values()].flat().map((x) => [x.nombre, x]));
  assertEquals(p.get("#10")!.armado, [NOTA_ARMADO_JAWFLEX]);
  assertEquals(p.get("#11")!.armado, [NOTA_ARMADO_KIT]);
  assertEquals(p.get("#12")!.armado, []);
  assert(esKit("Kit Deporte (Botella Flexible + Tiras nasales)") && !esKit("Botella Deportiva Flexible"));
  const t = textoLista(l, AHORA)!;
  assert(t.includes("ARMAR: 1 par suave + 1 par medio + 1 par duro") && t.includes("ARMAR: 1 botella + 1 tiras"));
});

Deno.test("pagado = cobrar 0 y va primero; factura, retiro y total distinto salen en la lista", () => {
  const l = armarLista([
    ped(20, "CONFIRMADO", [["Raspador de Lengua", 1]], { note: "Factura: 80012345-6 Juan" }),
    ped(21, "CONFIRMADO, PAGADO, PAGO_VERIFICADO, PRIORIDAD", [["Raspador de Lengua", 1]], { financial_status: "paid" }),
    ped(22, "CONFIRMADO, RETIRO_EN_CASA", [["Parches Bucales", 1]]),
    ped(23, "CONFIRMADO, TOTAL_DISTINTO", [["Parches Bucales", 1]], { note: "Total distinto: el cliente dijo 79.000" }),
  ], [], new Set(), AHORA); // 03-11: con la fecha real el retiro del 27-10 ya pasa los 7 días
  const lista = [...l.porCourier.values()].flat();
  const pagado = lista.find((p) => p.nombre === "#21")!;
  assert(pagado.pagado && pagado.prioridad);
  assertEquals(l.retiros.map((p) => p.nombre), ["#22"]);
  const t = textoLista(l, AHORA)!;
  assert(t.includes("PAGADO · cobrar 0 · courier libre") && t.includes("Cobrar Gs 158.000"));
  assert(t.includes("factura: 80012345-6 Juan") && t.includes("Retiro en persona (1)") && t.includes("total distinto: el cliente dijo 79.000"));
  const grupo = [...l.porCourier.values()].find((g) => g.some((p) => p.nombre === "#21"))!;
  assertEquals(grupo[0].nombre, "#21");
});

Deno.test("No despachar con el motivo: faltan datos, comprobante sin verificar, sin cobertura sin pago", () => {
  const l = armarLista([
    ped(30, "CONFIRMADO, FALTAN_DATOS, SIN_PIN", [["Pack GUDAIR", 1]]),
    ped(31, "CONFIRMADO, PAGO_ANTICIPADO_COMPROBANTE", [["Raspador de Lengua", 1]]),
    ped(32, "CONFIRMADO, SIN_COBERTURA", [["Raspador de Lengua", 3]], {}, null, "Colonia Manitoba"),
    ped(33, "CONFIRMADO, SIN_COBERTURA, SIN_COBERTURA_CANCELADO", [["Raspador de Lengua", 1]]),
  ], [], new Set());
  assertEquals(l.noDespachar.map((x) => x.p.nombre), ["#30", "#31", "#32"]);
  const t = textoLista(l, AHORA)!;
  assert(t.includes("No despachar (3)") && t.includes("sin pin ni calle o zona con ciudad") && t.includes("verificá el pago") && t.includes("espera el pago anticipado"));
});

Deno.test("sin nada para despachar no hay mensaje; prueba marca el texto", () => {
  assertEquals(textoLista(armarLista([ped(40, "releasit_cod_form", [["Raspador", 1]])], [], new Set()), AHORA), null);
  const t = textoLista(armarLista([ped(41, "CONFIRMADO", [["Raspador", 1]])], [], new Set()), AHORA, true)!;
  assert(t.startsWith("🧪 PRUEBA"));
});

Deno.test("27-10: SIN_PIN con calle + ciudad se despacha; pagado sin cobertura va por courier libre (cobrar 0)", () => {
  const l = armarLista([
    ped(60, "CONFIRMADO, SIN_PIN", [["Raspador de Lengua", 1]]),
    ped(61, "CONFIRMADO, SIN_COBERTURA, PAGADO, PAGO_VERIFICADO", [["Raspador de Lengua", 3]], { financial_status: "paid" }, null, "Colonia Manitoba"),
    ped(62, "CONFIRMADO, SIN_COBERTURA", [["Raspador de Lengua", 1]], {}, null, "Colonia Manitoba"),
  ], [], new Set(), AHORA);
  const todos = [...l.porCourier.values()].flat().map((p) => p.nombre);
  assert(todos.includes("#60") && todos.includes("#61"));
  assertEquals(l.porCourier.get("libre")?.map((p) => p.nombre), ["#61"]);
  assertEquals(l.noDespachar.map((x) => x.p.nombre), ["#62"]);
  const t = textoLista(l, AHORA)!;
  assert(t.includes("Courier libre (ya pagado) (1)") && t.includes("📍 sin pin"));
});

// 29-10: misma regla que Despacho (_shared/sale_hoy.js). Datos inventados.
Deno.test("29-10: cancelados o anulados (voided, CANCELADO_CLIENTE, cancelled_at) no aparecen en ningún lado", () => {
  const l = armarLista([
    ped(70, "CONFIRMADO", [["Raspador", 1]], { financial_status: "voided" }),
    ped(71, "CANCELADO_CLIENTE, OFERTA_PAGO_ANTICIPADO", [["Raspador", 1]]),
    ped(72, "CONFIRMADO", [["Raspador", 1]], { cancelled_at: "2026-10-21T19:13:04-03:00" }),
  ], [], new Set(), AHORA);
  assertEquals([...l.porCourier.values()].flat().length + l.noDespachar.length + l.retiros.length + l.sinConfirmar, 0);
});

Deno.test("29-10: dirección no utilizable (sin pin, calle ni zona) no sale aunque no tenga FALTAN_DATOS", () => {
  const sin = { ...ped(73, "CONFIRMADO", [["Raspador", 1]]) };
  (sin.raw as Record<string, unknown>).shipping_address = { city: "Asunción", address1: "Seivo" };
  const l = armarLista([sin], [], new Set(), AHORA);
  assertEquals(l.noDespachar.map((x) => [x.p.nombre, x.clave, x.quien]), [["#73", "faltan_datos", "bot"]]);
});

Deno.test("29-10: 'Mbocayaty' sale por Lucero con cobranza; 'Casa' es faltan datos (ciudad), nunca sin cobertura", () => {
  const l0 = armarLista([
    ped(74, "CONFIRMADO", [["Kit Deporte: Botella Deportiva + Tiras Nasales", 1]], { total_price: "188000" }, null, "Mbocayaty"),
    ped(75, "CONFIRMADO", [["Raspador", 1]], {}, null, "Casa"),
  ], [], new Set(), AHORA);
  assertEquals(l0.porCourier.get("lucero")?.map((p) => p.nombre), ["#74"]);
  const t74 = textoLista(l0, AHORA)!;
  assert(t74.includes("Cobrar Gs 188.000"));
  assertEquals(l0.noDespachar.map((x) => [x.p.nombre, x.clave]), [["#75", "ciudad"]]);
  assertEquals(ciudadesAConsultar(l0), ["Casa", "Mbocayaty"]); // 02-11: también lo que sale contra entrega
  // Con la tabla: "Casa" no reconocida → sigue siendo ciudad; una ciudad reconocida sin courier con cobranza → sin cobertura.
  const l1 = armarLista([ped(75, "CONFIRMADO", [["Raspador", 1]], {}, null, "Casa"), ped(76, "CONFIRMADO", [["Raspador", 1]], {}, null, "Pueblo Reconocido")],
    [], new Set(), AHORA, new Map([["Casa", { ciudad_reconocida: false, sin_cobertura: true, sugerido: null }], ["Pueblo Reconocido", { ciudad_reconocida: true, sin_cobertura: true, sugerido: null }]]));
  assertEquals(l1.noDespachar.map((x) => [x.p.nombre, x.clave]), [["#75", "ciudad"], ["#76", "sin_cobertura"]]);
  const t = textoLista(l1, AHORA)!;
  assert(t.includes("ciudad no reconocida") && t.includes("resuelve sistema"));
  // La lista vieja no la conoce pero la tabla sí (alias/fonética) → sale por el courier de la tabla.
  const l2 = armarLista([ped(77, "CONFIRMADO", [["Raspador", 1]], {}, null, "Pueblo Con Alias")], [], new Set(), AHORA,
    new Map([["Pueblo Con Alias", { ciudad_reconocida: true, sin_cobertura: false, sugerido: "lucero" }]]));
  assertEquals(l2.porCourier.get("lucero")?.map((p) => p.nombre), ["#77"]);
});

Deno.test("02-11: contra entrega sin cobranza en la tabla no sale, aunque la lista vieja diga PaP; pagado y ya en Ventas sí", () => {
  const cob = new Map([["Filadelfia", { ciudad_reconocida: true, sin_cobertura: true, sugerido: null }]]);
  const cod = armarLista([ped(1, "CONFIRMADO", [["Raspador de Lengua", 1]], {}, null, "Filadelfia")], [], new Set(), AHORA, cob);
  assertEquals([...cod.porCourier.values()].flat().length, 0);
  const pagado = armarLista([ped(2, "CONFIRMADO, PAGADO", [["Raspador de Lengua", 1]], { financial_status: "paid" }, null, "Filadelfia")], [], new Set(), AHORA, cob);
  assertEquals([...pagado.porCourier.values()].flat().map((p) => p.nombre), ["#2"]);
});

Deno.test("02-11 #1176: la pasada sin tabla pide consultar Filadelfia y con la tabla sale de la lista y no dice Cobrar", () => {
  const f = [ped(1176, "CONFIRMADO, OFERTA_PAGO_ANTICIPADO, SIN_PIN", [["Raspador de Lengua", 1]], {}, null, "Filadelfia")];
  const primera = armarLista(f, [], new Set(), AHORA);
  assertEquals(ciudadesAConsultar(primera), ["Filadelfia"]);
  const segunda = armarLista(f, [], new Set(), AHORA, new Map([["Filadelfia", { ciudad_reconocida: true, sin_cobertura: true, sugerido: null }]]));
  assertEquals([...segunda.porCourier.values()].flat().length, 0);
  assertEquals(segunda.noDespachar.map((x) => x.clave), ["sin_cobertura"]);
  assert(!(textoLista(segunda, AHORA, false) ?? "").includes("Cobrar"));
});

Deno.test("02-11: sin la etiqueta el motivo dice aviso pendiente; con la etiqueta, que espera el pago", () => {
  const cob = new Map([["Filadelfia", { ciudad_reconocida: true, sin_cobertura: true, sugerido: null }]]);
  const sinAviso = armarLista([ped(1, "CONFIRMADO", [["Raspador", 1]], {}, null, "Filadelfia")], [], new Set(), AHORA, cob);
  assertEquals(sinAviso.noDespachar[0].motivo.includes("aviso pendiente"), true);
  assertEquals(sinAviso.noDespachar[0].motivo.includes("ofrecido"), false);
  const conAviso = armarLista([ped(2, "CONFIRMADO, SIN_COBERTURA", [["Raspador", 1]], {}, null, "Filadelfia")], [], new Set(), AHORA, cob);
  assertEquals(conAviso.noDespachar[0].motivo.includes("ofrecido"), true);
});

Deno.test("05-11: atributo Ciudad no reconocido y Shipping City sí → sale con el Shipping City; CIUDAD_POR_PIN manda el Shipping City", () => {
  const conAttr = (n: number, tags: string, attr: string, ciudad: string) =>
    ped(n, tags, [["Raspador de Lengua", 1]], { note_attributes: [{ name: "Ciudad", value: attr }] }, null, ciudad);
  const f = [conAttr(91, "CONFIRMADO", "Casa", "Asunción")];
  const primera = armarLista(f, [], new Set(), AHORA);
  assertEquals(ciudadesAConsultar(primera).includes("Asunción"), true);
  const cob = new Map([["Casa", { ciudad_reconocida: false, sin_cobertura: true, sugerido: null }], ["Asunción", { ciudad_reconocida: true, sin_cobertura: false, sugerido: "lucero" }]]);
  const segunda = armarLista(f, [], new Set(), AHORA, cob);
  assertEquals([...segunda.porCourier.values()].flat().map((p) => [p.nombre, p.ciudad]), [["#91", "Asunción"]]);
  const pin = armarLista([conAttr(92, "CONFIRMADO, CIUDAD_POR_PIN", "Luque", "Asunción")], [], new Set(), AHORA, cob);
  assertEquals([...pin.porCourier.values()].flat().map((p) => p.ciudad), ["Asunción"]);
});

Deno.test("05-11: PAGO_ANTICIPADO_REQUERIDO sin pago no sale (espera pago anticipado); pagado sí", () => {
  const l = armarLista([ped(95, "CONFIRMADO, PAGO_ANTICIPADO_REQUERIDO", [["Raspador", 1]])], [], new Set(), AHORA);
  assertEquals(l.noDespachar.map((x) => x.clave), ["pago_requerido"]);
  const pagado = armarLista([ped(96, "CONFIRMADO, PAGO_ANTICIPADO_REQUERIDO, PAGADO", [["Raspador", 1]], { financial_status: "paid" })], [], new Set(), AHORA);
  assertEquals([...pagado.porCourier.values()].flat().map((p) => p.nombre), ["#96"]);
});

Deno.test("25-11 regalo BF: REGALO_INHALADOR suma la nota de armado del regalo (una vez) y nada sin la etiqueta", () => {
  const conRegalo = armarLista([ped(1301, "CONFIRMADO, REGALO_INHALADOR", [["Raspador de Lengua", 1]])], [], new Set(), AHORA);
  const sinRegalo = armarLista([ped(1302, "CONFIRMADO", [["Raspador de Lengua", 1]])], [], new Set(), AHORA);
  const todos = (l: ReturnType<typeof armarLista>) => [...l.porCourier.values()].flat();
  assertEquals(todos(conRegalo).map((p) => p.armado), [["🎁 + 1 Inhalador de Menta (regalo)"]]);
  assertEquals(todos(sinRegalo).map((p) => p.armado), [[]]);
  assert((textoLista(conRegalo, AHORA) ?? "").includes("<b>🎁 + 1 Inhalador de Menta (regalo)</b>"));
});

Deno.test("28-11 Ver mapa > 24 h: sale en No despachar con el aviso y lo resuelve administración; < 24 h, como siempre", async () => {
  const { verMapaTrabado, QUIEN_VER_MAPA } = await import("./logica.ts");
  const ahora = new Date("2026-11-28T15:00:00Z");
  assertEquals(verMapaTrabado("Ver mapa", "2026-11-27T14:00:00Z", ahora), "25 h");
  assertEquals(verMapaTrabado("", "2026-11-20T14:00:00Z", ahora), "8 días");
  assertEquals(verMapaTrabado("Ver mapa", "2026-11-28T01:00:00Z", ahora), null);
  assertEquals(verMapaTrabado("Asunción", "2026-11-20T14:00:00Z", ahora), null);
  assertEquals(verMapaTrabado("Ver mapa", null, ahora), null);
  const fila = (n: number, confirmado: string) => ({ ...ped(n, "CONFIRMADO", [["Raspador de Lengua", 1]], { shipping_address: { city: "Ver mapa", address1: "-25.28220, -57.63510" } }), confirmado_en: confirmado });
  const cob = new Map([["Ver mapa", { ciudad_reconocida: false, sin_cobertura: false, sugerido: null }]]);
  const l = armarLista([fila(1401, "2026-11-25T14:00:00Z"), fila(1402, "2026-11-28T12:00:00Z")], [], new Set(), ahora, cob);
  const viejo = l.noDespachar.find((x) => x.p.nombre === "#1401"), nuevo = l.noDespachar.find((x) => x.p.nombre === "#1402");
  assertEquals([viejo?.quien, nuevo?.quien], [QUIEN_VER_MAPA, "sistema"]);
  assert(viejo!.motivo.includes("hace 3 días") && viejo!.motivo.includes("Ver mapa"));
});

Deno.test("30-11: pedido editado en Shopify cobra el total actual y no arma la línea quitada (#1327/#1332)", () => {
  const editado = ped(30, "CONFIRMADO", [], {
    total_price: "207000", current_total_price: "158000",
    line_items: [{ name: "Raspador de Lengua", quantity: 2, current_quantity: 2 }, { name: "Parches Bucales", quantity: 1, current_quantity: 0 }],
  });
  const l = armarLista([editado], [], new Set(), AHORA);
  const p = [...l.porCourier.values()].flat().find((x) => x.nombre === "#30")!;
  assertEquals(p.total, 158000);
  const t = textoLista(l, AHORA)!;
  assert(t.includes("Cobrar Gs 158.000") && !t.includes("207.000"));
  assert(!/Parches/i.test(t));
});

Deno.test("10-12: CIUDAD_SIN_TARIFA → 'Ciudad sin tarifa' a cargo de Enrique; con la tarifa cargada sale normal", () => {
  const sin = new Map([["Pueblo Inventado", { ciudad_reconocida: false, sin_cobertura: true, sugerido: null }]]);
  const l = armarLista([ped(80, "CONFIRMADO, CIUDAD_SIN_TARIFA", [["Raspador", 1]], {}, null, "Pueblo Inventado")], [], new Set(), AHORA, sin);
  assertEquals(l.noDespachar.map((x) => [x.p.nombre, x.clave]), [["#80", "ciudad_sin_tarifa"]]);
  assert(ciudadesAConsultar(l).includes("Pueblo Inventado"));
  const t = textoLista(l, AHORA)!;
  assert(t.includes("Ciudad sin tarifa") && t.includes("resuelve Enrique"));
  // Pasada sin tabla: igual frena (no sale por la lista vieja).
  const l0 = armarLista([ped(80, "CONFIRMADO, CIUDAD_SIN_TARIFA", [["Raspador", 1]], {}, null, "Pueblo Inventado")], [], new Set(), AHORA);
  assertEquals(l0.noDespachar.map((x) => x.clave), ["ciudad_sin_tarifa"]);
  // Se cargó la tarifa: la tabla la reconoce con courier → sale aunque la etiqueta siga (la saca pedidos-trabados).
  const con = new Map([["Pueblo Inventado", { ciudad_reconocida: true, sin_cobertura: false, sugerido: "pap" }]]);
  const l2 = armarLista([ped(80, "CONFIRMADO, CIUDAD_SIN_TARIFA", [["Raspador", 1]], {}, null, "Pueblo Inventado")], [], new Set(), AHORA, con);
  assertEquals(l2.porCourier.get("pap")?.map((p) => p.nombre), ["#80"]);
});
