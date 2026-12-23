# Reclutamiento: controles de acceso y consumo

El formulario público guarda candidaturas pendientes. No llama a proveedores de IA, correo ni WhatsApp. Una persona autorizada solicita la evaluación desde el panel.

El panel usa Supabase Auth (enlace o código por correo), comprueba el usuario en el servidor y restringe el acceso mediante `RECLU_ALLOWED_EMAILS`. No acepta el antiguo token compartido ni las sesiones de código compartido. El token de sesión vive solo en memoria; al recargar hay que volver a entrar.

## Producción

- `RECLU_AI_ENABLED=false` por defecto. También se requiere `reclu_ai_policy.enabled=true`: las dos condiciones deben cumplirse para evaluar.
- `RECLU_ANTHROPIC_API_KEY` y `RECLU_OPENAI_API_KEY` deben ser secretos específicos del evaluador. La función ignora las claves históricas de `reclu_config`.
- Modelo permitido: `claude-opus-4-8`; máximo de salida 4,000 tokens; sin reintentos automáticos y con tiempo máximo de 90 segundos por llamada.
- Cuotas persistentes iniciales: 10 evaluaciones/día UTC, 100/mes UTC y una simultánea. Los intentos fallidos cuentan. Las cuotas limitan solicitudes, no dólares: mantener además los límites monetarios de Anthropic, por workspace y organización.
- Deduplicación: reserva única por candidato, contenido y modelo, antes de cualquier llamada de pago. Un intento ambiguo o fallido no se repite automáticamente; debe revisarse su registro antes de autorizar otro intento.
- Auditoría: `reclu_ai_jobs` identifica servicio, usuario, candidato y estado; `reclu_ai_calls` registra proveedor, modelo, request ID, tokens y hora UTC. No guarda prompts, claves ni audio.
- CV: 2 MB; audio: 3 MB/archivo; envío completo: 24 MB; máximo 20 preguntas. La lista de preguntas viene del servidor. La interfaz limita cada grabación a dos minutos; el límite de bytes del servidor no valida la duración real.
- `security.sql` es aditivo y conserva los datos existentes. Ejecutarlo antes del backend. Las tablas nuevas no dan acceso a `anon` ni `authenticated`.

## Verificación sin cargos

Node 24: `npm ci && npm test`. Las pruebas usan PostgreSQL local en memoria y proveedores simulados. `deno check supabase-function.ts` verifica tipos sin ejecutar llamadas. `node scripts/secret-scan.mjs` busca patrones conocidos en archivos versionados; complementarlo con secret scanning del proveedor.

No habilitar IA ni levantar límites para probar este cambio. Verificar el acceso real por correo con el titular. Las cuotas no detienen llamadas directas con una clave copiada: para eso se necesita revocación, una clave por aplicación y límites del proveedor.
