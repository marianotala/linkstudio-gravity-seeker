"use client";

// BLINDAJE DE COSTOS — panel de /admin:
// 1) SOLICITUDES de corridas grandes: aprobar (arranca sola en la
//    pantalla del solicitante en segundos) o rechazar con nota.
// 2) GASTO de hoy y del mes en MXN por usuario, método y análisis —
//    visible el mismo día, no en la factura.
// 3) CONFIGURACIÓN: límite global diario, umbral de aprobación,
//    tarifas por SKU y tipo de cambio (se calibran contra la consola
//    de facturación de Google).

import { useCallback, useEffect, useState } from "react";
import { configCostosDe, fmtMxn, type ConfigCostos } from "@/lib/costos";
import type { SolicitudCorrida } from "@/lib/corridas";
import { createClient } from "@/lib/supabase/client";

const fmt = (n: number) => n.toLocaleString("es-MX");

/** Gasto del agente IA (RPC agente_gasto_resumen): modelos de Claude
 * + herramientas, en MXN (1 crédito = 1 MXN). */
interface GastoAgente {
  hoy_mxn: number;
  mes_mxn: number;
  llamadas_mes: number;
  conversaciones_mes: number;
  por_modelo: { nombre: string; llamadas: number; hoy_mxn: number; mes_mxn: number }[];
  por_herramienta: { nombre: string; llamadas: number; errores: number; hoy_mxn: number; mes_mxn: number }[];
}

/** Llaves de servidor del agente presentes (GET /api/agente/config). */
interface ConfigAgente {
  busqueda_web: "serper" | "brave" | null;
  anthropic: boolean;
  render_js: boolean;
}

interface ResumenGasto {
  hoy_mxn: number;
  mes_mxn: number;
  hoy_consultas: number;
  mes_consultas: number;
  hoy_cache: number;
  mes_cache: number;
  usuarios: {
    email: string;
    nombre: string | null;
    hoy_mxn: number;
    mes_mxn: number;
    hoy_consultas: number;
    mes_consultas: number;
  }[];
  metodos: {
    metodo: string;
    hoy_mxn: number;
    mes_mxn: number;
    hoy_consultas: number;
    mes_consultas: number;
    mes_cache: number;
  }[];
  contextos: {
    contexto: string;
    mes_mxn: number;
    mes_consultas: number;
    mes_cache?: number;
    /** % de consultas servidas del caché ($0) sobre el total. */
    cache_pct?: number;
    /** Última corrida que PAGÓ a Google para esta búsqueda. */
    ultima_pagada?: string | null;
  }[];
}

type SolicitudConPerfil = SolicitudCorrida & {
  profiles?: { email: string; nombre: string | null } | null;
};

const inputCls =
  "rounded-md border border-linea bg-panel2 px-3 py-2 font-mono text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-cian focus:outline-none";

const ETIQUETA_METODO: Record<string, string> = {
  text: "Text Search",
  nearby: "Nearby Search",
  geocode: "Geocoding",
  autocomplete_sesion: "Autocomplete (sesiones)",
  cache: "Caché (gratis)",
  maps_js: "Cargas de mapa (registro anterior)",
  mapa_dinamico: "Cargas de mapa (Dynamic Maps)",
  mapa_estatico: "Mapas de PDF (Static Maps)",
  street_view: "Street View (panoramas)",
  // proveedores del AGENTE IA (los Google del agente salen arriba con
  // contexto "agente · herramienta")
  agente_busqueda_web: "Agente IA · búsqueda web (Serper)",
  agente_claude: "Agente IA · Claude",
};

/** Métodos de mapa: en el historial se muestran con su número de
 * cargas además del costo. */
const METODOS_MAPA = new Set(["maps_js", "mapa_dinamico", "mapa_estatico", "street_view"]);

