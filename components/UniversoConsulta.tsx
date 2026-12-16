"use client";

// Universo en el panel de Consulta: cuando el agente corre
// censar_universo, el bloque `universo` se pinta aquí debajo del mapa
// con LOS MISMOS componentes del Resumen del proyecto del Planner
// (UniversosPanel: tarjetas de población/18+/viviendas, barra de NSE,
// barra de edades) más el ranking de puntos por universo — clic en un
// punto hace zoom en el mapa — y el indicador de traslape (suma simple
// vs consolidado deduplicado).

import type { BloqueUniverso } from "@/lib/agent/tipos";
import type { LatLng, Universos } from "@/lib/types";
import { clasificarNse } from "@/lib/nse";
import UniversosPanel from "./UniversosPanel";

const fmt = (n: number) => Math.round(n).toLocaleString("es-MX");

/** El consolidado del bloque → la forma `Universos` que ya consumen
 * UniversosPanel y los exports (misma conversión que aUniversos en
 * lib/agent/tools/exportar.ts). */
export function universosDeBloque(b: BloqueUniverso): Universos | null {
  const u = b.consolidado;
  if (!u) return null;
  return {
    disponible: true,
    fuente: "INEGI Censo 2020 (AGEB + localidades rurales), interpolación por área",
    criterio: b.criterio || undefined,
    ...(b.advertencia ? { advertencia: b.advertencia } : {}),
    agebs: u.agebs,
    rurales: u.localidades_rurales,
    residencial: {
      poblacion: u.poblacion,
      adultos18: u.adultos18,
      viviendas: u.viviendas,
      pobfem: u.mujeres,
      pobmas: u.hombres,
      pobRural: u.poblacion_rural,
    },
    perfil: {
      nseProxy: u.nse_proxy,
      pct18a24: u.edades?.pct18a24 ?? null,
      pct60ymas: u.edades?.pct60ymas ?? null,
      edades: u.edades,
      nseDist: u.nse_distribucion,
    },
  };
}

export default function UniversoConsulta({
  bloque,
  onFoco,
}: {
  bloque: BloqueUniverso;
  /** Clic en un punto del ranking: el mapa hace zoom a él. */
  onFoco: (p: LatLng) => void;
}) {
  const universos = universosDeBloque(bloque);
  if (!universos) return null;
  const consolidado = bloque.consolidado!;
  const suma = bloque.suma_individuales_adultos18;
  const exceso = suma !== null ? suma - consolidado.adultos18 : null;

  return (
    <div className="border-t border-linea">
      <div className="flex items-baseline justify-between px-4 pb-1 pt-2.5">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-texto-terciario">
          {bloque.titulo}
        </p>
        <p className="font-mono text-[9px] text-zinc-500">{bloque.criterio}</p>
      </div>

      <UniversosPanel universos={universos} />

      {/* indicador de traslape: la suma simple de los universos por
          punto contra el consolidado deduplicado (unión de geocercas) */}
      {suma !== null && suma > 0 && (
        <p className="px-4 py-1.5 font-mono text-[10px] text-zinc-500">
          Suma simple de los universos individuales: {fmt(suma)} adultos 18+ ·
          consolidado deduplicado: <span className="text-violeta">{fmt(consolidado.adultos18)}</span>{" "}
          {exceso !== null && exceso > 0 && (
            <span className="text-zinc-600">
              (−{fmt(exceso)}
              {bloque.traslape_pct !== null ? `, ${bloque.traslape_pct}%,` : ""} por traslapes
              entre geocercas)
            </span>
          )}
        </p>
      )}

      {/* ranking de puntos por universo, clic para hacer zoom */}
      {bloque.individuales.length > 0 && (
        <div className="border-t border-linea/50 px-4 py-2">
          <p className="font-mono text-[9px] uppercase tracking-[0.08em] text-zinc-500">
            Puntos por universo (adultos 18+ en su radio)
          </p>
          <div className="mt-1.5 max-h-44 overflow-y-auto rounded-md border border-linea/60">
            <table className="w-full text-left font-mono text-[10px]">
              <thead className="sticky top-0 bg-panel2 text-zinc-500">
                <tr>
                  <th className="px-2.5 py-1.5 font-medium">Punto</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Adultos 18+</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">NSE</th>
                </tr>
              </thead>
              <tbody className="text-zinc-600">
                {bloque.individuales.map((p) => {
                  const nivel = clasificarNse(p.nse_proxy);
                  const conXY = p.lat !== null && p.lng !== null;
                  return (
                    <tr
                      key={p.id}
                      className={`border-t border-linea/40 ${conXY ? "cursor-pointer transition-colors hover:bg-superficie-hover" : ""}`}
                      onClick={() => {
                        if (conXY) onFoco({ lat: p.lat!, lng: p.lng! });
                      }}
                      title={conXY ? "Ver en el mapa" : undefined}
                    >
                      <td className="max-w-0 truncate px-2.5 py-1 text-texto-primario" style={{ width: "60%" }}>
                        {p.nombre}
                      </td>
                      <td className="px-2.5 py-1 text-right tabular-nums">{fmt(p.adultos18)}</td>
                      <td className="px-2.5 py-1 text-right">
                        {nivel ? <span style={{ color: nivel.color }}>{nivel.etiqueta}</span> : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
