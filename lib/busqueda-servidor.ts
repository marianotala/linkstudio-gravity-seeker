// Núcleo de la búsqueda de POIs en el SERVIDOR. Vivía dentro de
// app/api/search/route.ts; se movió aquí SIN cambios de lógica para
// que la ruta y las herramientas del agente (lib/agent/tools) corran
// exactamente el mismo censo (malla, caché, paginación, filtros).
import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { GoogleError, type PlaceResult } from "@/lib/google";
import { CacheGoogle, cargarConfigCostos } from "@/lib/google-cache";
import { abrevEntidad, esNombreBasura, etiquetaOrigen, haversine, normalizarComparable } from "@/lib/geo";
import { CATEGORIA_LIBRE, getCategoria, SOLO_NOMBRE, type Categoria } from "@/lib/categories";
import { calcularUniversos } from "@/lib/universos";
import type {
  GeocercaUniverso,
  Poi,
  SearchRequest,
  SearchResponse,
  Universos,
} from "@/lib/types";


const ViewportSchema = z
  .object({
    north: z.number().min(-90).max(90),
    south: z.number().min(-90).max(90),
    east: z.number().min(-180).max(180),
    west: z.number().min(-180).max(180),
  })
  .refine((v) => v.north > v.south, { message: "Viewport inválido" });

const CenterSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  nombre: z.string().optional(),
  direccion: z.string().optional(),
  viewport: ViewportSchema.optional(),
});

/** Viewport de respaldo (~5 km) para zonas que llegaran sin límites. */
function viewportDeRespaldo(c: { lat: number; lng: number }) {
  const dLat = 0.045;
  const dLng = 0.045 / Math.max(0.2, Math.cos((c.lat * Math.PI) / 180));
  return {
    north: c.lat + dLat,
    south: c.lat - dLat,
    east: c.lng + dLng,
    west: c.lng - dLng,
  };
}

/** ¿El punto cae dentro del viewport (con un margen pequeño)? */
function dentroDeViewport(
  p: { lat: number; lng: number },
  v: { north: number; south: number; east: number; west: number }
): boolean {
  const margen = 0.002;
  return (
    p.lat <= v.north + margen &&
    p.lat >= v.south - margen &&
    p.lng <= v.east + margen &&
    p.lng >= v.west - margen
  );
}

