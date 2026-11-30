# Arquitectura

El sistema separa tres cosas que cambian por motivos distintos: **qué hacer con una llamada** (el motor de distribución), **cómo se avisa a las personas** (el gateway de tiempo real) y **cómo se habla con la red telefónica** (el adaptador del proveedor). PostgreSQL es la única fuente de verdad. Redis guarda lo efímero y coordina instancias.

## Componentes y cómo se comunican

```mermaid
flowchart LR
    subgraph Proveedor["Proveedor de telefonía (simulado)"]
        SIM[Simulador / Twilio / Telnyx]
    end

    subgraph API["Backend Node.js (una o varias instancias)"]
        WH["POST /webhooks/:provider<br/>firma HMAC + validación"]
        ADP["Adaptador del proveedor<br/>TelephonyProvider"]
        ENG["Motor de distribución<br/>Engine"]
        SWP["Barrido de plazos<br/>sweep() cada 250 ms"]
        BUS(("Bus de eventos<br/>en proceso"))
        GW["Gateway Socket.IO<br/>salas agent:id y monitor"]
        REST["API REST<br/>agentes, llamadas, métricas"]
    end

    PG[("PostgreSQL<br/>llamadas, ofertas, eventos,<br/>webhooks procesados")]
    RD[("Redis<br/>presencia, deduplicación,<br/>pub/sub entre instancias")]

    subgraph Clientes["Navegador"]
        MON[Panel de monitoreo]
        AG[Consolas de agentes]
    end

    SIM -- "webhook call.incoming / hangup / bridged" --> WH
    WH --> ADP --> ENG
    ENG -- "bridge() / hangup()" --> ADP -- "API del proveedor" --> SIM
    ENG <--> PG
    ENG -- "marcas de webhooks confirmados, presencia" --> RD
    SWP --> ENG
    ENG -- "después de cada COMMIT" --> BUS --> GW
    GW <-- "Redis adapter" --> RD
    GW <-- "WebSocket: ofertas, reclamos, estado" --> AG
    GW -- "WebSocket: llamadas, agentes, métricas" --> MON
    REST <--> PG
    MON -- "REST: carga inicial" --> REST
```

### El recorrido de una llamada

1. El proveedor envía `call.incoming`. El webhook verifica la firma HMAC, valida el payload y lo traduce a un evento normalizado.
2. El motor consulta Redis como atajo para los eventos ya confirmados. Si encuentra una marca, verifica que PostgreSQL tenga la fila en `webhook_events` antes de responder 200 con `duplicate`. Si falta la marca o la fila, intenta registrar el evento y crear la llamada en una sola transacción. La clave primaria de `webhook_events` impide procesar dos veces el mismo evento y la restricción `UNIQUE (provider, provider_call_id)` de `calls` impide crear dos llamadas aunque cambie el ID del evento. Tras el `COMMIT` que registra el evento, el motor escribe la marca en Redis con una vigencia de 24 horas y responde 200.
3. El despacho corre en segundo plano, con concurrencia limitada. Elige agentes libres, crea las ofertas y pasa la llamada a `ringing`.
4. Después del `COMMIT`, el motor publica en el bus. El gateway emite `call.offer` a la sala de cada agente elegido y actualiza el panel.
5. El navegador del agente confirma la recepción (`offer.delivered`) y el agente reclama la llamada (`call.claim`). Gana una sola transacción.
6. El motor pide al proveedor conectar al ganador (`bridge`). El proveedor responde por webhook `call.bridged` y la llamada pasa a `connected`.
7. Cuelga el agente o el prospecto: `completed`, y el agente vuelve a estar disponible y recibe la siguiente llamada en cola.

El detalle de estados, tiempos y reglas está en [DESIGN.md](DESIGN.md).

## Decisiones y por qué

### Stack

