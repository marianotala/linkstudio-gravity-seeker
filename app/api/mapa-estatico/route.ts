import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";

// MAPA BASE ESTÁTICO para los PDFs — Google Maps Static API con el
// mismo estilo del mapa de la app (Map ID). La key vive SOLO aquí, en
// el servidor: el navegador recibe la imagen, nunca la key. Encima de
// esta imagen el cliente dibuja marcadores, radios y polígonos con la
// simbología de Seeker (lib/plan-mapa.ts), así la geometría nunca
// viaja en la URL y no existe el límite de 16 K caracteres de Static.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Query = z.object({
  lat: z.coerce.number().min(-85).max(85),
  lng: z.coerce.number().min(-180).max(180),
  zoom: z.coerce.number().int().min(1).max(20),
  w: z.coerce.number().int().min(64).max(640),
  h: z.coerce.number().int().min(64).max(640),
});

/** Estilo oscuro GRAVITI (base #141418, agua #0E0E12, vialidades
 * #2A2A32, etiquetas #8A8A94, POIs de Google ocultos) — para que el
 * mapa del PDF haga juego con el Map ID oscuro de la app. */
const ESTILO_SIN_MAP_ID = [
  "feature:poi|visibility:off",
  "feature:transit|visibility:off",
  "feature:road|element:labels.icon|visibility:off",
  "element:geometry|color:0x141418",
  "feature:water|element:geometry|color:0x0e0e12",
  "feature:road|element:geometry|color:0x2a2a32",
  "element:labels.text.fill|color:0x8a8a94",
  "element:labels.text.stroke|color:0x141418",
];

export async function GET(req: Request) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "No autorizado. Inicia sesión." }, { status: 401 });
  }
  const key = process.env.GOOGLE_MAPS_KEY;
  if (!key) {
    return NextResponse.json({ error: "Falta GOOGLE_MAPS_KEY" }, { status: 503 });
  }
  const parsed = Query.safeParse(
    Object.fromEntries(new URL(req.url).searchParams.entries())
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "Parámetros inválidos" }, { status: 400 });
  }
  const { lat, lng, zoom, w, h } = parsed.data;

  const params = new URLSearchParams({
    center: `${lat.toFixed(6)},${lng.toFixed(6)}`,
    zoom: String(zoom),
    size: `${w}x${h}`,
    scale: "2",
    format: "png",
    language: "es-419",
    region: "MX",
    key,
  });
  const mapId = process.env.NEXT_PUBLIC_GOOGLE_MAP_ID;
  if (mapId) params.set("map_id", mapId);
  else ESTILO_SIN_MAP_ID.forEach((s) => params.append("style", s));

  try {
    const r = await fetch(`https://maps.googleapis.com/maps/api/staticmap?${params}`, {
      cache: "no-store",
    });
    if (!r.ok) {
      console.error("Static Maps falló:", r.status, (await r.text()).slice(0, 200));
      return NextResponse.json(
        { error: `Google Static Maps respondió ${r.status}` },
        { status: 502 }
      );
    }
    // carga de mapa estático al log de gasto (costo según /admin)
    await supabase
      .rpc("registrar_uso_mapa", {
        p_metodo: "mapa_estatico",
        p_contexto: "mapa de PDF (Google Static Maps)",
        p_n: 1,
      })
      .then(
        () => undefined,
        () => undefined
      );
    return new NextResponse(await r.arrayBuffer(), {
      headers: {
        "Content-Type": r.headers.get("content-type") ?? "image/png",
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (e) {
    console.error("Static Maps:", e);
    return NextResponse.json({ error: "No pude pedir el mapa a Google" }, { status: 502 });
  }
}
