// render_mapa — guarda la definición de un mapa (puntos, polígonos,
// radio) y regresa su id. El front lo pinta en /agente/mapa/[id] con
// el MISMO componente de la migración (Google Maps + deck.gl: radios,
// AGEBs por NSE, inventario OOH, tarjeta con Street View). Costo $0
// al crearlo; la carga del mapa se registra cuando alguien lo abre.

import "server-only";
import { z } from "zod";
import {
  PoligonoMapaSchema,
  PuntoMapaSchema,
  type ContenidoMapa,
} from "@/lib/agent/mapa";
import { COSTO_CERO, definirHerramienta, ErrorHerramienta, SalidaBase } from "./contrato";

const PuntoMapa = PuntoMapaSchema;
const PoligonoMapa = PoligonoMapaSchema;

export const renderMapa = definirHerramienta({
  nombre: "render_mapa",
  descripcion:
    "Crea un mapa interactivo con los puntos (y opcionalmente polígonos y el radio de influencia de cada punto) y regresa su `mapa_id` y la ruta donde se ve en Seeker. Úsala para MOSTRAR al usuario un resultado: sucursales geocodificadas, un censo de Places, una zona. El mapa es el de Seeker (Google Maps): permite encender radios, AGEBs por nivel socioeconómico e inventario OOH, y abrir la tarjeta de cada punto con Street View. Solo acepta puntos con coordenadas reales (de geocodificar, buscar_places o planner_leer): nunca inventes lat/lng para pintar algo. Usa `capa` para distinguir grupos (p. ej. marca propia vs competencia). Sin costo.",
  entrada: z.object({
    titulo: z.string().trim().min(1).max(140),
    puntos: z.array(PuntoMapa).max(5000).default([]),
    poligonos: z.array(PoligonoMapa).max(200).optional(),
    radio_m: z.number().min(0).max(50000).optional().describe("Radio a dibujar alrededor de cada punto"),
  }),
  salida: z.object({
    ...SalidaBase,
    mapa_id: z.string(),
    ruta: z.string(),
    titulo: z.string(),
    puntos: z.number(),
    poligonos: z.number(),
  }),
  datosExternos: false,
  async estimate() {
    return { creditos: 0, detalle: "Guardar el mapa no cuesta; al abrirlo se registra 1 carga de mapa." };
  },
  async run(input, ctx) {
    if (input.puntos.length === 0 && !(input.poligonos?.length)) {
      throw new ErrorHerramienta("El mapa necesita al menos un punto o un polígono.");
    }
    const contenido: ContenidoMapa = {
      puntos: input.puntos,
      poligonos: input.poligonos ?? [],
      radio_m: input.radio_m ?? 0,
    };
    const { data, error } = await ctx.supabase
      .from("agent_mapas")
      .insert({
        user_id: ctx.userId,
        conversacion: ctx.conversacionId ?? null,
        titulo: input.titulo,
        contenido,
      })
      .select("id")
      .single();
    if (error || !data) {
      throw new ErrorHerramienta(`No se pudo guardar el mapa: ${error?.message ?? "sin respuesta"}`);
    }
    const id = (data as { id: string }).id;
    return {
      fuente: "Mapa de Seeker (Google Maps + deck.gl)",
      costo_real: COSTO_CERO,
      mapa_id: id,
      ruta: `/agente/mapa/${id}`,
      titulo: input.titulo,
      puntos: input.puntos.length,
      poligonos: contenido.poligonos.length,
    };
  },
});
