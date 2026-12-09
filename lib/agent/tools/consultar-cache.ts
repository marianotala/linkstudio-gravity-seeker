// consultar_cache — qué tenemos YA guardado de un término en un
// territorio, con antigüedad: chunks vigentes del caché de Google
// (misma malla y mismas llaves del censo) y censos guardados en el
// historial. Solo lee: $0.

import "server-only";
import { z } from "zod";
import { CacheGoogle, TTL_DIAS_CACHE } from "@/lib/google-cache";
import { definirHerramienta, SalidaBase } from "./contrato";
import { configDe, costoDeCache } from "./costos";
import {
  consultasPorCelda,
  estadoDeCache,
  RADIO_CELDA_CATEGORIA_M,
  RADIO_CELDA_MARCA_M,
  resolverTerritorio,
  TerritorioSchema,
} from "./territorio";

export const consultarCache = definirHerramienta({
  nombre: "consultar_cache",
  descripcion:
    "Revisa qué información de un término (marca o categoría) en un territorio ya está guardada en Seeker y qué tan vieja es: cuántas celdas del censo están vigentes en el caché de Google (se reutilizan a $0 durante 30 días) y qué censos de ese término hay en el historial. Úsala ANTES de buscar_places para saber si el dato ya existe o cuánto falta por pagar, y para responder \"¿ya tenemos X en Y?\". No consulta a Google por los negocios y no regresa los puntos: solo el inventario. Sin costo (a lo más 1 Geocoding para ubicar una ciudad/estado nuevo).",
  entrada: z.object({
    termino: z.string().trim().min(2).max(160),
    modo: z.enum(["marca", "categoria"]).default("marca"),
    territorio: TerritorioSchema,
    radio_km: z.number().min(1).max(100).optional(),
  }),
  salida: z.object({
    ...SalidaBase,
    termino: z.string(),
    territorio: z.string(),
    cache: z.object({
      celdas: z.number(),
      chunks_totales: z.number(),
      chunks_en_cache: z.number(),
      cobertura_pct: z.number(),
      mas_reciente_dias: z.number().nullable(),
      mas_viejo_dias: z.number().nullable(),
      vigencia_dias: z.number(),
      verificado: z.boolean(),
    }),
    censos_guardados: z.array(
      z.object({
        id: z.string(),
        termino: z.string(),
        alcance: z.string(),
        fuente: z.string(),
        puntos: z.number(),
        antiguedad_dias: z.number(),
      })
    ),
  }),
  // nombres de censos guardados por el equipo: datos internos, pero el
  // término original pudo venir de la web → se trata como externo
  datosExternos: true,
  async estimate() {
    return { creditos: 0, detalle: "Solo lee llaves del caché y el historial: sin costo." };
  },
  async run(input, ctx) {
    const cfg = await configDe(ctx);
    const cacheG = new CacheGoogle(ctx.supabase, cfg);
    const radioCelda = input.modo === "marca" ? RADIO_CELDA_MARCA_M : RADIO_CELDA_CATEGORIA_M;
    const t = await resolverTerritorio(input.territorio, radioCelda, cacheG, input.radio_km);
    await cacheG.registrar("agente · consultar_cache (territorio)");
    const consultas = consultasPorCelda(input.termino, input.modo);
    const verificable = t.celdas !== null && t.celdas.length <= 5000;
    const e = verificable ? await estadoDeCache(ctx, consultas, t.celdas!, radioCelda) : null;

    const patron = `%${input.termino.split(",")[0].trim().replace(/[%_]/g, "")}%`;
    const { data } = await ctx.supabase
      .from("censuses")
      .select("id, marca_o_categoria, alcance_descripcion, fuente, poi_count, created_at")
      .ilike("marca_o_categoria", patron)
      .order("created_at", { ascending: false })
      .limit(15);
    const censos = ((data ?? []) as {
      id: string;
      marca_o_categoria: string;
      alcance_descripcion: string;
      fuente: string;
      poi_count: number;
      created_at: string;
    }[]).map((c) => ({
      id: c.id,
      termino: c.marca_o_categoria,
      alcance: c.alcance_descripcion,
      fuente: c.fuente,
      puntos: c.poi_count,
      antiguedad_dias:
        Math.round(((Date.now() - new Date(c.created_at).getTime()) / 86400_000) * 10) / 10,
    }));

    return {
      fuente: "Caché de Google de Seeker (google_cache) e historial de censos",
      costo_real: costoDeCache(cacheG, cfg, "Lectura de llaves del caché e historial (sin Places)."),
      termino: input.termino,
      territorio: t.etiqueta,
      cache: {
        celdas: t.celdasAprox,
        chunks_totales: e?.total ?? t.celdasAprox * consultas.length,
        chunks_en_cache: e?.enCache ?? 0,
        cobertura_pct: e && e.total > 0 ? Math.round((e.enCache / e.total) * 1000) / 10 : 0,
        mas_reciente_dias: e?.masRecienteDias ?? null,
        mas_viejo_dias: e?.masViejaDias ?? null,
        vigencia_dias: TTL_DIAS_CACHE,
        verificado: verificable,
      },
      censos_guardados: censos,
    };
  },
});
