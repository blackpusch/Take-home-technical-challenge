# Ecomfy · Distribución de llamadas en tiempo real

MVP del Reto 2 de la prueba técnica Fullstack de Ecomfy. Cuando un prospecto llama, la llamada suena a la vez en los agentes elegibles, gana el primero que la reclama y los demás reciben el aviso de que ya fue tomada. La garantía de que **solo un agente gana** vive en el backend (PostgreSQL), está cubierta por pruebas automatizadas y se verificó con 500 llamadas concurrentes.

| Documento | Qué contiene |
| --- | --- |
| [docs/DESIGN.md](docs/DESIGN.md) | Ciclo de vida de la llamada, reglas de distribución, garantía de asignación única, desconexiones y marcas de tiempo |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Diagrama de componentes, justificación del stack, manejo de errores, escalabilidad e integración con Twilio o Telnyx |
| [docs/LOAD_TEST.md](docs/LOAD_TEST.md) | Simulación de 500 llamadas concurrentes: método, números y análisis |
| [docs/METRICS.md](docs/METRICS.md) | Cada métrica del panel: cómo se calcula y por qué está |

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
| Login de usuarios, tiempo de post-llamada, enrutamiento por habilidades o prioridad | **Mejora futura** (ver [Limitaciones](#limitaciones-conocidas)) |

## Ejecutarlo

### Opción A: Docker (un comando)

```bash
docker compose up --build
```

- Panel: http://localhost:8080
- API: http://localhost:3000 (salud en `/health`)

> Verificado con Docker Desktop: `docker compose up --build` levanta la API (con `/health` en `{"db":true,"redis":true}`) y el panel en el puerto 8080, y `docker compose run --rm test` pasa la suite completa.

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

### Demo en 2 minutos (la que sirve para la defensa)

1. **Simulador** → *Crear 3 agentes de ejemplo*.
2. **Agentes** → *Abrir todas* y pon a los tres en *Disponible*.
3. **Simulador** → *Simular llamada*. La llamada suena en las tres consolas.
4. **Agentes** → *Aceptar en todas a la vez*. Una consola gana y las otras dos muestran "Otro agente la tomó primero".
5. **Monitoreo**: la llamada pasa a *En curso*, con el agente ganador, los tiempos y el registro de eventos. Abajo de los indicadores se lee "Asignación única verificada".
6. Otras pruebas desde el panel:
   - *Enviar cada webhook dos veces* (escenario 5): crea una sola llamada.
   - Simular 10 llamadas con 3 agentes: entran en cola y se reparten.
   - *Colgar como prospecto* en una llamada que está sonando: queda abandonada.
   - Cerrar una consola con una oferta pendiente (escenario 3): la oferta se pierde y la llamada sigue sonando en los demás.

## Pruebas

```bash
npm test                          # local: requiere PostgreSQL y Redis (paso 1 de la opción B)
docker compose run --rm test      # o con Docker, sin instalar nada
```

Son 34 pruebas que corren contra PostgreSQL y Redis **reales**, porque lo que hay que demostrar es el comportamiento concurrente de la base de datos. La suite completa tarda entre 15 y 45 segundos según la máquina y pasó 40 de 40 corridas seguidas sin fallos. Ninguna prueba depende de umbrales de tiempo absolutos: con la máquina cargada siguen dando el mismo resultado.

| Escenario del enunciado | Archivo | Qué demuestra |
| --- | --- | --- |
| 1. Dos o más agentes aceptan a la vez | `concurrency.test.ts` | Tres agentes por WebSocket, 30 repeticiones: siempre un ganador y dos "ya fue tomada". Diez reclamos simultáneos por REST: uno gana. Un agente no puede ganar dos llamadas. Los índices únicos rechazan un segundo ganador aunque el código fallara. |
| 2. Alta concurrencia | `load.test.ts` y `scripts/load-test.ts` | 100 webhooks simultáneos con 20 agentes compitiendo: todas atendidas, ninguna asignada dos veces. La versión de 500 llamadas está en [LOAD_TEST.md](docs/LOAD_TEST.md). |
| 3. Desconexión de un agente | `disconnect.test.ts` | Antes de aceptar: su oferta se pierde y otro la toma. Después de aceptar: la llamada sigue suya y la recupera al reconectarse. Período de gracia antes de pasar a desconectado. |
| 4. Latencia | `latency.test.ts` | Se mide por agente cuánto tardó en llegarle la oferta; el más lento pierde frente al más rápido y queda registrado. |
| 5. Webhooks duplicados | `webhooks.test.ts` | Mismo evento 2 y 10 veces a la vez: una sola llamada. Reintento con otro ID de evento: no duplica. Si Redis pierde la marca, PostgreSQL bloquea igual. Firma inválida: 401. |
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
| Base no relacional | Redis 7 | Presencia de agentes con expiración, deduplicación de webhooks y pub/sub entre instancias |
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
  src/infra/redis.ts           presencia y deduplicación
  migrations/001_init.sql      esquema, índices únicos de seguridad
  test/                        34 pruebas de los 6 escenarios
  scripts/load-test.ts         simulación de 500 llamadas
apps/web/src/                  panel de monitoreo, consolas de agentes, simulador
docs/                          diseño, arquitectura, métricas, carga
```

## API

Toda la administración usa la cabecera `x-api-key`. Las acciones de agente usan `Authorization: Bearer <token del agente>`: la identidad del agente sale del token, nunca del cuerpo de la petición.

| Método y ruta | Autenticación | Uso |
| --- | --- | --- |
| `POST /webhooks/:provider` | Firma HMAC (`x-ecomfy-signature`) | Eventos del proveedor: `call.incoming`, `call.hangup`, `call.bridged`, `call.bridge_failed` |
| `GET / POST /api/agents`, `PATCH /api/agents/:id` | Admin | Listar con estadísticas, crear (devuelve el token una sola vez), editar o cambiar estado |
| `POST /api/agents/:id/token` | Admin | Emitir un token nuevo (invalida el anterior) |
| `GET /api/calls`, `GET /api/calls/:id` | Admin | Llamadas; el detalle incluye ofertas y eventos |
| `GET /api/metrics`, `GET /api/integrity`, `GET /api/events` | Admin | Indicadores, verificación de invariantes y registro de eventos |
| `POST /api/simulator/calls` | Admin | Simula llamadas entrantes (`count`, `duplicate`) |
| `POST /api/simulator/calls/:id/hangup` | Admin | Simula que el prospecto cuelga |
| `POST /api/calls/:id/claim`, `/reject`, `/hangup`; `PATCH /api/me/status` | Agente | Equivalentes REST de los eventos de socket |

Eventos de socket del agente: `call.claim`, `call.reject`, `call.hangup`, `agent.status` y `offer.delivered`, todos con ack. El servidor emite `agent.sync`, `call.offer`, `call.withdrawn`, `call.updated` y `agent.updated`. El panel recibe `call.updated`, `agent.updated`, `event` y `metrics`.

## Variables de entorno

Todas están en [.env.example](.env.example) con su explicación. Las que importan:

| Variable | Por defecto | Para qué |
| --- | --- | --- |
| `DATABASE_URL`, `REDIS_URL` | local | Conexiones |
| `ADMIN_API_KEY`, `WEBHOOK_SECRET` | valores de desarrollo | **Cambiar en producción** |
| `RING_TIMEOUT_MS` | 20000 | Cuánto suena una llamada antes de darse por no contestada |
| `QUEUE_TIMEOUT_MS` | 60000 | Espera máxima en cola sin agentes |
| `AGENT_GRACE_MS` | 15000 | Tiempo para reconectarse antes de pasar a desconectado |
| `DISPATCH_CONCURRENCY` | 8 | Tareas de distribución simultáneas en segundo plano: despachos de llamadas nuevas y redistribución tras reclamos, rechazos, colgados y cambios de estado (menor que `DATABASE_POOL_SIZE`) |

## Seguridad

- Webhooks firmados con HMAC-SHA256 y comparación en tiempo constante.
- Tokens de agente aleatorios de 192 bits; solo se guarda su hash SHA-256.
- La identidad del agente sale del token: nadie puede reclamar en nombre de otro.
- Validación de toda entrada con Zod, límite de tamaño del cuerpo (64 KB), cabeceras de seguridad (helmet), límite de peticiones y CORS restringido.
- Consultas siempre parametrizadas.

## Limitaciones conocidas

- **La clave de administración está en el frontend** (`VITE_ADMIN_API_KEY`). Solo es aceptable en desarrollo local; en producción el panel usaría login con sesión y permisos por rol.
- **Abrir la consola de un agente emite un token nuevo** e invalida el anterior: un mismo agente no puede tener dos consolas con tokens distintos a la vez.
- **Sin tiempo de post-llamada:** el agente queda disponible apenas cuelga.
- **Sin prioridad ni habilidades:** la elegibilidad es campaña más producto, y gana el primero.
- **Notificaciones sin entrega garantizada** si una instancia muere justo después de confirmar una transacción. El estado en la base es correcto y el panel se resincroniza al reconectar. Más detalle en [ARCHITECTURE.md](docs/ARCHITECTURE.md#limitaciones-de-esta-arquitectura).
- **Métricas recalculadas por consulta** sobre la última hora; con volumen real convendría tener agregados por minuto.
- **Docker Compose sin probar en mi entorno** (ver opción A).

## Para llevarlo a producción

1. Autenticación real en el panel (SSO o login con sesión) y permisos por rol.
2. Adaptador de Twilio o Telnyx, y tabla de números para asignar campaña y producto según el número marcado.
3. Outbox transaccional para las notificaciones y una cola compartida (BullMQ o SQS) para el despacho.
4. PgBouncer, réplicas de lectura para el panel y particionado de `call_events`.
5. Observabilidad: métricas en Prometheus, trazas con OpenTelemetry y alertas sobre espera en cola, p95 de asignación e integridad.
6. Tiempo de post-llamada configurable, prioridad por campaña y límites de capacidad por agente o por comprador.
7. CI con la suite completa y la simulación de carga reducida en cada pull request.

## Herramientas utilizadas

Usé Claude (Anthropic) como asistente de programación para escribir código, pruebas y documentación a partir de mis decisiones de diseño, y para investigar las alternativas técnicas. Cada decisión de arquitectura, cada cambio surgido de las pruebas de carga y el código entregado los revisé y puedo explicarlos y defenderlos.
