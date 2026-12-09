// TERRITORIO → MALLA. Convierte "ciudad / estado / país / polígono" en
// las celdas de la MISMA malla global determinista que usa el censo de
// Seeker (lib/geo: generarCuadricula / celdasParaViewport), para que
// las llaves del caché coincidan con las de la app.

import { z } from "zod";
import { celdasParaViewport, generarCuadricula } from "@/lib/geo";
import {
  claveNearbyCircular,
  claveTextoCircular,
  TTL_DIAS_CACHE,
  type CacheGoogle,
} from "@/lib/google-cache";
import { CATEGORIAS, type Categoria } from "@/lib/categories";
import type { LatLng } from "@/lib/types";
import { ErrorHerramienta, type CtxHerramienta } from "./contrato";

const Anillo = z
  .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
  .min(3)
  .max(2000)
  .describe("Anillo exterior del polígono como pares [lng, lat]");

export const TerritorioSchema = z.discriminatedUnion("tipo", [
  z.object({
    tipo: z.literal("ciudad"),
    nombre: z.string().trim().min(2).max(120).describe('P. ej. "Monterrey, Nuevo León"'),
  }),
  z.object({
    tipo: z.literal("estado"),
    nombre: z.string().trim().min(2).max(120).describe('P. ej. "Jalisco"'),
  }),
  z.object({ tipo: z.literal("pais"), nombre: z.string().trim().max(60).default("México") }),
  z.object({ tipo: z.literal("poligono"), coordenadas: Anillo }),
]);
export type Territorio = z.infer<typeof TerritorioSchema>;

export type Bbox = { north: number; south: number; east: number; west: number };

/** Envolvente continental de México (para tipo "pais"). */
const BBOX_MX: Bbox = { north: 32.72, south: 14.53, east: -86.71, west: -118.45 };

/** Radio de celda de la app: 2 km censo de marca, 4 km territorial. */
export const RADIO_CELDA_MARCA_M = 2000;
export const RADIO_CELDA_CATEGORIA_M = 4000;
/** Sobre esto no se genera la malla (solo se cuenta): es una corrida
 * que debe partirse por estado/ciudad. */
const MAX_CELDAS_MALLA = 20000;
/** Tope de celdas que el agente puede EJECUTAR en una llamada. Lo que
 * exceda se parte en territorios más chicos o va por el flujo de
 * corridas grandes con aprobación de la app. */
export const MAX_CELDAS_EJECUCION = 600;

export interface TerritorioResuelto {
  etiqueta: string;
  bbox: Bbox;
  /** null = territorio demasiado grande para mallar (ver celdasAprox). */
  celdas: LatLng[] | null;
  celdasAprox: number;
}

function bboxDeAnillo(anillo: [number, number][]): Bbox {
  let north = -90, south = 90, east = -180, west = 180;
  for (const [lng, lat] of anillo) {
    north = Math.max(north, lat);
    south = Math.min(south, lat);
    east = Math.max(east, lng);
    west = Math.min(west, lng);
  }
  return { north, south, east, west };
}

export function puntoEnAnillo(p: LatLng, anillo: [number, number][]): boolean {
  let dentro = false;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [xi, yi] = anillo[i];
    const [xj, yj] = anillo[j];
    if (yi > p.lat !== yj > p.lat && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) {
      dentro = !dentro;
    }
  }
  return dentro;
}

function areaKm2(b: Bbox): number {
  const alto = (b.north - b.south) * 111.32;
  const ancho =
    (b.east - b.west) * 111.32 * Math.cos((((b.north + b.south) / 2) * Math.PI) / 180);
  return Math.max(0, alto * ancho);
}

/**
 * Resuelve el territorio a celdas. ciudad/estado se geocodifican con
 * el caché de Google (misma llave que la app: si ya se consultó, $0;
 * si no, 1 Geocoding). `radioKm` (solo ciudad) cambia el viewport por
 * un círculo alrededor del centro, como el censo de marca de la app.
 */
