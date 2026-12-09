// Transporte de SERVIDOR para la orquestación de universos por lotes
// (lib/universos-lotes): resuelve el mismo cuerpo que /api/universos
// llamando los RPC directo, sin HTTP. Lo usan las herramientas del
// agente para correr EXACTAMENTE la maquinaria de la app.

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { GeocercaUniverso } from "@/lib/types";
import { calcularUniversos } from "@/lib/universos";
import type { PostUniversos } from "@/lib/universos-lotes";

export function postUniversosServidor(supabase: SupabaseClient): PostUniversos {
  return (async (body: unknown) => {
    const b = body as {
      geocercas?: GeocercaUniverso[];
      crudo?: boolean;
      techo?: unknown;
    };
    if (b.techo) {
      const { data, error } = await supabase.rpc("techo_universo", { p_bbox: b.techo });
      if (error) throw new Error(`La validación del techo falló: ${error.message}`);
      return { techo: data };
    }
    if (b.crudo) {
      const { data, error } = await supabase.rpc("calcular_universos_crudo", {
        p_geocercas: b.geocercas ?? [],
      });
      if (error) throw new Error(`El lote de universos falló: ${error.message}`);
      return { crudo: data };
    }
    return { universos: await calcularUniversos(supabase, b.geocercas ?? []) };
  }) as PostUniversos;
}
