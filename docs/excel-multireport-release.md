# Candidata multirreporte Excel

No ejecutar cambios contra producción desde la rama candidata.

- Compatibilidad de lectura: originalExcelFile y excelAuditSummary se conservan. El arreglo excelReports registra sólo reportes nuevos.
- Retiro y reemplazo archivan el original; no llaman a eliminación de Storage. No se retiran reportes con comprobantes vinculados; no se permite vaciar un borrador. El original histórico sin procedencia verificable permanece protegido.
- Límite técnico: 100 reportes por folio, incluyendo archivados; 15 MB por archivo.
- Pruebas: npm ci; npm run lint; npm run build; npx --no-install tsx --test tests/excel-multireport.test.ts.
- SQL: scripts/sql/test-excel-multireport-guard.sql requiere una base descartable nueva llamada dimer_excel_test, jamás producción.
- Antes de publicar: verificar respaldo y restauración, ejecutar pruebas SQL y de interfaz en un ambiente con Supabase/Storage separado, comprobar folios antiguos, carga de tres reportes, descarga por Finanzas, conciliación, cierre, reembolso y sesiones simultáneas. Medir latencia de auditoría.
- Instalar el guard SQL sólo tras validación, antes de habilitar el cliente. No ejecutar migraciones ni pruebas destructivas sobre datos reales.
- Después de crear expedientes multirreporte, no regresar a un backend antiguo que ignore el arreglo ni eliminar el guard como procedimiento de rollback: usar una versión compatible, o dejar el expediente en solo lectura hasta corregir el problema.

- El reporte anterior puede retirarse mediante archivo lógico creado por el servidor. Sus partidas se mantienen por falta de trazabilidad; al reimportar, se reutilizan coincidencias exactas inequívocas previa confirmación. No probar en Preview conectado a la BD productiva antes de validar y coordinar la activación.
