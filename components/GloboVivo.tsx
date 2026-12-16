"use client";

// GLOBO EN VIVO de la home de Consulta — cobe (WebGL, ~16 KB gzip) con
// sus arcos nativos (v2): no hace falta three.js ni overlays. El loop
// de frames lo llevamos nosotros con requestAnimationFrame llamando
// globe.update(): ahí vive la rotación (phi propio, ×3 "pensando") y
// los pulsos magenta que viajan por los arcos cada 3–4 s (un segmento
// con `progress`). Paleta GRAVITI: tierra #1E1E26 sobre mar #111111,
// ciudades y arcos morado→azul, pulso magenta.
// Degradación: sin WebGL → disco con gradiente CSS; con
// prefers-reduced-motion o en móvil → un solo frame estático.

import createGlobe from "cobe";
import { useEffect, useRef, useState } from "react";

type RGB = [number, number, number];
const MORADO: RGB = [0.6, 0.4, 0.95]; // #9966F2
const MAGENTA: RGB = [0.961, 0.176, 0.529]; // #F52D87
const AZUL: RGB = [0.153, 0.71, 0.886]; // #27B5E2

/** Ciudades mexicanas (lat, lng): markers morado con glow. */
const CIUDADES: { loc: [number, number]; size: number }[] = [
  { loc: [19.4326, -99.1332], size: 0.075 }, // CDMX
  { loc: [20.6736, -103.344], size: 0.055 }, // Guadalajara
  { loc: [25.6866, -100.3161], size: 0.055 }, // Monterrey
  { loc: [19.0414, -98.2063], size: 0.04 }, // Puebla
  { loc: [32.5149, -117.0382], size: 0.04 }, // Tijuana
  { loc: [20.5888, -100.3899], size: 0.035 }, // Querétaro
  { loc: [21.1236, -101.6821], size: 0.035 }, // León
  { loc: [20.9674, -89.5926], size: 0.035 }, // Mérida
  { loc: [21.1619, -86.8515], size: 0.04 }, // Cancún
  { loc: [28.6353, -106.0889], size: 0.03 }, // Chihuahua
  { loc: [25.5428, -103.4068], size: 0.03 }, // Torreón
  { loc: [19.1738, -96.1342], size: 0.03 }, // Veracruz
  { loc: [29.0729, -110.9559], size: 0.03 }, // Hermosillo
  { loc: [16.7516, -93.1161], size: 0.028 }, // Tuxtla
];

/** Rutas entre ciudades (índices). Las primeras RUTAS_BASE se dibujan
 * siempre; el resto solo en estado "pensando" (los arcos se
 * multiplican). */
const RUTAS: [number, number][] = [
  [0, 1],
  [0, 2],
  [0, 8],
  [1, 4],
  [2, 9],
  [0, 7],
  [1, 12],
  [0, 11],
  [3, 8],
  [1, 2],
  [2, 10],
  [0, 5],
  [4, 12],
  [7, 8],
  [0, 13],
  [6, 2],
];
const RUTAS_BASE = 8;

/** phi que deja a México (lng ≈ -102°) de frente a la cámara. */
const PHI_MEXICO = Math.PI - ((-102 * Math.PI) / 180 - Math.PI / 2);

interface Arco {
  from: [number, number];
  to: [number, number];
  color?: RGB;
  progress?: number | [number, number];
}

/** Arcos del frame: base morado/azul alternado + pulsos magenta que
 * recorren la ruta (cada 3–4 s; "pensando" cada ~1.5 s). */
function arcosDelFrame(ahora: number, pensando: boolean): Arco[] {
  const n = pensando ? RUTAS.length : RUTAS_BASE;
  const salida: Arco[] = [];
  for (let i = 0; i < n; i++) {
    const [a, b] = RUTAS[i];
    const from = CIUDADES[a].loc;
    const to = CIUDADES[b].loc;
    salida.push({ from, to, color: i % 2 ? AZUL : MORADO });
    const ciclo = (pensando ? 1500 : 3200) + (i % 5) * 260;
    const dur = pensando ? 650 : 1050;
    const t = (ahora + i * 811) % ciclo;
    if (t < dur) {
      const p = t / dur;
      salida.push({
        from,
        to,
        color: MAGENTA,
        progress: [Math.max(0, p - 0.22), Math.min(1, p + 0.02)],
      });
    }
  }
  return salida;
}

export default function GloboVivo({
  pensando = false,
  className = "",
}: {
  /** Mientras el agente trabaja: rotación ×3, más arcos, pulsos más
   * seguidos. */
  pensando?: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pensandoRef = useRef(pensando);
  pensandoRef.current = pensando;
  const [sinWebgl, setSinWebgl] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // sin WebGL no hay globo: disco CSS de respaldo
    const prueba = document.createElement("canvas");
    if (!prueba.getContext("webgl2") && !prueba.getContext("webgl")) {
      setSinWebgl(true);
      return;
    }

    const reducido = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const movil = window.matchMedia("(max-width: 768px)").matches;
    const estatico = reducido || movil; // un solo frame = imagen estática

    let lado = Math.max(canvas.offsetWidth, 10);
    let phi = PHI_MEXICO;
    let raf = 0;
    let t0 = performance.now();

    const globo = createGlobe(canvas, {
      devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      width: lado,
      height: lado,
      phi,
      theta: 0.32,
      dark: 1,
      diffuse: 1.2,
      mapSamples: 22000,
      mapBrightness: 4.5,
      baseColor: [0.12, 0.12, 0.15], // tierra #1E1E26
      glowColor: [0.17, 0.13, 0.27], // halo morado tenue
      markerColor: MORADO,
      markers: CIUDADES.map((c) => ({ location: c.loc, size: c.size })),
      arcColor: MORADO,
      arcWidth: 1.1,
      arcHeight: 0.28,
      arcs: arcosDelFrame(0, false),
      opacity: 0.95,
    });

    const frame = (ahora: number) => {
      const dt = Math.min(ahora - t0, 100);
      t0 = ahora;
      // rotación lenta (~1 vuelta / 70 s); "pensando" ×3
      phi += dt * 0.00009 * (pensandoRef.current ? 3 : 1);
      globo.update({ phi, arcs: arcosDelFrame(ahora, pensandoRef.current) });
      raf = requestAnimationFrame(frame);
    };
    if (!estatico) raf = requestAnimationFrame(frame);

    // el canvas sigue al contenedor (es cuadrado)
    const ro = new ResizeObserver(() => {
      const nuevo = Math.max(canvas.offsetWidth, 10);
      if (nuevo !== lado) {
        lado = nuevo;
        globo.update({ width: lado, height: lado, phi });
      }
    });
    ro.observe(canvas);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      globo.destroy();
    };
  }, []);

  if (sinWebgl) {
    return (
      <div
        aria-hidden
        className={`aspect-square w-full rounded-full border border-linea ${className}`}
        style={{
          background:
            "radial-gradient(circle at 38% 32%, rgba(153,102,242,0.14), rgba(30,30,38,0.9) 55%, #111111 78%)",
        }}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={`aspect-square w-full ${className}`}
      style={{ contain: "layout paint size" }}
    />
  );
}
