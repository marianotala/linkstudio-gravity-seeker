// buscar_web + leer_pagina — la puerta del agente a la web abierta.
//
// PROVEEDOR: Serper (google.serper.dev). Elegido por costo: ~US$1.00
// por 1,000 consultas en el paquete de entrada (baja a ~US$0.30 en
// paquetes grandes) contra ~US$4–5 por 1,000 de Brave; además regresa
// resultados de Google con gl=mx / hl=es, que es donde mejor rankean
// los localizadores de marca mexicanos. Brave queda como RESPALDO
// automático: se usa solo si no hay SERPER_API_KEY y sí BRAVE_API_KEY.
// La tarifa por mil vive en app_config.costos (usd_busqueda_web_por_mil).

import "server-only";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import {
  aCreditos,
  COSTO_CERO,
  definirHerramienta,
  ErrorHerramienta,
  r4,
  r6,
  SalidaBase,
} from "./contrato";
import { configDe } from "./costos";

const PAISES = z
  .string()
  .trim()
  .length(2)
  .default("MX")
  .describe("Código de país ISO de 2 letras para localizar resultados");

type Resultado = { url: string; titulo: string; extracto: string };

/** Token de Brave: BRAVE_SEARCH_API_KEY es el nombre documentado;
 * BRAVE_API_KEY se acepta por compatibilidad. */
function tokenBrave(): string | null {
  return process.env.BRAVE_SEARCH_API_KEY || process.env.BRAVE_API_KEY || null;
}

export function proveedorBusqueda(): "serper" | "brave" | null {
  if (process.env.SERPER_API_KEY) return "serper";
  if (tokenBrave()) return "brave";
  return null;
}

async function buscarSerper(q: string, pais: string, n: number): Promise<Resultado[]> {
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "X-API-KEY": process.env.SERPER_API_KEY ?? "",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ q, gl: pais.toLowerCase(), hl: "es", num: n }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new ErrorHerramienta(`Serper respondió ${res.status}`);
  const data = (await res.json()) as {
    organic?: { title?: string; link?: string; snippet?: string }[];
  };
  return (data.organic ?? [])
    .filter((r) => r.link)
    .map((r) => ({ url: r.link!, titulo: r.title ?? "", extracto: r.snippet ?? "" }));
}