const CAMPOS_CONFIG: { clave: keyof ConfigCostos; etiqueta: string }[] = [
  { clave: "limite_global_mxn_dia", etiqueta: "Límite global MXN/día" },
  { clave: "umbral_aprobacion_consultas", etiqueta: "Umbral aprobación (consultas)" },
  { clave: "umbral_aprobacion_mxn", etiqueta: "Umbral aprobación (MXN)" },
  { clave: "tipo_cambio_mxn", etiqueta: "Tipo de cambio USD→MXN" },
  { clave: "usd_text_por_mil", etiqueta: "Text Search USD/1000" },
  { clave: "usd_nearby_por_mil", etiqueta: "Nearby USD/1000" },
  { clave: "usd_geocode_por_mil", etiqueta: "Geocoding USD/1000" },
  { clave: "usd_sesion_autocomplete_por_mil", etiqueta: "Sesión autocomplete USD/1000" },
  { clave: "usd_mapa_dinamico_por_mil", etiqueta: "Carga de mapa (Dynamic Maps) USD/1000" },
  { clave: "usd_mapa_estatico_por_mil", etiqueta: "Mapa de PDF (Static Maps) USD/1000" },
  { clave: "usd_street_view_por_mil", etiqueta: "Street View USD/1000" },
  { clave: "usd_busqueda_web_por_mil", etiqueta: "Agente: búsqueda web USD/1000" },
  { clave: "factor_paginacion", etiqueta: "Factor de paginación (estimador)" },
];

