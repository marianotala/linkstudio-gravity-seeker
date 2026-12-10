// SMOKE TEST de la capa de herramientas del agente (Fase A, bloque 1).
// Corre cada herramienta con un caso REAL y compara estimado vs costo
// real. Cadena principal:
//   buscar_web("agencias Geely México") → leer_pagina del localizador
//   oficial → extraer_ubicaciones → geocodificar las primeras 10 →
//   censar_universo a 3 km → render_mapa → exportar excel
// más consultar_cache, buscar_places (2 km en Polanco) y planner_leer.
// Metas: completo en < 60 s y < US$0.50.
//
// Uso:  npm run agent:smoke
// Requiere en .env.local: NEXT_PUBLIC_SUPABASE_URL,
// NEXT_PUBLIC_SUPABASE_ANON_KEY, GOOGLE_MAPS_KEY, ANTHROPIC_API_KEY,
// SERPER_API_KEY (o BRAVE_API_KEY) y un usuario de prueba:
// SMOKE_EMAIL / SMOKE_PASSWORD (inicia sesión como ese usuario: RLS y
// registro de gasto funcionan igual que en la app).
// Opcionales: SMOKE_URL (forzar la url del localizador),
// SMOKE_PLAN_ID (plan para planner_leer), SMOKE_SIN_PLACES=1.

import { createClient } from "@supabase/supabase-js";
import { ejecutarHerramienta, type ResultadoHerramienta } from "@/lib/agent/tools";
import type { CtxHerramienta } from "@/lib/agent/tools/contrato";

const LIMITE_SEGUNDOS = 60;
const LIMITE_USD = 0.5;

function exigir(nombre: string): string {
  const v = process.env[nombre];
  if (!v) {
    console.error(`Falta la variable ${nombre} (ponla en .env.local).`);
    process.exit(2);
  }
  return v;
}

const filas: {
  herramienta: string;
  ok: boolean;
  estimado: number;
  real: number;
  usd: number;
  cache: string;
  ms: number;
  nota: string;
}[] = [];

