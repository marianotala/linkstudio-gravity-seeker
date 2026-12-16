"use client";

// RENDERER GENÉRICO de Google Maps para Seeker: recibe una ESCENA
// declarativa y la pinta sobre un mapa con Map ID (estilo en la nube).
//
// - CAPAS PESADAS con deck.gl (GoogleMapsOverlay), nunca con el Data
//   layer nativo: AGEBs y polígonos de CP (GeoJsonLayer), geocercas,
//   radios y rectángulos (PolygonLayer), líneas (LineLayer) y nubes de
//   puntos masivas — inventario OOH, localidades — (ScatterplotLayer).
// - PUNTOS con AdvancedMarkerElement y clustering
//   (@googlemaps/markerclusterer). Clic = tarjeta con nombre,
//   dirección, rating, liga a Google Maps y "Ver Street View" (panel
//   embebido). Los puntos borrados van en gris con tache.
//
// Los tres mapas de la app (consulta, proyecto y OOH) traducen sus
// props a esta escena — la simbología vive en un solo lugar.
// SOLO se importa con dynamic ssr:false (vía los selectores de mapa).

import { useEffect, useRef, useState } from "react";
import { GoogleMapsOverlay } from "@deck.gl/google-maps";
import {
  GeoJsonLayer,
  LineLayer,
  PolygonLayer,
  ScatterplotLayer,
} from "@deck.gl/layers";
import type { Layer, PickingInfo } from "@deck.gl/core";
import { MarkerClusterer, SuperClusterAlgorithm } from "@googlemaps/markerclusterer";
import { MAP_ID, escaparHtml, registrarUsoMapa, rgba } from "@/lib/gmaps";
import type { LatLng } from "@/lib/types";

const CENTRO_INICIAL = { lat: 19.4326, lng: -99.1332 }; // CDMX
const VIOLETA: [number, number, number] = [153, 102, 242];
/** Sobre este número de puntos, los markers dejan el DOM y se pintan
 * en GPU (ScatterplotLayer): miles de elementos HTML traban el mapa. */
const MAX_MARKERS_DOM = 2500;
/** Con más markers que esto se agrupan al alejar el zoom. */
const UMBRAL_CLUSTER = 200;
const VERTICES_CIRCULO = 64;
/** Bajo este zoom los AGEBs se pintan sin contorno: a escala de
 * país/estado la línea no se lee y cuesta ~1M de segmentos por frame. */
const ZOOM_CONTORNO_AGEBS = 10;

export interface EstiloPoligono {
  stroke: string;
  strokeOpacity: number;
  weight: number;
  fill: string;
  fillOpacity: number;
}

/** Tarjeta de un punto (PDV/POI): nombre, dirección, rating, liga a
 * Google Maps y botón de Street View. */
export interface TarjetaPunto {
  nombre: string;
  direccion?: string | null;
  rating?: number | null;
  resenas?: number | null;
  placeId?: string | null;
  /** Renglones extra (capa, fuente, distancia…), ya como texto plano. */
  notas?: string[];
  /** Color del renglón de capa (primera nota). */
  color?: string;
}

/** Fila de AGEB como la entrega capa_agebs():
 * [cvegeo, pobtot, p_18ymas, nse_proxy, geometría GeoJSON]. */
export type FilaAgeb = [
  string,
  number | null,
  number | null,
  number | null,
  Record<string, unknown>,
];

export interface NubePuntos {
  id: string;
  /** Posiciones [lng, lat]. */
  puntos: { lng: number; lat: number; color: string; html?: string }[];
  radioPx: number;
  opacidad?: number;
  /** Popup perezoso (se arma al clic; evita 22K strings de HTML). */
  popup?: (i: number) => string;
}

