"use client";

// CONSULTA — la puerta de entrada de Seeker. El agente es la home:
// al entrar, un campo grande centrado con chips de ejemplo (estilo
// Claude/ChatGPT); al conversar, chat con el mapa y los archivos que
// el agente genera en el panel derecho. La navegación vive en una
// barra lateral colapsable (drawer en móvil): Nueva consulta,
// historial de conversaciones y las secciones de siempre (Planes,
// Censos, OOH, Admin). Los mensajes del agente se arman con bloques:
// texto, estimado (Continuar / Cancelar), mapa, archivo y chips.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import GloboVivo from "./GloboVivo";
import GravitiMark, { GravitiFirma } from "./GravitiMark";
import { LienzoMapaAgente } from "./MapaAgente";
import TramaAbstracta from "./TramaAbstracta";
import UniversoConsulta from "./UniversoConsulta";
import { Boton } from "./ui";
import { ContenidoMapaSchema, type ContenidoMapa } from "@/lib/agent/mapa";
import {
  fmtCreditos,
  type Bloque,
  type ConversacionResumen,
  type EventoAgente,
  type MensajeAgente,
} from "@/lib/agent/tipos";
import { parsearArchivo } from "@/lib/parse";
import { createClient } from "@/lib/supabase/client";
import type { LatLng, PerfilUsuario } from "@/lib/types";

type BloqueMapa = Extract<Bloque, { tipo: "mapa" }>;
type BloqueArchivo = Extract<Bloque, { tipo: "archivo" }>;
type BloqueEstimado = Extract<Bloque, { tipo: "estimado" }>;
type BloqueUni = Extract<Bloque, { tipo: "universo" }>;

/** Chips de ejemplo de la home. El último abre la carga de CSV. */
const SUGERENCIAS = [
  "Distribuidores Geely en México con coordenadas",
  "¿Cuántas tiendas de conveniencia hay en Mérida?",
  "Competencia de cafeterías a 1 km de los Starbucks de Polanco",
] as const;
const SUGERENCIA_CSV = "Universo 18+ alrededor de mis puntos";

/** Nombre de pila para el saludo: primer nombre del perfil (viene del
 * given_name de Google vía profiles.nombre) o el prefijo del correo. */
function nombrePila(u: PerfilUsuario | null): string {
  const base = u?.nombre?.trim().split(/\s+/)[0] || u?.email?.split("@")[0] || "";
  return base ? base[0].toUpperCase() + base.slice(1) : "";
}

/** Puntos de una hoja cargada que viajan con el mensaje. */
interface PuntoHoja {
  nombre: string;
  direccion?: string;
  lat?: number;
  lng?: number;
}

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
// Indicador de actividad: el paso REAL en curso (mismo componente en
// la home, el chat y el campo de entrada)
// ------------------------------------------------------------------

