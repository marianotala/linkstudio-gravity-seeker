"use client";

// Mapa del PROYECTO (Planner F2): pinta todos los levantamientos
// visibles con color por ROL (propios en espectro cian, competencia en
// magenta/cálidos). SOLO se importa con dynamic ssr:false.

import { useEffect, useMemo } from "react";
import {
  CircleMarker,
  GeoJSON,
  MapContainer,
  Polyline,
  Popup,
  Rectangle,
  TileLayer,
  useMap,
} from "react-leaflet";
import L from "leaflet";
import { useState } from "react";
import "leaflet/dist/leaflet.css";
import { TILES, TILES_OSM_OSCURO, USA_CARTO } from "@/lib/basemap";
import type { LatLng } from "@/lib/types";

const CENTRO_INICIAL: [number, number] = [19.4326, -99.1332];
/** Tope de markers por capa (el detalle completo vive en los exports). */
const MAX_PUNTOS_CAPA = 1500;

export interface PuntoCapa {
  lat: number;
  lng: number;
  nombre: string;
  direccion?: string | null;
  /** Para la tarjeta del punto (liga a Google Maps y rating). */
  placeId?: string | null;
  rating?: number | null;
  resenas?: number | null;
}

export interface CapaProyecto {
  id: string;
  nombre: string;
  color: string;
  puntos: PuntoCapa[];
  /** Radio del levantamiento en metros (se pinta alrededor de cada
   * punto cuando el toggle "Radios" está encendido). */
  radioM?: number;
  /** Puntos borrados en revisión: gris con tache (solo Google Maps). */
  borrados?: PuntoCapa[];
  /** Pantallas OOH: markers CUADRADOS (iconografía de pantallas). */
  cuadrados?: boolean;
  /** Líneas pantalla→PDV del cruce OOH (visibles con el survey). */
  lineas?: { a: { lat: number; lng: number }; b: { lat: number; lng: number } }[];
  /** Polígonos (Geo-Targeting: CPs de cobertura) pintados con el color
   * de la capa; nombre para el popup y bbox para el encuadre. */
  poligonos?: {
    nombre: string;
    detalle?: string;
    geometria: Record<string, unknown>;
    bbox?: { north: number; south: number; east: number; west: number };
  }[];
}

function Encuadre({
  capas,
  foco,
}: {
  capas: CapaProyecto[];
  foco: LatLng | null;
}) {
  const map = useMap();
  useEffect(() => {
    if (foco) map.flyTo([foco.lat, foco.lng], 13, { duration: 0.6 });
  }, [foco, map]);
  useEffect(() => {
    if (foco) return;
    const puntos: [number, number][] = [];
    capas.forEach((c) => {
      c.puntos.slice(0, 500).forEach((p) => puntos.push([p.lat, p.lng]));
      (c.poligonos ?? []).slice(0, 500).forEach((pg) => {
        if (pg.bbox) {
          puntos.push([pg.bbox.south, pg.bbox.west], [pg.bbox.north, pg.bbox.east]);
        }
      });
    });
    if (puntos.length === 0) return;
    map.fitBounds(L.latLngBounds(puntos).pad(0.15));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capas.map((c) => c.id).join(","), map]);
  return null;
}

export default function PlannerMapa({
  capas,
  foco,
}: {
  capas: CapaProyecto[];
  foco: LatLng | null;
}) {
  const [tilesCaidos, setTilesCaidos] = useState(false);
  const tiles = tilesCaidos ? TILES_OSM_OSCURO : TILES;

  const visibles = useMemo(
    () =>
      capas.map((c) => ({
        ...c,
        puntos: c.puntos.slice(0, MAX_PUNTOS_CAPA),
        recortados: Math.max(0, c.puntos.length - MAX_PUNTOS_CAPA),
      })),
    [capas]
  );

  return (
    <MapContainer
      center={CENTRO_INICIAL}
      zoom={11}
      className="h-full w-full"
      zoomControl={true}
      attributionControl={true}
    >
      <TileLayer
        key={tiles.url}
        url={tiles.url}
        attribution={tiles.attribution}
        subdomains={tiles.subdomains}
        maxZoom={tiles.maxZoom}
        className={tiles.className}
        eventHandlers={{
          tileerror: () => {
            if (USA_CARTO && !tilesCaidos) setTilesCaidos(true);
          },
        }}
      />
      {/* polígonos (CPs de cobertura del Geo-Targeting) al fondo */}
      {visibles.map((c) =>
        (c.poligonos ?? []).slice(0, 600).map((pg, i) => (
          <GeoJSON
            key={`${c.id}-pg-${i}-${pg.nombre}`}
            data={pg.geometria as unknown as GeoJSON.GeoJsonObject}
            style={{
              color: c.color,
              weight: 1.5,
              opacity: 0.9,
              fillColor: c.color,
              fillOpacity: 0.12,
            }}
          >
            <Popup>
              <div className="font-mono text-xs">
                <strong>{pg.nombre}</strong>
                {pg.detalle && <div>{pg.detalle}</div>}
                <div style={{ color: c.color }}>{c.nombre}</div>
              </div>
            </Popup>
          </GeoJSON>
        ))
      )}
      {/* líneas pantalla→PDV (cruce OOH) debajo de los markers */}
      {visibles.map((c) =>
        (c.lineas ?? []).slice(0, 2000).map((l, i) => (
          <Polyline
            key={`${c.id}-l-${i}`}
            positions={[
              [l.a.lat, l.a.lng],
              [l.b.lat, l.b.lng],
            ]}
            pathOptions={{ color: c.color, weight: 1.2, opacity: 0.5, dashArray: "4 5" }}
          />
        ))
      )}
      {visibles.map((c) =>
        c.puntos.map((p, i) => {
          const popup = (
            <Popup>
              <div className="font-mono text-xs">
                <strong>{p.nombre}</strong>
                {p.direccion && <div>{p.direccion}</div>}
                <div style={{ color: c.color }}>{c.nombre}</div>
              </div>
            </Popup>
          );
          if (c.cuadrados) {
            // pantalla OOH: cuadrito (≈100 m de lado, legible al zoom)
            const d = 0.0006;
            return (
              <Rectangle
                key={`${c.id}-${i}`}
                bounds={[
                  [p.lat - d, p.lng - d],
                  [p.lat + d, p.lng + d],
                ]}
                pathOptions={{
                  color: "#ffffff",
                  weight: 1,
                  fillColor: c.color,
                  fillOpacity: 1,
                }}
              >
                {popup}
              </Rectangle>
            );
          }
          return (
            <CircleMarker
              key={`${c.id}-${i}`}
              center={[p.lat, p.lng]}
              radius={5}
              pathOptions={{
                color: "#ffffff",
                weight: 1,
                fillColor: c.color,
                fillOpacity: 0.9,
              }}
            >
              {popup}
            </CircleMarker>
          );
        })
      )}
      <Encuadre capas={visibles} foco={foco} />
    </MapContainer>
  );
}
