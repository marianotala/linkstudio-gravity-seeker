// Trama de "mapa abstracto" del brandbook GRAVITI (p.14 y portada):
// cuadrícula oblicua tenue + anillos concéntricos descentrados.
// Textura de fondo MUY sutil (opacidad 4–6%) para el login y la home.
// Decorativa: aria-hidden y sin eventos.

export default function TramaAbstracta({
  opacidad = 0.05,
  className = "",
}: {
  opacidad?: number;
  className?: string;
}) {
  const lineas: JSX.Element[] = [];
  // cuadrícula oblicua: dos familias de rectas inclinadas
  for (let i = -6; i <= 18; i++) {
    lineas.push(
      <line key={`a${i}`} x1={i * 140 - 200} y1={-40} x2={i * 140 - 420} y2={940} />
    );
  }
  for (let j = 0; j <= 10; j++) {
    lineas.push(
      <line key={`b${j}`} x1={-40} y1={j * 110 - 60} x2={1640} y2={j * 110 - 180} />
    );
  }
  return (
    <svg
      aria-hidden
      className={`pointer-events-none absolute inset-0 h-full w-full ${className}`}
      viewBox="0 0 1600 900"
      preserveAspectRatio="xMidYMid slice"
      style={{ opacity: opacidad }}
    >
      <g stroke="#f7f5ef" strokeWidth="1" fill="none">
        {lineas}
      </g>
      {/* anillos concéntricos (el "destino"), descentrados a la derecha */}
      <g stroke="#9966f2" strokeWidth="1.2" fill="none">
        <circle cx="1080" cy="420" r="70" />
        <circle cx="1080" cy="420" r="150" />
        <circle cx="1080" cy="420" r="245" />
        <circle cx="1080" cy="420" r="355" />
      </g>
    </svg>
  );
}
