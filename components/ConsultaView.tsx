"use client";

// CONSULTA — el agente de Seeker. Tres columnas: historial de
// conversaciones, chat y panel derecho con el mapa y los archivos que
// el agente va generando. Los mensajes del agente se arman con
// bloques: texto, tarjeta de estimado (Continuar / Cancelar), mapa,
// archivo y chips de siguiente paso que se mandan con un clic.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import AppHeader from "./AppHeader";
import { LienzoMapaAgente } from "./MapaAgente";
import { Boton } from "./ui";
import { ContenidoMapaSchema, type ContenidoMapa } from "@/lib/agent/mapa";
import {
  fmtCreditos,
  type Bloque,
  type ConversacionResumen,
  type EventoAgente,
  type MensajeAgente,
} from "@/lib/agent/tipos";
import { createClient } from "@/lib/supabase/client";
import type { PerfilUsuario } from "@/lib/types";

type BloqueMapa = Extract<Bloque, { tipo: "mapa" }>;
type BloqueArchivo = Extract<Bloque, { tipo: "archivo" }>;
type BloqueEstimado = Extract<Bloque, { tipo: "estimado" }>;

const SUGERENCIAS = [
  "Quiero todos los distribuidores Geely en México con coordenadas en un Excel",
  "¿Cuántas tiendas de conveniencia hay en Mérida?",
  "¿Qué universo hay a 3 km de las sucursales de mi plan?",
];

// ------------------------------------------------------------------
// Texto del agente: párrafos, listas y **negritas** (sin HTML crudo)
// ------------------------------------------------------------------

function enLinea(texto: string): ReactNode[] {
  return texto.split(/(\*\*[^*]+\*\*)/g).map((parte, i) =>
    parte.startsWith("**") && parte.endsWith("**") ? (
      <strong key={i} className="font-semibold text-texto-primario">
        {parte.slice(2, -2)}
      </strong>
    ) : (
      <span key={i}>{parte}</span>
    )
  );
}

