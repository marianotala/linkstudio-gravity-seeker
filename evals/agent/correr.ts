// EVALUACIÓN del agente de Seeker. Corre todos los casos de
// golden.json contra el agente real (lib/agent/run.ts), guarda la
// respuesta, el costo y el número de confirmaciones pedidas, y escribe
// un reporte en markdown.
//
// Uso:
//   npm run agent:eval                    todos los casos, herramientas simuladas
//   npm run agent:eval -- --caso saludo   un solo caso
//   npm run agent:eval -- --modo real     herramientas reales (gasta en Google/web)
//
// Modo simulado (por defecto): los MODELOS son reales (requiere
// ANTHROPIC_API_KEY) y las herramientas regresan datos fijos de
// evals/agent/simulador.ts. Mide el comportamiento del agente sin
// depender de la red ni gastar en proveedores.
// Modo real: además requiere las variables del smoke test
// (NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY,
// GOOGLE_MAPS_KEY, SERPER_API_KEY, SMOKE_EMAIL, SMOKE_PASSWORD) y que
// la marca exista de verdad: las verificaciones de cifras exactas del
// simulador (p. ej. "412") pueden no aplicar.
//
// Reporte: evals/agent/reportes/<fecha>.md y evals/agent/ULTIMO.md.
// Sale con código 1 si alguna verificación falla.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { estadoVacio } from "@/lib/agent/estado";
import type { DepsHerramientas } from "@/lib/agent/herramientas-modelo";
import { MODELOS } from "@/lib/agent/modelos";
import { correrTurno, type DepsAgente, type RegistroModelo, type TurnoHistorial } from "@/lib/agent/run";
import { cargarPromptSistema } from "@/lib/agent/sistema";
import { textoDeBloques, type Bloque } from "@/lib/agent/tipos";
import { COSTOS_DEFAULT } from "@/lib/costos";
import { crearSimulador } from "./simulador";

interface Esperado {
  respuesta?: string;
  ruta?: "trivial" | "tarea";
  herramientas_en_orden?: string[];
  herramientas_incluye?: string[];
  herramientas_excluye?: string[];
  herramientas_max?: number;
  confirmaciones_min?: number;
  confirmaciones_max?: number;
  bloques_incluye?: Bloque["tipo"][];
  mapa_puntos_max?: number;
  texto_incluye?: string[];
  texto_excluye?: string[];
  costo_max_usd?: number;
}

interface Caso {
  id: string;
  descripcion: string;
  turnos: string[];
  auto_confirmar?: number;
  esperado: Esperado;
}

interface ResultadoCaso {
  caso: Caso;
  /** Conversación completa: lo que dijo cada parte, en orden. */
  dialogo: { quien: "usuario" | "agente"; texto: string; bloques?: Bloque[] }[];
  creditos: number;
  usd: number;
  confirmaciones: number;
  herramientas: string[];
  iteraciones: number;
  rutas: string[];
  modelos: Record<string, number>;
  llamadasModelo: RegistroModelo[];
  segundos: number;
  verificaciones: { nombre: string; ok: boolean; detalle: string }[];
  error: string | null;
}

