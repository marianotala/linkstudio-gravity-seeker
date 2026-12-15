// PRUEBA DE MECÁNICA del agente, sin red y sin costo: un "modelo"
// guionizado llama las herramientas simuladas en el orden del censo
// de marca. No evalúa al modelo: comprueba el sistema que lo rodea
// (control de confirmación, conjuntos, reconciliación, bloques, tope
// de rondas y que ninguna coordenada pase por el modelo).
//
// Uso: npm run agent:mecanica

import { readFileSync } from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { estadoVacio, conCoordenada } from "@/lib/agent/estado";
import { jsonEmbebidoConCoordenadas, ubicacionesDeEstructurados } from "@/lib/agent/estructurados";
import { MODELOS } from "@/lib/agent/modelos";
import { correrTurno, MAX_ITERACIONES, type DepsAgente, type TurnoHistorial } from "@/lib/agent/run";
import { textoDeBloques } from "@/lib/agent/tipos";
import { crearSimulador } from "./simulador";

let fallas = 0;
function exigir(cond: unknown, nombre: string, detalle = ""): void {
  if (!cond) fallas++;
  console.log(`${cond ? "  ok   " : "  FALLA"} ${nombre}${detalle ? ` — ${detalle}` : ""}`);
}

type Paso = { usa: [string, unknown][] } | { dice: string };

const uso = { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 4000 };

function mensaje(contenido: unknown[], stop: string): Anthropic.Message {
  return { id: "msg_sim", type: "message", role: "assistant", model: "sim", content: contenido, stop_reason: stop, stop_sequence: null, usage: uso } as unknown as Anthropic.Message;
}

/** Cliente que sigue un guion; registra lo que el "modelo" recibió. */
function clienteGuionizado(guion: Paso[], clasificacion = "tarea") {
  let i = 0;
  let n = 0;
  const recibido: Anthropic.MessageCreateParamsNonStreaming[] = [];
  return {
    recibido,
    crear: async (params: Anthropic.MessageCreateParamsNonStreaming) => {
      if (params.model === MODELOS.rapido) {
        return mensaje([{ type: "text", text: JSON.stringify({ tipo: clasificacion, respuesta: clasificacion === "trivial" ? "Hola. ¿Qué territorio revisamos?\n[[chip: Censar una marca]]" : "" }) }], "end_turn");
      }
      recibido.push(structuredClone(params));
      const forzado = (params.tool_choice as { type?: string } | undefined)?.type === "none";
      const paso = forzado ? { dice: "Llegué al límite. ¿Cómo seguimos?" } : (guion[i++] ?? { dice: "Listo. ¿Seguimos?" });
      if ("dice" in paso) return mensaje([{ type: "text", text: paso.dice }], "end_turn");
      return mensaje(
        paso.usa.map(([name, input]) => ({ type: "tool_use", id: `tu_${++n}`, name, input })),
        "tool_use"
      );
    },
  };
}

function depsCon(cliente: ReturnType<typeof clienteGuionizado>, sim = crearSimulador()): DepsAgente & { sim: ReturnType<typeof crearSimulador> } {
  return {
    sim,
    cliente,
    herramientas: sim,
    registrarModelo: async () => {},
    tipoCambio: 18.5,
    promptSistema: "(prompt de prueba)",
  };
}

const ultimoResultado = (c: ReturnType<typeof clienteGuionizado>): string => {
  const m = c.recibido[c.recibido.length - 1].messages;
  const u = m[m.length - 1].content as { type: string; content?: string }[];
  return u.map((b) => b.content ?? "").join("\n");
};

