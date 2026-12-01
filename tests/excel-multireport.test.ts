import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import XLSX from 'xlsx';
import type { ExpenseExcelReport, ExpenseItem, ExpenseVerification } from '../src/types.js';
import { parseDimerExpenseExcel } from '../server/excelImport.js';
import { archiveLegacyExcel, validateExcelReports, signExcelReport } from '../server/excelReportValidation.js';
import { DOCUMENTS_BUCKET, buildDocumentStoragePath } from '../server/documentStorage.js';
import { activeExcelReports, excelDeclaredTotal, excelReportsRevision, excelPeriodsOverlap, isSameExcel } from '../src/utils/excelReports.js';

process.env.JWT_SECRET = 'isolated-test-only-not-production';
const folio = 'VIAT-TEST';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function workbook(day:number, amount:number, config=true): Buffer {
  const wb = XLSX.utils.book_new();
  const dates = Array.from({length:7},(_,i)=>'2026-11-'+String(day+i).padStart(2,'0'));
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([
    ['', 'FECHA', ...dates, 'TOTAL'],
    ['', 'Comida',amount,0,0,0,0,0,0,amount],
    ['', 'TOTAL DE GASTOS',0,0,0,0,0,0,0,amount],
  ]),'REPORTE DE GASTOS MENSUAL');
  if(config) XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([
    ['PARAMETRO','VALOR'],
    ['PLANTILLA_ID','DIMER_REPORTE_GASTOS'],['HOJA_PRINCIPAL','REPORTE DE GASTOS MENSUAL'],
    ['FECHA_LABEL_CELL','B1'],['FECHA_COLUMNS','C:I'],['IMPORTE_COLUMNS','C:I'],
    ['ROW_TOTAL_COLUMN','J'],['TOTAL_GASTOS_LABEL_CELL','B3'],['TOTAL_GASTOS_CONTROL_CELL','J3'],
    ['ORIGINAL_FILE_REQUIRED','TRUE'],['STRICT_TEMPLATE_CHECK','TRUE'],['FECHA_HEADER_ROW','1'],
    ['CONCEPTO_COLUMN','B'],['EXPENSE_DATA_ROWS','2'],['CONTROL_ROWS','3'],
    ['IGNORE_ZERO_OR_BLANK','TRUE'],['CREATE_ITEM_PER_NONZERO_CELL','TRUE'],
    ['TOTAL_CALCULATION','SUM(EXPENSEITEM.AMOUNT)'],['CONCILIATION_TOLERANCE_MXN','0.01'],
    ['ROW','CONCEPTO','SECCION'],[2,'Comida','COMIDAS'],
  ]),'DIMER_CONFIG');
  return XLSX.write(wb,{bookType:'xlsx',type:'buffer'});
}
function parse(bytes:Buffer,name:string){
  return parseDimerExpenseExcel({fileName:name,fileSize:bytes.length,fileType:mime,dataUrl:'data:'+mime+';base64,'+bytes.toString('base64')});
}
function fixture(bytes:Buffer,name:string){
  const parsed = parse(bytes,name);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const file = {...parsed.originalExcelFile,sha256,dataUrl:'',storageBucket:DOCUMENTS_BUCKET,storagePath:buildDocumentStoragePath(folio,parsed.originalExcelFile.id,name)};
  const payload = {id:file.id,file,summary:parsed.excelAuditSummary,startDate:parsed.startDate,endDate:parsed.endDate};
  const report:ExpenseExcelReport = {...payload,proof:signExcelReport(folio,payload)};
  const items = parsed.items.map(i=>({...i,excelReportId:report.id})) as ExpenseItem[];
  return {report,items};
}
function existing(reports:ExpenseExcelReport[],items:ExpenseItem[]):ExpenseVerification {
  return {excelReports:reports,items} as ExpenseVerification;
}
const a=fixture(workbook(1,125.5),'Primera semana.xlsx');
const b=fixture(workbook(8,200),'Reporte (2).xlsx');
const c=fixture(workbook(15,300),'Primera semana.xlsx');
const add=(old:ExpenseExcelReport[], next:ExpenseExcelReport[], items:ExpenseItem[], oldItems:ExpenseItem[]=[]) =>
  validateExcelReports(folio,existing(old,oldItems),next,excelReportsRevision(old),items)!;

