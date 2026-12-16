// exportar — genera el archivo con los exportadores ACTUALES de Seeker
// (Excel: lib/exports → mismo libro del "Export data"; PDF: lib/plan-pdf
// → el plan de una búsqueda), lo sube al bucket privado agente-exports
// y regresa una URL firmada temporal. Costo $0.

import "server-only";
import path from "node:path";
import { z } from "zod";
import { construirLibroXlsxData } from "@/lib/exports";
import type { Poi, Universos } from "@/lib/types";
import { COSTO_CERO, definirHerramienta, ErrorHerramienta, SalidaBase } from "./contrato";
import { UniversoSchema, type UniversoAgente } from "./censar-universo";
import { imagenMapaEstaticoAgente } from "./mapa-estatico";

const BUCKET = "agente-exports";
const VIGENCIA_S = 60 * 60 * 24; // 24 h

const PuntoExport = z.object({
  nombre: z.string().max(300),
  direccion: z.string().max(400).nullable().optional(),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  place_id: z.string().max(300).nullable().optional(),
  municipio: z.string().max(160).nullable().optional(),
  entidad: z.string().max(160).nullable().optional(),
  categoria: z.string().max(160).nullable().optional(),
  capa: z.string().max(80).nullable().optional(),
  /** Columnas del localizador oficial (cuando las publica): van en la
   * hoja "Directorio" del Excel. */
  telefono: z.string().max(80).nullable().optional(),
  email: z.string().max(200).nullable().optional(),
  website: z.string().max(400).nullable().optional(),
  gmaps_link: z.string().max(500).nullable().optional(),
});

const DatosSchema = z.object({
  titulo: z.string().trim().min(1).max(140),
  /** Marca / término analizado (encabezados del PDF). */
  termino: z.string().trim().max(160).optional(),
  /** Ciudad o zona del análisis (encabezados del PDF). */
  alcance: z.string().trim().max(200).optional(),
  puntos: z.array(PuntoExport).min(1).max(20000),
  /** El `consolidado` que regresó censar_universo (opcional). */
  universo: UniversoSchema.nullable().optional(),
  criterio_universo: z.string().max(300).optional(),
  radio_m: z.number().min(0).max(50000).optional(),
  /** Ubicaciones que NO geocodificaron: van en su propia hoja del
   * Excel, sin coordenada (nunca se inventa una). */
  sin_coordenada: z
    .array(
      z.object({
        nombre: z.string().max(300),
        direccion: z.string().max(400).nullable().optional(),
        ciudad: z.string().max(160).nullable().optional(),
        estado: z.string().max(160).nullable().optional(),
        motivo: z.string().max(300).nullable().optional(),
      })
    )
    .max(5000)
    .optional(),
});

function aPoi(p: z.infer<typeof PuntoExport>, i: number): Poi {
  return {
    placeId: p.place_id ?? `agente:${i + 1}`,
    nombre: p.nombre,
    direccion: p.direccion ?? "",
    lat: p.lat,
    lng: p.lng,
    types: [],
    distancia: 0,
    origenIdx: 0,
    fuente: "google",
    municipio: p.municipio ?? null,
    entidad: p.entidad ?? null,
    categoria: p.categoria ?? null,
    capa: p.capa ?? null,
  };
}

function aUniversos(u: UniversoAgente | null | undefined, criterio?: string): Universos | null {
  if (!u) return null;
  return {
    disponible: true,
    fuente: "INEGI Censo 2020 (AGEB + localidades rurales), interpolación por área",
    criterio,
    agebs: u.agebs,
    rurales: u.localidades_rurales,
    residencial: {
      poblacion: u.poblacion,
      adultos18: u.adultos18,
      viviendas: u.viviendas,
      pobfem: u.mujeres,
      pobmas: u.hombres,
      pobRural: u.poblacion_rural,
    },
    perfil: {
      nseProxy: u.nse_proxy,
      pct18a24: u.edades?.pct18a24 ?? null,
      pct60ymas: u.edades?.pct60ymas ?? null,
      edades: u.edades,
      nseDist: u.nse_distribucion,
    },
  };
}

const slug = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "export";