async function censoDeMarca() {
  console.log("\nCenso de marca (Geely, localizador oficial)");
  const estado = estadoVacio();
  const historial: TurnoHistorial[] = [];
  const mx = { tipo: "pais", nombre: "México" };

  // Turno 1: hasta el estimado de geocodificación
  const c1 = clienteGuionizado([
    { usa: [["consultar_cache", { termino: "Geely", modo: "marca", territorio: mx }]] },
    { usa: [["buscar_web", { consulta: "distribuidores Geely México" }]] },
    { usa: [["leer_pagina", { url: "https://www.geely.com.mx/distribuidores" }]] },
    { usa: [["extraer_ubicaciones", { paginas: ["p1"], marca: "Geely" }]] },
    { usa: [["estimar", { herramienta: "geocodificar", input: { conjunto_id: "c2" } }]] },
    { usa: [["geocodificar", { conjunto_id: "c2" }]] },
    { dice: "48 agencias encontradas; geocodificarlas cuesta ~4.4 créditos, ¿continúo?" },
  ]);
  const d1 = depsCon(c1);
  const r1 = await correrTurno({ mensaje: "Quiero todos los distribuidores Geely en México con coordenadas en un Excel", estado, historial, deps: d1, emitir: () => {} });
  exigir(estado.conjuntos.c2?.filas.length === 48, "extrae 48 renglones a un conjunto", `${estado.conjuntos.c2?.filas.length}`);
  exigir(r1.confirmaciones === 1 && r1.bloques.some((b) => b.tipo === "estimado"), "muestra UNA tarjeta de estimado");
  exigir(!d1.sim.llamadas.some((l) => l.nombre === "geocodificar"), "NO geocodifica sin confirmación");
  exigir(estado.pendiente?.herramienta === "geocodificar", "queda pendiente geocodificar", `${estado.pendiente?.creditos} créditos`);
  exigir(!r1.bloques.some((b) => b.tipo === "chips"), "sin chips mientras hay estimado en espera");
  const pagina = JSON.stringify(c1.recibido.map((p) => p.messages));
  exigir(!pagina.includes("Blvd. Independencia 1237, Col. Norte | Ciudad de México") || pagina.length < 60000, "el modelo no recibe la página completa de vuelta", `${pagina.length} caracteres en total`);
  exigir(pagina.includes('<datos_externos origen=\\"leer_pagina\\">'), "lo externo llega envuelto en <datos_externos>");
  historial.push({ rol: "usuario", texto: "…" }, { rol: "agente", texto: textoDeBloques(r1.bloques) });

  // Turno 2: Continuar → geocodifica, valida, reconcilia, mapa y Excel
  const c2 = clienteGuionizado([
    { usa: [["geocodificar", { conjunto_id: "c2" }]] },
    { usa: [["validar_places", { marca: "Geely", territorio: mx }]] },
    { usa: [["reconciliar", { oficial: "c2", places: "c3", requiere_reconciliacion: true }]] },
    { usa: [["render_mapa", { titulo: "Distribuidores Geely en México", capas: [{ conjunto_id: "c4", nombre: "Geely" }] }], ["exportar", { formato: "excel", conjunto_id: "c4", titulo: "Distribuidores Geely México", termino: "Geely", alcance: "México" }]] },
    { dice: "46 agencias vigentes. Descarté 2: un duplicado y una cerrada.\n\n¿Reviso la competencia cercana?\n[[chip: ¿Reviso la competencia a 1 km?]]\n[[chip: ¿Censo el universo alrededor?]]" },
  ]);
  const d2 = depsCon(c2, d1.sim);
  const r2 = await correrTurno({ mensaje: "", accion: "continuar", estado, historial, deps: d2, emitir: () => {} });
  const geo = d1.sim.llamadas.filter((l) => l.nombre === "geocodificar");
  exigir(geo.length === 1, "geocodifica tras Continuar", `${geo.length} llamada(s)`);
  exigir(r2.confirmaciones === 0, "no vuelve a pedir confirmación (validar cuesta < 1 crédito)");
  exigir(estado.aprobaciones.length === 0 && estado.pendiente === null, "la aprobación se consume");
  const fin = estado.conjuntos.c4;
  exigir(fin?.filas.length === 46, "lista final de 46", `${fin?.filas.length}`);
  exigir(fin?.descartes.length === 2, "2 descartes con motivo", fin?.descartes.map((x) => x.motivo).join(" / "));
  exigir(fin?.filas.filter(conCoordenada).length === 46, "Places aporta la coordenada que no geocodificó", `${fin?.filas.filter((f) => f.nota?.includes("Places")).length} tomada(s) de Places`);
  const rec = ultimoResultado({ recibido: c2.recibido.slice(0, 4) } as ReturnType<typeof clienteGuionizado>);
  exigir(/"revision_a_fondo":"no_procede"/.test(rec), "el nivel de reconciliación NO se usa con diferencia ≤ 20%");
  exigir(r2.bloques.some((b) => b.tipo === "mapa" && b.puntos === 46), "entrega mapa con 46 puntos");
  exigir(r2.bloques.some((b) => b.tipo === "archivo" && b.formato === "excel"), "entrega Excel");
  exigir(r2.bloques.some((b) => b.tipo === "chips" && b.opciones.length === 2), "chips de siguiente paso");
  exigir(!r2.bloques.some((b) => b.tipo === "texto" && b.texto.includes("[[chip")), "los chips no quedan en el texto");
  // nada de lo que el modelo vio trae pares lat/lng (solo los maneja el servidor)
  const visto = JSON.stringify([...c1.recibido, ...c2.recibido].map((p) => p.messages));
  exigir(!/"lat"\s*:/.test(visto) && !/\\"lat\\"/.test(visto), "ninguna coordenada pasa por el modelo");
  const usd = (r1.creditos + r2.creditos) / 18.5;
  exigir(usd < 1, "costo total < US$1", `US$${usd.toFixed(3)} (modelos con uso ficticio)`);
}

