// DATOS ESTRUCTURADOS embebidos en una página web (estado SSR de un
// localizador) y su conversión DETERMINISTA a ubicaciones con
// coordenadas. Módulo PURO: lo importan la herramienta leer_pagina
// (servidor), el adaptador del modelo y las evaluaciones sin red, así
// que aquí no va ningún import de servidor (ni "server-only").
//
// Muchos localizadores (Quasar/Vue, Nuxt, Next) sirven su lista como
// estado SSR: un objeto JSON grande INLINE en el HTML (no siempre en
// un <script id=...>), p. ej. {"Dealerships":{"items":[{...,"latitude":...}]}}.
// Se detecta por CONTENIDO, nunca por el nombre de la clave: se buscan
// claves de coordenadas en el HTML crudo y se hace brace-matching
// (consciente de strings) hacia afuera hasta el bloque JSON parseable
// más grande; de él se extraen SOLO los arrays con ubicaciones,
// compactos — no todo el estado de la página.
//
// Las coordenadas que salen de aquí son de la FUENTE (el localizador
// oficial de la marca): nunca las escribe un modelo. Por eso este es
// el único camino, además de geocodificar y Places, por el que una
// coordenada entra a un conjunto.

// ---- extracción del JSON embebido (brace-matching) -----------------

const CLAVE_COORD = /"(latitude|longitude|latitud|longitud|lat|lng|lon)"\s*:/gi;
const RE_LAT = /"(lat|latitude|latitud)"\s*:/i;
const RE_LNG = /"(lng|lon|long|longitude|longitud)"\s*:/i;
const MAX_BLOQUE_SSR = 1_500_000;
const MAX_SALIDA_SSR = 200_000;
/** Un array cuenta como lista de ubicaciones con ≥ 5 elementos que
 * traen claves de coordenadas (latitude/lat y longitude/lng). */
const MIN_ELEMENTOS = 5;

/** Posición del cierre que balancea el `{` o `[` en `ini`, respetando
 * strings JSON (comillas y escapes), o -1. */
function cierreDe(s: string, ini: number): number {
  const tope = Math.min(s.length, ini + MAX_BLOQUE_SSR);
  let prof = 0;
  let enCadena = false;
  for (let i = ini; i < tope; i++) {
    const ch = s[i];
    if (enCadena) {
      if (ch === "\\") i++;
      else if (ch === '"') enCadena = false;
      continue;
    }
    if (ch === '"') enCadena = true;
    else if (ch === "{" || ch === "[") prof++;
    else if (ch === "}" || ch === "]") {
      prof--;
      if (prof === 0) return i;
    }
  }
  return -1;
}

/** El bloque JSON parseable MÁS GRANDE que contiene la posición dada:
 * desde el hit se camina hacia atrás probando cada apertura `{`/`[`. */
function bloqueJsonAlrededor(s: string, pos: number): { ini: number; fin: number; valor: unknown } | null {
  let mejor: { ini: number; fin: number; valor: unknown } | null = null;
  let intentos = 0;
  for (let i = pos; i >= 0 && intentos < 80; i--) {
    const ch = s[i];
    if (ch !== "{" && ch !== "[") continue;
    intentos++;
    const fin = cierreDe(s, i);
    if (fin === -1 || fin < pos) continue;
    const crudo = s.slice(i, fin + 1);
    try {
      mejor = { ini: i, fin, valor: JSON.parse(crudo) };
      // sigue hacia atrás: puede haber un contenedor aún mayor
    } catch {
      /* no era JSON desde aquí: probar la apertura anterior */
    }
  }
  return mejor;
}

/** Arrays de ≥ MIN_ELEMENTOS objetos cuyo JSON trae lat Y lng (en
 * cualquier nivel del objeto: {location:{lat,lng}} también cuenta). */
function arraysConCoordenadas(v: unknown, encontrados: unknown[]): void {
  if (Array.isArray(v)) {
    let conCoord = 0;
    for (const x of v) {
      if (x && typeof x === "object") {
        const s = JSON.stringify(x);
        if (RE_LAT.test(s) && RE_LNG.test(s)) conCoord++;
      }
    }
    if (conCoord >= MIN_ELEMENTOS) {
      encontrados.push(v);
      return; // no bajar más: el array completo ya se llevó
    }
    for (const x of v) arraysConCoordenadas(x, encontrados);
    return;
  }
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) arraysConCoordenadas(x, encontrados);
  }
}

/** JSON embebido en el HTML crudo con listas de coordenadas (una lista
 * por línea, compactas), o "" si no hay. */
export function jsonEmbebidoConCoordenadas(html: string): string {
  const hits: number[] = [];
  CLAVE_COORD.lastIndex = 0;
  for (let m = CLAVE_COORD.exec(html); m && hits.length < 400; m = CLAVE_COORD.exec(html)) {
    hits.push(m.index);
  }
  if (hits.length < 3) return "";
  const piezas: string[] = [];
  let total = 0;
  let cubiertoHasta = -1;
  for (const hit of hits) {
    if (hit <= cubiertoHasta) continue;
    const bloque = bloqueJsonAlrededor(html, hit);
    if (!bloque) continue;
    cubiertoHasta = bloque.fin;
    const listas: unknown[] = [];
    arraysConCoordenadas(bloque.valor, listas);
    for (const lista of listas) {
      const s = JSON.stringify(lista);
      if (total + s.length > MAX_SALIDA_SSR) {
        piezas.push(`${s.slice(0, Math.max(0, MAX_SALIDA_SSR - total))}…[truncado]`);
        return piezas.join("\n");
      }
      piezas.push(s);
      total += s.length;
    }
  }
  return piezas.join("\n");
}

