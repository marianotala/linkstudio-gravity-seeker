# Evaluación del agente de Seeker

- `golden.json`: casos dorados (pregunta, respuesta esperada y verificaciones automáticas). Para agregar uno, copia un caso y cambia `id`, `turnos` y `esperado`.
- `correr.ts`: corre todos los casos contra el agente real y escribe el reporte (`reportes/<fecha>-<modo>.md` y `ULTIMO.md`) con la respuesta, el costo y las confirmaciones pedidas de cada caso.
- `simulador.ts`: herramientas simuladas con datos ficticios y deterministas. Si agregas un caso con otra marca o ciudad, agrega aquí sus datos.
- `mecanica.ts`: prueba sin red y sin costo del sistema que rodea al modelo (confirmación, conjuntos, reconciliación, tope de rondas).

```
npm run agent:mecanica               # sin llaves, segundos
npm run agent:eval                   # modelos reales + herramientas simuladas (requiere ANTHROPIC_API_KEY)
npm run agent:eval -- --caso saludo  # un caso
npm run agent:eval -- --modo real    # herramientas reales: gasta en Google y búsqueda web
```

Verificaciones disponibles en `esperado`: `ruta`, `herramientas_en_orden`, `herramientas_incluye`, `herramientas_excluye`, `herramientas_max`, `confirmaciones_min`, `confirmaciones_max`, `bloques_incluye`, `mapa_puntos_max`, `texto_incluye`, `texto_excluye` (regex) y `costo_max_usd`. Además, todo caso exige que el último mensaje proponga un siguiente paso.
