// ESTADO de una conversación del agente (agent_conversations.estado).
// Las listas viven AQUÍ, en el servidor, como "conjuntos": el modelo
// solo ve su id, el total y una muestra, y las herramientas siguientes
// reciben el id. Así el modelo nunca reescribe una lista ni tiene
// dónde escribir una coordenada.

export interface Fila {
  nombre: string;
  direccion: string | null;
  ciudad: string | null;
  estado: string | null;
  telefono: string | null;
  /** SOLO de geocodificar / Places. null = sin coordenada. */
  lat: number | null;
  lng: number | null;
  place_id: string | null;
  municipio: string | null;
  entidad: string | null;
  categoria: string | null;
  estatus: string | null;
  /** Observación del sistema ("no geocodificó", "sin validar"…). */
  nota: string | null;
  /** Columnas extra del localizador oficial (cuando las publica). */
  email?: string | null;
  website?: string | null;
  gmaps_link?: string | null;
}

export interface Conjunto {
  id: string;
  /** ubicaciones = lista de direcciones; puntos = con coordenadas. */
  tipo: "ubicaciones" | "puntos";
  descripcion: string;
  /** Herramienta que lo creó. */
  origen: string;
  filas: Fila[];
  /** La fuente tenía más registros de los que se guardaron. */
  truncado: boolean;
  /** Total que reportó la fuente (puede ser > filas.length). */
  total_fuente: number;
  descartes: { nombre: string; motivo: string }[];
  /** Universo consolidado (censar_universo) para exportarlo. */
  universo?: unknown;
  criterio_universo?: string;
  radio_m?: number;
}

export interface Pagina {
  id: string;
  url: string;
  titulo: string;
  texto: string;
  /** JSON embebido del localizador (listas con coordenadas), tal como
   * lo regresó leer_pagina. Vacío o ausente = la página no traía. */
  datos_estructurados?: string;
  caracteres_totales: number;
  truncado: boolean;
}

export interface Pendiente {
  id: string;
  /** Herramienta (nombre que ve el modelo) que quedó en espera. */
  herramienta: string;
  etiqueta: string;
  creditos: number;
  detalle: string;
}

export interface Aprobacion {
  herramienta: string;
  creditos_max: number;
}

export interface EstadoConversacion {
  seq: number;
  conjuntos: Record<string, Conjunto>;
  paginas: Record<string, Pagina>;
  pendiente: Pendiente | null;
  aprobaciones: Aprobacion[];
}

export const MAX_CONJUNTOS = 12;
export const MAX_PAGINAS = 4;

export function estadoVacio(): EstadoConversacion {
  return { seq: 0, conjuntos: {}, paginas: {}, pendiente: null, aprobaciones: [] };
}

/** Normaliza lo que venga de la base (jsonb) a un estado válido. */
export function estadoDe(valor: unknown): EstadoConversacion {
  const v = (valor ?? {}) as Partial<EstadoConversacion>;
  return {
    seq: Number.isFinite(v.seq) ? Number(v.seq) : 0,
    conjuntos: v.conjuntos && typeof v.conjuntos === "object" ? v.conjuntos : {},
    paginas: v.paginas && typeof v.paginas === "object" ? v.paginas : {},
    pendiente: v.pendiente ?? null,
    aprobaciones: Array.isArray(v.aprobaciones) ? v.aprobaciones : [],
  };
}

export function filaVacia(nombre: string): Fila {
  return {
    nombre,
    direccion: null,
    ciudad: null,
    estado: null,
    telefono: null,
    lat: null,
    lng: null,
    place_id: null,
    municipio: null,
    entidad: null,
    categoria: null,
    estatus: null,
    nota: null,
    email: null,
    website: null,
    gmaps_link: null,
  };
}

/** Borra los más viejos cuando se pasa del tope (los ids son c1, c2…). */
function podar<T>(mapa: Record<string, T>, tope: number): void {
  const ids = Object.keys(mapa).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  for (const id of ids.slice(0, Math.max(0, ids.length - tope))) delete mapa[id];
}

export function guardarConjunto(
  e: EstadoConversacion,
  datos: Omit<Conjunto, "id" | "descartes" | "truncado" | "total_fuente"> &
    Partial<Pick<Conjunto, "descartes" | "truncado" | "total_fuente">>
): Conjunto {
  e.seq += 1;
  const c: Conjunto = {
    descartes: [],
    truncado: false,
    total_fuente: datos.filas.length,
    ...datos,
    id: `c${e.seq}`,
  };
  e.conjuntos[c.id] = c;
  podar(e.conjuntos, MAX_CONJUNTOS);
  return c;
}

export function guardarPagina(e: EstadoConversacion, datos: Omit<Pagina, "id">): Pagina {
  e.seq += 1;
  const p: Pagina = { ...datos, id: `p${e.seq}` };
  e.paginas[p.id] = p;
  podar(e.paginas, MAX_PAGINAS);
  return p;
}

export const conCoordenada = (f: Fila): f is Fila & { lat: number; lng: number } =>
  typeof f.lat === "number" && typeof f.lng === "number";

/** Bloque que el modelo recibe al inicio del turno. Lo escribe el
 * sistema; los textos de terceros (nombres de conjuntos) van acotados. */
export function resumenDeEstado(e: EstadoConversacion): string {
  const lineas: string[] = [];
  const conjuntos = Object.values(e.conjuntos);
  if (conjuntos.length === 0) lineas.push("Conjuntos: ninguno todavía.");
  else {
    lineas.push("Conjuntos vigentes:");
    for (const c of conjuntos) {
      const conXY = c.filas.filter(conCoordenada).length;
      lineas.push(
        `- ${c.id} · ${c.tipo} · ${c.filas.length} registros (${conXY} con coordenada) · origen ${c.origen} · ${c.descripcion.slice(0, 120)}${c.truncado ? " · TRUNCADO" : ""}${c.universo ? " · con universo calculado" : ""}`
      );
    }
  }
  const paginas = Object.values(e.paginas);
  if (paginas.length > 0) {
    lineas.push("Páginas leídas:");
    for (const p of paginas) {
      lineas.push(
        `- ${p.id} · ${p.url.slice(0, 160)} · ${p.texto.length} caracteres${p.datos_estructurados ? " · CON datos estructurados (lista con coordenadas de la fuente)" : ""}`
      );
    }
  }
  if (e.pendiente) {
    lineas.push(
      `Pendiente de confirmación del usuario: ${e.pendiente.herramienta} (${e.pendiente.etiqueta}) ≈ ${e.pendiente.creditos} créditos. No la ejecutes hasta que confirme.`
    );
  }
  for (const a of e.aprobaciones) {
    lineas.push(
      `APROBADO por el usuario: ${a.herramienta} hasta ${a.creditos_max} créditos. Ejecútala ahora, sin volver a preguntar.`
    );
  }
  return `<estado_conversacion>\n${lineas.join("\n")}\n</estado_conversacion>`;
}
