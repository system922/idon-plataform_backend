# Validación UI en desarrollo

## Compilación

`src/pages/admin_idon/BackupsManager.jsx` pasó el parser JSX de Babel disponible como dependencia transitiva de `react-scripts`. El intento de build completo quedó interrumpido por la instrucción de no continuar con build y no se reintentó; ver `build-frontend.md`.

También se comprobó que los archivos `.env*` del frontend no contienen `NEON_API_KEY`. La clave no debe configurarse como variable `REACT_APP_*` ni enviarse al navegador.

## Navegador

Se observó `http://localhost:3000/admin/backups` con una sesión `super_admin`. La página mostró **1 snapshot** (`snap-lingering-surf-bdiaj690`), tipo Manual, tamaño 88.2 MB, fecha y acción Restaurar; mostró 11 operaciones recientes (las filas visibles tenían estado Completado), el aviso de que schedule requiere un plan compatible y los controles de configuración (frecuencia, horario UTC, retención, activar y guardar).

El estado de lista, los avisos de PITR/plan Free y la presencia visual de los controles de configuración quedaron comprobados. No se pulsó **Crear backup** para evitar consumir un cupo adicional. La apertura del modal Restaurar fue interrumpida por actividad del usuario; no se envió la restauración. Tampoco se guardó la configuración. Se verificó en lectura que el snapshot permanece y no hay ramas nuevas. No se validaron los estados visuales `failed`/`pending`, el estado vacío ni el contenido del modal.

Al iniciar sesión, una llamada ajena a esta página (`GET /api/business-status/navigation`) devolvió 500 porque la cuenta no tenía negocio asociado. No impidió abrir backups; se documenta como incidencia separada y no se cambió código fuera del alcance permitido.

## Próximo paso

Con el navegador libre, abrir el modal Restaurar para revisar el aviso y cancelar sin enviar; guardar una preferencia de configuración solo si se autoriza el cambio en dev. No probar la creación manual mientras el snapshot consuma el único cupo. Las ramas desde snapshot/timestamp requieren autorización para crearlas y deben dejarse intactas.
