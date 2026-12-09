// Captura estática del mapa para los PDFs. El MAPA BASE es Google
// Maps Static API con el mismo estilo de la app (Map ID), pedido por
// /api/mapa-estatico (la key vive en el servidor). Encima se dibujan
// en un canvas los overlays con la simbología de Seeker (polígonos de
// CP, radios, POIs, pantallas) — los mismos marcadores del mapa
// dinámico, sin límite de URL porque la geometría nunca viaja a
// Google. Si Static Maps no responde (API sin habilitar, sin key), el
// respaldo son tiles de OpenStreetMap desaturados: el PDF nunca se
// queda sin mapa.

import type { CpPoligono, Origin, Poi } from "./types";

const MAGENTA = "#f52d87";
const VIOLETA = "#9966f2";
const CIAN = "#27b5e2";
const NARANJA = "#e2711d";

const ANCHO_DEFAULT = 1440;
const ALTO_DEFAULT = 810;
const TILE = 256;

interface PuntoSimple {
  lat: number;
  lng: number;
}

interface OpcionesMapa {
  pois: Poi[];
  /** Círculos de origen (modo orígenes/censo) con su radio en metros. */
  origenes?: Origin[];
  radioM?: number;
  /** Polígonos de CP (modo cp). */
  cps?: CpPoligono[];
  /** Rectángulos de zona (modo zona). */
  zonas?: Origin[];
  /** Color por nombre de capa (multi-búsqueda sobre la misma geografía). */
  colorPorCapa?: Record<string, string>;
  /** OOH: pantallas con color por tipo y su radio de cruce en metros. */
  pantallas?: { lat: number; lng: number; color: string; radioM: number }[];
  /** OOH: líneas de conexión pantalla→PDV. */
  lineas?: { a: PuntoSimple; b: PuntoSimple; color?: string }[];
  /** Puntos genéricos (PDVs del cruce OOH): hueco = sin cobertura. */
  puntos?: { lat: number; lng: number; color: string; hueco?: boolean }[];
  /** Dimensiones del lienzo (default 1440×810 — 16:9). Las láminas por
   * táctica capturan con el aspecto de su slot para no recortar. */
  ancho?: number;
  alto?: number;
  /** Encuadre FORZADO (extremos sin padding): al capturar varios mapas
   * de la misma plaza con los mismos bounds comparten extensión y zoom
   * — las láminas por táctica son superponibles (auditoría 30-sep). */
  bounds?: { norte: number; sur: number; este: number; oeste: number };
}

const lngAX = (lng: number, z: number) => ((lng + 180) / 360) * 2 ** z;
const latAY = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};

/** Lado máximo (px lógicos) de una imagen de Static Maps; con scale=2
 * llega a 1280 px reales. */
const MAX_ESTATICO = 640;

function cargarImagen(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Mapa base de Google (Static Maps) centrado en (lat,lng). null si
 * el endpoint falla — el llamador cae a los tiles de OSM. */
async function cargarBaseGoogle(
  lat: number,
  lng: number,
  zoom: number,
  w: number,
  h: number
): Promise<HTMLImageElement | null> {
  try {
    const r = await fetch(
      `/api/mapa-estatico?lat=${lat.toFixed(6)}&lng=${lng.toFixed(6)}&zoom=${zoom}&w=${w}&h=${h}`
    );
    if (!r.ok) return null;
    const url = URL.createObjectURL(await r.blob());
    const img = await cargarImagen(url);
    URL.revokeObjectURL(url);
    return img;
  } catch {
    return null;
  }
}

function cargarTile(z: number, x: number, y: number): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  });
}

/** Desaturado por píxel (respaldo si ctx.filter no existe: Safari) —
 * TEMA CLARO: el tile se queda claro, solo pierde saturación. */
function oscurecerPixeles(ctx: CanvasRenderingContext2D, ancho: number, alto: number) {
  const data = ctx.getImageData(0, 0, ancho, alto);
  const px = data.data;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    const gris = 0.299 * r + 0.587 * g + 0.114 * b;
    const s = 0.55;
    px[i] = gris + (r - gris) * s;
    px[i + 1] = gris + (g - gris) * s;
    px[i + 2] = gris + (b - gris) * s;
  }
  ctx.putImageData(data, 0, 0);
}

/**
 * Genera un dataURL (JPEG) del mapa del análisis, o null si algo
 * falla (tiles bloqueados, canvas contaminado…): el PDF simplemente
 * omite la página de mapa.
 */
