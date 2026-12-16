// TIPOS COMPARTIDOS de las vistas de mapa (Google Maps). Viven aquí,
// sin "use client" ni imports de librerías de mapa, para que cualquier
// componente o lib los importe sin arrastrar el runtime del mapa.
// (Antes los exportaban los componentes Leaflet de respaldo; Leaflet
// quedó eliminado del proyecto.)

import type {
  AgebGeo,
  CpPoligono,
  CrucePantalla,
  LatLng,
  Origin,
  Poi,
  SearchMode,
} from "@/lib/types";

// ---- Buscador (MapView) --------------------------------------------

export interface MapViewProps {
  mode: SearchMode;
  origenes: Origin[];
  /** Centro del censo de marca (modo census). */
  zona: Origin | null;
  /** Zonas del modo zona: se dibujan por sus límites reales (viewport). */
  zonas?: Origin[];
  radio: number;
  pois: Poi[];
  /** POI al que hay que volar (clic en la tabla). */
  foco: LatLng | null;
  /** Centros de celda del censo de marca (modo census). */
  celdas?: LatLng[];
  /** Radio de cada celda del censo, en metros. */
  radioCelda?: number;
  /** Capa demográfica: AGEBs que intersectan las geocercas. */
  agebs?: AgebGeo[] | null;
  /** Modo CP: polígonos reales de los códigos postales. */
  cps?: CpPoligono[];
  /** Mostrar la etiqueta de CP fija sobre cada polígono (default: no). */
  etiquetasCp?: boolean;
  /** Población por CP (de universos.porGeocerca), para el popup. */
  poblacionCp?: Record<string, number>;
  /** Color por nombre de capa (multi-búsqueda sobre la misma geografía). */
  colorPorCapa?: Record<string, string>;
}

// ---- Planner (PlannerMapa) -----------------------------------------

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
  /** Opacidad del relleno de los radios (default 0.05; el mapa del
   * agente con universo usa 0.15). */
  radioRelleno?: number;
  /** Color de los radios cuando difiere del color de la capa (marcadores
   * magenta con radios morado, brandbook GRAVITI). */
  colorRadio?: string;
  /** Puntos borrados en revisión: gris con tache. */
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

// ---- OOH (OohMap) ---------------------------------------------------

export interface OohMapProps {
  pdvs: Origin[];
  /** Cruce ya ejecutado (null = solo PDVs cargados). */
  cruces: CrucePantalla[] | null;
  cubiertos: Set<number>;
  verLineas: boolean;
  verRadios: boolean;
  /** Punto al que volar (clic en la tabla). */
  foco: (LatLng & { zoom?: number }) | null;
  /** Inventario OOH de fondo (toggle "Inventario"): nube en GPU con
   * deck.gl. */
  inventario?: {
    clave: string;
    nombre: string | null;
    tipo: string;
    medio: string | null;
    ciudad: string | null;
    lat: number;
    lng: number;
  }[];
}
