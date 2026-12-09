import { NextResponse } from "next/server";
import { ejecutarBusqueda } from "@/lib/busqueda-servidor";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// El modo CP puede paginar searchText sobre varios códigos postales
// en una sola llamada: hasta 60 s en Vercel.
export const maxDuration = 60;

// La lógica vive en lib/busqueda-servidor.ts (la comparten esta ruta
// y las herramientas del agente). Aquí solo: sesión + JSON de entrada.
export async function POST(req: Request) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json(
      { error: "No autorizado. Inicia sesión." },
      { status: 401 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "El body no es JSON válido" }, { status: 400 });
  }

  const r = await ejecutarBusqueda(supabase, body);
  return NextResponse.json(r.json, { status: r.status });
}