async function main() {
  const t0 = Date.now();
  const supabase = createClient(
    exigir("NEXT_PUBLIC_SUPABASE_URL"),
    exigir("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
  const sesion = await supabase.auth.signInWithPassword({
    email: exigir("SMOKE_EMAIL"),
    password: exigir("SMOKE_PASSWORD"),
  });
  if (sesion.error || !sesion.data.user) {
    console.error("No se pudo iniciar sesión con SMOKE_EMAIL:", sesion.error?.message);
    process.exit(2);
  }
  exigir("GOOGLE_MAPS_KEY");
  exigir("ANTHROPIC_API_KEY");

  const ctx: CtxHerramienta = {
    userId: sesion.data.user.id,
    planId: process.env.SMOKE_PLAN_ID || undefined,
    conversacionId: `smoke-${new Date().toISOString()}`,
    supabase,
    logger: {
      info: (m, d) => console.log(`   · ${m}`, d ?? ""),
      warn: (m, d) => console.warn(`   ! ${m}`, d ?? ""),
      error: (m, d) => console.error(`   ✗ ${m}`, d ?? ""),
    },
  };

  const correr = async (nombre: string, input: unknown, nota = ""): Promise<any> => {
    const r: ResultadoHerramienta = await ejecutarHerramienta(nombre, input, ctx);
    filas.push({
      herramienta: nombre,
      ok: r.ok,
      estimado: r.estimado.creditos,
      real: r.creditos_reales,
      usd: r.costo_real?.usd ?? 0,
      cache: r.costo_real ? `${r.costo_real.cache_hits}/${r.costo_real.cache_misses}` : "-",
      ms: r.duracion_ms,
      nota: r.ok ? nota : (r.error ?? "error"),
    });
    console.log(
      `${r.ok ? "✓" : "✗"} ${nombre} — ${r.duracion_ms} ms — estimado ${r.estimado.creditos} cr · real ${r.creditos_reales} cr`
    );
    console.log(`   estimación: ${r.estimado.detalle}`);
    if (!r.ok) console.log(`   error: ${r.error}`);
    return r.ok ? r.salida : null;
  };

  // 1) buscar_web
  const busqueda = await correr("buscar_web", { consulta: "agencias Geely México", pais: "MX" });
  const resultados: { url: string; titulo: string }[] = busqueda?.resultados ?? [];
  console.log(`   ${resultados.length} resultados`);

  // 2) leer_pagina del localizador OFICIAL (dominio de la marca primero)
  const oficiales = resultados.filter((r) => /geely/i.test(new URL(r.url).hostname));
  const candidatas = [
    ...(process.env.SMOKE_URL ? [process.env.SMOKE_URL] : []),
    ...oficiales.map((r) => r.url),
    ...resultados.map((r) => r.url),
  ].filter((u, i, a) => a.indexOf(u) === i);
  let pagina: { url: string; texto: string; caracteres_totales: number } | null = null;
  for (const url of candidatas.slice(0, 3)) {
    const p = await correr("leer_pagina", { url });
    if (p) console.log(`   ${p.url} → ${p.caracteres_totales} caracteres`);
    // una página casi vacía = localizador renderizado con JavaScript
    if (p && p.texto.length > 800) {
      pagina = p;
      break;
    }
  }
  if (!pagina) throw new Error("Ninguna página candidata trajo texto útil (define SMOKE_URL).");

  // 3) extraer_ubicaciones
  const extraccion = await correr("extraer_ubicaciones", { texto: pagina.texto, marca: "Geely" });
  const ubicaciones: { nombre: string; direccion: string; ciudad: string; estado: string }[] =
    extraccion?.ubicaciones ?? [];
  console.log(`   ${ubicaciones.length} ubicaciones extraídas`);
  if (ubicaciones.some((u) => "lat" in u || "lng" in u)) {
    throw new Error("extraer_ubicaciones devolvió coordenadas: viola el contrato.");
  }
  if (ubicaciones.length === 0) throw new Error("La extracción no encontró ubicaciones.");

  // 4) geocodificar las primeras 10
  const geo = await correr("geocodificar", { direcciones: ubicaciones.slice(0, 10) });
  const puntos: { nombre: string; lat: number; lng: number; direccion?: string; municipio?: string; entidad?: string }[] =
    (geo?.resultados ?? []).filter((r: any) => r.ok).map((r: any) => ({
      nombre: r.nombre ?? r.consulta,
      lat: r.lat,
      lng: r.lng,
      direccion: r.direccion_formateada ?? undefined,
      municipio: r.municipio ?? undefined,
      entidad: r.entidad ?? undefined,
    }));
  console.log(`   ${puntos.length} de ${Math.min(10, ubicaciones.length)} con coordenadas`);
  if (puntos.length === 0) throw new Error("Ninguna dirección se pudo geocodificar.");

  // 5) censar_universo a 3 km
  const universo = await correr("censar_universo", {
    puntos: puntos.map((p, i) => ({ id: `p${i + 1}`, nombre: p.nombre, lat: p.lat, lng: p.lng })),
    radio_m: 3000,
  });
  if (universo?.consolidado) {
    console.log(
      `   consolidado: ${universo.consolidado.adultos18.toLocaleString("es-MX")} adultos 18+ · NSE proxy ${universo.consolidado.nse_proxy} · traslape ${universo.traslape_pct}%`
    );
  } else {
    console.log(`   universo no disponible: ${universo?.mensaje ?? "error"}`);
  }

  // 6) render_mapa
  const mapa = await correr("render_mapa", {
    titulo: "Smoke · agencias Geely (10)",
    puntos: puntos.map((p) => ({ ...p, capa: "Geely" })),
    radio_m: 3000,
  });
  if (mapa) console.log(`   mapa ${mapa.mapa_id} → ${mapa.ruta}`);

  // 7) exportar excel
  const archivo = await correr("exportar", {
    formato: "excel",
    datos: {
      titulo: "Smoke agencias Geely",
      termino: "Geely",
      puntos: puntos.map((p) => ({ ...p, capa: "Geely" })),
      universo: universo?.consolidado ?? null,
      criterio_universo: universo?.criterio,
      radio_m: 3000,
    },
  });
  if (archivo) console.log(`   ${archivo.archivo} (${archivo.bytes} bytes) → ${archivo.url.slice(0, 90)}…`);

  // 8) las tres que no entran en la cadena: caché, Places y Planner
  const territorio = { tipo: "ciudad", nombre: "Polanco, Ciudad de México" };
  const cache = await correr("consultar_cache", { termino: "Geely", territorio, radio_km: 2 });
  if (cache) {
    console.log(
      `   caché: ${cache.cache.chunks_en_cache}/${cache.cache.chunks_totales} chunks · ${cache.censos_guardados.length} censos guardados`
    );
  }
  if (!process.env.SMOKE_SIN_PLACES) {
    const places = await correr("buscar_places", {
      termino: "Geely",
      modo: "marca",
      territorio,
      radio_km: 2,
    });
    if (places) console.log(`   ${places.total} puntos en ${places.celdas} celdas`);
  }
  let planId = process.env.SMOKE_PLAN_ID;
  if (!planId) {
    const { data } = await supabase
      .from("projects")
      .select("id")
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    planId = (data as { id: string } | null)?.id;
  }
  if (planId) {
    const plan = await correr("planner_leer", { plan_id: planId, max_puntos_por_levantamiento: 5 });
    if (plan) {
      console.log(
        `   plan "${plan.plan.cliente}": ${plan.levantamientos.length} levantamientos · ${plan.total_puntos_activos} puntos activos`
      );
    }
  } else {
    console.log("– planner_leer omitida: no hay planes (define SMOKE_PLAN_ID).");
  }

  // ---- resumen: estimado vs real
  const segundos = (Date.now() - t0) / 1000;
  const usd = filas.reduce((t, f) => t + f.usd, 0);
  const estimado = filas.reduce((t, f) => t + f.estimado, 0);
  console.log("\nESTIMADO vs REAL (1 crédito = 1 MXN de costo real)");
  console.table(
    filas.map((f) => ({
      herramienta: f.herramienta,
      ok: f.ok ? "sí" : "NO",
      "estimado (cr)": f.estimado,
      "real (cr)": f.real,
      "real (USD)": f.usd.toFixed(4),
      "caché hit/miss": f.cache,
      ms: f.ms,
      nota: f.nota.slice(0, 60),
    }))
  );
  console.log(
    `TOTAL: ${segundos.toFixed(1)} s · estimado ${estimado.toFixed(2)} cr · real ${filas.reduce((t, f) => t + f.real, 0).toFixed(2)} cr · US$${usd.toFixed(4)}`
  );

  // la bitácora debe tener una fila por llamada
  const { count } = await supabase
    .from("agent_tool_calls")
    .select("id", { count: "exact", head: true })
    .eq("conversacion", ctx.conversacionId!);
  console.log(`agent_tool_calls: ${count ?? 0} filas registradas de ${filas.length} llamadas`);

  const fallas: string[] = [];
  if (filas.some((f) => !f.ok)) fallas.push("hubo herramientas con error");
  if (segundos >= LIMITE_SEGUNDOS) fallas.push(`tardó ${segundos.toFixed(1)} s (límite ${LIMITE_SEGUNDOS})`);
  if (usd >= LIMITE_USD) fallas.push(`costó US$${usd.toFixed(4)} (límite ${LIMITE_USD})`);
  if ((count ?? 0) !== filas.length) fallas.push("la bitácora no registró todas las llamadas");
  if (fallas.length > 0) {
    console.error(`\nSMOKE FALLÓ: ${fallas.join(" · ")}`);
    process.exit(1);
  }
  console.log("\nSMOKE OK");
}

main().catch((e) => {
  console.error("\nSMOKE FALLÓ:", e instanceof Error ? e.message : e);
  process.exit(1);
});
