"use client";

// Mapa del PROYECTO sobre Google Maps (Map ID): pinta los
// levantamientos visibles con color por capa — puntos con tarjeta y
// Street View, radios, pantallas OOH cuadradas, líneas pantalla→PDV y
// polígonos de CP (Geo-Targeting) — más las capas pesadas de contexto
// que se encienden aquí mismo: AGEBs, localidades rurales e inventario
// OOH (deck.gl). Los puntos borrados en revisión van en gris con tache.

import { useMemo, useState } from "react";
import MapaGoogleEscena, { type EscenaGoogle } from "./MapaGoogleEscena";
import { escaparHtml } from "@/lib/gmaps";
import { useCapasPesadas, type ClaveCapa } from "@/lib/capas-mapa";
import type { CapaProyecto } from "./mapa-tipos";
import type { LatLng } from "@/lib/types";

const MAX_PUNTOS_CAPA = 1500;
/** Con más radios que esto no se pintan (a esa escala no se leen). */
const MAX_RADIOS = 3000;

const htmlPunto = (
  nombre: string,
  direccion: string | null | undefined,
  capa: string,
  color: string
) =>
  `<div style="font-size:12px"><strong>${escaparHtml(nombre)}</strong>${direccion ? `<div>${escaparHtml(direccion)}</div>` : ""}<div style="color:${color}">${escaparHtml(capa)}</div></div>`;

const TOGGLES: { clave: ClaveCapa; etiqueta: string }[] = [
  { clave: "agebs", etiqueta: "AGEBs (NSE)" },
  { clave: "localidades", etiqueta: "Localidades rurales" },
  { clave: "pantallas", etiqueta: "Inventario OOH" },
];

