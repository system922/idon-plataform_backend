# Limitaciones de Neon Free en desarrollo

Lectura de Neon para `idon-control-dev` (`rough-dream-84402529`):

- Plan: `free_v3`.
- Historial PITR: 21 600 segundos, equivalentes a 6 horas.
- Backup schedules: no disponibles en Free; el horario de la rama estaba vacío.
- Snapshots manuales: límite de uno; el cupo está ocupado por `snap-lingering-surf-bdiaj690`.
- No se creó otro snapshot ni se intentó activar un horario.
- La lectura posterior confirmó que el snapshot sigue siendo el único manual y que no se crearon ramas de restauración.

La preferencia de frecuencia/retención puede conservarse en `public.backup_config`, pero no equivale a un horario activo de Neon. PITR permanece separado del schedule. Retención y capacidades de producción no se deben inferir a partir del plan de desarrollo; hay que consultar ese proyecto solo cuando se autorice la fase de producción.
