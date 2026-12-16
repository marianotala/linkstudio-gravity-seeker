"use client";

// Estados de carga del mapa de Google (único mapa de Seeker): el
// spinner mientras el script baja y el aviso cuando no cargó.

export function CargandoMapa() {
  return (
    <div className="flex h-full w-full items-center justify-center bg-fondo font-mono text-xs text-texto-terciario">
      Cargando el mapa…
    </div>
  );
}

export function AvisoMapaSinGoogle() {
  return (
    <div className="flex h-full w-full items-center justify-center bg-fondo px-8">
      <div className="max-w-sm text-center">
        <p className="text-[13px] font-semibold text-texto-primario">El mapa no cargó</p>
        <p className="mt-1.5 text-[12px] leading-relaxed text-texto-secundario">
          Google Maps no respondió. Revisa tu conexión y recarga la página; si
          persiste, falta configurar la key del navegador
          (NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY) o el dominio no está autorizado.
        </p>
      </div>
    </div>
  );
}
