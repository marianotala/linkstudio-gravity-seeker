// HERRAMIENTAS QUE VE EL MODELO (bloque 2). Es un adaptador sobre la
// capa del bloque 1 (lib/agent/tools) con tres responsabilidades:
//
// 1. CONJUNTOS: las listas se guardan en el estado de la conversación
//    y al modelo le llega id + total + muestra. Ningún schema de aquí
//    tiene un campo de latitud/longitud: el modelo no puede escribir
//    una coordenada aunque quisiera.
// 2. CONTROL DE COSTO: antes de correr algo se llama estimate(); si
//    pasa del umbral y el usuario no lo ha aprobado, NO se ejecuta:
//    queda pendiente y la interfaz muestra la tarjeta de estimado.
// 3. RECONCILIACIÓN determinista entre lista oficial y Places, con
//    revisión a fondo (modelo mayor) solo si el agente la pidió Y el
//    sistema comprobó una diferencia > 20%.
//
// No importa código de servidor: recibe `ejecutar` y `estimar`
// inyectados (los reales en la ruta, simulados en las evaluaciones).

import { haversine, normalizarComparable } from "@/lib/geo";
import {
  conCoordenada,
  filaVacia,
  guardarConjunto,
  guardarPagina,
  type Conjunto,
  type EstadoConversacion,
  type Fila,
} from "./estado";
import { ubicacionesDeEstructurados } from "./estructurados";
import type { Bloque, UniversoConsolidado } from "./tipos";
import { envolverDatosExternos } from "./tools/datos-externos";
import type { Estimacion } from "./tools/contrato";

/** Lo mínimo que el adaptador necesita de un resultado del bloque 1. */
export interface ResultadoBase {
  ok: boolean;
  salida?: unknown;
  error?: string;
  creditos_reales: number;
}

export interface DepsHerramientas {
  ejecutar: (nombre: string, input: unknown) => Promise<ResultadoBase>;
  estimar: (nombre: string, input: unknown) => Promise<Estimacion>;
  /** Revisión a fondo con el modelo mayor. Regresa JSON (texto) o null,
   * y lo que costó en créditos. */
  revisarAFondo?: (instrucciones: string, datos: string) => Promise<{ texto: string | null; creditos: number }>;
}

export interface CtxDespacho {
  estado: EstadoConversacion;
  deps: DepsHerramientas;
  paso: (texto: string) => void;
  /** Aprobaciones consumidas / pendientes creadas en este turno. */
  turno: { pendienteCreado: boolean };
}

export interface ResultadoDespacho {
  /** Texto que recibe el modelo como tool_result. */
  contenido: string;
  bloques: Bloque[];
  creditos: number;
  es_error: boolean;
}

/** Sobre este estimado (en créditos) se pide confirmación al usuario.
 * Los pasos de centavos (búsqueda web, extracción) corren sin
 * preguntar; ver nota en CLAUDE.md. */
export const UMBRAL_CONFIRMACION = (() => {
  const n = Number(process.env.AGENT_UMBRAL_CONFIRMACION);
  return Number.isFinite(n) && n >= 0 ? n : 1;
})();

/** Fase A: máximo de puntos por consulta. */
export const MAX_PUNTOS_CONSULTA = 500;
const LOTE_GEOCODIFICACION = 200;
const MUESTRA = 5;

// ------------------------------------------------------------------
// Definiciones (JSON Schema) que se mandan a la API
// ------------------------------------------------------------------

const TERRITORIO = {
  type: "object",
  description:
    'Territorio de la consulta. tipo "ciudad" (nombre con estado: "Mérida, Yucatán"), "estado" ("Jalisco") o "pais" ("México").',
  properties: {
    tipo: { type: "string", enum: ["ciudad", "estado", "pais"] },
    nombre: { type: "string" },
  },
  required: ["tipo", "nombre"],
  additionalProperties: false,
} as const;

const CONJUNTO_ID = {
  type: "string",
  description: 'Id de un conjunto vigente (p. ej. "c3"), tal como aparece en <estado_conversacion> o en un resultado anterior.',
} as const;

export interface DefinicionHerramienta {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
}

const HERRAMIENTAS_CON_ESTIMADO = [
  "buscar_web",
  "leer_pagina",
  "extraer_ubicaciones",
  "geocodificar",
  "buscar_places",
  "validar_places",
  "censar_universo",
] as const;

