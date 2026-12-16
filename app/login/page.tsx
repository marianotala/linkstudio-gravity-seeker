"use client";

// Login GRAVITI: fondo negro con la trama abstracta del brandbook,
// firma principal centrada, tagline (separado de la firma — nunca
// pegado a ella) y "Entrar con Google". El acceso con correo queda
// como respaldo discreto (sin registro público: los usuarios se dan
// de alta desde el dashboard de Supabase).

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { GravitiFirma } from "@/components/GravitiMark";
import TramaAbstracta from "@/components/TramaAbstracta";
import { createClient } from "@/lib/supabase/client";

const SUPABASE_CONFIGURADO =
  Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL) &&
  Boolean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);

export default function LoginPage() {
  const router = useRouter();
  const [conCorreo, setConCorreo] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [entrando, setEntrando] = useState(false);

  // errores que regresan del callback de OAuth (?error=...)
  useEffect(() => {
    const e = new URLSearchParams(window.location.search).get("error");
    if (e) setError(e);
  }, []);

  async function entrarConGoogle() {
    setError("");
    setEntrando(true);
    try {
      const supabase = createClient();
      const { error: authError } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: `${window.location.origin}/auth/callback`,
          queryParams: { prompt: "select_account" },
        },
      });
      if (authError) {
        setError(`No se pudo iniciar con Google: ${authError.message}`);
        setEntrando(false);
      }
      // si no hay error, el navegador redirige a Google
    } catch {
      setError("Error de conexión con Supabase. Intenta de nuevo.");
      setEntrando(false);
    }
  }

  async function entrar(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!email.trim() || !password) {
      setError("Escribe tu correo y tu contraseña");
      return;
    }
    setEntrando(true);
    try {
      const supabase = createClient();
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (authError) {
        setError(
          authError.message === "Invalid login credentials"
            ? "Correo o contraseña incorrectos"
            : `No se pudo iniciar sesión: ${authError.message}`
        );
        return;
      }
      router.push("/");
      router.refresh();
    } catch {
      setError("Error de conexión con Supabase. Intenta de nuevo.");
    } finally {
      setEntrando(false);
    }
  }

  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden bg-fondo px-4">
      <TramaAbstracta opacidad={0.05} />

      <div className="relative flex w-full max-w-sm flex-col items-center">
        <GravitiFirma height={40} />
        {/* tagline: puede ir en el login, nunca pegado a la firma */}
        <p className="mt-10 text-center text-[15px] text-texto-secundario">
          Conectamos intención con visitas.
        </p>

        <div className="mt-10 w-full">
          {!SUPABASE_CONFIGURADO ? (
            <p className="rounded-control border border-error/40 bg-error/10 px-3 py-2 text-xs leading-relaxed text-error">
              Falta configurar NEXT_PUBLIC_SUPABASE_URL y
              NEXT_PUBLIC_SUPABASE_ANON_KEY en las variables de entorno.
            </p>
          ) : (
            <>
              <button
                type="button"
                onClick={entrarConGoogle}
                disabled={entrando}
                className="flex w-full items-center justify-center gap-2.5 rounded-control border border-linea bg-panel px-4 py-3 text-[15px] font-semibold text-texto-primario transition-colors duration-rapida hover:border-violeta disabled:opacity-40"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden>
                  <path
                    fill="#4285F4"
                    d="M23.5 12.27c0-.85-.08-1.67-.22-2.46H12v4.65h6.45a5.52 5.52 0 0 1-2.4 3.62v3h3.87c2.27-2.09 3.58-5.17 3.58-8.81z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 24c3.24 0 5.96-1.07 7.94-2.91l-3.87-3c-1.08.72-2.45 1.14-4.07 1.14-3.13 0-5.78-2.11-6.73-4.96H1.28v3.1A12 12 0 0 0 12 24z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.27 14.27a7.2 7.2 0 0 1 0-4.54v-3.1H1.28a12 12 0 0 0 0 10.74l3.99-3.1z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 4.77c1.76 0 3.35.6 4.6 1.8l3.44-3.44A11.97 11.97 0 0 0 12 0 12 12 0 0 0 1.28 6.63l3.99 3.1C6.22 6.88 8.87 4.77 12 4.77z"
                  />
                </svg>
                {entrando ? "Entrando…" : "Entrar con Google"}
              </button>

              {conCorreo && (
                <form onSubmit={entrar} className="mt-4 space-y-3">
                  <input
                    id="email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="tu@correo.mx"
                    aria-label="Correo"
                    className="campo !py-2.5"
                  />
                  <input
                    id="password"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Contraseña"
                    aria-label="Contraseña"
                    className="campo !py-2.5"
                  />
                  <button
                    type="submit"
                    disabled={entrando}
                    className="btn-primario w-full !py-2.5"
                  >
                    {entrando ? "Entrando…" : "Entrar"}
                  </button>
                </form>
              )}

              {error && (
                <p className="mt-4 text-center text-xs leading-relaxed text-error">
                  {error}
                </p>
              )}

              <button
                type="button"
                onClick={() => setConCorreo((v) => !v)}
                className="mx-auto mt-5 block text-center text-[11px] text-texto-terciario transition-colors duration-rapida hover:text-texto-secundario"
              >
                {conCorreo ? "Ocultar acceso con correo" : "Entrar con correo y contraseña"}
              </button>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