function PasoEnCurso({ texto }: { texto: string }) {
  return (
    <div
      className="flex items-center gap-2.5 text-[13px] text-texto-secundario"
      role="status"
      aria-live="polite"
    >
      <span className="dot-pulso h-2 w-2 shrink-0 rounded-full bg-cian" />
      <span className="truncate">{texto}</span>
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
  universo,
  planId,
  onElegirMapa,
}: {
  mapa: BloqueMapa | null;
  mapas: BloqueMapa[];
  archivos: BloqueArchivo[];
  /** Último censar_universo de la conversación: gráficas bajo el mapa. */
  universo: BloqueUni | null;
  /** Plan ligado a la conversación: habilita "Abrir en Planes". */
  planId: string | null;
  onElegirMapa: (m: BloqueMapa) => void;
}) {
  const [contenido, setContenido] = useState<ContenidoMapa | null>(null);
  const [fallo, setFallo] = useState(false);
  /** Punto del ranking al que el mapa hace zoom. */
  const [foco, setFoco] = useState<LatLng | null>(null);
  const mapaId = mapa?.mapa_id ?? null;
  const radioUniverso = universo?.radio_m ?? null;
  const paraMapa = useMemo(
    () => (radioUniverso !== null ? { radio_m: radioUniverso } : null),
    [radioUniverso]
  );

  useEffect(() => {
    setContenido(null);
    setFallo(false);
    setFoco(null);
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
        <div className="flex shrink-0 items-center gap-2">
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
          {planId && (
            <Link href={`/planner/${planId}`} className="btn-secundario !px-2.5 !py-1 !text-xs">
              Abrir en Planes
            </Link>
          )}
        </div>
      </div>
      <div className="relative min-h-0 flex-1 bg-panel2">
        {contenido ? (
          <LienzoMapaAgente contenido={contenido} foco={foco} universo={paraMapa} />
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
      {universo && (
        <div className="max-h-[48%] shrink-0 overflow-y-auto">
          <UniversoConsulta bloque={universo} onFoco={setFoco} />
        </div>
      )}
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
// Barra lateral: Nueva consulta, historial y las secciones de Seeker
// ------------------------------------------------------------------

const SECCIONES: { href: string; etiqueta: string; soloAdmin?: boolean }[] = [
  { href: "/planes", etiqueta: "Planes" },
  { href: "/censos", etiqueta: "Censos" },
  { href: "/ooh", etiqueta: "OOH" },
  { href: "/admin", etiqueta: "Admin", soloAdmin: true },
];

function Sidebar({
  usuario,
  conversaciones,
  conversacionId,
  ocupado,
  colapsada,
  onColapsar,
  onNueva,
  onAbrir,
  onCerrarDrawer,
}: {
  usuario: PerfilUsuario | null;
  conversaciones: ConversacionResumen[];
  conversacionId: string | null;
  ocupado: boolean;
  colapsada: boolean;
  onColapsar: () => void;
  onNueva: () => void;
  onAbrir: (id: string) => void;
  onCerrarDrawer: () => void;
}) {
  const router = useRouter();

  async function cerrarSesion() {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* logo + colapsar */}
      <div className={`flex items-center border-b border-linea px-3 py-3 ${colapsada ? "justify-center" : "justify-between"}`}>
        {colapsada ? (
          <GravitiMark size={24} />
        ) : (
          <Link href="/" onClick={onCerrarDrawer} aria-label="Seeker — inicio">
            <GravitiFirma height={31} />
          </Link>
        )}
        <button
          onClick={onColapsar}
          className={`rounded-control px-1.5 py-1 font-mono text-xs text-texto-terciario transition-colors duration-rapida hover:bg-superficie-hover hover:text-texto-primario max-md:hidden ${colapsada ? "mt-2 absolute left-3 top-12" : ""}`}
          title={colapsada ? "Expandir la barra" : "Colapsar la barra"}
          aria-label={colapsada ? "Expandir la barra lateral" : "Colapsar la barra lateral"}
        >
          {colapsada ? "»" : "«"}
        </button>
      </div>

      <div className="p-3">
        <Boton
          variante="primario"
          compacto
          className="w-full"
          onClick={() => {
            onNueva();
            onCerrarDrawer();
          }}
          disabled={ocupado}
          title="Empieza una conversación nueva con el agente"
        >
          {colapsada ? "+" : "+ Nueva consulta"}
        </Boton>
      </div>

      {/* saludo, arriba del historial */}
      {!colapsada && usuario && (
        <div className="px-3 pb-2 text-[13px] font-medium text-texto-primario">
          Hola, {nombrePila(usuario)}
          {usuario.rol === "admin" && (
            <span className="font-normal text-texto-terciario"> · admin</span>
          )}
        </div>
      )}

      {/* historial de conversaciones */}
      {!colapsada && (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {conversaciones.length === 0 && (
            <p className="px-2 py-3 text-[12px] text-texto-terciario">Tus consultas aparecerán aquí.</p>
          )}
          {conversaciones.map((c) => (
            <button
              key={c.id}
              onClick={() => {
                if (!ocupado) {
                  onAbrir(c.id);
                  onCerrarDrawer();
                }
              }}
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
      )}
      {colapsada && <div className="min-h-0 flex-1" />}

      {/* secciones de Seeker (lo que antes era el header) */}
      <nav className="border-t border-linea p-2">
        {SECCIONES.filter((s) => !s.soloAdmin || usuario?.rol === "admin").map((s) => (
          <Link
            key={s.href}
            href={s.href}
            onClick={onCerrarDrawer}
            className={`mb-0.5 block rounded-control px-2.5 py-1.5 text-[13px] font-medium text-texto-secundario transition-colors duration-rapida hover:bg-superficie-hover hover:text-texto-primario ${colapsada ? "text-center" : ""}`}
            title={s.etiqueta}
          >
            {colapsada ? s.etiqueta.slice(0, 1) : s.etiqueta}
          </Link>
        ))}
      </nav>

      {/* usuario y cerrar sesión */}
      {usuario && (
        <div className="border-t border-linea p-3">
          {!colapsada && (
            <div className="mb-1.5 truncate text-[12px] text-texto-secundario" title={usuario.email}>
              {usuario.nombre ?? usuario.email}
              {usuario.rol === "admin" && <span className="ml-1 text-violeta">· admin</span>}
            </div>
          )}
          <Boton variante="fantasma" compacto className="w-full" onClick={() => void cerrarSesion()}>
            {colapsada ? "⏻" : "Cerrar sesión"}
          </Boton>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------
// Vista
// ------------------------------------------------------------------

export default function ConsultaView({ usuario }: { usuario: PerfilUsuario | null }) {
  const [conversaciones, setConversaciones] = useState<ConversacionResumen[]>([]);
  const [conversacionId, setConversacionId] = useState<string | null>(null);
  const [planIdConv, setPlanIdConv] = useState<string | null>(null);
  const [mensajes, setMensajes] = useState<MensajeAgente[]>([]);
  const [entrada, setEntrada] = useState("");
  const [paso, setPaso] = useState<string | null>(null);
  const [enVivo, setEnVivo] = useState<Bloque[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [mapaActivo, setMapaActivo] = useState<BloqueMapa | null>(null);
  const [colapsada, setColapsada] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const finRef = useRef<HTMLDivElement>(null);
  const archivoRef = useRef<HTMLInputElement>(null);
  const ocupado = paso !== null;
  // GLOBO EN VIVO: la home es pantalla completa sin sidebar hasta que
  // llega la PRIMERA respuesta del agente. Mientras "piensa" (mensaje
  // del usuario enviado, sin respuesta aún) el globo acelera; con la
  // respuesta se desvanece (400 ms) y entra la conversación.
  const sinRespuesta = !mensajes.some((m) => m.rol === "agente");
  const [globoMontado, setGloboMontado] = useState(true);
  const [globoSaliendo, setGloboSaliendo] = useState(false);
  useEffect(() => {
    if (sinRespuesta) {
      setGloboMontado(true);
      setGloboSaliendo(false);
      return;
    }
    setGloboSaliendo(true);
    const t = setTimeout(() => {
      setGloboMontado(false);
      setGloboSaliendo(false);
    }, 400);
    return () => clearTimeout(t);
  }, [sinRespuesta]);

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
    const [{ data }, { data: conv }] = await Promise.all([
      supabase
        .from("agent_messages")
        .select("id, rol, bloques, creditos, created_at")
        .eq("conversacion_id", id)
        .order("id", { ascending: true })
        .limit(200),
      supabase.from("agent_conversations").select("plan_id").eq("id", id).maybeSingle(),
    ]);
    const lista = (data ?? []) as MensajeAgente[];
    setMensajes(lista);
    setPlanIdConv(((conv as { plan_id: string | null } | null)?.plan_id as string | null) ?? null);
    const mapas = lista.flatMap((m) => m.bloques).filter((b): b is BloqueMapa => b.tipo === "mapa");
    setMapaActivo(mapas[mapas.length - 1] ?? null);
  }, []);

  const nueva = useCallback(() => {
    setConversacionId(null);
    setPlanIdConv(null);
    setMensajes([]);
    setEnVivo([]);
    setMapaActivo(null);
    setError(null);
  }, []);

  useEffect(() => {
    finRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [mensajes, enVivo, paso]);

  const enviar = useCallback(
    async (
      texto: string,
      accion?: "continuar" | "cancelar",
      hoja?: { puntos: PuntoHoja[]; origen_archivo: string }
    ) => {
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
            ...(hoja ? hoja : {}),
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

  /** Chip "Universo 18+ alrededor de mis puntos": carga de CSV/Excel.
   * La hoja se parsea aquí (detección automática de columnas, la misma
   * del Buscador) y los puntos viajan con el mensaje — entran como
   * conjunto al estado de la conversación. */
  const cargarHoja = useCallback(
    async (file: File) => {
      try {
        const parseado = await parsearArchivo(file);
        const puntos: PuntoHoja[] = [
          ...parseado.origenes.map((o) => ({
            nombre: o.nombre ?? "",
            ...(o.direccion ? { direccion: o.direccion } : {}),
            lat: o.lat,
            lng: o.lng,
          })),
          ...parseado.direcciones.map((d) => ({
            nombre: d.nombre ?? "",
            direccion: d.direccion,
          })),
        ].slice(0, 5000);
        if (puntos.length === 0) {
          setError("La hoja no trae puntos: necesita lat/lng o una columna de dirección.");
          return;
        }
        const conXY = puntos.filter((p) => typeof p.lat === "number").length;
        await enviar(
          `${SUGERENCIA_CSV} — cargué la hoja "${file.name}" con ${puntos.length} puntos (${conXY} con coordenada).`,
          undefined,
          { puntos, origen_archivo: file.name }
        );
      } catch {
        setError("No se pudo leer la hoja. Usa un CSV o Excel con columnas de lat/lng o dirección.");
      }
    },
    [enviar]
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
  // el último universo censado de la conversación (gráficas del panel)
  const universo = useMemo(() => {
    const us = [...todos, ...enVivo].filter((b): b is BloqueUni => b.tipo === "universo");
    return us[us.length - 1] ?? null;
  }, [todos, enVivo]);
  // el estimado solo se puede responder si es lo último que dijo el agente
  const ultimo = mensajes[mensajes.length - 1];
  const estimadoActivo =
    !ocupado && ultimo?.rol === "agente"
      ? (ultimo.bloques.find((b): b is BloqueEstimado => b.tipo === "estimado")?.id ?? null)
      : null;
  const chipsActivos = !ocupado && ultimo?.rol === "agente";

  return (
    <div className="flex h-screen overflow-hidden bg-fondo">
      {/* input de archivo compartido (chip de CSV) */}
      <input
        ref={archivoRef}
        type="file"
        accept=".csv,.xlsx,.xls,.tsv,.txt"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void cargarHoja(f);
        }}
      />

      {/* sidebar: fija en escritorio (solo con conversación), drawer
          en móvil y desde la home del globo */}
      {!sinRespuesta && (
        <aside
          className={`shrink-0 border-r border-linea bg-panel transition-[width] duration-200 max-md:hidden ${colapsada ? "w-14" : "w-64"}`}
        >
          <Sidebar
            usuario={usuario}
            conversaciones={conversaciones}
            conversacionId={conversacionId}
            ocupado={ocupado}
            colapsada={colapsada}
            onColapsar={() => setColapsada((v) => !v)}
            onNueva={nueva}
            onAbrir={(id) => void abrir(id)}
            onCerrarDrawer={() => setDrawer(false)}
          />
        </aside>
      )}
      {drawer && (
        <div className="fixed inset-0 z-[1500]">
          <button
            className="absolute inset-0 bg-fondo/70 backdrop-blur-[1px]"
            onClick={() => setDrawer(false)}
            aria-label="Cerrar el menú"
          />
          <aside className="absolute inset-y-0 left-0 w-72 border-r border-linea bg-panel shadow-xl">
            <Sidebar
              usuario={usuario}
              conversaciones={conversaciones}
              conversacionId={conversacionId}
              ocupado={ocupado}
              colapsada={false}
              onColapsar={() => setDrawer(false)}
              onNueva={nueva}
              onAbrir={(id) => void abrir(id)}
              onCerrarDrawer={() => setDrawer(false)}
            />
          </aside>
        </div>
      )}

      {/* contenido: la conversación. Se monta con la primera respuesta
          (el globo se desvanece encima, 400 ms). */}
      {!sinRespuesta && (
        <div className="flex min-w-0 flex-1 flex-col gap-3 p-3">
          {/* botón de menú en móvil */}
          <button
            onClick={() => setDrawer(true)}
            className="fixed left-3 top-3 z-[1200] rounded-control border border-linea bg-panel px-2.5 py-1.5 font-mono text-sm text-texto-secundario shadow-sm md:hidden"
            aria-label="Abrir el menú"
          >
            ☰
          </button>

          <div className="flex min-h-0 flex-1 gap-3">
            {/* Chat */}
            <main className="tarjeta flex min-w-0 flex-1 flex-col overflow-hidden">
              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
                <div className="mx-auto flex max-w-3xl flex-col gap-5">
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
                      <PasoEnCurso texto={paso ?? ""} />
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
                  {/* mientras el agente trabaja, el campo muestra el
                      paso REAL en curso en lugar del textarea */}
                  {ocupado ? (
                    <div className="flex min-h-[44px] flex-1 items-center rounded-control border border-linea bg-panel2 px-3">
                      <PasoEnCurso texto={paso ?? ""} />
                    </div>
                  ) : (
                    <textarea
                      className="campo max-h-40 min-h-[44px] flex-1 resize-none !text-[14px]"
                      rows={1}
                      value={entrada}
                      placeholder="¿Qué quieres saber del territorio?"
                      onChange={(e) => setEntrada(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void enviar(entrada);
                        }
                      }}
                      aria-label="Tu consulta"
                    />
                  )}
                  <Boton variante="primario-firma" type="submit" disabled={ocupado || !entrada.trim()}>
                    Enviar
                  </Boton>
                </div>
              </form>
            </main>

            <PanelDerecho
              mapa={mapaActivo}
              mapas={mapas}
              archivos={archivos}
              universo={universo}
              planId={planIdConv}
              onElegirMapa={setMapaActivo}
            />
          </div>
        </div>
      )}

      {/* HOME = GLOBO EN VIVO + CONSULTA: pantalla completa sin
          sidebar. "Pensando": el globo acelera, los arcos se
          multiplican y la línea de progreso firma corre con el paso
          real del agente. */}
      {globoMontado && (
        <div
          className={`fixed inset-0 z-[1000] overflow-hidden bg-fondo transition-opacity duration-[400ms] ${
            globoSaliendo ? "opacity-0" : "opacity-100"
          }`}
        >
          <TramaAbstracta opacidad={0.05} />

          {/* globo: disco grande anclado al centro-bajo */}
          <div className="pointer-events-none absolute left-1/2 top-[42%] w-[min(94vw,880px)] -translate-x-1/2">
            <GloboVivo pensando={ocupado} />
          </div>

          {/* barra superior: firma + menú (historial y secciones) */}
          <div className="relative z-10 flex items-center justify-between px-6 py-5 max-md:px-4">
            <GravitiFirma height={31} />
            <button
              onClick={() => setDrawer(true)}
              className="rounded-control border border-linea bg-panel/80 px-3 py-1.5 text-[13px] font-medium text-texto-secundario transition-colors duration-rapida hover:border-linea2 hover:text-texto-primario"
              aria-label="Abrir el menú"
            >
              ☰ Menú
            </button>
          </div>

          {/* saludo + consulta, encima del globo */}
          <div className="relative z-10 mx-auto flex w-full max-w-3xl flex-col items-center px-5 pt-[7vh] text-center max-md:pt-[4vh]">
            <h1 className="text-[48px] font-medium leading-[1.15] text-texto-primario max-md:text-[30px]">
              {nombrePila(usuario) ? (
                <>
                  Hola, <span className="text-violeta">{nombrePila(usuario)}</span>.
                </>
              ) : (
                <>Hola.</>
              )}
            </h1>
            <p className="mt-1 text-[29px] font-medium leading-[36px] text-texto-secundario max-md:text-[19px] max-md:leading-[26px]">
              ¿Qué quieres saber del territorio?
            </p>

            {ocupado ? (
              /* pensando: línea de progreso firma + paso real */
              <div className="mt-9 w-full max-w-xl">
                {mensajes.length > 0 && (
                  <p className="mb-4 truncate text-[14px] text-texto-terciario">
                    {mensajes[mensajes.length - 1]?.bloques
                      .map((b) => (b.tipo === "texto" ? b.texto : ""))
                      .join(" ")}
                  </p>
                )}
                <div className="barra-progreso-firma" />
                <div className="mt-3 flex justify-center">
                  <PasoEnCurso texto={paso ?? ""} />
                </div>
              </div>
            ) : (
              <>
                <form
                  className="mt-8 w-full max-w-2xl"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void enviar(entrada);
                  }}
                >
                  <div className="flex items-end gap-2 rounded-tarjeta border border-linea bg-panel p-2.5 shadow-sm transition-colors duration-rapida focus-within:border-violeta">
                    <textarea
                      className="max-h-44 min-h-[52px] flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[15px] text-texto-primario placeholder:text-texto-terciario focus:outline-none"
                      rows={2}
                      value={entrada}
                      placeholder="Una marca, una categoría o una zona…"
                      onChange={(e) => setEntrada(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void enviar(entrada);
                        }
                      }}
                      autoFocus
                      aria-label="Tu consulta"
                    />
                    <Boton variante="primario-firma" type="submit" disabled={!entrada.trim()}>
                      Enviar
                    </Boton>
                  </div>
                </form>
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  {SUGERENCIAS.map((s) => (
                    <button
                      key={s}
                      onClick={() => void enviar(s)}
                      className="rounded-chip border border-linea bg-panel/80 px-3.5 py-2 text-left text-[13px] text-texto-primario transition-colors duration-rapida hover:border-violeta/60 hover:bg-superficie-hover"
                    >
                      {s}
                    </button>
                  ))}
                  <button
                    onClick={() => archivoRef.current?.click()}
                    className="rounded-chip border border-linea bg-panel/80 px-3.5 py-2 text-left text-[13px] text-texto-primario transition-colors duration-rapida hover:border-violeta/60 hover:bg-superficie-hover"
                    title="Carga un CSV o Excel con tus puntos (lat/lng o dirección)"
                  >
                    {SUGERENCIA_CSV} <span className="text-texto-terciario">· CSV</span>
                  </button>
                </div>
              </>
            )}

            {error && (
              <div className="mt-6 w-full max-w-xl rounded-control border border-error/40 bg-error/10 px-3 py-2 text-center text-[13px] text-error">
                {error}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
