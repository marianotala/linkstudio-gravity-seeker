"use client";

// Mapa del buscador: Google Maps (Map ID, estilo claro). Leaflet quedó
// eliminado: si el script de Google no carga (sin key del navegador,
// bloqueado o timeout) se muestra un aviso en lugar del mapa.
// SOLO se importa con dynamic ssr:false — igual que siempre.

import MapViewGoogle from "./MapViewGoogle";
import { AvisoMapaSinGoogle, CargandoMapa } from "./MapaEstado";
import { useGoogleMaps } from "@/lib/gmaps";
import type { MapViewProps } from "./mapa-tipos";

export type { MapViewProps };

export default function MapView(props: MapViewProps) {
  const estado = useGoogleMaps();
  if (estado === "listo") return <MapViewGoogle {...props} />;
  if (estado === "fallo") return <AvisoMapaSinGoogle />;
  return <CargandoMapa />;
}