export interface EscenaGoogle {
  /** Círculos geográficos (radios de origen/celdas/buffers). */
  circulos?: {
    id: string;
    lat: number;
    lng: number;
    radioM: number;
    color: string;
    opacidad: number;
    weight: number;
    fillOpacity: number;
  }[];
  /** Rectángulos (zonas por viewport, pantallas OOH cuadradas). */
  rects?: {
    id: string;
    norte: number;
    sur: number;
    este: number;
    oeste: number;
    color: string;
    weight: number;
    opacidad: number;
    fill: string;
    fillOpacity: number;
    punteado?: boolean;
    popupHtml?: string;
  }[];
  /** Líneas (cruce OOH pantalla→PDV), con etiqueta de km opcional. */
  lineas?: {
    id: string;
    a: LatLng;
    b: LatLng;
    color: string;
    weight: number;
    opacidad: number;
    etiqueta?: string;
    etiquetaFija?: boolean;
  }[];
  /** Puntos (AdvancedMarkerElement): circulares o cuadrados. */
  markers?: {
    id: string;
    lat: number;
    lng: number;
    stroke: string;
    strokeWeight: number;
    fill: string;
    fillOpacity: number;
    radioPx: number;
    cuadrado?: boolean;
    popupHtml?: string;
    /** Tarjeta de PDV con Street View (manda sobre popupHtml). */
    tarjeta?: TarjetaPunto;
    /** Punto borrado en revisión: gris con tache, nunca se agrupa. */
    borrado?: boolean;
    zIndex?: number;
  }[];
  /** Agrupar los markers al alejar el zoom (sobre UMBRAL_CLUSTER). */
  agrupar?: boolean;
  /** Color de los grupos del clustering. */
  colorCluster?: string;
  /** Polígonos GeoJSON (CPs, coberturas) — un solo GeoJsonLayer. */
  poligonos?: {
    id: string;
    geojson: Record<string, unknown>;
    estilo: EstiloPoligono;
    /** Popup al clic (si además es seleccionable, resalta). */
    popupHtml?: string;
    /** Tooltip que sigue al cursor. */
    tooltipHtml?: string;
    /** Etiqueta fija al centro (CPs con etiquetas encendidas). */
    etiquetaCentro?: string;
    centro?: LatLng;
    /** fillOpacity al pasar el mouse (affordance). */
    hoverFillOpacity?: number;
    /** Estilos de selección por clic (modo CP). */
    seleccionable?: boolean;
    estiloSel?: EstiloPoligono;
    estiloAtenuado?: EstiloPoligono;
  }[];
  /** Capa demográfica: choropleth de AGEBs por NSE (un GeoJsonLayer
   * por grupo — p. ej. por entidad — para cargar incrementalmente). */
  agebs?: { id: string; filas: FilaAgeb[] }[];
  /** Nubes de puntos masivas en GPU (inventario OOH, localidades). */
  nubes?: NubePuntos[];
  /** Puntos que definen el encuadre (fitBounds con pad). */
  encuadre: LatLng[];
  /** Firma del encuadre: solo se re-encuadra cuando cambia. */
  encuadreKey: string;
  /** Zoom si el encuadre es UN solo punto. */
  zoomPuntoUnico?: number;
  /** Volar a este punto (clic en tabla); tiene prioridad. */
  foco?: (LatLng & { zoom?: number }) | null;
  /** Avisa la vista actual cuando el mapa se detiene (carga de capas
   * por viewport). */
  onVista?: (v: VistaMapa) => void;
}

export interface VistaMapa {
  norte: number;
  sur: number;
  este: number;
  oeste: number;
  zoom: number;
}

// ---------------------------------------------------------------
// helpers de geometría / features (cacheados por identidad del
// arreglo: deck.gl no re-tesela si `data` es la misma referencia)
// ---------------------------------------------------------------

function anilloCirculo(lat: number, lng: number, radioM: number): [number, number][] {
  const ring: [number, number][] = [];
  const mLat = 111320;
  const mLng = 111320 * Math.cos((lat * Math.PI) / 180);
  for (let i = 0; i <= VERTICES_CIRCULO; i++) {
    const t = (2 * Math.PI * i) / VERTICES_CIRCULO;
    ring.push([lng + (radioM * Math.sin(t)) / mLng, lat + (radioM * Math.cos(t)) / mLat]);
  }
  return ring;
}

interface FeatureAgeb {
  type: "Feature";
  geometry: Record<string, unknown>;
  properties: { cvegeo: string; pobtot: number | null; p18: number | null; nse: number | null };
}
const cacheAgebs = new WeakMap<FilaAgeb[], FeatureAgeb[]>();
function featuresAgebs(filas: FilaAgeb[]): FeatureAgeb[] {
  let f = cacheAgebs.get(filas);
  if (!f) {
    f = filas.map((a) => ({
      type: "Feature",
      geometry: a[4],
      properties: { cvegeo: a[0], pobtot: a[1], p18: a[2], nse: a[3] },
    }));
    cacheAgebs.set(filas, f);
  }
  return f;
}

