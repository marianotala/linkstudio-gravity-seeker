"use client";

// SELECTOR del mapa del proyecto: Google Maps (estilo claro). Leaflet
// quedó eliminado: si Google no carga se muestra un aviso.
// SOLO se importa con dynamic ssr:false.

import PlannerMapaGoogle from "./PlannerMapaGoogle";
import { AvisoMapaSinGoogle, CargandoMapa } from "./MapaEstado";
import { useGoogleMaps } from "@/lib/gmaps";
import type { CapaProyecto } from "./mapa-tipos";
import type { LatLng } from "@/lib/types";

export type { CapaProyecto };

export default function PlannerMapa(props: {
  capas: CapaProyecto[];
  foco: LatLng | null;
  agebsInicial?: boolean;
}) {
  const estado = useGoogleMaps();
  if (estado === "listo") return <PlannerMapaGoogle {...props} />;
  if (estado === "fallo") return <AvisoMapaSinGoogle />;
  return <CargandoMapa />;
}
