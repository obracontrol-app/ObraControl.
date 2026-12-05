# Revisión técnica de cobros — ObraControl 1.7

Fecha: 4 de diciembre de 2026  
Rama revisada: `version-1.7-desarrollo`  
Alcance: revisión estática del código y contraste con la documentación vigente de Mercado Pago. No se ejecutaron pagos ni pruebas end-to-end.

## Resultado

La estructura general del flujo coincide con el modelo actual de Checkout Pro Orders:

- Crear la order con `POST /v1/orders`.
- Usar `type: online`, `processing_mode: manual` y `capture_mode: automatic_async`.
- Redirigir al comprador mediante `checkout_url`.
- Recibir el tópico `order`, validar `x-signature` y consultar la order desde el backend antes de acreditar.
- Usar `external_reference` para asociar la order al cobro interno.
- Acreditar mediante la RPC transaccional e idempotente.

Referencias oficiales:
- Modelo de integración y modos de procesamiento: https://www.mercadopago.com.ar/developers/es/docs/checkout-api-orders/integration-model
- Crear order de Checkout Pro: https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro/create-order/post
- Notificaciones y firma: https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/notifications
- Estados y reembolsos: https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/payment-management/status/order-status

## Controles presentes en el código

- El inicio de checkout exige una sesión válida.
- El backend obtiene precio y plan desde `public.plans`; no confía en el importe enviado por el navegador.
- Empresa está bloqueado también en el servidor.
- La clave de Mercado Pago y la service-role key solo se leen desde secretos del backend.
- El webhook valida HMAC antes de consultar la order.
- La acreditación comprueba moneda e importe, bloquea el cobro y evita reutilizar el mismo ID de transacción.
- La función SQL limita su ejecución a `service_role`.
- El modo de simulación de Preview no llama a Mercado Pago ni escribe pagos simulados en Supabase.

## Pendientes antes de desplegar

1. **Prueba real en Sandbox:** crear una order desde Preview y comprobar que Mercado Pago devuelve `checkout_url`.
2. **Webhook:** simular el tópico `order` desde el panel de Mercado Pago y confirmar firma válida, lectura de la order y respuesta HTTP exitosa.
3. **Idempotencia:** reenviar la misma notificación y verificar que el período no se extienda dos veces.
4. **Estados:** probar aprobado, pendiente/en proceso, rechazado, cancelado, reembolso total y parcial.
5. **Entorno:** comprobar que `live_mode` de la notificación y el entorno de credenciales coincidan; agregar una validación explícita en el webhook antes de producción.
6. **Suscripción existente:** definir y probar qué ocurre cuando una persona compra durante su período de prueba o cuando tiene una suscripción legacy.
7. **Seguridad Supabase:** revisar los avisos del asesor, especialmente la función `rls_auto_enable()`, antes de aplicar cualquier migración.
8. **Datos:** confirmar que el registro de pago y la suscripción se actualizan juntos y que no se alteran cuentas legacy durante pruebas.
9. **Operación:** definir procedimiento de soporte para reembolsos y contracargos; el código actual marca reembolsos para revisión administrativa, pero no automatiza la baja del acceso.

## Estado de despliegue

- No se aplicó la migración `202612040001_billing_payments.sql`.
- No se desplegaron Edge Functions.
- No se configuró el webhook.
- No se procesaron pagos.
- No se modificó `main`, producción ni los datos reales.

**Conclusión:** la integración está bien encaminada a nivel de estructura, pero todavía no está certificada para producción. Mantener el PR en borrador hasta completar las pruebas de Sandbox y los controles pendientes.


## Segunda pasada — riesgos operativos detectados

La documentación oficial consultada confirma que Checkout Pro Orders envía el evento con `type: "order"`, `data.id`, `live_mode` y `action`; el parámetro `data.id` también llega en la URL. El webhook actual acepta esa forma y valida la firma antes de consultar la order. La documentación muestra además que un reembolso parcial mantiene `status: processed` y usa `status_detail: partially_refunded`, caso que el código contempla.

Referencias específicas:
- Ejemplo de payload, query params y firma: https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/notifications
- Estados y reembolsos: https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/payment-management/status/order-status

### Riesgo a resolver antes de Sandbox