test('acepta nombres diferentes, estructura y rango correctos',()=>{
  assert.equal(a.report.summary.totalExcel,125.5);
  assert.equal(a.report.startDate,'2026-11-01');
  assert.equal(a.report.endDate,'2026-11-07');
  assert.equal(a.items[0].excelCellRef,'C2');
  assert.throws(()=>parse(workbook(1,10,false),'cualquier.xlsx'),/DIMER_CONFIG/);
});
test('tres reportes, incluso mismo nombre con contenido distinto, suman sin duplicar',()=>{
  const first=add([], [a.report],a.items);
  const second=add(first,[...first,b.report],[...a.items,...b.items],a.items);
  const third=add(second,[...second,c.report],[...a.items,...b.items,...c.items],[...a.items,...b.items]);
  assert.equal(third.length,3);
  assert.equal(excelDeclaredTotal(null,third),625.5);
  assert.equal(excelPeriodsOverlap(a.report,b.report),false);
  assert.equal(isSameExcel(a.report.file,c.report.file),false);
});
test('bloquea mismo contenido renombrado y celdas duplicadas',()=>{
  const bytes=workbook(1,12);
  const x=fixture(bytes,'uno.xlsx'),y=fixture(bytes,'otro.xlsx');
  assert.equal(isSameExcel(x.report.file,y.report.file),true);
  assert.throws(()=>add([],[x.report,y.report],[...x.items,...y.items]),/duplicado|existe/);
  assert.throws(()=>add([],[x.report],[...x.items,...x.items]),/duplicada/);
});
test('conserva originales, rechaza captura vieja, permite archivo lógico',()=>{
  const previous=add([],[a.report,b.report],[...a.items,...b.items]);
  assert.throws(()=>add(previous,[b.report],b.items),/omite/);
  assert.throws(()=>validateExcelReports(folio,existing(previous,[...a.items,...b.items]),previous,excelReportsRevision([]),[...a.items,...b.items]),/otra sesión/);
  const archived={...previous[0],archivedAt:'2026-12-01T12:00:00Z'};
  const next=add(previous,[archived,previous[1]],b.items,[...a.items,...b.items]);
  assert.equal(next.length,2);
  assert.equal(next[0].file.storagePath,previous[0].file.storagePath);
  assert.equal(activeExcelReports(next).length,1);
  assert.equal(excelDeclaredTotal(null,next),200);
  assert.equal(excelDeclaredTotal(a.report.summary,next),325.5);
  assert.throws(()=>add(previous,[archived,previous[1]],b.items,[{...a.items[0],pdfFile:a.report.file},...b.items]),/vinculados/);
});
test('rechaza metadatos manipulados y conserva gastos legítimos de mismo día e importe',()=>{
  assert.throws(()=>add([],[{...a.report,summary:{...a.report.summary,totalExcel:999}}],a.items),/validado/);
  const rows=[...a.items,{...a.items[0],id:'another',excelCellRef:'D2'}];
  const result=add([],[a.report],rows);
  assert.equal(result[0].summary.totalImported,251);
  assert.equal(result[0].summary.itemsCount,2);
});

test('retira reporte anterior sin perder original ni atribuir partidas históricas',()=>{
  const prior={...existing([],a.items),originalExcelFile:a.report.file,excelAuditSummary:a.report.summary};
  const archived=archiveLegacyExcel(prior,a.report.file.id,'2026-12-01T12:00:00Z');
  assert.equal(archived.legacyArchive,true);
  assert.equal(archived.file.storagePath,a.report.file.storagePath);
  assert.equal(archived.file.id,a.report.file.id);
  assert.equal(excelDeclaredTotal(null,[archived]),null);
  assert.throws(()=>archiveLegacyExcel(prior,'otro','2026-12-01T12:00:00Z'),/cambió/);
  const next=add([archived],[archived,a.report],a.items,a.items);
  assert.equal(next.length,2);
  assert.equal(excelDeclaredTotal(null,next),125.5);
  assert.throws(()=>add([], [archived],a.items),/histórico/);
});