export default function PlannerMapaGoogle({
  capas,
  foco,
  agebsInicial = false,
}: {
  capas: CapaProyecto[];
  foco: LatLng | null;
  agebsInicial?: boolean;
}) {
  const [verRadios, setVerRadios] = useState(true);
  const [activas, setActivas] = useState<Record<ClaveCapa, boolean>>({
    agebs: agebsInicial,
    localidades: false,
    pantallas: false,
  });
  const pesadas = useCapasPesadas(activas);
  const hayRadios = capas.some((c) => (c.radioM ?? 0) > 0 && c.puntos.length > 0);

  const base = useMemo(() => {
    const e: Required<
      Pick<EscenaGoogle, "markers" | "lineas" | "poligonos" | "rects" | "circulos">
    > = {
      markers: [],
      lineas: [],
      poligonos: [],
      rects: [],
      circulos: [],
    };
    const encuadre: LatLng[] = [];
    const totalRadios = capas.reduce(
      (t, c) => t + ((c.radioM ?? 0) > 0 ? Math.min(c.puntos.length, MAX_PUNTOS_CAPA) : 0),
      0
    );

    capas.forEach((c) => {
      // polígonos (CPs de cobertura del Geo-Targeting) al fondo
      (c.poligonos ?? []).slice(0, 600).forEach((pg, i) => {
        e.poligonos.push({
          id: `${c.id}-pg-${i}`,
          geojson: pg.geometria,
          estilo: {
            stroke: c.color,
            strokeOpacity: 0.9,
            weight: 1.5,
            fill: c.color,
            fillOpacity: 0.12,
          },
          popupHtml: htmlPunto(pg.nombre, pg.detalle, c.nombre, c.color),
        });
        if (pg.bbox) {
          encuadre.push(
            { lat: pg.bbox.south, lng: pg.bbox.west },
            { lat: pg.bbox.north, lng: pg.bbox.east }
          );
        }
      });
      // líneas pantalla→PDV (cruce OOH)
      (c.lineas ?? []).slice(0, 2000).forEach((l, i) => {
        e.lineas.push({
          id: `${c.id}-l-${i}`,
          a: l.a,
          b: l.b,
          color: c.color,
          weight: 1.2,
          opacidad: 0.5,
        });
      });
      // puntos (tope por capa; el detalle completo vive en los exports)
      c.puntos.slice(0, MAX_PUNTOS_CAPA).forEach((p, i) => {
        if (verRadios && (c.radioM ?? 0) > 0 && totalRadios <= MAX_RADIOS) {
          e.circulos.push({
            id: `${c.id}-r-${i}`,
            lat: p.lat,
            lng: p.lng,
            radioM: c.radioM!,
            color: c.colorRadio ?? c.color,
            opacidad: 0.55,
            weight: 1,
            fillOpacity: c.radioRelleno ?? 0.05,
          });
        }
        if (c.cuadrados) {
          // pantalla OOH: cuadrito (≈100 m de lado, legible al zoom)
          const d = 0.0006;
          e.rects.push({
            id: `${c.id}-${i}`,
            norte: p.lat + d,
            sur: p.lat - d,
            este: p.lng + d,
            oeste: p.lng - d,
            color: "#ffffff",
            weight: 1,
            opacidad: 1,
            fill: c.color,
            fillOpacity: 1,
            popupHtml: htmlPunto(p.nombre, p.direccion, c.nombre, c.color),
          });
        } else {
          e.markers.push({
            id: `${c.id}-${i}`,
            lat: p.lat,
            lng: p.lng,
            stroke: "#ffffff",
            strokeWeight: 1,
            fill: c.color,
            fillOpacity: 0.9,
            radioPx: 5.5,
            tarjeta: {
              nombre: p.nombre,
              direccion: p.direccion,
              rating: p.rating,
              resenas: p.resenas,
              placeId: p.placeId,
              notas: [c.nombre],
              color: c.color,
            },
          });
        }
      });
      // borrados en revisión: gris con tache (no cuentan para nada)
      (c.borrados ?? []).slice(0, MAX_PUNTOS_CAPA).forEach((p, i) => {
        e.markers.push({
          id: `${c.id}-x-${i}`,
          lat: p.lat,
          lng: p.lng,
          stroke: "#9ca3af",
          strokeWeight: 1,
          fill: "#e5e7eb",
          fillOpacity: 1,
          radioPx: 6.5,
          borrado: true,
          tarjeta: {
            nombre: p.nombre,
            direccion: p.direccion,
            placeId: p.placeId,
            notas: [c.nombre],
          },
        });
      });
      c.puntos.slice(0, 500).forEach((p) => encuadre.push(p));
    });

    return { ...e, encuadre, encuadreKey: capas.map((c) => c.id).join(",") };
  }, [capas, verRadios]);

  const escena = useMemo<EscenaGoogle>(
    () => ({
      ...base,
      agrupar: true,
      colorCluster: "#111111",
      agebs: pesadas.agebs,
      nubes: pesadas.nubes,
      onVista: pesadas.onVista,
      foco: foco ? { ...foco, zoom: 13 } : null,
    }),
    [base, pesadas.agebs, pesadas.nubes, pesadas.onVista, foco]
  );

  return (
    <div className="relative h-full w-full">
      <MapaGoogleEscena escena={escena} contexto="mapa del plan" />
      <div className="absolute bottom-3 left-3 z-[4] flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-1.5">
        {hayRadios && (
          <BotonCapa activo={verRadios} onClick={() => setVerRadios((v) => !v)}>
            Radios
          </BotonCapa>
        )}
        {TOGGLES.map((t) => (
          <BotonCapa
            key={t.clave}
            activo={activas[t.clave]}
            onClick={() => setActivas((a) => ({ ...a, [t.clave]: !a[t.clave] }))}
          >
            {t.etiqueta}
            {activas[t.clave] && pesadas.conteo[t.clave] > 0
              ? ` · ${pesadas.conteo[t.clave].toLocaleString("es-MX")}`
              : ""}
          </BotonCapa>
        ))}
        {pesadas.cargando && (
          <span className="rounded-full bg-panel/90 px-2.5 py-1 text-[10px] font-medium text-texto-secundario shadow">
            Cargando capa…
          </span>
        )}
        {pesadas.error && (
          <span className="rounded-full bg-panel/90 px-2.5 py-1 text-[10px] font-medium text-magenta shadow">
            {pesadas.error}
          </span>
        )}
      </div>
    </div>
  );
}

function BotonCapa({
  activo,
  onClick,
  children,
}: {
  activo: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={activo}
      className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold shadow transition-colors ${
        activo
          ? "border-violeta bg-violeta text-white"
          : "border-linea bg-panel/95 text-texto-secundario hover:bg-superficie-hover"
      }`}
    >
      {children}
    </button>
  );
}
