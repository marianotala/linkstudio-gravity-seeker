// GET /api/agente/config — estado de configuración del agente para el
// Admin: qué llaves de servidor están presentes (nunca sus valores).
// Alimenta el aviso de "configuración faltante" de la fila Agente IA.

import { NextResponse } from "next/server";
import { proveedorBusqueda } from "@/lib/agent/tools/buscar-web";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sesión requerida" }, { status: 401 });
  const { data: perfil } = await supabase
    .from("profiles")
    .select("rol")
    .eq("id", user.id)
    .maybeSingle();
  if ((perfil as { rol?: string } | null)?.rol !== "admin") {
    return NextResponse.json({ error: "Solo administradores" }, { status: 403 });
  }

  return NextResponse.json({
    /** null = búsqueda web sin configurar (SERPER_API_KEY / BRAVE_SEARCH_API_KEY). */
    busqueda_web: proveedorBusqueda(),
    /** false = el agente completo está apagado (ANTHROPIC_API_KEY). */
    anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
    /** false = sin render de páginas JS (BROWSERLESS_API_KEY / SCRAPINGBEE_API_KEY). */
    render_js: Boolean(
      process.env.BROWSERLESS_API_KEY || process.env.BROWSERLESS_URL || process.env.SCRAPINGBEE_API_KEY
    ),
  });
}