**Compras pendientes simultáneas:** cada llamada al endpoint crea un nuevo registro `billing_payments` y usa su UUID como nueva clave de idempotencia. Si el usuario toca dos veces el botón, reintenta tras un timeout o abre dos pestañas, pueden generarse dos orders diferentes para el mismo usuario y plan. Si ambas se pagan, la RPC puede aplicar dos períodos consecutivos. La idempotencia actual protege el reenvío de una misma order, pero no evita dos compras distintas iniciadas por error.

Tratamiento recomendado:
- Definir una política explícita para cobros pendientes por usuario.
- Evitar crear una segunda order mientras exista una pendiente vigente para el mismo usuario/plan/período, o reutilizar la order pendiente.
- Aplicar el control de concurrencia en backend/base de datos, no solo deshabilitando el botón del navegador.
- Definir cómo cancelar o expirar una order anterior y cómo conciliar una notificación tardía.

### Controles adicionales recomendados

- Validar explícitamente `live_mode` contra un secreto de entorno configurado (`test`/ `production`) antes de acreditar; no depender únicamente de que la firma sea válida.
- Validar que la order consultada corresponda al vendedor/aplicación esperados cuando la respuesta de Mercado Pago exponga esos identificadores.
- Si el usuario ya tiene una suscripción activa o trial, mostrar claramente si la nueva compra renueva desde el vencimiento actual o reemplaza el plan; conservar una política consistente y probada.
- Agregar una pantalla/operación administrativa de conciliación para pagos cobrados cuyo webhook no haya podido completar la activación.
- Registrar el identificador de notificación/evento y resultado de procesamiento para facilitar auditoría, sin guardar secretos ni datos sensibles innecesarios.

### Decisión

No desplegar todavía las funciones ni aplicar la migración. Resolver primero el control de orders pendientes y el control de entorno; luego realizar pruebas de Sandbox con una cuenta compradora de prueba y una order real de prueba. La interfaz de simulación local no sustituye esas pruebas.


## Tercera pasada — mitigaciones incorporadas en desarrollo

En la rama `version-1.7-desarrollo` se agregaron cambios de código (todavía no desplegados):

- La creación de checkout ahora reserva el cobro mediante `reserve_obracontrol_payment`, con bloqueo transaccional por usuario.
- Un usuario no puede tener dos órdenes de Mercado Pago pendientes al mismo tiempo; una solicitud del mismo plan y período reutiliza el mismo registro, UUID y clave `X-Idempotency-Key`.
- Si intenta iniciar otro plan/período mientras existe un pago pendiente, el backend devuelve conflicto y no crea una segunda orden.
- Se guarda el `checkout_url` para permitir reanudar el mismo checkout.
- El webhook requiere `MERCADOPAGO_EXPECT_LIVE_MODE` y compara su valor con `order.live_mode` antes de procesar.

### Pruebas aún obligatorias

- Ejecutar dos llamadas simultáneas y confirmar que Mercado Pago recibe una sola orden.
- Repetir la solicitud después de un timeout y verificar que se reutilice la misma clave de idempotencia.
- Confirmar que un pago pendiente no pueda ser reemplazado por otro plan sin resolver el anterior.
- Probar el webhook con `live_mode=false` y `live_mode=true` contra configuraciones opuestas; ambos casos deben ser rechazados.
- Probar la llegada del webhook antes de que la Edge Function guarde el enlace de checkout.
- Definir un proceso administrativo para resolver órdenes pendientes abandonadas o sin enlace recuperable. No se debe expirar automáticamente una orden sin consultar primero su estado al proveedor.

Estas modificaciones son código preparado para revisión. La migración no fue aplicada, las funciones no fueron desplegadas y no hubo llamadas a Mercado Pago ni cambios en producción.


## Validación técnica — 4 de diciembre de 2026

- La Preview de Vercel para `version-1.7-desarrollo` terminó en estado `READY`: https://obracontrol-6f34gcm6d-obracontrol-app-2787.vercel.app
- La rama está 51 commits por delante de `main`; no hay commits por delante de main en sentido inverso.
- La base Supabase consultada no contiene la tabla `billing_payments` ni las RPC de esta migración; `list_migrations` no muestra migraciones aplicadas. Esto confirma que el código nuevo aún no modificó la base.
- Se detectó y corrigió en desarrollo un orden inconsistente de bloqueos entre `reserve_obracontrol_payment` y `apply_obracontrol_payment`: ambas funciones ahora adquieren primero el advisory lock del usuario (mismo namespace) y luego bloquean la fila del cobro. Esto reduce el riesgo de deadlock entre checkout y webhook.

