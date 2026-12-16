import type { Config } from "tailwindcss";

// Tailwind consume los DESIGN TOKENS de app/globals.css (:root) — esa
// es LA fuente de verdad. Los nombres legados (panel, panel2, linea,
// cian, magenta, violeta) se conservan mapeados a los tokens nuevos
// para que las pantallas sin migrar hereden el sistema sin tocarse.
const config: Config = {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // superficies (elevación de 3 niveles)
        fondo: "rgb(var(--rgb-fondo-profundo) / <alpha-value>)",
        panel: "rgb(var(--rgb-superficie-1) / <alpha-value>)", // superficie-1
        panel2: "rgb(var(--rgb-superficie-2) / <alpha-value>)", // superficie-2
        "superficie-hover": "rgb(var(--rgb-superficie-hover) / <alpha-value>)",
        linea: "rgb(var(--rgb-borde-sutil) / <alpha-value>)", // borde sutil
        linea2: "rgb(var(--rgb-borde-activo) / <alpha-value>)", // borde activo
        // color semántico (sagrado)
        cian: "rgb(var(--rgb-origenes) / <alpha-value>)", // orígenes
        magenta: "rgb(var(--rgb-pois) / <alpha-value>)", // POIs · primario
        violeta: "rgb(var(--rgb-zonas) / <alpha-value>)", // zonas/CP
        exito: "rgb(var(--rgb-exito) / <alpha-value>)",
        alerta: "rgb(var(--rgb-alerta) / <alpha-value>)",
        error: "rgb(var(--rgb-error) / <alpha-value>)",
        // texto
        texto: {
          primario: "rgb(var(--rgb-texto-primario) / <alpha-value>)",
          secundario: "rgb(var(--rgb-texto-secundario) / <alpha-value>)",
          terciario: "rgb(var(--rgb-texto-terciario) / <alpha-value>)",
        },
        // REMAP TEMA OSCURO GRAVITI: las utilidades zinc/emerald/
        // amber/teal se re-mapean a neutros cálidos legibles sobre
        // #111111 CONSERVANDO el orden de contraste (número menor =
        // más contraste contra el fondo). Así los cientos de usos
        // existentes heredan el tema sin tocarse.
        zinc: {
          100: "#f2f0ea",
          200: "#e5e2db",
          300: "#c9c7c1",
          400: "#a5a3a0",
          500: "#8b8986",
          600: "#6e6c69",
          700: "#3a3a42",
          800: "#2a2a31",
          900: "#1f1f24",
          950: "#16161b",
        },
        emerald: { 400: "#34d399", 500: "#10b981", 600: "#0ea371" },
        amber: { 300: "#fcd34d", 400: "#fbbf24", 500: "#f59e0b" },
        teal: { 400: "#2dd4bf", 500: "#14b8a6" },
      },
      // Jerarquía Montserrat GRAVITI (brandbook p.7): cuerpo 400,
      // titulares 500, acciones/cifras/énfasis 600. NADA arriba de
      // 600: los font-bold/extrabold existentes resuelven a Semibold.
      fontWeight: {
        bold: "600",
        extrabold: "600",
      },
      // TIPOGRAFÍA ÚNICA: todo cuelga de --font-sans (Montserrat).
      // font-mono conserva su semántica de datos vía tabular-nums
      // (globals.css), ya sin familia monospace.
      fontFamily: {
        display: ["var(--font-sans)", "sans-serif"],
        body: ["var(--font-sans)", "sans-serif"],
        sans: ["var(--font-sans)", "sans-serif"],
        mono: ["var(--font-sans)", "sans-serif"],
      },
      borderRadius: {
        tarjeta: "var(--radio-tarjeta)",
        control: "var(--radio-control)",
        chip: "var(--radio-chip)",
      },
      boxShadow: {
        elevada: "var(--sombra-elevada)",
      },
      backgroundImage: {
        // gradiente firma: SOLO CTA principal, anillo de progreso,
        // cifras protagonistas y divisores clave
        firma: "var(--gradiente-firma)",
      },
      transitionDuration: {
        rapida: "150ms",
        media: "250ms",
      },
    },
  },
  plugins: [],
};
export default config;