const BodySchema = z
  .object({
    mode: z.enum(["origins", "zone", "census", "cp"]),
    // 200 es el tamaño máximo de UN LOTE por request (técnico, no de
    // negocio): con más orígenes, la app divide la búsqueda en lotes
    // automáticamente. Ver este mensaje = frontend desactualizado.
    centers: z
      .array(CenterSchema)
      .max(
        200,
        "Búsqueda por lotes de 200 centros · sin límite total. Recarga la página (Ctrl+Shift+R): tu versión está desactualizada."
      )
      .default([]),
    radius: z
      .number()
      .min(50, "El radio mínimo es 50 m")
      .max(50000, "El radio máximo es 50 km"),
    category: z.string().min(1, "Falta la categoría"),
    nameFilter: z.string().trim().default(""),
    /** Filtro de nombre MÚLTIPLE (OR entre términos). Si viene, manda
     * sobre nameFilter. */
    nameFilters: z.array(z.string().trim().min(1)).max(100).optional(),
    excludes: z.array(z.string().trim().min(1)).max(500).default([]),
    /** Búsqueda LIBRE (category === CATEGORIA_LIBRE): el texto va como
     * query a Google Places, sin mapeo curado. */
    freeQuery: z.string().trim().max(80).optional(),
    /** Categorías MÚLTIPLES (OR): keys curadas y/o "libre:<texto>".
     * Si viene, manda sobre category/freeQuery. */
    categories: z.array(z.string().trim().min(1).max(90)).max(12).optional(),
    persist: z.boolean().optional(),
    /** false = NO calcular universos en el servidor (geometrías
     * grandes: el cliente los calcula por lotes con la pieza común). */
    universos: z.boolean().optional(),
    /** Solo modo cp: códigos postales de 5 dígitos. */
    cps: z
      .array(z.string().regex(/^\d{5}$/, "CP inválido: usa 5 dígitos"))
      .max(25, "Máximo 25 códigos postales por búsqueda")
      .optional(),
    /** Etiqueta legible del análisis, para el log de consumo. */
    contexto: z.string().trim().max(160).optional(),
    /** "Refrescar todo" elegido por el usuario en el estimador: ignora
     * las LECTURAS del caché (paga y sobreescribe). Nunca es default. */
    forzarRefresco: z.boolean().optional(),
    /** Solicitud de corrida grande APROBADA: autoriza exceder los
     * límites del día (la aprobación ES la autorización del gasto). */
    solicitudId: z.string().uuid().optional(),
  })
  .refine(
    (b) =>
      b.category === SOLO_NOMBRE ||
      b.category === CATEGORIA_LIBRE ||
      getCategoria(b.category),
    {
      message: "Categoría desconocida",
      path: ["category"],
    }
  )
  .refine(
    (b) => b.category !== CATEGORIA_LIBRE || (b.freeQuery ?? "").length > 0,
    {
      message: "La búsqueda libre necesita el texto a buscar",
      path: ["freeQuery"],
    }
  )
  .refine(
    (b) =>
      b.category !== SOLO_NOMBRE ||
      b.nameFilter.length > 0 ||
      (b.nameFilters?.length ?? 0) > 0,
    {
      message: 'Para buscar "solo por nombre" escribe al menos un nombre',
      path: ["nameFilter"],
    }
  )
  .refine((b) => b.mode !== "census" || b.centers.length === 1, {
    message: "El modo censo procesa una celda por llamada",
    path: ["centers"],
  })
  .refine((b) => b.mode === "cp" || b.centers.length >= 1, {
    message: "Manda al menos un centro de búsqueda",
    path: ["centers"],
  })
  .refine((b) => b.mode !== "cp" || (b.cps?.length ?? 0) >= 1, {
    message: "Manda al menos un código postal",
    path: ["cps"],
  });

// Respaldo si app_config no tiene tope (verificar_gasto lee la base).
const LIMITE_CELDAS = parseInt(process.env.DAILY_CELL_LIMIT ?? "", 10) || 2500;

const LOTE_CENTROS = 8;

async function enLotes<T, R>(
  items: T[],
  tamano: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const salida: R[] = [];
  for (let i = 0; i < items.length; i += tamano) {
    const parciales = await Promise.all(items.slice(i, i + tamano).map(fn));
    salida.push(...parciales);
  }
  return salida;
}

/** Resultado de una búsqueda: status HTTP + cuerpo JSON (la ruta
 * /api/search lo regresa tal cual; las herramientas del agente lo
 * consumen sin pasar por HTTP). */
export interface ResultadoBusqueda {
  status: number;
  json: unknown;
}
const resp = (json: unknown, init?: { status?: number }): ResultadoBusqueda => ({
  status: init?.status ?? 200,
  json,
});

/**
 * NÚCLEO de /api/search (orígenes, zona, censo y CP): malla → caché →
 * Google → dedupe → filtros → universos → log de consumo. Recibe el
 * cliente de Supabase CON la sesión del usuario (RLS y auth.uid()).
 */
