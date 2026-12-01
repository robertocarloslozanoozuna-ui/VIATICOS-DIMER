import type { ExpenseExcelReport, ExpenseFileAttachment, ExcelAuditSummary } from '../types.js';

export const activeExcelReports = (reports: ExpenseExcelReport[] = []) => reports.filter(r => !r.archivedAt).sort((a,b) => (a.startDate || '').localeCompare(b.startDate || '') || a.id.localeCompare(b.id));
export const excelReportsRevision = (reports: ExpenseExcelReport[] = []) => JSON.stringify(reports.map(r => [r.id,r.archivedAt || '']).sort((a,b) => a[0].localeCompare(b[0])));
export const isSameExcel = (a: ExpenseFileAttachment,b: ExpenseFileAttachment) => Boolean(a.id === b.id || (a.sha256 && b.sha256 && a.sha256 === b.sha256));
export function excelDeclaredTotal(legacy: ExcelAuditSummary | null | undefined,reports: ExpenseExcelReport[] = []): number | null {
  const active = activeExcelReports(reports);
  if (!legacy && !active.length) return null;
  return ((legacy ? Math.round(legacy.totalExcel*100) : 0) + active.reduce((sum,r) => sum + Math.round(r.summary.totalExcel*100),0))/100;
}
export function excelPeriodsOverlap(a: Pick<ExpenseExcelReport,'startDate'|'endDate'>,b: Pick<ExpenseExcelReport,'startDate'|'endDate'>): boolean {
  return Boolean(a.startDate && a.endDate && b.startDate && b.endDate && a.startDate <= b.endDate && b.startDate <= a.endDate);
}