export const DEFINICIONES: DefinicionHerramienta[] = [
  {
    name: "consultar_cache",
    description:
      "Revisa, sin costo, si Seeker ya tiene datos de una marca o categoría en un territorio: cobertura del caché de Google y censos guardados por el equipo. Es SIEMPRE el primer paso de un censo: si hay cobertura alta, buscar_places sale casi gratis; si hay un censo guardado reciente, dilo antes de gastar.",
    input_schema: {
      type: "object",
      properties: {
        termino: { type: "string", description: "Marca o categoría" },
        modo: { type: "string", enum: ["marca", "categoria"] },
        territorio: TERRITORIO,
      },
      required: ["termino", "modo", "territorio"],
      additionalProperties: false,
    },
  },
  {
    name: "buscar_web",
    description:
      'Busca en la web y regresa resultados (url, título, extracto). Úsala para ENCONTRAR el localizador oficial de una marca ("agencias Geely México", "sucursales Sephora México"). No regresa el contenido de las páginas: después llama leer_pagina con la url elegida, de preferencia del dominio oficial. Cuesta centavos.',
    input_schema: {
      type: "object",
      properties: {
        consulta: { type: "string" },
        pais: { type: "string", description: "Código de país ISO de 2 letras; por defecto mx" },
      },
      required: ["consulta"],
      additionalProperties: false,
    },
  },
  {
    name: "leer_pagina",
    description:
      "Descarga una página web y guarda su texto en el servidor. Regresa un pagina_id, el título, el tamaño y una vista previa del inicio; el texto completo NO se te regresa: pásale el pagina_id a extraer_ubicaciones. Si la página publica su lista como datos estructurados (el JSON embebido de un localizador), el resultado trae `datos_estructurados` con cuántos registros con coordenadas se encontraron: en ese caso pasa el pagina_id a extraer_ubicaciones de una vez (las coordenadas vienen de la fuente y NO hay que geocodificar) y no leas más tramos. Si `truncado` es true, la página sigue: vuelve a llamar con `desde` igual a los caracteres ya leídos para obtener el siguiente tramo (otro pagina_id). Si el localizador pinta sus datos con JavaScript, el sistema rescata solo (endpoint JSON del sitio o render en navegador) y la vista previa dice qué ruta funcionó; si aun así llega vacío, el texto trae un aviso: dilo en una línea y propón censar con validar_places por ciudad. Sin costo de APIs.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        desde: { type: "integer", description: "Carácter desde el que continuar; por defecto 0" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "extraer_ubicaciones",
    description:
      "Convierte una o varias páginas leídas en una lista estructurada de ubicaciones y la guarda como conjunto. Regresa conjunto_id, total, cuántas traen coordenada y una muestra. Si la página traía datos estructurados (lo dice leer_pagina), la lista sale completa DE LA FUENTE: con coordenadas, teléfono, email, website y liga de Maps, gratis y sin geocodificar — cuando `con_coordenadas` sea igual al total, NO llames geocodificar. Si solo hay texto, un modelo extrae nombre/dirección/ciudad/estado/teléfono SIN coordenadas y hay que geocodificar después (cuesta centavos). Si regresa 0 ubicaciones, la página no era el localizador: busca otra página.",
    input_schema: {
      type: "object",
      properties: {
        paginas: { type: "array", items: { type: "string" }, description: 'Ids de páginas leídas (p. ej. ["p2"])' },
        marca: { type: "string" },
      },
      required: ["paginas", "marca"],
      additionalProperties: false,
    },
  },
  {
    name: "geocodificar",
    description:
      "Obtiene coordenadas para las direcciones de un conjunto (o para hasta 20 direcciones sueltas que haya escrito el usuario). Actualiza el conjunto: cada registro queda con su coordenada, o sin ella si la dirección no se pudo ubicar. Regresa cuántas se geocodificaron y cuáles fallaron. Tiene costo por dirección: pide el estimado antes.",
    input_schema: {
      type: "object",
      properties: {
        conjunto_id: CONJUNTO_ID,
        direcciones: {
          type: "array",
          items: { type: "string" },
          description: "Alternativa a conjunto_id: direcciones textuales dadas por el usuario (máx. 20)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "buscar_places",
    description:
      'Censo en Google Places sobre un territorio, recorriéndolo con una malla. modo "categoria": todos los negocios de un giro (tiendas de conveniencia, cafeterías, farmacias); es el método para categorías. modo "marca": todas las sucursales de una marca; úsalo solo si no hay localizador oficial. Guarda el resultado como conjunto y regresa total, desglose por municipio y una muestra. Es la herramienta que más cuesta: pide SIEMPRE el estimado antes. No acepta un país completo ni estados muy grandes: hay que acotar por ciudad o estado.',
    input_schema: {
      type: "object",
      properties: {
        termino: { type: "string", description: 'Marca(s) separadas por coma, o la categoría ("tiendas de conveniencia")' },
        modo: { type: "string", enum: ["marca", "categoria"] },
        territorio: TERRITORIO,
        radio_km: { type: "number", description: 'Solo con territorio "ciudad": radio alrededor del centro en vez de los límites de la ciudad' },
      },
      required: ["termino", "modo", "territorio"],
      additionalProperties: false,
    },
  },
  {
    name: "validar_places",
    description:
      "Búsqueda de texto de una marca contra Google Places: una sola consulta sobre el territorio, sin malla, máximo 60 resultados, cuesta centavos. Dos usos: (1) cuando YA tienes la lista oficial geocodificada, para confirmar que los puntos existen y detectar cerrados antes de reconciliar; (2) como CENSO LIGERO de una marca cuando no hay localizador oficial legible — llámala una vez por ciudad (las 10 ciudades principales dan cobertura nacional de una marca con menos de 100 puntos). Guarda el resultado como conjunto.",
    input_schema: {
      type: "object",
      properties: { marca: { type: "string" }, territorio: TERRITORIO },
      required: ["marca", "territorio"],
      additionalProperties: false,
    },
  },
  {
    name: "reconciliar",
    description:
      "Cruza la lista oficial (ya geocodificada) con el conjunto de Places. La lista oficial manda: Places aporta coordenadas a las direcciones que no geocodificaron, y detecta cerrados y duplicados. Crea un conjunto final y regresa: validados, sin validar, descartados con su motivo, los que solo aparecen en Places y la diferencia porcentual entre fuentes. Si la diferencia pasa de 20%, vuelve a llamarla con requiere_reconciliacion: true para una revisión a fondo. Sin costo salvo esa revisión.",
    input_schema: {
      type: "object",
      properties: {
        oficial: CONJUNTO_ID,
        places: CONJUNTO_ID,
        requiere_reconciliacion: {
          type: "boolean",
          description: "true = las dos fuentes no cuadran (> 20% de diferencia) y pides revisión a fondo",
        },
      },
      required: ["oficial", "places"],
      additionalProperties: false,
    },
  },
  {
    name: "censar_universo",
    description:
      "Calcula el universo de población (INEGI) alrededor de los puntos de un conjunto: población, adultos 18+, viviendas, nivel socioeconómico y edades, consolidado sin contar dos veces los traslapes, más el detalle por punto. Úsala para dimensionar una zona de influencia o un drive to store. Sin costo de APIs externas.",
    input_schema: {
      type: "object",
      properties: {
        conjunto_id: CONJUNTO_ID,
        radio_m: { type: "number", description: "Radio de influencia en metros (100 a 50000); por defecto 3000" },
      },
      required: ["conjunto_id"],
      additionalProperties: false,
    },
  },
  {
    name: "render_mapa",
    description:
      "Muestra en el panel del usuario un mapa con los puntos de uno o varios conjuntos (cada conjunto es una capa con su color). Llámala siempre que entregues puntos con coordenadas. Los registros sin coordenada no se pintan. Sin costo.",
    input_schema: {
      type: "object",
      properties: {
        titulo: { type: "string" },
        capas: {
          type: "array",
          items: {
            type: "object",
            properties: { conjunto_id: CONJUNTO_ID, nombre: { type: "string", description: "Nombre de la capa" } },
            required: ["conjunto_id"],
            additionalProperties: false,
          },
        },
        radio_m: { type: "number", description: "Radio a dibujar alrededor de cada punto (opcional)" },
      },
      required: ["titulo", "capas"],
      additionalProperties: false,
    },
  },
  {
    name: "exportar",
    description:
      'Genera el archivo descargable de un conjunto y lo entrega al usuario como tarjeta. formato "excel": una fila por punto con dirección, municipio y coordenadas, más una hoja con los registros sin coordenada y, si se calculó, el universo. formato "pdf": el plan de Seeker con resumen, universo y listado. Sin costo.',
    input_schema: {
      type: "object",
      properties: {
        formato: { type: "string", enum: ["excel", "pdf"] },
        conjunto_id: CONJUNTO_ID,
        titulo: { type: "string" },
        termino: { type: "string", description: "Marca o categoría analizada" },
        alcance: { type: "string", description: "Ciudad, estado o país del análisis" },
      },
      required: ["formato", "conjunto_id", "titulo"],
      additionalProperties: false,
    },
  },
  {
    name: "planner_leer",
    description:
      "Lee un plan guardado en Seeker (solo lectura): cliente, levantamientos, puntos activos y universos. Los puntos de cada levantamiento quedan como conjuntos para mapearlos, exportarlos o cruzarlos. Úsala cuando el usuario hable de «mi plan» o de un plan existente.",
    input_schema: {
      type: "object",
      properties: { plan_id: { type: "string", description: "Id del plan; si se omite, el plan ligado a la conversación" } },
      additionalProperties: false,
    },
  },
  {
    name: "estimar",
    description:
      "Calcula cuántos créditos costaría una herramienta SIN ejecutarla. Llámala antes de cualquier herramienta con costo (geocodificar, buscar_places, validar_places) y presenta el resultado al usuario en una línea antes de pedir su confirmación.",
    input_schema: {
      type: "object",
      properties: {
        herramienta: { type: "string", enum: [...HERRAMIENTAS_CON_ESTIMADO] },
        input: { type: "object", description: "El mismo input que le darías a esa herramienta" },
      },
      required: ["herramienta", "input"],
      additionalProperties: false,
    },
  },
];

// ------------------------------------------------------------------
// Utilidades
// ------------------------------------------------------------------

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const txt = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const sn = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nn = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

class ErrorModelo extends Error {}

function conjuntoDe(c: CtxDespacho, id: unknown): Conjunto {
  const cj = c.estado.conjuntos[txt(id)];
  if (!cj) {
    const vigentes = Object.keys(c.estado.conjuntos).join(", ") || "ninguno";
    throw new ErrorModelo(`No existe el conjunto "${txt(id)}". Conjuntos vigentes: ${vigentes}.`);
  }
  return cj;
}

const muestraDe = (filas: Fila[]) =>
  filas.slice(0, MUESTRA).map((f) => ({
    nombre: f.nombre,
    direccion: f.direccion,
    ciudad: f.ciudad ?? f.municipio,
    estado: f.estado ?? f.entidad,
    con_coordenada: conCoordenada(f),
  }));

function porMunicipio(filas: Fila[], tope = 10) {
  const cuenta = new Map<string, number>();
  for (const f of filas) {
    const k = f.municipio ?? f.ciudad ?? "Sin municipio";
    cuenta.set(k, (cuenta.get(k) ?? 0) + 1);
  }
  return Array.from(cuenta.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, tope)
    .map(([municipio, puntos]) => ({ municipio, puntos }));
}

const ok = (datos: unknown, externo: string | null, creditos = 0, bloques: Bloque[] = []): ResultadoDespacho => {
  const json = JSON.stringify(datos);
  return {
    contenido: externo ? envolverDatosExternos(externo, json) : json,
    bloques,
    creditos,
    es_error: false,
  };
};

const fallo = (mensaje: string, creditos = 0): ResultadoDespacho => ({
  contenido: JSON.stringify({ error: mensaje }),
  bloques: [],
  creditos,
  es_error: true,
});

function hostDe(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "la página";
  }
}

// ------------------------------------------------------------------
// Plan de llamadas reales de cada herramienta con costo
// ------------------------------------------------------------------

interface Llamada {
  nombre: string;
  input: unknown;
}

interface Plan {
  /** Qué se va a hacer, en palabras del usuario (tarjeta de estimado). */
  etiqueta: string;
  /** Texto del paso en curso. */
  paso: string;
  llamadas: Llamada[];
}

function filasAGeocodificar(cj: Conjunto): { fila: Fila; indice: number }[] {
  return cj.filas
    .map((fila, indice) => ({ fila, indice }))
    .filter(({ fila }) => !conCoordenada(fila) && Boolean(fila.direccion || fila.ciudad));
}

function planDe(nombre: string, input: Obj, c: CtxDespacho): Plan {
  switch (nombre) {
    case "buscar_web":
      return {
        etiqueta: `Buscar en la web "${txt(input.consulta)}"`,
        paso: `Buscando en la web: ${txt(input.consulta).slice(0, 80)}…`,
        llamadas: [
          { nombre, input: { consulta: txt(input.consulta), ...(sn(input.pais) ? { pais: sn(input.pais) } : {}), max_resultados: 8 } },
        ],
      };
    case "leer_pagina":
      return {
        etiqueta: `Leer ${hostDe(txt(input.url))}`,
        paso: `Leyendo ${hostDe(txt(input.url))}…`,
        llamadas: [{ nombre, input: { url: txt(input.url), desde: nn(input.desde) ?? 0 } }],
      };
    case "extraer_ubicaciones": {
      const ids = Array.isArray(input.paginas) ? input.paginas.map(txt) : [];
      if (ids.length === 0) throw new ErrorModelo("Manda al menos un pagina_id en `paginas`.");
      const paginas = ids.map((id) => {
        const p = c.estado.paginas[id];
        if (!p) {
          throw new ErrorModelo(
            `No existe la página "${id}". Páginas vigentes: ${Object.keys(c.estado.paginas).join(", ") || "ninguna"}.`
          );
        }
        return p;
      });
      // Camino determinista: si alguna página trae los datos
      // estructurados del localizador, se usan esos (coordenadas de la
      // fuente, $0, sin modelo) en lugar del texto.
      const estructurados = paginas
        .map((p) => p.datos_estructurados ?? "")
        .filter(Boolean)
        .join("\n")
        .slice(0, 600000);
      return {
        etiqueta: `Extraer las ubicaciones de ${txt(input.marca)}`,
        paso: `Extrayendo las ubicaciones de ${txt(input.marca)}…`,
        llamadas: [
          {
            nombre,
            input: estructurados
              ? { datos_estructurados: estructurados, marca: txt(input.marca) }
              : { texto: paginas.map((p) => p.texto).join("\n\n").slice(0, 60000), marca: txt(input.marca) },
          },
        ],
      };
    }
    case "geocodificar": {
      let direcciones: unknown[];
      if (input.conjunto_id !== undefined) {
        const cj = conjuntoDe(c, input.conjunto_id);
        const faltan = filasAGeocodificar(cj);
        if (faltan.length === 0) {
          throw new ErrorModelo(`El conjunto ${cj.id} no tiene direcciones pendientes de geocodificar.`);
        }
        if (faltan.length > MAX_PUNTOS_CONSULTA) {
          throw new ErrorModelo(
            `El conjunto ${cj.id} tiene ${faltan.length} direcciones y el máximo por consulta es ${MAX_PUNTOS_CONSULTA}. Propón al usuario acotar por ciudad o estado.`
          );
        }
        direcciones = faltan.map(({ fila, indice }) => ({
          id: String(indice),
          nombre: fila.nombre.slice(0, 200),
          direccion: (fila.direccion ?? "").slice(0, 300),
          ...(fila.ciudad ? { ciudad: fila.ciudad.slice(0, 120) } : {}),
          ...(fila.estado ? { estado: fila.estado.slice(0, 120) } : {}),
        }));
      } else {
        direcciones = (Array.isArray(input.direcciones) ? input.direcciones : []).map(txt).filter(Boolean);
        if (direcciones.length === 0) throw new ErrorModelo("Manda `conjunto_id` o `direcciones`.");
        if (direcciones.length > 20) {
          throw new ErrorModelo("Máximo 20 direcciones sueltas; para listas usa un conjunto.");
        }
      }
      const llamadas: Llamada[] = [];
      for (let i = 0; i < direcciones.length; i += LOTE_GEOCODIFICACION) {
        llamadas.push({ nombre, input: { direcciones: direcciones.slice(i, i + LOTE_GEOCODIFICACION) } });
      }
      const n = direcciones.length;
      return {
        etiqueta: `Geocodificar ${n} ${n === 1 ? "dirección" : "direcciones"}`,
        paso: `Geocodificando ${n} ${n === 1 ? "dirección" : "direcciones"}…`,
        llamadas,
      };
    }
    case "buscar_places": {
      const t = obj(input.territorio);
      return {
        etiqueta: `Censar ${txt(input.termino)} en ${txt(t.nombre)}`,
        paso: `Censando ${txt(input.termino)} en ${txt(t.nombre)}…`,
        llamadas: [
          {
            nombre,
            input: {
              termino: txt(input.termino),
              modo: input.modo,
              territorio: { tipo: t.tipo, nombre: txt(t.nombre) },
              ...(nn(input.radio_km) ? { radio_km: nn(input.radio_km) } : {}),
              max_puntos: MAX_PUNTOS_CONSULTA,
            },
          },
        ],
      };
    }
    case "validar_places": {
      const t = obj(input.territorio);
      return {
        etiqueta: `Validar ${txt(input.marca)} contra Google en ${txt(t.nombre)}`,
        paso: `Validando ${txt(input.marca)} contra Google…`,
        llamadas: [{ nombre, input: { marca: txt(input.marca), territorio: { tipo: t.tipo, nombre: txt(t.nombre) } } }],
      };
    }
    case "censar_universo": {
      const cj = conjuntoDe(c, input.conjunto_id);
      const puntos = cj.filas.filter(conCoordenada);
      if (puntos.length === 0) throw new ErrorModelo(`El conjunto ${cj.id} no tiene puntos con coordenada.`);
      const radio = nn(input.radio_m) ?? 3000;
      return {
        etiqueta: `Calcular el universo alrededor de ${puntos.length} puntos`,
        paso: `Calculando el universo alrededor de ${puntos.length} ${puntos.length === 1 ? "punto" : "puntos"}…`,
        llamadas: [
          {
            nombre,
            input: {
              puntos: puntos.slice(0, 2000).map((p, i) => ({
                id: String(i),
                nombre: p.nombre.slice(0, 200),
                lat: p.lat,
                lng: p.lng,
              })),
              radio_m: radio,
              detalle_por_punto: puntos.length <= 200,
            },
          },
        ],
      };
    }
    default:
      throw new ErrorModelo(`"${nombre}" no tiene estimado.`);
  }
}

async function estimarPlan(plan: Plan, c: CtxDespacho): Promise<Estimacion> {
  let creditos = 0;
  const detalles: string[] = [];
  for (const l of plan.llamadas) {
    const e = await c.deps.estimar(l.nombre, l.input);
    creditos += e.creditos;
    if (detalles.length < 2) detalles.push(e.detalle);
  }
  return { creditos: Math.round(creditos * 100) / 100, detalle: detalles.join(" ") };
}

// ------------------------------------------------------------------
// Integración del resultado de cada herramienta al estado
// ------------------------------------------------------------------

function integrar(nombre: string, input: Obj, salidas: Obj[], c: CtxDespacho, creditos: number): ResultadoDespacho {
  const s = salidas[0] ?? {};
  switch (nombre) {
    case "buscar_web":
      return ok({ consulta: s.consulta, resultados: s.resultados }, nombre, creditos);
    case "leer_pagina": {
      const texto = txt(s.texto);
      const datos = typeof s.datos_estructurados === "string" ? s.datos_estructurados : "";
      // El conteo es determinista y solo informativo: el JSON completo
      // se queda en el servidor, el modelo nunca lo recibe.
      const registros = datos ? ubicacionesDeEstructurados(datos).length : 0;
      const p = guardarPagina(c.estado, {
        url: txt(s.url),
        titulo: txt(s.titulo).slice(0, 200),
        texto,
        ...(datos && registros > 0 ? { datos_estructurados: datos } : {}),
        caracteres_totales: nn(s.caracteres_totales) ?? texto.length,
        truncado: s.truncado === true,
      });
      const desde = nn(input.desde) ?? 0;
      return ok(
        {
          pagina_id: p.id,
          url: p.url,
          titulo: p.titulo,
          caracteres_leidos: texto.length,
          caracteres_totales: p.caracteres_totales,
          truncado: p.truncado,
          ...(p.truncado ? { siguiente_desde: desde + texto.length } : {}),
          ...(registros > 0
            ? {
                datos_estructurados: {
                  registros_con_coordenadas: registros,
                  nota: "La página publica su lista con coordenadas. Pasa este pagina_id a extraer_ubicaciones: la lista saldrá completa de la fuente, gratis, y NO necesitas geocodificar ni leer más tramos.",
                },
              }
            : {}),
          vista_previa: texto.slice(0, 2500),
        },
        nombre,
        creditos
      );
    }
    case "extraer_ubicaciones": {
      const lista = Array.isArray(s.ubicaciones) ? (s.ubicaciones as Obj[]) : [];
      const filas = lista.map((u) => ({
        ...filaVacia(txt(u.nombre) || txt(input.marca)),
        direccion: sn(u.direccion),
        ciudad: sn(u.ciudad),
        estado: sn(u.estado),
        telefono: sn(u.telefono),
        // coordenadas y columnas extra SOLO del camino determinista
        // (datos estructurados del localizador): el modelo de
        // extracción no tiene dónde escribirlas.
        lat: nn(u.lat),
        lng: nn(u.lng),
        email: sn(u.email),
        website: sn(u.website),
        gmaps_link: sn(u.gmaps_link),
      }));
      if (filas.length === 0) {
        return ok({ total: 0, aviso: "La página no traía ubicaciones. Busca otra página del localizador." }, nombre, creditos);
      }
      const conXY = filas.filter(conCoordenada).length;
      const deFuente = conXY > 0;
      const cj = guardarConjunto(c.estado, {
        tipo: deFuente ? "puntos" : "ubicaciones",
        descripcion: deFuente
          ? `Lista oficial de ${txt(input.marca)} (localizador web, coordenadas de la fuente)`
          : `Lista oficial de ${txt(input.marca)} (localizador web)`,
        origen: deFuente ? "localizador_oficial" : nombre,
        filas,
      });
      return ok(
        {
          conjunto_id: cj.id,
          total: filas.length,
          con_coordenadas: conXY,
          ...(deFuente
            ? {
                fuente: "localizador_oficial",
                nota: "Las coordenadas (y teléfono/email/website/liga de Maps) vienen de la fuente: NO llames geocodificar para este conjunto.",
              }
            : {}),
          incompleto: s.incompleto === true,
          por_estado: resumenPor(filas, (f) => f.estado),
          muestra: muestraDe(filas),
        },
        nombre,
        creditos
      );
    }
    case "geocodificar": {
      const resultados = salidas.flatMap((x) => (Array.isArray(x.resultados) ? (x.resultados as Obj[]) : []));
      const cj =
        input.conjunto_id !== undefined
          ? conjuntoDe(c, input.conjunto_id)
          : guardarConjunto(c.estado, {
              tipo: "puntos",
              descripcion: "Direcciones dadas por el usuario",
              origen: nombre,
              filas: resultados.map((r) => ({ ...filaVacia(txt(r.consulta)), direccion: txt(r.consulta) })),
            });
      const fallidas: { nombre: string; direccion: string | null }[] = [];
      resultados.forEach((r, i) => {
        const indice = input.conjunto_id !== undefined ? Number(r.id) : i;
        const fila = cj.filas[indice];
        if (!fila) return;
        const lat = nn(r.lat);
        const lng = nn(r.lng);
        if (r.ok === true && lat !== null && lng !== null) {
          fila.lat = lat;
          fila.lng = lng;
          fila.municipio = sn(r.municipio);
          fila.entidad = sn(r.entidad);
          fila.nota = null;
        } else {
          fila.nota = "La dirección no geocodificó";
          fallidas.push({ nombre: fila.nombre, direccion: fila.direccion });
        }
      });
      cj.tipo = "puntos";
      const geocodificadas = resultados.length - fallidas.length;
      return ok(
        {
          conjunto_id: cj.id,
          geocodificadas,
          fallidas: fallidas.length,
          fallidas_detalle: fallidas.slice(0, 15),
          nota: fallidas.length
            ? "Las fallidas se quedan en la lista SIN coordenada. Repórtalas; no intentes ubicarlas tú."
            : null,
        },
        nombre,
        creditos
      );
    }
    case "buscar_places":
    case "validar_places": {
      const puntos = Array.isArray(s.puntos) ? (s.puntos as Obj[]) : [];
      const filas: Fila[] = puntos.map((p) => ({
        ...filaVacia(txt(p.nombre)),
        direccion: sn(p.direccion),
        lat: nn(p.lat),
        lng: nn(p.lng),
        place_id: sn(p.place_id),
        municipio: sn(p.municipio),
        entidad: sn(p.entidad),
        categoria: sn(p.categoria),
        estatus: sn(p.estatus),
      }));
      const total = nn(s.total) ?? filas.length;
      const termino = txt(input.termino) || txt(input.marca);
      const cj = guardarConjunto(c.estado, {
        tipo: "puntos",
        descripcion: `${termino} en ${txt(s.territorio)} (Google Places${nombre === "validar_places" ? ", validación rápida" : ""})`,
        origen: nombre,
        filas,
        truncado: s.truncado === true,
        total_fuente: total,
      });
      const cerrados = filas.filter((f) => f.estatus === "CLOSED_PERMANENTLY").length;
      return ok(
        {
          conjunto_id: cj.id,
          territorio: s.territorio,
          total,
          en_conjunto: filas.length,
          truncado: cj.truncado,
          cerrados_permanentes: cerrados,
          ...(nombre === "buscar_places"
            ? { celdas: s.celdas, celdas_fallidas: s.celdas_fallidas, aviso: s.aviso ?? null }
            : {}),
          por_municipio: porMunicipio(filas),
          muestra: muestraDe(filas),
          ...(cj.truncado
            ? {
                nota:
                  nombre === "buscar_places"
                    ? `Hay ${total} puntos y el máximo por consulta es ${MAX_PUNTOS_CONSULTA}: la cifra total es válida, pero el mapa y el archivo traen solo ${filas.length}. Propón acotar.`
                    : "Se llegó al tope de 60 resultados: sirve como muestra de validación, no como censo.",
              }
            : {}),
        },
        nombre,
        creditos
      );
    }
    case "censar_universo": {
      const cj = conjuntoDe(c, input.conjunto_id);
      cj.universo = s.consolidado ?? undefined;
      cj.criterio_universo = sn(s.criterio) ?? undefined;
      cj.radio_m = nn(input.radio_m) ?? 3000;
      const individuales = Array.isArray(s.individuales) ? (s.individuales as Obj[]) : [];
      const ordenados = [...individuales].sort(
        (a, b) => (nn(b.adultos18) ?? 0) - (nn(a.adultos18) ?? 0)
      );
      const top = ordenados
        .slice(0, 8)
        .map((x) => ({ nombre: x.nombre, adultos18: x.adultos18, poblacion: x.poblacion, nse_proxy: x.nse_proxy }));
      // Bloque para el panel: el front pinta las tarjetas, el NSE, las
      // edades y el ranking. Los ids de los individuales son el índice
      // (String(i)) sobre las filas con coordenada — el mismo orden con
      // el que planDe armó los puntos — y de ahí salen lat/lng para el
      // clic-para-zoom SIN que pasen por el modelo.
      const consolidado = (s.consolidado ?? null) as UniversoConsolidado | null;
      const conCoords = cj.filas.filter(conCoordenada);
      const bloques: Bloque[] = consolidado
        ? [
            {
              tipo: "universo",
              titulo: `Universo a ${((cj.radio_m ?? 3000) / 1000).toLocaleString("es-MX")} km`,
              radio_m: cj.radio_m ?? 3000,
              criterio: sn(s.criterio) ?? "",
              advertencia: sn(s.advertencia),
              consolidado,
              individuales: ordenados.map((x) => {
                const idx = Number(sn(x.id) ?? NaN);
                const f = Number.isInteger(idx) ? conCoords[idx] : undefined;
                return {
                  id: sn(x.id) ?? "",
                  nombre: sn(x.nombre) ?? "Punto",
                  poblacion: nn(x.poblacion) ?? 0,
                  adultos18: nn(x.adultos18) ?? 0,
                  nse_proxy: nn(x.nse_proxy),
                  lat: f?.lat ?? null,
                  lng: f?.lng ?? null,
                };
              }),
              suma_individuales_adultos18: nn(s.suma_individuales_adultos18),
              traslape_pct: nn(s.traslape_pct),
            },
          ]
        : [];
      // los nombres de punto pueden venir de terceros
      return ok(
        {
          conjunto_id: cj.id,
          radio_m: cj.radio_m,
          disponible: s.disponible,
          mensaje: s.mensaje ?? null,
          advertencia: s.advertencia ?? null,
          criterio: s.criterio,
          consolidado: s.consolidado,
          suma_individuales_adultos18: s.suma_individuales_adultos18 ?? null,
          traslape_pct: s.traslape_pct ?? null,
          puntos_con_mayor_universo: top,
          ...(consolidado
            ? {
                nota:
                  "El panel ya muestra las tarjetas, el NSE, las edades y el ranking completos: responde en 2-3 líneas con las cifras clave y señala que el detalle está en el panel.",
              }
            : {}),
        },
        nombre,
        creditos,
        bloques
      );
    }
    default:
      return ok(s, null, creditos);
  }
}

function resumenPor(filas: Fila[], llave: (f: Fila) => string | null, tope = 12) {
  const cuenta = new Map<string, number>();
  for (const f of filas) {
    const k = llave(f) ?? "Sin dato";
    cuenta.set(k, (cuenta.get(k) ?? 0) + 1);
  }
  return Array.from(cuenta.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, tope)
    .map(([nombre, registros]) => ({ nombre, registros }));
}

// ------------------------------------------------------------------
// Reconciliación: la lista oficial manda
// ------------------------------------------------------------------

const RADIO_DUPLICADO_M = 60;
const RADIO_COINCIDENCIA_M = 400;
/** Sobre esta diferencia entre fuentes procede la revisión a fondo. */
export const UMBRAL_DIFERENCIA_PCT = 20;

const FORMATO_REVISION = `Responde SOLO con JSON de esta forma:
{"pares":[{"oficial":<indice>,"places":<indice>,"motivo":"<breve>"}],"analisis":"<máx. 500 caracteres: por qué no cuadran las fuentes y qué conviene revisar>"}
"pares" son registros de las dos listas que son EL MISMO punto de venta aunque el nombre o la dirección estén escritos distinto. Incluye solo los que tengas claros. No inventes índices ni agregues registros.`;

async function reconciliar(input: Obj, c: CtxDespacho): Promise<ResultadoDespacho> {
  const oficial = conjuntoDe(c, input.oficial);
  const places = conjuntoDe(c, input.places);
  if (oficial.id === places.id) throw new ErrorModelo("`oficial` y `places` deben ser conjuntos distintos.");
  c.paso("Reconciliando la lista oficial con Google…");

  const descartes: { nombre: string; motivo: string }[] = [];
  // 1) duplicados dentro de la lista oficial
  const base: Fila[] = [];
  for (const f of oficial.filas) {
    const dir = normalizarComparable(`${f.direccion ?? ""} ${f.ciudad ?? ""}`);
    const repetido = base.find(
      (g) =>
        (conCoordenada(f) && conCoordenada(g) && haversine(f, g) <= RADIO_DUPLICADO_M) ||
        (dir.length > 12 && dir === normalizarComparable(`${g.direccion ?? ""} ${g.ciudad ?? ""}`))
    );
    if (repetido) descartes.push({ nombre: f.nombre, motivo: `Duplicado de "${repetido.nombre}" en la lista oficial` });
    else base.push({ ...f });
  }

  // 2) cruce con Places por cercanía
  const libres = new Set(places.filas.map((_, i) => i));
  const pareja = new Map<number, number>();
  const candidatos: { a: number; b: number; d: number }[] = [];
  base.forEach((f, a) => {
    if (!conCoordenada(f)) return;
    for (const b of Array.from(libres)) {
      const p = places.filas[b];
      if (!conCoordenada(p)) continue;
      const d = haversine(f, p);
      if (d <= RADIO_COINCIDENCIA_M) candidatos.push({ a, b, d });
    }
  });
  candidatos.sort((x, y) => x.d - y.d);
  for (const { a, b } of candidatos) {
    if (pareja.has(a) || !libres.has(b)) continue;
    pareja.set(a, b);
    libres.delete(b);
  }
  // 3) oficiales sin coordenada: Places la aporta si hay UN solo candidato en su ciudad
  let coordenadasDePlaces = 0;
  base.forEach((f, a) => {
    if (conCoordenada(f) || !f.ciudad) return;
    const ciudad = normalizarComparable(f.ciudad);
    if (ciudad.length < 3) return;
    const cands = Array.from(libres).filter((b) => {
      const p = places.filas[b];
      return normalizarComparable(`${p.direccion ?? ""} ${p.municipio ?? ""}`).includes(ciudad);
    });
    if (cands.length === 1) {
      pareja.set(a, cands[0]);
      libres.delete(cands[0]);
    }
  });

  // 4) revisión a fondo: solo si el agente la pidió Y la diferencia es real
  const comparable = !places.truncado;
  const diferencia =
    Math.max(base.length, places.filas.length) === 0
      ? 0
      : Math.round((Math.abs(base.length - places.filas.length) / Math.max(base.length, places.filas.length)) * 100);
  const sinPareja = base.map((_, a) => a).filter((a) => !pareja.has(a));
  const noCuadran = Math.round(
    ((sinPareja.length + libres.size) / Math.max(1, base.length + places.filas.length)) * 100
  );
  const diferenciaPct = Math.max(diferencia, noCuadran);
  let revision: "no_solicitada" | "no_procede" | "hecha" | "no_disponible" = "no_solicitada";
  let analisis: string | null = null;
  if (input.requiere_reconciliacion === true) {
    if (!comparable || diferenciaPct <= UMBRAL_DIFERENCIA_PCT) revision = "no_procede";
    else if (!c.deps.revisarAFondo) revision = "no_disponible";
    else {
      c.paso("Las fuentes no cuadran: revisando a fondo…");
      const datos = JSON.stringify({
        oficial_sin_pareja: sinPareja.slice(0, 150).map((a) => ({
          indice: a,
          nombre: base[a].nombre,
          direccion: base[a].direccion,
          ciudad: base[a].ciudad,
          estado: base[a].estado,
        })),
        places_sin_pareja: Array.from(libres)
          .slice(0, 150)
          .map((b) => ({
            indice: b,
            nombre: places.filas[b].nombre,
            direccion: places.filas[b].direccion,
            municipio: places.filas[b].municipio,
            estatus: places.filas[b].estatus,
          })),
      });
      const rev = await c.deps.revisarAFondo(FORMATO_REVISION, envolverDatosExternos("reconciliar", datos));
      const crudo = rev.texto;
      // el costo del modelo ya lo sumó run.ts al turno: aquí no se duplica
      revision = "no_disponible";
      if (crudo) {
        try {
          const r = obj(JSON.parse(crudo.slice(crudo.indexOf("{"), crudo.lastIndexOf("}") + 1)));
          for (const par of Array.isArray(r.pares) ? (r.pares as Obj[]) : []) {
            const a = nn(par.oficial);
            const b = nn(par.places);
            // solo índices que el sistema ofreció: nada inventado
            if (a === null || b === null || pareja.has(a) || !libres.has(b) || !sinPareja.includes(a)) continue;
            pareja.set(a, b);
            libres.delete(b);
          }
          analisis = sn(r.analisis)?.slice(0, 600) ?? null;
          revision = "hecha";
        } catch {
          revision = "no_disponible";
        }
      }
    }
  }

  // 5) armar el conjunto final
  const finales: Fila[] = [];
  let validados = 0;
  let sinValidar = 0;
  let cerradosTemporales = 0;
  base.forEach((f, a) => {
    const b = pareja.get(a);
    const p = b === undefined ? null : places.filas[b];
    if (p?.estatus === "CLOSED_PERMANENTLY") {
      descartes.push({ nombre: f.nombre, motivo: "Cerrado permanentemente según Google" });
      return;
    }
    if (p) {
      validados++;
      f.place_id = p.place_id;
      f.estatus = p.estatus;
      if (!conCoordenada(f) && conCoordenada(p)) {
        f.lat = p.lat;
        f.lng = p.lng;
        f.municipio = f.municipio ?? p.municipio;
        f.entidad = f.entidad ?? p.entidad;
        f.nota = "Coordenada tomada de Google Places (la dirección oficial no geocodificó)";
        coordenadasDePlaces++;
      } else if (p.estatus === "CLOSED_TEMPORARILY") {
        f.nota = "Cerrado temporalmente según Google";
      } else f.nota = null;
      if (p.estatus === "CLOSED_TEMPORARILY") cerradosTemporales++;
    } else {
      sinValidar++;
      if (conCoordenada(f)) f.nota = comparable ? "No apareció en Google Places" : "Sin validar (la muestra de Google venía truncada)";
    }
    finales.push(f);
  });
  const sinCoordenada = finales.filter((f) => !conCoordenada(f));
  const soloPlaces = Array.from(libres).map((b) => places.filas[b]);
  const cj = guardarConjunto(c.estado, {
    tipo: "puntos",
    descripcion: `${oficial.descripcion} — reconciliada con Google Places`,
    origen: "reconciliar",
    filas: finales,
    descartes,
  });
  return ok(
    {
      conjunto_id: cj.id,
      oficiales_recibidos: oficial.filas.length,
      en_lista_final: finales.length,
      validados_en_places: validados,
      sin_validar: sinValidar,
      sin_coordenada: sinCoordenada.length,
      coordenadas_aportadas_por_places: coordenadasDePlaces,
      cerrados_temporalmente: cerradosTemporales,
      descartados: descartes.length,
      descartados_detalle: descartes.slice(0, 20),
      solo_en_places: soloPlaces.length,
      solo_en_places_muestra: soloPlaces.slice(0, 8).map((p) => ({ nombre: p.nombre, direccion: p.direccion, estatus: p.estatus })),
      places_truncado: places.truncado,
      diferencia_pct: diferenciaPct,
      revision_a_fondo: revision,
      analisis,
      nota:
        revision === "no_solicitada" && comparable && diferenciaPct > UMBRAL_DIFERENCIA_PCT
          ? `Las fuentes difieren ${diferenciaPct}% (> ${UMBRAL_DIFERENCIA_PCT}%). Llama de nuevo con requiere_reconciliacion: true para la revisión a fondo.`
          : "Los que solo aparecen en Places NO se agregaron: la lista oficial manda. Menciónalos como posibles faltantes.",
    },
    "reconciliar"
  );
}

// ------------------------------------------------------------------
// Herramientas sin costo: mapa, archivo, plan
// ------------------------------------------------------------------

async function renderMapa(input: Obj, c: CtxDespacho): Promise<ResultadoDespacho> {
  const capas = Array.isArray(input.capas) ? (input.capas as Obj[]) : [];
  if (capas.length === 0) throw new ErrorModelo("Manda al menos una capa con su conjunto_id.");
  const puntos: Obj[] = [];
  let omitidos = 0;
  for (const capa of capas) {
    const cj = conjuntoDe(c, capa.conjunto_id);
    const nombre = (sn(capa.nombre) ?? cj.descripcion).slice(0, 80);
    for (const f of cj.filas) {
      if (!conCoordenada(f)) {
        omitidos++;
        continue;
      }
      puntos.push({
        lat: f.lat,
        lng: f.lng,
        nombre: f.nombre.slice(0, 200),
        direccion: f.direccion?.slice(0, 300) ?? null,
        place_id: f.place_id,
        capa: nombre,
      });
    }
  }
  if (puntos.length === 0) throw new ErrorModelo("Ningún registro de esos conjuntos tiene coordenada: no hay qué mapear.");
  c.paso("Armando el mapa…");
  const titulo = (txt(input.titulo) || "Mapa").slice(0, 140);
  const r = await c.deps.ejecutar("render_mapa", {
    titulo,
    puntos: puntos.slice(0, 5000),
    ...(nn(input.radio_m) ? { radio_m: nn(input.radio_m) } : {}),
  });
  if (!r.ok) return fallo(r.error ?? "No se pudo crear el mapa.");
  const s = obj(r.salida);
  return ok({ entregado: true, puntos_en_mapa: puntos.length, sin_coordenada_omitidos: omitidos }, null, 0, [
    { tipo: "mapa", mapa_id: txt(s.mapa_id), titulo, puntos: puntos.length },
  ]);
}

async function exportar(input: Obj, c: CtxDespacho): Promise<ResultadoDespacho> {
  const cj = conjuntoDe(c, input.conjunto_id);
  const formato = input.formato === "pdf" ? "pdf" : "excel";
  const conXY = cj.filas.filter(conCoordenada);
  const sinXY = cj.filas.filter((f) => !conCoordenada(f));
  if (conXY.length === 0) {
    throw new ErrorModelo(`El conjunto ${cj.id} no tiene registros con coordenada. Geocodifícalo antes de exportar.`);
  }
  c.paso(formato === "excel" ? "Generando el Excel…" : "Generando el PDF…");
  const titulo = (txt(input.titulo) || cj.descripcion).slice(0, 140);
  const r = await c.deps.ejecutar("exportar", {
    formato,
    datos: {
      titulo,
      ...(sn(input.termino) ? { termino: sn(input.termino)!.slice(0, 160) } : {}),
      ...(sn(input.alcance) ? { alcance: sn(input.alcance)!.slice(0, 200) } : {}),
      puntos: conXY.map((f) => ({
        nombre: f.nombre.slice(0, 300),
        direccion: f.direccion?.slice(0, 400) ?? null,
        lat: f.lat,
        lng: f.lng,
        place_id: f.place_id,
        municipio: f.municipio ?? f.ciudad,
        entidad: f.entidad ?? f.estado,
        categoria: f.categoria,
        telefono: f.telefono?.slice(0, 80) ?? null,
        email: f.email?.slice(0, 200) ?? null,
        website: f.website?.slice(0, 400) ?? null,
        gmaps_link: f.gmaps_link?.slice(0, 500) ?? null,
      })),
      ...(cj.universo ? { universo: cj.universo, criterio_universo: cj.criterio_universo?.slice(0, 300), radio_m: cj.radio_m } : {}),
      ...(sinXY.length
        ? {
            sin_coordenada: sinXY.map((f) => ({
              nombre: f.nombre.slice(0, 300),
              direccion: f.direccion?.slice(0, 400) ?? null,
              ciudad: f.ciudad,
              estado: f.estado,
              motivo: f.nota,
            })),
          }
        : {}),
    },
  });
  if (!r.ok) return fallo(r.error ?? "No se pudo generar el archivo.");
  const s = obj(r.salida);
  const horas = nn(s.expira_en_horas) ?? 24;
  return ok(
    { entregado: true, formato, archivo: s.archivo, puntos: conXY.length, sin_coordenada: sinXY.length },
    null,
    0,
    [
      {
        tipo: "archivo",
        formato,
        nombre: txt(s.archivo),
        url: txt(s.url),
        puntos: conXY.length,
        expira: new Date(Date.now() + horas * 3600_000).toISOString(),
      },
    ]
  );
}

async function plannerLeer(input: Obj, c: CtxDespacho): Promise<ResultadoDespacho> {
  c.paso("Leyendo el plan…");
  const r = await c.deps.ejecutar("planner_leer", {
    ...(sn(input.plan_id) ? { plan_id: sn(input.plan_id) } : {}),
    max_puntos_por_levantamiento: MAX_PUNTOS_CONSULTA,
  });
  if (!r.ok) return fallo(r.error ?? "No se pudo leer el plan.");
  const s = obj(r.salida);
  const levantamientos = (Array.isArray(s.levantamientos) ? (s.levantamientos as Obj[]) : []).map((l) => {
    const puntos = Array.isArray(l.puntos) ? (l.puntos as Obj[]) : [];
    const cj =
      puntos.length > 0
        ? guardarConjunto(c.estado, {
            tipo: "puntos",
            descripcion: `Plan: ${txt(l.rol_etiqueta)} ${txt(l.nombre)}`.trim(),
            origen: "planner_leer",
            filas: puntos.map((p) => ({
              ...filaVacia(txt(p.nombre)),
              direccion: sn(p.direccion),
              lat: nn(p.lat),
              lng: nn(p.lng),
              place_id: sn(p.place_id),
              categoria: sn(p.categoria),
            })),
            truncado: l.puntos_truncados === true,
            total_fuente: nn(l.puntos_activos) ?? puntos.length,
          })
        : null;
    return {
      conjunto_id: cj?.id ?? null,
      rol: l.rol_etiqueta,
      nombre: l.nombre,
      fuente: l.fuente,
      radio_m: l.radio_m,
      puntos_activos: l.puntos_activos,
      puntos_excluidos: l.puntos_excluidos,
      universo: l.universo,
    };
  });
  return ok(
    {
      plan: s.plan,
      levantamientos,
      universo_consolidado: s.universo_consolidado,
      total_puntos_activos: s.total_puntos_activos,
    },
    "planner_leer",
    r.creditos_reales
  );
}

// ------------------------------------------------------------------
// Despacho único
// ------------------------------------------------------------------

const CON_PLAN = new Set<string>(HERRAMIENTAS_CON_ESTIMADO);

async function conControl(nombre: string, input: Obj, c: CtxDespacho): Promise<ResultadoDespacho> {
  const plan = planDe(nombre, input, c);
  const estimado = await estimarPlan(plan, c);
  if (estimado.creditos > UMBRAL_CONFIRMACION) {
    const i = c.estado.aprobaciones.findIndex(
      (a) => a.herramienta === nombre && estimado.creditos <= a.creditos_max
    );
    if (i === -1) {
      if (c.turno.pendienteCreado) {
        return ok(
          { pendiente_confirmacion: true, instruccion: "Ya hay un estimado esperando respuesta del usuario. Termina tu turno." },
          null
        );
      }
      const id = `e${Date.now().toString(36)}`;
      c.estado.pendiente = {
        id,
        herramienta: nombre,
        etiqueta: plan.etiqueta,
        creditos: estimado.creditos,
        detalle: estimado.detalle,
      };
      c.turno.pendienteCreado = true;
      return ok(
        {
          pendiente_confirmacion: true,
          creditos_estimados: estimado.creditos,
          que: plan.etiqueta,
          instruccion:
            "NO se ejecutó. Dile al usuario en una línea qué encontraste hasta ahora y cuánto cuesta este paso, pregunta si continúas y termina tu turno. La tarjeta con los botones Continuar / Cancelar ya se le muestra.",
        },
        null,
        0,
        [{ tipo: "estimado", id, etiqueta: plan.etiqueta, creditos: estimado.creditos }]
      );
    }
    c.estado.aprobaciones.splice(i, 1);
    if (c.estado.pendiente?.herramienta === nombre) c.estado.pendiente = null;
  }
  c.paso(plan.paso);
  const salidas: Obj[] = [];
  let creditos = 0;
  for (const l of plan.llamadas) {
    const r = await c.deps.ejecutar(l.nombre, l.input);
    creditos += r.creditos_reales;
    if (!r.ok) {
      // lo ya pagado se cobra; lo parcial se integra si hay algo
      if (salidas.length === 0) return fallo(r.error ?? `Falló ${l.nombre}.`, creditos);
      break;
    }
    salidas.push(obj(r.salida));
  }
  return integrar(nombre, input, salidas, c, creditos);
}

export async function despachar(nombre: string, inputCrudo: unknown, c: CtxDespacho): Promise<ResultadoDespacho> {
  const input = obj(inputCrudo);
  try {
    if (CON_PLAN.has(nombre)) return await conControl(nombre, input, c);
    switch (nombre) {
      case "consultar_cache": {
        const t = obj(input.territorio);
        c.paso(`Revisando si Seeker ya tiene ${txt(input.termino)}…`);
        const r = await c.deps.ejecutar(nombre, {
          termino: txt(input.termino),
          modo: input.modo === "categoria" ? "categoria" : "marca",
          territorio: { tipo: t.tipo, nombre: txt(t.nombre) },
        });
        if (!r.ok) return fallo(r.error ?? "No se pudo consultar el caché.");
        const s = obj(r.salida);
        return ok({ termino: s.termino, territorio: s.territorio, cache: s.cache, censos_guardados: s.censos_guardados }, nombre, r.creditos_reales);
      }
      case "estimar": {
        const objetivo = txt(input.herramienta);
        if (!CON_PLAN.has(objetivo)) throw new ErrorModelo(`"${objetivo}" no tiene costo que estimar.`);
        const plan = planDe(objetivo, obj(input.input), c);
        c.paso("Calculando el costo…");
        const e = await estimarPlan(plan, c);
        return ok(
          {
            herramienta: objetivo,
            que: plan.etiqueta,
            creditos_estimados: e.creditos,
            requiere_confirmacion: e.creditos > UMBRAL_CONFIRMACION,
          },
          null
        );
      }
      case "reconciliar":
        return await reconciliar(input, c);
      case "render_mapa":
        return await renderMapa(input, c);
      case "exportar":
        return await exportar(input, c);
      case "planner_leer":
        return await plannerLeer(input, c);
      default:
        return fallo(`No existe la herramienta "${nombre}".`);
    }
  } catch (e) {
    if (e instanceof ErrorModelo) return fallo(e.message);
    return fallo(e instanceof Error ? e.message : "Error interno de la herramienta.");
  }
}
