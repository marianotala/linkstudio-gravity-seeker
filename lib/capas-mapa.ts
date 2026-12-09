"use client";

// CAPAS PESADAS DEL MAPA (deck.gl): AGEBs (choropleth por NSE),
// localidades rurales e inventario OOH. Los datos salen de Supabase
// (cero Google) y se cargan POR ENTIDAD conforme el usuario navega:
// encender AGEBs sobre CDMX trae ~2.4K polígonos; alejarse al país
// termina cargando los ~64K. Todo se cachea en memoria por sesión.

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { colorTipoPantalla, etiquetaTipoPantalla } from "@/lib/ooh";
import { escaparHtml } from "@/lib/gmaps";
import type {
  EscenaGoogle,
  FilaAgeb,
  NubePuntos,
  VistaMapa,
} from "@/components/MapaGoogleEscena";

export type ClaveCapa = "agebs" | "localidades" | "pantallas";

/** [lng, lat, pobtot, nombre] como lo entrega capa_localidades(). */
type FilaLocalidad = [number, number, number | null, string | null];

interface PantallaLigera {
  clave: string;
  nombre: string | null;
  tipo: string;
  medio: string | null;
  ciudad: string | null;
  lat: number;
  lng: number;
}

const cacheAgebs = new Map<string, Promise<FilaAgeb[]>>();
const cacheLocalidades = new Map<string, Promise<FilaLocalidad[]>>();
let cachePantallas: Promise<PantallaLigera[]> | null = null;

function agebsDeEntidad(entidad: string): Promise<FilaAgeb[]> {
  let p = cacheAgebs.get(entidad);
  if (!p) {
    p = (async () => {
      const { data, error } = await createClient().rpc("capa_agebs", {
        p_entidad: entidad,
      });
      if (error) throw new Error(error.message);
      return (data ?? []) as FilaAgeb[];
    })();
    p.catch(() => cacheAgebs.delete(entidad));
    cacheAgebs.set(entidad, p);
  }
  return p;
}

function localidadesDeEntidad(entidad: string): Promise<FilaLocalidad[]> {
  let p = cacheLocalidades.get(entidad);
  if (!p) {
    p = (async () => {
      const { data, error } = await createClient().rpc("capa_localidades", {
        p_entidad: entidad,
      });
      if (error) throw new Error(error.message);
      return (data ?? []) as FilaLocalidad[];
    })();
    p.catch(() => cacheLocalidades.delete(entidad));
    cacheLocalidades.set(entidad, p);
  }
  return p;
}

/** Inventario OOH completo (paginado; ~22K pantallas, columnas mínimas). */
export function inventarioPantallas(): Promise<PantallaLigera[]> {
  if (!cachePantallas) {
    cachePantallas = (async () => {
      const supabase = createClient();
      const todas: PantallaLigera[] = [];
      const PAGINA = 1000;
      for (let desde = 0; ; desde += PAGINA) {
        const { data, error } = await supabase
          .from("screens")
          .select("clave, nombre, tipo, medio, ciudad, lat, lng")
          .order("clave")
          .range(desde, desde + PAGINA - 1);
        if (error) throw new Error(error.message);
        todas.push(...((data ?? []) as PantallaLigera[]));
        if (!data || data.length < PAGINA) break;
      }
      return todas;
    })();
    cachePantallas.catch(() => {
      cachePantallas = null;
    });
  }
  return cachePantallas;
}

/** Nube de deck.gl para un inventario de pantallas (color por tipo). */
export function nubeDePantallas(
  id: string,
  pantallas: PantallaLigera[]
): NubePuntos {
  return {
    id,
    radioPx: 3.5,
    opacidad: 0.8,
    puntos: pantallas.map((p) => ({
      lng: p.lng,
      lat: p.lat,
      color: colorTipoPantalla(p.tipo),
    })),
    popup: (i) => {
      const p = pantallas[i];
      return `<div style="font-size:12px"><strong>${escaparHtml(p.nombre ?? p.clave)}</strong><div>${escaparHtml(etiquetaTipoPantalla(p.tipo))}${p.medio ? ` · ${escaparHtml(p.medio)}` : ""}</div>${p.ciudad ? `<div>${escaparHtml(p.ciudad)}</div>` : ""}<div style="opacity:0.7">Inventario OOH · ${escaparHtml(p.clave)}</div></div>`;
    },
  };
}

export interface EstadoCapas {
  /** Fragmento de escena listo para mezclar en el mapa. */
  agebs: NonNullable<EscenaGoogle["agebs"]>;
  nubes: NubePuntos[];
  /** Para la escena: avisa la vista y dispara cargas. */
  onVista: (v: VistaMapa) => void;
  cargando: boolean;
  error: string | null;
  /** Conteos cargados (para los toggles). */
  conteo: Record<ClaveCapa, number>;
}

/**
 * Carga y mantiene las capas pesadas encendidas. AGEBs y localidades
 * se piden por entidad según la vista; el inventario OOH de una vez.
 */
