// Utilidades geográficas puras (sirven en cliente y servidor).

import type { LatLng } from "./types";

/** Normaliza texto: minúsculas, sin acentos, espacios colapsados. */
export function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalización para COMPARAR nombres y exclusiones: además de quitar
 * acentos y mayúsculas, convierte la puntuación en espacios para que
 * "7 eleven" atrape "7-Eleven" y "circulo k" atrape "Círculo-K".
 */
export function normalizarComparable(texto: string): string {
  return normalizar(texto)
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ------------------------------------------------------------------
// Filtro de calidad de nombres de POI (aplica a todos los modos):
// Google y DENUE a veces regresan registros basura (".", "Casa",
// "Sin nombre") que ensucian censos y exports. Lista EDITABLE de
// nombres genéricos sin valor de negocio — se comparan normalizados
// (sin acentos ni puntuación) y solo cuando el nombre es EXACTAMENTE
// eso ("Casa" se descarta; "Casa Toño" pasa).
// ------------------------------------------------------------------

export const NOMBRES_SIN_VALOR = [
  "casa",
  "local",
  "tienda",
  "negocio",
  "bodega",
  "sin nombre",
  "unnamed",
  "s n",
  "n a",
  "na",
];

/** true si el nombre no identifica un negocio: 1-2 caracteres, solo
 * números/puntuación, o un genérico de NOMBRES_SIN_VALOR a secas. */
export function esNombreBasura(nombre: string): boolean {
  const limpio = normalizarComparable(nombre);
  if (limpio.length <= 2) return true;
  if (!/[a-z]/.test(limpio)) return true;
  return NOMBRES_SIN_VALOR.includes(limpio);
}

/**
 * CIUDAD SIN PARSEO: la ciudad/estado de un punto se resuelve por
 * point-in-polygon sobre nuestro catálogo (columnas tipadas municipio/
 * entidad en el punto, calculadas al guardar) — NUNCA parseando
 * formatted_address, que en direcciones mexicanas produce basura
 * ("C.P.", colonias, calles). Aquí solo viven la tabla oficial de
 * abreviaturas de entidad y el formato uniforme "Municipio, ABREV".
 */

/** Abreviaturas oficiales de las 32 entidades, indexadas por nombre
 * normalizado (sin acentos, minúsculas) tal como vienen del catálogo
 * de Correos (p. ej. "Coahuila de Zaragoza", "Veracruz de Ignacio de
 * la Llave"). CDMX lleva la alcaldía como municipio. */
export const ABREV_ENTIDAD: Record<string, string> = {
  aguascalientes: "Ags.",
  "baja california": "B.C.",
  "baja california sur": "B.C.S.",
  campeche: "Camp.",
  chiapas: "Chis.",
  chihuahua: "Chih.",
  "ciudad de mexico": "CDMX",
  "coahuila de zaragoza": "Coah.",
  colima: "Col.",
  durango: "Dgo.",
  guanajuato: "Gto.",
  guerrero: "Gro.",
  hidalgo: "Hgo.",
  jalisco: "Jal.",
  mexico: "EdoMéx",
  "michoacan de ocampo": "Mich.",
  morelos: "Mor.",
  nayarit: "Nay.",
  "nuevo leon": "N.L.",
  oaxaca: "Oax.",
  puebla: "Pue.",
  queretaro: "Qro.",
  "quintana roo": "Q.R.",
  "san luis potosi": "S.L.P.",
  sinaloa: "Sin.",
  sonora: "Son.",
  tabasco: "Tab.",
  tamaulipas: "Tamps.",
  tlaxcala: "Tlax.",
  "veracruz de ignacio de la llave": "Ver.",
  yucatan: "Yuc.",
  zacatecas: "Zac.",
};

/** Abreviatura oficial de una entidad del catálogo ("" si no machea). */
export function abrevEntidad(entidad: string | null | undefined): string {
  if (!entidad) return "";
  const clave = entidad
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
  return ABREV_ENTIDAD[clave] ?? entidad;
}

/** Nomenclatura uniforme de ciudad: "Naucalpan, EdoMéx" · "Miguel
 * Hidalgo, CDMX". "—" cuando el punto no cayó en ningún polígono —
 * nunca texto parseado. */
export function formatoCiudad(
  municipio: string | null | undefined,
  entidad: string | null | undefined
): string {
  if (!municipio) return entidad ? abrevEntidad(entidad) : "—";
  const ab = abrevEntidad(entidad);
  return ab ? `${municipio}, ${ab}` : municipio;
}

/**
 * Colonia aproximada de una formattedAddress de Google MX: el segmento
 * anterior al que trae el CP ("Calle X 123, Polanco, 11560 CDMX, …" →
 * "Polanco"). Heurística best-effort; vacío si no se distingue.
 */
export function coloniaDeDireccion(direccion: string): string {
  const partes = direccion
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = 1; i < partes.length; i++) {
    if (/\b\d{5}\b/.test(partes[i])) {
      const cand = partes[i - 1];
      // el segmento con número al inicio suele ser calle, no colonia
      if (cand && !/^\d/.test(cand) && !/\b\d{5}\b/.test(cand)) return cand;
      return "";
    }
  }
  return "";
}

