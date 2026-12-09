"use client";

// Mapa del BUSCADOR sobre Google Maps (estilo claro, brand V2): misma
// simbología y comportamiento que el MapViewLeaflet de respaldo —
// orígenes en azul con radio, zonas en morado, POIs magenta/naranja
// por fuente, celdas de censo, polígonos de CP interactivos, AGEBs
// (deck.gl) y clustering de markers. SOLO se importa con dynamic ssr:false.

import { useMemo } from "react";
import MapaGoogleEscena, {
  type EscenaGoogle,
  type FilaAgeb,
  type TarjetaPunto,
} from "./MapaGoogleEscena";
import { escaparHtml } from "@/lib/gmaps";
import { etiquetaOrigen } from "@/lib/geo";
import type { MapViewProps } from "./MapViewLeaflet";
import type { CpPoligono, Origin, Poi } from "@/lib/types";

const CIAN = "#27b5e2";
const MAGENTA = "#f52d87";
const VIOLETA = "#9966f2";
const NARANJA = "#e2711d"; // POIs de DENUE (INEGI)

const UMBRAL_CLUSTER = 300;

function colorPoi(fuente: string): { color: string; fillColor: string } {
  if (fuente === "denue") return { color: NARANJA, fillColor: NARANJA };
  if (fuente === "ambas") return { color: NARANJA, fillColor: MAGENTA };
  return { color: MAGENTA, fillColor: MAGENTA };
}

const tarjetaOrigen = (o: Origin, i: number): TarjetaPunto => ({
  nombre: etiquetaOrigen(o, i),
  direccion: o.direccion,
  notas: [`${o.lat.toFixed(6)}, ${o.lng.toFixed(6)}`],
});

const tarjetaPoi = (p: Poi): TarjetaPunto => ({
  nombre: p.nombre,
  direccion: p.direccion,
  placeId: p.fuente === "denue" ? null : p.placeId,
  notas: [
    `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)} · ${p.distancia} m`,
    `fuente: ${p.fuente.toUpperCase()}${p.estrato ? ` · ${p.estrato}` : ""}`,
    ...(p.capa ? [`capa: ${p.capa}`] : []),
    ...(p.actividad ? [p.actividad] : []),
  ],
});

/** Popup del polígono de CP (mismo contenido que el Leaflet). */
function popupCp(c: CpPoligono, poblacion?: number): string {
  const colonias = (c.colonias ?? []).slice(0, 5);
  const total = c.total_colonias ?? colonias.length;
  const extra = total - colonias.length;
  const partes = [
    `<div style="font-family:var(--font-sans),sans-serif;font-size:12px;min-width:170px;max-width:230px">`,
    `<div style="font-size:20px;font-weight:800;letter-spacing:0.04em">${escaparHtml(c.codigo_postal)}</div>`,
  ];
  if (colonias.length > 0) {
    partes.push(
      `<div style="margin-top:4px;line-height:1.5">${colonias.map(escaparHtml).join(", ")}${extra > 0 ? ` <span style="opacity:0.6">+${extra} más</span>` : ""}</div>`
    );
  }
  if (c.municipio || c.estado) {
    partes.push(
      `<div style="margin-top:4px;opacity:0.75">${escaparHtml([c.municipio, c.estado].filter(Boolean).join(" · "))}</div>`
    );
  }
  if (poblacion !== undefined) {
    partes.push(
      `<div style="margin-top:4px;color:#9966f2">población: ${poblacion.toLocaleString("es-MX")}</div>`
    );
  }
  partes.push(`</div>`);
  return partes.join("");
}