export async function capturarMapaPlan(o: OpcionesMapa): Promise<string | null> {
  const ANCHO = o.ancho ?? ANCHO_DEFAULT;
  const ALTO = o.alto ?? ALTO_DEFAULT;
  try {
    // 1) bounds del análisis
    const lats: number[] = [];
    const lngs: number[] = [];
    o.pois.forEach((p) => {
      lats.push(p.lat);
      lngs.push(p.lng);
    });
    (o.origenes ?? []).forEach((c) => {
      lats.push(c.lat);
      lngs.push(c.lng);
    });
    (o.zonas ?? []).forEach((z) => {
      if (z.viewport) {
        lats.push(z.viewport.north, z.viewport.south);
        lngs.push(z.viewport.east, z.viewport.west);
      }
    });
    (o.cps ?? []).forEach((c) => {
      lats.push(c.bbox.north, c.bbox.south);
      lngs.push(c.bbox.east, c.bbox.west);
    });
    (o.pantallas ?? []).forEach((p) => {
      lats.push(p.lat);
      lngs.push(p.lng);
    });
    (o.puntos ?? []).forEach((p) => {
      lats.push(p.lat);
      lngs.push(p.lng);
    });
    if (lats.length === 0 && !o.bounds) return null;
    // con bounds explícitos, TODOS los mapas capturados con los mismos
    // extremos comparten encuadre y zoom (láminas superponibles)
    const maxLat = o.bounds?.norte ?? Math.max(...lats);
    const minLat = o.bounds?.sur ?? Math.min(...lats);
    const maxLng = o.bounds?.este ?? Math.max(...lngs);
    const minLng = o.bounds?.oeste ?? Math.min(...lngs);
    const pad = 0.08;
    const dLat = Math.max(0.01, (maxLat - minLat) * pad);
    const dLng = Math.max(0.01, (maxLng - minLng) * pad);
    const norte = maxLat + dLat;
    const sur = minLat - dLat;
    const este = maxLng + dLng;
    const oeste = minLng - dLng;

    // 2) zoom ENTERO que ajusta los bounds a la imagen de Static Maps
    //    (máx 640 px lógicos por lado; el canvas la escala ×k)
    const k = Math.max(ANCHO, ALTO) / MAX_ESTATICO;
    const W = Math.round(ANCHO / k);
    const H = Math.round(ALTO / k);
    let z = 16;
    for (; z > 3; z--) {
      const w = (lngAX(este, z) - lngAX(oeste, z)) * TILE;
      const h = (latAY(sur, z) - latAY(norte, z)) * TILE;
      if (w <= W && h <= H) break;
    }
    const cx = (lngAX(oeste, z) + lngAX(este, z)) / 2;
    const cy = (latAY(norte, z) + latAY(sur, z)) / 2;
    const x0 = cx - W / 2 / TILE;
    const y0 = cy - H / 2 / TILE;
    const aPx = (lat: number, lng: number): [number, number] => [
      (lngAX(lng, z) - x0) * TILE * k,
      (latAY(lat, z) - y0) * TILE * k,
    ];

    // 3) mapa base
    const canvas = document.createElement("canvas");
    canvas.width = ANCHO;
    canvas.height = ALTO;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.fillStyle = "#f7f5ef";
    ctx.fillRect(0, 0, ANCHO, ALTO);

    const latCentro =
      (Math.atan(Math.sinh(Math.PI * (1 - (2 * cy) / 2 ** z))) * 180) / Math.PI;
    const lngCentro = (cx / 2 ** z) * 360 - 180;
    const base = await cargarBaseGoogle(latCentro, lngCentro, z, W, H);
    if (base) {
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(base, 0, 0, ANCHO, ALTO);
    } else {
      // RESPALDO: tiles de OSM apenas desaturados
      const soportaFiltro = typeof ctx.filter === "string";
      if (soportaFiltro) {
        ctx.filter = "saturate(0.55) contrast(0.96)";
      }
      const maxTile = 2 ** z;
      const tareas: Promise<void>[] = [];
      const txMin = Math.floor(x0);
      const txMax = Math.floor(x0 + W / TILE);
      const tyMin = Math.max(0, Math.floor(y0));
      const tyMax = Math.min(maxTile - 1, Math.floor(y0 + H / TILE));
      for (let tx = txMin; tx <= txMax; tx++) {
        // la longitud envuelve el antimeridiano; la latitud no
        const txReal = ((tx % maxTile) + maxTile) % maxTile;
        for (let ty = tyMin; ty <= tyMax; ty++) {
          tareas.push(
            cargarTile(z, txReal, ty).then((img) => {
              if (img) {
                ctx.drawImage(
                  img,
                  (tx - x0) * TILE * k,
                  (ty - y0) * TILE * k,
                  TILE * k,
                  TILE * k
                );
              }
            })
          );
        }
      }
      await Promise.all(tareas);
      if (soportaFiltro) {
        ctx.filter = "none";
      } else {
        oscurecerPixeles(ctx, ANCHO, ALTO);
      }
    }

    // 4) overlays con la simbología de la app
    // polígonos de CP
    for (const cp of o.cps ?? []) {
      const geom = cp.geometria as { type?: string; coordinates?: number[][][][] } | null;
      if (!geom?.coordinates) continue;
      const polys =
        geom.type === "Polygon"
          ? [geom.coordinates as unknown as number[][][]]
          : geom.coordinates;
      ctx.strokeStyle = VIOLETA;
      ctx.lineWidth = 2.5;
      ctx.fillStyle = "rgba(153, 102, 242, 0.14)";
      for (const anillos of polys) {
        ctx.beginPath();
        for (const anillo of anillos) {
          anillo.forEach(([lng, lat], i) => {
            const [px, py] = aPx(lat, lng);
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.closePath();
        }
        ctx.fill("evenodd");
        ctx.stroke();
      }
    }
    // rectángulos de zona
    for (const zn of o.zonas ?? []) {
      if (!zn.viewport) continue;
      const [x1, y1] = aPx(zn.viewport.north, zn.viewport.west);
      const [x2, y2] = aPx(zn.viewport.south, zn.viewport.east);
      ctx.strokeStyle = VIOLETA;
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 8]);
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
      ctx.setLineDash([]);
    }
    // radios de origen
    if (o.origenes && o.radioM) {
      const mPorPx =
        (156543.03392 * Math.cos((((norte + sur) / 2) * Math.PI) / 180)) / 2 ** z / k;
      for (const c of o.origenes) {
        const [px, py] = aPx(c.lat, c.lng);
        ctx.beginPath();
        ctx.arc(px, py, o.radioM / mPorPx, 0, Math.PI * 2);
        ctx.strokeStyle = CIAN;
        ctx.lineWidth = 1.5;
        ctx.fillStyle = "rgba(39, 181, 226, 0.07)";
        ctx.fill();
        ctx.stroke();
      }
    }
    // ---- capa OOH (cruce pantallas × PDVs) ----
    const mPorPxOoh =
      (156543.03392 * Math.cos((((norte + sur) / 2) * Math.PI) / 180)) / 2 ** z / k;
    // radios de cruce por pantalla (color del tipo, muy tenue)
    for (const p of o.pantallas ?? []) {
      const [px, py] = aPx(p.lat, p.lng);
      ctx.beginPath();
      ctx.arc(px, py, p.radioM / mPorPxOoh, 0, Math.PI * 2);
      ctx.strokeStyle = p.color;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    // líneas pantalla→PDV
    for (const l of o.lineas ?? []) {
      const [x1, y1] = aPx(l.a.lat, l.a.lng);
      const [x2, y2] = aPx(l.b.lat, l.b.lng);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = l.color ?? CIAN;
      ctx.globalAlpha = 0.5;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([5, 5]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
    // puntos genéricos (PDVs): hueco = sin cobertura
    for (const p of o.puntos ?? []) {
      const [px, py] = aPx(p.lat, p.lng);
      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, Math.PI * 2);
      if (p.hueco) {
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 2;
        ctx.stroke();
      } else {
        ctx.fillStyle = p.color;
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }
    // pantallas encima (cuadrados con el color del tipo)
    for (const p of o.pantallas ?? []) {
      const [px, py] = aPx(p.lat, p.lng);
      ctx.fillStyle = p.color;
      ctx.fillRect(px - 5, py - 5, 10, 10);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.4;
      ctx.strokeRect(px - 5, py - 5, 10, 10);
    }

    // POIs (con capas, el color identifica a la capa) — radio 6px:
    // visibles también cuando el encuadre compartido aleja el zoom
    for (const p of o.pois) {
      const [px, py] = aPx(p.lat, p.lng);
      ctx.beginPath();
      ctx.arc(px, py, 6, 0, Math.PI * 2);
      ctx.fillStyle =
        (p.capa ? o.colorPorCapa?.[p.capa] : undefined) ??
        (p.fuente === "denue" ? NARANJA : MAGENTA);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // 5) atribución (la imagen de Google ya trae su logo y créditos)
    if (!base) {
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.fillRect(ANCHO - 170, ALTO - 22, 170, 22);
      ctx.fillStyle = "#4a4a4a";
      ctx.font = "11px Montserrat, sans-serif";
      ctx.fillText("© OpenStreetMap", ANCHO - 158, ALTO - 7);
    }

    return canvas.toDataURL("image/jpeg", 0.85);
  } catch (e) {
    console.error("No se pudo capturar el mapa del plan:", e);
    return null;
  }
}
