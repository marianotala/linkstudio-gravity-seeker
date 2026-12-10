// validar_places — verificación RÁPIDA de una marca contra Google
// Places, SIN malla: una sola consulta de texto restringida al
// rectángulo del territorio (hasta 60 resultados, 3 páginas). Sirve
// para validar una lista oficial ya geocodificada y detectar cerrados;
// NO es un censo (para eso está buscar_places).

import "server-only";
import { z } from "zod";
import { costoLlamadaMxn } from "@/lib/costos";
import { CacheGoogle } from "@/lib/google-cache";
import { normalizarComparable } from "@/lib/geo";
import { aCreditos, definirHerramienta, SalidaBase } from "./contrato";
import { configDe, costoDeCache } from "./costos";
import { resolverTerritorio, RADIO_CELDA_MARCA_M, TerritorioSchema } from "./territorio";

/** Tope duro de Text Search: 3 páginas de 20. */
const TOPE_RESULTADOS = 60;

export const validarPlaces = definirHerramienta({
  nombre: "validar_places",
  descripcion:
    "Verificación rápida y barata de una marca contra Google Places: UNA consulta de texto sobre todo el territorio (ciudad, estado o país), con máximo 60 resultados. Úsala para validar una lista oficial que ya tienes (confirmar que los puntos existen, detectar cerrados y obtener coordenadas de respaldo) antes de reconciliar. No es un censo: si la marca tiene más de ~60 puntos en el territorio el resultado viene truncado y solo sirve como muestra; para un censo completo usa buscar_places.",
  entrada: z.object({
    marca: z.string().trim().min(2).max(80),
    territorio: TerritorioSchema,
  }),
  salida: z.object({
    ...SalidaBase,
    marca: z.string(),
    territorio: z.string(),
    total: z.number(),
    /** true = se llegó al tope de 60: puede haber más puntos. */
    truncado: z.boolean(),
    puntos: z.array(
      z.object({
        place_id: z.string(),
        nombre: z.string(),
        direccion: z.string(),
        lat: z.number(),
        lng: z.number(),
        municipio: z.string().nullable(),
        entidad: z.string().nullable(),
        estatus: z.string().nullable(),
      })
    ),
  }),
  datosExternos: true,
  async estimate(_input, ctx) {
    const cfg = await configDe(ctx);
    const usd = (costoLlamadaMxn("text", cfg) * cfg.factor_paginacion) / cfg.tipo_cambio_mxn;
    return {
      creditos: aCreditos(usd, cfg.tipo_cambio_mxn),
      detalle: `1 consulta de texto a Places (hasta 3 páginas; promedio ${cfg.factor_paginacion}) ≈ US$${usd.toFixed(3)}; $0 si está en caché.`,
    };
  },
  async run(input, ctx) {
    const cfg = await configDe(ctx);
    const cache = new CacheGoogle(ctx.supabase, cfg);
    const t = await resolverTerritorio(input.territorio, RADIO_CELDA_MARCA_M, cache);
    const crudos = await cache.text(input.marca, { rectangle: t.bbox });
    await cache.registrar(`agente · validar_places: ${input.marca} · ${t.etiqueta}`.slice(0, 160));
    // solo los que llevan la marca en el nombre (Text Search mete afines)
    const marca = normalizarComparable(input.marca);
    const propios = crudos.filter((p) => normalizarComparable(p.nombre).includes(marca));
    return {
      fuente: "Google Places API (New) — Text Search sin malla (validación)",
      costo_real: costoDeCache(
        cache,
        cfg,
        `1 consulta de texto sobre ${t.etiqueta}: ${crudos.length} resultados, ${propios.length} con la marca en el nombre.`
      ),
      marca: input.marca,
      territorio: t.etiqueta,
      total: propios.length,
      truncado: crudos.length >= TOPE_RESULTADOS,
      puntos: propios.map((p) => ({
        place_id: p.placeId,
        nombre: p.nombre,
        direccion: p.direccion,
        lat: p.lat,
        lng: p.lng,
        municipio: p.localidadGoogle ?? null,
        entidad: p.entidadGoogle ?? null,
        estatus: p.businessStatus ?? null,
      })),
    };
  },
});
