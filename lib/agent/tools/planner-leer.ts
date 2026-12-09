// planner_leer — lectura de un plan del Planner: datos del plan, sus
// levantamientos, conteos y puntos. SOLO LECTURA: en esta fase el
// agente no tiene ninguna herramienta que escriba en un plan.

import "server-only";
import { z } from "zod";
import type { Universos } from "@/lib/types";
import { COSTO_CERO, definirHerramienta, ErrorHerramienta, SalidaBase } from "./contrato";
import { resumirUniverso, UniversoSchema } from "./censar-universo";

const ETIQUETA_ROL: Record<string, string> = {
  poi_propio: "Puntos propios",
  competencia: "Competencia",
  proximidad: "Proximidad",
  ooh: "OOH",
  geotargeting: "Geo-Targeting",
  exploracion: "Exploración",
};

export const plannerLeer = definirHerramienta({
  nombre: "planner_leer",
  descripcion:
    "Lee un plan del Planner de Seeker: cliente y título, sus levantamientos (rol: puntos propios, competencia, proximidad, OOH, geo-targeting; fuente, estado y configuración), cuántos puntos activos y excluidos tiene cada uno, su universo demográfico guardado y una muestra de los puntos con coordenadas. Úsala cuando el usuario pregunte por un plan existente o cuando necesites sus puntos como insumo para censar_universo, render_mapa o exportar. Si no mandas plan_id usa el plan de la conversación. Es de SOLO LECTURA: no puedes crear, modificar ni borrar nada del plan; si el usuario pide un cambio, indícale que lo haga en el Planner. Sin costo.",
  entrada: z.object({
    plan_id: z.string().uuid().optional().describe("Id del plan; si se omite, el plan de la conversación"),
    max_puntos_por_levantamiento: z.number().int().min(0).max(2000).default(200),
    incluir_excluidos: z.boolean().default(false),
  }),
  salida: z.object({
    ...SalidaBase,
    plan: z.object({
      id: z.string(),
      cliente: z.string(),
      titulo: z.string().nullable(),
      tipo: z.string(),
      estado: z.string(),
      creado: z.string(),
      actualizado: z.string(),
    }),
    levantamientos: z.array(
      z.object({
        id: z.string(),
        rol: z.string(),
        rol_etiqueta: z.string(),
        nombre: z.string().nullable(),
        fuente: z.string().nullable(),
        estado: z.string(),
        radio_m: z.number().nullable(),
        puntos_activos: z.number(),
        puntos_excluidos: z.number(),
        universo: UniversoSchema.nullable(),
        puntos: z.array(
          z.object({
            place_id: z.string(),
            nombre: z.string(),
            direccion: z.string().nullable(),
            lat: z.number(),
            lng: z.number(),
            categoria: z.string().nullable(),
            estado: z.string(),
          })
        ),
        puntos_truncados: z.boolean(),
      })
    ),
    universo_consolidado: UniversoSchema.nullable(),
    total_puntos_activos: z.number(),
  }),
  // nombres y direcciones de los puntos vienen de Google Places
  datosExternos: true,
  async estimate() {
    return { creditos: 0, detalle: "Lectura de la base de Seeker: sin costo." };
  },
  async run(input, ctx) {
    const planId = input.plan_id ?? ctx.planId;
    if (!planId) {
      throw new ErrorHerramienta("No hay plan en la conversación: manda plan_id.");
    }
    const db = ctx.supabase;
    const { data: proyecto, error } = await db
      .from("projects")
      .select("id, nombre_cliente, titulo, tipo, status, created_at, updated_at")
      .eq("id", planId)
      .maybeSingle();
    if (error) throw new ErrorHerramienta(`No se pudo leer el plan: ${error.message}`);
    if (!proyecto) throw new ErrorHerramienta("No existe un plan con ese id.");
    const p = proyecto as {
      id: string;
      nombre_cliente: string;
      titulo: string | null;
      tipo: string;
      status: string;
      created_at: string;
      updated_at: string;
    };

    const { data: surveysCrudos } = await db
      .from("surveys")
      .select("id, rol, fuente, configuracion, status, created_at")
      .eq("project_id", planId)
      .order("created_at", { ascending: true });
    const surveys = (surveysCrudos ?? []) as {
      id: string;
      rol: string;
      fuente: string | null;
      configuracion: Record<string, unknown> | null;
      status: string;
    }[];

    const contar = async (surveyId: string, estado: "activo" | "excluido") => {
      const { count } = await db
        .from("survey_points")
        .select("id", { count: "exact", head: true })
        .eq("survey_id", surveyId)
        .eq("estado", estado);
      return count ?? 0;
    };

    const levantamientos = [];
    let totalActivos = 0;
    for (const s of surveys) {
      const [activos, excluidos] = await Promise.all([
        contar(s.id, "activo"),
        contar(s.id, "excluido"),
      ]);
      totalActivos += activos;
      let consulta = db
        .from("survey_points")
        .select("place_id, nombre, direccion, lat, lng, categoria, estado")
        .eq("survey_id", s.id)
        .order("id", { ascending: true })
        .limit(input.max_puntos_por_levantamiento);
      if (!input.incluir_excluidos) consulta = consulta.eq("estado", "activo");
      const { data: puntos } =
        input.max_puntos_por_levantamiento > 0 ? await consulta : { data: [] };
      const { data: uni } = await db
        .from("survey_universes")
        .select("resultados")
        .eq("survey_id", s.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const cfg = s.configuracion ?? {};
      const radio = Number(cfg.radio ?? cfg.radioInfluencia ?? cfg.radius);
      const universo = (uni as { resultados?: unknown } | null)?.resultados as
        | Universos
        | undefined;
      const lista = (puntos ?? []) as {
        place_id: string;
        nombre: string;
        direccion: string | null;
        lat: number;
        lng: number;
        categoria: string | null;
        estado: string;
      }[];
      levantamientos.push({
        id: s.id,
        rol: s.rol,
        rol_etiqueta: ETIQUETA_ROL[s.rol] ?? s.rol,
        nombre:
          typeof cfg.nombre === "string" ? cfg.nombre : typeof cfg.marca === "string" ? cfg.marca : null,
        fuente: s.fuente,
        estado: s.status,
        radio_m: Number.isFinite(radio) && radio > 0 ? radio : null,
        puntos_activos: activos,
        puntos_excluidos: excluidos,
        universo: universo && typeof universo === "object" ? resumirUniverso(universo) : null,
        puntos: lista,
        puntos_truncados:
          lista.length < (input.incluir_excluidos ? activos + excluidos : activos),
      });
    }

    const { data: cons } = await db
      .from("project_universes")
      .select("resultados")
      .eq("project_id", planId)
      .eq("tipo", "consolidado")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const consolidado = (cons as { resultados?: unknown } | null)?.resultados as
      | Universos
      | undefined;

    return {
      fuente: "Planner de Seeker (solo lectura)",
      costo_real: COSTO_CERO,
      plan: {
        id: p.id,
        cliente: p.nombre_cliente,
        titulo: p.titulo,
        tipo: p.tipo,
        estado: p.status,
        creado: p.created_at,
        actualizado: p.updated_at,
      },
      levantamientos,
      universo_consolidado:
        consolidado && typeof consolidado === "object" ? resumirUniverso(consolidado) : null,
      total_puntos_activos: totalActivos,
    };
  },
});
