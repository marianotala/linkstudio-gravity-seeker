// POST /api/agente — un turno del agente de Seeker ("Consulta").
// Responde como NDJSON (un EventoAgente por línea): el paso real que
// se está ejecutando, los bloques que se van entregando y el cierre
// con el costo del turno. La conversación, su estado (conjuntos) y los
// mensajes se guardan en Supabase con la sesión del usuario (RLS).

import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { estadoDe, filaVacia, guardarConjunto } from "@/lib/agent/estado";
import { correrTurno, type TurnoHistorial } from "@/lib/agent/run";
import { cargarPromptSistema } from "@/lib/agent/sistema";
import { textoDeBloques, type Bloque, type EventoAgente } from "@/lib/agent/tipos";
import { ejecutarHerramienta, estimarHerramienta, type CtxHerramienta } from "@/lib/agent/tools";
import { cargarConfigCostos } from "@/lib/google-cache";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const Body = z.object({
  conversacion_id: z.string().uuid().optional(),
  plan_id: z.string().uuid().optional(),
  mensaje: z.string().trim().max(4000).default(""),
  accion: z.enum(["continuar", "cancelar"]).optional(),
  /** Hoja cargada por el usuario (chip "Universo 18+ alrededor de mis
   * puntos"): entra como CONJUNTO al estado — el modelo ve el id y el
   * total, nunca reescribe la lista. */
  puntos: z
    .array(
      z.object({
        nombre: z.string().trim().max(160).default(""),
        direccion: z.string().trim().max(300).optional(),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
      })
    )
    .max(5000)
    .optional(),
  /** Nombre del archivo del que salieron los puntos. */
  origen_archivo: z.string().trim().max(120).optional(),
});

