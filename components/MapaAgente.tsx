"use client";

// Vista de un mapa creado por el agente (render_mapa): los puntos se
// agrupan por `capa` y se pintan con el mapa del Planner — Google Maps
// + deck.gl, con radios, AGEBs por NSE, inventario OOH y la tarjeta de
// cada punto con Street View.

import dynamic from "next/dynamic";
import { useMemo } from "react";
import type { ContenidoMapa } from "@/lib/agent/mapa";
import type { CapaProyecto } from "./PlannerMapa";

const PlannerMapa = dynamic(() => import("./PlannerMapa"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center font-mono text-xs text-texto-terciario">
      Cargando mapa…
    </div>
  ),
});

const COLORES = ["#f52d87", "#27b5e2", "#9966f2", "#f59e0b", "#10b981", "#ef4444"];

/** El mapa solo (sin encabezado): lo usa también el panel de Consulta. */
export function LienzoMapaAgente({ contenido }: { contenido: ContenidoMapa }) {
  const capas = useMemo<CapaProyecto[]>(() => {
    const grupos = new Map<string, ContenidoMapa["puntos"]>();
    for (const p of contenido.puntos) {
      const k = p.capa?.trim() || "Puntos";
      grupos.set(k, [...(grupos.get(k) ?? []), p]);
    }
    const salida: CapaProyecto[] = Array.from(grupos.entries()).map(([nombre, puntos], i) => ({
      id: `capa-${i}`,
      nombre,
      color: COLORES[i % COLORES.length],
      radioM: contenido.radio_m || undefined,
      puntos: puntos.map((p) => ({
        lat: p.lat,
        lng: p.lng,
        nombre: p.nombre,
        direccion: p.direccion ?? null,
        placeId: p.place_id ?? null,
      })),
    }));
    if (contenido.poligonos.length > 0) {
      salida.push({
        id: "zonas",
        nombre: "Zonas",
        color: COLORES[salida.length % COLORES.length],
        puntos: [],
        poligonos: contenido.poligonos.map((z) => {
          const anillo = [...z.coordenadas];
          const [a, b] = [anillo[0], anillo[anillo.length - 1]];
          if (a[0] !== b[0] || a[1] !== b[1]) anillo.push(a);
          const lngs = anillo.map((c) => c[0]);
          const lats = anillo.map((c) => c[1]);
          return {
            nombre: z.nombre,
            geometria: { type: "Polygon", coordinates: [anillo] },
            bbox: {
              north: Math.max(...lats),
              south: Math.min(...lats),
              east: Math.max(...lngs),
              west: Math.min(...lngs),
            },
          };
        }),
      });
    }
    return salida;
  }, [contenido]);

  return <PlannerMapa capas={capas} foco={null} />;
}

export default function MapaAgente({
  titulo,
  contenido,
}: {
  titulo: string;
  contenido: ContenidoMapa;
}) {
  return (
    <main className="flex h-screen flex-col bg-fondo">
      <header className="flex items-baseline justify-between border-b border-linea px-5 py-3">
        <h1 className="text-sm font-semibold text-texto-primario">{titulo}</h1>
        <p className="font-mono text-[11px] text-texto-terciario">
          {contenido.puntos.length.toLocaleString("es-MX")} puntos
          {contenido.radio_m ? ` · radio ${(contenido.radio_m / 1000).toLocaleString("es-MX")} km` : ""}
          {" · "}mapa generado por el agente de Seeker
        </p>
      </header>
      <div className="relative min-h-0 flex-1">
        <LienzoMapaAgente contenido={contenido} />
      </div>
    </main>
  );
}
