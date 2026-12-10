// buscar_places — envuelve el CENSO de Seeker tal cual: la misma malla
// global determinista, el mismo caché de Google (30 días), la misma
// paginación y los mismos filtros de calidad/nombre, llamando al
// núcleo de /api/search (lib/busqueda-servidor) celda por celda.

import "server-only";
import { z } from "zod";
import { ejecutarBusqueda } from "@/lib/busqueda-servidor";
import { CATEGORIA_LIBRE, SOLO_NOMBRE } from "@/lib/categories";
import { costoLlamadaMxn } from "@/lib/costos";
import { CacheGoogle } from "@/lib/google-cache";
import type { LatLng, Poi, SearchResponse } from "@/lib/types";
import {
  aCreditos,
  definirHerramienta,
  ErrorHerramienta,
  r4,
  r6,
  SalidaBase,
  type CtxHerramienta,
} from "./contrato";
import { configDe } from "./costos";
import {
  categoriaCurada,
  consultasPorCelda,
  estadoDeCache,
  MAX_CELDAS_EJECUCION,
  RADIO_CELDA_CATEGORIA_M,
  RADIO_CELDA_MARCA_M,
  resolverTerritorio,
  TerritorioSchema,
} from "./territorio";

const Entrada = z.object({
  termino: z
    .string()
    .trim()
    .min(2)
    .max(160)
    .describe(
      'modo "marca": nombre(s) de la marca, separados por coma si hay variantes ("Geely, Geely Auto"). modo "categoria": una categoría de Seeker (p. ej. "farmacias", "agencias de autos") o texto libre.'
    ),
  modo: z.enum(["marca", "categoria"]),
  territorio: TerritorioSchema,
  radio_km: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe('Solo con territorio "ciudad": radio alrededor del centro en vez de los límites de la ciudad'),
  max_puntos: z.number().int().min(1).max(5000).default(1000),
});
type EntradaT = z.infer<typeof Entrada>;

const radioCeldaDe = (modo: "marca" | "categoria") =>
  modo === "marca" ? RADIO_CELDA_MARCA_M : RADIO_CELDA_CATEGORIA_M;

async function planDeCenso(input: EntradaT, ctx: CtxHerramienta) {
  const cfg = await configDe(ctx);
  // el caché solo se usa aquí para geocodificar el territorio
  const cache = new CacheGoogle(ctx.supabase, cfg);
  const radioCelda = radioCeldaDe(input.modo);
  const t = await resolverTerritorio(input.territorio, radioCelda, cache, input.radio_km);
  await cache.registrar("agente · buscar_places (territorio)");
  const consultas = consultasPorCelda(input.termino, input.modo);
  return { cfg, cache, radioCelda, t, consultas };
}

function cuerpoDeCelda(input: EntradaT, celda: LatLng, radioCelda: number, etiqueta: string) {
  const base = {
    mode: "census",
    centers: [celda],
    radius: radioCelda,
    excludes: [],
    persist: false,
    universos: false,
    contexto: `agente · buscar_places: ${input.termino} · ${etiqueta}`.slice(0, 160),
  };
  if (input.modo === "marca") {
    const terminos = input.termino.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
    return { ...base, category: SOLO_NOMBRE, nameFilter: input.termino, nameFilters: terminos };
  }
  const cat = categoriaCurada(input.termino);
  return cat
    ? { ...base, category: cat.key, nameFilter: "" }
    : { ...base, category: CATEGORIA_LIBRE, freeQuery: input.termino.slice(0, 80), nameFilter: "" };
}

