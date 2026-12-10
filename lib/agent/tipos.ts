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
  | { tipo: "chips"; opciones: string[] };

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
