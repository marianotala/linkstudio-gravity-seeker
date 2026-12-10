// CONTRATO DE HERRAMIENTA del agente de Seeker (Fase A, bloque 1).
// Cada herramienta es un módulo de esta carpeta que exporta un objeto
// Herramienta: nombre, descripción (para que el MODELO decida cuándo
// usarla), schema de entrada y de salida (zod), estimate() y run().
// Toda salida incluye `fuente` y `costo_real`.

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

/** 1 crédito = 1 MXN de costo real, sin markup (Fase A; la tabla de
 * precios llega en Fase C). Unidad en la que el agente presupuesta
 * ANTES de ejecutar (estimate) y en la que se muestra el costo al
 * usuario; el costo real se registra además en USD y MXN. */
export const MXN_POR_CREDITO = 1;

export interface LoggerAgente {
  info: (mensaje: string, datos?: unknown) => void;
  warn: (mensaje: string, datos?: unknown) => void;
  error: (mensaje: string, datos?: unknown) => void;
}

export interface CtxHerramienta {
  userId: string;
  /** Plan (proyecto) sobre el que trabaja la conversación, si hay. */
  planId?: string;
  /** Conversación del agente (llave de agent_tool_calls). */
  conversacionId?: string;
  logger: LoggerAgente;
  /** Cliente de Supabase CON la sesión del usuario: RLS, auth.uid() y
   * los RPC de gasto funcionan igual que en la app. */
  supabase: SupabaseClient;
}

export interface Estimacion {
  /** Créditos estimados (1 crédito = 1 MXN de costo real). */
  creditos: number;
  /** Explicación legible: de dónde sale el número. */
  detalle: string;
}

/** Costo de un proveedor NO-Google (va al log de gasto del Admin). */
export const CostoExternoSchema = z.object({
  metodo: z.enum(["agente_busqueda_web", "agente_claude"]),
  consultas: z.number(),
  costo_mxn: z.number(),
});

export const CostoRealSchema = z.object({
  usd: z.number(),
  mxn: z.number(),
  /** Consultas servidas del caché ($0) y consultas pagadas. */
  cache_hits: z.number(),
  cache_misses: z.number(),
  detalle: z.string(),
  externos: z.array(CostoExternoSchema).optional(),
});
export type CostoReal = z.infer<typeof CostoRealSchema>;

/** Campos que TODA salida trae. */
export const SalidaBase = {
  fuente: z.string(),
  costo_real: CostoRealSchema,
};

export const COSTO_CERO: CostoReal = {
  usd: 0,
  mxn: 0,
  cache_hits: 0,
  cache_misses: 0,
  detalle: "Sin costo de APIs (datos propios).",
};

export interface Herramienta<
  E extends z.ZodTypeAny = z.ZodTypeAny,
  S extends z.ZodTypeAny = z.ZodTypeAny,
> {
  nombre: string;
  descripcion: string;
  entrada: E;
  salida: S;
  /** true = la salida trae texto de terceros (web, Places): el agente
   * la recibe envuelta en <datos_externos>. */
  datosExternos: boolean;
  /** Costo ANTES de ejecutar. No gasta (a lo más lee llaves del caché). */
  estimate: (input: z.infer<E>, ctx?: CtxHerramienta) => Promise<Estimacion>;
  run: (input: z.infer<E>, ctx: CtxHerramienta) => Promise<z.infer<S>>;
}

export function definirHerramienta<E extends z.ZodTypeAny, S extends z.ZodTypeAny>(
  h: Herramienta<E, S>
): Herramienta<E, S> {
  return h;
}

export const r2 = (v: number) => Math.round(v * 100) / 100;
export const r4 = (v: number) => Math.round(v * 10000) / 10000;
export const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
/** USD a créditos con el tipo de cambio de app_config.costos. */
export const aCreditos = (usd: number, tipoCambioMxn: number) =>
  r2((usd * tipoCambioMxn) / MXN_POR_CREDITO);
export const creditosDeMxn = (mxn: number) => r2(mxn / MXN_POR_CREDITO);

/** Error con mensaje pensado para que el agente lo lea y corrija. */
export class ErrorHerramienta extends Error {}
