// Los tres niveles de modelo del agente y su costo. La elección de
// nivel la hace el SISTEMA (lib/agent/run.ts), nunca el usuario.

export type Nivel = "rapido" | "principal" | "reconciliacion";

/** Ids configurables por variable de entorno (sin sufijo de fecha). */
export const MODELOS: Record<Nivel, string> = {
  /** Clasificar intención, extraer entidades, respuestas triviales. */
  rapido: process.env.AGENT_MODEL_RAPIDO || "claude-haiku-5-5",
  /** Planear herramientas, cruzar fuentes, redactar. Default del loop. */
  principal: process.env.AGENT_MODEL_PRINCIPAL || "claude-sonnet-5-5",
  /** Solo cuando dos fuentes no cuadran (> 20% de diferencia). */
  reconciliacion: process.env.AGENT_MODEL_RECONCILIACION || "claude-opus-5-5",
};

interface Precio {
  /** USD por millón de tokens. */
  entrada: number;
  salida: number;
  lectura_cache: number;
}

const PRECIOS: Record<string, Precio> = {
  "claude-haiku-5-5": { entrada: 0.1, salida: 0.5, lectura_cache: 0.01 },
  "claude-sonnet-5-5": { entrada: 2, salida: 10, lectura_cache: 0.1 },
  "claude-opus-5-5": { entrada: 4, salida: 20, lectura_cache: 0.2 },
};
/** Escribir al caché (TTL de 5 min) cuesta 1.25× la entrada. */
const FACTOR_ESCRITURA_CACHE = 1.25;

export interface UsoModelo {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export function costoModeloUsd(modelo: string, uso: UsoModelo): number {
  // modelo desconocido: se cobra como el principal (no subestimar)
  const p = PRECIOS[modelo] ?? PRECIOS["claude-sonnet-5-5"];
  return (
    (uso.input_tokens * p.entrada +
      (uso.cache_creation_input_tokens ?? 0) * p.entrada * FACTOR_ESCRITURA_CACHE +
      (uso.cache_read_input_tokens ?? 0) * p.lectura_cache +
      uso.output_tokens * p.salida) /
    1e6
  );
}
