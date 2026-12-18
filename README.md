# CodeScribe AI — Backend Service (`CodeScribeAI-back`)

> **Microservicio Backend y Orquestador de Tareas desarrollado con NestJS 12, TypeScript, BullMQ, Redis y MongoDB.**

---

## 🚀 Descripción del Proyecto

El **Backend de CodeScribe AI** gestiona el ciclo de vida completo de análisis, autenticación, persistencia y exportación de documentación técnica:
- **Autenticación Segura y Modo Demo:** Flujo OAuth 2.0 con GitHub protegido contra CSRF (`state` en Redis + cookie `HttpOnly; SameSite=Lax`) mediante canje atómico (`GETDEL`) de código efímero de un solo uso (32 bytes, TTL 60 s en Redis) para evitar exposición de JWT en la URL. El endpoint `POST /api/auth/demo` permanece deshabilitado por defecto (`DEMO_ENABLED=false`) para priorizar el demo estático curado sin consumo de cuota.
- **Cifrado Simétrico Autenticado (AES-256-GCM):** Almacenamiento seguro de tokens personales de GitHub y Notion en base de datos (`select: false`), con validación estricta de clave de 32 bytes y soporte retrocompatible para descifrado de registros antiguos.
- **Encolamiento Asíncrono con BullMQ y Redis:** Procesamiento resiliente en segundo plano (`concurrency: 3`) con reintentos selectivos (sin reintentar errores `4xx`), idempotencia de jobs activos, kill-switch (`PAUSE_ANALYSES` / `ops:pause_analyses`) y topes operativos diarios/mensuales fail-closed en producción.
- **Streaming en Tiempo Real con Server-Sent Events (SSE):** Emisión continua de progreso en porcentaje y etapas (`conectando`, `leyendo_repositorio`, `generando_documentacion`, `guardando`, `completado`), con cabeceras `X-Accel-Buffering: no` y `Cache-Control: no-cache`, y autorización estricta por token JWT en cabecera `Authorization: Bearer <token>`.
- **Integración Nativa con Notion (Opcional):** Flujo OAuth público protegido con `state` opaco en Redis (TTL 600 s) donde los tokens de Notion residen exclusivamente en el backend; en producción solo se exige si `NOTION_ENABLED=true` o si se configuran claves parciales.
- **Protección, Observabilidad y Rate Limiting:** Guard global `ThrottlerGuard` activo, trazabilidad `X-Request-Id`, endpoints `/api/health`, `/api/ready` y `/api/ops/summary`, y validación estricta de secretos en arranque de producción sin exponer valores sensibles en logs.

---

## 🛠️ Stack Tecnológico

