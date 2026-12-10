// REGISTRO de herramientas del agente y ejecutor único.
// ejecutarHerramienta() es la ÚNICA puerta por la que el agente (bloque
// 2) corre una herramienta: valida la entrada, estima, ejecuta, valida
// la salida, registra la llamada en agent_tool_calls (y los costos
// no-Google en el historial de gasto del Admin) y envuelve en
// <datos_externos> todo lo que trae texto de terceros.

import "server-only";
import { buscarPlaces } from "./buscar-places";
import { buscarWeb, leerPagina } from "./buscar-web";
import { censarUniverso } from "./censar-universo";
import { consultarCache } from "./consultar-cache";
import {
  creditosDeMxn,
  ErrorHerramienta,
  type CostoReal,
  type CtxHerramienta,
  type Estimacion,
  type Herramienta,
} from "./contrato";
import { envolverDatosExternos } from "./datos-externos";
import { exportar } from "./exportar";
import { extraerUbicaciones } from "./extraer-ubicaciones";
import { geocodificar } from "./geocodificar";
import { plannerLeer } from "./planner-leer";
import { renderMapa } from "./render-mapa";
import { validarPlaces } from "./validar-places";

export const HERRAMIENTAS = {
  buscar_web: buscarWeb,
  leer_pagina: leerPagina,
  extraer_ubicaciones: extraerUbicaciones,
  geocodificar,
  buscar_places: buscarPlaces,
  validar_places: validarPlaces,
  censar_universo: censarUniverso,
  consultar_cache: consultarCache,
  render_mapa: renderMapa,
  exportar,
  planner_leer: plannerLeer,
} as const;

export type NombreHerramienta = keyof typeof HERRAMIENTAS;

export const LISTA_HERRAMIENTAS = Object.values(HERRAMIENTAS) as unknown as Herramienta[];

export interface ResultadoHerramienta<S = unknown> {
  ok: boolean;
  herramienta: string;
  /** Salida validada (ok=true). */
  salida?: S;
  error?: string;
  estimado: Estimacion;
  /** Créditos reales = costo real en MXN (1 crédito = 1 MXN). */
  creditos_reales: number;
  costo_real: CostoReal | null;
  duracion_ms: number;
  /** Lo que se le entrega al MODELO como resultado de la herramienta:
   * JSON; envuelto en <datos_externos> si trae texto de terceros. */
  para_modelo: string;
}

/** Resumen corto del input para la bitácora (sin textos largos). */
export function resumirInput(input: unknown): string {
  const corto = (v: unknown): unknown => {
    if (typeof v === "string") return v.length > 120 ? `${v.slice(0, 120)}… (${v.length} car.)` : v;
    if (Array.isArray(v)) return v.length > 3 ? `[${v.length} elementos]` : v.map(corto);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, corto(x)]));
    }
    return v;
  };
  try {
    return JSON.stringify(corto(input)).slice(0, 600);
  } catch {
    return "(input no serializable)";
  }
}

async function registrar(
  ctx: CtxHerramienta,
  fila: {
    herramienta: string;
    input_resumen: string;
    creditos_estimados: number;
    costo: CostoReal | null;
    duracion_ms: number;
    error: string | null;
  }
): Promise<void> {
  try {
    const { error } = await ctx.supabase.rpc("registrar_llamada_agente", {
      p: {
        conversacion: ctx.conversacionId ?? null,
        plan_id: ctx.planId ?? null,
        herramienta: fila.herramienta,
        input_resumen: fila.input_resumen,
        creditos_estimados: fila.creditos_estimados,
        costo_usd: fila.costo?.usd ?? 0,
        costo_mxn: fila.costo?.mxn ?? 0,
        duracion_ms: fila.duracion_ms,
        cache_hits: fila.costo?.cache_hits ?? 0,
        cache_misses: fila.costo?.cache_misses ?? 0,
        error: fila.error,
        externos: fila.costo?.externos ?? [],
      },
    });
    if (error) ctx.logger.error("No se registró la llamada del agente", error.message);
  } catch (e) {
    // la bitácora nunca tumba la herramienta
    ctx.logger.error("No se registró la llamada del agente", e);
  }
}

/**
 * Corre una herramienta por nombre. NUNCA lanza: los errores regresan
 * como { ok: false, error } (texto que el agente puede leer y corregir)
 * y también quedan en agent_tool_calls.
 */
