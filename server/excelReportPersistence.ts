import { supabase } from './supabase.js';

/** Falla de forma segura si el guard de concurrencia aún no fue instalado. */
export async function assertExcelReportPersistenceReady(): Promise<void> {
  const { data, error } = await supabase.rpc('dimer_excel_multireport_ready');
  if (error || data !== true) throw new Error('La carga múltiple de Excel todavía no está habilitada en esta base de datos. No se modificó el expediente.');
}