export async function POST(req: Request) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return Response.json({ error: "Sesión requerida" }, { status: 401 });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success || (!parsed.data.mensaje && !parsed.data.accion)) {
    return Response.json({ error: "Escribe tu consulta." }, { status: 400 });
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json(
      { error: "El agente no está configurado: falta ANTHROPIC_API_KEY en el servidor." },
      { status: 503 }
    );
  }
  const { mensaje, accion, plan_id } = parsed.data;

  // conversación: la existente (RLS la limita al dueño) o una nueva
  let conversacionId = parsed.data.conversacion_id ?? null;
  let titulo = "Nueva consulta";
  let estadoCrudo: unknown = {};
  let creditosPrevios = 0;
  let planId = plan_id;
  let nueva = false;
  if (conversacionId) {
    const { data } = await supabase
      .from("agent_conversations")
      .select("id, titulo, estado, creditos, plan_id")
      .eq("id", conversacionId)
      .maybeSingle();
    if (!data) return Response.json({ error: "No encontré esa conversación." }, { status: 404 });
    const fila = data as { titulo: string; estado: unknown; creditos: number; plan_id: string | null };
    titulo = fila.titulo;
    estadoCrudo = fila.estado;
    creditosPrevios = Number(fila.creditos) || 0;
    planId = planId ?? fila.plan_id ?? undefined;
  } else {
    titulo = (mensaje || "Nueva consulta").replace(/\s+/g, " ").slice(0, 70);
    const { data, error } = await supabase
      .from("agent_conversations")
      .insert({ titulo, plan_id: planId ?? null })
      .select("id")
      .single();
    if (error || !data) {
      return Response.json(
        { error: `No se pudo crear la conversación: ${error?.message ?? "sin respuesta"}` },
        { status: 500 }
      );
    }
    conversacionId = (data as { id: string }).id;
    nueva = true;
  }
  const idConversacion = conversacionId;

  // historial ANTES de guardar el mensaje nuevo
  const { data: previos } = await supabase
    .from("agent_messages")
    .select("rol, bloques")
    .eq("conversacion_id", idConversacion)
    .order("id", { ascending: false })
    .limit(16);
  const historial: TurnoHistorial[] = ((previos ?? []) as { rol: "usuario" | "agente"; bloques: Bloque[] }[])
    .reverse()
    .map((m) => ({ rol: m.rol, texto: textoDeBloques(m.bloques ?? []) }));

  const textoUsuario = mensaje || (accion === "continuar" ? "Continuar" : "Cancelar");
  await supabase.from("agent_messages").insert({
    conversacion_id: idConversacion,
    rol: "usuario",
    bloques: [{ tipo: "texto", texto: textoUsuario }],
  });

  const estado = estadoDe(estadoCrudo);

  // Hoja del usuario → conjunto en el estado (antes de correr el
  // turno, para que el modelo la vea en <estado_conversacion>).
  const puntosHoja = parsed.data.puntos ?? [];
  if (puntosHoja.length > 0) {
    const filas = puntosHoja.map((p) => ({
      ...filaVacia(p.nombre || "(sin nombre)"),
      direccion: p.direccion ?? null,
      lat: typeof p.lat === "number" ? p.lat : null,
      lng: typeof p.lng === "number" ? p.lng : null,
      nota:
        typeof p.lat === "number" && typeof p.lng === "number"
          ? null
          : "sin coordenada (hoja del usuario)",
    }));
    const conXY = filas.filter((f) => f.lat !== null).length;
    guardarConjunto(estado, {
      tipo: conXY > 0 ? "puntos" : "ubicaciones",
      descripcion: `Hoja cargada por el usuario${
        parsed.data.origen_archivo ? ` "${parsed.data.origen_archivo}"` : ""
      } (${filas.length} registros, ${conXY} con coordenada)`,
      origen: "carga_usuario",
      filas,
    });
  }

  const cfg = await cargarConfigCostos(supabase);
  const ctx: CtxHerramienta = {
    userId: user.id,
    planId,
    conversacionId: idConversacion,
    supabase,
    logger: {
      info: (m, d) => console.log(`[agente] ${m}`, d ?? ""),
      warn: (m, d) => console.warn(`[agente] ${m}`, d ?? ""),
      error: (m, d) => console.error(`[agente] ${m}`, d ?? ""),
    },
  };
  const anthropic = new Anthropic();
  const codificador = new TextEncoder();

  const flujo = new ReadableStream<Uint8Array>({
    async start(controlador) {
      let abierto = true;
      const emitir = (e: EventoAgente) => {
        if (!abierto) return;
        try {
          controlador.enqueue(codificador.encode(`${JSON.stringify(e)}\n`));
        } catch {
          abierto = false; // el cliente cerró: el turno termina y se guarda igual
        }
      };
      emitir({ tipo: "conversacion", id: idConversacion, titulo });
      try {
        const r = await correrTurno({
          mensaje,
          accion,
          estado,
          historial,
          emitir,
          deps: {
            cliente: { crear: (params) => anthropic.messages.create(params) },
            herramientas: {
              ejecutar: (nombre, input) => ejecutarHerramienta(nombre, input, ctx),
              estimar: (nombre, input) => estimarHerramienta(nombre, input, ctx),
            },
            tipoCambio: cfg.tipo_cambio_mxn,
            promptSistema: cargarPromptSistema().texto,
            registrarModelo: async (m) => {
              const { error } = await supabase.rpc("registrar_llamada_agente", {
                p: {
                  conversacion: idConversacion,
                  plan_id: planId ?? null,
                  herramienta: `modelo:${m.modelo}`,
                  input_resumen: `${m.etapa} · ${m.uso.input_tokens} entrada · ${m.uso.cache_read_input_tokens ?? 0} de caché · ${m.uso.output_tokens} salida`,
                  creditos_estimados: 0,
                  costo_usd: m.usd,
                  costo_mxn: m.mxn,
                  duracion_ms: m.duracion_ms,
                  cache_hits: 0,
                  cache_misses: 0,
                  error: null,
                  externos: [{ metodo: "agente_claude", consultas: 1, costo_mxn: m.mxn }],
                },
              });
              if (error) console.error("[agente] no se registró el uso del modelo:", error.message);
            },
          },
        });
        await supabase.from("agent_messages").insert({
          conversacion_id: idConversacion,
          rol: "agente",
          bloques: r.bloques,
          creditos: r.creditos,
        });
        await supabase
          .from("agent_conversations")
          .update({
            estado,
            creditos: Math.round((creditosPrevios + r.creditos) * 100) / 100,
            updated_at: new Date().toISOString(),
          })
          .eq("id", idConversacion);
        emitir({ tipo: "fin", bloques: r.bloques, creditos: r.creditos, confirmaciones: r.confirmaciones });
      } catch (e) {
        console.error("[agente] turno fallido:", e);
        const saturado = e instanceof Anthropic.APIError && (e.status === 429 || e.status === 529);
        const texto = saturado
          ? "El servicio está saturado en este momento. Intenta de nuevo en un minuto."
          : "Algo falló al procesar tu consulta. Intenta de nuevo; si se repite, avisa al equipo.";
        // lo ya avanzado (conjuntos, páginas) no se pierde
        await supabase
          .from("agent_conversations")
          .update({ estado, updated_at: new Date().toISOString() })
          .eq("id", idConversacion);
        await supabase.from("agent_messages").insert({
          conversacion_id: idConversacion,
          rol: "agente",
          bloques: [{ tipo: "texto", texto }],
        });
        emitir({ tipo: "error", mensaje: texto });
      } finally {
        if (nueva) console.log(`[agente] conversación ${idConversacion} creada`);
        try {
          controlador.close();
        } catch {
          /* ya cerrado */
        }
      }
    },
  });

  return new Response(flujo, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}