export const buscarPlaces = definirHerramienta({
  nombre: "buscar_places",
  descripcion:
    'Censa negocios en Google Places sobre un territorio con la maquinaria de Seeker (malla de celdas, caché de 30 días, paginación y filtros de calidad). modo "marca": todas las sucursales de una marca por nombre (competencia, puntos propios). modo "categoria": todos los negocios de un giro ("farmacias", "gimnasios"). Territorio: ciudad, estado, país o polígono. Es la herramienta que SÍ gasta: llama SIEMPRE primero a su estimación (te dice cuántas celdas ya están en caché a $0 y cuántas son nuevas, con su costo) y confirma con el usuario antes de correr algo caro. Antes de censar una marca, considera si su localizador oficial (buscar_web → leer_pagina → extraer_ubicaciones → geocodificar) da la lista completa por una fracción del costo. Ejecuta hasta 600 celdas por llamada: un estado grande o el país completo hay que partirlo por ciudad/estado o correrlo como corrida grande con aprobación en la app.',
  entrada: Entrada,
  salida: z.object({
    ...SalidaBase,
    termino: z.string(),
    territorio: z.string(),
    celdas: z.number(),
    celdas_fallidas: z.number(),
    total: z.number(),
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
        categoria: z.string().nullable(),
        estatus: z.string().nullable(),
      })
    ),
    aviso: z.string().nullable(),
  }),
  datosExternos: true,
  async estimate(input, ctx) {
    if (!ctx) {
      return { creditos: 0, detalle: "Sin sesión no se puede consultar el caché: pasa ctx para estimar." };
    }
    const { cfg, radioCelda, t, consultas } = await planDeCenso(input, ctx);
    const costoText = (costoLlamadaMxn("text", cfg) * cfg.factor_paginacion) / cfg.tipo_cambio_mxn;
    const costoNearby = costoLlamadaMxn("nearby", cfg) / cfg.tipo_cambio_mxn;
    const nText = consultas.filter((c) => c.metodo === "text").length;
    const nNearby = consultas.length - nText;
    if (!t.celdas || t.celdas.length > 5000) {
      // demasiado grande para leer llave por llave: cota superior
      const usd = t.celdasAprox * (nText * costoText + nNearby * costoNearby);
      return {
        creditos: aCreditos(usd, cfg.tipo_cambio_mxn),
        detalle: `${t.etiqueta}: ~${t.celdasAprox.toLocaleString("es-MX")} celdas de ${radioCelda / 1000} km × ${consultas.length} consulta(s) ≈ US$${usd.toFixed(2)} SIN descontar caché (territorio demasiado grande para verificarlo). Excede el tope de ${MAX_CELDAS_EJECUCION} celdas por llamada: pártelo por ciudad o estado.`,
      };
    }
    const e = await estadoDeCache(ctx, consultas, t.celdas, radioCelda);
    const usd = e.nuevasText * costoText + e.nuevasNearby * costoNearby;
    const edad =
      e.masViejaDias !== null ? ` · caché de entre ${e.masRecienteDias} y ${e.masViejaDias} días` : "";
    const tope =
      t.celdas.length > MAX_CELDAS_EJECUCION
        ? ` Excede el tope de ${MAX_CELDAS_EJECUCION} celdas por llamada: pártelo en territorios más chicos.`
        : "";
    return {
      creditos: aCreditos(usd, cfg.tipo_cambio_mxn),
      detalle: `${t.etiqueta}: ${t.celdas.length} celdas de ${radioCelda / 1000} km × ${consultas.length} consulta(s) = ${e.total} chunks · ${e.enCache} en caché ($0)${edad} · ${e.total - e.enCache} nuevos ≈ US$${usd.toFixed(2)} (MXN ${(usd * cfg.tipo_cambio_mxn).toFixed(2)}; Text Search con factor de paginación ${cfg.factor_paginacion}).${tope}`,
    };
  },
  async run(input, ctx) {
    const { cfg, cache, radioCelda, t } = await planDeCenso(input, ctx);
    if (!t.celdas || t.celdas.length > MAX_CELDAS_EJECUCION) {
      throw new ErrorHerramienta(
        `"${t.etiqueta}" son ~${t.celdasAprox.toLocaleString("es-MX")} celdas y el tope por llamada es ${MAX_CELDAS_EJECUCION}. Parte el territorio (por ciudad o estado) o pide al usuario correrlo como corrida grande en la app.`
      );
    }
    const celdas = t.celdas;
    const acumulados = new Map<string, Poi>();
    let pagadas = 0;
    let deCache = 0;
    let costoMxn = cache.consumo.costoMxn;
    let fallidas = 0;
    let aviso: string | null = null;
    let cursor = 0;
    let detener = false;
    // 4 celdas en paralelo: el pacing fino lo pone lib/google (QPS)
    const trabajador = async () => {
      while (!detener) {
        const i = cursor++;
        if (i >= celdas.length) return;
        const r = await ejecutarBusqueda(
          ctx.supabase,
          cuerpoDeCelda(input, celdas[i], radioCelda, t.etiqueta)
        );
        if (r.status !== 200) {
          const error = (r.json as { error?: string }).error ?? `Error ${r.status}`;
          fallidas++;
          // límites de gasto / cuota de Google: no tiene caso insistir
          if (r.status === 429 || r.status === 402 || r.status === 403) {
            detener = true;
            aviso = `El censo se detuvo en la celda ${i + 1} de ${celdas.length}: ${error}`;
          } else {
            ctx.logger.warn(`celda ${i + 1} falló`, error);
          }
          continue;
        }
        const data = r.json as SearchResponse;
        for (const p of data.pois) if (!acumulados.has(p.placeId)) acumulados.set(p.placeId, p);
        pagadas += data.consumo?.pagadas ?? 0;
        deCache += data.consumo?.deCache ?? 0;
        costoMxn += data.consumo?.costoMxn ?? 0;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, celdas.length) }, trabajador));

    const todos = Array.from(acumulados.values());
    if (fallidas > 0 && !aviso) {
      aviso = `${fallidas} de ${celdas.length} celdas fallaron y quedaron fuera del resultado.`;
    }
    return {
      fuente: "Google Places API (New) vía el censo de Seeker — malla global + caché de 30 días",
      costo_real: {
        usd: r6(costoMxn / cfg.tipo_cambio_mxn),
        mxn: r4(costoMxn),
        cache_hits: deCache + cache.consumo.deCache,
        cache_misses: pagadas,
        detalle: `${celdas.length} celdas · ${pagadas} llamadas pagadas a Google · ${deCache} consultas servidas del caché.`,
      },
      termino: input.termino,
      territorio: t.etiqueta,
      celdas: celdas.length,
      celdas_fallidas: fallidas,
      total: todos.length,
      truncado: todos.length > input.max_puntos,
      puntos: todos.slice(0, input.max_puntos).map((p) => ({
        place_id: p.placeId,
        nombre: p.nombre,
        direccion: p.direccion,
        lat: p.lat,
        lng: p.lng,
        municipio: p.municipio ?? null,
        entidad: p.entidad ?? null,
        categoria: p.categoria ?? p.termino ?? null,
        estatus: p.businessStatus ?? null,
      })),
      aviso,
    };
  },
});
