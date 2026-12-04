# ObraControl 1.7 — preparación de cobros

Esta rama agrega la interfaz de suscripciones, el registro de cobros, el endpoint autenticado de inicio de Checkout Pro y el webhook de confirmación. No se despliega automáticamente ni activa cobros hasta completar la configuración descrita abajo.

## 1. Aplicar migración

En Supabase SQL Editor, ejecutar el contenido de:
supabase/migrations/202612040001_billing_payments.sql

La migración crea public.billing_payments, permite a cada usuario leer solamente sus propios pagos y deja las escrituras reservadas al backend. También agrega public.apply_obracontrol_payment, que acredita el cobro y actualiza la suscripción en una sola transacción.

## 2. Configurar secretos de Supabase

Configurar en Edge Function Secrets (no en el HTML, no en GitHub y nunca en variables públicas):

- MERCADOPAGO_ACCESS_TOKEN: Access Token de la aplicación de Mercado Pago (credencial de prueba primero).
- MERCADOPAGO_WEBHOOK_SECRET: clave secreta de firma de Webhooks de esa aplicación.
- SUPABASE_SERVICE_ROLE_KEY: service role key del proyecto Supabase.

Supabase proporciona SUPABASE_URL y SUPABASE_ANON_KEY al entorno de Edge Functions. No publicar la service role key.

## 3. Desplegar Edge Functions

Desde el directorio del proyecto, con Supabase CLI y el proyecto vinculado:

    supabase functions deploy create-checkout-preference
    supabase functions deploy mercadopago-webhook --no-verify-jwt

La configuración supabase/config.toml establece verify_jwt = false para el webhook. El endpoint de checkout mantiene JWT obligatorio.

## 4. Configurar Mercado Pago

En la aplicación de Mercado Pago:

- Configurar Webhooks para eventos de pagos.
- URL de notificación: https://uprvpspbbvywfhkyogiu.supabase.co/functions/v1/mercadopago-webhook
- Copiar el secreto de firma de Webhooks al secreto MERCADOPAGO_WEBHOOK_SECRET.
- Usar credenciales de prueba hasta terminar pruebas de pago aprobado, rechazado, pendiente y reintentos.

El webhook verifica la firma, consulta el pago directamente en Mercado Pago, valida moneda e importe y solo entonces acredita la suscripción. La acreditación es transaccional e idempotente.

## Estado de configuración al 4 de diciembre de 2026

- Esta guía describe el despliegue pendiente: las funciones todavía no están desplegadas en Supabase y la migración de cobros no fue aplicada.
- La Preview de Vercel se construye desde `version-1.7-desarrollo`; no se necesitan secretos de Mercado Pago en Vercel.
- Las credenciales de Mercado Pago y las claves administrativas de Supabase deben permanecer exclusivamente en los secretos del backend.
- El proyecto usa actualmente las variables heredadas `SUPABASE_ANON_KEY` y `SUPABASE_SERVICE_ROLE_KEY` en las funciones. Supabase anunció que las claves heredadas siguen funcionando hasta el final de 2026; antes de un lanzamiento posterior hay que migrar el backend a las nuevas claves publishable/secret y adaptar la autenticación de las Edge Functions. No desactivar las claves heredadas mientras haya código que dependa de ellas.

## 5. Vercel Preview y pruebas

Desplegar esta rama como Preview, no producción. Verificar:

1. Ingreso con cuenta existente y visualización del plan.
2. Precios leídos de public.plans.
3. Inicio de checkout para cada plan y período.
4. Webhook con pago de prueba aprobado; comprobar que el estado cambie a active y se establezca el vencimiento.
5. Webhook repetido; comprobar que no extienda dos veces la suscripción.
6. Pago rechazado/pendiente; no activar la suscripción.
7. Cuenta vencida; consultar datos y descargar PDF, pero no crear/editar/eliminar.
8. Confirmar que main, la versión 1.6 y los datos preexistentes no hayan cambiado.

## Notas pendientes antes de producción

- No activar legacy_until hasta que se anuncie el lanzamiento comercial y se acuerde la transición de 30 días.
- Revisar el dominio final y URLs de retorno antes de habilitar cobros reales.
- Ejecutar pruebas end-to-end con credenciales de prueba y revisar logs de Edge Functions.
- El plan Empresa no debe publicitar usuarios/equipos/reportes como disponibles hasta desarrollar esas funciones.
- No se incluye aún pago por transferencia ni revisión de comprobantes.