export async function ejecutarBusqueda(
  supabase: SupabaseClient,
  body: unknown
): Promise<ResultadoBusqueda> {
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) {
    return resp(
      { error: parsed.error.errors[0]?.message ?? "Input inválido" },
      { status: 400 }
    );
  }

  const { mode, radius, category, nameFilter, excludes } = parsed.data;
  // términos del filtro de nombre: OR entre ellos, estricto por dentro.
  // nameFilters manda; nameFilter solo es compatibilidad (un término).
  const terminos = (
    parsed.data.nameFilters?.length
      ? parsed.data.nameFilters
      : nameFilter
        ? [nameFilter]
        : []
  )
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 100);
  // Para las QUERIES a Google las comillas se quitan (el modo exacto
  // es un post-filtro nuestro, no sintaxis de Google).
  const consultasNombre = terminos
    .map((t) => t.replace(/^"+|"+$/g, "").trim())
    .filter(Boolean);
  // búsqueda LIBRE: el texto es la query (sin mapeo curado)
  const libre =
    category === CATEGORIA_LIBRE ? (parsed.data.freeQuery ?? "").trim() : "";
  // VÍAS de categoría (OR entre categorías): cada categoría — curada o
  // libre — es su propia pasada de búsqueda, y cada POI queda
  // etiquetado con la categoría que lo capturó. `categories` manda;
  // category/freeQuery quedan como compatibilidad (una sola vía).
  interface ViaCategoria {
    etiqueta: string;
    categoria?: Categoria;
    texto?: string;
  }
  const vias: ViaCategoria[] = [];
  for (const entrada of parsed.data.categories ?? []) {
    if (vias.length >= 12) break;
    if (entrada.startsWith("libre:")) {
      const texto = entrada.slice(6).trim();
      if (texto) vias.push({ etiqueta: `Libre: "${texto}"`, texto });
    } else {
      const c = getCategoria(entrada);
      if (c) vias.push({ etiqueta: c.label, categoria: c });
    }
  }
  const categoriaLegacy = getCategoria(category);
  if (vias.length === 0 && !parsed.data.categories?.length) {
    if (categoriaLegacy)
      vias.push({ etiqueta: categoriaLegacy.label, categoria: categoriaLegacy });
    else if (libre) vias.push({ etiqueta: `Libre: "${libre}"`, texto: libre });
  }
  if (vias.length === 0 && terminos.length === 0) {
    return resp(
      { error: "Manda al menos una categoría o un término de nombre" },
      { status: 400 }
    );
  }
  let centers = parsed.data.centers;
  // Las celdas de censo no se guardan como búsquedas individuales.
  const persistir = parsed.data.persist ?? mode !== "census";

  // Modo CP: resolver los códigos postales a sus polígonos. El bbox de
  // cada CP se vuelve un "centro" tipo zona (searchText restringido al
  // rectángulo) y el filtro fino contra el polígono REAL corre después
  // vía puntos_en_cps.
  const cpsPedidos = Array.from(new Set(parsed.data.cps ?? []));
  let cpsEncontrados: {
    codigo_postal: string;
    entidad: string;
    bbox: { north: number; south: number; east: number; west: number };
  }[] = [];
  if (mode === "cp") {
    const { data, error } = await supabase.rpc("buscar_cps", {
      p_cps: cpsPedidos,
      p_incluir_geometria: false,
    });
    if (error) {
      console.error("buscar_cps falló:", error.message);
      return resp(
        { error: "No se pudieron consultar los códigos postales" },
        { status: 502 }
      );
    }
    const r = data as {
      encontrados: typeof cpsEncontrados;
      no_encontrados: string[];
    };
    cpsEncontrados = r.encontrados ?? [];
    if (cpsEncontrados.length === 0) {
      return resp(
        {
          error: `Ningún CP está en la base de polígonos (${(r.no_encontrados ?? cpsPedidos).join(", ")}). Carga la entidad en Admin.`,
        },
        { status: 400 }
      );
    }
    centers = cpsEncontrados.map((c) => ({
      lat: (c.bbox.north + c.bbox.south) / 2,
      lng: (c.bbox.east + c.bbox.west) / 2,
      nombre: `CP ${c.codigo_postal}`,
      viewport: c.bbox,
    }));
  }

  // BLINDAJE DE COSTOS — preflight del gasto: cuántas consultas a
  // Google disparará ESTA request (sin paginación, que se registra
  // después con las llamadas reales) contra el tope diario del usuario
  // (en consultas) y el LÍMITE GLOBAL de la plataforma en MXN. Los
  // admin y las corridas con solicitud APROBADA pueden excederlos.
  const consultasEstimadas =
    vias.reduce(
      (t, v) =>
        t +
        (v.categoria && v.categoria.types.length > 0 ? centers.length : 0) +
        (v.categoria?.textQuery || v.texto ? centers.length : 0),
      0
    ) +
    consultasNombre.length * centers.length;
  try {
    const { data: gasto, error: errorGasto } = await supabase.rpc(
      "verificar_gasto",
      {
        p_consultas: consultasEstimadas,
        p_solicitud: parsed.data.solicitudId ?? null,
      }
    );
    if (errorGasto) {
      console.error("No se pudo verificar el gasto:", errorGasto.message);
    } else if (gasto && (gasto as { permitido?: boolean }).permitido === false) {
      const g = gasto as {
        motivo?: string;
        consumo?: number;
        tope?: number;
        gasto_mxn?: number;
        limite_mxn?: number;
      };
      if (g.motivo === "limite_global") {
        return resp(
          {
            codigo: "limite_global",
            error: `La plataforma alcanzó su límite de gasto del día ($${(g.gasto_mxn ?? 0).toLocaleString("es-MX")} de $${(g.limite_mxn ?? 0).toLocaleString("es-MX")} MXN). Un admin puede subirlo en Admin o aprobar tu corrida para autorizar el gasto.`,
          },
          { status: 429 }
        );
      }
      return resp(
        {
          codigo: "limite_diario",
          error: `Alcanzaste tu límite diario de consultas a Google (tope ${(g.tope ?? LIMITE_CELDAS).toLocaleString("es-MX")}; llevas ${(g.consumo ?? 0).toLocaleString("es-MX")} y esta llamada usaría ${consultasEstimadas.toLocaleString("es-MX")} más). El avance queda guardado y el tope se reinicia mañana; un admin puede subirlo o aprobar tu corrida.`,
        },
        { status: 429 }
      );
    }
  } catch (e) {
    console.error("No se pudo verificar el gasto:", e);
  }

  // Caché + medidor: la misma consulta dentro del TTL es GRATIS; lo
  // pagado se registra por método con su costo en MXN.
  const cache = new CacheGoogle(
    supabase,
    await cargarConfigCostos(supabase),
    parsed.data.forzarRefresco === true
  );
  const contextoLog =
    parsed.data.contexto ??
    `${mode}${terminos.length ? `: ${terminos.slice(0, 3).join(", ")}` : ""}`;

  try {
    // 1) Traer resultados crudos de Google.
    // CATEGORÍA + TÉRMINOS = AMBAS VÍAS: la búsqueda por tipo curado se
    // UNE con una text query por término (muchos POIs de una marca no
    // están etiquetados con el tipo — p. ej. Tim Hortons no siempre es
    // "cafetería"). El dedupe por place_id y el filtro estricto de
    // nombre corren después: la categoría SUMA cobertura, no recorta.
    // Google no soporta OR en una query, así que cada término es una
    // pasada sobre los mismos centros.
    // Ejecuta CADA vía de categoría como su propia pasada (searchNearby
    // con sus tipos en orígenes, searchText con su textQuery en los
    // demás casos y para categorías sin tipo) y etiqueta cada POI con
    // la categoría que lo capturó; los términos de nombre agregan sus
    // propias pasadas de texto. Google no soporta OR en una query.
    const esTexto = (q: string, c: (typeof centers)[number]) =>
      mode === "zone" || mode === "cp"
        ? cache.text(q, { rectangle: c.viewport ?? viewportDeRespaldo(c) })
        : cache.text(q, { circle: { center: c, radius } });
    // Círculo equivalente de un centro para searchNearby: en zona/CP el
    // área es un rectángulo → círculo CIRCUNSCRITO (centro del viewport
    // + media diagonal); lo que caiga fuera del rectángulo se descarta
    // en el paso 5 (dentroDeViewport), así que no agrega de más.
    const circuloDe = (
      c: (typeof centers)[number]
    ): { centro: { lat: number; lng: number }; radio: number } => {
      if (mode === "zone" || mode === "cp") {
        const v = c.viewport ?? viewportDeRespaldo(c);
        const centro = {
          lat: (v.north + v.south) / 2,
          lng: (v.east + v.west) / 2,
        };
        const radio = Math.min(
          50000,
          Math.max(500, haversine(centro, { lat: v.north, lng: v.east }))
        );
        return { centro, radio };
      }
      return { centro: { lat: c.lat, lng: c.lng }, radio: radius };
    };
    const crudos: PlaceResult[] = [];
    const categoriaPorId = new Map<string, string>();
    const registrar = (lista: PlaceResult[], etiquetaVia?: string) => {
      for (const p of lista) {
        crudos.push(p);
        if (etiquetaVia && !categoriaPorId.has(p.placeId)) {
          categoriaPorId.set(p.placeId, etiquetaVia);
        }
      }
    };
    for (const via of vias) {
      // Categoría CURADA = DOS vías unidas en TODOS los modos:
      // (1) Nearby Search por TIPO (shopping_mall atrapa a Midtown y
      //     Andares aunque no se llamen "centro comercial"; Nearby no
      //     pagina — 20 máx por consulta) y
      // (2) la text query de la categoría (pagina hasta 60), que trae
      //     lo que Google no etiquetó con el tipo.
      // Sin términos de marca NO hay filtro de nombre: la categoría
      // pura entrega TODO lo que Google conoce (las exclusiones y el
      // filtro de calidad siguen aplicando).
      if (via.categoria && via.categoria.types.length > 0) {
        const tiposVia = via.categoria.types;
        const porCentro = await enLotes(centers, LOTE_CENTROS, (c) => {
          const { centro, radio } = circuloDe(c);
          return cache.nearby(centro, radio, tiposVia);
        });
        registrar(porCentro.flat(), via.etiqueta);
      }
      const q = via.categoria ? via.categoria.textQuery : (via.texto ?? "");
      if (!q) continue;
      const porCentro = await enLotes(centers, LOTE_CENTROS, (c) =>
        esTexto(q, c)
      );
      registrar(porCentro.flat(), via.etiqueta);
    }
    if (consultasNombre.length > 0) {
      const porTexto = await enLotes(
        consultasNombre.flatMap((q) => centers.map((c) => ({ q, c }))),
        LOTE_CENTROS,
        ({ q, c }) => esTexto(q, c)
      );
      registrar(porTexto.flat());
    }

    // 2) Deduplicar por place_id.
    const porId = new Map<string, PlaceResult>();
    for (const p of crudos) {
      if (!porId.has(p.placeId)) porId.set(p.placeId, p);
    }
    let lugares = Array.from(porId.values());

    // Los DESCARTADOS ya se pagaron: regresan COMPLETOS (coordenadas,
    // types, término y motivo) para el panel de rescate y el
    // re-filtrado sin re-pagar. Tope defensivo por request.
    const descartes: NonNullable<SearchResponse["descartes"]> = [];
    const MAX_DESCARTES = 2000;
    const registrarDescarte = (
      p: PlaceResult,
      motivo: "nombre" | "exclusion" | "calidad",
      termino: string | null
    ) => {
      if (descartes.length >= MAX_DESCARTES) return;
      descartes.push({
        placeId: p.placeId,
        nombre: p.nombre,
        direccion: p.direccion,
        lat: p.lat,
        lng: p.lng,
        types: p.types,
        termino,
        motivo,
      });
    };

    // 3) Filtro de CALIDAD: descarta registros basura de Google
    //    (".", "Casa", "Sin nombre"...) en todos los modos. Se reportan
    //    en el contador de descartados por nombre, no en silencio.
    let descartadosPorNombre = 0;
    const detalleDescartados: string[] = [];
    lugares = lugares.filter((p) => {
      if (!esNombreBasura(p.nombre)) return true;
      descartadosPorNombre++;
      if (detalleDescartados.length < 300) {
        detalleDescartados.push(p.nombre.trim() || "(sin nombre)");
      }
      registrarDescarte(p, "calidad", null);
      return false;
    });

    // 3b) Filtro estricto de nombre: OR entre términos. Cada término
    //    tiene su propio modo:
    //    - sin comillas: todas sus palabras deben aparecer en el
    //      nombre, sin acentos ni puntuación ("7 eleven" atrapa
    //      "7-Eleven") — caen variantes, a veces conviene.
    //    - CON comillas ("liverpool"): EXACTO INTELIGENTE — el nombre
    //      debe EMPEZAR con el término (con frontera de palabra):
    //      pasa "Liverpool Insurgentes"; NO pasa "Entrada Proveedores
    //      Liverpool" ni "Liverpoolito".
    //    Cada POI queda etiquetado con el PRIMER término que lo
    //    captura (columna término/marca); los descartados suman al
    //    contador de descartados por nombre.
    const terminoPorId = new Map<string, string>();
    if (terminos.length > 0) {
      const matchers = terminos.map((t) => {
        const exacto = /^".*"$/.test(t);
        const norm = normalizarComparable(exacto ? t.slice(1, -1) : t);
        return {
          termino: t,
          exacto,
          norm,
          tokens: norm.split(" ").filter(Boolean),
        };
      });
      lugares = lugares.filter((p) => {
        const nombre = normalizarComparable(p.nombre);
        const captura = matchers.find((m) =>
          m.exacto
            ? m.norm.length > 0 &&
              (nombre === m.norm || nombre.startsWith(m.norm + " "))
            : m.tokens.length > 0 && m.tokens.every((t) => nombre.includes(t))
        );
        if (!captura) {
          descartadosPorNombre++;
          if (detalleDescartados.length < 300) detalleDescartados.push(p.nombre);
          registrarDescarte(p, "nombre", null);
          return false;
        }
        terminoPorId.set(p.placeId, captura.termino);
        return true;
      });
    }

    // 4) Exclusiones de marca sobre nombre + types, con la misma
    //    comparación sin puntuación (types tipo convenience_store se
    //    comparan como "convenience store").
    let excluidos = 0;
    const detalleExcluidos: string[] = [];
    if (excludes.length > 0) {
      const terminos = excludes.map(normalizarComparable).filter(Boolean);
      lugares = lugares.filter((p) => {
        const pajar = normalizarComparable(`${p.nombre} ${p.types.join(" ")}`);
        const fuera = terminos.some((t) => pajar.includes(t));
        if (fuera) {
          excluidos++;
          if (detalleExcluidos.length < 300) detalleExcluidos.push(p.nombre);
          registrarDescarte(p, "exclusion", terminoPorId.get(p.placeId) ?? null);
        }
        return !fuera;
      });
    }

    // 5) Distancia haversine al centro más cercano. Descarte:
    //    - orígenes/censo: fuera de radio + 50 m de tolerancia
    //    - zona: fuera de los límites (viewport) de todas las zonas
    const pois: Poi[] = [];
    for (const p of lugares) {
      let mejorDist = Infinity;
      let mejorIdx = 0;
      centers.forEach((c, i) => {
        const d = haversine(c, p);
        if (d < mejorDist) {
          mejorDist = d;
          mejorIdx = i;
        }
      });
      const dentro =
        mode === "zone" || mode === "cp"
          ? centers.some((c) =>
              dentroDeViewport(p, c.viewport ?? viewportDeRespaldo(c))
            )
          : mejorDist <= radius + 50;
      if (dentro) {
        pois.push({
          placeId: p.placeId,
          nombre: p.nombre,
          direccion: p.direccion,
          lat: p.lat,
          lng: p.lng,
          types: p.types,
          businessStatus: p.businessStatus ?? null,
          distancia: Math.round(mejorDist),
          origenIdx: mejorIdx,
          fuente: "google",
          termino: terminoPorId.get(p.placeId) ?? null,
          categoria: categoriaPorId.get(p.placeId) ?? null,
        });
      }
    }
    // Modo CP: recorte fino al POLÍGONO real (el bbox de arriba es solo
    // cobertura). puntos_en_cps regresa únicamente los puntos dentro de
    // algún CP pedido, con el CP que los contiene — los de fuera se
    // descartan aunque Google los haya devuelto.
    let poisFinales = pois;
    if (mode === "cp" && pois.length > 0) {
      const { data, error } = await supabase.rpc("puntos_en_cps", {
        p_cps: cpsEncontrados.map((c) => c.codigo_postal),
        p_puntos: pois
          .slice(0, 5000)
          .map((p) => ({ id: p.placeId, lat: p.lat, lng: p.lng })),
      });
      if (error) {
        console.error("puntos_en_cps falló:", error.message);
        return resp(
          { error: "No se pudo aplicar el filtro espacial de los CPs" },
          { status: 502 }
        );
      }
      const cpPorId = new Map(
        ((data ?? []) as { id: string; cp: string }[]).map((f) => [f.id, f.cp])
      );
      poisFinales = pois
        .filter((p) => cpPorId.has(p.placeId))
        .map((p) => {
          const cp = cpPorId.get(p.placeId)!;
          const idx = cpsEncontrados.findIndex((c) => c.codigo_postal === cp);
          const centro = centers[idx] ?? centers[p.origenIdx];
          return {
            ...p,
            cp,
            origenIdx: idx >= 0 ? idx : p.origenIdx,
            distancia: Math.round(haversine(centro, p)),
          };
        });
    }
    poisFinales.sort((a, b) => a.distancia - b.distancia);

    // 6) Ciudad TIPADA: point-in-polygon sobre nuestro catálogo de CPs
    //    (municipios_de_puntos, mismas columnas que llena el trigger al
    //    guardar). Respaldo para puntos fuera de todo polígono (costa,
    //    frontera): locality/admin_area_1 de Google. Nunca parseo de
    //    formatted_address. La ciudad no bloquea la búsqueda: si la RPC
    //    falla, queda el respaldo o "—" en el cliente.
    if (poisFinales.length > 0) {
      const respaldoGoogle = new Map(
        lugares.map((p) => [
          p.placeId,
          {
            municipio: p.localidadGoogle ?? null,
            entidad: p.entidadGoogle ?? null,
          },
        ])
      );
      const porIdx = new Map<
        number,
        { municipio: string | null; entidad: string | null }
      >();
      for (let i = 0; i < poisFinales.length; i += 5000) {
        const lote = poisFinales.slice(i, i + 5000);
        const { data, error } = await supabase.rpc("municipios_de_puntos", {
          p_puntos: lote.map((p, j) => ({
            id: String(i + j),
            lat: p.lat,
            lng: p.lng,
          })),
        });
        if (error) {
          console.error("municipios_de_puntos falló:", error.message);
          break;
        }
        for (const f of (data ?? []) as {
          id: string;
          municipio: string | null;
          entidad: string | null;
        }[]) {
          porIdx.set(Number(f.id), {
            municipio: f.municipio,
            entidad: f.entidad,
          });
        }
      }
      poisFinales = poisFinales.map((p, i) => {
        const propio = porIdx.get(i);
        const google = respaldoGoogle.get(p.placeId);
        const municipio = propio?.municipio ?? google?.municipio ?? null;
        const entidad = propio?.entidad ?? google?.entidad ?? null;
        return {
          ...p,
          municipio,
          entidad,
          entidadAbrev: entidad ? abrevEntidad(entidad) : null,
        };
      });
    }

    // Guardar la búsqueda + resultados en el historial (RPC = una sola
    // transacción, con RLS del usuario). Si el guardado falla, la
    // búsqueda igual se regresa.
    // consumo de la request al log (gasto visible HOY, no en la factura)
    await cache.registrar(contextoLog);
    const consumo = cache.resumen();

    let searchId: string | null = null;
    if (!persistir) {
      return resp({
        pois: poisFinales,
        excluidos,
        descartadosPorNombre,
        detalleExcluidos,
        detalleDescartados,
        searchId,
        consumo,
        descartes,
      } satisfies SearchResponse);
    }

    // Universos demográficos sobre las geocercas de la búsqueda:
    // orígenes = círculos con su radio; zona = rectángulos (viewport);
    // CP = interpolación areal contra el POLÍGONO real de cada código.
    // Nunca bloquea los POIs: si falla, universos.disponible = false.
    let universos: Universos | undefined;
    if (poisFinales.length > 0 && parsed.data.universos !== false) {
      const geocercas: GeocercaUniverso[] =
        mode === "cp"
          ? cpsEncontrados.map((c) => ({
              id: c.codigo_postal,
              cp: c.codigo_postal,
            }))
          : centers.map((c, i) =>
              mode === "zone"
                ? { id: c.nombre ?? String(i), viewport: c.viewport ?? viewportDeRespaldo(c) }
                : { id: c.nombre ?? String(i), lat: c.lat, lng: c.lng, radio_m: radius }
            );
      universos = await calcularUniversos(supabase, geocercas);
      if (mode === "cp" && universos.disponible) {
        const lista = cpsEncontrados.map((c) => c.codigo_postal);
        const mostrados = lista.slice(0, 8).join(", ");
        universos.criterio = `población dentro de los CPs ${mostrados}${lista.length > 8 ? ` y ${lista.length - 8} más` : ""}`;
      }
    }

    try {
      const paramsGuardados: SearchRequest = {
        mode,
        centers,
        radius,
        category,
        // en historial se guardan los términos unidos por coma (el
        // cargador los divide de vuelta en chips)
        nameFilter: terminos.join(", "),
        excludes,
        ...(libre ? { freeQuery: libre } : {}),
        ...(parsed.data.categories?.length
          ? { categories: parsed.data.categories }
          : {}),
        ...(mode === "cp" ? { cps: cpsPedidos } : {}),
      };
      const etiquetaCategoria =
        vias.length > 0
          ? vias.map((v) => v.etiqueta).join(" · ")
          : "Solo por nombre";
      const { data: idGuardado, error: errorGuardado } = await supabase.rpc(
        "guardar_busqueda",
        {
          p_mode: mode,
          p_params: paramsGuardados,
          // sin porAgeb ni agebsGeo: son detalle de sesión (hasta 300
          // filas / geometrías), no se persisten en el historial
          p_universos: universos
            ? { ...universos, porAgeb: undefined, agebsGeo: undefined }
            : null,
          p_results: poisFinales.map((p) => ({
            name: p.nombre,
            category: etiquetaCategoria,
            lat: p.lat,
            lng: p.lng,
            address: p.direccion,
            origin_name:
              etiquetaOrigen(centers[p.origenIdx], p.origenIdx),
            distance_m: p.distancia,
            place_id: p.placeId,
          })),
        }
      );
      if (!errorGuardado) searchId = idGuardado as string;
      else console.error("No se pudo guardar la búsqueda:", errorGuardado.message);
    } catch (e) {
      console.error("No se pudo guardar la búsqueda:", e);
    }

    const respuesta: SearchResponse = {
      pois: poisFinales,
      excluidos,
      descartadosPorNombre,
      detalleExcluidos,
      detalleDescartados,
      universos,
      searchId,
      consumo,
      descartes,
    };
    return resp(respuesta);
  } catch (e) {
    // lo ya pagado antes del error TAMBIÉN se registra (el gasto real
    // nunca se pierde del log)
    await cache.registrar(contextoLog);
    const mensaje =
      e instanceof GoogleError ? e.message : "Error inesperado al buscar POIs";
    const codigo = e instanceof GoogleError ? e.codigo : undefined;
    return resp(
      { error: mensaje, ...(codigo ? { codigo } : {}) },
      { status: codigo ? 429 : 502 }
    );
  }
}