/**
 * ORIGEN REAL para TODAS las filas: recalcula la distancia y el origen
 * más cercano de cada punto; si queda a más del radio de toda
 * sucursal, se marca fueraDeRadio con su distancia real — un punto
 * JAMÁS hereda el primer origen de la lista por default.
 */
export function normalizarOrigenesPois<T extends {
  lat: number;
  lng: number;
  origenIdx: number;
  distancia: number;
  fueraDeRadio?: boolean;
}>(pois: T[], centros: { lat: number; lng: number }[], radioM: number): T[] {
  if (centros.length === 0 || pois.length === 0) return pois;
  const buscador =
    centros.length > 50
      ? crearBuscadorCercano(centros, Math.max(radioM * 3, 10000))
      : null;
  return pois.map((p) => {
    let mejor = -1;
    let dist = Infinity;
    if (buscador) {
      const r = buscador(p);
      if (r.idx >= 0) {
        mejor = r.idx;
        dist = r.dist;
      }
    }
    if (mejor < 0) {
      for (let i = 0; i < centros.length; i++) {
        const d = haversine(centros[i], p);
        if (d < dist) {
          dist = d;
          mejor = i;
        }
      }
    }
    return {
      ...p,
      origenIdx: Math.max(0, mejor),
      distancia: Math.round(dist),
      fueraDeRadio: dist > radioM + 50,
    };
  });
}

/**
 * Etiqueta visible de un origen: nombre del PDV si viene (del Excel o
 * del textarea), si no la dirección corta, y como último recurso el
 * índice anónimo de siempre.
 */
export function etiquetaOrigen(
  o: { nombre?: string; direccion?: string } | undefined,
  idx: number
): string {
  if (o?.nombre) return o.nombre;
  if (o?.direccion) {
    const corta = o.direccion.split(",").slice(0, 2).join(",").trim();
    if (corta) return corta;
  }
  return `Origen ${idx + 1}`;
}

/** Sufijos legales que no aportan identidad de marca. */
const SUFIJOS_LEGALES =
  /\b(sapi|sab|sa de cv|s de rl de cv|s de rl|sa|de cv|cv|sc|ac|s en c)\b/g;

/**
 * Normaliza un nombre comercial para COMPARAR entre fuentes: sin
 * acentos, sin puntuación y sin sufijos legales (SA DE CV, S DE RL…).
 */
