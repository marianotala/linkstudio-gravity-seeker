import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

/** La Consulta ahora ES la home: los enlaces guardados a /consulta
 * siguen funcionando. */
export default function ConsultaPage() {
  redirect("/");
}
