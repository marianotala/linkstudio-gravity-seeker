import { redirect } from "next/navigation";
import ConsultaView from "@/components/ConsultaView";
import { createClient } from "@/lib/supabase/server";
import type { PerfilUsuario } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * LA IA ES LA HOME: "/" es la Consulta (el agente de Seeker) a
 * pantalla completa. Los links legados que reabrían una búsqueda o un
 * censo (?cargar / ?duplicar / ?censo) siguen funcionando: van al
 * buscador completo de la sección Puntos de interés del plan personal
 * de Exploración (creado automático), con los mismos parámetros —
 * nada se pierde. /planes, /censos, /ooh y /admin siguen igual.
 */
export default async function Home({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    redirect("/login");
  }

  const legados = ["cargar", "duplicar", "censo"].filter(
    (k) => typeof searchParams[k] === "string" && searchParams[k] !== ""
  );
  if (legados.length === 0) {
    const { data } = await supabase
      .from("profiles")
      .select("id, email, nombre, rol")
      .eq("id", user.id)
      .single();
    const perfil: PerfilUsuario = (data as PerfilUsuario | null) ?? {
      id: user.id,
      email: user.email ?? "",
      nombre: null,
      rol: "vendedor",
    };
    // saludo: si el perfil no trae nombre, usamos el de Google OAuth
    // (given_name / name del user_metadata); el último respaldo —
    // prefijo del correo — lo pone el cliente.
    if (!perfil.nombre) {
      const meta = user.user_metadata as Record<string, unknown> | undefined;
      const deGoogle = [meta?.given_name, meta?.name, meta?.full_name].find(
        (v): v is string => typeof v === "string" && v.trim() !== ""
      );
      if (deGoogle) perfil.nombre = deGoogle;
    }
    return <ConsultaView usuario={perfil} />;
  }

  // plan personal de exploración (uno por usuario, tipo 'exploracion')
  const { data: existente } = await supabase
    .from("projects")
    .select("id")
    .eq("creado_por", user.id)
    .eq("tipo", "exploracion")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  let planId = (existente?.id as string | undefined) ?? null;
  if (!planId) {
    const { data: nuevo } = await supabase
      .from("projects")
      .insert({
        nombre_cliente: "Exploración",
        titulo: "Búsquedas libres — tu espacio personal",
        creado_por: user.id,
        tipo: "exploracion",
      })
      .select("id")
      .single();
    planId = (nuevo?.id as string | undefined) ?? null;
  }
  if (!planId) {
    redirect("/planes");
  }

  const qs = new URLSearchParams();
  for (const k of legados) {
    qs.set(k, searchParams[k] as string);
  }
  if (searchParams.actualizar === "1") {
    qs.set("actualizar", "1");
  }
  // el buscador completo con contexto del plan (rol poi_propio) lee
  // estos parámetros y reabre la búsqueda/censo tal cual
  redirect(`/planner/${planId}/levantar/poi_propio?${qs.toString()}`);
}