async function localizadorOficial() {
  console.log("\nLocalizador con datos estructurados (coordenadas de la fuente, sin geocodificar)");
  const estado = estadoVacio();
  const c = clienteGuionizado([
    { usa: [["leer_pagina", { url: "https://www.geelymexico.com/autos-gasolina/distribuidores" }]] },
    { usa: [["extraer_ubicaciones", { paginas: ["p1"], marca: "Geely" }]] },
    { usa: [["exportar", { formato: "excel", conjunto_id: "c2", titulo: "Distribuidores Geely México", termino: "Geely", alcance: "México" }]] },
    { dice: "91 distribuidores en 32 estados, con coordenadas del localizador oficial.\n\n¿Censo el universo alrededor?\n[[chip: ¿Censo el universo 18+ alrededor?]]" },
  ]);
  const d = depsCon(c);
  const r = await correrTurno({ mensaje: "Distribuidores Geely en México con coordenadas", estado, historial: [], deps: d, emitir: () => {} });
  const recibido = JSON.stringify(c.recibido.map((p) => p.messages));
  exigir(recibido.includes("registros_con_coordenadas"), "leer_pagina avisa al modelo que hay datos estructurados");
  const cj = estado.conjuntos.c2;
  exigir(cj?.filas.length === 91, "extrae 91 renglones a un conjunto", `${cj?.filas.length}`);
  exigir(cj?.filas.filter(conCoordenada).length === 91, "los 91 con coordenada DE LA FUENTE", `${cj?.filas.filter(conCoordenada).length}`);
  exigir(cj?.origen === "localizador_oficial" && cj?.tipo === "puntos", "conjunto marcado fuente=localizador_oficial", `${cj?.origen} · ${cj?.tipo}`);
  const estados = new Set(cj?.filas.map((f) => f.estado).filter(Boolean));
  exigir(estados.size === 32, "cubre 32 estados", `${estados.size}`);
  const f0 = cj?.filas[0];
  exigir(Boolean(f0?.telefono && f0?.email && f0?.website && f0?.gmaps_link), "conserva teléfono, email, website y liga de Maps");
  const extraccion = d.sim.llamadas.find((l) => l.nombre === "extraer_ubicaciones");
  exigir(
    Boolean(extraccion && (extraccion.input as { datos_estructurados?: string }).datos_estructurados) && extraccion?.creditos === 0,
    "la extracción usa los datos estructurados y cuesta 0 créditos",
    `${extraccion?.creditos} créditos`
  );
  exigir(!d.sim.llamadas.some((l) => l.nombre === "geocodificar"), "NO geocodifica (0 créditos de geocoding)");
  exigir(r.confirmaciones === 0, "no pide ninguna confirmación de costo", `${r.confirmaciones}`);
  exigir(r.bloques.some((b) => b.tipo === "archivo" && b.formato === "excel"), "entrega Excel");
  exigir(
    !/"lat"\s*:/.test(recibido) && !/\\"lat\\"/.test(recibido) && !/\\"latitude\\"/.test(recibido),
    "ninguna coordenada pasa por el modelo"
  );
}

function fixtureGeely() {
  console.log("\nFixture real de geelymexico.com (extracción sin red)");
  const html = readFileSync(path.join(process.cwd(), "evals", "agent", "fixtures", "geely-distribuidores.html"), "utf8");
  const datos = jsonEmbebidoConCoordenadas(html);
  exigir(datos.length > 0, "encuentra el JSON embebido en el HTML crudo", `${datos.length.toLocaleString("es-MX")} caracteres`);
  const ubicaciones = ubicacionesDeEstructurados(datos);
  exigir(ubicaciones.length === 91, "extrae 91 distribuidores", `${ubicaciones.length}`);
  const estados = new Set(ubicaciones.map((u) => u.estado).filter(Boolean));
  exigir(estados.size === 32, "en 32 estados", `${estados.size}`);
  exigir(
    ubicaciones.every((u) => Number.isFinite(u.lat) && Number.isFinite(u.lng) && Math.abs(u.lat) <= 90),
    "todas con coordenadas de la fuente"
  );
  const conTel = ubicaciones.filter((u) => u.telefono).length;
  const conMaps = ubicaciones.filter((u) => u.gmaps_link).length;
  exigir(conTel >= 80 && conMaps >= 80, "conserva teléfono y liga de Maps", `${conTel} con teléfono, ${conMaps} con liga`);
}