### Resultado de la validación

La Preview compila y está disponible. La migración y funciones pasaron revisión estática de estructura y delimitadores; la base de datos permanece sin cambios. Todavía no es una validación funcional completa: no se pudo probar el checkout real de Sandbox ni el webhook porque la migración y las Edge Functions no están desplegadas. Tampoco se ejecutaron pruebas de concurrencia contra PostgreSQL.

### Siguiente paso seguro

Preparar una base de pruebas aislada (proyecto Supabase de prueba) y desplegar allí únicamente la migración y funciones de Sandbox. Si no hay un proyecto aislado disponible, no aplicar DDL ni desplegar funciones en el proyecto que contiene los datos actuales. Antes de Sandbox, completar la revisión de la firma del webhook y las respuestas de error/timeout de Orders API.


## Cuarta pasada — protección de cuentas existentes

Se endureció la RPC `apply_obracontrol_payment` en la migración aún no aplicada:

- Un cobro en estado `rejected` ya no puede acreditarse mediante una notificación posterior.
- La RPC rechaza la activación cuando la suscripción del usuario está en estado `legacy` o conserva `legacy_until`. La transición de cuentas legacy queda separada y requerirá una decisión comercial y una operación explícita; no se borra ni se reemplaza por una compra ordinaria.
- Estas validaciones ocurren en PostgreSQL, no dependen de la interfaz ni del webhook.

La comprobación fue estática sobre el archivo SQL de la rama. No se ejecutó contra la base porque el único proyecto Supabase disponible es el que contiene los datos actuales.


## Quinta pasada — alcance real de validación y entorno aislado

Se confirmó que la cuenta Supabase solo tiene un proyecto disponible: ObraControl (`uprvpspbbvywfhkyogiu`), en estado saludable. No existe un segundo proyecto de pruebas ni una rama de base de datos. Por seguridad, no se aplicaron migraciones ni se desplegaron funciones en el proyecto que contiene los datos reales.

La rama de desarrollo contiene ahora también el bloqueo de acreditación para suscripciones legacy y pagos rechazados. Esto se verificó leyendo la migración y comprobando los fragmentos de control; aún no se ha ejecutado en PostgreSQL.

**Límite de esta etapa:** la Preview web está construida, pero la integración de pagos sigue sin validación funcional end-to-end. Para probarla de verdad hará falta un proyecto Supabase aislado, con credenciales Sandbox y datos ficticios. No se crearán proyectos o ramas con costo sin acordarlo previamente.


## Sexta pasada — entorno de pruebas aislado (5 de diciembre de 2026)

- Se creó el proyecto Supabase `ObraControl-Pruebas` (`ctzejqvtcvnbuyeehgjv`) con costo informado de US$0/mes.
- Se aplicaron en orden las cinco migraciones de desarrollo: esquema inicial, facturación, optimización RLS, índices de claves foráneas y pagos sin presupuesto asociado.
- Se confirmó que `payments.budget_id` es nullable y que las políticas RLS de `payments` y `billing_payments` filtran por `auth.uid()`.
- El asesor Supabase completó las comprobaciones de seguridad, rendimiento y salud sin alertas de seguridad. Permanecen avisos informativos de índices sin uso, esperables en una base recién creada sin carga de trabajo.
- Se corrigió el enrutamiento de conexión del frontend en la rama de desarrollo: las vistas previas Vercel de ObraControl apuntan al proyecto Supabase de pruebas, mientras que el dominio estable conserva la URL y clave de producción. No se copiaron datos de producción.

### Pendiente para validar end-to-end

- Ejecutar pruebas transaccionales de autenticación/RLS con usuarios ficticios y rollback.
- Desplegar `create-checkout-preference` y `mercadopago-webhook` solo en el proyecto de pruebas.
- Configurar Access Token de prueba, firma de Webhook de prueba y `MERCADOPAGO_EXPECT_LIVE_MODE=false` como secretos del backend.
- Verificar la orden de prueba, la firma y los estados approved/pending/rejected/canceled/refunded, además de idempotencia.
- No se ha desplegado ninguna Edge Function, no se ha configurado webhook, no se ha procesado ningún pago y no se modificó el proyecto de producción.