export function normalizarNombreComercial(nombre: string): string {
  return normalizarComparable(nombre)
    .replace(SUFIJOS_LEGALES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Similitud de texto entre 0 y 1 (coeficiente de Dice sobre bigramas).
 * No exige igualdad exacta: "oxxo napoles" vs "oxxo nap" ≈ alto.
 */
export function similitudTexto(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const bigramas = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      m.set(bg, (m.get(bg) ?? 0) + 1);
    }
    return m;
  };
  const ba = bigramas(a);
  const bb = bigramas(b);
  let inter = 0;
  let totalA = 0;
  let totalB = 0;
  ba.forEach((n) => (totalA += n));
  bb.forEach((n) => (totalB += n));
  ba.forEach((n, bg) => {
    const nb = bb.get(bg);
    if (nb) inter += Math.min(n, nb);
  });
  if (totalA + totalB === 0) return 0;
  return (2 * inter) / (totalA + totalB);
}

/** Umbrales de la regla de dedupe cruzado Google×DENUE. */
export const DEDUPE_CRUZADO_METROS = 75;
export const DEDUPE_CRUZADO_SIMILITUD = 0.6;

/**
 * ¿Dos POIs de fuentes distintas son el mismo establecimiento?
 * Regla obligatoria: distan < 75 m Y sus nombres normalizados (sin
 * acentos ni sufijos legales) son similares — contención de uno en otro
 * o similitud de texto ≥ 0.6. Nunca mezclar fuentes sin esta regla.
 */
export function esMismoEstablecimiento(
  a: { lat: number; lng: number; nombre: string },
  b: { lat: number; lng: number; nombre: string }
): boolean {
  if (haversine(a, b) >= DEDUPE_CRUZADO_METROS) return false;
  const na = normalizarNombreComercial(a.nombre);
  const nb = normalizarNombreComercial(b.nombre);
  if (!na || !nb) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  return similitudTexto(na, nb) >= DEDUPE_CRUZADO_SIMILITUD;
}

const RADIO_TIERRA_M = 6371000;

/** Distancia haversine en metros entre dos puntos. */
export function haversine(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * RADIO_TIERRA_M * Math.asin(Math.sqrt(s));
}

/**
 * Cuadrícula de celdas circulares que cubre un círculo de `alcanceM`
 * alrededor del centro. Las celdas tienen radio `radioCeldaM` y el
 * espaciamiento garantiza cobertura completa del plano:
 * - hex: retícula hexagonal con separación r·√3
 * - square: retícula cuadrada con separación r·√2
 *
 * MALLA GLOBAL DETERMINISTA: los centros de celda viven en una
 * retícula FIJA anclada al origen (0°, 0°) — la celda se deriva del
 * territorio y del radio, no del punto exacto que regresó el
 * geocodificador hoy ni del estado de la UI. Re-correr el mismo censo
 * produce las MISMAS celdas (mismas llaves de caché) aunque el centro
 * se mueva unos metros; solo las celdas de la orilla pueden entrar o
 * salir. Los centros se redondean a 5 decimales (~1 m), exactamente
 * la precisión de la llave del caché. Regresa los centros ordenados
 * del centro hacia afuera (desempate estable por lat/lng).
 */
