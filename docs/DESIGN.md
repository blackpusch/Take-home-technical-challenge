# Diseño del motor de distribución

Este documento fija las reglas del sistema antes del código: estados, transiciones, tiempos y la garantía de asignación única. El código las implementa tal cual; si algo aquí cambia, el código cambia con él.

## Ciclo de vida de una llamada

```mermaid
stateDiagram-v2
    [*] --> received: webhook call.incoming
    received --> ringing: hay agentes elegibles
    received --> queued: no hay agentes elegibles
    queued --> ringing: un agente elegible queda disponible
    queued --> no_agents: vence QUEUE_TIMEOUT_MS
    queued --> abandoned: el prospecto cuelga
    ringing --> assigned: un agente gana la llamada
    ringing --> queued: nadie tiene la oferta pendiente (rechazos, desconexiones)
    ringing --> no_answer: vence RING_TIMEOUT_MS
    ringing --> abandoned: el prospecto cuelga
    assigned --> connected: el proveedor confirma el puente (call.bridged)
    assigned --> failed: el puente falla o vence BRIDGE_TIMEOUT_MS
    assigned --> abandoned: el prospecto cuelga antes del puente
    connected --> completed: cuelga el agente o el prospecto
    no_answer --> [*]
    no_agents --> [*]
    abandoned --> [*]
    failed --> [*]
    completed --> [*]
```

| Estado | Significado |
| --- | --- |
| `received` | El webhook llegó y la llamada se registró. Es transitorio: dura lo que tarda el despacho. |
| `queued` | No había agentes libres, o los que tenían la oferta la rechazaron o se desconectaron. El prospecto escucharía música de espera. |
| `ringing` | La llamada suena a la vez en los agentes libres elegidos (ver "Distribución"). |
| `assigned` | Un agente la reclamó. El backend ya decidió el ganador; falta que el proveedor conecte las piernas. |
| `connected` | El proveedor confirmó el puente. Hay conversación. |
| `completed` | Terminó una llamada conectada. |
| `no_answer` | Sonó durante RING_TIMEOUT_MS y nadie la tomó. |
| `no_agents` | Esperó en cola QUEUE_TIMEOUT_MS y ningún agente la tomó. |
| `abandoned` | El prospecto colgó antes de conectar. |
| `failed` | El proveedor no pudo conectar al agente ganador. |

Cada transición es un `UPDATE ... WHERE status IN (<estados de origen permitidos>)`. Si la fila ya no está en un estado de origen válido, el `UPDATE` no afecta filas y la transición no ocurre. Así, dos eventos que compiten (por ejemplo, un agente que acepta y el prospecto que cuelga en el mismo milisegundo) no pueden dejar la llamada en un estado imposible: gana el primero que confirma su transacción y el segundo recibe "la llamada ya no está sonando".

## Respuestas a las preguntas del enunciado

| Pregunta | Decisión | Configuración |
| --- | --- | --- |
| ¿Cuánto suena una llamada antes de darse por no contestada? | 20 segundos, unos 4 timbres. Más tiempo aumenta el abandono del prospecto; menos tiempo no deja reaccionar a un agente que tiene que cambiar de pestaña. | `RING_TIMEOUT_MS=20000` |
| ¿Qué pasa con el estado del agente que gana? | Pasa a `busy` en la misma transacción en la que gana. Sus demás ofertas pendientes se cancelan en esa transacción. | — |
| ¿Cuándo vuelve a estar disponible? | Cuando la llamada termina (`completed`, `abandoned` o `failed`) vuelve directo a `available` y recibe la llamada más antigua de la cola, si hay. No hay tiempo de post-llamada (mejora futura). Mientras está en llamada no puede cambiar su estado a mano. | — |
| ¿Cómo termina una llamada? | Cuelga el agente (`POST /api/calls/:id/hangup` o desde la consola) o cuelga el prospecto (webhook `call.hangup`). Ambos llevan a `completed`. | — |
| ¿Qué pasa si el prospecto cuelga mientras suena? | La llamada pasa a `abandoned`, todas las ofertas se cancelan y los agentes reciben `call.withdrawn`. Si un agente intenta aceptarla después, recibe `call_not_ringing`. | — |
| ¿Qué pasa si no hay agentes elegibles? | La llamada entra en cola. Cuando un agente elegible queda disponible, empieza a sonar. Si en 60 segundos no aparece nadie, termina en `no_agents`; en producción se desviaría a buzón o a una tarea de callback. | `QUEUE_TIMEOUT_MS=60000` |