export const exportar = definirHerramienta({
  nombre: "exportar",
  descripcion:
    'Genera un archivo descargable con los resultados y regresa una URL firmada (válida 24 h) para dárselo al usuario. formato "excel": el libro estándar de Seeker con una fila por punto (nombre, dirección, municipio, coordenadas, place_id…) y una hoja de Universos si mandas `universo`. formato "pdf": el plan de Seeker con el resumen del análisis, el universo demográfico y el listado de puntos. Úsala cuando el usuario pida "bájamelo", "mándame el Excel" o un entregable. Manda en `datos.puntos` solo puntos con coordenadas reales y, si lo calculaste, el `consolidado` de censar_universo en `datos.universo`. Sin costo.',
  entrada: z.object({
    formato: z.enum(["excel", "pdf"]),
    datos: DatosSchema,
  }),
  salida: z.object({
    ...SalidaBase,
    formato: z.enum(["excel", "pdf"]),
    archivo: z.string(),
    url: z.string(),
    expira_en_horas: z.number(),
    bytes: z.number(),
    puntos: z.number(),
  }),
  datosExternos: false,
  async estimate() {
    return { creditos: 0, detalle: "Generación local del archivo: sin costo de APIs." };
  },
  async run(input, ctx) {
    const { datos } = input;
    const pois = datos.puntos.map(aPoi);
    const universos = aUniversos(datos.universo, datos.criterio_universo);
    const fecha = new Date();
    let cuerpo: Buffer;
    let archivo: string;
    let tipo: string;

    if (input.formato === "excel") {
      const capas = Array.from(new Set(pois.map((p) => p.capa).filter(Boolean))) as string[];
      const { XLSX, wb } = await construirLibroXlsxData(
        pois,
        [],
        universos,
        capas.length > 1
          ? capas.map((c) => ({ nombre: c, pois: pois.filter((p) => p.capa === c) }))
          : null,
        datos.radio_m || undefined
      );
      // Directorio: teléfono, email, website y liga de Maps por punto
      // (del localizador oficial). La liga se completa con lat/lng
      // cuando la fuente no la publicó.
      if (datos.puntos.some((p) => p.telefono || p.email || p.website || p.gmaps_link)) {
        const hoja = XLSX.utils.aoa_to_sheet([
          ["Nombre", "Dirección", "Teléfono", "Email", "Website", "Google Maps"],
          ...datos.puntos.map((p) => [
            p.nombre,
            p.direccion ?? "",
            p.telefono ?? "",
            p.email ?? "",
            p.website ?? "",
            p.gmaps_link ?? `https://www.google.com/maps?q=${p.lat},${p.lng}`,
          ]),
        ]);
        hoja["!cols"] = [{ wch: 36 }, { wch: 44 }, { wch: 16 }, { wch: 28 }, { wch: 32 }, { wch: 44 }];
        XLSX.utils.book_append_sheet(wb, hoja, "Directorio");
      }
      if (datos.sin_coordenada?.length) {
        const hoja = XLSX.utils.aoa_to_sheet([
          ["Nombre", "Dirección", "Ciudad", "Estado", "Motivo"],
          ...datos.sin_coordenada.map((u) => [
            u.nombre,
            u.direccion ?? "",
            u.ciudad ?? "",
            u.estado ?? "",
            u.motivo ?? "La dirección no geocodificó",
          ]),
        ]);
        XLSX.utils.book_append_sheet(wb, hoja, "Sin coordenada");
      }
      cuerpo = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
      archivo = `Seeker_${slug(datos.titulo)}_${fecha.toISOString().slice(0, 10)}.xlsx`;
      tipo = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    } else {
      // import perezoso: @react-pdf solo se carga si de verdad hay PDF
      const [{ renderToBuffer }, plan] = await Promise.all([
        import("@react-pdf/renderer"),
        import("@/lib/plan-pdf"),
      ]);
      plan.registrarFuentes(path.join(process.cwd(), "public"));
      const { data: perfil } = await ctx.supabase
        .from("profiles")
        .select("nombre, email")
        .eq("id", ctx.userId)
        .maybeSingle();
      const p = perfil as { nombre: string | null; email: string } | null;
      // mapa real del territorio: Static Maps server-side con los
      // puntos y sus radios (null si falla — el PDF sale sin mapa)
      const mapaDataUrl = await imagenMapaEstaticoAgente(
        pois.map((q) => ({ lat: q.lat, lng: q.lng })),
        datos.radio_m ?? null,
        ctx.supabase
      );
      cuerpo = await renderToBuffer(
        plan.documentoPlan({
          modo: "census",
          titulo: datos.titulo,
          termino: datos.termino ?? datos.titulo,
          alcance: datos.alcance ?? "",
          usuario: p?.nombre || p?.email || "Seeker",
          fecha,
          pois,
          nombresOrigen: [],
          universos,
          criterio: datos.criterio_universo ?? null,
          fuentes: ["Google"],
          radioM: datos.radio_m ?? null,
          mapaDataUrl,
          exclusiones: [],
        })
      );
      archivo = plan.nombreArchivoPlan(datos.titulo, fecha);
      tipo = "application/pdf";
    }

    const ruta = `${ctx.userId}/${Date.now()}_${archivo}`;
    const almacen = ctx.supabase.storage.from(BUCKET);
    const subida = await almacen.upload(ruta, cuerpo, { contentType: tipo, upsert: false });
    if (subida.error) {
      throw new ErrorHerramienta(`No se pudo guardar el archivo: ${subida.error.message}`);
    }
    const firmada = await almacen.createSignedUrl(ruta, VIGENCIA_S, { download: archivo });
    if (firmada.error || !firmada.data?.signedUrl) {
      throw new ErrorHerramienta(
        `El archivo se guardó pero no se pudo firmar la URL: ${firmada.error?.message ?? ""}`
      );
    }
    return {
      fuente: input.formato === "excel" ? "Exportador Excel de Seeker" : "Plan PDF de Seeker",
      costo_real: COSTO_CERO,
      formato: input.formato,
      archivo,
      url: firmada.data.signedUrl,
      expira_en_horas: VIGENCIA_S / 3600,
      bytes: cuerpo.byteLength,
      puntos: pois.length,
    };
  },
});