export default function AdminCostos() {
  const [gasto, setGasto] = useState<ResumenGasto | null>(null);
  const [agente, setAgente] = useState<GastoAgente | null>(null);
  const [configAgente, setConfigAgente] = useState<ConfigAgente | null>(null);
  const [agenteAbierto, setAgenteAbierto] = useState(false);
  const [solicitudes, setSolicitudes] = useState<SolicitudConPerfil[]>([]);
  const [notas, setNotas] = useState<Record<string, string>>({});
  const [ocupadoId, setOcupadoId] = useState<string | null>(null);
  const [config, setConfig] = useState<Record<string, string>>({});
  const [guardandoConfig, setGuardandoConfig] = useState(false);
  const [marcandoAntiguos, setMarcandoAntiguos] = useState(false);
  const [mensaje, setMensaje] = useState<{ tipo: "ok" | "error"; texto: string } | null>(null);

  const cargar = useCallback(async () => {
    const supabase = createClient();
    const { data: g } = await supabase.rpc("gasto_resumen_admin");
    if (g && Object.keys(g as object).length > 0) setGasto(g as ResumenGasto);
    const { data: a } = await supabase.rpc("agente_gasto_resumen");
    if (a && typeof a === "object") setAgente(a as GastoAgente);
    try {
      const r = await fetch("/api/agente/config");
      if (r.ok) setConfigAgente((await r.json()) as ConfigAgente);
    } catch {
      /* el aviso de configuración es informativo */
    }
    const { data: s } = await supabase
      .from("run_requests")
      .select("*, profiles!run_requests_user_id_fkey(email, nombre)")
      .order("created_at", { ascending: false })
      .limit(30);
    if (s) {
      const lista = s as unknown as SolicitudConPerfil[];
      // pendientes arriba, luego el resto por fecha
      setSolicitudes([
        ...lista.filter((x) => x.status === "pendiente"),
        ...lista.filter((x) => x.status !== "pendiente"),
      ]);
    }
    const { data: cfgRow } = await supabase
      .from("app_config")
      .select("valor")
      .eq("clave", "costos")
      .maybeSingle();
    const cfg = configCostosDe(cfgRow?.valor);
    setConfig(
      Object.fromEntries(
        CAMPOS_CONFIG.map((c) => [c.clave, String(cfg[c.clave])])
      )
    );
  }, []);

  useEffect(() => {
    cargar();
    // las solicitudes nuevas aparecen sin recargar la página
    const timer = setInterval(cargar, 20_000);
    return () => clearInterval(timer);
  }, [cargar]);

  async function resolver(s: SolicitudConPerfil, aprobar: boolean) {
    setOcupadoId(s.id);
    setMensaje(null);
    try {
      const supabase = createClient();
      const { data: ud } = await supabase.auth.getUser();
      const { error } = await supabase
        .from("run_requests")
        .update({
          status: aprobar ? "aprobada" : "rechazada",
          nota_admin: (notas[s.id] ?? "").trim() || null,
          resuelto_por: ud?.user?.id ?? null,
          resuelto_en: new Date().toISOString(),
        })
        .eq("id", s.id)
        .eq("status", "pendiente");
      if (error) throw new Error(error.message);
      setMensaje({
        tipo: "ok",
        texto: aprobar
          ? `Aprobada: "${s.titulo}" — la corrida arranca sola en la pantalla del solicitante (o al relanzarla) y su aprobación autoriza el gasto aunque exceda el límite del día.`
          : `Rechazada: "${s.titulo}".`,
      });
      await cargar();
    } catch (e) {
      setMensaje({
        tipo: "error",
        texto: e instanceof Error ? e.message : "No se pudo resolver la solicitud",
      });
    } finally {
      setOcupadoId(null);
    }
  }

  /** Marca en masa los universos calculados ANTES del fix de geometría
   * disjunta (29-sep) como desactualizados — recalculables con ⟳. */
  async function marcarUniversosAntiguos() {
    setMarcandoAntiguos(true);
    setMensaje(null);
    try {
      const supabase = createClient();
      const { data, error } = await supabase.rpc(
        "admin_marcar_universos_antiguos",
        { p_antes: "2026-09-29T20:00:00Z" }
      );
      if (error) throw new Error(error.message);
      const n = Number(data);
      setMensaje(
        n < 0
          ? { tipo: "error", texto: "Tu usuario no tiene rol admin." }
          : {
              tipo: "ok",
              texto: `${n.toLocaleString("es-MX")} levantamientos marcados como "universos desactualizados" — en cada proyecto, el botón ⟳ Universo (en ámbar) los recalcula con la maquinaria corregida.`,
            }
      );
    } catch (e) {
      setMensaje({
        tipo: "error",
        texto: e instanceof Error ? e.message : "No se pudo marcar",
      });
    } finally {
      setMarcandoAntiguos(false);
    }
  }

  async function guardarConfig() {
    setGuardandoConfig(true);
    setMensaje(null);
    try {
      const supabase = createClient();
      const valor = Object.fromEntries(
        CAMPOS_CONFIG.map((c) => [c.clave, Number(config[c.clave]) || 0])
      );
      const { error } = await supabase
        .from("app_config")
        .upsert({ clave: "costos", valor, updated_at: new Date().toISOString() });
      if (error) throw new Error(error.message);
      setMensaje({
        tipo: "ok",
        texto: "Configuración de costos guardada — aplica de inmediato a estimadores, límites y umbral.",
      });
    } catch (e) {
      setMensaje({
        tipo: "error",
        texto:
          e instanceof Error && /row-level security/i.test(e.message)
            ? "Tu usuario no tiene rol admin."
            : e instanceof Error
              ? e.message
              : "No se pudo guardar",
      });
    } finally {
      setGuardandoConfig(false);
    }
  }

  const pendientes = solicitudes.filter((s) => s.status === "pendiente");

  const badge = (status: SolicitudCorrida["status"]) => {
    const estilos: Record<string, string> = {
      pendiente: "border-amber-400/60 bg-amber-400/10 text-amber-400",
      aprobada: "border-emerald-400/60 bg-emerald-400/10 text-emerald-400",
      ejecutada: "border-cian/60 bg-cian/10 text-cian",
      rechazada: "border-magenta/60 bg-magenta/10 text-magenta",
      cancelada: "border-linea bg-panel2 text-zinc-500",
    };
    return (
      <span className={`rounded-full border px-2 py-0.5 text-[10px] ${estilos[status]}`}>
        {status}
      </span>
    );
  };

  return (
    <>
      {/* ---- solicitudes de corridas grandes ---- */}
      <div className="tarjeta glow-magenta px-6 py-6">
        <h2 className="font-display text-xl font-extrabold tracking-tight text-texto-primario">
          Corridas grandes — solicitudes
          {pendientes.length > 0 && (
            <span className="ml-2 rounded-full border border-amber-400/60 bg-amber-400/10 px-2.5 py-0.5 font-mono text-xs text-amber-400">
              {pendientes.length} pendiente{pendientes.length === 1 ? "" : "s"}
            </span>
          )}
        </h2>
        <p className="mt-1 font-mono text-[11px] leading-relaxed text-zinc-500">
          Las corridas que superan el umbral quedan aquí en espera. Al
          aprobar, la corrida ARRANCA SOLA en la pantalla del solicitante
          (sondea cada 12 s) y la aprobación autoriza el gasto aunque exceda
          el límite global del día. Rechaza con nota para que sepa por qué.
        </p>
        {solicitudes.length === 0 ? (
          <p className="mt-3 font-mono text-[11px] text-zinc-600">
            Sin solicitudes todavía.
          </p>
        ) : (
          <div className="mt-3 space-y-2">
            {solicitudes.slice(0, 12).map((s) => (
              <div
                key={s.id}
                className="rounded-lg border border-linea bg-panel p-3 font-mono text-[11px]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {badge(s.status)}
                  <span className="text-zinc-200">{s.titulo}</span>
                  <span className="text-zinc-500">
                    · {s.profiles?.nombre ?? s.profiles?.email ?? "usuario"} ·{" "}
                    {new Date(s.created_at).toLocaleString("es-MX", {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </span>
                </div>
                <p className="mt-1 text-zinc-400">
                  ~{fmt(s.consultas_estimadas)} consultas · estimado{" "}
                  <span className="text-amber-400">
                    {fmtMxn(Number(s.costo_estimado_mxn))}
                  </span>{" "}
                  MXN · origen: {s.origen}
                  {s.nota_admin && (
                    <span className="text-zinc-500"> · nota: {s.nota_admin}</span>
                  )}
                </p>
                {s.status === "pendiente" && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => resolver(s, true)}
                      disabled={ocupadoId === s.id}
                      className="rounded-md border border-emerald-400 bg-emerald-400/10 px-3 py-1.5 font-semibold text-emerald-400 transition-colors hover:bg-emerald-400/20 disabled:opacity-40"
                    >
                      Aprobar (autoriza {fmtMxn(Number(s.costo_estimado_mxn))})
                    </button>
                    <button
                      onClick={() => resolver(s, false)}
                      disabled={ocupadoId === s.id}
                      className="rounded-md border border-magenta bg-magenta/10 px-3 py-1.5 text-magenta transition-colors hover:bg-magenta/20 disabled:opacity-40"
                    >
                      Rechazar
                    </button>
                    <input
                      value={notas[s.id] ?? ""}
                      onChange={(e) =>
                        setNotas((prev) => ({ ...prev, [s.id]: e.target.value }))
                      }
                      placeholder="Nota (opcional, la ve el solicitante)"
                      className={`${inputCls} min-w-[220px] flex-1`}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ---- gasto en MXN (hoy / mes) ---- */}
      <div className="tarjeta glow-violeta px-6 py-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-xl font-extrabold tracking-tight text-texto-primario">
              Gasto de la API de Google (MXN)
            </h2>
            <p className="mt-1 font-mono text-[11px] leading-relaxed text-zinc-500">
              Estimado con las tarifas configuradas abajo — visible el mismo
              día, no en la factura. Calíbralo contra la consola de Google.
            </p>
          </div>
          <button
            onClick={cargar}
            className="shrink-0 rounded-md border border-linea bg-panel2 px-3 py-1.5 font-mono text-[11px] text-zinc-400 hover:border-cian hover:text-cian"
          >
            ⟳ Actualizar
          </button>
        </div>

        {gasto ? (
          <>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                { etiqueta: "Hoy", valor: fmtMxn(gasto.hoy_mxn), sub: `${fmt(gasto.hoy_consultas)} consultas` },
                { etiqueta: "Mes", valor: fmtMxn(gasto.mes_mxn), sub: `${fmt(gasto.mes_consultas)} consultas` },
                { etiqueta: "Caché hoy", valor: fmt(gasto.hoy_cache), sub: "consultas gratis" },
                { etiqueta: "Caché mes", valor: fmt(gasto.mes_cache), sub: "consultas gratis" },
              ].map((c) => (
                <div key={c.etiqueta} className="rounded-lg border border-linea bg-panel p-3">
                  <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-zinc-500">
                    {c.etiqueta}
                  </p>
                  <p className="mt-1 font-display text-lg font-extrabold text-texto-primario">
                    {c.valor}
                  </p>
                  <p className="font-mono text-[10px] text-zinc-500">{c.sub}</p>
                </div>
              ))}
            </div>

            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <div>
                <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-zinc-500">
                  Por usuario
                </p>
                <table className="w-full text-left font-mono text-xs">
                  <thead className="text-zinc-500">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">Usuario</th>
                      <th className="py-1.5 pr-3 text-right font-medium">Hoy</th>
                      <th className="py-1.5 text-right font-medium">Mes</th>
                    </tr>
                  </thead>
                  <tbody className="text-zinc-300">
                    {gasto.usuarios.map((u) => (
                      <tr key={u.email} className="border-t border-linea/60">
                        <td className="max-w-[200px] truncate py-1.5 pr-3" title={u.email}>
                          {u.nombre ?? u.email}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-cian">
                          {fmtMxn(u.hoy_mxn)}
                        </td>
                        <td className="py-1.5 text-right text-violeta">
                          {fmtMxn(u.mes_mxn)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-zinc-500">
                  Por método
                </p>
                <table className="w-full text-left font-mono text-xs">
                  <thead className="text-zinc-500">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">Método</th>
                      <th className="py-1.5 pr-3 text-right font-medium">Hoy</th>
                      <th className="py-1.5 text-right font-medium">Mes</th>
                    </tr>
                  </thead>
                  <tbody className="text-zinc-300">
                    {gasto.metodos.map((m) => (
                      <tr key={m.metodo} className="border-t border-linea/60">
                        <td className="py-1.5 pr-3">
                          {ETIQUETA_METODO[m.metodo] ?? m.metodo}
                        </td>
                        <td className="py-1.5 pr-3 text-right text-cian">
                          {m.metodo === "cache"
                            ? `${fmt(m.hoy_consultas)} ·`
                            : METODOS_MAPA.has(m.metodo)
                              ? `${fmt(m.hoy_consultas)} cargas ·`
                              : ""}{" "}
                          {fmtMxn(m.hoy_mxn)}
                        </td>
                        <td className="py-1.5 text-right text-violeta">
                          {m.metodo === "cache"
                            ? `${fmt(m.mes_cache)} gratis`
                            : METODOS_MAPA.has(m.metodo)
                              ? `${fmt(m.mes_consultas)} cargas · ${fmtMxn(m.mes_mxn)}`
                              : fmtMxn(m.mes_mxn)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {configAgente && (!configAgente.anthropic || !configAgente.busqueda_web) && (
              <div className="mt-4 rounded-lg border border-alerta/40 bg-alerta/10 px-3 py-2 text-xs text-alerta">
                <span className="font-semibold">Agente IA · configuración faltante:</span>{" "}
                {[
                  !configAgente.anthropic &&
                    "ANTHROPIC_API_KEY (el agente está apagado)",
                  !configAgente.busqueda_web &&
                    "la búsqueda web — agrega SERPER_API_KEY o BRAVE_SEARCH_API_KEY en las variables del servidor (Vercel)",
                ]
                  .filter(Boolean)
                  .join(" · ")}
                {!configAgente.render_js && (
                  <span className="text-texto-secundario">
                    {" "}
                    · Opcional: BROWSERLESS_API_KEY o SCRAPINGBEE_API_KEY para leer localizadores que
                    renderizan con JavaScript.
                  </span>
                )}
              </div>
            )}

            {agente && (
              <div className="mt-4 rounded-lg border border-linea">
                <button
                  onClick={() => setAgenteAbierto((v) => !v)}
                  className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left font-mono text-xs text-zinc-300 hover:bg-superficie-hover"
                  aria-expanded={agenteAbierto}
                >
                  <span>
                    <span className="font-semibold text-texto-primario">Agente IA</span>
                    <span className="text-zinc-500">
                      {" "}· {fmt(agente.conversaciones_mes)} conversaciones · {fmt(agente.llamadas_mes)} llamadas en el mes
                    </span>
                  </span>
                  <span className="whitespace-nowrap">
                    <span className="text-cian">{fmtMxn(Number(agente.hoy_mxn))}</span>
                    <span className="text-zinc-500"> hoy · </span>
                    <span className="text-violeta">{fmtMxn(Number(agente.mes_mxn))}</span>
                    <span className="text-zinc-500"> mes {agenteAbierto ? "▾" : "▸"}</span>
                  </span>
                </button>
                {agenteAbierto && (
                  <div className="grid gap-4 border-t border-linea p-3 lg:grid-cols-2">
                    {[
                      { titulo: "Por modelo", filas: agente.por_modelo },
                      { titulo: "Por herramienta", filas: agente.por_herramienta },
                    ].map((t) => (
                      <div key={t.titulo}>
                        <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-zinc-500">
                          {t.titulo}
                        </p>
                        {t.filas.length === 0 ? (
                          <p className="font-mono text-[11px] text-zinc-600">Sin uso este mes.</p>
                        ) : (
                          <table className="w-full text-left font-mono text-xs">
                            <thead className="text-zinc-500">
                              <tr>
                                <th className="py-1.5 pr-3 font-medium">{t.titulo === "Por modelo" ? "Modelo" : "Herramienta"}</th>
                                <th className="py-1.5 pr-3 text-right font-medium">Llamadas</th>
                                <th className="py-1.5 pr-3 text-right font-medium">Hoy</th>
                                <th className="py-1.5 text-right font-medium">Mes</th>
                              </tr>
                            </thead>
                            <tbody className="text-zinc-300">
                              {t.filas.map((f) => (
                                <tr key={f.nombre} className="border-t border-linea/60">
                                  <td className="py-1.5 pr-3">{f.nombre}</td>
                                  <td className="py-1.5 pr-3 text-right text-zinc-500">{fmt(Number(f.llamadas))}</td>
                                  <td className="py-1.5 pr-3 text-right text-cian">{fmtMxn(Number(f.hoy_mxn))}</td>
                                  <td className="py-1.5 text-right text-violeta">{fmtMxn(Number(f.mes_mxn))}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                    ))}
                    <p className="font-mono text-[10px] leading-relaxed text-zinc-500 lg:col-span-2">
                      Costo real sin markup (1 crédito = 1 MXN). Los modelos también aparecen arriba, en «Por
                      método», como Agente IA · Claude; las llamadas a Google del agente, con contexto «agente ·
                      herramienta».
                    </p>
                  </div>
                )}
              </div>
            )}

            {gasto.contextos.length > 0 && (
              <div className="mt-4">
                <p className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-zinc-500">
                  Por búsqueda / plan (mes, top 25)
                </p>
                <div className="max-h-52 overflow-y-auto rounded-lg border border-linea">
                  <table className="w-full text-left font-mono text-xs">
                    <tbody className="text-zinc-300">
                      {gasto.contextos.map((c, i) => (
                        <tr key={i} className="border-t border-linea/60 first:border-t-0">
                          <td className="max-w-[300px] truncate px-3 py-1.5">
                            {c.contexto}
                          </td>
                          <td className="px-3 py-1.5 text-right text-zinc-500">
                            {fmt(c.mes_consultas)} consultas
                          </td>
                          <td
                            className={`px-3 py-1.5 text-right ${(c.cache_pct ?? 0) >= 50 ? "text-emerald-400" : "text-zinc-500"}`}
                            title={`${fmt(c.mes_cache ?? 0)} consultas servidas del caché ($0)`}
                          >
                            caché {c.cache_pct ?? 0}%
                          </td>
                          <td
                            className="whitespace-nowrap px-3 py-1.5 text-right text-zinc-600"
                            title="Última corrida que PAGÓ a Google para esta búsqueda"
                          >
                            {c.ultima_pagada
                              ? `pagó ${new Date(c.ultima_pagada).toLocaleDateString("es-MX", { day: "numeric", month: "short" })}`
                              : "sin pago"}
                          </td>
                          <td className="px-3 py-1.5 text-right text-amber-400">
                            {fmtMxn(c.mes_mxn)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        ) : (
          <p className="mt-3 font-mono text-[11px] text-zinc-600">
            Sin gasto registrado todavía — el log arranca con la primera
            búsqueda desde esta versión.
          </p>
        )}
      </div>

      {/* ---- configuración de costos ---- */}
      <div className="tarjeta px-6 py-5">
        <h2 className="font-display text-base font-extrabold text-texto-primario">
          Configuración de costos y umbral de aprobación
        </h2>
        <p className="mt-1 font-mono text-[11px] leading-relaxed text-zinc-500">
          Tarifas por SKU (USD por 1,000 llamadas) y tipo de cambio para el
          estimado en MXN; el límite global corta el gasto del día completo
          (admin y corridas aprobadas lo pueden exceder); el umbral define
          qué corridas requieren aprobación.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {CAMPOS_CONFIG.map((c) => (
            <label key={c.clave} className="block">
              <span className="mb-1 block font-mono text-[10px] uppercase tracking-wide text-zinc-500">
                {c.etiqueta}
              </span>
              <input
                type="number"
                min={0}
                step="any"
                value={config[c.clave] ?? ""}
                onChange={(e) =>
                  setConfig((prev) => ({ ...prev, [c.clave]: e.target.value }))
                }
                className={`${inputCls} w-full`}
              />
            </label>
          ))}
        </div>
        <button
          onClick={guardarConfig}
          disabled={guardandoConfig}
          className="mt-3 rounded-md bg-cian px-4 py-2 font-display text-xs font-extrabold text-fondo transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {guardandoConfig ? "Guardando…" : "Guardar configuración"}
        </button>
        <button
          onClick={marcarUniversosAntiguos}
          disabled={marcandoAntiguos}
          title="Los universos calculados ANTES del fix de geometría disjunta (29-sep-2026) pueden traer doble conteo: esto los marca como desactualizados en todos los proyectos para recalcularlos con ⟳ Universo"
          className="ml-2 mt-3 rounded-md border border-amber-400/60 bg-amber-400/10 px-4 py-2 font-mono text-xs text-amber-400 transition-colors hover:bg-amber-400/20 disabled:opacity-40"
        >
          {marcandoAntiguos
            ? "Marcando…"
            : "Recalcular universos antiguos (pre-fix 29-sep)"}
        </button>
        {mensaje && (
          <p
            className={`mt-2 font-mono text-[11px] ${
              mensaje.tipo === "ok" ? "text-emerald-400" : "text-magenta"
            }`}
          >
            {mensaje.texto}
          </p>
        )}
      </div>
    </>
  );
}
