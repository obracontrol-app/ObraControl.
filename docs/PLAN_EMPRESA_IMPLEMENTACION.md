# Plan de implementación — Plan Empresa (ObraControl 1.7)

## Objetivo
Habilitar espacios de trabajo compartidos para el plan Empresa, con hasta 5 usuarios por empresa, sin alterar el funcionamiento individual de Inicial y Profesional ni los datos existentes.

## Estado
Documento de diseño. No se aplicaron cambios en Supabase, no se migraron datos y no se habilitó la contratación del plan Empresa.

## Comportamiento esperado
- La cuenta que contrata Empresa se convierte en propietaria del espacio de trabajo.
- Hasta 5 usuarios activos en total, contando al propietario.
- El propietario puede invitar por correo, cancelar invitaciones y quitar miembros.
- La aceptación de una invitación vuelve a comprobar el cupo para evitar superar 5 usuarios.
- En la primera etapa, cada usuario puede pertenecer a un solo espacio Empresa.
- Roles iniciales: Propietario, Administrador y Colaborador.
- Propietario administra empresa, miembros y facturación; Administrador gestiona miembros y registros, pero no facturación ni propiedad; Colaborador trabaja con los registros operativos, sin administrar miembros ni facturación.
- Los permisos finos de eliminación por módulo se deben cerrar antes de activar el plan.

## Datos compartidos y compatibilidad
- Los miembros autorizados comparten clientes, presupuestos, materiales y pagos del espacio Empresa.
- Cada registro conserva la autoría del usuario que lo creó.
- Las cuentas individuales siguen viendo exclusivamente sus propios datos.
- La activación de Empresa no mezcla datos de cuentas distintas.
- Los datos individuales previos del propietario solo se asocian al espacio mediante una migración transaccional, reversible y validada.
- No borrar ni renombrar columnas existentes; conservar user_id para autoría y compatibilidad.

## Diseño técnico propuesto
- Crear workspaces para los espacios de trabajo y su propietario.
- Crear workspace_members para usuario, espacio, rol y estado de membresía.
- Crear workspace_invitations para invitaciones, vencimiento y estado; almacenar los tokens de forma segura.
- Añadir workspace_id nullable a clients, budgets, materials y payments.
- Agregar índices y restricciones para evitar membresías duplicadas, invitaciones activas duplicadas y más de un espacio por usuario en esta etapa.

## Seguridad
- Toda autorización se valida en PostgreSQL mediante RLS; ocultar botones en el navegador no es suficiente.
- Las políticas deben validar pertenencia activa y rol requerido.
- Aceptar invitaciones mediante una operación transaccional que valide token, correo autenticado, vencimiento, estado y cupo.
- Las funciones privilegiadas deben ser mínimas, usar search_path fijo y tener EXECUTE restringido.
- Nunca exponer service-role ni secretos en el frontend.
- Probar aislamiento entre empresas, cuentas individuales y miembros revocados.
- Revisar funciones SECURITY DEFINER existentes y los avisos del asesor de Supabase antes de desplegar.

## Interfaz
- Incorporar Mi equipo solo para Empresa.
- Mostrar plazas ocupadas de 5, miembros, roles y estado.
- Permitir invitar, reenviar o cancelar invitaciones y quitar miembros, con confirmación.
- Explicar quién es propietario y qué puede hacer cada rol.

## Secuencia segura
1. Auditar esquema, RLS y dependencias actuales de user_id.
2. Preparar migración aditiva, funciones y políticas RLS sin borrar datos.
3. Probar en desarrollo sin crear una rama paga de Supabase.
4. Implementar interfaz y flujo de invitaciones en version-1.7-desarrollo.
5. Probar cupos, roles, invitaciones vencidas o revocadas, aislamiento y preservación de datos.
6. Revisar facturación; Empresa sigue como Próximamente hasta validar todo.
7. Solicitar autorización antes de cualquier migración o despliegue de funciones en Supabase.

## Criterios de aceptación
- Máximo 5 usuarios activos por empresa, incluido el propietario.
- Un miembro revocado pierde acceso inmediatamente.
- Una cuenta ajena no puede leer ni modificar datos del espacio.
- Las cuentas individuales conservan su acceso actual.
- Los registros anteriores del propietario siguen presentes y relacionados correctamente.
- El plan Empresa permanece no contratable hasta completar y validar todos los criterios.