- **Framework:** [NestJS](https://nestjs.com/) v12.0
- **Runtime:** Node.js (v24) con TypeScript
- **Base de Datos NoSQL:** MongoDB 7.0 + Mongoose 9.10
- **Cola de Mensajes & Caché:** Redis 7.0 + BullMQ 6.3 + ioredis 6.0
- **Seguridad & Autenticación:** Passport.js (`passport-github2`, `passport-jwt`), Helmet, `@nestjs/throttler`, cifrado nativo autenticado (AES-256-GCM)
- **Integración Externa:** `@notionhq/client`, `@tryfabric/martian`
- **Pruebas y Calidad:** Vitest 5, Oxlint

---

## ⚙️ Variables de Entorno

| Variable | Tipo / Valor | Obligatoria en Prod | Descripción |
|---|---|:---:|---|
| `PORT` | `3001` | No | Puerto de escucha HTTP del backend (default: `3001`). |
| `NODE_ENV` | `production` / `development` | **Sí** | Entorno de ejecución (habilita validaciones estrictas de secretos). |
| `FRONTEND_URL` | URL (ej: `https://codescribe.ejemplo.com`) | **Sí** | URL base del cliente para CORS, redirección OAuth y cookies. |
| `MONGODB_URI` | Cadena de conexión Mongo | **Sí** | URI de conexión a MongoDB (ej: `mongodb://mongo:27017/codescribe`). |
| `REDIS_HOST` | Hostname (ej: `redis`) | **Sí** | Host del servidor Redis para BullMQ y códigos de intercambio. |
| `REDIS_PORT` | `6379` | No | Puerto de Redis (default: `6379`). |
| `REDIS_PASSWORD` | String secreto | No | Contraseña de autenticación de Redis (recomendada en producción). |
| `AI_SERVICE_URL` | URL interna (ej: `http://ai-service:8000`) | **Sí** | URL del microservicio de IA (comunicación interna). |
| `AI_SERVICE_SECRET` | String (>= 16 caracteres) | **Sí** | Clave compartida para `X-Internal-Secret` (AI Service y `/api/ops/summary`). |
| `JWT_SECRET` | String (>= 32 caracteres) | **Sí** | Clave secreta para firmar y verificar tokens JWT. |
| `JWT_EXPIRES_IN` | `7d` | No | Tiempo de expiración de tokens JWT de sesión (default: `7d`). |
| `GITHUB_CLIENT_ID` | String | **Sí** | Client ID de la GitHub OAuth App de producción. |
| `GITHUB_CLIENT_SECRET` | String secreto | **Sí** | Client Secret de la GitHub OAuth App de producción. |
| `GITHUB_CALLBACK_URL` | URL | **Sí** | URL de callback registrada en GitHub (ej: `https://api.../api/auth/github/callback`). |
| `GITHUB_TOKEN_ENCRYPTION_KEY` | String (exactamente 32 bytes) | **Sí** | Clave criptográfica para cifrado AES-256-GCM de tokens de GitHub. |
| `NOTION_ENABLED` | `true` / `false` | No | Habilita validación obligatoria de credenciales Notion en producción (default: `false`). |
| `NOTION_CLIENT_ID` | UUID / String | Si `NOTION_ENABLED=true` | Client ID de la integración pública OAuth de Notion. |
| `NOTION_CLIENT_SECRET` | String secreto | Si `NOTION_ENABLED=true` | Client Secret de la integración pública OAuth de Notion. |
| `NOTION_REDIRECT_URI` | URL | Si `NOTION_ENABLED=true` | Redirect URI autorizada en Notion (default dev: `http://localhost:5173/auth/notion/callback`). |
| `PAUSE_ANALYSES` | `true` / `false` | No | Kill-switch de análisis (`503 SERVICE_PAUSED`, default: `false`). |
| `DEMO_ENABLED` | `true` / `false` | No | Habilita `POST /api/auth/demo` (default: `false`, retorna `403 DEMO_DISABLED`). |
| `MAX_DAILY_GLOBAL_ANALYSES` | `40` | No | Tope global diario de análisis (default: `40`). |
| `MAX_DAILY_USD_CAP` | `2.0` | No | Tope diario estimado en USD (default: `2.0`). |
| `MAX_MONTHLY_USD_CAP` | `20.0` | No | Tope mensual estimado en USD (default: `20.0`). |
| `ESTIMATED_COST_PER_ANALYSIS_USD` | `0.05` | No | Costo estimado por análisis en USD (default: `0.05`). |
| `THROTTLE_TTL` | Segundos (`60`) | No | Ventana de tiempo para el limitador de peticiones (default: `60`). |
| `THROTTLE_LIMIT` | Número (`100`) | No | Máximo de peticiones por IP en la ventana TTL (default: `100`). |

---

## 📡 Endpoints de la API (`/api`)

Todos los endpoints exponen el prefijo `/api`:

| Verbo | Ruta | Auth | Descripción |
|---|---|:---:|---|
| `GET` | `/api/health` | Pública | Chequeo de liveness del servicio y conectividad activa con MongoDB. |
| `GET` | `/api/ready` | Pública | Chequeo de readiness (`503` si MongoDB o Redis no responden). |
| `GET` | `/api/ops/summary` | `X-Internal-Secret` | Resumen operativo de salud, conteos diarios/mensuales y cola BullMQ. |
| `POST` | `/api/auth/demo` | Pública | Genera una sesión demo efímera si `DEMO_ENABLED=true` (`403 DEMO_DISABLED` por defecto). |
| `GET` | `/api/auth/github` | Pública | Inicia el flujo de autenticación con GitHub OAuth 2.0 con protección CSRF. |
| `GET` | `/api/auth/github/callback` | Pública | Callback de GitHub. Valida `state`, guarda código de un solo uso en Redis y redirige al front. |
| `POST` | `/api/auth/exchange` | Pública (Throttle) | Canjea atómicamente (`getDel`) el código de un solo uso por `{ token, user }`. |
| `GET` | `/api/auth/me` | JWT | Retorna el perfil y cuotas del usuario autenticado actual. |
| `POST` | `/api/jobs` | JWT | Encola un nuevo análisis `{ repoUrl }` con idempotencia, kill-switch y topes globales. |
| `GET` | `/api/jobs/:id` | JWT | Consulta el estado, progreso y errores tipificados del job (valida propiedad). |
| `GET` | `/api/jobs/:id/stream` | JWT | Stream de Server-Sent Events (SSE) con progreso y etapas en tiempo real. |
| `GET` | `/api/documentation` | JWT | Lista las documentaciones pertenecientes al usuario en sesión. |
| `GET` | `/api/documentation/:id` | JWT | Retorna el contenido de la documentación técnica y metadatos de alcance. |
| `DELETE` | `/api/documentation/:id` | JWT | Elimina permanentemente una documentación y libera cuota de `analysisCount`. |
| `GET` | `/api/integrations/notion/auth-url` | JWT | Genera la URL de autorización OAuth de Notion con `state` opaco en Redis. |
| `POST` | `/api/integrations/notion/callback` | JWT | Valida `state` atómicamente, canjea código de Notion y guarda token cifrado. |
| `GET` | `/api/integrations/notion/status` | JWT | Informa si el usuario tiene conectado un espacio de Notion `{ connected, workspaceName }`. |
| `GET` | `/api/integrations/notion/pages` | JWT | Lista las páginas de Notion compartidas con la integración. |
| `DELETE` | `/api/integrations/notion` | JWT | Desvincula y elimina las credenciales almacenadas de Notion. |
| `POST` | `/api/export/notion` | JWT | Exporta una documentación como página estructurada en Notion. |
| `GET` | `/api/users/me` | JWT | Consulta la información detallada del perfil y conteo de análisis. |
| `DELETE` | `/api/users/me` | JWT | Elimina en cascada la cuenta, documentaciones, jobs, repositorios y cola BullMQ. |

---

## 🔍 Alcance y Limitaciones

- **Tamaño de Repositorio:** El microservicio analiza hasta **20 archivos prioritarios** con un límite de **6.000 caracteres por archivo** y un paquete total máximo de **80.000 caracteres**. Los repositorios extensos se documentan de forma condensada y se señala el indicador `truncated: true`.
- **Modo Demo:** Los usuarios en modo demo cuentan con un límite estricto de **2 análisis** y sus datos expiran automáticamente tras 24 horas. La exportación a Notion se encuentra restringida para sesiones demo.
- **Límites de Notion:** La exportación a Notion pagina automáticamente los bloques en lotes de hasta 100 elementos y subdivide párrafos de más de 2.000 caracteres para asegurar total conformidad con la API oficial de Notion.

---

## 🚀 Puesta en Marcha Local

### 1. Iniciar Base de Datos y Redis
```bash
docker compose up -d mongo redis
```

### 2. Instalar Dependencias
```bash
npm install
```

### 3. Ejecutar en Modo Desarrollo
```bash
npm run start:dev
```
La API estará disponible en `http://localhost:3001/api`.

---

## 🧪 Pruebas y Calidad de Código

```bash
# Pruebas unitarias y de integración
npm test

# Linter rápido con Oxlint
npm run lint

# Compilación de producción
npm run build
```

## Consistencia de análisis

Cada usuario reserva un cupo por trabajo activo o documento conservado. La primera admisión reconstruye las reservas de las cuentas existentes. Las siguientes admisiones corrigen diferencias tras interrupciones. El backend crea el índice único parcial de repositorios activos al arrancar. Para actualizar, conviene drenar los workers antiguos antes de iniciar los nuevos, ya que la versión anterior incrementa el contador al terminar.

El recuperador se ejecuta al arrancar y cada minuto. Revisa trabajos vencidos, admisiones pendientes de envío sin cambios durante un minuto y trabajos sin cambios durante diez minutos. El proceso respeta los que siguen en BullMQ, completa los que ya tienen documento y vuelve a encolar los admitidos que perdieron su entrada. Una admisión incompleta pasa a error. Redis debe permitir scripts Lua en una instancia independiente. Los límites operativos siguen basados en estimaciones.

### Prueba de concurrencia local

Desde el backend, con Docker y los puertos 37129 y 37130 libres, usar instancias descartables. La prueba escribe contadores operativos en Redis. No apuntar estos puertos a servicios compartidos.

```powershell
npm.cmd run build
docker run -d --rm --name codescribe-f1-mongo -p 127.0.0.1:37129:27017 mongo:7.0
docker run -d --rm --name codescribe-f1-redis -p 127.0.0.1:37130:6379 redis:7-alpine
node --test test/consistency.integration.cjs
docker stop codescribe-f1-mongo codescribe-f1-redis
```

## Consumo de IA

Desplegar primero el motor y luego el backend. Los trabajos nuevos tienen un plazo de seis minutos desde la creación, incluida la cola. El motor aplica además su propio límite de tiempo. BullMQ permite un segundo envío tras 30 segundos si el motor responde AI_BUSY y queda tiempo suficiente. Las respuestas ambiguas no provocan una segunda generación automática.

El endpoint autenticado GET /api/users/me/usage agrega los trabajos enviados desde la incorporación de estas métricas. Devuelve analyses, calls, inputTokens, outputTokens, totalTokens e incomplete. Los campos used y limit indican los cupos ocupados y el límite de la cuenta. Un límite null indica que el plan no tiene tope individual. Borrar un documento libera el cupo de almacenamiento y conserva el historial de consumo del trabajo. Los trabajos de demostración caducan con la sesión.

GET /api/jobs/active devuelve los trabajos activos del usuario autenticado. POST /api/jobs/:id/cancel cambia el estado de queued a cancelled únicamente si el trabajo pertenece a esa cuenta y sigue en espera. Las cancelaciones repetidas son idempotentes. Devuelve 409 cuando el trabajo ya se inició y 404 si el identificador no corresponde a un trabajo de la cuenta. El recuperador reintenta la liberación del cupo y la limpieza de la cola tras una interrupción.

Redis reserva solicitudes y tokens al admitir un trabajo. Después se ajustan los contadores del día original con las llamadas y los tokens informados. Si falta el total de alguna llamada se conserva como mínimo la estimación. Si Redis falla, la conciliación pendiente se vuelve a intentar cada minuto. La reserva vence a las 24 horas. El ajuste se hace después del consumo, por lo que varias llamadas en curso pueden exceder los límites. Los topes monetarios siguen usando el coste estimado por análisis.

Se devuelve el trabajo anterior sin consumir otro cupo solo cuando el motor confirma el SHA público actual y el documento sigue existiendo para el mismo usuario y repositorio. Si no se confirma la revisión, se sigue el proceso normal. Un cambio de modelo o plantilla no invalida por sí solo los resultados anteriores.