export function generarCuadricula(
  center: LatLng,
  alcanceM: number,
  radioCeldaM: number,
  tipo: "hex" | "square"
): LatLng[] {
  // metros por grado con el coseno de una BANDA de latitud de 0.5°
  // (no del centro exacto): la retícula no se deforma entre corridas
  const latBanda = Math.round(center.lat * 2) / 2;
  const mPorGradoLat = 111320;
  const mPorGradoLng = 111320 * Math.cos((latBanda * Math.PI) / 180);
  const celdas: { lat: number; lng: number; d: number }[] = [];
  const r5 = (v: number) => Math.round(v * 1e5) / 1e5;

  const agregar = (lat: number, lng: number) => {
    const dLatM = (lat - center.lat) * mPorGradoLat;
    const dLngM = (lng - center.lng) * mPorGradoLng;
    const d = Math.hypot(dLatM, dLngM);
    if (d > alcanceM) return;
    celdas.push({ lat: r5(lat), lng: r5(lng), d });
  };

  if (tipo === "square") {
    const paso = radioCeldaM * Math.SQRT2;
    const dLat = paso / mPorGradoLat;
    const dLng = paso / mPorGradoLng;
    const j0 = Math.floor((center.lat - alcanceM / mPorGradoLat) / dLat);
    const j1 = Math.ceil((center.lat + alcanceM / mPorGradoLat) / dLat);
    const i0 = Math.floor((center.lng - alcanceM / mPorGradoLng) / dLng);
    const i1 = Math.ceil((center.lng + alcanceM / mPorGradoLng) / dLng);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        agregar(j * dLat, i * dLng);
      }
    }
  } else {
    const d = radioCeldaM * Math.sqrt(3);
    const dyM = (d * Math.sqrt(3)) / 2;
    const dLatFila = dyM / mPorGradoLat;
    const dLngCol = d / mPorGradoLng;
    const j0 = Math.floor((center.lat - alcanceM / mPorGradoLat) / dLatFila);
    const j1 = Math.ceil((center.lat + alcanceM / mPorGradoLat) / dLatFila);
    const i0 = Math.floor((center.lng - alcanceM / mPorGradoLng) / dLngCol) - 1;
    const i1 = Math.ceil((center.lng + alcanceM / mPorGradoLng) / dLngCol) + 1;
    for (let j = j0; j <= j1; j++) {
      // el offset hexagonal depende de la PARIDAD GLOBAL de la fila
      // (no de su posición relativa al centro): malla idéntica siempre
      const offset = ((j % 2) + 2) % 2 !== 0 ? dLngCol / 2 : 0;
      for (let i = i0; i <= i1; i++) {
        agregar(j * dLatFila, i * dLngCol + offset);
      }
    }
  }

  celdas.sort(
    (a, b) => a.d - b.d || a.lat - b.lat || a.lng - b.lng
  );
  return celdas.map(({ lat, lng }) => ({ lat, lng }));
}

/**
 * Polígono circular alrededor de un centro, como anillo GeoJSON
 * [lng, lat] cerrado (el primer vértice se repite al final).
 */
export function circlePolygon(
  center: LatLng,
  radiusM: number,
  vertices: number
): [number, number][] {
  const ring: [number, number][] = [];
  const latRad = (center.lat * Math.PI) / 180;
  // metros por grado, aproximación local suficiente para geocercas de DSP
  const mPorGradoLat = 111320;
  const mPorGradoLng = 111320 * Math.cos(latRad);
  for (let i = 0; i < vertices; i++) {
    const theta = (2 * Math.PI * i) / vertices;
    const lat = center.lat + (radiusM * Math.cos(theta)) / mPorGradoLat;
    const lng = center.lng + (radiusM * Math.sin(theta)) / mPorGradoLng;
    ring.push([Number(lng.toFixed(6)), Number(lat.toFixed(6))]);
  }
  ring.push(ring[0]);
  return ring;
}

// ------------------------------------------------------------------
// Escalamiento del modo por orígenes (listas de hasta 10,000 PDVs)
// ------------------------------------------------------------------

// cos(23°): factor fijo para convertir grados de longitud a metros al
// armar retículas de hash espacial en México. Solo afecta el tamaño de
// celda del hash (las distancias reales siempre se miden con
// haversine), así que la aproximación es inocua.
const COS_MX = Math.cos((23 * Math.PI) / 180);

function hashEspacial(p: LatLng, celdaM: number): [number, number] {
  return [
    Math.floor((p.lat * 111320) / celdaM),
    Math.floor((p.lng * 111320 * COS_MX) / celdaM),
  ];
}

/**
 * Consolida centros de búsqueda cuyos círculos se traslapan >80%
 * (centros a menos de 0.35·radio): una consulta a Google en vez de
 * varias. Conserva el primer centro de cada grupo.
 */
