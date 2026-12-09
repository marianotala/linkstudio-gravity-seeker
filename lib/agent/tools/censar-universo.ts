// censar_universo — universos INEGI (Censo 2020 por AGEB + localidades
// rurales ITER) con la maquinaria actual de Seeker: PostGIS propio,
// interpolación por área, unión de geocercas SIN doble conteo y
// validación de techo. Costo $0 (no toca APIs externas).

import "server-only";
import { z } from "zod";
import type { GeocercaUniverso, Universos } from "@/lib/types";
import { calcularUniversos } from "@/lib/universos";
import {
  calcularUniversosCliente,
  calcularUniversosPorGeocerca,
} from "@/lib/universos-lotes";
import { postUniversosServidor } from "@/lib/universos-servidor";
import { COSTO_CERO, definirHerramienta, ErrorHerramienta, SalidaBase } from "./contrato";

const PuntoSchema = z.object({
  id: z.string().max(120).optional(),
  nombre: z.string().max(200).optional(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const UniversoSchema = z.object({
  poblacion: z.number(),
  adultos18: z.number(),
  viviendas: z.number(),
  mujeres: z.number().nullable(),
  hombres: z.number().nullable(),
  poblacion_rural: z.number(),
  /** Índice socioeconómico 0-100 (proxy censal, NO es NSE AMAI). */
  nse_proxy: z.number().nullable(),
  /** % de población por nivel tipo NSE (proxy censal). */
  nse_distribucion: z
    .object({
      ab: z.number(),
      c_mas: z.number(),
      c: z.number(),
      c_menos: z.number(),
      d_mas: z.number(),
      de: z.number(),
    })
    .nullable(),
  /** % del universo 18+ por rango de edad. */
  edades: z
    .object({
      pct18a24: z.number(),
      pct25a59: z.number(),
      pct60a64: z.number().nullable(),
      pct65ymas: z.number().nullable(),
      pct60ymas: z.number(),
    })
    .nullable(),
  agebs: z.number(),
  localidades_rurales: z.number(),
});
export type UniversoAgente = z.infer<typeof UniversoSchema>;

export function resumirUniverso(u: Universos): UniversoAgente | null {
  if (!u.disponible || !u.residencial) return null;
  return {
    poblacion: Math.round(u.residencial.poblacion),
    adultos18: Math.round(u.residencial.adultos18),
    viviendas: Math.round(u.residencial.viviendas),
    mujeres: u.residencial.pobfem != null ? Math.round(u.residencial.pobfem) : null,
    hombres: u.residencial.pobmas != null ? Math.round(u.residencial.pobmas) : null,
    poblacion_rural: Math.round(u.residencial.pobRural ?? 0),
    nse_proxy: u.perfil?.nseProxy ?? null,
    nse_distribucion: u.perfil?.nseDist ?? null,
    edades: u.perfil?.edades ?? null,
    agebs: u.agebs ?? 0,
    localidades_rurales: u.rurales ?? 0,
  };
}

/** Área aproximada (km²) de un anillo [lng, lat] — fórmula del cordón. */
function areaAnilloKm2(anillo: [number, number][]): number {
  const lat0 = anillo.reduce((t, p) => t + p[1], 0) / anillo.length;
  const kx = 111.32 * Math.cos((lat0 * Math.PI) / 180);
  let a = 0;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    a += anillo[j][0] * kx * (anillo[i][1] * 111.32) - anillo[i][0] * kx * (anillo[j][1] * 111.32);
  }
  return Math.abs(a) / 2;
}

const MAX_AREA_POLIGONO_KM2 = 5000;

export const censarUniverso = definirHerramienta({
  nombre: "censar_universo",
  descripcion:
    "Calcula el universo demográfico (INEGI Censo 2020) alrededor de puntos o dentro de un polígono: población, adultos 18+, viviendas, nivel socioeconómico (proxy censal 0-100 y distribución tipo NSE) y rangos de edad. Con `puntos` + `radio_m` regresa DOS cosas: el universo individual de cada punto y el CONSOLIDADO deduplicado (la unión de todos los radios: una persona que vive cerca de dos sucursales cuenta una sola vez) — usa el consolidado para hablar del alcance total y nunca sumes los individuales. Con `poligono` regresa el universo dentro de esa zona. Úsala después de geocodificar o buscar_places, o cuando pregunten cuánta gente vive cerca de algo. El NSE es un proxy censal, no NSE AMAI: dilo así. Sin costo.",
  entrada: z
    .object({
      puntos: z.array(PuntoSchema).min(1).max(2000).optional(),
      radio_m: z
        .number()
        .min(100)
        .max(50000)
        .default(3000)
        .describe("Radio de influencia alrededor de cada punto, en metros"),
      poligono: z
        .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
        .min(3)
        .max(2000)
        .optional()
        .describe("Anillo exterior como pares [lng, lat] (alternativa a puntos)"),
      detalle_por_punto: z.boolean().default(true),
    })
    .refine((v) => Boolean(v.puntos) !== Boolean(v.poligono), {
      message: "Manda `puntos` o `poligono` (uno de los dos).",
    }),
  salida: z.object({
    ...SalidaBase,
    criterio: z.string(),
    disponible: z.boolean(),
    mensaje: z.string().nullable(),
    advertencia: z.string().nullable(),
    consolidado: UniversoSchema.nullable(),
    individuales: z.array(
      z.object({
        id: z.string(),
        nombre: z.string().nullable(),
        poblacion: z.number(),
        adultos18: z.number(),
        nse_proxy: z.number().nullable(),
      })
    ),
    /** Suma simple de los individuales (referencia: cuenta doble). */
    suma_individuales_adultos18: z.number().nullable(),
    /** % de la suma simple que era traslape entre radios. */
    traslape_pct: z.number().nullable(),
  }),
  datosExternos: false,
  async estimate() {
    return { creditos: 0, detalle: "PostGIS propio con datos INEGI: sin costo de APIs." };
  },
  async run(input, ctx) {
    const post = postUniversosServidor(ctx.supabase);
    let consolidado: Universos;
    let criterio: string;
    const individuales: {
      id: string;
      nombre: string | null;
      poblacion: number;
      adultos18: number;
      nse_proxy: number | null;
    }[] = [];

    if (input.poligono) {
      const anillo = [...input.poligono];
      const [a, z0] = [anillo[0], anillo[anillo.length - 1]];
      if (a[0] !== z0[0] || a[1] !== z0[1]) anillo.push(a);
      const area = areaAnilloKm2(anillo);
      if (area > MAX_AREA_POLIGONO_KM2) {
        throw new ErrorHerramienta(
          `El polígono mide ~${Math.round(area).toLocaleString("es-MX")} km²; el máximo por llamada es ${MAX_AREA_POLIGONO_KM2.toLocaleString("es-MX")} km². Divídelo.`
        );
      }
      criterio = `población dentro del polígono (~${Math.round(area).toLocaleString("es-MX")} km²)`;
      const geocerca = {
        id: "poligono",
        poligono: { type: "Polygon", coordinates: [anillo] },
      } as unknown as GeocercaUniverso;
      consolidado = await calcularUniversos(ctx.supabase, [geocerca]);
      if (consolidado.disponible) consolidado = { ...consolidado, criterio };
    } else {
      const puntos = input.puntos ?? [];
      const geocercas: GeocercaUniverso[] = puntos.map((p, i) => ({
        id: p.id ?? `p${i + 1}`,
        lat: p.lat,
        lng: p.lng,
        radio_m: input.radio_m,
      }));
      const nombres = new Map(geocercas.map((g, i) => [g.id, puntos[i].nombre ?? null]));
      criterio = `población a ${input.radio_m.toLocaleString("es-MX")} m de ${puntos.length} punto(s), unión deduplicada`;
      const [cons, porPunto] = await Promise.all([
        calcularUniversosCliente(geocercas, criterio, { post }),
        input.detalle_por_punto
          ? calcularUniversosPorGeocerca(geocercas, { post })
          : Promise.resolve(new Map()),
      ]);
      consolidado = cons;
      for (const g of geocercas) {
        const d = porPunto.get(g.id);
        if (!d) continue;
        individuales.push({
          id: g.id,
          nombre: nombres.get(g.id) ?? null,
          poblacion: Math.round(d.poblacion),
          adultos18: Math.round(d.adultos18),
          nse_proxy: d.nse_proxy,
        });
      }
    }

    const resumen = resumirUniverso(consolidado);
    const suma = individuales.length
      ? individuales.reduce((t, i) => t + i.adultos18, 0)
      : null;
    return {
      fuente:
        consolidado.fuente ??
        "INEGI Censo 2020 (AGEB urbanas + localidades rurales ITER), interpolación por área en PostGIS",
      costo_real: COSTO_CERO,
      criterio,
      disponible: consolidado.disponible,
      mensaje: consolidado.mensaje ?? null,
      advertencia: consolidado.advertencia ?? null,
      consolidado: resumen,
      individuales,
      suma_individuales_adultos18: suma,
      traslape_pct:
        suma && resumen && suma > 0
          ? Math.max(0, Math.round((1 - resumen.adultos18 / suma) * 1000) / 10)
          : null,
    };
  },
});