export function useCapasPesadas(activas: Record<ClaveCapa, boolean>): EstadoCapas {
  const [vista, setVista] = useState<VistaMapa | null>(null);
  const [entidades, setEntidades] = useState<string[]>([]);
  const [agebs, setAgebs] = useState<Record<string, FilaAgeb[]>>({});
  const [localidades, setLocalidades] = useState<Record<string, FilaLocalidad[]>>({});
  const [pantallas, setPantallas] = useState<PantallaLigera[] | null>(null);
  const [pendientes, setPendientes] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const vivo = useRef(true);
  useEffect(() => {
    vivo.current = true;
    return () => {
      vivo.current = false;
    };
  }, []);

  const onVista = useCallback((v: VistaMapa) => setVista(v), []);

  const seguir = useCallback(async <T,>(tarea: Promise<T>, alTerminar: (r: T) => void) => {
    setPendientes((n) => n + 1);
    try {
      const r = await tarea;
      if (vivo.current) alTerminar(r);
    } catch (e) {
      if (vivo.current) {
        setError(e instanceof Error ? e.message : "No pude cargar la capa");
      }
    } finally {
      if (vivo.current) setPendientes((n) => n - 1);
    }
  }, []);

  // entidades que toca la vista (solo si hay una capa por entidad)
  const porEntidad = activas.agebs || activas.localidades;
  const firmaVista = vista
    ? [vista.oeste, vista.sur, vista.este, vista.norte].map((n) => n.toFixed(2)).join(",")
    : "";
  useEffect(() => {
    if (!porEntidad || !vista) return;
    let cancelado = false;
    setError(null);
    void seguir(
      (async () => {
        const { data, error: e } = await createClient().rpc("capa_entidades_en_bbox", {
          p_oeste: vista.oeste,
          p_sur: vista.sur,
          p_este: vista.este,
          p_norte: vista.norte,
        });
        if (e) throw new Error(e.message);
        return (data ?? []) as string[];
      })(),
      (lista) => {
        if (!cancelado) {
          setEntidades((previas) => Array.from(new Set([...previas, ...lista])).sort());
        }
      }
    );
    return () => {
      cancelado = true;
    };
    // la firma redondeada evita recargas por micro-movimientos
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [porEntidad, firmaVista, seguir]);

  useEffect(() => {
    if (!activas.agebs) return;
    for (const ent of entidades) {
      if (ent in agebs) continue;
      void seguir(agebsDeEntidad(ent), (filas) =>
        setAgebs((previo) => (ent in previo ? previo : { ...previo, [ent]: filas }))
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activas.agebs, entidades, seguir]);

  useEffect(() => {
    if (!activas.localidades) return;
    for (const ent of entidades) {
      if (ent in localidades) continue;
      void seguir(localidadesDeEntidad(ent), (filas) =>
        setLocalidades((previo) => (ent in previo ? previo : { ...previo, [ent]: filas }))
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activas.localidades, entidades, seguir]);

  useEffect(() => {
    if (!activas.pantallas || pantallas) return;
    void seguir(inventarioPantallas(), setPantallas);
  }, [activas.pantallas, pantallas, seguir]);

  // fragmentos de escena con identidad estable (deck no re-tesela)
  const refAgebs = useRef<{ fuente: Record<string, FilaAgeb[]>; capas: EstadoCapas["agebs"] }>({
    fuente: {},
    capas: [],
  });
  if (refAgebs.current.fuente !== agebs) {
    refAgebs.current = {
      fuente: agebs,
      capas: Object.keys(agebs)
        .sort()
        .map((ent) => ({ id: ent, filas: agebs[ent] })),
    };
  }
  const refLoc = useRef<{ fuente: Record<string, FilaLocalidad[]>; nube: NubePuntos | null }>({
    fuente: {},
    nube: null,
  });
  if (refLoc.current.fuente !== localidades) {
    const filas = Object.values(localidades).flat();
    refLoc.current = {
      fuente: localidades,
      nube: {
        id: "localidades",
        radioPx: 2.5,
        opacidad: 0.7,
        puntos: filas.map((f) => ({ lng: f[0], lat: f[1], color: "#0f766e" })),
        popup: (i) => {
          const f = filas[i];
          return `<div style="font-size:12px"><strong>${escaparHtml(f[3] ?? "Localidad rural")}</strong><div>población: ${f[2]?.toLocaleString("es-MX") ?? "—"}</div><div style="opacity:0.7">Localidad rural · ITER 2020</div></div>`;
        },
      },
    };
  }
  const refPant = useRef<{ fuente: PantallaLigera[] | null; nube: NubePuntos | null }>({
    fuente: null,
    nube: null,
  });
  if (refPant.current.fuente !== pantallas) {
    refPant.current = {
      fuente: pantallas,
      nube: pantallas ? nubeDePantallas("inventario-ooh", pantallas) : null,
    };
  }

  const refNubes = useRef<{ llave: string; nubes: NubePuntos[] }>({ llave: "", nubes: [] });
  const nubes: NubePuntos[] = [];
  if (activas.localidades && refLoc.current.nube) nubes.push(refLoc.current.nube);
  if (activas.pantallas && refPant.current.nube) nubes.push(refPant.current.nube);
  const llaveNubes = nubes.map((n) => `${n.id}:${n.puntos.length}`).join("|");
  if (refNubes.current.llave !== llaveNubes) {
    refNubes.current = { llave: llaveNubes, nubes };
  }

  const VACIO = useRef<EstadoCapas["agebs"]>([]).current;
  return {
    agebs: activas.agebs ? refAgebs.current.capas : VACIO,
    nubes: refNubes.current.nubes,
    onVista,
    cargando: pendientes > 0,
    error,
    conteo: {
      agebs: Object.values(agebs).reduce((t, f) => t + f.length, 0),
      localidades: Object.values(localidades).reduce((t, f) => t + f.length, 0),
      pantallas: pantallas?.length ?? 0,
    },
  };
}
