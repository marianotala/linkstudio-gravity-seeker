"use client";

// SELECTOR del mapa OOH: Google Maps (estilo claro). Leaflet quedó
// eliminado: si Google no carga se muestra un aviso.
// SOLO se importa con dynamic ssr:false.

import OohMapGoogle from "./OohMapGoogle";
import { AvisoMapaSinGoogle, CargandoMapa } from "./MapaEstado";
import { useGoogleMaps } from "@/lib/gmaps";
import type { OohMapProps } from "./mapa-tipos";

export type { OohMapProps };

export default function OohMap(props: OohMapProps) {
  const estado = useGoogleMaps();
  if (estado === "listo") return <OohMapGoogle {...props} />;
  if (estado === "fallo") return <AvisoMapaSinGoogle />;
  return <CargandoMapa />;
}
