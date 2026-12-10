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

export function proveedorBusqueda(): "serper" | "brave" | null {
  if (process.env.SERPER_API_KEY) return "serper";
  if (process.env.BRAVE_API_KEY) return "brave";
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
      "X-Subscription-Token": process.env.BRAVE_API_KEY ?? "",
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
        "La búsqueda web no está configurada: falta SERPER_API_KEY (o BRAVE_API_KEY) en el servidor."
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
  if (jsonLd.length > 0) t += `\n\n[Datos estructurados de la página]\n${jsonLd.join("\n")}`;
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

export const leerPagina = definirHerramienta({
  nombre: "leer_pagina",
  descripcion:
    "Descarga UNA página web pública y regresa su texto limpio (sin HTML, menús en bruto ni scripts), hasta 20,000 caracteres. Úsala después de buscar_web para leer el localizador de sucursales de una marca y pasarle el texto a extraer_ubicaciones. Si `truncado` es true la página traía más texto del que cabe: pide la siguiente parte con `desde`. Limitación: no ejecuta JavaScript; si un localizador carga sus sucursales dinámicamente el texto llegará casi vacío — en ese caso prueba otra url (directorio por estado, sitemap) o usa buscar_places. Sin costo.",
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
    const { titulo, texto } = /html/i.test(tipo) || /<html[\s>]/i.test(cuerpo.slice(0, 2000))
      ? htmlATexto(cuerpo)
      : { titulo: "", texto: cuerpo.trim() };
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
