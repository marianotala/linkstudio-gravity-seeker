"use client";

// GOOGLE MAPS JS API — loader único para todas las vistas de mapa
// (@googlemaps/js-api-loader). El mapa de Seeker es Google Maps con
// MAP ID (estilo en la nube: crema/gris claro, POIs de Google
// ocultos); las capas pesadas se pintan con deck.gl y los puntos con
// AdvancedMarkerElement. Si el script no carga (sin key, bloqueado,
// timeout), cada vista cae al mapa Leaflet/OSM claro de respaldo.
//
// KEY: NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY — key DE NAVEGADOR del
// mismo proyecto de Google Cloud, restringida por dominio (referer
// HTTP) y limitada a Maps JavaScript API. NO es GOOGLE_MAPS_KEY: esa
// vive SOLO en el servidor (Places, Geocoding y Static Maps) y nunca
// llega al cliente — una key restringida por dominio no sirve para
// llamadas de servidor, por eso son dos keys del mismo proyecto.
//
// MAP ID: NEXT_PUBLIC_GOOGLE_MAP_ID — se crea en Google Cloud →
// Map Management con el estilo de Seeker. Sin él se usa el Map ID de
// demostración de Google (todo funciona, con el estilo estándar).

import { useEffect, useState } from "react";
import { importLibrary, setOptions } from "@googlemaps/js-api-loader";
import { createClient } from "@/lib/supabase/client";

const KEY_NAVEGADOR = process.env.NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY;
export const MAP_ID = process.env.NEXT_PUBLIC_GOOGLE_MAP_ID || "DEMO_MAP_ID";
const TIMEOUT_MS = 10000;

let promesaCarga: Promise<boolean> | null = null;

declare global {
  interface Window {
    google?: typeof google;
  }
}

export type MetodoMapa = "mapa_dinamico" | "street_view";

/** Registra en el log de gasto de APIs una carga de mapa dinámico
 * (Dynamic Maps: se factura por cada mapa instanciado) o un panorama
 * de Street View. El costo lo calcula el servidor con las tarifas de
 * /admin. Nunca bloquea ni truena el mapa. */
export function registrarUsoMapa(metodo: MetodoMapa, contexto: string) {
  try {
    const supabase = createClient();
    void supabase
      .rpc("registrar_uso_mapa", {
        p_metodo: metodo,
        p_contexto: contexto,
        p_n: 1,
      })
      .then(
        () => undefined,
        () => undefined
      );
  } catch {
    // el log de consumo jamás tira el mapa
  }
}

/** Carga Google Maps una sola vez (maps + marker + streetView).
 * Resuelve true cuando las librerías están listas; false si no hay
 * key, la carga falla o pasa el timeout (→ respaldo Leaflet). */
export function cargarGoogleMaps(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (!KEY_NAVEGADOR) return Promise.resolve(false);
  if (promesaCarga) return promesaCarga;

  promesaCarga = new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), TIMEOUT_MS);
    try {
      setOptions({
        key: KEY_NAVEGADOR,
        v: "weekly",
        language: "es-419",
        region: "MX",
        mapIds: [MAP_ID],
      });
      Promise.all([
        importLibrary("maps"),
        importLibrary("marker"),
        importLibrary("streetView"),
      ]).then(
        () => {
          clearTimeout(timeout);
          resolve(Boolean(window.google?.maps?.Map));
        },
        () => {
          clearTimeout(timeout);
          resolve(false);
        }
      );
    } catch {
      clearTimeout(timeout);
      resolve(false);
    }
  });
  return promesaCarga;
}

export type EstadoGmaps = "cargando" | "listo" | "fallo";

/** Estado de carga para los selectores de mapa (Google → Leaflet). */
export function useGoogleMaps(): EstadoGmaps {
  const [estado, setEstado] = useState<EstadoGmaps>(
    KEY_NAVEGADOR ? "cargando" : "fallo"
  );
  useEffect(() => {
    let vivo = true;
    cargarGoogleMaps().then((ok) => {
      if (vivo) setEstado(ok ? "listo" : "fallo");
    });
    return () => {
      vivo = false;
    };
  }, []);
  return estado;
}

/** Escapa texto que va dentro del HTML de popups/labels del mapa. */
export function escaparHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** "#rrggbb" → [r, g, b, a] (0-255) para los colores de deck.gl. */
export function rgba(hex: string, alfa = 1): [number, number, number, number] {
  const h = hex.replace("#", "");
  const n =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h;
  const v = parseInt(n, 16);
  if (!Number.isFinite(v)) return [120, 120, 120, Math.round(alfa * 255)];
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, Math.round(alfa * 255)];
}