export function consolidarCentros<T extends LatLng>(
  centros: T[],
  radioM: number
): T[] {
  const umbralM = 0.35 * radioM;
  if (umbralM <= 0) return centros;
  const celdaM = Math.max(umbralM, 50);
  const porCelda = new Map<string, T[]>();
  const salida: T[] = [];
  for (const c of centros) {
    const [fy, fx] = hashEspacial(c, celdaM);
    let duplicado = false;
    busca: for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const vecinos = porCelda.get(`${fy + dy}:${fx + dx}`);
        if (!vecinos) continue;
        for (const v of vecinos) {
          if (haversine(c, v) < umbralM) {
            duplicado = true;
            break busca;
          }
        }
      }
    }
    if (duplicado) continue;
    salida.push(c);
    const llave = `${fy}:${fx}`;
    const lista = porCelda.get(llave);
    if (lista) lista.push(c);
    else porCelda.set(llave, [c]);
  }
  return salida;
}

/**
 * Buscador de origen más cercano con hash espacial: para reasignar
 * miles de POIs contra miles de orígenes sin O(n·m) completo. Explora
 * anillos crecientes de celdas hasta encontrar candidatos (con
 * respaldo de barrido completo si el punto quedara muy lejos).
 */
export function crearBuscadorCercano(
  origenes: LatLng[],
  celdaM: number
): (p: LatLng) => { idx: number; dist: number } {
  const celda = Math.max(celdaM, 100);
  const porCelda = new Map<string, number[]>();
  origenes.forEach((o, i) => {
    const [fy, fx] = hashEspacial(o, celda);
    const llave = `${fy}:${fx}`;
    const lista = porCelda.get(llave);
    if (lista) lista.push(i);
    else porCelda.set(llave, [i]);
  });
  return (p: LatLng) => {
    const [fy, fx] = hashEspacial(p, celda);
    let mejorIdx = -1;
    let mejorDist = Infinity;
    for (let anillo = 1; anillo <= 5; anillo++) {
      for (let dy = -anillo; dy <= anillo; dy++) {
        for (let dx = -anillo; dx <= anillo; dx++) {
          const candidatos = porCelda.get(`${fy + dy}:${fx + dx}`);
          if (!candidatos) continue;
          for (const i of candidatos) {
            const d = haversine(p, origenes[i]);
            if (d < mejorDist) {
              mejorDist = d;
              mejorIdx = i;
            }
          }
        }
      }
      // un anillo completo con candidato garantiza que nada más
      // cercano vive fuera (el anillo cubre > mejorDist)
      if (mejorIdx >= 0 && mejorDist <= anillo * celda) break;
    }
    if (mejorIdx < 0) {
      origenes.forEach((o, i) => {
        const d = haversine(p, o);
        if (d < mejorDist) {
          mejorDist = d;
          mejorIdx = i;
        }
      });
    }
    return { idx: mejorIdx, dist: mejorDist };
  };
}

/** Celdas que cubren el viewport de una ciudad completa. */
export function celdasParaViewport(
  vp: { north: number; south: number; east: number; west: number }, radioCeldaM: number): LatLng[] {
  const centro = {
    lat: (vp.north + vp.south) / 2,
    lng: (vp.east + vp.west) / 2,
  };
  const alcance = Math.max(
    haversine(centro, { lat: vp.north, lng: vp.east }),
    haversine(centro, { lat: vp.south, lng: vp.west })
  );
  // margen en grados para no tirar celdas que tocan la orilla del rect
  const mLat = radioCeldaM / 111320;
  const mLng = radioCeldaM / (111320 * Math.cos((centro.lat * Math.PI) / 180));
  return generarCuadricula(centro, alcance, radioCeldaM, "hex").filter(
    (c) =>
      c.lat <= vp.north + mLat &&
      c.lat >= vp.south - mLat &&
      c.lng <= vp.east + mLng &&
      c.lng >= vp.west - mLng
  );
}