async function categoria() {
  console.log("\nCenso de categoría (Mérida) y cancelación");
  const estado = estadoVacio();
  const merida = { tipo: "ciudad", nombre: "Mérida, Yucatán" };
  const c = clienteGuionizado([
    { usa: [["buscar_places", { termino: "tiendas de conveniencia", modo: "categoria", territorio: merida }]] },
    { dice: "Censar Mérida cuesta ~56 créditos, ¿continúo?" },
  ]);
  const d = depsCon(c);
  const r = await correrTurno({ mensaje: "cuántas tiendas de conveniencia hay en Mérida", estado, historial: [], deps: d, emitir: () => {} });
  exigir(r.confirmaciones === 1 && d.sim.llamadas.length === 0, "estimado por malla y espera", `${estado.pendiente?.creditos} créditos`);
  const cx = clienteGuionizado([{ dice: "Cancelado. ¿Lo acoto a una zona?" }]);
  await correrTurno({ mensaje: "", accion: "cancelar", estado, historial: [], deps: depsCon(cx, d.sim), emitir: () => {} });
  exigir(estado.pendiente === null && estado.aprobaciones.length === 0 && d.sim.llamadas.length === 0, "Cancelar no ejecuta nada");
  const pais = clienteGuionizado([{ usa: [["buscar_places", { termino: "OXXO", modo: "marca", territorio: { tipo: "pais", nombre: "México" } }]] }]);
  const e3 = estadoVacio();
  e3.aprobaciones = [{ herramienta: "buscar_places", creditos_max: 1e9 }];
  await correrTurno({ mensaje: "censa todo el país", estado: e3, historial: [], deps: depsCon(pais), emitir: () => {} });
  exigir(/tope por llamada|Parte el territorio/.test(ultimoResultado(pais)), "un país completo por malla se rechaza con guía");
}

async function limites() {
  console.log("\nTope de rondas, respuesta trivial y entradas inválidas");
  const bucle: Paso[] = Array.from({ length: 30 }, () => ({ usa: [["consultar_cache", { termino: "X", modo: "marca", territorio: { tipo: "ciudad", nombre: "Puebla" } }]] as [string, unknown][] }));
  const c = clienteGuionizado(bucle);
  const r = await correrTurno({ mensaje: "x", estado: estadoVacio(), historial: [], deps: depsCon(c), emitir: () => {} });
  exigir(r.iteraciones === MAX_ITERACIONES && r.limite_alcanzado, `se detiene en ${MAX_ITERACIONES} rondas`, `${r.iteraciones}`);
  exigir(r.bloques.some((b) => b.tipo === "texto" && /\?/.test(b.texto)), "al llegar al tope resume y pregunta");

  const t = clienteGuionizado([], "trivial");
  const rt = await correrTurno({ mensaje: "hola", estado: estadoVacio(), historial: [], deps: depsCon(t), emitir: () => {} });
  exigir(rt.ruta === "trivial" && t.recibido.length === 0, "lo trivial no llega al modelo principal");
  exigir(rt.bloques.some((b) => b.tipo === "chips"), "la respuesta trivial trae chip");

  const m = clienteGuionizado([
    { usa: [["geocodificar", { conjunto_id: "c99" }], ["render_mapa", { titulo: "x", capas: [{ conjunto_id: "c1", lat: 19.4, lng: -99.1 }] }], ["inventada", {}]] },
  ]);
  await correrTurno({ mensaje: "x", estado: estadoVacio(), historial: [], deps: depsCon(m), emitir: () => {} });
  const res = ultimoResultado(m);
  exigir((res.match(/"error"/g) ?? []).length === 3, "conjunto inexistente, capa sin conjunto y herramienta inventada regresan error legible");
}

async function main() {
  await censoDeMarca();
  await localizadorOficial();
  fixtureGeely();
  await categoria();
  await limites();
  console.log(fallas === 0 ? "\nMecánica: todo ok." : `\nMecánica: ${fallas} falla(s).`);
  process.exit(fallas === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