| Pieza | Elección | Por qué | Alternativa descartada |
| --- | --- | --- | --- |
| Lenguaje | TypeScript en backend y frontend | Un solo lenguaje y tipos compartidos de punta a punta; Node maneja bien miles de conexiones abiertas con poca memoria | Go: mejor rendimiento bruto, pero más código para el mismo MVP |
| HTTP | Fastify 5 | Rápido, con validación y plugins de seguridad maduros (helmet, rate limit, CORS) | Express: más lento y sin tipado propio |
| Tiempo real | Socket.IO | Salas, confirmaciones (acks), reconexión y adaptador de Redis para varias instancias, ya resueltos | WebSocket nativo: habría que reimplementar salas, acks y reconexión |
| Fuente de verdad | PostgreSQL 16 | Transacciones, bloqueos de fila y `UPDATE` condicionales: la garantía de asignación única queda en la base de datos | Redis con Lua: rápido, pero sin durabilidad fuerte ni consultas para el histórico |
| Estado efímero | Redis 7 | Presencia con expiración automática, marcas de webhooks confirmados y pub/sub entre instancias | Tabla en PostgreSQL: escrituras de latido constantes sobre la base principal |
| Frontend | React 19 + Vite | Arranque instantáneo en desarrollo y build estático servible por nginx | Next.js: más pesado para un panel sin SEO |
| Pruebas | Vitest contra PostgreSQL y Redis reales | Lo que hay que demostrar es concurrencia real; un mock no bloquea filas | Mocks: probarían la lógica, no la garantía |

### La garantía de asignación única vive en PostgreSQL