export async function resolverTerritorio(
  t: Territorio,
  radioCeldaM: number,
  cache: CacheGoogle,
  radioKm?: number
): Promise<TerritorioResuelto> {
  let etiqueta: string;
  let bbox: Bbox;
  let celdas: LatLng[] | null = null;
  // celda hexagonal: separación r·√3 → área efectiva (3√3/2)·r²
  const areaCelda = (2.598 * radioCeldaM * radioCeldaM) / 1e6;

  if (t.tipo === "poligono") {
    etiqueta = "polígono";
    bbox = bboxDeAnillo(t.coordenadas);
  } else if (t.tipo === "pais") {
    etiqueta = t.nombre || "México";
    bbox = BBOX_MX;
  } else {
    const consulta = /m[eé]xico/i.test(t.nombre) ? t.nombre : `${t.nombre}, México`;
    const g = await cache.geocode(consulta);
    if (!g.ok || g.lat === undefined || g.lng === undefined) {
      throw new ErrorHerramienta(
        `No encontré el territorio "${t.nombre}". Escríbelo con municipio y estado.`
      );
    }
    etiqueta = g.formatted ?? t.nombre;
    if (t.tipo === "ciudad" && radioKm) {
      const centro = { lat: g.lat, lng: g.lng };
      const d = (radioKm * 1000) / 111320;
      bbox = {
        north: g.lat + d,
        south: g.lat - d,
        east: g.lng + d / Math.cos((g.lat * Math.PI) / 180),
        west: g.lng - d / Math.cos((g.lat * Math.PI) / 180),
      };
      celdas = generarCuadricula(centro, radioKm * 1000, radioCeldaM, "hex");
      return { etiqueta, bbox, celdas, celdasAprox: celdas.length };
    }
    if (!g.viewport) {
      throw new ErrorHerramienta(
        `Google no regresó los límites de "${t.nombre}". Usa tipo "ciudad" con radio_km.`
      );
    }
    bbox = g.viewport;
  }

  const aprox = Math.ceil(areaKm2(bbox) / areaCelda);
  if (aprox > MAX_CELDAS_MALLA) {
    return { etiqueta, bbox, celdas: null, celdasAprox: aprox };
  }
  celdas = celdasParaViewport(bbox, radioCeldaM);
  if (t.tipo === "poligono") {
    const dentro = celdas.filter((c) => puntoEnAnillo(c, t.coordenadas));
    // polígono más chico que una celda: la celda más cercana a su centro
    celdas = dentro.length > 0 ? dentro : celdas.slice(0, 1);
  }
  return { etiqueta, bbox, celdas, celdasAprox: celdas.length };
}

// ------------------------------------------------------------------
// Consultas que el censo hará por celda y sus llaves de caché
// ------------------------------------------------------------------

const norm = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Categoría curada por key o etiqueta; null = búsqueda libre. */
export function categoriaCurada(termino: string): Categoria | null {
  const t = norm(termino);
  return CATEGORIAS.find((c) => c.key === t || norm(c.label) === t) ?? null;
}

export interface ConsultaCelda {
  metodo: "text" | "nearby";
  etiqueta: string;
  clave: (c: LatLng, radioM: number) => string;
}

/** Las consultas a Google que dispara UNA celda, igual que el censo. */
export function consultasPorCelda(termino: string, modo: "marca" | "categoria"): ConsultaCelda[] {
  if (modo === "marca") {
    return termino
      .split(",")
      .map((x) => x.trim().replace(/^"+|"+$/g, ""))
      .filter(Boolean)
      .slice(0, 20)
      .map((q) => ({
        metodo: "text" as const,
        etiqueta: q,
        clave: (c: LatLng, r: number) => claveTextoCircular(q, c, r),
      }));
  }
  const cat = categoriaCurada(termino);
  if (!cat) {
    return [
      { metodo: "text", etiqueta: termino, clave: (c, r) => claveTextoCircular(termino, c, r) },
    ];
  }
  const salida: ConsultaCelda[] = [];
  if (cat.types.length > 0) {
    salida.push({
      metodo: "nearby",
      etiqueta: `${cat.label} (por tipo)`,
      clave: (c, r) => claveNearbyCircular(cat.types, c, r),
    });
  }
  if (cat.textQuery) {
    const q = cat.textQuery;
    salida.push({
      metodo: "text",
      etiqueta: `${cat.label} (por texto)`,
      clave: (c, r) => claveTextoCircular(q, c, r),
    });
  }
  return salida;
}

export interface EstadoCache {
  total: number;
  enCache: number;
  /** Consultas nuevas por método (lo que se pagaría). */
  nuevasText: number;
  nuevasNearby: number;
  /** Antigüedad en días de la entrada más vieja y más reciente. */
  masViejaDias: number | null;
  masRecienteDias: number | null;
}

/** Cuántas consultas (consulta × celda) están vigentes en google_cache.
 * Solo lee llaves: 0 consultas a Google. */
export async function estadoDeCache(
  ctx: CtxHerramienta,
  consultas: ConsultaCelda[],
  celdas: LatLng[],
  radioM: number
): Promise<EstadoCache> {
  const claves: { clave: string; metodo: "text" | "nearby" }[] = [];
  for (const q of consultas) {
    for (const c of celdas) claves.push({ clave: q.clave(c, radioM), metodo: q.metodo });
  }
  const desde = new Date(Date.now() - TTL_DIAS_CACHE * 86400_000).toISOString();
  const vigentes = new Map<string, string>();
  for (let i = 0; i < claves.length; i += 200) {
    const { data } = await ctx.supabase
      .from("google_cache")
      .select("clave, created_at")
      .in("clave", claves.slice(i, i + 200).map((k) => k.clave))
      .gte("created_at", desde);
    for (const f of (data ?? []) as { clave: string; created_at: string }[]) {
      vigentes.set(f.clave, f.created_at);
    }
  }
  let nuevasText = 0;
  let nuevasNearby = 0;
  for (const k of claves) {
    if (vigentes.has(k.clave)) continue;
    if (k.metodo === "text") nuevasText++;
    else nuevasNearby++;
  }
  const edades = Array.from(vigentes.values()).map(
    (c) => (Date.now() - new Date(c).getTime()) / 86400_000
  );
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    total: claves.length,
    enCache: vigentes.size,
    nuevasText,
    nuevasNearby,
    masViejaDias: edades.length ? r1(Math.max(...edades)) : null,
    masRecienteDias: edades.length ? r1(Math.min(...edades)) : null,
  };
}
