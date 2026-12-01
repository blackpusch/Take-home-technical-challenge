# Simulación de alta concurrencia: 500 llamadas a la vez

**Resultado:** en los dos escenarios, las 500 llamadas terminaron atendidas, con **cero llamadas asignadas dos veces** y cero agentes con dos llamadas activas. El servidor procesa cada webhook en **40 ms (p50) y 72 ms (p95)**.

## Cómo reproducirlo

```bash
npm run dev                                            # backend y panel
npm run load-test -- --calls 500 --agents 100          # en otra terminal
npm run load-test -- --calls 500 --agents 500
```

El script ([load-test.ts](../apps/api/scripts/load-test.ts)) crea los agentes por la API, los conecta por WebSocket y dispara los 500 webhooks firmados con `Promise.all`, todos a la vez. Cada agente simulado se comporta como una persona:

- atiende una llamada a la vez;
- tiene una latencia de red propia, de 10 a 150 ms;
- tarda entre 200 y 1.200 ms en reaccionar a una oferta;
- rechaza el 5% de las ofertas;
- conversa 2 s antes de colgar.

Al final, el script consulta `/api/integrity` y termina con código de error si alguna invariante falla.

## Resultados

Medidos el 30 de noviembre de 2026 en una máquina de **2 vCPU y 7 GB de RAM**, donde corrían a la vez el backend, PostgreSQL 16, Redis 7 y el generador de carga con sus 100 o 500 sockets. Los resultados completos están en [load-test-results/](load-test-results/).

| Medida (ms salvo indicación) | 500 llamadas, 100 agentes | 500 llamadas, 500 agentes |
| --- | --- | --- |
| Webhooks aceptados | 500 de 500 | 500 de 500 |
| Ráfaga completa de 500 webhooks | 2.828 | 3.302 |
| Duración total hasta la última llamada terminada | 20.361 | 12.187 |
| Respuesta del webhook medida en el servidor, p50 / p95 | 40 / 72 | — |
| Respuesta del webhook medida en el cliente, p50 / p95 | 1.567 / 2.679 | 1.904 / 3.085 |
| Desde que entra hasta que suena, p50 / p95 | 5.998 / 12.227 | 2.946 / 4.324 |
| Desde que entra hasta que se asigna, p50 / p95 | 6.761 / 13.266 | 3.972 / 5.355 |
| Entrega de la oferta al agente, p50 / p95 | 98 / 198 | 209 / 405 |
| Conexión del proveedor simulado, p50 / p95 | 453 / 691 | 567 / 800 |
| Resultado | 500 completadas | 500 completadas |
| Carreras perdidas | 27 | 778 |
| Reintentos por deadlock | 0 | 0 |
| Llamadas con más de un ganador | **0** | **0** |
| Agentes con dos llamadas activas | **0** | **0** |

### Nota sobre mediciones repetidas (rama fix/review-findings)

Los números de la tabla son anteriores a las correcciones de la rama `fix/review-findings`. Al repetir la corrida de 500 llamadas y 100 agentes en otra máquina, alternando el código anterior y el nuevo, la duración total varió entre 20 y 49 s **con el mismo código**: el ruido de la máquina es mayor que cualquier diferencia entre versiones. En esas corridas, el código nuevo dio p95 de asignación de 18 a 20 s frente a 15 a 16 s del anterior, con más reintentos (los choques con el índice `one_pending_offer_per_agent` se cuentan ahí). Con tan pocas corridas no se puede afirmar una regresión ni una mejora; para comparar versiones hace falta una máquina dedicada y varias corridas por versión. En todas las corridas, las invariantes de asignación única dieron 0.

## Cómo leer los números

**La respuesta del webhook tiene dos mediciones y las dos importan.** El servidor tarda 40 ms en procesar cada webhook (log de Fastify, `responseTime`). El cliente ve 1,5 s porque las 500 conexiones abren a la vez contra un solo proceso de Node, en una máquina de 2 núcleos que comparte CPU con PostgreSQL, Redis y el propio generador. Ese tiempo es espera fuera del servidor. Con el generador en otra máquina y el backend en dos instancias, debería acercarse a la cifra del servidor; no lo medí.

**Con 100 agentes, el tiempo hasta sonar es tiempo de cola, y es correcto.** Hay 5 llamadas por agente y cada ciclo de atención dura unos 3,5 s (reaccionar, conectar, conversar 2 s, colgar). Por eso las llamadas se atienden en unas 5 tandas: la mediana espera unos 6 s y la última unos 13 s. Nadie superó los 60 s de espera máxima en cola, y ninguna llamada se perdió.

**Con 500 agentes, el cuello de botella es el despacho.** Hay un agente libre por llamada, así que el tiempo hasta sonar (p50 de 2,9 s, máximo de 4,6 s) es el costo de despachar 500 llamadas con `DISPATCH_CONCURRENCY=8` en esta máquina, sumado a la propia ráfaga de entrada, que dura 3,3 s. Es un límite deliberado, para que el despacho no acapare el pool de conexiones y los webhooks y reclamos sigan respondiendo. Se sube con más concurrencia, más conexiones o más instancias.

**Las carreras perdidas muestran el fan-out adaptativo funcionando.** Con 500 agentes libres, las primeras llamadas sonaron en varios agentes a la vez y hubo 778 reclamos tardíos. Con 100 agentes y 5 llamadas por agente, el reparto dio casi un agente por llamada y solo hubo 27. Ningún reclamo tardío generó una asignación doble.

## Qué cambió gracias a esta simulación

La primera versión del motor no aguantaba esta carga. Cada problema que apareció está documentado en el historial de commits:

1. **Cada agente recibía todas las llamadas.** Con 100 llamadas y 20 agentes eran 2.000 ofertas, y cada reclamo cancelaba decenas de ellas. Todas las conexiones del pool quedaron esperando bloqueos. Se pasó a una oferta a la vez por agente, con fan-out adaptativo.
2. **Las llamadas vivas se cerraban cuando todos los agentes estaban ocupados.** Se cambió para que vuelvan a la cola.
3. **Cada webhook nuevo bloqueaba la llamada más antigua de la cola** por una regla de orden de llegada explícita. El webhook tardaba 9,8 s (p50). La regla se eliminó porque el orden ya lo garantiza el reparto a agentes libres.
4. **`SKIP LOCKED` bloqueaba a todos los candidatos.** Con 500 agentes libres, los demás despachos no veían a nadie y las llamadas tardaban 5,1 s en sonar. Ahora solo se bloquea a los elegidos, y bajó a 1,6–2,9 s.
5. **El webhook esperaba el despacho.** Se volvió asíncrono, con concurrencia limitada y recuperación de llamadas huérfanas.

## Cómo respondería la arquitectura a más tráfico

| Si crece… | Primer límite | Qué haría |
| --- | --- | --- |
| Webhooks por segundo | CPU de un proceso de Node | Más instancias detrás de un balanceador; ya está preparado para varias (ver [ARCHITECTURE.md](ARCHITECTURE.md#escalabilidad)) |
| Llamadas en cola simultáneas | Concurrencia de despacho | Subir `DISPATCH_CONCURRENCY` junto con `DATABASE_POOL_SIZE`, o pasar el despacho a una cola compartida entre instancias |
| Conexiones a PostgreSQL | `max_connections` | PgBouncer en modo transacción |
| Sockets de agentes | Memoria y CPU por instancia | Más instancias; el adaptador de Redis ya entrega los mensajes entre ellas |
| Histórico de eventos | Tamaño de `call_events` | Particionar por fecha y mover la analítica a un stream |
