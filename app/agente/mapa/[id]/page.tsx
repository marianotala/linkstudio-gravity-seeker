import { notFound } from "next/navigation";
import MapaAgente from "@/components/MapaAgente";
import { ContenidoMapaSchema } from "@/lib/agent/mapa";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

// Mapa creado por el agente (herramienta render_mapa): se pinta con el
// mismo componente del Planner (Google Maps + deck.gl).
export default async function MapaAgentePage({ params }: { params: { id: string } }) {
  if (!/^[0-9a-f-]{36}$/i.test(params.id)) notFound();
  const supabase = createClient();
  const { data } = await supabase
    .from("agent_mapas")
    .select("titulo, contenido, created_at")
    .eq("id", params.id)
    .maybeSingle();
  const fila = data as { titulo: string; contenido: unknown; created_at: string } | null;
  const contenido = ContenidoMapaSchema.safeParse(fila?.contenido);
  if (!fila || !contenido.success) notFound();
  return <MapaAgente titulo={fila.titulo} contenido={contenido.data} />;
}