## Séptima pasada — aislamiento de Preview y despliegue en Sandbox (5 de diciembre de 2026)

- Se modificó `index.html`: los hostnames de Preview de Vercel para este proyecto usan la URL y clave publicable de `ObraControl-Pruebas`; el hostname estable `obracontrol-pearl.vercel.app` conserva la conexión original de producción. La clave publicable de pruebas no es un secreto de servidor.
- Se aplicó la migración correctiva `allow_payments_without_budget` en Supabase de pruebas. La columna `payments.budget_id` quedó nullable, en concordancia con el formulario y su FK compuesta.
- Se ejecutó una prueba SQL dentro de una transacción con dos identidades ficticias: usuario A insertó un cliente y un pago sin presupuesto; usuario A vio ambos registros; usuario B vio cero registros de A. El `ROLLBACK` revirtió la prueba, sin dejar usuarios ni registros persistentes.
- Se desplegaron únicamente en `ObraControl-Pruebas` las funciones `create-checkout-preference` (JWT requerido) y `mercadopago-webhook` (JWT desactivado porque verifica firma propia). Ambas figuran ACTIVE v1.
- No se configuró todavía `MERCADOPAGO_WEBHOOK_SECRET` ni `MERCADOPAGO_EXPECT_LIVE_MODE` en el proyecto de pruebas. El checkout tampoco tiene configurado el Access Token de prueba en ese proyecto. Por ello no se hicieron llamadas a Orders API ni pruebas de cobro.
- La lista de variables de Vercel para Preview no mostró valores; el frontend no requiere secretos de Mercado Pago en Vercel.

### Estado de validación

La separación Preview/Supabase está implementada en la rama, pero falta confirmar el nuevo deployment de Vercel y hacer login de navegador. La RLS pasó una prueba transaccional de aislamiento entre dos identidades. Las Edge Functions están desplegadas pero todavía no operativas para Mercado Pago hasta cargar los secretos de Sandbox y probar el webhook firmado.

No hubo cambios en `main`, en la base de producción ni en los pagos reales.


## Octava pasada — comprobaciones funcionales de base y despliegue (5 de diciembre de 2026)

- Se probó el alta de dos usuarios ficticios en una transacción reversible. El trigger `on_auth_user_created_obracontrol` creó automáticamente una suscripción de prueba `trialing` para el primer usuario.
- Bajo el rol `authenticated`, usuario A insertó un cliente y un pago con `budget_id = NULL`; A pudo ver ambos registros y usuario B obtuvo cero filas para esos registros. La transacción terminó en `ROLLBACK`.
- Consulta posterior confirmó cero usuarios, clientes o pagos de prueba residuales.
- Se confirmó que el checkout exige JWT y el webhook no exige JWT porque valida su propia firma HMAC. El webhook quedó actualizado a versión 2 e incluye aceptación de variantes del tópico Orders `order`, `orders` y `orders_v2`.
- Vercel Preview para la rama quedó en estado `READY`: https://obracontrol-3vigw1lqr-obracontrol-app-2787.vercel.app
- Los chequeos Supabase de seguridad, rendimiento y salud terminaron completos sin hallazgos con severidad warning o superior.

### Bloqueo restante antes de probar un cobro

El proyecto Supabase de pruebas aún necesita sus propios secretos backend: `MERCADOPAGO_ACCESS_TOKEN` de prueba, `MERCADOPAGO_WEBHOOK_SECRET` del webhook de prueba y `MERCADOPAGO_EXPECT_LIVE_MODE=false`. No se debe reutilizar ni copiar automáticamente el token de producción. La conexión de Vercel Preview no tiene variables específicas de Mercado Pago y no las necesita: las Edge Functions leen los secretos del proyecto Supabase de pruebas.

La Preview no pudo inspeccionarse mediante el lector web automatizado; el deployment está `READY`, pero falta login visual desde el navegador del usuario y probar checkout/webhook con credenciales Sandbox. Ningún pago real se creó.
