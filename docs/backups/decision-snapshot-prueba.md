# Decisión sobre el snapshot de prueba

**Decisión en esta ejecución: conservarlo.**

- Snapshot: `snap-lingering-surf-bdiaj690`.
- Nombre: `idon-control-dev-backup-integration-test-20261222`.
- Branch fuente: `br-steep-snow-bde2aul4`.
- Sigue ocupando el único cupo de snapshot manual del plan Free.
- No se borró ni se cambió el snapshot. No se intentó liberar el cupo.
- La auditoría de desarrollo registra `executionPath: Neon MCP direct development verification` y `appEndpointTested: false`; no atribuye la creación a `POST /api/admin/backups`.
- La consulta de solo lectura más reciente a Neon confirmó que sigue siendo el único snapshot manual. La lista de branches del proyecto dev solo devolvió `br-steep-snow-bde2aul4`; no se creó ninguna rama de restauración.

No hay autorización explícita para borrar el snapshot. Para liberar el cupo, el propietario debe confirmar expresamente la eliminación de este ID. Hasta entonces, no se debe reintentar la creación manual.
