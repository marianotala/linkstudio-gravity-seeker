// Imagen de mapa para el PDF del agente — Google Maps Static API del
// lado SERVIDOR (el PDF del agente se genera en el route handler, sin
// canvas ni navegador, así que no puede usar lib/plan-mapa.ts). Misma
// key de servidor y mismo Map ID que /api/mapa-estatico. Los puntos
// van como markers y los radios como paths (polilíneas codificadas),
// recortados para respetar el límite de URL de Static Maps. Si algo
// falla se regresa null y el PDF sale sin mapa: nunca truena el export.

import "server-only";
import { circlePolygon } from "@/lib/geo";
import type { LatLng } from "@/lib/types";

const ANCHO = 640;
const ALTO = 400;
/** Límite real de Static Maps: 16,384 caracteres. Margen abajo. */
const MAX_URL = 15500;
const MAGENTA = "f52d87"; // marcadores de PDV
const MORADO = "9966f2"; // radios (relleno 15%)

/** Estilo oscuro GRAVITI cuando no hay Map ID (el mismo de
 * /api/mapa-estatico). */
const ESTILO_SIN_MAP_ID = [
  "feature:poi|visibility:off",
  "feature:transit|visibility:off",
  "feature:road|element:labels.icon|visibility:off",
  "element:geometry|color:0x141418",
  "feature:water|element:geometry|color:0x0e0e12",
  "feature:road|element:geometry|color:0x2a2a32",
  "element:labels.text.fill|color:0x8a8a94",
  "element:labels.text.stroke|color:0x141418",
];

/** Codificación de polilíneas de Google (Encoded Polyline Algorithm). */
function codificarPolilinea(puntos: [number, number][]): string {
  let salida = "";
  let latPrev = 0;
  let lngPrev = 0;
  const pedazo = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    let s = "";
    while (n >= 0x20) {
      s += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    s += String.fromCharCode(n + 63);
    return s;
  };
  for (const [lat, lng] of puntos) {
    const latE = Math.round(lat * 1e5);
    const lngE = Math.round(lng * 1e5);
    salida += pedazo(latE - latPrev) + pedazo(lngE - lngPrev);
    latPrev = latE;
    lngPrev = lngE;
  }
  return salida;
}

/** Centro y zoom que encuadran los puntos (con su radio) en ANCHO×ALTO
 * píxeles — proyección Mercator, igual que fitBounds del mapa JS. */
function encuadre(puntos: LatLng[], radioM: number): { centro: LatLng; zoom: number } {
  const margenLat = radioM / 111320;
  let n = -90;
  let s = 90;
  let e = -180;
  let w = 180;
  for (const p of puntos) {
    const mLng = radioM / (111320 * Math.cos((p.lat * Math.PI) / 180));
    n = Math.max(n, p.lat + margenLat);
    s = Math.min(s, p.lat - margenLat);
    e = Math.max(e, p.lng + mLng);
    w = Math.min(w, p.lng - mLng);
  }
  const mercY = (lat: number) => {
    const sen = Math.min(Math.max(Math.sin((lat * Math.PI) / 180), -0.9999), 0.9999);
    return 0.5 - Math.log((1 + sen) / (1 - sen)) / (4 * Math.PI);
  };
  const spanX = Math.max((e - w) / 360, 1e-6);
  const spanY = Math.max(mercY(s) - mercY(n), 1e-6);
  // 0.9: 10% de aire alrededor del encuadre
  const zoom = Math.min(
    16,
    Math.max(
      3,
      Math.floor(Math.log2(Math.min((ANCHO / 256 / spanX) * 0.9, (ALTO / 256 / spanY) * 0.9)))
    )
  );
  return { centro: { lat: (n + s) / 2, lng: (e + w) / 2 }, zoom };
}

/**
 * Genera la imagen del mapa (dataURL PNG) para `documentoPlan`.
 * Registra la carga en el log de gasto vía `registrar_uso_mapa`.
 */
export async function imagenMapaEstaticoAgente(
  puntos: LatLng[],
  radioM: number | null,
  supabase: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<unknown> }
): Promise<string | null> {
  const key = process.env.GOOGLE_MAPS_KEY;
  if (!key || puntos.length === 0) return null;

  try {
    const { centro, zoom } = encuadre(puntos, radioM ?? 0);
    const params = new URLSearchParams({
      center: `${centro.lat.toFixed(6)},${centro.lng.toFixed(6)}`,
      zoom: String(zoom),
      size: `${ANCHO}x${ALTO}`,
      scale: "2",
      format: "png",
      language: "es-419",
      region: "MX",
      key,
    });
    const mapId = process.env.NEXT_PUBLIC_GOOGLE_MAP_ID;
    if (mapId) params.set("map_id", mapId);
    else ESTILO_SIN_MAP_ID.forEach((st) => params.append("style", st));

    const base = "https://maps.googleapis.com/maps/api/staticmap?";

    // markers: todos los puntos en un solo parámetro (tamaño chico)
    const coords = puntos
      .slice(0, 350)
      .map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`)
      .join("|");
    params.append("markers", `size:small|color:0x${MAGENTA}|${coords}`);

    // radios: círculos como paths con polilínea codificada y relleno
    // al 15% — se agregan mientras quepan en la URL
    if (radioM && radioM > 0) {
      for (const p of puntos) {
        const anillo = circlePolygon(p, radioM, 18).map(
          ([lng, lat]) => [lat, lng] as [number, number]
        );
        const path = `color:0x${MORADO}66|weight:1|fillcolor:0x${MORADO}26|enc:${codificarPolilinea(anillo)}`;
        const prueba = new URLSearchParams(params);
        prueba.append("path", path);
        if ((base + prueba.toString()).length > MAX_URL) break;
        params.append("path", path);
      }
    }

    const r = await fetch(base + params.toString(), { cache: "no-store" });
    if (!r.ok) {
      console.error("Static Maps (PDF del agente) falló:", r.status, (await r.text()).slice(0, 200));
      return null;
    }
    const png = Buffer.from(await r.arrayBuffer());
    // carga de mapa estático al log de gasto (mismo RPC que la app)
    await Promise.resolve(
      supabase.rpc("registrar_uso_mapa", {
        p_metodo: "mapa_estatico",
        p_contexto: "PDF del agente (Google Static Maps)",
        p_n: 1,
      })
    ).then(
      () => undefined,
      () => undefined
    );
    return `data:image/png;base64,${png.toString("base64")}`;
  } catch (e) {
    console.error("Static Maps (PDF del agente):", e);
    return null;
  }
}