function TextoAgente({ texto }: { texto: string }) {
  const grupos: { lista: boolean; lineas: string[] }[] = [];
  for (const cruda of texto.split("\n")) {
    const linea = cruda.trimEnd();
    if (!linea.trim()) {
      grupos.push({ lista: false, lineas: [] });
      continue;
    }
    const esLista = /^\s*([-•*]|\d+[.)])\s+/.test(linea);
    const ultimo = grupos[grupos.length - 1];
    if (ultimo && ultimo.lista === esLista && ultimo.lineas.length > 0) ultimo.lineas.push(linea);
    else grupos.push({ lista: esLista, lineas: [linea] });
  }
  return (
    <div className="space-y-2 text-[14px] leading-relaxed text-texto-primario">
      {grupos
        .filter((g) => g.lineas.length > 0)
        .map((g, i) =>
          g.lista ? (
            <ul key={i} className="list-disc space-y-1 pl-5">
              {g.lineas.map((l, j) => (
                <li key={j}>{enLinea(l.replace(/^\s*([-•*]|\d+[.)])\s+/, ""))}</li>
              ))}
            </ul>
          ) : (
            <p key={i}>
              {g.lineas.map((l, j) => (
                <span key={j}>
                  {j > 0 && <br />}
                  {enLinea(l.replace(/^#{1,4}\s+/, ""))}
                </span>
              ))}
            </p>
          )
        )}
    </div>
  );
}

// ------------------------------------------------------------------
// Tarjetas
// ------------------------------------------------------------------

function TarjetaEstimado({
  bloque,
  activa,
  onResponder,
}: {
  bloque: BloqueEstimado;
  /** Solo el último estimado de la conversación acepta respuesta. */
  activa: boolean;
  onResponder: (accion: "continuar" | "cancelar") => void;
}) {
  return (
    <div className="rounded-tarjeta border border-linea2 bg-panel2 px-4 py-3">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-texto-terciario">Estimado</div>
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="text-[14px] font-medium text-texto-primario">{bloque.etiqueta}</div>
        <div className="text-[18px] font-semibold tabular-nums text-texto-primario">
          ~{fmtCreditos(bloque.creditos)}
        </div>
      </div>
      {activa ? (
        <div className="mt-3 flex gap-2">
          <Boton variante="primario" compacto onClick={() => onResponder("continuar")}>
            Continuar
          </Boton>
          <Boton variante="secundario" compacto onClick={() => onResponder("cancelar")}>
            Cancelar
          </Boton>
        </div>
      ) : (
        <div className="mt-2 text-[12px] text-texto-terciario">Estimado ya respondido.</div>
      )}
    </div>
  );
}

function TarjetaMapa({
  bloque,
  activo,
  onVer,
}: {
  bloque: BloqueMapa;
  activo: boolean;
  onVer: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-tarjeta border border-linea bg-panel2 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-texto-terciario">Mapa</div>
        <div className="truncate text-[14px] font-medium text-texto-primario">{bloque.titulo}</div>
        <div className="text-[12px] tabular-nums text-texto-secundario">
          {bloque.puntos.toLocaleString("es-MX")} puntos
        </div>
      </div>
      <div className="flex shrink-0 gap-2">
        <Boton variante={activo ? "secundario" : "primario"} compacto onClick={onVer} disabled={activo}>
          {activo ? "En el panel" : "Ver en el panel"}
        </Boton>
        <a
          className="btn-secundario !px-2.5 !py-1 !text-xs"
          href={`/agente/mapa/${bloque.mapa_id}`}
          target="_blank"
          rel="noreferrer"
        >
          Pantalla completa
        </a>
      </div>
    </div>
  );
}

function TarjetaArchivo({ bloque }: { bloque: BloqueArchivo }) {
  const vencido = new Date(bloque.expira).getTime() < Date.now();
  return (
    <div className="flex items-center justify-between gap-3 rounded-tarjeta border border-linea bg-panel2 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-texto-terciario">
          {bloque.formato === "excel" ? "Excel" : "PDF"}
        </div>
        <div className="truncate text-[14px] font-medium text-texto-primario" title={bloque.nombre}>
          {bloque.nombre}
        </div>
        <div className="text-[12px] tabular-nums text-texto-secundario">
          {bloque.puntos.toLocaleString("es-MX")} puntos
        </div>
      </div>
      {vencido ? (
        <span className="shrink-0 text-[12px] text-texto-terciario">La liga venció; pide el archivo de nuevo.</span>
      ) : (
        <a className="btn-primario shrink-0 !px-2.5 !py-1 !text-xs" href={bloque.url} target="_blank" rel="noreferrer">
          Descargar
        </a>
      )}
    </div>
  );
}

// ------------------------------------------------------------------
// Panel derecho: mapa activo + archivos de la conversación
// ------------------------------------------------------------------

function PanelDerecho({
  mapa,
  mapas,
  archivos,
  onElegirMapa,
}: {
  mapa: BloqueMapa | null;
  mapas: BloqueMapa[];
  archivos: BloqueArchivo[];
  onElegirMapa: (m: BloqueMapa) => void;
}) {
  const [contenido, setContenido] = useState<ContenidoMapa | null>(null);
  const [fallo, setFallo] = useState(false);
  const mapaId = mapa?.mapa_id ?? null;

  useEffect(() => {
    setContenido(null);
    setFallo(false);
    if (!mapaId) return;
    let vigente = true;
    void (async () => {
      const supabase = createClient();
      const { data } = await supabase.from("agent_mapas").select("contenido").eq("id", mapaId).maybeSingle();
      if (!vigente) return;
      const c = ContenidoMapaSchema.safeParse((data as { contenido: unknown } | null)?.contenido);
      if (c.success) setContenido(c.data);
      else setFallo(true);
    })();
    return () => {
      vigente = false;
    };
  }, [mapaId]);

  return (
    <aside className="tarjeta flex min-h-0 w-[42%] min-w-[340px] flex-col overflow-hidden max-lg:hidden">
      <div className="flex items-center justify-between gap-2 border-b border-linea px-4 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold text-texto-primario">
            {mapa ? mapa.titulo : "Mapa y archivos"}
          </div>
          {mapa && (
            <div className="text-[11px] tabular-nums text-texto-terciario">
              {mapa.puntos.toLocaleString("es-MX")} puntos
            </div>
          )}
        </div>
        {mapas.length > 1 && (
          <select
            className="campo !w-auto !py-1 !text-xs"
            value={mapaId ?? ""}
            onChange={(e) => {
              const m = mapas.find((x) => x.mapa_id === e.target.value);
              if (m) onElegirMapa(m);
            }}
            aria-label="Mapa a mostrar"
          >
            {mapas.map((m) => (
              <option key={m.mapa_id} value={m.mapa_id}>
                {m.titulo}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="relative min-h-0 flex-1 bg-panel2">
        {contenido ? (
          <LienzoMapaAgente contenido={contenido} />
        ) : (
          <div className="flex h-full items-center justify-center px-8 text-center text-[13px] text-texto-terciario">
            {!mapa
              ? "Aquí aparece el mapa cuando una consulta entrega puntos."
              : fallo
                ? "No se pudo cargar este mapa."
                : "Cargando mapa…"}
          </div>
        )}
      </div>
      {archivos.length > 0 && (
        <div className="max-h-[32%] space-y-2 overflow-y-auto border-t border-linea p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-texto-terciario">Archivos</div>
          {archivos.map((a) => (
            <TarjetaArchivo key={a.url} bloque={a} />
          ))}
        </div>
      )}
    </aside>
  );
}

// ------------------------------------------------------------------
// Vista
// ------------------------------------------------------------------

export default function ConsultaView({ usuario }: { usuario: PerfilUsuario | null }) {
  const [conversaciones, setConversaciones] = useState<ConversacionResumen[]>([]);
  const [conversacionId, setConversacionId] = useState<string | null>(null);
  const [mensajes, setMensajes] = useState<MensajeAgente[]>([]);
  const [entrada, setEntrada] = useState("");
  const [paso, setPaso] = useState<string | null>(null);
  const [enVivo, setEnVivo] = useState<Bloque[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [mapaActivo, setMapaActivo] = useState<BloqueMapa | null>(null);
  const finRef = useRef<HTMLDivElement>(null);
  const ocupado = paso !== null;

  const cargarConversaciones = useCallback(async () => {
    const supabase = createClient();
    const { data } = await supabase
      .from("agent_conversations")
      .select("id, titulo, creditos, updated_at")
      .order("updated_at", { ascending: false })
      .limit(40);
    if (data) setConversaciones(data as ConversacionResumen[]);
  }, []);

  useEffect(() => {
    void cargarConversaciones();
  }, [cargarConversaciones]);

  const abrir = useCallback(async (id: string) => {
    setConversacionId(id);
    setError(null);
    setEnVivo([]);
    const supabase = createClient();
    const { data } = await supabase
      .from("agent_messages")
      .select("id, rol, bloques, creditos, created_at")
      .eq("conversacion_id", id)
      .order("id", { ascending: true })
      .limit(200);
    const lista = (data ?? []) as MensajeAgente[];
    setMensajes(lista);
    const mapas = lista.flatMap((m) => m.bloques).filter((b): b is BloqueMapa => b.tipo === "mapa");
    setMapaActivo(mapas[mapas.length - 1] ?? null);
  }, []);

  const nueva = useCallback(() => {
    setConversacionId(null);
    setMensajes([]);
    setEnVivo([]);
    setMapaActivo(null);
    setError(null);
  }, []);

  useEffect(() => {
    finRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [mensajes, enVivo, paso]);

  const enviar = useCallback(
    async (texto: string, accion?: "continuar" | "cancelar") => {
      const limpio = texto.trim();
      if (ocupado || (!limpio && !accion)) return;
      setError(null);
      setEntrada("");
      setEnVivo([]);
      setPaso("Enviando…");
      const visible = limpio || (accion === "continuar" ? "Continuar" : "Cancelar");
      setMensajes((m) => [
        ...m,
        {
          id: `local-${Date.now()}`,
          rol: "usuario",
          bloques: [{ tipo: "texto", texto: visible }],
          creditos: 0,
          created_at: new Date().toISOString(),
        },
      ]);
      try {
        const r = await fetch("/api/agente", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(conversacionId ? { conversacion_id: conversacionId } : {}),
            mensaje: limpio,
            ...(accion ? { accion } : {}),
          }),
        });
        if (!r.ok || !r.body) {
          const j = (await r.json().catch(() => null)) as { error?: string } | null;
          throw new Error(j?.error ?? "No se pudo enviar la consulta.");
        }
        const lector = r.body.getReader();
        const decodificador = new TextDecoder();
        let resto = "";
        const procesar = (e: EventoAgente) => {
          if (e.tipo === "conversacion") setConversacionId(e.id);
          else if (e.tipo === "paso") setPaso(e.texto);
          else if (e.tipo === "bloque") {
            setEnVivo((b) => [...b, e.bloque]);
            if (e.bloque.tipo === "mapa") setMapaActivo(e.bloque);
          } else if (e.tipo === "fin") {
            setEnVivo([]);
            setMensajes((m) => [
              ...m,
              {
                id: `local-${Date.now()}-a`,
                rol: "agente",
                bloques: e.bloques,
                creditos: e.creditos,
                created_at: new Date().toISOString(),
              },
            ]);
          } else if (e.tipo === "error") setError(e.mensaje);
        };
        for (;;) {
          const { done, value } = await lector.read();
          if (done) break;
          resto += decodificador.decode(value, { stream: true });
          const lineas = resto.split("\n");
          resto = lineas.pop() ?? "";
          for (const l of lineas) {
            if (!l.trim()) continue;
            try {
              procesar(JSON.parse(l) as EventoAgente);
            } catch {
              /* línea incompleta o ajena: se ignora */
            }
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "No se pudo enviar la consulta.");
      } finally {
        setPaso(null);
        void cargarConversaciones();
      }
    },
    [ocupado, conversacionId, cargarConversaciones]
  );

  const todos = useMemo(() => mensajes.flatMap((m) => m.bloques), [mensajes]);
  const mapas = useMemo(
    () => [...todos, ...enVivo].filter((b): b is BloqueMapa => b.tipo === "mapa"),
    [todos, enVivo]
  );
  const archivos = useMemo(
    () => [...todos, ...enVivo].filter((b): b is BloqueArchivo => b.tipo === "archivo").reverse(),
    [todos, enVivo]
  );
  // el estimado solo se puede responder si es lo último que dijo el agente
  const ultimo = mensajes[mensajes.length - 1];
  const estimadoActivo =
    !ocupado && ultimo?.rol === "agente"
      ? (ultimo.bloques.find((b): b is BloqueEstimado => b.tipo === "estimado")?.id ?? null)
      : null;
  const chipsActivos = !ocupado && ultimo?.rol === "agente";

  return (
    <div className="flex h-screen flex-col gap-3 overflow-hidden bg-fondo p-3">
      <AppHeader usuario={usuario} status={ocupado ? { tipo: "busy", texto: paso ?? "" } : undefined} />

      <div className="flex min-h-0 flex-1 gap-3">
        {/* Historial */}
        <aside className="tarjeta flex w-60 shrink-0 flex-col overflow-hidden max-md:hidden">
          <div className="border-b border-linea p-3">
            <Boton variante="primario" compacto className="w-full" onClick={nueva} disabled={ocupado}>
              + Nueva consulta
            </Boton>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {conversaciones.length === 0 && (
              <p className="px-2 py-3 text-[12px] text-texto-terciario">Tus consultas aparecerán aquí.</p>
            )}
            {conversaciones.map((c) => (
              <button
                key={c.id}
                onClick={() => !ocupado && void abrir(c.id)}
                disabled={ocupado}
                className={`mb-1 block w-full rounded-control px-2.5 py-2 text-left transition-colors duration-rapida ${
                  c.id === conversacionId ? "bg-superficie-hover" : "hover:bg-superficie-hover"
                }`}
              >
                <div className="truncate text-[13px] font-medium text-texto-primario">{c.titulo}</div>
                <div className="text-[11px] tabular-nums text-texto-terciario">
                  {new Date(c.updated_at).toLocaleDateString("es-MX", { day: "numeric", month: "short" })} ·{" "}
                  {fmtCreditos(Number(c.creditos) || 0)}
                </div>
              </button>
            ))}
          </div>
        </aside>

        {/* Chat */}
        <main className="tarjeta flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              {mensajes.length === 0 && !ocupado && (
                <div className="py-10">
                  <h1 className="text-[22px] font-semibold text-texto-primario">¿Qué territorio revisamos?</h1>
                  <p className="mt-1 text-[14px] text-texto-secundario">
                    Pregunta por una marca, una categoría o una zona. Antes de gastar créditos te muestro el
                    estimado.
                  </p>
                  <div className="mt-5 flex flex-col items-start gap-2">
                    {SUGERENCIAS.map((s) => (
                      <button
                        key={s}
                        onClick={() => void enviar(s)}
                        className="rounded-chip border border-linea bg-panel2 px-3.5 py-2 text-left text-[13px] text-texto-primario transition-colors duration-rapida hover:border-linea2 hover:bg-superficie-hover"
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {mensajes.map((m) =>
                m.rol === "usuario" ? (
                  <div key={m.id} className="flex justify-end">
                    <div className="max-w-[80%] whitespace-pre-wrap rounded-tarjeta bg-superficie-hover px-4 py-2.5 text-[14px] text-texto-primario">
                      {m.bloques.map((b) => (b.tipo === "texto" ? b.texto : "")).join("\n")}
                    </div>
                  </div>
                ) : (
                  <div key={m.id} className="flex flex-col gap-3">
                    {m.bloques.map((b, i) => {
                      if (b.tipo === "texto") return <TextoAgente key={i} texto={b.texto} />;
                      if (b.tipo === "estimado") {
                        return (
                          <TarjetaEstimado
                            key={i}
                            bloque={b}
                            activa={b.id === estimadoActivo}
                            onResponder={(accion) => void enviar("", accion)}
                          />
                        );
                      }
                      if (b.tipo === "mapa") {
                        return (
                          <TarjetaMapa
                            key={i}
                            bloque={b}
                            activo={mapaActivo?.mapa_id === b.mapa_id}
                            onVer={() => setMapaActivo(b)}
                          />
                        );
                      }
                      if (b.tipo === "archivo") return <TarjetaArchivo key={i} bloque={b} />;
                      if (b.tipo === "chips") {
                        return (
                          <div key={i} className="flex flex-wrap gap-2">
                            {b.opciones.map((o) => (
                              <button
                                key={o}
                                disabled={!chipsActivos || m.id !== ultimo?.id}
                                onClick={() => void enviar(o)}
                                className="rounded-chip border border-linea2 px-3 py-1.5 text-[13px] font-medium text-texto-primario transition-colors duration-rapida hover:bg-superficie-hover disabled:cursor-default disabled:opacity-50"
                              >
                                {o}
                              </button>
                            ))}
                          </div>
                        );
                      }
                      return null;
                    })}
                    <div className="text-[11px] tabular-nums text-texto-terciario">
                      Esta consulta costó {fmtCreditos(Number(m.creditos) || 0)}
                    </div>
                  </div>
                )
              )}

              {ocupado && (
                <div className="flex flex-col gap-3">
                  {enVivo.map((b, i) =>
                    b.tipo === "mapa" ? (
                      <TarjetaMapa key={i} bloque={b} activo={mapaActivo?.mapa_id === b.mapa_id} onVer={() => setMapaActivo(b)} />
                    ) : b.tipo === "archivo" ? (
                      <TarjetaArchivo key={i} bloque={b} />
                    ) : null
                  )}
                  <div className="flex items-center gap-2.5 text-[13px] text-texto-secundario" role="status" aria-live="polite">
                    <span className="dot-pulso h-2 w-2 rounded-full bg-cian" />
                    {paso}
                  </div>
                </div>
              )}

              {error && (
                <div className="rounded-control border border-error/40 bg-error/10 px-3 py-2 text-[13px] text-error">
                  {error}
                </div>
              )}
              <div ref={finRef} />
            </div>
          </div>

          <form
            className="border-t border-linea px-5 py-3"
            onSubmit={(e) => {
              e.preventDefault();
              void enviar(entrada);
            }}
          >
            <div className="mx-auto flex max-w-3xl items-end gap-2">
              <textarea
                className="campo max-h-40 min-h-[44px] flex-1 resize-none !text-[14px]"
                rows={1}
                value={entrada}
                placeholder="Escribe tu consulta: una marca, una categoría, una zona…"
                onChange={(e) => setEntrada(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void enviar(entrada);
                  }
                }}
                disabled={ocupado}
                aria-label="Tu consulta"
              />
              <Boton variante="primario-firma" type="submit" disabled={ocupado || !entrada.trim()}>
                Enviar
              </Boton>
            </div>
          </form>
        </main>

        <PanelDerecho mapa={mapaActivo} mapas={mapas} archivos={archivos} onElegirMapa={setMapaActivo} />
      </div>
    </div>
  );
}