## Elegibilidad

Un agente es elegible para una llamada si cumple las cinco condiciones:

1. Su estado es `available`.
2. La campaña de la llamada está en sus campañas.
3. El producto de la llamada está en sus productos.
4. Está conectado en este momento: tiene al menos un socket con latido reciente en Redis.
5. No está sonando con otra llamada y no rechazó esta.

La cuarta condición evita hacer sonar la llamada en un agente que figura como disponible pero cerró el navegador.

## Distribución

El enunciado pide que la llamada suene a la vez en todos los agentes elegibles. Eso se cumple siempre que haya más agentes libres que llamadas esperando. Para la alta concurrencia hacen falta tres reglas más:

1. **Una oferta a la vez por agente.** Un teléfono no puede sonar con 50 llamadas a la vez. Además, si cada agente recibe todas las llamadas, cada reclamo tiene que cancelar decenas de ofertas y la base de datos se llena de esperas por bloqueos. La primera versión del motor lo hacía así, y la prueba de 100 llamadas con 20 agentes lo demostró: todas las conexiones del pool quedaron esperando bloqueos.
2. **Fan-out adaptativo.** Cada llamada suena en `max(1, ⌊agentes libres / llamadas esperando⌋)` agentes, empezando por los que llevan más tiempo disponibles. Con 10 agentes libres y 1 llamada, suena en los 10. Con 10 agentes y 5 llamadas, cada una suena en 2. Así no quedan 19 agentes mirando una sola llamada mientras otras esperan.
3. **Orden de llegada.** Una llamada nueva no adelanta a las que ya están en cola con la misma campaña y producto. Cuando un agente queda libre, recibe la más antigua.

Dos despachos simultáneos casi nunca eligen al mismo agente libre: la consulta de candidatos usa `FOR NO KEY UPDATE SKIP LOCKED`, así que un despacho salta a los agentes que otro está tomando, en vez de esperarlo. Queda una ventana mínima: si un despacho confirma justo antes de que el otro lea la fila, el segundo no ve la oferta nueva. Ahí actúa el índice `one_pending_offer_per_agent` (ver abajo): el segundo despacho choca con él y se reintenta.

Mientras el prospecto siga en línea, la llamada no se descarta. Si nadie tiene la oferta pendiente (todos rechazaron o se desconectaron), vuelve a la cola. A quien la rechazó no se le vuelve a ofrecer; a quien la perdió por estar ocupado, por desconectarse o porque expiró, sí. Solo se cierra por tiempo: `no_answer` si sonó RING_TIMEOUT_MS sin que nadie la tomara, `no_agents` si esperó en cola QUEUE_TIMEOUT_MS desde que entró por primera vez. Cuando el sistema cierra una llamada por su cuenta (`no_answer`, `no_agents`, o `failed` porque el puente falló o venció BRIDGE_TIMEOUT_MS), le pide al proveedor que cuelgue al prospecto, para que no se quede en la línea sin nadie.

## Garantía de asignación única

La decisión vive en PostgreSQL, no en el frontend ni en la memoria de un proceso. Reclamar una llamada es una sola transacción:

```sql
-- 1. Solo una transacción puede mover la llamada de ringing a assigned.
UPDATE calls SET status = 'assigned', winner_agent_id = $agent, assigned_at = clock_timestamp()
 WHERE id = $call AND status = 'ringing'
   AND EXISTS (SELECT 1 FROM call_offers WHERE call_id = $call AND agent_id = $agent AND status = 'offered')
RETURNING *;

-- 2. El agente solo puede ganar si sigue disponible (evita que gane dos llamadas a la vez).
UPDATE agents SET status = 'busy' WHERE id = $agent AND status = 'available' RETURNING id;

-- 3. Su oferta queda aceptada; las demás de esa llamada y las otras ofertas del agente, canceladas.
```

Si el paso 1 o el 2 no afecta filas, la transacción se revierte y el agente recibe el motivo: `already_taken`, `call_not_ringing`, `not_offered` o `agent_not_available`.

Por qué funciona con tres agentes al mismo tiempo: en `READ COMMITTED`, el primer `UPDATE` bloquea la fila de la llamada. Los otros dos esperan ese bloqueo y, cuando la primera transacción confirma, PostgreSQL vuelve a evaluar su `WHERE status = 'ringing'` sobre la fila nueva. Ya no se cumple, así que no actualizan nada.

Además hay tres índices únicos parciales. Los dos primeros son una red de seguridad por si un error futuro en el código saltara la lógica anterior; el tercero también actúa en operación normal, en la ventana descrita en "Distribución":

- `one_winner_per_call`: como máximo una oferta `accepted` por llamada.
- `one_active_call_per_agent`: un agente no puede tener dos llamadas en `assigned` o `connected`.
- `one_pending_offer_per_agent`: un agente tiene como máximo una oferta `offered` a la vez. Si dos despachos simultáneos le ofrecen una llamada al mismo agente, el segundo choca con el índice y se reintenta; en el reintento ese agente ya no figura como libre.

El orden de bloqueo es siempre llamada primero y agente después, así que dos reclamos que se cruzan no pueden formar un ciclo de espera (deadlock).

## Desconexiones

- **El agente pierde conexión antes de aceptar:** en cuanto Redis registra que no le quedan sockets, sus ofertas pendientes pasan a `lost` y ya no puede reclamarlas, ni por WebSocket ni por REST. La llamada sigue sonando en los demás. Si no queda nadie con la oferta pendiente, se ofrece a otro agente libre o vuelve a la cola. Si el agente se reconecta dentro de `AGENT_GRACE_MS` (15 s) sigue disponible y puede recibirla de nuevo; si no, su estado pasa a `offline`.
- **El agente pierde conexión justo después de aceptar:** la asignación ya está confirmada en la base de datos y el proveedor conecta la voz por su cuenta; el WebSocket solo transporta avisos, no el audio. La llamada sigue en curso. Al reconectarse, el agente recibe un `agent.sync` con su llamada activa. Si nunca vuelve, la llamada termina cuando cuelga el prospecto (webhook del proveedor), igual que con cualquier llamada telefónica.

## Tiempos que se miden

Cada marca de tiempo se toma en un punto concreto del recorrido:

| Marca | Dónde se toma |
| --- | --- |
| `provider_created_at` | La envía el proveedor en el webhook: cuándo entró la llamada a su red. |
| `received_at` | Cuando nuestro backend registra el webhook. |
| `ringing_at` | Cuando se crean las ofertas y la llamada pasa a `ringing`. |
| `offered_at` (por agente) | Cuando se emite la oferta hacia ese agente. |
| `delivered_at` (por agente) | Cuando el navegador del agente confirma que recibió la oferta. |
| `responded_at` (por agente) | Cuando el agente acepta o rechaza. |
| `assigned_at` | Cuando la transacción de reclamo confirma. |
| `connected_at` | Cuando llega el webhook `call.bridged` del proveedor. |
| `ended_at` | Cuando la llamada termina por cualquier motivo. |

`delivered_at − offered_at` es la latencia de notificación de cada agente (escenario 4). `assigned_at − received_at` es el tiempo hasta la asignación y `connected_at − assigned_at` es el tiempo de conexión del proveedor.
