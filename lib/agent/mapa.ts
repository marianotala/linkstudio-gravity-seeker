// Contenido de un mapa del agente (tabla agent_mapas). Vive fuera de
// lib/agent/tools para que el FRONT lo importe sin arrastrar código de
// servidor.

import { z } from "zod";

const PuntoMapa = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  nombre: z.string().max(200).default("Punto"),
  direccion: z.string().max(300).nullable().optional(),
  place_id: z.string().max(300).nullable().optional(),
  /** Agrupa los puntos en capas con color propio (p. ej. la marca). */
  capa: z.string().max(80).optional(),
});

const PoligonoMapa = z.object({
  nombre: z.string().max(120).default("Zona"),
  coordenadas: z
    .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
    .min(3)
    .max(2000),
});

export const PuntoMapaSchema = PuntoMapa;
export const PoligonoMapaSchema = PoligonoMapa;

export const ContenidoMapaSchema = z.object({
  puntos: z.array(PuntoMapa).max(5000),
  poligonos: z.array(PoligonoMapa).max(200).default([]),
  radio_m: z.number().min(0).max(50000).default(0),
});
export type ContenidoMapa = z.infer<typeof ContenidoMapaSchema>;