type PoligonoEscena = NonNullable<EscenaGoogle["poligonos"]>[number];
interface FeaturePoligono {
  type: "Feature";
  geometry: Record<string, unknown>;
  properties: { p: PoligonoEscena };
}
const cachePoligonos = new WeakMap<PoligonoEscena[], FeaturePoligono[]>();
function featuresPoligonos(lista: PoligonoEscena[]): FeaturePoligono[] {
  let f = cachePoligonos.get(lista);
  if (!f) {
    f = [];
    for (const p of lista) {
      const g = p.geojson as {
        type?: string;
        geometry?: Record<string, unknown>;
        features?: { geometry?: Record<string, unknown> }[];
      };
      const geoms =
        g.type === "Feature"
          ? [g.geometry]
          : g.type === "FeatureCollection"
            ? (g.features ?? []).map((x) => x.geometry)
            : [p.geojson];
      for (const geometry of geoms) {
        if (geometry) f.push({ type: "Feature", geometry, properties: { p } });
      }
    }
    cachePoligonos.set(lista, f);
  }
  return f;
}

interface Forma {
  polygon: [number, number][];
  linea: [number, number, number, number];
  relleno: [number, number, number, number];
  weight: number;
  popupHtml?: string;
  centro: LatLng;
}

function ligaMaps(lat: number, lng: number, placeId?: string | null): string {
  const base = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
  return placeId && /^[A-Za-z0-9_-]{20,}$/.test(placeId)
    ? `${base}&query_place_id=${placeId}`
    : base;
}

function rumbo(a: LatLng, b: LatLng): number {
  const r = Math.PI / 180;
  const dLng = (b.lng - a.lng) * r;
  const y = Math.sin(dLng) * Math.cos(b.lat * r);
  const x =
    Math.cos(a.lat * r) * Math.sin(b.lat * r) -
    Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos(dLng);
  return ((Math.atan2(y, x) / r) % 360 + 360) % 360;
}

/** Elemento HTML del marker: círculo/cuadrado con la simbología de la
 * capa; borrado = gris con tache. */
function elementoMarker(m: NonNullable<EscenaGoogle["markers"]>[number]): HTMLElement {
  const el = document.createElement("div");
  const d = Math.round(m.radioPx * 2);
  el.className = m.borrado ? "gmap-punto gmap-punto-borrado" : "gmap-punto";
  el.style.width = `${d}px`;
  el.style.height = `${d}px`;
  el.style.borderRadius = m.cuadrado ? "1px" : "50%";
  if (m.borrado) {
    el.textContent = "✕";
    el.style.fontSize = `${Math.max(8, d - 3)}px`;
  } else {
    el.style.background = rgbaCss(m.fill, m.fillOpacity);
    el.style.border = `${m.strokeWeight}px solid ${m.stroke}`;
  }
  return el;
}

function rgbaCss(hex: string, alfa: number): string {
  const [r, g, b] = rgba(hex);
  return `rgba(${r},${g},${b},${alfa})`;
}

interface PuntoStreetView extends LatLng {
  nombre: string;
}