export default function MapViewGoogle(props: MapViewProps) {
  const {
    mode,
    origenes,
    zona,
    zonas,
    radio,
    pois,
    foco,
    celdas,
    radioCelda,
    agebs,
    cps,
    etiquetasCp,
    poblacionCp,
    colorPorCapa,
  } = props;
  // AGEBs con identidad estable: deck.gl no re-tesela entre renders
  const capaAgebs = useMemo<NonNullable<EscenaGoogle["agebs"]>>(
    () =>
      agebs && agebs.length > 0
        ? [
            {
              id: "busqueda",
              filas: agebs.map(
                (a): FilaAgeb => [a.cvegeo, a.pobtot, null, a.nse_proxy, a.geometria]
              ),
            },
          ]
        : [],
    [agebs]
  );

  const base = useMemo(() => {
    const e: Required<
      Pick<
        EscenaGoogle,
        "circulos" | "rects" | "markers" | "poligonos" | "lineas"
      >
    > &
      EscenaGoogle = {
      circulos: [],
      rects: [],
      markers: [],
      poligonos: [],
      lineas: [],
      encuadre: [],
      encuadreKey: "",
    };

    // ---- orígenes (los radios solo bajo el umbral: con miles no se
    //      leen; los markers se agrupan solos al alejar el zoom)
    if (mode === "origins") {
      const pocos = origenes.length <= UMBRAL_CLUSTER;
      origenes.forEach((o, i) => {
        if (pocos) {
          e.circulos.push({
            id: `or-${i}`,
            lat: o.lat,
            lng: o.lng,
            radioM: radio,
            color: CIAN,
            opacidad: 0.55,
            weight: 1,
            fillOpacity: 0.06,
          });
        }
        e.markers.push({
          id: `o-${i}`,
          lat: o.lat,
          lng: o.lng,
          stroke: CIAN,
          strokeWeight: 2,
          fill: "#ffffff",
          fillOpacity: 1,
          radioPx: pocos ? 6 : 5,
          tarjeta: tarjetaOrigen(o, i),
          zIndex: 10,
        });
      });
    }

    // ---- modo CP: polígonos interactivos con selección y hover
    if (mode === "cp") {
      (cps ?? []).forEach((c) => {
        if (!c.geometria) return;
        const centro = {
          lat: (c.bbox.north + c.bbox.south) / 2,
          lng: (c.bbox.east + c.bbox.west) / 2,
        };
        e.poligonos.push({
          id: `cp-${c.codigo_postal}`,
          geojson: c.geometria,
          estilo: {
            stroke: VIOLETA,
            strokeOpacity: 0.9,
            weight: 2,
            fill: VIOLETA,
            fillOpacity: 0.16,
          },
          estiloSel: {
            stroke: CIAN,
            strokeOpacity: 1,
            weight: 3,
            fill: VIOLETA,
            fillOpacity: 0.3,
          },
          estiloAtenuado: {
            stroke: VIOLETA,
            strokeOpacity: 0.45,
            weight: 1.5,
            fill: VIOLETA,
            fillOpacity: 0.06,
          },
          hoverFillOpacity: 0.24,
          seleccionable: true,
          popupHtml: popupCp(c, poblacionCp?.[c.codigo_postal]),
          etiquetaCentro: etiquetasCp ? c.codigo_postal : undefined,
          centro,
        });
      });
    }

    // ---- celdas del censo (marca/territorial)
    if (mode === "census" || mode === "territorial") {
      (celdas ?? []).forEach((c, i) => {
        e.circulos.push({
          id: `celda-${i}`,
          lat: c.lat,
          lng: c.lng,
          radioM: radioCelda ?? 2000,
          color: CIAN,
          opacidad: 0.35,
          weight: 0.8,
          fillOpacity: 0.03,
        });
      });
    }

    // ---- zonas por límites reales
    if (mode === "zone") {
      (zonas ?? []).forEach((z, i) => {
        if (z.viewport) {
          e.rects.push({
            id: `z-${i}`,
            norte: z.viewport.north,
            sur: z.viewport.south,
            este: z.viewport.east,
            oeste: z.viewport.west,
            color: VIOLETA,
            weight: 1.5,
            opacidad: 0.7,
            fill: VIOLETA,
            fillOpacity: 0.06,
            punteado: true,
          });
        }
        e.markers.push({
          id: `zm-${i}`,
          lat: z.lat,
          lng: z.lng,
          stroke: VIOLETA,
          strokeWeight: 2,
          fill: "#ffffff",
          fillOpacity: 1,
          radioPx: 7,
          popupHtml: `<div style="font-family:var(--font-sans),sans-serif;font-size:12px"><strong>${escaparHtml(z.nombre ?? `Zona ${i + 1}`)}</strong><div>${z.lat.toFixed(6)}, ${z.lng.toFixed(6)}</div></div>`,
        });
      });
    }

    // ---- centro del censo de marca/territorial
    if ((mode === "census" || mode === "territorial") && zona) {
      if (radio > 0) {
        e.circulos.push({
          id: "zona-radio",
          lat: zona.lat,
          lng: zona.lng,
          radioM: radio,
          color: VIOLETA,
          opacidad: 0.7,
          weight: 1.5,
          fillOpacity: 0.07,
        });
      }
      e.markers.push({
        id: "zona-centro",
        lat: zona.lat,
        lng: zona.lng,
        stroke: VIOLETA,
        strokeWeight: 2,
        fill: "#ffffff",
        fillOpacity: 1,
        radioPx: 7,
        popupHtml: `<div style="font-family:var(--font-sans),sans-serif;font-size:12px"><strong>${escaparHtml(zona.nombre ?? "Zona")}</strong><div>${zona.lat.toFixed(6)}, ${zona.lng.toFixed(6)}</div></div>`,
      });
    }

    // ---- POIs (con tarjeta y Street View)
    pois.forEach((p) => {
      const colorCapa = p.capa ? colorPorCapa?.[p.capa] : undefined;
      const c = colorCapa
        ? { color: colorCapa, fillColor: colorCapa }
        : colorPoi(p.fuente);
      e.markers.push({
        id: `poi-${p.capa ?? ""}:${p.placeId}`,
        lat: p.lat,
        lng: p.lng,
        stroke: c.color,
        strokeWeight: p.fuente === "ambas" ? 2 : 1.5,
        fill: c.fillColor,
        fillOpacity: 0.75,
        radioPx: 5,
        tarjeta: tarjetaPoi(p),
      });
    });

    // ---- encuadre (misma lógica que el Leaflet)
    const puntos: { lat: number; lng: number }[] = [];
    if (mode === "origins") {
      origenes.forEach((o) => puntos.push(o));
    } else if (mode === "zone") {
      (zonas ?? []).forEach((z) => {
        if (z.viewport) {
          puntos.push(
            { lat: z.viewport.south, lng: z.viewport.west },
            { lat: z.viewport.north, lng: z.viewport.east }
          );
        } else puntos.push(z);
      });
    } else if (mode === "cp") {
      (cps ?? []).forEach((c) => {
        puntos.push(
          { lat: c.bbox.south, lng: c.bbox.west },
          { lat: c.bbox.north, lng: c.bbox.east }
        );
      });
    } else if (zona) {
      puntos.push(zona);
    }
    (celdas ?? []).forEach((c) => puntos.push(c));
    pois.forEach((p) => puntos.push(p));
    e.encuadre = puntos;
    e.encuadreKey = [
      mode,
      origenes.length,
      zonas?.length ?? 0,
      pois.length,
      celdas?.length ?? 0,
      cps?.length ?? 0,
      zona ? `${zona.lat},${zona.lng}` : "",
      puntos[0] ? `${puntos[0].lat},${puntos[0].lng}` : "",
    ].join("|");
    e.zoomPuntoUnico = radio >= 5000 ? 12 : radio >= 2000 ? 13 : 14;
    e.agrupar = true;
    e.colorCluster = mode === "origins" && pois.length === 0 ? CIAN : MAGENTA;
    return e;
  }, [
    mode,
    origenes,
    zona,
    zonas,
    radio,
    pois,
    celdas,
    radioCelda,
    cps,
    etiquetasCp,
    poblacionCp,
    colorPorCapa,
  ]);

  const escena = useMemo<EscenaGoogle>(
    () => ({
      ...base,
      agebs: capaAgebs,
      foco: foco ? { ...foco, zoom: 17 } : null,
    }),
    [base, capaAgebs, foco]
  );

  return <MapaGoogleEscena escena={escena} contexto="mapa del buscador" />;
}
