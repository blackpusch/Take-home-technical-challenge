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
    ringing --> no_answer: vence RING_TIMEOUT_MS o nadie queda por responder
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
| `queued` | No había agentes elegibles. El prospecto escucharía música de espera. |
| `ringing` | La llamada suena en todos los agentes elegibles a la vez. |
| `assigned` | Un agente la reclamó. El backend ya decidió el ganador; falta que el proveedor conecte las piernas. |
| `connected` | El proveedor confirmó el puente. Hay conversación. |
| `completed` | Terminó una llamada conectada. |
| `no_answer` | Sonó y nadie la tomó: venció el tiempo, o todos rechazaron o se desconectaron. |
| `no_agents` | Esperó en cola y nunca hubo un agente elegible. |
| `abandoned` | El prospecto colgó antes de conectar. |
| `failed` | El proveedor no pudo conectar al agente ganador. |

Cada transición es un `UPDATE ... WHERE status IN (<estados de origen permitidos>)`. Si la fila ya no está en un estado de origen válido, el `UPDATE` no afecta filas y la transición no ocurre. Así, dos eventos que compiten (por ejemplo, un agente que acepta y el prospecto que cuelga en el mismo milisegundo) no pueden dejar la llamada en un estado imposible: gana el primero que confirma su transacción y el segundo recibe "la llamada ya no está sonando".

## Respuestas a las preguntas del enunciado

| Pregunta | Decisión | Configuración |
| --- | --- | --- |
| ¿Cuánto suena una llamada antes de darse por no contestada? | 20 segundos, unos 4 timbres. Más tiempo aumenta el abandono del prospecto; menos tiempo no deja reaccionar a un agente que tiene que cambiar de pestaña. | `RING_TIMEOUT_MS=20000` |
| ¿Qué pasa con el estado del agente que gana? | Pasa a `busy` en la misma transacción en la que gana. Sus demás ofertas pendientes se cancelan en esa transacción. | — |
| ¿Cuándo vuelve a estar disponible? | Cuando la llamada termina (`completed`, `abandoned` o `failed`), siempre que no se haya pausado a mano. Vuelve directo a `available`, sin tiempo de post-llamada (mejora futura). | — |
| ¿Cómo termina una llamada? | Cuelga el agente (`POST /api/calls/:id/hangup` o desde la consola) o cuelga el prospecto (webhook `call.hangup`). Ambos llevan a `completed`. | — |
| ¿Qué pasa si el prospecto cuelga mientras suena? | La llamada pasa a `abandoned`, todas las ofertas se cancelan y los agentes reciben `call.cancelled`. Si un agente intenta aceptarla después, recibe `call_not_ringing`. | — |
| ¿Qué pasa si no hay agentes elegibles? | La llamada entra en cola. Cuando un agente elegible queda disponible, empieza a sonar. Si en 60 segundos no aparece nadie, termina en `no_agents`; en producción se desviaría a buzón o a una tarea de callback. | `QUEUE_TIMEOUT_MS=60000` |

## Elegibilidad

Un agente es elegible para una llamada si cumple las cuatro condiciones:

1. Su estado es `available`.
2. La campaña de la llamada está en sus campañas.
3. El producto de la llamada está en sus productos.
4. Está conectado en este momento: tiene al menos un socket con latido reciente en Redis.

La cuarta condición evita hacer sonar la llamada en un agente que figura como disponible pero cerró el navegador.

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

Además hay dos índices únicos parciales como red de seguridad, por si un error futuro en el código saltara la lógica anterior:

- `one_winner_per_call`: como máximo una oferta `accepted` por llamada.
- `one_active_call_per_agent`: un agente no puede tener dos llamadas en `assigned` o `connected`.

El orden de bloqueo es siempre llamada primero y agente después, así que dos reclamos que se cruzan no pueden formar un ciclo de espera (deadlock).

## Desconexiones

- **El agente pierde conexión antes de aceptar:** en cuanto Redis registra que no le quedan sockets, sus ofertas pendientes pasan a `lost` y ya no puede reclamarlas. La llamada sigue sonando en los demás. Si no queda nadie más con oferta pendiente, se intenta ofrecer a otros agentes elegibles; si no hay, termina en `no_answer` sin esperar los 20 segundos. Si el agente no se reconecta en `AGENT_GRACE_MS` (15 s), su estado pasa a `offline`.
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