export default function MapaGoogleEscena({
  escena,
  contexto = "mapa",
}: {
  escena: EscenaGoogle;
  /** Dónde vive este mapa (para el log de cargas del Admin). */
  contexto?: string;
}) {
  const divRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const mapaRef = useRef<google.maps.Map | null>(null);
  const overlayRef = useRef<GoogleMapsOverlay | null>(null);
  const infoRef = useRef<google.maps.InfoWindow | null>(null);
  const encuadreHechoRef = useRef<string>("");
  const selRef = useRef<string | null>(null);
  const cargaRegistradaRef = useRef(false);
  const [listo, setListo] = useState(false);
  const [seleccion, setSeleccion] = useState<string | null>(null);
  const [streetView, setStreetView] = useState<PuntoStreetView | null>(null);
  const [zoomCerca, setZoomCerca] = useState(true);

  // ---- crear el mapa una sola vez
  useEffect(() => {
    if (!divRef.current || mapaRef.current || !window.google?.maps) return;
    mapaRef.current = new google.maps.Map(divRef.current, {
      center: CENTRO_INICIAL,
      zoom: 11,
      mapId: MAP_ID,
      // tema oscuro GRAVITI: colorScheme oscurece el estilo del Map ID
      // (y el de demostración); el fondo evita el flash claro al cargar
      colorScheme: google.maps.ColorScheme?.DARK ?? "DARK",
      backgroundColor: "#141418",
      clickableIcons: false,
      fullscreenControl: false,
      streetViewControl: false,
      mapTypeControl: false,
      gestureHandling: "greedy",
      zoomControl: true,
    });
    infoRef.current = new google.maps.InfoWindow();
    infoRef.current.addListener("closeclick", () => {
      selRef.current = null;
      setSeleccion(null);
    });
    if (!cargaRegistradaRef.current) {
      cargaRegistradaRef.current = true;
      registrarUsoMapa("mapa_dinamico", `carga de mapa · ${contexto}`);
    }
    setListo(true);
  }, [contexto]);

  // ---- overlay de deck.gl (se recrea si el efecto se limpia)
  useEffect(() => {
    const mapa = mapaRef.current;
    if (!mapa || !listo) return;
    const overlay = new GoogleMapsOverlay({ layers: [] });
    overlay.setMap(mapa);
    overlayRef.current = overlay;
    return () => {
      overlay.setMap(null);
      overlay.finalize();
      if (overlayRef.current === overlay) overlayRef.current = null;
    };
  }, [listo]);

  // ---- umbral de zoom (contorno de AGEBs solo de cerca)
  useEffect(() => {
    const mapa = mapaRef.current;
    if (!mapa || !listo) return;
    const revisar = () => setZoomCerca((mapa.getZoom() ?? 11) >= ZOOM_CONTORNO_AGEBS);
    const l = mapa.addListener("zoom_changed", revisar);
    revisar();
    return () => l.remove();
  }, [listo]);

  // ---- vista actual (carga de capas por viewport)
  const onVista = escena.onVista;
  useEffect(() => {
    const mapa = mapaRef.current;
    if (!mapa || !listo || !onVista) return;
    const avisar = () => {
      const b = mapa.getBounds();
      const z = mapa.getZoom();
      if (!b || typeof z !== "number") return;
      const ne = b.getNorthEast();
      const sw = b.getSouthWest();
      onVista({ norte: ne.lat(), sur: sw.lat(), este: ne.lng(), oeste: sw.lng(), zoom: z });
    };
    const l = mapa.addListener("idle", avisar);
    avisar();
    return () => l.remove();
  }, [onVista, listo]);

  const abrirPopup = (contenido: string | HTMLElement, pos: LatLng) => {
    const mapa = mapaRef.current;
    const info = infoRef.current;
    if (!mapa || !info) return;
    if (typeof contenido === "string") {
      info.setContent(`<div class="gmap-popup">${contenido}</div>`);
    } else {
      info.setContent(contenido);
    }
    info.setPosition(pos);
    info.open({ map: mapa });
  };
  const abrirPopupRef = useRef(abrirPopup);
  abrirPopupRef.current = abrirPopup;

  const tooltip = (html: string | null, x = 0, y = 0) => {
    const el = tipRef.current;
    if (!el) return;
    if (!html) {
      el.style.display = "none";
      return;
    }
    el.innerHTML = html;
    el.style.display = "block";
    el.style.transform = `translate(${x + 12}px, ${y + 12}px)`;
  };
  const tooltipRef = useRef(tooltip);
  tooltipRef.current = tooltip;

  // ---- CAPAS PESADAS (deck.gl)
  const { circulos, rects, lineas, poligonos, agebs, nubes, markers } = escena;
  const markersEnGpu = (markers?.length ?? 0) > MAX_MARKERS_DOM;
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay || !listo) return;
    const capas: Layer[] = [];

    // AGEBs: choropleth morado por NSE, un layer por grupo (entidad)
    for (const grupo of agebs ?? []) {
      capas.push(
        new GeoJsonLayer<FeatureAgeb["properties"]>({
          id: `agebs-${grupo.id}`,
          data: featuresAgebs(grupo.filas) as any,
          filled: true,
          stroked: zoomCerca,
          getFillColor: (f) => {
            const nse = f.properties.nse ?? 30;
            return [VIOLETA[0], VIOLETA[1], VIOLETA[2], Math.round((0.08 + 0.45 * (nse / 100)) * 255)];
          },
          getLineColor: [VIOLETA[0], VIOLETA[1], VIOLETA[2], 110],
          getLineWidth: 0.7,
          lineWidthUnits: "pixels",
          pickable: true,
          autoHighlight: true,
          highlightColor: [39, 181, 226, 90],
          onHover: (info: PickingInfo) => {
            const p = (info.object as FeatureAgeb | undefined)?.properties;
            tooltipRef.current(
              p
                ? `AGEB ${escaparHtml(p.cvegeo)}<br/>población: ${p.pobtot?.toLocaleString("es-MX") ?? "—"}<br/>adultos 18+: ${p.p18?.toLocaleString("es-MX") ?? "—"}<br/>NSE proxy: ${p.nse ?? "—"}`
                : null,
              info.x,
              info.y
            );
          },
        })
      );
    }

    // polígonos de CP / coberturas (con selección y hover)
    if (poligonos && poligonos.length > 0) {
      const estiloDe = (p: PoligonoEscena): EstiloPoligono =>
        seleccion === p.id && p.estiloSel
          ? p.estiloSel
          : seleccion && p.estiloAtenuado
            ? p.estiloAtenuado
            : p.estilo;
      capas.push(
        new GeoJsonLayer<FeaturePoligono["properties"]>({
          id: "poligonos",
          data: featuresPoligonos(poligonos) as any,
          filled: true,
          stroked: true,
          getFillColor: (f) => {
            const e = estiloDe(f.properties.p);
            return rgba(e.fill, e.fillOpacity);
          },
          getLineColor: (f) => {
            const e = estiloDe(f.properties.p);
            return rgba(e.stroke, e.strokeOpacity);
          },
          getLineWidth: (f) => estiloDe(f.properties.p).weight,
          lineWidthUnits: "pixels",
          updateTriggers: {
            getFillColor: [seleccion],
            getLineColor: [seleccion],
            getLineWidth: [seleccion],
          },
          pickable: poligonos.some((p) => p.popupHtml || p.tooltipHtml || p.seleccionable),
          autoHighlight: poligonos.some((p) => p.hoverFillOpacity !== undefined),
          highlightColor: [255, 255, 255, 50],
          onHover: (info: PickingInfo) => {
            const p = (info.object as FeaturePoligono | undefined)?.properties.p;
            tooltipRef.current(p?.tooltipHtml ?? null, info.x, info.y);
          },
          onClick: (info: PickingInfo) => {
            const p = (info.object as FeaturePoligono | undefined)?.properties.p;
            if (!p?.popupHtml) return;
            if (p.seleccionable) {
              selRef.current = p.id;
              setSeleccion(p.id);
            }
            const c = info.coordinate;
            abrirPopupRef.current(
              p.popupHtml,
              c ? { lat: c[1], lng: c[0] } : (p.centro ?? CENTRO_INICIAL)
            );
          },
        })
      );
    }

    // geocercas: radios y rectángulos
    const formas: Forma[] = [];
    for (const c of circulos ?? []) {
      formas.push({
        polygon: anilloCirculo(c.lat, c.lng, c.radioM),
        linea: rgba(c.color, c.opacidad),
        relleno: rgba(c.color, c.fillOpacity),
        weight: c.weight,
        centro: { lat: c.lat, lng: c.lng },
      });
    }
    for (const r of rects ?? []) {
      formas.push({
        polygon: [
          [r.oeste, r.norte],
          [r.este, r.norte],
          [r.este, r.sur],
          [r.oeste, r.sur],
          [r.oeste, r.norte],
        ],
        linea: rgba(r.color, r.opacidad),
        relleno: rgba(r.fill, r.fillOpacity),
        weight: r.weight,
        popupHtml: r.popupHtml,
        centro: { lat: (r.norte + r.sur) / 2, lng: (r.este + r.oeste) / 2 },
      });
    }
    if (formas.length > 0) {
      capas.push(
        new PolygonLayer<Forma>({
          id: "geocercas",
          data: formas,
          getPolygon: (f) => f.polygon,
          getFillColor: (f) => f.relleno,
          getLineColor: (f) => f.linea,
          getLineWidth: (f) => f.weight,
          lineWidthUnits: "pixels",
          pickable: formas.some((f) => f.popupHtml),
          onClick: (info: PickingInfo) => {
            const f = info.object as Forma | undefined;
            if (f?.popupHtml) abrirPopupRef.current(f.popupHtml, f.centro);
          },
        })
      );
    }

    // líneas pantalla→PDV
    if (lineas && lineas.length > 0) {
      type Linea = NonNullable<EscenaGoogle["lineas"]>[number];
      capas.push(
        new LineLayer<Linea>({
          id: "lineas",
          data: lineas,
          getSourcePosition: (l) => [l.a.lng, l.a.lat],
          getTargetPosition: (l) => [l.b.lng, l.b.lat],
          getColor: (l) => rgba(l.color, l.opacidad),
          getWidth: (l) => l.weight,
          widthUnits: "pixels",
          pickable: lineas.some((l) => l.etiqueta && !l.etiquetaFija),
          onClick: (info: PickingInfo) => {
            const l = info.object as Linea | undefined;
            if (l?.etiqueta && !l.etiquetaFija && info.coordinate) {
              abrirPopupRef.current(
                `<span style="font-size:11px">${escaparHtml(l.etiqueta)}</span>`,
                { lat: info.coordinate[1], lng: info.coordinate[0] }
              );
            }
          },
        })
      );
    }

    // nubes masivas (inventario OOH, localidades)
    type PuntoNube = NubePuntos["puntos"][number];
    const nubesTodas: NubePuntos[] = [...(nubes ?? [])];
    if (markersEnGpu && markers) {
      // demasiados puntos para el DOM: los markers pasan a GPU
      nubesTodas.push({
        id: "markers-gpu",
        radioPx: 4.5,
        opacidad: 0.85,
        puntos: markers.map((m) => ({
          lng: m.lng,
          lat: m.lat,
          color: m.borrado ? "#9ca3af" : m.fill,
        })),
        popup: (i) => {
          const m = markers[i];
          return m.tarjeta ? htmlTarjeta(m.tarjeta, m, false) : (m.popupHtml ?? "");
        },
      });
    }
    for (const n of nubesTodas) {
      capas.push(
        new ScatterplotLayer<PuntoNube>({
          id: `nube-${n.id}`,
          data: n.puntos,
          getPosition: (p) => [p.lng, p.lat],
          getFillColor: (p) => rgba(p.color, n.opacidad ?? 0.85),
          getRadius: n.radioPx,
          radiusUnits: "pixels",
          stroked: n.radioPx >= 4,
          getLineColor: [255, 255, 255, 220],
          getLineWidth: 1,
          lineWidthUnits: "pixels",
          pickable: true,
          onClick: (info: PickingInfo) => {
            const p = info.object as PuntoNube | undefined;
            if (!p) return;
            const html = n.popup ? n.popup(info.index) : p.html;
            if (html) abrirPopupRef.current(html, { lat: p.lat, lng: p.lng });
          },
        })
      );
    }

    overlay.setProps({ layers: capas });
    if (!(agebs?.length || poligonos?.length)) tooltipRef.current(null);
  }, [listo, circulos, rects, lineas, poligonos, agebs, nubes, markers, markersEnGpu, seleccion, zoomCerca]);

  // ---- PUNTOS (AdvancedMarkerElement + clustering) y etiquetas
  const { agrupar, colorCluster } = escena;
  useEffect(() => {
    const mapa = mapaRef.current;
    if (!mapa || !listo || !window.google?.maps?.marker) return;
    const { AdvancedMarkerElement } = google.maps.marker;
    const sueltos: google.maps.marker.AdvancedMarkerElement[] = [];
    const agrupables: google.maps.marker.AdvancedMarkerElement[] = [];
    const lista = markersEnGpu ? [] : (markers ?? []);
    const conCluster = Boolean(agrupar) && lista.length > UMBRAL_CLUSTER;

    for (const m of lista) {
      const clicable = Boolean(m.tarjeta || m.popupHtml);
      const enCluster = conCluster && !m.borrado;
      const o = new AdvancedMarkerElement({
        map: enCluster ? null : mapa,
        position: { lat: m.lat, lng: m.lng },
        content: elementoMarker(m),
        zIndex: m.borrado ? -1 : m.zIndex,
        gmpClickable: clicable,
      });
      if (clicable) {
        o.addListener("click", () => {
          if (m.tarjeta) {
            abrirPopupRef.current(
              nodoTarjeta(m.tarjeta, m, Boolean(m.borrado), () =>
                setStreetView({ lat: m.lat, lng: m.lng, nombre: m.tarjeta!.nombre })
              ),
              m
            );
          } else {
            abrirPopupRef.current(m.popupHtml!, m);
          }
        });
      }
      (enCluster ? agrupables : sueltos).push(o);
    }

    // etiquetas fijas: centro de CP y km de las líneas
    const etiqueta = (texto: string, clase: string, pos: LatLng) => {
      const el = document.createElement("div");
      el.className = clase;
      el.textContent = texto;
      sueltos.push(
        new AdvancedMarkerElement({
          map: mapa,
          position: pos,
          content: el,
          gmpClickable: false,
          })
      );
    };
    for (const p of poligonos ?? []) {
      if (p.etiquetaCentro && p.centro) etiqueta(p.etiquetaCentro, "gmap-etiqueta-cp", p.centro);
    }
    for (const l of lineas ?? []) {
      if (l.etiqueta && l.etiquetaFija) {
        etiqueta(l.etiqueta, "gmap-etiqueta-linea", {
          lat: (l.a.lat + l.b.lat) / 2,
          lng: (l.a.lng + l.b.lng) / 2,
        });
      }
    }

    let clusterer: MarkerClusterer | null = null;
    if (agrupables.length > 0) {
      const color = colorCluster ?? "#f52d87";
      clusterer = new MarkerClusterer({
        map: mapa,
        markers: agrupables,
        algorithm: new SuperClusterAlgorithm({ radius: 48, minPoints: 3, maxZoom: 15 }),
        renderer: {
          render: ({ count, position }) => {
            const el = document.createElement("div");
            const d = Math.min(56, 30 + Math.round(Math.log10(count) * 10));
            el.className = "gmap-cluster";
            el.style.width = `${d}px`;
            el.style.height = `${d}px`;
            el.style.borderColor = color;
            el.style.background = rgbaCss(color, 0.2);
            el.textContent = count.toLocaleString("es-MX");
            return new AdvancedMarkerElement({
              position,
              content: el,
              zIndex: 500,
                  });
          },
        },
      });
    }

    return () => {
      if (clusterer) {
        clusterer.clearMarkers();
        clusterer.setMap(null);
      }
      for (const o of sueltos) o.map = null;
      for (const o of agrupables) o.map = null;
    };
  }, [listo, markers, markersEnGpu, agrupar, colorCluster, poligonos, lineas]);

  // ---- encuadre y foco
  useEffect(() => {
    const mapa = mapaRef.current;
    if (!mapa || !listo) return;
    if (escena.foco) {
      mapa.panTo({ lat: escena.foco.lat, lng: escena.foco.lng });
      mapa.setZoom(escena.foco.zoom ?? 14);
      return;
    }
    if (escena.encuadre.length === 0) return;
    if (encuadreHechoRef.current === escena.encuadreKey) return;
    encuadreHechoRef.current = escena.encuadreKey;
    if (escena.encuadre.length === 1) {
      mapa.setCenter(escena.encuadre[0]);
      mapa.setZoom(escena.zoomPuntoUnico ?? 14);
      return;
    }
    const bounds = new google.maps.LatLngBounds();
    escena.encuadre.forEach((p) => bounds.extend(p));
    mapa.fitBounds(bounds, 36);
  }, [listo, escena.foco, escena.encuadreKey, escena.encuadre, escena.zoomPuntoUnico]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div ref={divRef} className="h-full w-full" />
      <div ref={tipRef} className="gmap-tooltip" style={{ display: "none" }} />
      {streetView && (
        <PanelStreetView
          punto={streetView}
          contexto={contexto}
          onCerrar={() => setStreetView(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------
// tarjeta del punto
// ---------------------------------------------------------------

function htmlTarjeta(t: TarjetaPunto, pos: LatLng, borrado: boolean): string {
  const partes = [
    `<div class="gmap-tarjeta"><strong>${escaparHtml(t.nombre)}</strong>`,
  ];
  if (borrado) partes.push(`<div class="gmap-tarjeta-borrado">✕ Borrado en revisión — no cuenta para el plan</div>`);
  if (t.direccion) partes.push(`<div>${escaparHtml(t.direccion)}</div>`);
  if (typeof t.rating === "number") {
    partes.push(
      `<div class="gmap-tarjeta-rating">★ ${t.rating.toLocaleString("es-MX", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}${typeof t.resenas === "number" ? ` · ${t.resenas.toLocaleString("es-MX")} reseñas` : ""}</div>`
    );
  }
  (t.notas ?? []).forEach((n, i) =>
    partes.push(
      `<div${i === 0 && t.color ? ` style="color:${t.color}"` : ' class="gmap-tarjeta-nota"'}>${escaparHtml(n)}</div>`
    )
  );
  partes.push(
    `<div class="gmap-tarjeta-acciones"><a href="${ligaMaps(pos.lat, pos.lng, t.placeId)}" target="_blank" rel="noopener noreferrer">Ver en Google Maps ↗</a><button type="button" data-sv="1">Ver Street View</button></div></div>`
  );
  return partes.join("");
}

function nodoTarjeta(
  t: TarjetaPunto,
  pos: LatLng,
  borrado: boolean,
  onStreetView: () => void
): HTMLElement {
  const nodo = document.createElement("div");
  nodo.className = "gmap-popup";
  nodo.innerHTML = htmlTarjeta(t, pos, borrado);
  nodo.querySelector("[data-sv]")?.addEventListener("click", onStreetView);
  return nodo;
}

// ---------------------------------------------------------------
// panel embebido de Street View
// ---------------------------------------------------------------

function PanelStreetView({
  punto,
  contexto,
  onCerrar,
}: {
  punto: PuntoStreetView;
  contexto: string;
  onCerrar: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [estado, setEstado] = useState<"buscando" | "listo" | "sin_cobertura">("buscando");

  useEffect(() => {
    let vivo = true;
    let pano: google.maps.StreetViewPanorama | null = null;
    setEstado("buscando");
    new google.maps.StreetViewService()
      .getPanorama({
        location: { lat: punto.lat, lng: punto.lng },
        radius: 120,
        preference: google.maps.StreetViewPreference.NEAREST,
        sources: [google.maps.StreetViewSource.OUTDOOR],
      })
      .then(({ data }) => {
        if (!vivo || !ref.current || !data.location?.pano) return;
        const origen = data.location.latLng;
        pano = new google.maps.StreetViewPanorama(ref.current, {
          pano: data.location.pano,
          pov: {
            heading: origen
              ? rumbo({ lat: origen.lat(), lng: origen.lng() }, punto)
              : 0,
            pitch: 0,
          },
          zoom: 0,
          addressControl: false,
          fullscreenControl: true,
          motionTracking: false,
        });
        registrarUsoMapa("street_view", `Street View · ${contexto}`);
        setEstado("listo");
      })
      .catch(() => {
        if (vivo) setEstado("sin_cobertura");
      });
    return () => {
      vivo = false;
      pano?.setVisible(false);
    };
  }, [punto, contexto]);

  return (
    <div className="gmap-streetview">
      <div className="gmap-streetview-barra">
        <span className="truncate">Street View · {punto.nombre}</span>
        <button type="button" onClick={onCerrar} aria-label="Cerrar Street View">
          ✕
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={ref} className="h-full w-full" />
        {estado !== "listo" && (
          <div className="absolute inset-0 flex items-center justify-center bg-fondo px-6 text-center text-xs text-texto-terciario">
            {estado === "buscando"
              ? "Buscando Street View…"
              : "Google no tiene Street View a menos de 120 m de este punto."}
          </div>
        )}
      </div>
    </div>
  );
}
