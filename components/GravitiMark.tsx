// Marca GRAVITI (brandbook 2026) — SVG inline con las formas MAESTRAS
// de /brand/*.svg. Prohibido estirar, girar, separar símbolo y nombre
// o alterar el degradado (magenta→morado y morado→azul, 0°
// horizontal). Escala mínima: 180 px la firma, 24 px el símbolo.

const CRESCENTES = {
  izq: "M 0 0 C 72 0 123 50 123 112.5 C 123 175 72 225 0 225 C 32 201 55 157 55 112.5 C 55 68 32 24 0 0 Z",
  der: "M 254 0 C 182 0 131 50 131 112.5 C 131 175 182 225 254 225 C 222 201 199 157 199 112.5 C 199 68 222 24 254 0 Z",
};

const LETRAS = [
  "M 373 47 C 398 47 420 55 435 71 L 423 86 C 409 73 394 67 375 67 C 344 67 320 89 320 119 C 320 149 344 171 375 171 C 402 171 423 155 429 131 L 371 131 L 371 113 L 454 113 C 454 159 420 191 375 191 C 332 191 298 160 298 119 C 298 78 332 47 373 47 Z",
  "M 469 49 L 534 49 C 562 49 581 66 581 92 C 581 115 565 131 541 136 L 585 188 L 557 188 L 500 119 L 532 119 C 550 119 560 109 560 94 C 560 78 550 68 533 68 L 490 68 L 490 188 L 469 188 Z",
  "M 656 49 L 670 49 L 735 188 L 711 188 L 663 84 L 614 188 L 589 188 Z",
  "M 699 49 L 724 49 L 772 155 L 822 49 L 846 49 L 780 188 L 764 188 Z",
  "M 854 49 L 875 49 L 875 188 L 854 188 Z",
  "M 889 49 L 989 49 L 989 68 L 950 68 L 950 188 L 929 188 L 929 68 L 889 68 Z",
  "M 1003 49 L 1024 49 L 1024 188 L 1003 188 Z",
];

function Degradados({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={`${id}-izq`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="123" y2="0">
        <stop offset="0" stopColor="#F52D87" />
        <stop offset="1" stopColor="#9966F2" />
      </linearGradient>
      <linearGradient id={`${id}-der`} gradientUnits="userSpaceOnUse" x1="131" y1="0" x2="254" y2="0">
        <stop offset="0" stopColor="#9966F2" />
        <stop offset="1" stopColor="#27B5E2" />
      </linearGradient>
    </defs>
  );
}

/** Símbolo solo (avatares, favicon, espacios chicos — mínimo 24 px). */
export default function GravitiMark({ size = 30 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={Math.round(size * (225 / 254))}
      viewBox="0 0 254 225"
      role="img"
      aria-label="GRAVITI"
      style={{ display: "block" }}
    >
      <Degradados id="gm" />
      <path fill="url(#gm-izq)" d={CRESCENTES.izq} />
      <path fill="url(#gm-der)" d={CRESCENTES.der} />
    </svg>
  );
}

/** Firma principal: símbolo + GRAVITI. `texto` elige la tinta del
 * nombre según el fondo (blanco cálido sobre oscuro, negro sobre
 * claro). Escala mínima 180 px de ancho. */
export function GravitiFirma({
  height = 26,
  texto = "blanco",
}: {
  height?: number;
  texto?: "blanco" | "negro";
}) {
  const tinta = texto === "blanco" ? "#F7F5EF" : "#111111";
  // viewBox de la firma maestra sin los márgenes del archivo fuente
  return (
    <svg
      height={height}
      width={Math.round(height * (1309 / 225))}
      viewBox="32 32 1309 225"
      role="img"
      aria-label="GRAVITI"
      style={{ display: "block" }}
    >
      <Degradados id="gf" />
      <g transform="translate(32 32)">
        <path fill="url(#gf-izq)" d={CRESCENTES.izq} />
        <path fill="url(#gf-der)" d={CRESCENTES.der} />
        <g transform="translate(-227 -66) scale(1.5)">
          {LETRAS.map((d, i) => (
            <path key={i} fill={tinta} d={d} />
          ))}
        </g>
      </g>
    </svg>
  );
}
