// geocodificar — direcciones → lat/lng con Google Geocoding, pasando
// por el MISMO caché de la app (llave = dirección normalizada: sin
// acentos, minúsculas, espacios colapsados) y con municipio/entidad
// TIPADOS por point-in-polygon sobre nuestro catálogo (nunca parseando
// la dirección).

import "server-only";
import { z } from "zod";
import { costoLlamadaMxn } from "@/lib/costos";
import { CacheGoogle, claveGeocode, TTL_DIAS_CACHE } from "@/lib/google-cache";
import { aCreditos, definirHerramienta, SalidaBase } from "./contrato";
import { configDe, costoDeCache } from "./costos";

const DireccionSchema = z.union([
  z.string().trim().min(3).max(300),
  z.object({
    id: z.string().max(80).optional(),
    nombre: z.string().max(200).optional(),
    direccion: z.string().trim().max(300),
    ciudad: z.string().max(120).optional(),
    estado: z.string().max(120).optional(),
  }),
]);

type Entrada = z.infer<typeof DireccionSchema>;

/** Texto que se manda a Google: dirección + ciudad + estado + México. */
export function consultaDeDireccion(d: Entrada): string {
  if (typeof d === "string") return d;
  const partes = [d.direccion, d.ciudad, d.estado].map((x) => (x ?? "").trim()).filter(Boolean);
  // sin calle, el nombre del lugar ayuda a Google a ubicar el punto
  if (!d.direccion.trim() && d.nombre) partes.unshift(d.nombre.trim());
  const texto = partes.join(", ");
  return /m[eé]xico/i.test(texto) ? texto : `${texto}, México`;
}

export const geocodificar = definirHerramienta({
  nombre: "geocodificar",
  descripcion:
    "Convierte direcciones en coordenadas (lat/lng) con Google Geocoding y agrega municipio y entidad resueltos sobre el catálogo propio de Seeker. Es la ÚNICA fuente válida de coordenadas a partir de una dirección: úsala con la lista que regresó extraer_ubicaciones (acepta objetos {nombre, direccion, ciudad, estado}) o con direcciones sueltas, antes de censar_universo o render_mapa. Las direcciones ya consultadas en los últimos 30 días salen del caché sin costo; las nuevas cuestan ~0.1 créditos cada una. Cada resultado trae `ok`; los que fallan (dirección ambigua o inexistente) vienen con `error` y sin coordenadas — no los inventes. Máximo 200 direcciones por llamada.",
  entrada: z.object({
    direcciones: z.array(DireccionSchema).min(1).max(200),
  }),
  salida: z.object({
    ...SalidaBase,
    resultados: z.array(
      z.object({
        indice: z.number(),
        id: z.string().nullable(),
        nombre: z.string().nullable(),
        consulta: z.string(),
        ok: z.boolean(),
        lat: z.number().nullable(),
        lng: z.number().nullable(),
        direccion_formateada: z.string().nullable(),
        municipio: z.string().nullable(),
        entidad: z.string().nullable(),
        error: z.string().nullable(),
      })
    ),
    geocodificadas: z.number(),
    fallidas: z.number(),
  }),
  datosExternos: true,
  async estimate(input, ctx) {
    const cfg = await configDe(ctx);
    const consultas = Array.from(new Set(input.direcciones.map(consultaDeDireccion)));
    let enCache = 0;
    if (ctx) {
      const desde = new Date(Date.now() - TTL_DIAS_CACHE * 86400_000).toISOString();
      const claves = consultas.map(claveGeocode);
      const { data } = await ctx.supabase
        .from("google_cache")
        .select("clave")
        .in("clave", claves)
        .gte("created_at", desde);
      enCache = (data ?? []).length;
    }
    const nuevas = consultas.length - enCache;
    const usd = (nuevas * costoLlamadaMxn("geocode", cfg)) / cfg.tipo_cambio_mxn;
    return {
      creditos: aCreditos(usd, cfg.tipo_cambio_mxn),
      detalle: `${consultas.length} direcciones: ${enCache} en caché ($0) · ${nuevas} nuevas × US$${(cfg.usd_geocode_por_mil / 1000).toFixed(4)} = US$${usd.toFixed(4)}.`,
    };
  },
  async run(input, ctx) {
    const cfg = await configDe(ctx);
    const cache = new CacheGoogle(ctx.supabase, cfg);
    const filas = input.direcciones.map((d, indice) => ({
      indice,
      id: typeof d === "string" ? null : (d.id ?? null),
      nombre: typeof d === "string" ? null : (d.nombre ?? null),
      consulta: consultaDeDireccion(d),
    }));
    const resultados: {
      indice: number;
      id: string | null;
      nombre: string | null;
      consulta: string;
      ok: boolean;
      lat: number | null;
      lng: number | null;
      direccion_formateada: string | null;
      municipio: string | null;
      entidad: string | null;
      error: string | null;
    }[] = [];
    try {
      // de 5 en 5: el pacing de Google lo impone lib/google (QPS)
      for (let i = 0; i < filas.length; i += 5) {
        const lote = await Promise.all(
          filas.slice(i, i + 5).map(async (f) => {
            try {
              const g = await cache.geocode(f.consulta);
              const ok = g.ok && g.lat !== undefined && g.lng !== undefined;
              return {
                ...f,
                ok,
                lat: ok ? g.lat! : null,
                lng: ok ? g.lng! : null,
                direccion_formateada: ok ? (g.formatted ?? null) : null,
                municipio: null,
                entidad: null,
                error: ok ? null : (g.error ?? "Sin resultados"),
              };
            } catch (e) {
              return {
                ...f,
                ok: false,
                lat: null,
                lng: null,
                direccion_formateada: null,
                municipio: null,
                entidad: null,
                error: e instanceof Error ? e.message : "Error de geocodificación",
              };
            }
          })
        );
        resultados.push(...lote);
      }
    } finally {
      // lo pagado se registra SIEMPRE, aunque algo falle a media lista
      await cache.registrar("agente · geocodificar");
    }

    // municipio/entidad por point-in-polygon (catálogo propio, $0)
    const conPunto = resultados.filter((r) => r.ok);
    if (conPunto.length > 0) {
      const { data, error } = await ctx.supabase.rpc("municipios_de_puntos", {
        p_puntos: conPunto.map((r) => ({ id: String(r.indice), lat: r.lat, lng: r.lng })),
      });
      if (error) {
        ctx.logger.warn("municipios_de_puntos falló", error.message);
      } else {
        const porId = new Map(
          ((data ?? []) as { id: string; municipio: string | null; entidad: string | null }[]).map(
            (f) => [f.id, f]
          )
        );
        for (const r of conPunto) {
          const m = porId.get(String(r.indice));
          r.municipio = m?.municipio ?? null;
          r.entidad = m?.entidad ?? null;
        }
      }
    }
    const r = cache.resumen();
    return {
      fuente:
        "Google Geocoding API (caché de Seeker, 30 días) + municipio/entidad por point-in-polygon sobre el catálogo de códigos postales",
      costo_real: costoDeCache(
        cache,
        cfg,
        `${r.pagadas} direcciones pagadas a Google · ${r.deCache} servidas del caché.`
      ),
      resultados,
      geocodificadas: conPunto.length,
      fallidas: resultados.length - conPunto.length,
    };
  },
});
