// Tarifas de los proveedores del agente y conversión a USD/MXN. Las
// de Google y la de búsqueda web viven en app_config.costos (editable
// en /admin); las de Claude van aquí por modelo.

import { cargarConfigCostos, type CacheGoogle } from "@/lib/google-cache";
import { configCostosDe, type ConfigCostos } from "@/lib/costos";
import { r4, r6, type CostoReal, type CtxHerramienta } from "./contrato";

/** USD por millón de tokens (entrada, salida). */
export const PRECIOS_CLAUDE: Record<string, { entrada: number; salida: number }> = {
  "claude-haiku-5-5": { entrada: 0.1, salida: 0.5 },
  "claude-haiku-4-5": { entrada: 1, salida: 5 },
};

/** Modelo de extracción (Claude Haiku). */
export const MODELO_EXTRACCION =
  process.env.AGENT_EXTRACCION_MODEL || "claude-haiku-5-5";

export function costoClaudeUsd(modelo: string, tokensEntrada: number, tokensSalida: number): number {
  const p = PRECIOS_CLAUDE[modelo] ?? PRECIOS_CLAUDE["claude-haiku-4-5"];
  return (tokensEntrada * p.entrada + tokensSalida * p.salida) / 1e6;
}

export async function configDe(ctx?: CtxHerramienta): Promise<ConfigCostos> {
  if (!ctx) return configCostosDe(null);
  return cargarConfigCostos(ctx.supabase);
}

/** Costo real de lo que pasó por el caché de Google en esta llamada. */
export function costoDeCache(cache: CacheGoogle, cfg: ConfigCostos, detalle: string): CostoReal {
  const r = cache.resumen();
  return {
    usd: r6(cache.consumo.costoMxn / cfg.tipo_cambio_mxn),
    mxn: r4(cache.consumo.costoMxn),
    cache_hits: r.deCache,
    cache_misses: r.pagadas,
    detalle,
  };
}