async function buscarBrave(q: string, pais: string, n: number): Promise<Resultado[]> {
  const params = new URLSearchParams({
    q,
    country: pais.toUpperCase(),
    search_lang: "es",
    count: String(n),
  });
  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?${params}`, {
    headers: {
      "X-Subscription-Token": tokenBrave() ?? "",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new ErrorHerramienta(`Brave respondió ${res.status}`);
  const data = (await res.json()) as {
    web?: { results?: { title?: string; url?: string; description?: string }[] };
  };
  return (data.web?.results ?? [])
    .filter((r) => r.url)
    .map((r) => ({
      url: r.url!,
      titulo: r.title ?? "",
      extracto: (r.description ?? "").replace(/<[^>]+>/g, ""),
    }));
}

export const buscarWeb = definirHerramienta({
  nombre: "buscar_web",
  descripcion:
    'Busca en la web abierta y regresa una lista de resultados (url, título y extracto). Úsala para ENCONTRAR la página donde una marca publica sus ubicaciones — el localizador oficial de sucursales, agencias o tiendas ("agencias Geely México", "sucursales Sephora") — o para verificar datos públicos de una marca. No regresa el contenido de las páginas: después llama leer_pagina con la url que elijas (prefiere el dominio oficial de la marca). No sirve para buscar negocios en un mapa: para eso usa buscar_places. Cuesta centavos por consulta.',
  entrada: z.object({
    consulta: z.string().trim().min(2).max(200).describe("Texto de búsqueda, como lo escribirías en Google"),
    pais: PAISES,
    max_resultados: z.number().int().min(1).max(20).default(10),
  }),
  salida: z.object({
    ...SalidaBase,
    consulta: z.string(),
    resultados: z.array(z.object({ url: z.string(), titulo: z.string(), extracto: z.string() })),
  }),
  datosExternos: true,
  async estimate(_input, ctx) {
    const cfg = await configDe(ctx);
    const usd = cfg.usd_busqueda_web_por_mil / 1000;
    return {
      creditos: aCreditos(usd, cfg.tipo_cambio_mxn),
      detalle: `1 consulta de búsqueda web (${proveedorBusqueda() ?? "sin proveedor configurado"}) ≈ US$${usd.toFixed(4)}.`,
    };
  },
  async run(input, ctx) {
    const proveedor = proveedorBusqueda();
    if (!proveedor) {
      throw new ErrorHerramienta(
        "La búsqueda web no está configurada: falta SERPER_API_KEY (o BRAVE_SEARCH_API_KEY) en las variables del servidor. Dile al usuario, en una línea, que un administrador debe configurarla."
      );
    }
    const resultados =
      proveedor === "serper"
        ? await buscarSerper(input.consulta, input.pais, input.max_resultados)
        : await buscarBrave(input.consulta, input.pais, input.max_resultados);
    const cfg = await configDe(ctx);
    // Brave cobra distinto: su tarifa pública es ~5 USD/mil
    const usd = (proveedor === "serper" ? cfg.usd_busqueda_web_por_mil : 5) / 1000;
    const mxn = usd * cfg.tipo_cambio_mxn;
    return {
      fuente: proveedor === "serper" ? "Serper (resultados de Google)" : "Brave Search API",
      costo_real: {
        usd: r6(usd),
        mxn: r4(mxn),
        cache_hits: 0,
        cache_misses: 1,
        detalle: `1 consulta a ${proveedor}.`,
        externos: [{ metodo: "agente_busqueda_web" as const, consultas: 1, costo_mxn: r4(mxn) }],
      },
      consulta: input.consulta,
      resultados: resultados.slice(0, input.max_resultados),
    };
  },
});

// ------------------------------------------------------------------
// leer_pagina
// ------------------------------------------------------------------

export const LIMITE_TEXTO_PAGINA = 20000;
const MAX_BYTES = 3_000_000;

function ipPrivada(ip: string): boolean {
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return ipPrivada(v.slice(7));
    return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
  }
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Anti-SSRF: solo http(s) hacia hosts públicos (nunca la red interna
 * ni los metadatos de la nube). Se valida en CADA redirección. */
async function validarUrlPublica(cruda: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(cruda);
  } catch {
    throw new ErrorHerramienta("La url no es válida.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ErrorHerramienta("Solo se pueden leer páginas http(s).");
  }
  if (u.username || u.password) throw new ErrorHerramienta("La url no puede traer credenciales.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new ErrorHerramienta("Esa dirección no es pública.");
  }
  const ips = isIP(host)
    ? [host]
    : (await lookup(host, { all: true }).catch(() => [])).map((r) => r.address);
  if (ips.length === 0) throw new ErrorHerramienta(`No se pudo resolver ${host}.`);
  if (ips.some(ipPrivada)) throw new ErrorHerramienta("Esa dirección no es pública.");
  return u;
}

const ENTIDADES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", uuml: "ü",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ",
};

function decodificar(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-zA-Z]+);/g, (m, n) => ENTIDADES[n] ?? m);
}

/** HTML → texto legible. Conserva el JSON-LD (los localizadores suelen
 * publicar ahí nombre/dirección/teléfono de cada sucursal). */

// ---- JSON embebido con coordenadas (estado SSR) --------------------
//
// Muchos localizadores (Quasar/Vue, Nuxt, Next) sirven su lista como
// estado SSR: un objeto JSON grande INLINE en el HTML (no siempre en
// un <script id=...>), p. ej. {"Dealerships":[{...,"latitude":...}]}.
// Se detecta por CONTENIDO, nunca por el nombre de la clave: se buscan
// claves de coordenadas en el texto crudo y se hace brace-matching
// (consciente de strings) hacia afuera hasta el bloque JSON parseable
// más grande; de él se extraen SOLO los arrays de objetos con
// coordenadas (≥ 3), compactos — no todo el estado de la página.

const CLAVE_COORD = /"(latitude|longitude|latitud|longitud|lat|lng|lon)"\s*:/gi;
const RE_LAT = /"(lat|latitude|latitud)"\s*:/i;
const RE_LNG = /"(lng|lon|long|longitude|longitud)"\s*:/i;
const MAX_BLOQUE_SSR = 1_500_000;
const MAX_SALIDA_SSR = 200_000;

/** Posición del cierre que balancea el `{` o `[` en `ini`, respetando
 * strings JSON (comillas y escapes), o -1. */
function cierreDe(s: string, ini: number): number {
  const tope = Math.min(s.length, ini + MAX_BLOQUE_SSR);
  let prof = 0;
  let enCadena = false;
  for (let i = ini; i < tope; i++) {
    const ch = s[i];
    if (enCadena) {
      if (ch === "\\") i++;
      else if (ch === '"') enCadena = false;
      continue;
    }
    if (ch === '"') enCadena = true;
    else if (ch === "{" || ch === "[") prof++;
    else if (ch === "}" || ch === "]") {
      prof--;
      if (prof === 0) return i;
    }
  }
  return -1;
}

/** El bloque JSON parseable MÁS GRANDE que contiene la posición dada:
 * desde el hit se camina hacia atrás probando cada apertura `{`/`[`. */
function bloqueJsonAlrededor(s: string, pos: number): { ini: number; fin: number; valor: unknown } | null {
  let mejor: { ini: number; fin: number; valor: unknown } | null = null;
  let intentos = 0;
  for (let i = pos; i >= 0 && intentos < 80; i--) {
    const ch = s[i];
    if (ch !== "{" && ch !== "[") continue;
    intentos++;
    const fin = cierreDe(s, i);
    if (fin === -1 || fin < pos) continue;
    const crudo = s.slice(i, fin + 1);
    try {
      mejor = { ini: i, fin, valor: JSON.parse(crudo) };
      // sigue hacia atrás: puede haber un contenedor aún mayor
    } catch {
      /* no era JSON desde aquí: probar la apertura anterior */
    }
  }
  return mejor;
}

/** Arrays de ≥ 3 objetos cuyo JSON trae lat Y lng (en cualquier nivel
 * del objeto: {location:{lat,lng}} también cuenta). */
function arraysConCoordenadas(v: unknown, encontrados: unknown[]): void {
  if (Array.isArray(v)) {
    let conCoord = 0;
    for (const x of v) {
      if (x && typeof x === "object") {
        const s = JSON.stringify(x);
        if (RE_LAT.test(s) && RE_LNG.test(s)) conCoord++;
      }
    }
    if (conCoord >= 3) {
      encontrados.push(v);
      return; // no bajar más: el array completo ya se llevó
    }
    for (const x of v) arraysConCoordenadas(x, encontrados);
    return;
  }
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) arraysConCoordenadas(x, encontrados);
  }
}

/** JSON embebido en el HTML crudo con listas de coordenadas, compacto,
 * o "" si no hay. Exportada para pruebas. */
export function jsonEmbebidoConCoordenadas(html: string): string {
  const hits: number[] = [];
  CLAVE_COORD.lastIndex = 0;
  for (let m = CLAVE_COORD.exec(html); m && hits.length < 400; m = CLAVE_COORD.exec(html)) {
    hits.push(m.index);
  }
  if (hits.length < 3) return "";
  const piezas: string[] = [];
  let total = 0;
  let cubiertoHasta = -1;
  for (const hit of hits) {
    if (hit <= cubiertoHasta) continue;
    const bloque = bloqueJsonAlrededor(html, hit);
    if (!bloque) continue;
    cubiertoHasta = bloque.fin;
    const listas: unknown[] = [];
    arraysConCoordenadas(bloque.valor, listas);
    for (const lista of listas) {
      const s = JSON.stringify(lista);
      if (total + s.length > MAX_SALIDA_SSR) {
        piezas.push(`${s.slice(0, Math.max(0, MAX_SALIDA_SSR - total))}…[truncado]`);
        return piezas.join("\n");
      }
      piezas.push(s);
      total += s.length;
    }
  }
  return piezas.join("\n");
}

export function htmlATexto(html: string): { titulo: string; texto: string } {
  const titulo = decodificar(
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim()
  );
  const jsonLd = Array.from(
    html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)
  )
    .map((m) => m[1].replace(/\s+/g, " ").trim())
    .filter(Boolean);
  let t = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/td|\/address)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  t = decodificar(t)
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
  const embebido = jsonEmbebidoConCoordenadas(html);
  const estructurados = [...jsonLd, ...(embebido ? [embebido] : [])];
  if (estructurados.length > 0) t += `\n\n[Datos estructurados de la página]\n${estructurados.join("\n")}`;
  return { titulo, texto: t };
}

async function descargar(url: string): Promise<{ final: string; tipo: string; cuerpo: string }> {
  let actual = url;
  for (let salto = 0; salto < 5; salto++) {
    const u = await validarUrlPublica(actual);
    const res = await fetch(u, {
      redirect: "manual",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; SeekerBot/1.0)",
        Accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8",
        "Accept-Language": "es-MX,es;q=0.9",
      },
      signal: AbortSignal.timeout(12000),
    });
    if (res.status >= 300 && res.status < 400) {
      const destino = res.headers.get("location");
      if (!destino) throw new ErrorHerramienta("Redirección sin destino.");
      actual = new URL(destino, u).toString();
      continue;
    }
    if (!res.ok) throw new ErrorHerramienta(`La página respondió ${res.status}.`);
    const tipo = res.headers.get("content-type") ?? "";
    if (!/text\/|json|xml/i.test(tipo)) {
      throw new ErrorHerramienta(`La url no es una página de texto (${tipo || "tipo desconocido"}).`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const cuerpo = new TextDecoder("utf-8").decode(buf.slice(0, MAX_BYTES));
    return { final: u.toString(), tipo, cuerpo };
  }
  throw new ErrorHerramienta("Demasiadas redirecciones.");
}

// ---- rescate de localizadores renderizados con JavaScript ----------
//
// Muchos localizadores de marca pintan sus sucursales con JS: el HTML
// estático llega casi vacío. Rescate en dos pasos, solo cuando el
// texto útil quedó corto (< UMBRAL_TEXTO_UTIL):
//  1. ENDPOINTS JSON: el HTML suele citar la petición XHR que trae la
//     lista completa (/api/dealers, /distribuidores.json, wp-json…).
//     Se extraen candidatos del mismo dominio y se prueba el primero
//     que regrese datos con pinta de ubicaciones. Gratis.
//  2. RENDER EN NAVEGADOR: decisión — Playwright/Chromium NO corre en
//     una función de Vercel (el binario excede el tamaño y castiga el
//     arranque), así que el render va por servicio externo:
//     Browserless (BROWSERLESS_API_KEY, opcional BROWSERLESS_URL si es
//     self-hosted) o ScrapingBee (SCRAPINGBEE_API_KEY) como respaldo.
//     Sin servicio configurado, el texto lleva el aviso en una línea y
//     el agente propone el plan B (endpoint JSON o Places).

const UMBRAL_TEXTO_UTIL = 500;
const MAX_JSON_PEGADO = 40_000;
const PALABRAS_LOCALIZADOR =
  /dealer|distribuidor|sucursal|agencia|concesionari|store|locat|branch|tienda|showroom|wp-json/i;
const PALABRAS_DATOS =
  /"(nombre|name|direccion|address|lat|lng|latitude|longitude|ciudad|city|estado|state|telefono|phone|cp|zip|postal)"/i;

/** Urls con pinta de endpoint JSON del localizador citadas en el HTML
 * (solo del mismo dominio registrable que la página). */
export function candidatosJson(html: string, base: URL): string[] {
  const urls = new Set<string>();
  const dominio = base.hostname.replace(/^www\./, "");
  const coincidencias = Array.from(
    html.matchAll(/["'`](https?:\/\/[^"'`\s<>]{8,300}|\/[A-Za-z0-9_\-./]{3,200}(?:\?[^"'`\s<>]{0,100})?)["'`]/g)
  );
  for (const m of coincidencias) {
    const cruda = m[1];
    if (!/\.json(\?|$)|\/api\/|wp-json|ajax|graphql/i.test(cruda)) continue;
    if (!PALABRAS_LOCALIZADOR.test(cruda)) continue;
    let u: URL;
    try {
      u = new URL(cruda, base);
    } catch {
      continue;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    const host = u.hostname.replace(/^www\./, "");
    if (host !== dominio && !host.endsWith(`.${dominio}`)) continue;
    urls.add(u.toString());
    if (urls.size >= 8) break;
  }
  return Array.from(urls);
}

/** Rutas XHR típicas de localizadores, para sondear cuando el HTML no
 * cita ninguna. Gratis (descarga directa); un 404 se ignora. */
const RUTAS_TIPICAS = [
  "/api/dealers",
  "/api/distribuidores",
  "/api/sucursales",
  "/dealers.json",
  "/distribuidores.json",
  "/wp-json",
];

/** ¿El cuerpo es JSON con pinta de lista de ubicaciones? Regresa el
 * JSON compactado o null. */
function jsonDeUbicaciones(cuerpo: string): string | null {
  const recorte = cuerpo.trim();
  if (!recorte.startsWith("{") && !recorte.startsWith("[")) return null;
  try {
    const s = JSON.stringify(JSON.parse(recorte));
    if (s.length < 200 || !PALABRAS_DATOS.test(s)) return null;
    return s.length > MAX_JSON_PEGADO ? `${s.slice(0, MAX_JSON_PEGADO)}…[truncado]` : s;
  } catch {
    return null;
  }
}

function servicioRender(): "browserless" | "scrapingbee" | null {
  if (process.env.BROWSERLESS_API_KEY || process.env.BROWSERLESS_URL) return "browserless";
  if (process.env.SCRAPINGBEE_API_KEY) return "scrapingbee";
  return null;
}

/** HTML ya renderizado (con JS ejecutado) vía el servicio configurado,
 * o null si falló. La url ya pasó por validarUrlPublica. */
async function renderizarEnNavegador(url: string): Promise<string | null> {
  const servicio = servicioRender();
  try {
    if (servicio === "browserless") {
      const base = (process.env.BROWSERLESS_URL ?? "https://production-sfo.browserless.io").replace(/\/$/, "");
      const token = process.env.BROWSERLESS_API_KEY ?? "";
      const res = await fetch(`${base}/content${token ? `?token=${encodeURIComponent(token)}` : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, gotoOptions: { waitUntil: "networkidle2", timeout: 20000 } }),
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) return null;
      return (await res.text()).slice(0, MAX_BYTES);
    }
    if (servicio === "scrapingbee") {
      const params = new URLSearchParams({
        api_key: process.env.SCRAPINGBEE_API_KEY ?? "",
        url,
        render_js: "true",
        country_code: "mx",
      });
      const res = await fetch(`https://app.scrapingbee.com/api/v1/?${params}`, {
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) return null;
      return (await res.text()).slice(0, MAX_BYTES);
    }
  } catch {
    return null;
  }
  return null;
}

export const leerPagina = definirHerramienta({
  nombre: "leer_pagina",
  descripcion:
    "Descarga UNA página web pública y regresa su texto limpio (sin HTML, menús en bruto ni scripts), hasta 20,000 caracteres. Úsala después de buscar_web para leer el localizador de sucursales de una marca y pasarle el texto a extraer_ubicaciones. Si `truncado` es true la página traía más texto del que cabe: pide la siguiente parte con `desde`. Si el localizador carga sus sucursales con JavaScript, esta herramienta rescata sola: busca el endpoint JSON que la página usa (la lista suele venir completa ahí) y, si hay servicio configurado, reintenta renderizando en navegador — el texto dice qué ruta funcionó. Si aun así llega vacío, el texto lo avisa en una línea: entonces propone censar con validar_places por ciudad. Sin costo.",
  entrada: z.object({
    url: z.string().trim().url().max(2000),
    desde: z.number().int().min(0).default(0).describe("Carácter desde el que continuar (paginación del texto)"),
  }),
  salida: z.object({
    ...SalidaBase,
    url: z.string(),
    titulo: z.string(),
    texto: z.string(),
    caracteres_totales: z.number(),
    truncado: z.boolean(),
  }),
  datosExternos: true,
  async estimate() {
    return { creditos: 0, detalle: "Descarga directa de la página: sin costo de APIs." };
  },
  async run(input) {
    const { final, tipo, cuerpo } = await descargar(input.url);
    const esHtml = /html/i.test(tipo) || /<html[\s>]/i.test(cuerpo.slice(0, 2000));
    let { titulo, texto } = esHtml ? htmlATexto(cuerpo) : { titulo: "", texto: cuerpo.trim() };

    // Rescate de localizadores JS: solo en la primera página (desde=0)
    // y solo si el texto útil quedó corto.
    if (esHtml && input.desde === 0 && texto.length < UMBRAL_TEXTO_UTIL) {
      // 1) endpoints JSON citados en el HTML; si no hay, rutas típicas
      const base = new URL(final);
      const candidatos = candidatosJson(cuerpo, base);
      const aProbar =
        candidatos.length > 0
          ? candidatos.slice(0, 3)
          : RUTAS_TIPICAS.map((r) => new URL(r, base.origin).toString());
      for (const c of aProbar) {
        try {
          const r = await descargar(c);
          const json = jsonDeUbicaciones(r.cuerpo);
          if (json) {
            texto += `\n\n[Endpoint JSON del localizador: ${c}]\n${json}`;
            break;
          }
        } catch {
          /* 404 o no-JSON: se prueba el siguiente */
        }
      }
      // 2) render en navegador (la página pinta sus datos con JS)
      if (texto.length < UMBRAL_TEXTO_UTIL) {
        if (servicioRender()) {
          const html = await renderizarEnNavegador(final);
          if (html) {
            const rendido = htmlATexto(html);
            if (rendido.texto.length > texto.length) {
              titulo = rendido.titulo || titulo;
              texto = `[Página renderizada en navegador (${servicioRender()}): el HTML estático venía vacío]\n${rendido.texto}`;
            }
          }
        }
        if (texto.length < UMBRAL_TEXTO_UTIL) {
          texto += `\n\n[Aviso del sistema: la página parece renderizar sus datos con JavaScript y ${
            servicioRender()
              ? "el render en navegador tampoco trajo contenido"
              : "el render en navegador no está configurado (falta BROWSERLESS_API_KEY o SCRAPINGBEE_API_KEY)"
          }. Di al usuario en una línea que la página no se pudo leer, y propón censar la marca con validar_places por ciudad.]`;
        }
      }
    }

    const parte = texto.slice(input.desde, input.desde + LIMITE_TEXTO_PAGINA);
    return {
      fuente: `Página web: ${new URL(final).hostname}`,
      costo_real: COSTO_CERO,
      url: final,
      titulo,
      texto: parte,
      caracteres_totales: texto.length,
      truncado: input.desde + LIMITE_TEXTO_PAGINA < texto.length,
    };
  },
});
