// Tipos compartidos del agente (servidor y front). Sin código de
// servidor: el chat los importa directo.

/** Bloques con los que el agente arma un mensaje. Se guardan tal cual
 * en agent_messages.bloques. */
export type Bloque =
  | { tipo: "texto"; texto: string }
  | {
      tipo: "estimado";
      id: string;
      /** Qué se va a hacer, en palabras del usuario. */
      etiqueta: string;
      creditos: number;
    }
  | { tipo: "mapa"; mapa_id: string; titulo: string; puntos: number }
  | {
      tipo: "archivo";
      formato: "excel" | "pdf";
      nombre: string;
      url: string;
      puntos: number;
      /** ISO: la URL firmada deja de servir en esta fecha. */
      expira: string;
    }
  | { tipo: "chips"; opciones: string[] }
  | ({ tipo: "universo" } & BloqueUniverso);

/** Resultado de censar_universo para que el panel de Consulta lo
 * renderice con los componentes del Planner (tarjetas, NSE, edades,
 * ranking). La forma de `consolidado` es la misma que UniversoAgente
 * (lib/agent/tools/censar-universo.ts), copiada aquí porque ese módulo
 * es server-only y este archivo lo importa el front. */
export interface BloqueUniverso {
  titulo: string;
  /** Radio de las geocercas censadas, en metros. */
  radio_m: number;
  /** Cómo se calculó ("991 AGEBs del Censo 2020…"). */
  criterio: string;
  advertencia: string | null;
  consolidado: UniversoConsolidado | null;
  /** Universo por punto, para el ranking (ordenado de mayor a menor). */
  individuales: PuntoUniverso[];
  suma_individuales_adultos18: number | null;
  /** % de la suma simple que se pierde por traslape de geocercas. */
  traslape_pct: number | null;
}

export interface UniversoConsolidado {
  poblacion: number;
  adultos18: number;
  viviendas: number;
  mujeres: number | null;
  hombres: number | null;
  poblacion_rural: number;
  /** Índice socioeconómico 0-100 (proxy censal, NO es NSE AMAI). */
  nse_proxy: number | null;
  nse_distribucion: {
    ab: number;
    c_mas: number;
    c: number;
    c_menos: number;
    d_mas: number;
    de: number;
  } | null;
  edades: {
    pct18a24: number;
    pct25a59: number;
    pct60a64: number;
    pct65ymas: number;
    pct60ymas: number;
  } | null;
  agebs: number;
  localidades_rurales: number;
}

export interface PuntoUniverso {
  id: string;
  nombre: string;
  poblacion: number;
  adultos18: number;
  nse_proxy: number | null;
  lat: number | null;
  lng: number | null;
}

/** Eventos que la ruta /api/agente transmite (NDJSON, uno por línea). */
export type EventoAgente =
  | { tipo: "conversacion"; id: string; titulo: string }
  /** Paso real que se está ejecutando ("Leyendo localizador de Geely…"). */
  | { tipo: "paso"; texto: string }
  | { tipo: "bloque"; bloque: Bloque }
  /** Cierre del turno: el mensaje completo, ya ordenado, y su costo. */
  | { tipo: "fin"; bloques: Bloque[]; creditos: number; confirmaciones: number }
  | { tipo: "error"; mensaje: string };

export interface MensajeAgente {
  id: number | string;
  rol: "usuario" | "agente";
  bloques: Bloque[];
  /** Créditos que costó producir este mensaje (solo rol agente). */
  creditos: number;
  created_at: string;
}

export interface ConversacionResumen {
  id: string;
  titulo: string;
  creditos: number;
  updated_at: string;
}

/** Texto con el que un mensaje guardado entra al historial del modelo. */
export function textoDeBloques(bloques: Bloque[]): string {
  return bloques
    .map((b) => {
      switch (b.tipo) {
        case "texto":
          return b.texto;
        case "estimado":
          return `[Se mostró un estimado: ${b.etiqueta} ≈ ${b.creditos} créditos]`;
        case "mapa":
          return `[Se entregó el mapa "${b.titulo}" con ${b.puntos} puntos]`;
        case "archivo":
          return `[Se entregó el archivo ${b.formato} con ${b.puntos} puntos]`;
        case "universo":
          return `[Se mostró el universo en el panel: ${
            b.consolidado
              ? `${Math.round(b.consolidado.adultos18).toLocaleString("es-MX")} adultos 18+`
              : "sin datos"
          }, radio ${b.radio_m} m]`;
        default:
          return "";
      }
    })
    .filter(Boolean)
    .join("\n");
}

/** "3.42" → "3.42 créditos"; menos de un centavo no se muestra como 0. */
export function fmtCreditos(n: number): string {
  if (n > 0 && n < 0.01) return "menos de 0.01 créditos";
  const v = n.toLocaleString("es-MX", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  return `${v} ${n === 1 ? "crédito" : "créditos"}`;
}
