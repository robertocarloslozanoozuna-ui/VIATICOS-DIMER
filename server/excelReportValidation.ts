import crypto from 'crypto';
import type { ExpenseExcelReport, ExpenseItem, ExpenseVerification } from '../src/types.js';
import { excelReportsRevision,isSameExcel } from '../src/utils/excelReports.js';
import { buildDocumentStoragePath,DOCUMENTS_BUCKET } from './documentStorage.js';

type ReportPayload = Pick<ExpenseExcelReport,'id'|'file'|'summary'|'startDate'|'endDate'>;
export function signExcelReport(folio:string,r:ReportPayload):string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('No se configuró la firma de reportes Excel.');
  const f=r.file,s=r.summary;
  return crypto.createHmac('sha256',secret).update(JSON.stringify(['excel-report-v1',folio,r.id,f.id,f.sha256,f.name,f.size,f.type,f.storageBucket,f.storagePath,f.uploadedAt,s.totalExcel,s.filename,s.sizeBytes,s.uploadedAt,s.uploadedBy,s.sheetName,r.startDate||'',r.endDate||''])).digest('hex');
}
function validProof(folio:string,r:ExpenseExcelReport):boolean {
  return /^[a-f0-9]{64}$/.test(r.proof||'') && crypto.timingSafeEqual(Buffer.from(r.proof,'hex'),Buffer.from(signExcelReport(folio,r),'hex'));
}
/** Archivo histórico: no se inventa la procedencia de sus partidas. */
export function archiveLegacyExcel(existing: ExpenseVerification | null | undefined, expectedFileId: unknown, now: string): ExpenseExcelReport {
  const file = existing?.originalExcelFile;
  if (!file || typeof expectedFileId !== 'string' || file.id !== expectedFileId) {
    throw new Error('El reporte anterior cambió o ya no está activo. Actualiza el expediente.');
  }
  const summary = existing?.excelAuditSummary;
  return {
    id: 'legacy:' + file.id,
    file: {...file,dataUrl:''},
    summary: summary || {
      filename:file.name,sizeBytes:file.size,uploadedAt:file.uploadedAt,sheetName:'',
      totalExcel:0,totalImported:0,difference:0,itemsCount:0,reconciliationStatus:'DIFERENCIA_DETECTADA',
    },
    proof:'',
    archivedAt:now,
    legacyArchive:true,
    summaryUnavailable:!summary,
  };
}
// Archivar conserva los originales; jamás elimina un objeto de Storage.
export function validateExcelReports(folio:string,existing:ExpenseVerification|null|undefined,incoming:unknown,baseRevision:unknown,items:ExpenseItem[]):ExpenseExcelReport[]|undefined {
  const previous=existing?.excelReports||[];
  if(incoming===undefined){if(previous.length)throw new Error('Actualiza la página: el expediente contiene reportes múltiples.');return existing?.excelReports;}
  if(!Array.isArray(incoming)||incoming.length>100)throw new Error('Lista de reportes inválida (máximo 100 incluyendo archivados).');
  const reports=incoming as ExpenseExcelReport[];
  if(reports.some(r=>!r||typeof r.id!=='string'||!r.file||!r.summary))throw new Error('Reporte incompleto.');
  if(baseRevision!==excelReportsRevision(previous))throw new Error('Los reportes cambiaron en otra sesión. Recarga el expediente.');
  const seen=new Set<string>(),result:ExpenseExcelReport[]=[];
  for(const r of reports){
    if(seen.has(r.id))throw new Error('Reporte duplicado.');
    seen.add(r.id);
    if(r.archivedAt && (typeof r.archivedAt!=='string'||!Number.isFinite(Date.parse(r.archivedAt))))throw new Error('Fecha de archivo inválida.');
    const old=previous.find(p=>p.id===r.id);
    if(old){
      if(old.archivedAt&&r.archivedAt!==old.archivedAt)throw new Error('No se puede modificar un reporte archivado.');
      if(!old.archivedAt&&r.archivedAt&&(existing?.items||[]).some(i=>i.excelReportId===r.id&&(i.xmlFile||i.pdfFile||i.ticketFile)))throw new Error('El reporte tiene documentos vinculados. Revisa sus asociaciones antes de retirarlo.');
      result.push({...old,...(r.archivedAt?{archivedAt:old.archivedAt||r.archivedAt}:{})});continue;
    }
    if(r.legacyArchive || r.summaryUnavailable || r.archivedAt) throw new Error('No se puede registrar directamente un archivo histórico.');
    const f=r.file;
    if(!/^[a-f0-9]{64}$/.test(f.sha256||'')||r.id!==f.id||f.id!=='excel_'+f.sha256!.slice(0,24)||f.storageBucket!==DOCUMENTS_BUCKET||f.storagePath!==buildDocumentStoragePath(folio,f.id,f.name)||!(/\.xlsx$/i.test(f.name))||f.size<=0||f.size>15*1024*1024||!Number.isFinite(r.summary.totalExcel)||r.summary.totalExcel<0||!validProof(folio,r))throw new Error('El reporte no corresponde a un Excel validado de este expediente.');
    if((existing?.originalExcelFile&&isSameExcel(existing.originalExcelFile,f))||previous.some(p=>!p.legacyArchive&&isSameExcel(p.file,f))||result.some(p=>!p.legacyArchive&&isSameExcel(p.file,f)))throw new Error('Este archivo ya existe en el expediente.');
    const linked=items.filter(i=>i.excelReportId===r.id);
    const totalImported=linked.reduce((sum,i)=>sum+Math.round(Number(i.amount)*100),0)/100;
    const difference=Math.abs(Math.round(r.summary.totalExcel*100)-Math.round(totalImported*100))/100;
    result.push({...r,file:{...f,dataUrl:''},summary:{...r.summary,totalImported,difference,itemsCount:linked.length,reconciliationStatus:difference<=.01?'CONCILIACION_CORRECTA':'DIFERENCIA_DETECTADA'}});
  }
  if(previous.some(r=>!seen.has(r.id)))throw new Error('La captura omite reportes existentes; no se guardaron cambios.');
  const cells=new Set<string>();
  for(const item of items){
    if(!item.excelReportId)continue;
    if(typeof item.amount !== 'number' || !Number.isFinite(item.amount) || item.amount < 0) throw new Error('Importe inválido en una partida Excel.');
    const report=result.find(r=>r.id===item.excelReportId),cell=item.excelReportId+':'+item.excelCellRef;
    if(!report||report.archivedAt||!item.excelCellRef||cells.has(cell))throw new Error('Partida Excel duplicada o sin reporte activo.');
    cells.add(cell);
  }
  for(const r of result)if(!r.archivedAt&&!items.some(i=>i.excelReportId===r.id))throw new Error('No se puede guardar un reporte activo sin partidas.');
  return result;
}
