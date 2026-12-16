# Seeker — Plataforma de Point of Interest Intelligence

## Contexto de negocio
Seeker es un producto de GRAVITI (antes Gravity / Link Studio), agencia de programmatic advertising y drive-to-store en México/LATAM. Lo usan vendedores y account managers para: (1) encontrar puntos de interés alrededor de PDVs de clientes, (2) explorar categorías de negocio por ciudad/zona, y (3) exportar coordenadas y geocercas poligonales (GeoJSON) para cargar en DSPs (Simpli.fi, Eskimi, DV360).

## Referencia funcional
El archivo gravity-seeker.html en la raíz es la versión 1 funcionando. TODA su funcionalidad debe existir en la plataforma: modos de búsqueda (por orígenes / por zona), carga de Excel/CSV con detección automática de columnas (lat/lng, direccion, nombre y variantes), geocodificación batch en paralelo, 20 categorías + búsqueda "solo por nombre" con filtro estricto normalizado sin acentos, exclusiones de marcas tipo tags, mapa Leaflet oscuro con radios, tabla de resultados colapsable con clic-para-zoom, y los 4 exports (CSV, GeoJSON puntos, GeoJSON geocercas por POI con radio y vértices configurables, GeoJSON radios de origen).

## Reglas de arquitectura
- Next.js 14 App Router + TypeScript + Tailwind.
- La API key de Google vive SOLO en variables de entorno del servidor (GOOGLE_MAPS_KEY). Todas las llamadas a Google pasan por route handlers en /app/api/*. El cliente NUNCA recibe la key. Esto es innegociable.
- Supabase para auth email+password y Postgres (fase 2).
- Mapa: Google Maps JS con Map ID (lib/gmaps.ts, import dinámico ssr:false). Capas pesadas (AGEBs, geocercas, inventario OOH) con deck.gl (GoogleMapsOverlay), nunca el Data layer; puntos con AdvancedMarkerElement + markerclusterer. La key del mapa es una key de NAVEGADOR restringida por dominio (NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY) — la única excepción a la regla anterior. Leaflet quedó eliminado: si Google no carga, el mapa muestra un aviso (components/MapaEstado.tsx). Los mapas de los PDFs usan Static Maps vía /api/mapa-estatico (key de servidor).

## Identidad visual (GRAVITI)
- Fuente de verdad: el Brandbook en /brand/ (GRAVITI_Brandbook.pdf) y los SVG maestros de la firma. Tema OSCURO único; los tokens viven en app/globals.css (:root) y Tailwind los mapea en tailwind.config.ts — ningún color hardcodeado fuera de ahí.
- Fondo #111111 (Negro GRAVITI), superficies #1A1A1F / #232329, bordes 1px #2E2E36, texto #F7F5EF (blanco cálido) / #A5A3A0.
- Morado #9966F2 = acciones, enlaces, foco y énfasis. Magenta #F52D87 = marcadores de PDV, alertas y pulsos. Azul claro #27B5E2 = destino/competencia y remates. Degradado magenta→morado→azul solo en líneas finas de acento y barra de progreso, nunca como fondo de bloques grandes.
- Montserrat única: 400 cuerpo, 500 titulares, 600 acciones/cifras/énfasis (nada arriba de 600). Datos en etiquetas tipo "ZONA 01 / PERIODO 30 DÍAS" con .font-mono (tabular-nums).
- Logos en components/GravitiMark.tsx (símbolo y firma, SVG maestro inline — nunca estirar, girar ni separar símbolo del nombre; mínimos 180 px firma / 24 px símbolo). El tagline "Conectamos intención con visitas." puede ir en el login, nunca pegado a la firma.
- Los PDFs mantienen fondo blanco cálido para impresión (firma de color sobre claro, brandbook p.9) — no forzar oscuro en documentos.
- Textos de UI en español mexicano, tono directo.

## Convenciones
- Componentes en /components, cliente de Google en /lib/google.ts, utilidades geo (haversine, circlePolygon, normalización sin acentos) en /lib/geo.ts, tipos compartidos en /lib/types.ts.
- Commits pequeños y descriptivos en español al final de cada bloque de trabajo.
- npm run build debe pasar limpio antes de cada commit.

## Agente IA — capa de herramientas (Fase A, bloque 1)

- Las herramientas del agente viven en `lib/agent/tools/` (un módulo por herramienta, contrato en `contrato.ts`). Toda ejecución pasa por `ejecutarHerramienta()` de `index.ts`: valida, estima, corre, registra en `agent_tool_calls` y envuelve en `<datos_externos>` lo que trae texto de terceros. No llames `run()` directo desde el agente.
- Texto de la web o de Places = NO confiable: nunca lo concatenes a un prompt fuera de `envolverDatosExternos()`.
- Ningún MODELO produce coordenadas jamás: salen de `geocodificar` (Google), de Places, o — deterministas, sin modelo — de los datos estructurados del localizador oficial que `leer_pagina` extrae del HTML crudo (`lib/agent/estructurados.ts`) y que `extraer_ubicaciones` convierte con `fuente=localizador_oficial` (ahí NO se geocodifica). El camino de texto de `extraer_ubicaciones` (Claude Haiku) sigue sin poder escribir una coordenada: su schema no tiene lat/lng.
- En esta fase no hay herramientas de escritura sobre planes (`planner_leer` es solo lectura).
- `buscar_places` reutiliza `lib/busqueda-servidor.ts` (el núcleo de `/api/search`): cualquier cambio al censo se hace ahí y aplica a la app y al agente.
- Llaves: `ANTHROPIC_API_KEY`, `SERPER_API_KEY` (respaldo `BRAVE_API_KEY`) — solo servidor.
- Prueba: `npm run agent:smoke` (necesita `.env.local` con las llaves y `SMOKE_EMAIL`/`SMOKE_PASSWORD`).

## Agente IA — operador (Fase A, bloque 2)

- El turno del agente es `correrTurno()` en `lib/agent/run.ts`. Recibe todo inyectado (cliente del modelo, ejecutor de herramientas, bitácora): la ruta `app/api/agente/route.ts` le pasa lo real y `evals/agent/` le pasa herramientas simuladas. No importes código de servidor en `run.ts`, `herramientas-modelo.ts` ni `estado.ts`.
- Tres niveles de modelo, elegidos por el sistema (`lib/agent/modelos.ts`): rápido (clasifica y contesta lo trivial), principal (el loop) y reconciliación (solo si el principal marca `requiere_reconciliacion` y `reconciliar` comprueba > 20% de diferencia). Los ids se pueden cambiar con `AGENT_MODEL_RAPIDO`, `AGENT_MODEL_PRINCIPAL` y `AGENT_MODEL_RECONCILIACION`.
- El system prompt es `lib/agent/system.md`. Lleva una línea de versión: súbela en cada cambio y corre `npm run agent:eval`.
- El modelo no ve las herramientas del bloque 1 directo sino el adaptador `lib/agent/herramientas-modelo.ts`. Las listas viven en el estado de la conversación como "conjuntos" y el modelo solo maneja ids. Ningún schema del adaptador tiene campos de latitud/longitud: las coordenadas salen de `geocodificar`, `buscar_places`, `validar_places` o de los datos estructurados del localizador (server-side) y nunca pasan por el modelo. No agregues una herramienta que acepte coordenadas escritas por el modelo.
- Control de costo: `conControl()` llama `estimate()` antes de cada herramienta; si el estimado pasa de `UMBRAL_CONFIRMACION` (1 crédito; `AGENT_UMBRAL_CONFIRMACION`) y no hay aprobación, la herramienta NO corre y la interfaz muestra la tarjeta de estimado. 1 crédito = 1 MXN de costo real.
- Máximo 12 rondas de herramientas por turno (`MAX_ITERACIONES`) y 500 puntos por consulta (`MAX_PUNTOS_CONSULTA`).
- El gasto de los modelos se registra en `agent_tool_calls` con `herramienta = 'modelo:<id>'`; el Admin lo lee con el RPC `agente_gasto_resumen`.
- "Terminado" para cualquier cambio del agente incluye `npm run agent:mecanica` (sin red, sin costo) y `npm run agent:eval` (modelos reales, herramientas simuladas; el reporte queda en `evals/agent/ULTIMO.md`).