// ---- conversión determinista a ubicaciones -------------------------

export interface UbicacionEstructurada {
  nombre: string;
  direccion: string | null;
  ciudad: string | null;
  estado: string | null;
  telefono: string | null;
  email: string | null;
  website: string | null;
  gmaps_link: string | null;
  /** Coordenadas DE LA FUENTE (el JSON del localizador). */
  lat: number;
  lng: number;
}

type Obj = Record<string, unknown>;
const esObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Alias de claves, ya normalizados (minúsculas, solo a-z0-9). */
const LLAVES: Record<string, readonly string[]> = {
  lat: ["lat", "latitude", "latitud"],
  lng: ["lng", "lon", "long", "longitude", "longitud"],
  nombre: ["name", "nombre", "title", "titulo", "dealername", "storename", "nombrecomercial", "sucursal", "agencia"],
  direccion: ["address", "direccion", "domicilio", "addressline1", "address1", "street", "calle", "fulladdress"],
  cp: ["zipcode", "zip", "cp", "postalcode", "codigopostal"],
  ciudad: ["city", "ciudad", "municipality", "municipio", "town", "locality", "localidad"],
  estado: ["state", "estado", "province", "provincia", "region", "entidad"],
  telefono: ["salesphone", "phone", "telefono", "telephone", "tel", "phonenumber", "whatsapp", "whatsappphone"],
  email: ["email", "correo", "mail", "salesemail"],
  website: ["website", "web", "sitio", "sitioweb", "site", "url"],
  gmaps: ["gmapslink", "googlemapslink", "gmaps", "googlemaps", "mapsurl", "mapslink", "googlemapsurl", "linkmaps"],
  /** Contenedores donde la coordenada puede venir anidada un nivel. */
  anidados: ["location", "position", "geo", "coordinates", "coords", "coordenadas", "latlng", "geometry", "ubicacion"],
};

const normalizar = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, "");

function campo(o: Obj, llaves: readonly string[]): unknown {
  for (const [k, v] of Object.entries(o)) {
    if (llaves.includes(normalizar(k))) return v;
  }
  return undefined;
}

function numero(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d{1,3}(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
}

function textoDe(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/** Coordenada del objeto: directa, o anidada un nivel ({location:{lat,lng}}). */
function coordDe(o: Obj): { lat: number; lng: number } | null {
  const intentar = (x: Obj): { lat: number; lng: number } | null => {
    const lat = numero(campo(x, LLAVES.lat));
    const lng = numero(campo(x, LLAVES.lng));
    if (lat === null || lng === null) return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (lat === 0 && lng === 0) return null; // "isla nula": placeholder, no coordenada
    return { lat, lng };
  };
  const directa = intentar(o);
  if (directa) return directa;
  for (const [k, v] of Object.entries(o)) {
    if (esObj(v) && LLAVES.anidados.includes(normalizar(k))) {
      const anidada = intentar(v);
      if (anidada) return anidada;
    }
  }
  return null;
}

/** Convierte el string de jsonEmbebidoConCoordenadas (o cualquier JSON
 * con listas de ubicaciones, una por línea) en ubicaciones con
 * coordenadas, de forma DETERMINISTA: sin modelo y sin geocodificar.
 * Las agrupaciones tipo {name: "Aguascalientes", items: [...]} bajan
 * el nombre del grupo como estado de sus hijas cuando falta. */
export function ubicacionesDeEstructurados(datos: string, limite = 1000): UbicacionEstructurada[] {
  const encontradas: UbicacionEstructurada[] = [];
  const vistas = new Set<string>();
  const valores: unknown[] = [];
  for (const parte of String(datos ?? "").split("\n")) {
    const p = parte.trim();
    if (!p) continue;
    try {
      valores.push(JSON.parse(p));
    } catch {
      /* pieza truncada o no-JSON: se ignora */
    }
  }
  const visitar = (v: unknown, contexto: string | null): void => {
    if (encontradas.length >= limite) return;
    if (Array.isArray(v)) {
      for (const x of v) visitar(x, contexto);
      return;
    }
    if (!esObj(v)) return;
    const coord = coordDe(v);
    if (coord) {
      const direccion = textoDe(campo(v, LLAVES.direccion));
      const nombre = textoDe(campo(v, LLAVES.nombre)) ?? direccion ?? `Ubicación ${encontradas.length + 1}`;
      const llave = `${nombre.toLowerCase()}|${coord.lat.toFixed(5)}|${coord.lng.toFixed(5)}`;
      if (vistas.has(llave)) return;
      vistas.add(llave);
      const cp = textoDe(campo(v, LLAVES.cp));
      encontradas.push({
        nombre,
        direccion: direccion ? (cp && !direccion.includes(cp) ? `${direccion}, C.P. ${cp}` : direccion) : null,
        ciudad: textoDe(campo(v, LLAVES.ciudad)),
        estado: textoDe(campo(v, LLAVES.estado)) ?? contexto,
        telefono: textoDe(campo(v, LLAVES.telefono)),
        email: textoDe(campo(v, LLAVES.email)),
        website: textoDe(campo(v, LLAVES.website)),
        gmaps_link: textoDe(campo(v, LLAVES.gmaps)),
        lat: coord.lat,
        lng: coord.lng,
      });
      return;
    }
    const nombreGrupo = textoDe(campo(v, ["name", "nombre", "estado", "state", "region", "grupo"]));
    const tieneListas = Object.values(v).some(Array.isArray);
    const ctx = nombreGrupo && tieneListas ? nombreGrupo : contexto;
    for (const x of Object.values(v)) visitar(x, ctx);
  };
  for (const v of valores) visitar(v, null);
  return encontradas;
}
