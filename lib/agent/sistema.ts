// Carga el system prompt versionado (lib/agent/system.md). El archivo
// viaja con el despliegue gracias a outputFileTracingIncludes
// (next.config.mjs).

import { readFileSync } from "node:fs";
import path from "node:path";

export interface PromptSistema {
  texto: string;
  version: string;
}

let memo: PromptSistema | null = null;

export function cargarPromptSistema(raiz: string = process.cwd()): PromptSistema {
  if (memo) return memo;
  const crudo = readFileSync(path.join(raiz, "lib", "agent", "system.md"), "utf8");
  const version = /<!--\s*version:\s*([0-9.]+)/.exec(crudo)?.[1] ?? "sin-version";
  // los comentarios de cabecera son para el repo, no para el modelo
  const texto = crudo.replace(/<!--[\s\S]*?-->\s*/g, "").trim();
  memo = { texto, version };
  return memo;
}
