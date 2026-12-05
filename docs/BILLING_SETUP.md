# ObraControl 1.7 — preparación de cobros

Esta rama prepara la interfaz de suscripciones, el registro de cobros, el inicio autenticado de Checkout Pro mediante Orders API y el webhook de confirmación. No se despliega automáticamente ni activa cobros hasta completar la configuración y las pruebas.

## 1. Aplicar migración

En un proyecto Supabase de desarrollo limpio, aplicar en orden todas las migraciones de `supabase/migrations/`:

- `202612040000_initial_schema.sql` (estructura base, RLS y planes).
- `202612040001_billing_payments.sql` (órdenes y acreditación de cobros).
- `202612040002_rls_policy_performance.sql` (políticas RLS optimizadas).
- `202612040003_foreign_key_indexes.sql` (índices de claves foráneas).
- `202612040004_allow_payments_without_budget.sql` (permite registrar pagos sin presupuesto asociado).

No aplicar estas migraciones en producción hasta contar con respaldo y autorización explícita.

La migración crea public.billing_payments, permite a cada usuario leer solamente sus propios pagos y reserva las escrituras al backend. También agrega public.reserve_obracontrol_payment, que serializa por usuario la creación de checkout y reutiliza una order pendiente del mismo plan/período, y public.apply_obracontrol_payment, que acredita el cobro y actualiza la suscripción en una sola transacción. La tabla guarda el identificador de la order, el enlace de checkout y el identificador de la transacción de pago de Mercado Pago.

No aplicar esta migración en producción hasta contar con respaldo y autorización explícita.

## 2. Configurar secretos de Supabase

Configurar en Edge Function Secrets (nunca en el HTML, GitHub ni variables públicas):

- MERCADOPAGO_ACCESS_TOKEN: Access Token de la aplicación de Mercado Pago; usar primero el de prueba.
- MERCADOPAGO_WEBHOOK_SECRET: firma secreta de Webhooks de la misma aplicación y ambiente.
- MERCADOPAGO_EXPECT_LIVE_MODE: `false` para Sandbox/prueba; `true` únicamente al configurar producción.
- SUPABASE_SERVICE_ROLE_KEY: clave administrativa del proyecto Supabase.

SUPABASE_URL y SUPABASE_ANON_KEY son variables provistas por Supabase al entorno de Edge Functions. No publicar la service role key.

## 3. Desplegar Edge Functions

Desplegar en un entorno Supabase de prueba, después de aplicar la migración:

    supabase functions deploy create-checkout-preference
    supabase functions deploy mercadopago-webhook --no-verify-jwt

El nombre create-checkout-preference se conserva por compatibilidad con el frontend actual, pero su implementación ahora crea una order con la API de Checkout Pro Orders y devuelve checkout_url. El webhook valida la firma, consulta GET /v1/orders/{id}, comprueba que `live_mode` coincida con `MERCADOPAGO_EXPECT_LIVE_MODE`, valida moneda e importe y solo acredita orders procesadas con transacción válida. El inicio de checkout reserva el pago bajo bloqueo por usuario y reutiliza la misma order pendiente para evitar dobles órdenes por clics repetidos.

## 4. Configurar Mercado Pago en modo Prueba

En la aplicación de Mercado Pago, seleccionar el ambiente Prueba:

- Activar y usar las credenciales de prueba.
- En Configuración de Webhooks, configurar la URL:
  https://uprvpspbbvywfhkyogiu.supabase.co/functions/v1/mercadopago-webhook
- Seleccionar el evento **Order (Mercado Pago)**.
- Guardar y copiar la firma secreta generada al secreto MERCADOPAGO_WEBHOOK_SECRET.
- Mantener el Access Token de prueba en MERCADOPAGO_ACCESS_TOKEN.

No seleccionar producción ni habilitar cobros reales durante estas pruebas.

## 5. Vercel Preview y pruebas

Desplegar esta rama como Preview, nunca producción. Verificar:

1. Inicio de sesión con cuenta de prueba y visualización del plan.
2. Precios leídos de public.plans.
3. Inicio de checkout de cada plan y período; la función debe devolver checkout_url de Orders.
4. Hacer dos solicitudes simultáneas del mismo plan: deben reutilizar un único registro y una única order.
5. Intentar otro plan mientras existe un pago pendiente: debe devolver conflicto y no crear otra order.
6. Confirmar que el webhook rechace una order cuyo `live_mode` no coincida con el secreto configurado.
7. Pago de prueba aprobado y webhook Order: comprobar que se active el período.
8. Reenvío del mismo webhook: comprobar que no extienda dos veces la suscripción.
9. Pago rechazado, cancelado o pendiente: no activar la suscripción.
10. Reembolso total/parcial: registrar y requerir revisión administrativa.
11. Cuenta vencida: consultar datos y descargar PDF, pero no crear/editar/eliminar.
12. Confirmar que main, la versión 1.6 y los datos preexistentes no hayan cambiado.

## Estado de configuración al 4 de diciembre de 2026

- La migración todavía no fue aplicada y las Edge Functions todavía no fueron desplegadas.
- La reserva de checkout evita más de una order pendiente por usuario; el webhook exige coincidencia explícita del ambiente mediante `MERCADOPAGO_EXPECT_LIVE_MODE`.
- La integración de Checkout Pro está siendo adaptada a Orders API, que Mercado Pago recomienda para integraciones nuevas.
- La Preview de Vercel se construye desde version-1.7-desarrollo; no se necesitan secretos de Mercado Pago en Vercel.
- Las credenciales de Mercado Pago y las claves administrativas de Supabase deben permanecer exclusivamente en los secretos del backend.
- El proyecto usa actualmente las variables heredadas SUPABASE_ANON_KEY y SUPABASE_SERVICE_ROLE_KEY en las funciones. Antes de un lanzamiento posterior hay que revisar la migración a las nuevas claves publishable/secret y adaptar la autenticación de las Edge Functions. No desactivar las claves heredadas mientras haya código que dependa de ellas.

## Notas pendientes antes de producción

- No activar legacy_until hasta que se anuncie el lanzamiento comercial y se acuerde la transición de 30 días.
- Revisar el dominio final y URLs de retorno antes de habilitar cobros reales.
- Ejecutar pruebas end-to-end con credenciales de prueba y revisar logs de Edge Functions.
- El plan Empresa no debe publicitar usuarios/equipos/reportes como disponibles hasta desarrollar esas funciones.
- No se incluye aún pago por transferencia ni revisión de comprobantes.


## Entorno aislado de pruebas — 5 de diciembre de 2026

Proyecto Supabase de pruebas: `ObraControl-Pruebas` (`ctzejqvtcvnbuyeehgjv`), URL `https://ctzejqvtcvnbuyeehgjv.supabase.co`. Las cinco migraciones anteriores ya están aplicadas allí. Se verificó que `payments.budget_id` permite NULL y que RLS y los controles de seguridad están activos.

La rama `version-1.7-desarrollo` configura la conexión del frontend para que las URLs Preview de Vercel utilicen este proyecto aislado; el dominio estable de producción mantiene su conexión original. No se copiaron datos personales ni se desplegaron funciones de pago todavía.

Pendiente: crear usuario(s) ficticio(s), ejecutar pruebas RLS con transacción reversible, cargar secretos de Mercado Pago Sandbox en el proyecto de pruebas, desplegar las dos Edge Functions allí y probar órdenes y webhooks. La firma secreta del webhook aún no está configurada. No activar pagos reales.
