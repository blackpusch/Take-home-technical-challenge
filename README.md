# Ecomfy · Distribución de llamadas en tiempo real

MVP del Reto 2 de la prueba técnica Fullstack de Ecomfy. Cuando un prospecto llama, la llamada suena a la vez en los agentes elegibles, gana el primero que la reclama y los demás reciben el aviso de que ya fue tomada. La garantía de que **solo un agente gana** vive en el backend (PostgreSQL), está cubierta por pruebas automatizadas y se verificó con 500 llamadas concurrentes.

| Documento | Qué contiene |
| --- | --- |
| [docs/DESIGN.md](docs/DESIGN.md) | Ciclo de vida de la llamada, reglas de distribución, garantía de asignación única, desconexiones y marcas de tiempo |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Diagrama de componentes, justificación del stack, manejo de errores, escalabilidad e integración con Twilio o Telnyx |
| [docs/LOAD_TEST.md](docs/LOAD_TEST.md) | Simulación de 500 llamadas concurrentes: método, números y análisis |
| [docs/METRICS.md](docs/METRICS.md) | Cada métrica del panel: cómo se calcula y por qué está |
| Reto 1 (contactabilidad) | Se entrega como PDF adjunto al correo de respuesta, no está en este repositorio |

## Qué está implementado y qué es propuesta