export async function ejecutarHerramienta(
  nombre: string,
  inputCrudo: unknown,
  ctx: CtxHerramienta
): Promise<ResultadoHerramienta> {
  const t0 = Date.now();
  const sinEstimar: Estimacion = { creditos: 0, detalle: "Sin estimación." };
  const h = (HERRAMIENTAS as unknown as Record<string, Herramienta | undefined>)[nombre];
  const fallo = async (
    mensaje: string,
    estimado: Estimacion,
    registrarlo = true
  ): Promise<ResultadoHerramienta> => {
    const duracion_ms = Date.now() - t0;
    if (registrarlo) {
      await registrar(ctx, {
        herramienta: nombre,
        input_resumen: resumirInput(inputCrudo),
        creditos_estimados: estimado.creditos,
        costo: null,
        duracion_ms,
        error: mensaje,
      });
    }
    return {
      ok: false,
      herramienta: nombre,
      error: mensaje,
      estimado,
      creditos_reales: 0,
      costo_real: null,
      duracion_ms,
      para_modelo: JSON.stringify({ error: mensaje }),
    };
  };
  if (!h) return fallo(`No existe la herramienta "${nombre}".`, sinEstimar);

  const entrada = h.entrada.safeParse(inputCrudo);
  if (!entrada.success) {
    const e = entrada.error.issues[0];
    return fallo(
      `Entrada inválida${e?.path.length ? ` en "${e.path.join(".")}"` : ""}: ${e?.message ?? "revisa el schema"}`,
      sinEstimar
    );
  }

  let estimado = sinEstimar;
  try {
    estimado = await h.estimate(entrada.data, ctx);
  } catch (e) {
    ctx.logger.warn(`estimate de ${nombre} falló`, e);
  }

  try {
    const crudo = await h.run(entrada.data, ctx);
    const salida = h.salida.safeParse(crudo);
    if (!salida.success) {
      // contrato roto = bug nuestro: se avisa, pero el dato ya se pagó
      ctx.logger.error(`La salida de ${nombre} no cumple su schema`, salida.error.issues[0]);
    }
    const datos = (salida.success ? salida.data : crudo) as { costo_real: CostoReal };
    const duracion_ms = Date.now() - t0;
    await registrar(ctx, {
      herramienta: nombre,
      input_resumen: resumirInput(entrada.data),
      creditos_estimados: estimado.creditos,
      costo: datos.costo_real,
      duracion_ms,
      error: null,
    });
    const json = JSON.stringify(datos);
    return {
      ok: true,
      herramienta: nombre,
      salida: datos,
      estimado,
      creditos_reales: creditosDeMxn(datos.costo_real.mxn),
      costo_real: datos.costo_real,
      duracion_ms,
      para_modelo: h.datosExternos ? envolverDatosExternos(nombre, json) : json,
    };
  } catch (e) {
    const mensaje =
      e instanceof ErrorHerramienta
        ? e.message
        : e instanceof Error
          ? `Error interno en ${nombre}: ${e.message}`
          : `Error interno en ${nombre}`;
    if (!(e instanceof ErrorHerramienta)) ctx.logger.error(mensaje, e);
    return fallo(mensaje, estimado);
  }
}

/**
 * Solo estima (valida la entrada y llama estimate): no gasta ni
 * registra. Lanza ErrorHerramienta si la entrada no es válida.
 */
export async function estimarHerramienta(
  nombre: string,
  inputCrudo: unknown,
  ctx: CtxHerramienta
): Promise<Estimacion> {
  const h = (HERRAMIENTAS as unknown as Record<string, Herramienta | undefined>)[nombre];
  if (!h) throw new ErrorHerramienta(`No existe la herramienta "${nombre}".`);
  const entrada = h.entrada.safeParse(inputCrudo);
  if (!entrada.success) {
    const e = entrada.error.issues[0];
    throw new ErrorHerramienta(
      `Entrada inválida${e?.path.length ? ` en "${e.path.join(".")}"` : ""}: ${e?.message ?? "revisa el schema"}`
    );
  }
  return h.estimate(entrada.data, ctx);
}

export { INSTRUCCION_DATOS_EXTERNOS, envolverDatosExternos } from "./datos-externos";
export type { CtxHerramienta, Estimacion, Herramienta, LoggerAgente } from "./contrato";
