// pedidos-trabados · I/O de monto_guia.ts: guías de Voltra en camino (entregas) y su pedido (shopify_pedidos.total, que
// sigue current_total_price desde el 30-11). Solo lectura salvo candados (eventos_crudos) y el aviso.
import { db } from "../_shared/db.ts";
import { depsReales } from "./entregas_actuar_io.ts";
import { leerCanalCourier } from "../_shared/aviso_courier_wa_io.ts";
import { armarFilasMonto, CLAVE_CFG_MONTO_GUIA, configMontoGuia, type EntregaMonto, type PedidoMonto, procesarMontoGuia } from "./monto_guia.ts";

type Obj = Record<string, unknown>;

export async function leerFilasMonto() {
  const s = db();
  const { data: es, error } = await s.from("entregas")
    .select("n_referencia,transportadora,categoria,importe,guia_transportadora,nro_guia_pap,estado_pap,created_at,tienda")
    .eq("tienda", "voltra").neq("categoria", "no_despachado").gte("created_at", new Date(Date.now() - 45 * 86_400_000).toISOString());
  if (error) throw new Error(`entregas: ${error.message}`);
  const entregas = (es ?? []) as EntregaMonto[];
  const nombres = [...new Set(entregas.filter((e) => e.categoria === "en_proceso" && e.n_referencia).map((e) => `#${String(e.n_referencia).replace(/^VT-/i, "")}`))];
  if (!nombres.length) return [];
  const { data: ps, error: e2 } = await s.from("shopify_pedidos")
    .select("nombre,total,tags,raw->>financial_status,raw->>cancelled_at").eq("es_borrador", false).in("nombre", nombres);
  if (e2) throw new Error(`shopify_pedidos: ${e2.message}`);
  const pedidos: PedidoMonto[] = (ps ?? []).map((p: Obj) => ({
    nombre: String(p.nombre), total: p.total == null ? null : Number(p.total), tags: p.tags ?? [],
    financiero: p.financial_status == null ? null : String(p.financial_status), cancelado: !!p.cancelled_at,
  }));
  return armarFilasMonto(entregas, pedidos);
}

/** Entrada del cron de 10 min. */
export async function alertaMontoGuia(ahora: Date, simular: boolean) {
  const { data } = await db().from("config").select("valor").eq("clave", CLAVE_CFG_MONTO_GUIA).maybeSingle();
  if (!configMontoGuia(data?.valor ?? null).activo) return { activo: false, hechos: [] };
  const canalCourier = await leerCanalCourier();
  return { activo: true, hechos: await procesarMontoGuia(await leerFilasMonto(), ahora, { ...depsReales, canalCourier }, simular) };
}