| Requerimiento | Estado |
| --- | --- |
| Gestión de agentes: crear, listar, estado, campañas y productos | Implementado (API REST y panel) |
| Entrada de llamadas simulada como webhook del proveedor, con firma HMAC | Implementado |
| Distribución en tiempo real, aceptar o rechazar, cancelación automática, registro de eventos | Implementado |
| Asignación única garantizada en el backend, con pruebas | Implementado: transacción con `UPDATE` condicional e índices únicos parciales |
| Panel de monitoreo en tiempo real con las métricas mínimas y otras adicionales | Implementado |
| Los 6 escenarios obligatorios | Implementados y probados (ver [Pruebas](#pruebas)) |
| Simulación de 500 llamadas | Implementada: `npm run load-test` |
| Integración con un proveedor real (Twilio, Telnyx) | **Propuesta:** interfaz `TelephonyProvider` lista y diseño del adaptador en [ARCHITECTURE.md](docs/ARCHITECTURE.md#integración-con-un-proveedor-real-twilio-telnyx) |
| Login con usuarios, roles (administrador, supervisor, usuario agente) y permisos editables | Implementado (ver [Usuarios, roles y permisos](#usuarios-roles-y-permisos)) |
| Tiempo de post-llamada, enrutamiento por habilidades o prioridad | **Mejora futura** (ver [Limitaciones](#limitaciones-conocidas)) |

## Ejecutarlo

### Opción A: Docker (un comando)

```bash
docker compose up --build
```

- Panel: http://localhost:8080
- API: http://localhost:3000 (salud en `/health`)

> Verificado con Docker Desktop: `docker compose up --build` levanta la API (con `/health` en `{"db":true,"redis":true}`) y el panel en el puerto 8080, y `docker compose run --rm test` pasa la suite de la API.

### Opción B: local

Requiere Node.js 22, PostgreSQL 16 y Redis 7.

```bash
# 1. Base de datos y Redis (o usa: docker compose up -d postgres redis)
createuser -s ecomfy; psql -c "ALTER USER ecomfy PASSWORD 'ecomfy'"
createdb -O ecomfy ecomfy; createdb -O ecomfy ecomfy_test
redis-server --daemonize yes

# 2. Dependencias y configuración
npm install
cp .env.example apps/api/.env        # los valores por defecto sirven para local

# 3. Backend (aplica migraciones al arrancar) y panel
npm run dev
```

- Panel: http://localhost:5173
- API: http://localhost:3000

### Entrar

Abre el panel y entra con el administrador inicial: **admin@ecomfy.local** / **admin-dev-1234** (se definen con `ADMIN_EMAIL` y `ADMIN_PASSWORD`). Cambia la contraseña en *Mi cuenta* (clic en tu nombre, arriba a la derecha).

### Demo en 2 minutos (la que sirve para la defensa)

1. **Simulador** → *Crear 3 agentes de ejemplo*.
2. **Consolas demo** → *Abrir todas* y pon a los tres en *Disponible*.
3. **Simulador** → *Simular llamada*. La llamada suena en las tres consolas.
4. **Consolas demo** → *Aceptar en todas a la vez*. Una consola gana y las otras dos muestran "Otro agente la tomó primero".
5. **Monitoreo**: la llamada pasa a *En curso*, con el agente ganador, los tiempos y el registro de eventos. Abajo de los indicadores se lee "Asignación única verificada".
6. Otras pruebas desde el panel:
   - *Enviar cada webhook dos veces* (escenario 5): crea una sola llamada.
   - Simular 10 llamadas con 3 agentes: entran en cola y se reparten.
   - *Colgar como prospecto* en una llamada que está sonando: queda abandonada.
   - Cerrar una consola con una oferta pendiente (escenario 3): la oferta se pierde y la llamada sigue sonando en los demás.

### Usuarios, roles y permisos

En **Usuarios y roles** (solo el administrador) se crean usuarios con correo y contraseña y se les asigna un rol:

| Rol | Qué ve por defecto |
| --- | --- |
| **Administrador** | Todo. No se puede editar. |
| **Supervisor** | Monitoreo y Simulador. |
| **Usuario (agente)** | *Mi consola*: atiende llamadas como el agente vinculado a su usuario. |

**Cómo se conecta un agente:** el administrador crea un usuario con rol *Usuario (agente)* y le vincula un agente (uno existente o uno nuevo con sus campañas y productos). El agente abre el panel, entra con su correo y contraseña, va a *Mi consola* y se pone en *Disponible*.

Los permisos del supervisor y del agente se editan en la matriz *Permisos por rol*, y aplican al instante. *Gestionar usuarios* y *cambiar permisos* son solo del administrador, porque equivalen a poder darse cualquier otro permiso. Desactivar a un usuario, o cambiarle el rol, el agente o la contraseña, cierra sus sesiones y sus conexiones en tiempo real en el acto.

## Pruebas

```bash
npm test                          # local: pruebas del panel y de la API; requiere PostgreSQL y Redis (paso 1 de la opción B)
docker compose run --rm test      # con Docker, sin instalar nada: solo las pruebas de la API
```

Las pruebas corren contra PostgreSQL y Redis **reales**, porque lo que hay que demostrar es el comportamiento concurrente de la base de datos. La suite de la API (72 pruebas) tarda entre 1 y 2 minutos según la máquina; la del panel (10 pruebas, sin base de datos) tarda unos segundos y se puede correr sola con `npm test -w apps/web`. Ninguna prueba depende de umbrales de tiempo absolutos: con la máquina cargada siguen dando el mismo resultado.

| Escenario del enunciado | Archivo | Qué demuestra |
| --- | --- | --- |
| 1. Dos o más agentes aceptan a la vez | `concurrency.test.ts` | Tres agentes por WebSocket, 30 repeticiones: siempre un ganador y dos "ya fue tomada". Diez reclamos simultáneos por REST: uno gana. Un agente no puede ganar dos llamadas. Los índices únicos rechazan un segundo ganador aunque el código fallara. |
| 2. Alta concurrencia | `load.test.ts` y `scripts/load-test.ts` | 100 webhooks simultáneos con 20 agentes compitiendo: todas atendidas, ninguna asignada dos veces. La versión de 500 llamadas está en [LOAD_TEST.md](docs/LOAD_TEST.md). |
| 3. Desconexión de un agente | `disconnect.test.ts` | Antes de aceptar: su oferta se pierde y otro la toma. Después de aceptar: la llamada sigue suya y la recupera al reconectarse. Período de gracia antes de pasar a desconectado. |
| 4. Latencia | `latency.test.ts` | Se mide por agente cuánto tardó en llegarle la oferta; el más lento pierde frente al más rápido y queda registrado. |
| 5. Webhooks duplicados | `webhooks.test.ts` | Mismo evento 2 y 10 veces a la vez: una sola llamada. Reintento con otro ID de evento: no duplica. Evento que llega antes que su llamada: 503 y se procesa en el reintento. Firma inválida: 401. |
| 6. Ningún agente disponible | `no-agents.test.ts` | La llamada espera en cola, suena cuando aparece un agente elegible, respeta el orden de llegada y se cierra al vencer la espera. |
| Ciclo de vida completo | `lifecycle.test.ts` | Timbre vencido, prospecto que cuelga mientras suena, cruce entre aceptar y colgar, rechazos, fallo del proveedor, recuperación tras reinicio. |

### Simulación de 500 llamadas

```bash
npm run dev                                       # en una terminal
npm run load-test -- --calls 500 --agents 100     # en otra
```

Resultados medidos: 500 de 500 llamadas completadas, **0 asignaciones duplicadas**, el servidor procesa cada webhook en 40 ms (p50). Detalle y análisis en [docs/LOAD_TEST.md](docs/LOAD_TEST.md).

## Stack y justificación

| Pieza | Tecnología | Por qué |
| --- | --- | --- |
| Backend | Node.js 22, TypeScript, Fastify 5 | Un solo lenguaje con el frontend; Node sostiene muchas conexiones abiertas con poca memoria |
| Tiempo real | Socket.IO con adaptador de Redis | Salas por agente, confirmaciones (acks), reconexión y varias instancias, ya resueltos |
| Base relacional | PostgreSQL 16 | Fuente de verdad. Transacciones y `UPDATE` condicionales sostienen la asignación única |
| Base no relacional | Redis 7 | Presencia de agentes con expiración y pub/sub entre instancias |
| Validación | Zod | Valida configuración, webhooks y payloads de socket en un solo lugar |
| Frontend | React 19, Vite | Panel en tiempo real con build estático |
| Pruebas | Vitest | Rápido, con TypeScript nativo; corre contra servicios reales |

La comparación con las alternativas está en [ARCHITECTURE.md](docs/ARCHITECTURE.md#stack).

## Estructura

```
apps/api/
  src/domain/engine.ts         motor de distribución: toda transición de estado
  src/domain/queries.ts        consultas del panel, métricas e integridad
  src/realtime/gateway.ts      Socket.IO: autenticación, salas, presencia
  src/http/routes.ts           REST, webhooks y simulador
  src/telephony/               interfaz del proveedor y proveedor simulado
  src/infra/redis.ts           presencia de agentes
  migrations/001_init.sql      esquema, índices únicos de seguridad
  test/                        pruebas de los 6 escenarios y de las carreras corregidas
  scripts/load-test.ts         simulación de 500 llamadas
apps/web/src/                  panel de monitoreo, consolas de agentes, simulador
docs/                          diseño, arquitectura, métricas, carga
```

## API

El panel se autentica con la cookie de sesión del login. Cada ruta exige un permiso; la cabecera `x-api-key` sigue sirviendo para integraciones y scripts (tiene todos los permisos). Las acciones de agente aceptan `Authorization: Bearer <token del agente>` o la sesión del usuario vinculado al agente: la identidad sale de ahí, nunca del cuerpo de la petición.

| Método y ruta | Permiso | Uso |
| --- | --- | --- |
| `POST /webhooks/:provider` | Firma HMAC (`x-ecomfy-signature`) | Eventos del proveedor: `call.incoming`, `call.hangup`, `call.bridged`, `call.bridge_failed` |
| `POST /api/auth/login`, `/logout`; `GET /api/auth/me`; `POST /api/auth/password` | Público / sesión | Entrar (10 intentos por minuto), salir, quién soy y mis permisos, cambiar mi contraseña |
| `GET /api/users`, `POST /api/users`, `PATCH /api/users/:id` | `users:manage` | Usuarios: crear, editar rol, agente, contraseña, activar o desactivar |
| `GET /api/roles`, `PUT /api/roles/:role/permissions` | `users:manage` / `roles:manage` | Matriz de permisos por rol |
| `GET /api/agents` | `monitor:view`, `consoles:any` o `users:manage` | Agentes con estadísticas |
| `POST /api/agents`, `PATCH /api/agents/:id` | `agents:manage` | Crear (devuelve el token una sola vez), editar o cambiar estado |
| `PUT /api/agents/samples/:key` | `agents:manage` | Crear un agente de ejemplo; repetir la petición con la misma clave devuelve el mismo agente |
| `POST /api/agents/:id/token` | `consoles:any` | Token para abrir la consola demo (invalida el anterior; rechazado si el agente tiene usuario) |
| `GET /api/calls`, `GET /api/calls/:id`, `GET /api/metrics`, `GET /api/integrity`, `GET /api/events` | `monitor:view` | Llamadas, indicadores, invariantes y eventos |
| `POST /api/simulator/calls`, `POST /api/simulator/calls/:id/hangup` | `simulator:use` | Simular llamadas entrantes y que el prospecto cuelga |
| `POST /api/calls/:id/claim`, `/reject`, `/hangup`; `PATCH /api/me/status` | Agente (token o `console:own`) | Equivalentes REST de los eventos de socket |

Eventos de socket del agente: `call.claim`, `call.reject`, `call.hangup`, `agent.status` y `agent.sync`, con ack, y `offer.delivered`, sin ack. El servidor emite `agent.sync`, `call.offer`, `call.withdrawn`, `call.updated` y `agent.updated`. El panel recibe `call.updated`, `agent.updated`, `event` y `metrics`.

## Variables de entorno

Todas están en [.env.example](.env.example) con su explicación. Las que importan:

| Variable | Por defecto | Para qué |
| --- | --- | --- |
| `DATABASE_URL`, `REDIS_URL` | local | Conexiones |
| `ADMIN_API_KEY`, `WEBHOOK_SECRET` | valores de desarrollo | **Cambiar en producción** (con `NODE_ENV=production` la API no arranca con ellos, salvo `ALLOW_DEV_DEFAULTS=true`) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | `admin@ecomfy.local`, `admin-dev-1234` | Primer administrador, creado si no hay usuarios. **Cambiar en producción** (con `NODE_ENV=production` la API tampoco arranca con la contraseña por defecto) |
| `SESSION_TTL_HOURS`, `COOKIE_SECURE` | 12, `false` | Duración de la sesión; `true` cuando el panel va por HTTPS |
| `RING_TIMEOUT_MS` | 20000 | Cuánto suena una llamada antes de darse por no contestada |
| `QUEUE_TIMEOUT_MS` | 60000 | Espera máxima en cola sin agentes |
| `AGENT_GRACE_MS` | 15000 | Tiempo para reconectarse antes de pasar a desconectado |
| `DISPATCH_CONCURRENCY` | 8 | Tareas de distribución simultáneas en segundo plano: despachos de llamadas nuevas y redistribución tras reclamos, rechazos, colgados y cambios de estado (menor que `DATABASE_POOL_SIZE`) |

## Seguridad

- Webhooks firmados con HMAC-SHA256 y comparación en tiempo constante.
- Login con contraseñas en scrypt, sesión en cookie `HttpOnly` y `SameSite=Strict` (solo se guarda el hash del token), límite de intentos y respuesta idéntica exista o no el correo.
- Permisos por rol verificados en cada ruta y en cada conexión de socket; revocación inmediata de sesiones y sockets, y corte periódico de las sesiones vencidas.
- El WebSocket valida el `Origin` contra `CORS_ORIGIN`.
- Tokens de agente aleatorios de 192 bits; solo se guarda su hash SHA-256.
- La identidad del agente sale del token: nadie puede reclamar en nombre de otro.
- Validación de toda entrada con Zod, límite de tamaño del cuerpo (64 KB), cabeceras de seguridad (helmet), límite de peticiones y CORS restringido.
- Consultas siempre parametrizadas.

## Limitaciones conocidas

- **Sin recuperación de contraseña por correo:** un administrador la restablece desde *Usuarios y roles*.
- **Sin borrar usuarios:** se desactivan (conserva el historial de quién hizo qué).
- **Abrir la consola de un agente emite un token nuevo** e invalida el anterior: un mismo agente no puede tener dos consolas con tokens distintos a la vez.
- **Sin tiempo de post-llamada:** el agente queda disponible apenas cuelga.
- **Sin prioridad ni habilidades:** la elegibilidad es campaña más producto, y gana el primero.
- **Notificaciones sin entrega garantizada** si una instancia muere justo después de confirmar una transacción. El estado en la base es correcto y el panel se resincroniza al reconectar. Más detalle en [ARCHITECTURE.md](docs/ARCHITECTURE.md#limitaciones-de-esta-arquitectura).
- **Métricas recalculadas por consulta** sobre la última hora; con volumen real convendría tener agregados por minuto.

## Para llevarlo a producción

1. SSO (Google Workspace u Okta) y MFA para el panel, y recuperación de contraseña por correo.
2. Adaptador de Twilio o Telnyx, y tabla de números para asignar campaña y producto según el número marcado.
3. Outbox transaccional para las notificaciones y una cola compartida (BullMQ o SQS) para el despacho.
4. PgBouncer, réplicas de lectura para el panel y particionado de `call_events`.
5. Observabilidad: métricas en Prometheus, trazas con OpenTelemetry y alertas sobre espera en cola, p95 de asignación e integridad.
6. Tiempo de post-llamada configurable, prioridad por campaña y límites de capacidad por agente o por comprador.
7. Sumar al CI actual una simulación de carga reducida en cada pull request, que falle si `/api/integrity` detecta una asignación duplicada.

## Herramientas utilizadas

Usé Claude (Anthropic) como asistente de programación para escribir código, pruebas y documentación a partir de mis decisiones de diseño, y para investigar las alternativas técnicas. Cada decisión de arquitectura, cada cambio surgido de las pruebas de carga y el código entregado los revisé y puedo explicarlos y defenderlos.