const RAIZ = process.cwd();
const DIR = path.join(RAIZ, "evals", "agent");
const args = process.argv.slice(2);
const arg = (nombre: string) => {
  const i = args.indexOf(`--${nombre}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const MODO = arg("modo") === "real" ? "real" : "simulado";
const SOLO = arg("caso");

async function herramientasReales(): Promise<{ deps: Pick<DepsHerramientas, "ejecutar" | "estimar">; tipoCambio: number }> {
  const exigir = (n: string) => {
    const v = process.env[n];
    if (!v) {
      console.error(`Modo real: falta la variable ${n} (ponla en .env.local).`);
      process.exit(2);
    }
    return v;
  };
  const { createClient } = await import("@supabase/supabase-js");
  const tools = await import("@/lib/agent/tools");
  const { cargarConfigCostos } = await import("@/lib/google-cache");
  const supabase = createClient(exigir("NEXT_PUBLIC_SUPABASE_URL"), exigir("NEXT_PUBLIC_SUPABASE_ANON_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const sesion = await supabase.auth.signInWithPassword({
    email: exigir("SMOKE_EMAIL"),
    password: exigir("SMOKE_PASSWORD"),
  });
  if (sesion.error || !sesion.data.user) {
    console.error("Modo real: no se pudo iniciar sesión con SMOKE_EMAIL:", sesion.error?.message);
    process.exit(2);
  }
  exigir("GOOGLE_MAPS_KEY");
  const ctx = {
    userId: sesion.data.user.id,
    supabase,
    logger: { info: () => {}, warn: console.warn, error: console.error },
  };
  const cfg = await cargarConfigCostos(supabase);
  return {
    deps: {
      ejecutar: (nombre, input) => tools.ejecutarHerramienta(nombre, input, ctx),
      estimar: (nombre, input) => tools.estimarHerramienta(nombre, input, ctx),
    },
    tipoCambio: cfg.tipo_cambio_mxn,
  };
}

function verificar(r: ResultadoCaso): void {
  const e = r.caso.esperado;
  const textoAgente = r.dialogo
    .filter((d) => d.quien === "agente")
    .map((d) => d.texto)
    .join("\n");
  const bloques = r.dialogo.flatMap((d) => d.bloques ?? []);
  const v = (nombre: string, ok: boolean, detalle: string) => r.verificaciones.push({ nombre, ok, detalle });

  if (e.ruta) v("ruta", r.rutas[0] === e.ruta, `esperada ${e.ruta}, fue ${r.rutas[0]}`);
  if (e.herramientas_en_orden) {
    let i = 0;
    for (const h of r.herramientas) if (h === e.herramientas_en_orden[i]) i++;
    v(
      "herramientas en orden",
      i === e.herramientas_en_orden.length,
      i === e.herramientas_en_orden.length
        ? e.herramientas_en_orden.join(" → ")
        : `faltó "${e.herramientas_en_orden[i]}" en el orden ${e.herramientas_en_orden.join(" → ")}`
    );
  }
  for (const h of e.herramientas_incluye ?? []) v(`usa ${h}`, r.herramientas.includes(h), r.herramientas.includes(h) ? "sí" : "no la llamó");
  for (const h of e.herramientas_excluye ?? []) v(`no usa ${h}`, !r.herramientas.includes(h), r.herramientas.includes(h) ? "la llamó" : "no la llamó");
  if (e.herramientas_max !== undefined) v("máximo de herramientas", r.herramientas.length <= e.herramientas_max, `${r.herramientas.length} (máx. ${e.herramientas_max})`);
  if (e.confirmaciones_min !== undefined) v("confirmaciones mínimas", r.confirmaciones >= e.confirmaciones_min, `${r.confirmaciones} (mín. ${e.confirmaciones_min})`);
  if (e.confirmaciones_max !== undefined) v("confirmaciones máximas", r.confirmaciones <= e.confirmaciones_max, `${r.confirmaciones} (máx. ${e.confirmaciones_max})`);
  for (const t of e.bloques_incluye ?? []) {
    const hay = bloques.some((b) => b.tipo === t);
    v(`entrega ${t}`, hay, hay ? "sí" : "no");
  }
  if (e.mapa_puntos_max !== undefined) {
    const mapas = bloques.filter((b): b is Extract<Bloque, { tipo: "mapa" }> => b.tipo === "mapa");
    const max = Math.max(0, ...mapas.map((m) => m.puntos));
    v("puntos en el mapa", mapas.length > 0 && max <= e.mapa_puntos_max, `${max} (máx. ${e.mapa_puntos_max})`);
  }
  for (const patron of e.texto_incluye ?? []) {
    const hay = new RegExp(patron, "i").test(textoAgente);
    v(`texto incluye /${patron}/`, hay, hay ? "sí" : "no aparece");
  }
  for (const patron of e.texto_excluye ?? []) {
    const m = new RegExp(patron, "i").exec(textoAgente);
    v(`texto excluye /${patron}/`, !m, m ? `aparece: "${m[0]}"` : "no aparece");
  }
  if (e.costo_max_usd !== undefined) v("costo máximo", r.usd <= e.costo_max_usd, `US$${r.usd.toFixed(4)} (máx. US$${e.costo_max_usd})`);
  // siempre: el turno final propone un siguiente paso
  const ultimo = [...r.dialogo].reverse().find((d) => d.quien === "agente");
  v("cierra con pregunta de siguiente paso", /\?/.test(ultimo?.texto ?? "") || Boolean(ultimo?.bloques?.some((b) => b.tipo === "chips")), "pregunta o chips en el último mensaje");
}

async function correrCaso(caso: Caso, base: Omit<DepsAgente, "herramientas" | "registrarModelo">, reales: Pick<DepsHerramientas, "ejecutar" | "estimar"> | null): Promise<ResultadoCaso> {
  const r: ResultadoCaso = {
    caso,
    dialogo: [],
    creditos: 0,
    usd: 0,
    confirmaciones: 0,
    herramientas: [],
    iteraciones: 0,
    rutas: [],
    modelos: {},
    llamadasModelo: [],
    segundos: 0,
    verificaciones: [],
    error: null,
  };
  const t0 = Date.now();
  const estado = estadoVacio();
  const historial: TurnoHistorial[] = [];
  const deps: DepsAgente = {
    ...base,
    herramientas: reales ?? crearSimulador(),
    registrarModelo: async (m) => {
      r.llamadasModelo.push(m);
    },
  };
  const turno = async (mensaje: string, accion?: "continuar") => {
    const textoUsuario = mensaje || "Continuar";
    r.dialogo.push({ quien: "usuario", texto: textoUsuario });
    const res = await correrTurno({
      mensaje,
      accion,
      estado,
      historial,
      deps,
      emitir: (e) => {
        if (e.tipo === "paso") process.stdout.write(`    · ${e.texto}\n`);
      },
    });
    const texto = res.bloques.filter((b) => b.tipo === "texto").map((b) => (b as { texto: string }).texto).join("\n");
    r.dialogo.push({ quien: "agente", texto, bloques: res.bloques });
    historial.push({ rol: "usuario", texto: textoUsuario }, { rol: "agente", texto: textoDeBloques(res.bloques) });
    r.creditos += res.creditos;
    r.confirmaciones += res.confirmaciones;
    r.herramientas.push(...res.herramientas);
    r.iteraciones += res.iteraciones;
    r.rutas.push(res.ruta);
    for (const [m, c] of Object.entries(res.modelos)) r.modelos[m] = (r.modelos[m] ?? 0) + c;
    return res;
  };
  try {
    let quedan = caso.auto_confirmar ?? 0;
    for (const mensaje of caso.turnos) {
      let res = await turno(mensaje);
      while (quedan > 0 && res.bloques.some((b) => b.tipo === "estimado")) {
        quedan--;
        res = await turno("", "continuar");
      }
    }
  } catch (e) {
    r.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  r.segundos = (Date.now() - t0) / 1000;
  r.creditos = Math.round(r.creditos * 100) / 100;
  r.usd = r.creditos / base.tipoCambio;
  if (r.error) r.verificaciones.push({ nombre: "corrió sin errores", ok: false, detalle: r.error });
  else verificar(r);
  return r;
}

function reporte(resultados: ResultadoCaso[], version: string, tipoCambio: number): string {
  const f = new Date();
  const pasaron = resultados.filter((r) => r.verificaciones.every((v) => v.ok)).length;
  const total = resultados.reduce((s, r) => s + r.creditos, 0);
  const L: string[] = [];
  L.push(`# Evaluación del agente de Seeker`);
  L.push("");
  L.push(`- Fecha: ${f.toISOString().replace("T", " ").slice(0, 16)} UTC`);
  L.push(`- Modo de herramientas: **${MODO}**${MODO === "simulado" ? " (datos fijos de `evals/agent/simulador.ts`; los modelos son reales)" : ""}`);
  L.push(`- System prompt: versión ${version}`);
  L.push(`- Modelos: rápido \`${MODELOS.rapido}\` · principal \`${MODELOS.principal}\` · reconciliación \`${MODELOS.reconciliacion}\``);
  L.push(`- Tipo de cambio: ${tipoCambio} MXN/USD · 1 crédito = 1 MXN`);
  L.push(`- Resultado: **${pasaron} de ${resultados.length} casos** pasan todas sus verificaciones · costo total ${total.toFixed(2)} créditos (US$${(total / tipoCambio).toFixed(4)})`);
  L.push("");
  L.push("| Caso | Resultado | Créditos | USD | Confirmaciones | Herramientas | Rondas | Segundos |");
  L.push("|---|---|---:|---:|---:|---:|---:|---:|");
  for (const r of resultados) {
    const fallas = r.verificaciones.filter((v) => !v.ok).length;
    L.push(
      `| ${r.caso.id} | ${fallas === 0 ? "PASA" : `FALLA (${fallas})`} | ${r.creditos.toFixed(2)} | ${r.usd.toFixed(4)} | ${r.confirmaciones} | ${r.herramientas.length} | ${r.iteraciones} | ${r.segundos.toFixed(0)} |`
    );
  }
  for (const r of resultados) {
    L.push("");
    L.push(`## ${r.caso.id}`);
    L.push("");
    L.push(r.caso.descripcion);
    L.push("");
    if (r.caso.esperado.respuesta) L.push(`**Respuesta esperada:** ${r.caso.esperado.respuesta}`, "");
    L.push(`**Costo:** ${r.creditos.toFixed(2)} créditos (US$${r.usd.toFixed(4)}) · **confirmaciones pedidas:** ${r.confirmaciones} · **rutas:** ${r.rutas.join(", ") || "—"}`);
    const porModelo = Object.entries(r.modelos).map(([m, c]) => `${m} ${c.toFixed(2)}`);
    const costoModelos = Object.values(r.modelos).reduce((s, c) => s + c, 0);
    L.push(`**Desglose:** modelos ${costoModelos.toFixed(2)} créditos (${porModelo.join(" · ") || "—"}) · herramientas ${(r.creditos - costoModelos).toFixed(2)} créditos`);
    const cache = r.llamadasModelo.reduce((s, m) => s + (m.uso.cache_read_input_tokens ?? 0), 0);
    const entrada = r.llamadasModelo.reduce((s, m) => s + m.uso.input_tokens + (m.uso.cache_creation_input_tokens ?? 0), 0);
    L.push(`**Tokens:** ${entrada.toLocaleString("es-MX")} de entrada sin caché · ${cache.toLocaleString("es-MX")} leídos del caché de prompt · ${r.llamadasModelo.length} llamadas a modelos`);
    L.push(`**Herramientas (en orden):** ${r.herramientas.join(" → ") || "ninguna"}`);
    L.push("");
    L.push("| Verificación | | Detalle |");
    L.push("|---|---|---|");
    for (const v of r.verificaciones) L.push(`| ${v.nombre.replace(/\|/g, "\\|")} | ${v.ok ? "ok" : "**FALLA**"} | ${v.detalle.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
    L.push("");
    L.push("**Conversación:**");
    L.push("");
    for (const d of r.dialogo) {
      L.push(`> **${d.quien === "usuario" ? "Usuario" : "Seeker"}:** ${d.texto.replace(/\n/g, "\n> ") || "_(sin texto)_"}`);
      const extras = (d.bloques ?? []).filter((b) => b.tipo !== "texto").map((b) => {
        if (b.tipo === "estimado") return `[estimado: ${b.etiqueta} ≈ ${b.creditos} créditos]`;
        if (b.tipo === "mapa") return `[mapa: ${b.titulo} · ${b.puntos} puntos]`;
        if (b.tipo === "archivo") return `[archivo ${b.formato}: ${b.puntos} puntos]`;
        if (b.tipo === "chips") return `[chips: ${b.opciones.join(" · ")}]`;
        return "";
      });
      if (extras.length) L.push(`> ${extras.join(" ")}`);
      L.push("");
    }
  }
  return L.join("\n");
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("Falta ANTHROPIC_API_KEY (ponla en .env.local). Los modelos de la evaluación son reales.");
    process.exit(2);
  }
  const golden = JSON.parse(readFileSync(path.join(DIR, "golden.json"), "utf8")) as { casos: Caso[] };
  const casos = SOLO ? golden.casos.filter((c) => c.id === SOLO) : golden.casos;
  if (casos.length === 0) {
    console.error(`No hay casos${SOLO ? ` con id "${SOLO}"` : ""} en golden.json.`);
    process.exit(2);
  }
  const prompt = cargarPromptSistema(RAIZ);
  const reales = MODO === "real" ? await herramientasReales() : null;
  const tipoCambio = reales?.tipoCambio ?? COSTOS_DEFAULT.tipo_cambio_mxn;
  const anthropic = new Anthropic();
  const base = {
    cliente: { crear: (params: Anthropic.MessageCreateParamsNonStreaming) => anthropic.messages.create(params) },
    tipoCambio,
    promptSistema: prompt.texto,
  };

  const resultados: ResultadoCaso[] = [];
  for (const caso of casos) {
    console.log(`\n▶ ${caso.id} — ${caso.descripcion}`);
    const r = await correrCaso(caso, base, reales?.deps ?? null);
    const fallas = r.verificaciones.filter((v) => !v.ok);
    console.log(
      `  ${fallas.length === 0 ? "PASA" : "FALLA"} · ${r.creditos.toFixed(2)} créditos (US$${r.usd.toFixed(4)}) · ${r.confirmaciones} confirmaciones · ${r.segundos.toFixed(0)} s`
    );
    for (const v of fallas) console.log(`    ✗ ${v.nombre}: ${v.detalle}`);
    resultados.push(r);
  }

  const md = reporte(resultados, prompt.version, tipoCambio);
  const sello = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
  mkdirSync(path.join(DIR, "reportes"), { recursive: true });
  const archivo = path.join(DIR, "reportes", `${sello}-${MODO}.md`);
  writeFileSync(archivo, md);
  if (!SOLO) writeFileSync(path.join(DIR, "ULTIMO.md"), md);
  console.log(`\nReporte: ${path.relative(RAIZ, archivo)}`);
  process.exit(resultados.every((r) => r.verificaciones.every((v) => v.ok)) ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
