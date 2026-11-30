# Métricas del panel

El panel muestra las métricas mínimas del enunciado y cuatro más que hacen falta para operar el sistema. Cada una responde una pregunta concreta y lleva a una acción. Todas salen de `GET /api/metrics` ([queries.ts](../apps/api/src/domain/queries.ts)), calculadas sobre la última hora, y se publican por WebSocket como máximo dos veces por segundo.

## Mínimas del enunciado

| Métrica | Cómo se calcula | Fuente |
| --- | --- | --- |
| Llamadas entrantes | Llamadas con `received_at` en la ventana | `calls` |
| En proceso de distribución | Estado `received`, `queued` o `ringing` | `calls.status` |
| Asignadas | `assigned_at` no nulo | `calls.assigned_at` |
| Sin respuesta | Estado `no_answer` (nadie la tomó mientras sonaba) o `no_agents` (venció la espera en cola) | `calls.status` |
| Agentes disponibles | Estado `available` **y** con latido reciente en Redis | `agents.status` + presencia |
| Agentes ocupados | Estado `busy` | `agents.status` |
| Tiempo promedio de asignación | Promedio de `assigned_at − received_at` | `calls` |
| Por llamada: hasta asignación, timbre, conexión del proveedor | `assigned_at − received_at`; `(assigned_at o ended_at) − ringing_at`; `connected_at − assigned_at` | `calls` |
| Por agente: llamadas recibidas y aceptadas | Ofertas recibidas y ofertas `accepted` | `call_offers` |

"Disponibles" cuenta solo a los conectados a propósito: un agente que figura como disponible pero cerró el navegador no puede contestar, y contarlo daría una capacidad falsa.

## Las que agregué y por qué

| Métrica | Qué pregunta responde | Qué haría con el número |
| --- | --- | --- |
| **Tiempo hasta asignación, p95** | ¿Cuánto espera el 5% peor atendido? El promedio esconde la cola larga: con 90 llamadas en 1 s y 10 en 30 s, el promedio da 3,9 s y parece sano. | Si el p95 sube y el promedio no, falta capacidad en picos: más agentes en esas franjas o un fan-out menor. |
| **Espera más larga en cola** | ¿Hay alguien esperando demasiado ahora mismo? | Es la alarma operativa más directa. Por encima de 30 s el panel la marca en rojo; cerca de `QUEUE_TIMEOUT_MS` esa llamada está por perderse. |
| **Latencia de entrega de la oferta, p95** | ¿Cuánto tarda la notificación en llegar al navegador del agente? | En un modelo de "gana el primero", un agente con red lenta pierde siempre. Si un agente tiene una latencia muy superior a la del resto, el problema es su red, no su desempeño. |
| **Tasa de respuesta** | ¿Qué fracción de las llamadas llegó a un agente? Se calcula como asignadas ÷ (asignadas + sin respuesta + abandonadas antes de asignarse). "Asignadas" son todas las que algún agente tomó, aunque sigan en curso o luego fallara el puente. Una llamada que el prospecto colgó después de asignarse ya cuenta como asignada, así que no se suma dos veces. La tasa de abandono es abandonadas antes de asignarse ÷ la misma base: mide a quien colgó esperando, no a quien colgó hablando con un agente. | Es el número que el negocio vende: cada llamada sin respuesta es un lead pagado que no se entregó. |
| **Carreras perdidas** | ¿Cuántos reclamos llegaron tarde porque otro agente ganó primero? | Muchas carreras perdidas significan que la llamada suena en demasiados agentes a la vez: frustra a los agentes y genera carga. Se corrige bajando el fan-out. |

También están, aunque no siempre a la vista:

- **Abandonadas y fallidas**, separadas de "sin respuesta". Las causas son distintas: un abandono apunta a esperas largas, y un fallo apunta al proveedor.
- **Reintentos de transacción**, en `/api/metrics`, campo `health.txRetries`. Cuenta los deadlocks resueltos automáticamente. Si crece, hay contención de bloqueos en la base de datos.
- **Verificación de integridad**, en `/api/integrity`. El panel la consulta cada 5 segundos y muestra si alguna llamada tiene dos ganadores o algún agente dos llamadas activas. Siempre debe ser cero; es la prueba visible de la garantía principal.

## Lo que mediría en producción y aquí no

- **Tiempo de respuesta del webhook** como histograma por instancia (Prometheus). Hoy solo queda en los logs de Fastify.
- **Profundidad de la cola de despacho** en memoria. Si crece, `DISPATCH_CONCURRENCY` es bajo para el tráfico.
- **Conversión aguas abajo** (llamada → venta) por campaña y por agente: es lo que finalmente valida si la distribución es buena.