Reclamar es un `UPDATE calls SET status = 'assigned' ... WHERE status = 'ringing'` dentro de una transacción. PostgreSQL serializa los reclamos sobre la fila de la llamada: el primero que confirma gana y los demás ven `0 filas`. Dos índices únicos parciales actúan como red de seguridad. El frontend no decide nada: solo muestra lo que el backend respondió. Detalle en [DESIGN.md](DESIGN.md#garantía-de-asignación-única).

Se evaluó hacer el reclamo con un script Lua en Redis. Es más rápido, pero obliga a mantener dos fuentes de verdad sincronizadas (Redis decide, PostgreSQL registra) y abre una ventana de inconsistencia si una de las dos escrituras falla. Con PostgreSQL el reclamo tarda pocos milisegundos y no hay nada que sincronizar.

### Eventos después del COMMIT

El motor nunca emite una notificación desde dentro de una transacción: las acumula y las publica solo si la transacción confirma. Así ningún agente recibe una oferta de una llamada que después se revirtió. El bus es en proceso; con varias instancias, el adaptador de Redis de Socket.IO entrega cada mensaje en la instancia donde está conectado el socket.

### Cada transición es un UPDATE condicional

No hay `SELECT` y luego `UPDATE`: cada cambio de estado incluye en el `WHERE` los estados de origen válidos. Esto hace seguros, sin coordinación extra, los cruces entre eventos (un agente acepta mientras el prospecto cuelga) y el barrido de plazos corriendo en varias instancias a la vez.

### Despacho asíncrono con recuperación

El webhook responde apenas guarda la llamada, como espera cualquier proveedor. El despacho corre en segundo plano con concurrencia limitada (`DISPATCH_CONCURRENCY`) para no acaparar el pool de conexiones. Lo mismo ocurre con la redistribución que sigue a un reclamo, un rechazo, un colgado o un cambio de estado: la respuesta al agente o al proveedor no la espera. La redistribución tiene prioridad sobre el despacho de llamadas nuevas, así un agente que se libera en plena ráfaga recibe la llamada más antigua de la cola. Si el proceso muere entre guardar y despachar, el barrido encuentra la llamada en `received` y la despacha (patrón outbox, sin tabla extra).

## Manejo de errores y desconexiones

| Situación | Comportamiento |
| --- | --- |
| Webhook con firma inválida | 401, no se procesa |
| Webhook con payload inválido | 400, no se procesa |
| Evento de una llamada que aún no existe (llegó antes que `call.incoming`) | 503 con `Retry-After: 1` y un aviso en el log; no se registra, así el reintento del proveedor se procesa cuando la llamada ya existe |
| Webhook duplicado (mismo evento o misma llamada) | 200 con `status: duplicate`, para que el proveedor deje de reintentar |
| Falla al procesar un webhook | Si la transacción falla, se revierte y el webhook responde 500. En el reintento, el motor procesa el evento aunque exista una marca huérfana en Redis. Si falla la escritura de la marca tras el `COMMIT`, el motor registra el error y responde 200. |
| Deadlock o conflicto de serialización en PostgreSQL | Reintento automático, hasta 5 veces, con espera aleatoria; queda contado en las métricas |
| Agente se desconecta con una oferta pendiente | La oferta pasa a `lost` al instante; la llamada sigue sonando en otros o vuelve a la cola |
| Agente se desconecta en llamada | La llamada sigue (el audio no pasa por el WebSocket); al reconectarse recibe `agent.sync` con su llamada |
| Instancia del backend muere | Los latidos de sus sockets dejan de renovarse y la presencia expira sola en Redis; las llamadas sin despachar las recupera el barrido de otra instancia |
| El proveedor no confirma el puente | A los `BRIDGE_TIMEOUT_MS` la llamada pasa a `failed` y el agente queda libre |
| Se pierde el ack de un reclamo ganado | El ganador también recibe `call.updated` por push con la llamada asignada |

## Escalabilidad

El backend no guarda estado propio entre peticiones, salvo los temporizadores de gracia de desconexión. Por eso escala horizontalmente detrás de un balanceador con sesiones fijas (sticky) para el WebSocket:

- La garantía de asignación no depende de la instancia: la decide PostgreSQL.
- Los mensajes llegan al socket correcto en cualquier instancia gracias al adaptador de Redis.
- El barrido corre en todas las instancias sin duplicar cierres, porque cada cierre es un `UPDATE` condicional.

Los números de la simulación de 500 llamadas y el análisis del cuello de botella están en [LOAD_TEST.md](LOAD_TEST.md).

Qué cambiaría al crecer un orden de magnitud:

1. **PostgreSQL:** PgBouncer delante, índices revisados con `EXPLAIN` sobre volumen real, y particionar `call_events` por fecha.
2. **Despacho:** una cola de trabajos (BullMQ o SQS) en lugar de la cola en memoria, para repartir el despacho entre instancias con reintentos y visibilidad.
3. **Métricas:** moverlas de consultas agregadas sobre `calls` a contadores en Redis o a una tabla de agregados por minuto; hoy el panel recalcula sobre la última hora.
4. **Eventos:** publicar `call_events` en un stream (Kafka o Redis Streams) para analítica y facturación sin cargar la base transaccional.

## Integración con un proveedor real (Twilio, Telnyx)

El motor solo conoce la interfaz `TelephonyProvider` ([provider.ts](../apps/api/src/telephony/provider.ts)) y los eventos normalizados (`ProviderEvent`). Integrar un proveedor es escribir un adaptador nuevo; ni el motor ni el gateway cambian.

| Responsabilidad | Twilio | Telnyx |
| --- | --- | --- |
| `verifySignature` | Cabecera `X-Twilio-Signature` (HMAC-SHA1 de la URL más los parámetros) | Cabecera `telnyx-signature-ed25519` con la clave pública de la cuenta |
| `parseWebhook` | `CallSid` → `providerCallId`, `From` → `from`, `To` (el número marcado) → campaña y producto mediante una tabla de números (Dynamic Number Insertion) | `data.payload.call_control_id`, `from`, `to` del evento `call.initiated` |
| Llamada entrante en espera | Responder TwiML con `<Enqueue>` o `<Play>` de música mientras el motor despacha | Comando `answer` y luego `playback_start` |
| `bridge` | Actualizar la llamada con TwiML `<Dial>` hacia el teléfono, SIP o cliente WebRTC del agente | Comando `transfer` o `bridge` hacia la pierna del agente |
| Puente confirmado | Webhook de estado `in-progress` del `<Dial>` → `call.bridged` | Evento `call.bridged` |
| Cuelga el prospecto | Webhook `completed` del `CallSid` original → `call.hangup` | Evento `call.hangup` |

Para tener varios proveedores a la vez, se registran varios adaptadores en `providers` (la ruta ya es `/webhooks/:provider`) y la columna `calls.provider` indica cuál atiende cada llamada. Las acciones de salida (`bridge`, `hangup`) se resuelven con el adaptador de esa columna.

## Limitaciones de esta arquitectura

- **Bus en proceso:** un evento emitido por una instancia que muere justo después del `COMMIT` podría no llegar al panel. El estado en PostgreSQL es correcto y el panel se resincroniza al reconectar, pero no hay entrega garantizada de notificaciones. En producción: outbox transaccional con un publicador.
- **Temporizador de gracia en memoria:** si la instancia que lo programó muere, el agente no pasa a `offline` por ese camino. Igual deja de ser elegible, porque su presencia expira en Redis. La corrección es que el barrido también revise la presencia.
- **Fan-out adaptativo con conteo aproximado:** el número de llamadas esperando se lee sin bloqueo, así que dos despachos simultáneos pueden repartir distinto de lo ideal. Afecta la eficiencia del reparto, nunca la asignación única.
- **El tope de una oferta por agente es de mejor esfuerzo** ante carreras entre despachos. Si un agente llegara a tener dos ofertas, igual solo puede ganar una llamada: lo impiden el `UPDATE` sobre el agente y el índice `one_active_call_per_agent`, y hay una prueba que lo verifica.
