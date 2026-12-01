import type { Express, Request, Response } from 'express';
import crypto from 'crypto';
import { deflateRawSync, inflateRawSync } from 'zlib';
import { getRequest, updateRequest, recordAuditLog, getUserById, hasPermission } from './db.js';
import { getVerificationByFolio, getVerificationByFolioFast, saveVerification, saveVerificationFast, listAllVerificationSummaries, findFileById } from './expenseStorage.js';
import { listDocumentsByRequestId } from './documentRepository.js';
import { documentAttachmentFromRecord } from './documentService.js';
import { sendEmail, buildExpenseVerificationSubmittedEmailHtml } from './mailService.js';
import { resolveBaseUrl } from './baseUrl.js';
import type { User, ExpenseItem, ExpenseVerification, ExpenseFileAttachment } from '../src/types.js';
import { computeExpenseBalances } from '../src/utils/expenseCalculations.js';
import { summarizeDocumentTotals } from '../src/utils/documentTotals.js';
import { parseDimerExpenseExcel } from './excelImport.js';
import { archiveLegacyExcel, signExcelReport, validateExcelReports } from './excelReportValidation.js';
import { isSameExcel } from '../src/utils/excelReports.js';
import { assertExcelReportPersistenceReady } from './excelReportPersistence.js';
import { analyzeDocumentAmount } from './documentAmountAnalyzer.js';
import { supabase } from './supabase.js';
import { getDocumentUploadAuthorization, completeExpenseDocument, getExpenseDocument, setManualDocumentAmount, deleteExpenseDocument, signedDocumentUrl, isRefundDocumentId } from './documentService.js';
import { buildDocumentStoragePath, createSignedUpload, DOCUMENTS_BUCKET, downloadObject, objectExists } from './documentStorage.js';


const OFFICIAL_TEMPLATE_SOURCE_FOLIO = 'VIAT-2026-000002';
const OFFICIAL_TEMPLATE_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function readUInt16(buf: Buffer, offset: number) { return buf.readUInt16LE(offset); }
function readUInt32(buf: Buffer, offset: number) { return buf.readUInt32LE(offset); }
function writeUInt32(buf: Buffer, offset: number, value: number) { buf.writeUInt32LE(value >>> 0, offset); }

function crc32Buffer(input: Buffer) {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zeroWorksheetAmounts(xml: Buffer) {
  const text = xml.toString('utf8');
  return Buffer.from(text.replace(/<c\b([^>]*)\br="([A-Z]+)(\d+)"([^>]*)>([\s\S]*?)<\/c>/g, (full, before, col, rowText, after, inner) => {
    const row = Number(rowText);
    const normalizedCol = String(col).toUpperCase();
    // Hoja principal: C:I son importes y J es la columna de totales/control.
    if (row < 11 || row > 43 || !/^[C-J]$/.test(normalizedCol)) return full;
    if (!/<v\b[^>]*>[\s\S]*?<\/v>/.test(inner)) return full;
    const patchedInner = String(inner).replace(/(<v\b[^>]*>)[\s\S]*?(<\/v>)/, '$10$2');
    return '<c ' + before + 'r="' + col + rowText + '"' + after + '>' + patchedInner + '</c>';
  }), 'utf8');
}

function zeroOfficialTemplateAmounts(input: Buffer) {
  type ZipEntry = {
    name: string;
    localHeader: Buffer;
    data: Buffer;
    compressed: Buffer;
  };

  const entries: ZipEntry[] = [];
  let cursor = 0;

  // Leer las entradas locales del ZIP y modificar solamente sheet1.xml.
  while (cursor + 30 <= input.length && readUInt32(input, cursor) === 0x04034b50) {
    const flags = readUInt16(input, cursor + 6);
    const method = readUInt16(input, cursor + 8);
    const compressedSize = readUInt32(input, cursor + 18);
    const uncompressedSize = readUInt32(input, cursor + 22);
    const nameLength = readUInt16(input, cursor + 26);
    const extraLength = readUInt16(input, cursor + 28);
    if (flags & 0x0008) throw new Error('El XLSX original usa un descriptor ZIP no soportado.');
    const dataStart = cursor + 30 + nameLength + extraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > input.length) throw new Error('El XLSX original tiene una estructura ZIP incompleta.');

    const name = input.subarray(cursor + 30, cursor + 30 + nameLength).toString('utf8');
    const localHeader = Buffer.from(input.subarray(cursor, dataStart));
    const originalCompressed = input.subarray(dataStart, dataEnd);
    let data = method === 8 ? inflateRawSync(originalCompressed) : Buffer.from(originalCompressed);
    if (data.length !== uncompressedSize) throw new Error('No se pudo validar una entrada interna del XLSX original.');

    if (name === 'xl/worksheets/sheet1.xml') data = zeroWorksheetAmounts(data);

    const compressed = method === 8 ? deflateRawSync(data) : data;
    entries.push({ name, localHeader, data, compressed });
    cursor = dataEnd;
  }

  if (!entries.length || cursor + 46 > input.length || readUInt32(input, cursor) !== 0x02014b50) {
    throw new Error('No se encontró el directorio central del XLSX original.');
  }

  // Leer el directorio central original para conservar todos sus metadatos.
  const centralEntries: Array<{ name: string; header: Buffer; originalLocalOffset: number }> = [];
  let centralCursor = cursor;
  while (centralCursor + 46 <= input.length && readUInt32(input, centralCursor) === 0x02014b50) {
    const nameLength = readUInt16(input, centralCursor + 28);
    const extraLength = readUInt16(input, centralCursor + 30);
    const commentLength = readUInt16(input, centralCursor + 32);
    const entryEnd = centralCursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > input.length) throw new Error('El directorio central del XLSX original está incompleto.');
    const name = input.subarray(centralCursor + 46, centralCursor + 46 + nameLength).toString('utf8');
    const header = Buffer.from(input.subarray(centralCursor, entryEnd));
    centralEntries.push({ name, header, originalLocalOffset: readUInt32(header, 42) });
    centralCursor = entryEnd;
  }

  if (centralEntries.length !== entries.length) throw new Error('La estructura interna del XLSX original no pudo ser reconstruida.');

  const entryByName = new Map(entries.map((entry) => [entry.name, entry]));
  const locals: Buffer[] = [];
  const rebuiltCentral: Buffer[] = [];
  const newOffsets = new Map<string, number>();
  let localOffset = 0;

  for (const entry of entries) {
    const header = Buffer.from(entry.localHeader);
    writeUInt32(header, 14, crc32Buffer(entry.data));
    writeUInt32(header, 18, entry.compressed.length);
    writeUInt32(header, 22, entry.data.length);
    const record = Buffer.concat([header, entry.compressed]);
    locals.push(record);
    newOffsets.set(entry.name, localOffset);
    localOffset += record.length;
  }

  for (const central of centralEntries) {
    const entry = entryByName.get(central.name);
    if (!entry) throw new Error('Falta una entrada ZIP al reconstruir la plantilla oficial.');
    const header = Buffer.from(central.header);
    writeUInt32(header, 16, crc32Buffer(entry.data));
    writeUInt32(header, 20, entry.compressed.length);
    writeUInt32(header, 24, entry.data.length);
    writeUInt32(header, 42, newOffsets.get(central.name) || 0);
    rebuiltCentral.push(header);
  }

  const localDirectory = Buffer.concat(locals);
  const centralDirectory = Buffer.concat(rebuiltCentral);
  const end = Buffer.alloc(22);
  writeUInt32(end, 0, 0x06054b50);
  end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  writeUInt32(end, 12, centralDirectory.length);
  writeUInt32(end, 16, localDirectory.length);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([localDirectory, centralDirectory, end]);
}

async function getOfficialTemplateFromFolio() {
  // Consultar exclusivamente el folio fuente y proyectar solo el archivo Excel.
  // La consulta anterior descargaba hasta 200 snapshots completos, que podían
  // repetir el Base64 de documentos y disparar el Egress de la base de datos.
  const { data, error } = await supabase.from('audit_logs')
    .select('originalExcelFile:details->verification->originalExcelFile')
    .in('action', ['COMPROBACION_GASTOS_BORRADOR', 'COMPROBACION_GASTOS_FINALIZADA', 'CORRECCION_COMPROBACION_BORRADOR'])
    .eq('details->verification->>folio', OFFICIAL_TEMPLATE_SOURCE_FOLIO)
    .like('details->verification->originalExcelFile->>dataUrl', '%;base64,%')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw error;

  const excelRecord = ((data || [])[0]?.originalExcelFile || null) as any;
  const dataUrl = String(excelRecord?.dataUrl || '');
  const match = dataUrl.match(/^data:[^;]+;base64,(.+)$/);
  if (!match) throw new Error('No se encontró el Excel original del folio VIAT-2026-000002.');
  const buffer = Buffer.from(match[1], 'base64');
  if (!buffer.length) throw new Error('El Excel original del folio VIAT-2026-000002 está vacío.');
  return buffer;
}

function parseCookies(req: Request) {
  const raw = String(req.headers.cookie || '');
  return Object.fromEntries(raw.split(';').map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.indexOf('=');
    return i < 0 ? [x, ''] : [x.slice(0, i), decodeURIComponent(x.slice(i + 1))];
  }));
}

function verifyJwt(token: string): { sub: string } {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('Falta JWT_SECRET');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('JWT inválido');
  const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts[2]))) throw new Error('JWT inválido');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { sub: string; exp?: number };
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) throw new Error('Sesión expirada');
  return payload;
}

async function getRequestUser(req: Request): Promise<User | null> {
  if ((req as any).dimerUser) return (req as any).dimerUser as User;
  const cookies = parseCookies(req);
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const token = bearer || String(cookies.dimer_session || '');
  if (!token) return null;
  try {
    const payload = verifyJwt(token);
    const stored = await getUserById(payload.sub);
    if (!stored || stored.status !== 'ACTIVO') return null;
    // getUserById() already resolves the effective multi-role permissions.
    // Re-sanitizing against one role can lose the user's effective RBAC context.
    (req as any).dimerUser = stored;
    return stored;
  } catch {
    return null;
  }
}

function userIsAdminOrFinanzas(user: User | null): boolean {
  if (!user) return false;
  const roleName = String(user.role || '').toUpperCase();
  if (roleName === 'ADMIN' || roleName === 'ADMINISTRADOR' || roleName === 'FINANZAS') return true;
  if (user.roles?.some(r => ['ADMIN', 'ADMINISTRADOR', 'FINANZAS', 'ROLE_ADMIN', 'ROLE_FINANZAS'].includes(String(r.name || r.id).toUpperCase()))) return true;
  if (user.roleId === 'role_admin' || user.roleId === 'role_finanzas') return true;
  // Existing Finance/Treasury permission: "Ver reportes y Finanzas".
  if (hasPermission(user, 'ver_reportes')) return true;
  if (user.email?.toLowerCase() === 'sistemas@dimer.com.mx') return true;
  return false;
}

function isOwner(request: any, user: User) {
  return request.userId === user.id ||
    (request.requesterName && user.name && request.requesterName.toLowerCase() === user.name.toLowerCase()) ||
    (request.user?.email && request.user.email.toLowerCase() === user.email.toLowerCase());
}

function effectiveFinanzasEmail(): string {
  return String(process.env.FINANZAS_URL || process.env.FINANZAS_EMAIL || '').trim().toLowerCase();
}

function calculateTotals(request: any, items: ExpenseItem[], refund?: any) {
  const totalAmountPaid = Number(
    request.amountAuthorized && Number(request.amountAuthorized) > 0
      ? request.amountAuthorized
      : (request.amountRequested || 0)
  );

  const balances = computeExpenseBalances(totalAmountPaid, items, refund);

  return {
    totalAmountPaid: balances.totalAmountPaid,
    totalExpenses: balances.totalExpenses,
    difference: balances.difference,
    balanceType: balances.balanceType,
    balanceAmount: balances.balanceAmount,
  };
}

function validateItems(items: ExpenseItem[]): string | null {
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it.concept?.trim()) return `La partida #${i + 1} requiere un concepto o descripción.`;
    if (typeof it.amount !== 'number' || !Number.isFinite(it.amount) || it.amount <= 0) return `El monto de "${it.concept}" debe ser mayor a 0.`;
    if (!it.expenseDate) return `La partida "${it.concept}" requiere fecha del gasto.`;
    // La partida puede quedar sin asociación individual a Factura/Ticket:
    // la validación documental se realiza globalmente contra el total del expediente.
  }
  return null;
}

function validateDocumentReconciliation(
  items: ExpenseItem[],
  supportFiles: ExpenseFileAttachment[],
  pendingFiscalXmls: ExpenseFileAttachment[],
): string | null {
  const totalExpenses = Number(items.reduce((sum, item) => sum + Number(item.amount || 0), 0).toFixed(2));
  const documentTotals = summarizeDocumentTotals(items, supportFiles, pendingFiscalXmls);
  const difference = Number((totalExpenses - documentTotals.totalDetected).toFixed(2));

  if (Math.abs(difference) > 0.01) {
    return `El Total General de Gastos (${totalExpenses.toFixed(2)}) no coincide con el Total detectado en comprobantes (${documentTotals.totalDetected.toFixed(2)}). Diferencia: ${Math.abs(difference).toFixed(2)}. Puedes usar un mismo comprobante para respaldar varias partidas; no es necesario asignarlo a cada línea.`;
  }

  const unconfirmedCount = documentTotals.pendingDocumentCount + documentTotals.withoutTotalCount + documentTotals.errorCount;
  if (unconfirmedCount > 0) {
    return `Los totales coinciden, pero hay ${unconfirmedCount} documento(s) sin importe confirmado o con error de lectura. Revisa los documentos antes de finalizar.`;
  }

  return null;
}

function getDocumentsRequiringReview(items: ExpenseItem[]): ExpenseItem[] {
  // PDF e imágenes ya no pasan por lectura automática, por lo que no generan
  // bloqueos de "revisión de lectura". Los XML se validan por su propio resultado.
  return [];
}

function mergeSupportFiles(
  stored: ExpenseFileAttachment[] | undefined,
  incoming: ExpenseFileAttachment[] | undefined,
): ExpenseFileAttachment[] {
  const previousFiles = Array.isArray(stored) ? stored.filter(Boolean) : [];
  if (!Array.isArray(incoming)) return previousFiles;

  const incomingById = new Map(incoming.filter(Boolean).map((file) => [file.id, file]));

  const normalizedIncoming = incoming.map((file) => {
    const previous = previousFiles.find((candidate) => candidate.id === file.id);
    if (!previous) return file;

    // The client intentionally keeps V2 attachments metadata-only.
    // Preserve server-side Storage metadata/analysis and never reintroduce
    // a large Base64 payload from the previous snapshot.
    return { ...previous, ...file, dataUrl: '' };
  });

  // V2 documents are durable records in expense_documents/Storage. Their
  // absence from a possibly stale browser snapshot must never delete them.
  // Explicit deletion is handled by DELETE /api/expenses/documents/:fileId,
  // which marks the Storage record DELETED; the next canonical hydration then
  // stops returning that file.
  const preservedStorageFiles = previousFiles.filter(
    (file) => Boolean(file.storagePath) && !incomingById.has(file.id),
  );

  return [...normalizedIncoming, ...preservedStorageFiles];
}

function validateRefund(difference: number, refund: any): string | null {
  if (difference <= 0) return null;
  if (!refund || typeof refund !== 'object') return 'Existe un saldo a favor de la empresa. Debes registrar el reembolso antes de finalizar la comprobación.';
  const amount = Number(refund.amount ?? refund.monto ?? difference);
  if (!Number.isFinite(amount) || Math.abs(amount - difference) > 0.01) return `El importe del reembolso debe ser exactamente $${difference.toFixed(2)}.`;
  if (!refund.method && !refund.type && !refund.formaPago) return 'Debes indicar el método de reembolso (SPEI o efectivo).';
  return null;
}


export function registerExpenseRoutes(app: Express) {
  app.post('/api/expenses/document-upload-url', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const name = String(req.body?.name || '').trim();
      const type = String(req.body?.type || '').trim().toLowerCase();
      const size = Number(req.body?.size) || 0;
      const sha256 = String(req.body?.sha256 || '').trim().toLowerCase();
      const purpose = String(req.body?.purpose || 'expense').trim();
      if (!['expense', 'refund_receipt', 'signed_refund_receipt'].includes(purpose)) {
        return res.status(400).json({ success: false, error: 'Propósito de documento no válido.' });
      }
      const extension = name.toLowerCase().split('.').pop() || '';
      if (purpose === 'signed_refund_receipt' && extension !== 'pdf') {
        return res.status(400).json({ success: false, error: 'El recibo firmado debe ser PDF.' });
      }
      if (purpose === 'refund_receipt' && !['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(extension)) {
        return res.status(400).json({ success: false, error: 'El comprobante de reembolso debe ser PDF o imagen.' });
      }
      if (!folio || !name) return res.status(400).json({ success: false, error: 'Folio y nombre de archivo son requeridos.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para adjuntar archivos en este folio.' });
      if (request.status !== 'PAGADA' && request.status !== 'COMPROBADA') return res.status(400).json({ success: false, error: 'Solo se pueden adjuntar documentos en solicitudes pagadas. Estado actual: ' + request.status });
      const result = await getDocumentUploadAuthorization({
        requestId: request.id, folio, user, name, type, size, sha256,
        purpose: purpose as 'expense' | 'refund_receipt' | 'signed_refund_receipt',
      });
      return res.json({ success: true, ...result });
    } catch (error: any) {
      console.error('[EXPENSE-DOCUMENT-UPLOAD-URL-ERROR]', error);
      return res.status(400).json({ success: false, error: error?.message || 'No fue posible preparar la carga del documento.' });
    }
  });

  app.post('/api/expenses/document-upload-complete', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const documentId = String(req.body?.documentId || '').trim();
      if (!folio || !documentId) return res.status(400).json({ success: false, error: 'Folio y documento son requeridos.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para confirmar este documento.' });
      const document = await getExpenseDocument(documentId);
      if (!document || document.folio !== folio || document.request_id !== request.id) return res.status(404).json({ success: false, error: 'Documento no encontrado en este expediente.' });
      const file = await completeExpenseDocument(documentId);
      const isRefundReceipt = isRefundDocumentId(file.id);

      // El documento V2 ya es durable en Supabase Storage + expense_documents.
      // También actualizamos el snapshot de comprobación para que un expediente
      // nuevo tenga inmediatamente una representación visible del documento,
      // incluso antes de que exista el primer autosave del formulario.
      let existing: ExpenseVerification | null = null;
      try {
        existing = await getVerificationByFolioFast(folio, request.id);
      } catch (lookupError) {
        // El documento ya quedó guardado en Storage + expense_documents.
        // Un timeout al leer el snapshot no debe crear otro snapshot vacío.
        console.warn('[EXPENSE-DOCUMENT-UPLOAD-COMPLETE] Snapshot lookup failed; preserving canonical document only:', lookupError);
      }

      if (!existing) {
        await recordAuditLog({
          requestId: request.id,
          userId: user.id,
          action: 'COMPROBACION_GASTOS_DOCUMENTO',
          details: {
            folio,
            documentId,
            documentName: file.name,
            storage: 'supabase',
            snapshotSkipped: true,
          },
        });
        return res.json({ success: true, file });
      }

      const now = new Date().toISOString();
      const verification: ExpenseVerification = existing;
      const supportFiles = Array.isArray(verification.supportFiles) ? verification.supportFiles : [];
      if (isRefundReceipt) {
        // Los recibos se conservan en refund, fuera de la conciliación de gastos.
        if (verification.refund) {
          verification.refund = file.id.startsWith('signed_refund_att_')
            ? { ...verification.refund, signedReceiptFile: file }
            : { ...verification.refund, receiptFile: file };
        }
      } else if (!supportFiles.some((candidate) => candidate.id === file.id)) {
        verification.supportFiles = [...supportFiles, file];
      }
      verification.updatedAt = now;

      const saved = saveVerificationFast(verification);
      await recordAuditLog({
        requestId: request.id,
        userId: user.id,
        action: 'COMPROBACION_GASTOS_DOCUMENTO',
        details: {
          verification: saved,
          documentId,
          storage: 'supabase',
          documentPurpose: isRefundReceipt
            ? (file.id.startsWith('signed_refund_att_') ? 'signed_refund_receipt' : 'refund_receipt')
            : 'expense',
        },
      });
      return res.json({ success: true, file });
    } catch (error: any) {
      console.error('[EXPENSE-DOCUMENT-UPLOAD-COMPLETE-ERROR]', error);
      return res.status(400).json({ success: false, error: error?.message || 'No fue posible confirmar el documento.' });
    }
  });

  app.post('/api/expenses/document-manual-amount', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const fileId = String(req.body?.fileId || '').trim();
      const rawAmount = req.body?.amount;
      const amount = rawAmount === null || rawAmount === '' || typeof rawAmount === 'undefined' ? null : Number(rawAmount);
      if (!folio || !fileId) return res.status(400).json({ success: false, error: 'Folio y documento son requeridos.' });
      if (amount !== null && (!Number.isFinite(amount) || amount < 0)) return res.status(400).json({ success: false, error: 'Importe manual inválido.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para modificar este documento.' });
      const document = await getExpenseDocument(fileId);
      if (!document || document.folio !== folio || document.request_id !== request.id || document.status === 'DELETED') return res.status(404).json({ success: false, error: 'Documento no encontrado en este expediente.' });
      const file = await setManualDocumentAmount(fileId, amount);
      return res.json({ success: true, file });
    } catch (error: any) {
      console.error('[EXPENSE-DOCUMENT-MANUAL-AMOUNT-ERROR]', error);
      return res.status(400).json({ success: false, error: error?.message || 'No fue posible guardar el importe manual.' });
    }
  });

  app.delete('/api/expenses/documents/:fileId', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const fileId = String(req.params.fileId || '').trim();
      const folio = String(req.query.folio || '').trim().toUpperCase();
      if (!fileId || !folio) return res.status(400).json({ success: false, error: 'Folio y documento son requeridos.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para retirar este documento.' });
      const document = await getExpenseDocument(fileId);
      if (!document || document.folio !== folio || document.request_id !== request.id) return res.status(404).json({ success: false, error: 'Documento no encontrado en este expediente.' });
      await deleteExpenseDocument(fileId);
      await recordAuditLog({ requestId: request.id, userId: user.id, action: 'COMPROBACION_GASTOS_DOCUMENTO_ELIMINADO', details: { folio, documentId: fileId, filename: document.original_name } });
      return res.json({ success: true });
    } catch (error: any) {
      console.error('[EXPENSE-DOCUMENT-DELETE-ERROR]', error);
      return res.status(400).json({ success: false, error: error?.message || 'No fue posible retirar el documento.' });
    }
  });
  app.post('/api/expenses/upload-file', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });

      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const name = String(req.body?.name || '').trim();
      const dataUrl = String(req.body?.dataUrl || '');
      const declaredSize = Number(req.body?.size) || 0;
      const declaredType = String(req.body?.type || '').trim().toLowerCase();

      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido' });
      if (!name) return res.status(400).json({ success: false, error: 'Nombre de archivo requerido' });
      if (!dataUrl.startsWith('data:') || !dataUrl.includes(';base64,')) {
        return res.status(400).json({ success: false, error: 'Contenido de archivo inválido.' });
      }

      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) {
        return res.status(403).json({ success: false, error: 'No tienes permiso para adjuntar archivos en este folio' });
      }
      if (request.status !== 'PAGADA' && request.status !== 'COMPROBADA') {
        return res.status(400).json({ success: false, error: `Solo se pueden adjuntar documentos en solicitudes pagadas. Estado actual: ${request.status}` });
      }

      const ext = name.toLowerCase().split('.').pop() || '';
      const allowed = new Set(['pdf', 'xml', 'jpg', 'jpeg', 'png', 'webp']);
      if (!allowed.has(ext)) {
        return res.status(400).json({ success: false, error: 'Formato no admitido. Formatos válidos: PDF, XML (CFDI), JPG, JPEG, PNG y WEBP.' });
      }

      // Vercel limita el cuerpo de una Function a 4.5 MB. Como el archivo viaja
      // dentro de JSON/base64, dejamos margen para el JSON y la cabecera data:.
      const MAX_FILE_SIZE = 3 * 1024 * 1024;
      const payload = dataUrl.split(';base64,')[1] || '';
      const estimatedBytes = Math.floor((payload.length * 3) / 4) - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
      const effectiveSize = declaredSize > 0 ? declaredSize : estimatedBytes;
      if (effectiveSize <= 0 || effectiveSize > MAX_FILE_SIZE) {
        return res.status(400).json({
          success: false,
          error: `El archivo debe tener entre 1 byte y 3 MB para esta carga web. Tamaño detectado: ${(Math.max(effectiveSize, 0) / (1024 * 1024)).toFixed(1)} MB.`,
        });
      }

      const mimeByExt: Record<string, string> = {
        pdf: 'application/pdf',
        xml: 'application/xml',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
      };
      const type = declaredType || mimeByExt[ext];

      const existing = await getVerificationByFolioFast(folio, request.id) || await getVerificationByFolio(folio);
      const existingSupportFiles = Array.isArray(existing?.supportFiles) ? existing!.supportFiles! : [];
      const duplicate = existingSupportFiles.find((file) =>
        file?.name === name && Number(file?.size) === effectiveSize
      );
      if (duplicate) {
        const duplicateHasBinary =
          typeof duplicate.dataUrl === 'string' &&
          duplicate.dataUrl.startsWith('data:') &&
          duplicate.dataUrl.includes(';base64,');

        // Si el registro duplicado quedó metadata-only por un borrador/autoguardado,
        // NO lo tratamos como duplicado real: permitimos volver a subir el binario.
        if (duplicateHasBinary) {
          return res.json({
            success: true,
            file: { ...duplicate, dataUrl: '' },
            duplicate: true,
          });
        }
      }

      // Nueva regla: únicamente los XML CFDI se leen automáticamente.
      // PDF, JPG, JPEG, PNG y WEBP se almacenan sin OCR/IA y su importe se captura manualmente.
      const analysis = ext === 'xml'
        ? await analyzeDocumentAmount({ fileName: name, fileType: type, dataUrl })
        : undefined;

      if (ext === 'xml') {
        console.log(
          `[EXPENSE-UPLOAD] XML CFDI guardado: ${name} | total=${analysis?.amount ?? 'N/D'} | status=${analysis?.status}`
        );
      } else {
        console.log(`[EXPENSE-UPLOAD] Documento guardado sin lectura automática: ${name}`);
      }

      const attachment: any = {
        id: `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
        name,
        size: effectiveSize,
        type,
        dataUrl,
        uploadedAt: new Date().toISOString(),
        role: ext === 'xml' ? 'COMPLEMENTO_FISCAL' : 'COMPROBANTE_PRINCIPAL',
        ...(analysis ? { analysis } : {}),
        ...(analysis?.detail?.uuid ? { uuid: analysis.detail.uuid } : {}),
      };

      const totals = existing
        ? {
            totalAmountPaid: existing.totalAmountPaid,
            totalExpenses: existing.totalExpenses,
            difference: existing.difference,
            balanceType: existing.balanceType,
            balanceAmount: existing.balanceAmount,
          }
        : calculateTotals(request, [], undefined);

      const now = new Date().toISOString();
      const verification: ExpenseVerification = existing || {
        id: `exp_${Date.now()}`,
        requestId: request.id,
        folio: request.folio,
        userId: request.userId || user.id,
        userName: request.requesterName || user.name,
        userEmail: request.user?.email || user.email,
        department: request.department || user.department,
        destination: request.destination,
        status: 'BORRADOR',
        items: [],
        ...totals,
        notes: '',
        createdAt: now,
        updatedAt: now,
      };

      verification.supportFiles = [...existingSupportFiles, attachment];
      verification.updatedAt = now;

      const saved = saveVerificationFast(verification);
      await recordAuditLog({
        requestId: request.id,
        userId: user.id,
        action: 'COMPROBACION_GASTOS_DOCUMENTO',
        details: { verification: saved, documentId: attachment.id },
      });

      // El cliente conserva solo metadata. El binario queda persistido en el
      // expediente y se recupera por /api/expenses/file/:fileId cuando hace falta.
      return res.json({
        success: true,
        file: { ...attachment, dataUrl: '' },
        ...(analysis ? { analysis } : {}),
      });
    } catch (e: any) {
      console.error('[EXPENSE-UPLOAD-FILE-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al guardar el archivo.' });
    }
  });
  app.post('/api/expenses/analyze-stored-document', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });

      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const fileId = String(req.body?.fileId || '').trim();
      if (!folio || !fileId) return res.status(400).json({ success: false, error: 'Folio y archivo requeridos.' });

      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para analizar este documento.' });

      const found = await findFileById(fileId, request.id);
      if (!found || found.folio !== folio) return res.status(404).json({ success: false, error: 'Archivo no encontrado en este expediente.' });
      const lower = found.file.name.toLowerCase();
      if (!(lower.endsWith('.xml') || found.file.role === 'COMPLEMENTO_FISCAL')) {
        return res.status(400).json({ success: false, error: 'Solo los archivos XML CFDI pueden leerse automáticamente. PDF e imágenes requieren captura manual del total.' });
      }

      // Los documentos V2 recuperan el binario desde Storage por su ruta canónica.
      // Solo los adjuntos heredados sin ruta usan la búsqueda de historial acotada
      // que realiza findFileById; no descargamos el historial completo de auditoría.
      let fileForAnalysis = found.file;
      if (!fileForAnalysis.dataUrl && fileForAnalysis.storagePath) {
        const storedBytes = await downloadObject(fileForAnalysis.storagePath);
        const mimeType = String(fileForAnalysis.type || 'application/xml');
        fileForAnalysis = {
          ...fileForAnalysis,
          dataUrl: `data:${mimeType};base64,${storedBytes.toString('base64')}`,
        };
      }

      if (!fileForAnalysis.dataUrl) {
        return res.status(422).json({
          success: false,
          error: 'El contenido original del XML ya no está disponible para lectura automática.',
          requiresReupload: true,
        });
      }

      const analysis = await analyzeDocumentAmount({
        fileName: fileForAnalysis.name,
        fileType: fileForAnalysis.type,
        dataUrl: fileForAnalysis.dataUrl,
      });

      const existing = await getVerificationByFolio(folio);
      if (!existing) return res.status(404).json({ success: false, error: 'Comprobación no encontrada.' });
      const updatedSupport = (existing.supportFiles || []).map((file) =>
        file.id === fileId ? { ...file, analysis } : file
      );
      const saved = await saveVerification({ ...existing, supportFiles: updatedSupport, updatedAt: new Date().toISOString() });
      await recordAuditLog({
        requestId: request.id,
        userId: user.id,
        action: 'COMPROBACION_GASTOS_DOCUMENTO',
        details: { verification: saved, documentId: fileId, reanalysis: true },
      });

      const updated = updatedSupport.find((file) => file.id === fileId)!;
      return res.json({ success: true, analysis, file: { ...updated, dataUrl: '' } });
    } catch (e: any) {
      console.error('[EXPENSE-STORED-ANALYSIS-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al volver a leer el documento.' });
    }
  });

  app.post('/api/expenses/analyze-document', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });

      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const fileName = String(req.body?.name || '').trim();
      const dataUrl = String(req.body?.dataUrl || '');
      const fileType = String(req.body?.type || '').trim().toLowerCase();
      const declaredSize = Number(req.body?.size) || 0;

      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido' });
      if (!fileName) return res.status(400).json({ success: false, error: 'Nombre de archivo requerido' });
      if (!dataUrl.startsWith('data:') || !dataUrl.includes(';base64,')) {
        return res.status(400).json({ success: false, error: 'Contenido de archivo inválido.' });
      }

      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });

      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) {
        return res.status(403).json({ success: false, error: 'No tienes permiso para analizar documentos en este folio' });
      }
      if (request.status !== 'PAGADA' && !(request.status === 'COMPROBADA' && privileged)) {
        return res.status(400).json({ success: false, error: 'Solo se pueden analizar documentos en solicitudes pagadas o comprobaciones reabiertas por Finanzas/Administrador.' });
      }

      const payload = dataUrl.split(';base64,')[1] || '';
      const estimatedBytes = Math.floor((payload.length * 3) / 4) - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0);
      const effectiveSize = declaredSize > 0 ? declaredSize : estimatedBytes;
      if (effectiveSize <= 0 || effectiveSize > 10 * 1024 * 1024) {
        return res.status(400).json({ success: false, error: 'El archivo debe tener entre 1 byte y 10 MB.' });
      }

      const ext = fileName.toLowerCase().split('.').pop() || '';
      if (ext !== 'xml') {
        return res.status(400).json({ success: false, error: 'Solo los XML CFDI se leen automáticamente. PDF e imágenes requieren captura manual del total.' });
      }

      const analysis = await analyzeDocumentAmount({
        fileName,
        fileType,
        dataUrl,
      });

      return res.json({ success: true, analysis });
    } catch (e: any) {
      console.error('[EXPENSE-DOCUMENT-ANALYSIS-ROUTE-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al analizar el documento.' });
    }
  });

  app.post('/api/expenses/excel/recoverable/:folio', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      if (!userIsAdminOrFinanzas(user)) {
        return res.status(403).json({ success: false, error: 'Solo Finanzas o Administrador puede recuperar una copia histórica.' });
      }

      const folio = String(req.params.folio || '').trim().toUpperCase();
      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada.' });

      const existing = await getVerificationByFolioFast(folio, request.id) || await getVerificationByFolio(folio);
      if (!existing) return res.status(404).json({ success: false, error: 'No se encontró una comprobación guardada para este folio.' });

      const currentOriginal = existing.originalExcelFile;
      if (currentOriginal?.storagePath && currentOriginal?.sha256 && currentOriginal.name?.startsWith('COPIA RECUPERADA - ')) {
        return res.json({
          success: true,
          folio,
          originalExcelFile: currentOriginal,
          excelAuditSummary: existing.excelAuditSummary || null,
          alreadyRecovered: true,
          message: 'La copia histórica ya estaba recuperada y disponible en Storage.',
        });
      }

      const sourceFilename = 'Reporte de Gastos DIMER - Plantilla Oficial DIMER_CONFIG v4.xlsx';
      const { data: sourceRow, error: sourceError } = await supabase
        .from('audit_logs')
        .select('id,created_at,originalExcelFile:details->verification->originalExcelFile,excelAuditSummary:details->verification->excelAuditSummary,folio:details->verification->>folio')
        .eq('request_id', request.id)
        .eq('details->verification->>folio', folio)
        .eq('details->verification->originalExcelFile->>name', sourceFilename)
        .in('action', ['COMPROBACION_GASTOS_BORRADOR', 'COMPROBACION_GASTOS_FINALIZADA', 'CORRECCION_COMPROBACION_BORRADOR'])
        .like('details->verification->originalExcelFile->>dataUrl', '%;base64,%')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (sourceError) throw sourceError;
      const sourceFile = (sourceRow as any)?.originalExcelFile;
      const sourceSummary = (sourceRow as any)?.excelAuditSummary || null;
      const sourceDataUrl = String(sourceFile?.dataUrl || '');
      const dataMatch = sourceDataUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (!sourceRow || (sourceRow as any).folio !== folio || !dataMatch || !/\.xlsx$/i.test(String(sourceFile?.name || ''))) {
        return res.status(404).json({
          success: false,
          error: 'No se encontró una copia histórica recuperable del Excel oficial en este folio.',
        });
      }

      const buffer = Buffer.from(dataMatch[2], 'base64');
      if (!buffer.length || buffer.length > 15 * 1024 * 1024) {
        return res.status(422).json({ success: false, error: 'La copia histórica está vacía o supera el límite de 15 MB.' });
      }

      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const recoveredName = 'COPIA RECUPERADA - ' + sourceFilename;
      const fileId = 'excel_' + sha256.slice(0, 24);
      const storagePath = buildDocumentStoragePath(folio, fileId, recoveredName);
      const { error: uploadError } = await supabase.storage.from(DOCUMENTS_BUCKET).upload(
        storagePath,
        buffer,
        { contentType: OFFICIAL_TEMPLATE_MIME, upsert: true },
      );
      if (uploadError) throw new Error(uploadError.message || 'No fue posible guardar la copia histórica en Storage.');

      const recoveredAt = new Date().toISOString();
      const originalExcelFile: ExpenseFileAttachment = {
        id: fileId,
        name: recoveredName,
        size: buffer.length,
        type: OFFICIAL_TEMPLATE_MIME,
        dataUrl: '',
        uploadedAt: String(sourceFile.uploadedAt || (sourceRow as any).created_at || recoveredAt),
        role: 'DOCUMENTO_ORIGINAL_EXCEL',
        storageBucket: DOCUMENTS_BUCKET,
        storagePath,
        sha256,
      };
      const excelAuditSummary = sourceSummary
        ? {
            ...sourceSummary,
            filename: recoveredName,
            sizeBytes: buffer.length,
            uploadedAt: originalExcelFile.uploadedAt,
          }
        : undefined;

      const saved = await saveVerification({
        ...existing,
        originalExcelFile,
        excelAuditSummary,
        updatedAt: recoveredAt,
      });
      await recordAuditLog({
        requestId: request.id,
        userId: user.id,
        action: 'COMPROBACION_EXCEL_COPIA_HISTORICA_RECUPERADA',
        details: {
          folio,
          verification: saved,
          recoveredFileName: recoveredName,
          originalFileName: sourceFilename,
          sourceAuditLogId: (sourceRow as any).id,
          sourceCreatedAt: (sourceRow as any).created_at,
          sha256,
          storage: 'supabase',
          recoveredAt,
          note: 'Copia histórica de fecha anterior; no se ha verificado que sea idéntica al archivo subido posteriormente.',
        },
      });

      return res.json({
        success: true,
        folio,
        originalExcelFile,
        excelAuditSummary: excelAuditSummary || null,
        sourceCreatedAt: (sourceRow as any).created_at,
        message: 'Se recuperó una copia histórica. No se ha verificado que sea idéntica al archivo cargado posteriormente.',
      });
    } catch (e: any) {
      console.error('[EXPENSE-EXCEL-RECOVERY-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'No fue posible recuperar la copia histórica del Excel.' });
    }
  });

  app.post('/api/expenses/excel-upload-url', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body?.folio || '').trim().toUpperCase();
      const name = String(req.body?.name || '').trim();
      const size = Number(req.body?.size) || 0;
      const sha256 = String(req.body?.sha256 || '').trim().toLowerCase();
      if (!folio || !name) return res.status(400).json({ success: false, error: 'Folio y nombre de archivo son requeridos.' });
      if (!name.toLowerCase().endsWith('.xlsx')) return res.status(400).json({ success: false, error: 'Solo se permite el formato oficial Excel (.xlsx).' });
      if (size <= 0 || size > 15 * 1024 * 1024) return res.status(400).json({ success: false, error: 'El archivo Excel debe tener entre 1 byte y 15 MB.' });
      if (!/^[a-f0-9]{64}$/.test(sha256)) return res.status(400).json({ success: false, error: 'La huella SHA-256 del Excel no es válida.' });

      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para importar el Excel en este folio' });
      if (request.status !== 'PAGADA' && request.status !== 'COMPROBADA') return res.status(400).json({ success: false, error: `Solo se puede importar el reporte en solicitudes pagadas. Estado actual: ${request.status}` });

      if (request.status === 'COMPROBADA' && !privileged) return res.status(409).json({success:false,error:'El expediente ya fue finalizado.'});
      if (req.body.multiReport === true) await assertExcelReportPersistenceReady();
      const fileId = `excel_${sha256.slice(0, 24)}`;
      const current = await getVerificationByFolioFast(folio,request.id);
      const known = [current?.originalExcelFile,...(current?.excelReports || []).filter(r=>!r.legacyArchive).map(r=>r.file)].filter(Boolean);
      if (known.some(f => f!.id === fileId || f!.sha256 === sha256)) return res.status(409).json({success:false,error:'Este archivo Excel ya está registrado, aunque tenga otro nombre.'});
      const storagePath = buildDocumentStoragePath(folio, fileId, name);
      if (await objectExists(storagePath)) {
        if (req.body.multiReport !== true) return res.status(409).json({success:false,error:'El archivo ya fue cargado. Actualiza la página antes de continuar.'});
        return res.json({success:true,fileId,storagePath,alreadyUploaded:true,mimeType:OFFICIAL_TEMPLATE_MIME});
      }
      const upload = await createSignedUpload(storagePath,false);
      return res.json({ success: true, fileId, storagePath, signedUrl: upload.signedUrl, token: upload.token, mimeType: OFFICIAL_TEMPLATE_MIME });
    } catch (e: any) {
      console.error('[EXPENSE-EXCEL-UPLOAD-URL-ERROR]', e);
      return res.status(400).json({ success: false, error: e.message || 'No fue posible preparar la carga del Excel.' });
    }
  });

  app.post('/api/expenses/import-excel', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body.folio || '').trim().toUpperCase();
      const file = req.body.file || {};
      const fileName = String(file.name || '').trim();
      const storagePath = String(file.storagePath || '').trim();
      const suppliedSha256 = String(file.sha256 || '').trim().toLowerCase();
      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido' });
      if (!fileName || !fileName.toLowerCase().endsWith('.xlsx')) return res.status(400).json({ success: false, error: 'Solo se permite el formato oficial Excel (.xlsx).' });

      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para importar el Excel en este folio' });
      if (request.status !== 'PAGADA' && request.status !== 'COMPROBADA') return res.status(400).json({ success: false, error: `Solo se puede importar el reporte en solicitudes pagadas. Estado actual: ${request.status}` });

      if (request.status === 'COMPROBADA' && !privileged) return res.status(409).json({success:false,error:'El expediente ya fue finalizado.'});
      let dataUrl = String(file.dataUrl || '');
      let sourceBuffer: Buffer;
      if (storagePath) {
        if (!/^[a-f0-9]{64}$/.test(suppliedSha256)) return res.status(400).json({ success: false, error: 'La huella SHA-256 del Excel no es válida.' });
        const expectedFileId = `excel_${suppliedSha256.slice(0, 24)}`;
        const expectedPath = buildDocumentStoragePath(folio, expectedFileId, fileName);
        if (String(file.id || '') !== expectedFileId || storagePath !== expectedPath) {
          return res.status(400).json({ success: false, error: 'La ruta del Excel no corresponde al folio o al contenido declarado.' });
        }
        sourceBuffer = await downloadObject(storagePath);
        const actualSha256 = crypto.createHash('sha256').update(sourceBuffer).digest('hex');
        if (actualSha256 !== suppliedSha256) return res.status(400).json({ success: false, error: 'El archivo almacenado no coincide con la huella enviada.' });
        dataUrl = `data:${OFFICIAL_TEMPLATE_MIME};base64,${sourceBuffer.toString('base64')}`;
      } else {
        const match = dataUrl.match(/^data:[^;]+;base64,(.+)$/);
        if (!match) return res.status(400).json({ success: false, error: 'Contenido de archivo inválido.' });
        sourceBuffer = Buffer.from(match[1], 'base64');
      }

      if (!sourceBuffer.length || sourceBuffer.length > 15 * 1024 * 1024) return res.status(400).json({ success: false, error: 'El archivo Excel debe tener entre 1 byte y 15 MB.' });
      const fileType = OFFICIAL_TEMPLATE_MIME;
      const parsed = parseDimerExpenseExcel({
        fileName,
        fileSize: sourceBuffer.length,
        fileType,
        dataUrl,
        uploadedBy: user.email,
      });
      const sha256 = crypto.createHash('sha256').update(sourceBuffer).digest('hex');
      const fileId = `excel_${sha256.slice(0, 24)}`;
      const finalStoragePath = buildDocumentStoragePath(folio, fileId, fileName);
      if (storagePath && (storagePath !== finalStoragePath || String(file.id || '') !== fileId)) {
        return res.status(400).json({ success: false, error: 'La identidad del Excel almacenado no coincide con el archivo procesado.' });
      }

      if (!storagePath) {
        if (await objectExists(finalStoragePath)) {
          const previous = await downloadObject(finalStoragePath);
          if (crypto.createHash('sha256').update(previous).digest('hex') !== sha256) throw new Error('La ruta del Excel ya está ocupada por otro contenido. No se sobrescribió.');
        } else {
          const {error:storageError} = await supabase.storage.from(DOCUMENTS_BUCKET).upload(finalStoragePath,sourceBuffer,{contentType:fileType,upsert:false});
          if (storageError) throw new Error(storageError.message || 'No fue posible guardar el Excel original en Storage.');
        }
      }

      const savedOriginalExcelFile: ExpenseFileAttachment = {
        ...parsed.originalExcelFile,
        id: fileId,
        dataUrl: '',
        type: fileType,
        storageBucket: DOCUMENTS_BUCKET,
        storagePath: finalStoragePath,
        sha256,
      };
      const existing = await getVerificationByFolio(folio);
      const existingOriginal = existing?.originalExcelFile;
      const isDuplicate = Boolean((existingOriginal && isSameExcel(existingOriginal,savedOriginalExcelFile)) || existing?.excelReports?.some(r => !r.legacyArchive && isSameExcel(r.file,savedOriginalExcelFile)));
      const report = { id: savedOriginalExcelFile.id, file: savedOriginalExcelFile, summary: parsed.excelAuditSummary, startDate: parsed.startDate, endDate: parsed.endDate };
      return res.json({ success: true, folio, ...parsed, originalExcelFile: savedOriginalExcelFile, isDuplicate, reportProof: signExcelReport(folio,report) });
    } catch (e: any) {
      console.error('[EXPENSE-EXCEL-IMPORT-ERROR]', e);
      return res.status(400).json({ success: false, error: e.message || 'Error al procesar el archivo Excel.' });
    }
  });

  app.get('/api/expenses/download-template', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });

      // Fuente oficial: el Excel original realmente cargado en VIAT-2026-000002.
      // Se modifica únicamente el valor de los montos existentes a 0 y se conserva
      // el resto del XLSX (hojas, estilos, fórmulas, encabezados y estructura).
      const original = await getOfficialTemplateFromFolio();
      const buffer = zeroOfficialTemplateAmounts(original);
      if (!buffer.length) return res.status(503).json({ success: false, error: 'No fue posible generar la plantilla oficial Excel.' });

      res.setHeader('Content-Type', OFFICIAL_TEMPLATE_MIME);
      res.setHeader('Content-Disposition', 'attachment; filename="Reporte de Gastos DIMER.xlsx"');
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (e: any) {
      console.error('[EXPENSE-EXCEL-TEMPLATE-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al descargar la plantilla.' });
    }
  });
  app.get('/api/expenses/search', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.query.folio || '').trim().toUpperCase();
      if (!folio) return res.status(400).json({ success: false, error: 'Debes ingresar un folio para buscar.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: `No se encontró ninguna solicitud con el folio "${folio}".` });

      const privileged = userIsAdminOrFinanzas(user);
      const owner = isOwner(request, user);
      if (!privileged && !owner) return res.status(403).json({ success: false, error: `Acceso restringido: La solicitud ${folio} pertenece a otro solicitante.` });

      let canEdit = false;
      let statusNotice: string | null = null;
      if (request.status === 'PAGADA') canEdit = true;
      else if (request.status === 'COMPROBADA') {
        canEdit = privileged;
        statusNotice = privileged
          ? 'La comprobación está finalizada. Finanzas/Administrador puede corregirla y volver a enviarla.'
          : 'Esta solicitud ya cuenta con comprobación de gastos finalizada y enviada a Finanzas. No puede modificarse.';
      }
      else if (request.status === 'PENDIENTE_APROBACION' || request.status === 'BORRADOR') statusNotice = `La solicitud se encuentra en estado "${request.status}". Aún no ha sido autorizada ni pagada.`;
      else if (request.status === 'APROBADA') statusNotice = 'La solicitud fue autorizada, pero Finanzas aún no registra el pago.';
      else if (request.status === 'RECHAZADA') statusNotice = 'La solicitud fue rechazada y no cuenta con viáticos para comprobar.';
      else if (request.status === 'CANCELADA') statusNotice = 'La solicitud está cancelada.';
      else statusNotice = `La solicitud se encuentra en estado "${request.status}". Solo se pueden comprobar solicitudes pagadas.`;

      // Consulta únicamente el historial de este folio. La ruta anterior
      // sincronizaba todos los autosaves del proyecto en cada búsqueda.
      let verification = await getVerificationByFolioFast(request.folio, request.id);

      // Los documentos V2 tienen como fuente canónica expense_documents + Storage.
      // La pantalla nunca debe depender de que el último autosave haya conservado
      // correctamente supportFiles. Incluso si el borrador está vacío o desfasado,
      // los documentos vigentes del expediente se vuelven a incorporar aquí.
      const canonicalStorageFiles = (await listDocumentsByRequestId(request.id))
        .map(documentAttachmentFromRecord)
        .filter((file) => file.id && file.documentStatus !== 'DELETED' && !isRefundDocumentId(file.id));

      if (canonicalStorageFiles.length > 0) {
        if (!verification) {
          const now = new Date().toISOString();
          const totals = calculateTotals(request, [], undefined);
          verification = {
            id: `exp_${Date.now()}`,
            requestId: request.id,
            folio: request.folio,
            userId: request.userId || user.id,
            userName: request.requesterName || user.name,
            userEmail: request.user?.email || user.email,
            department: request.department || user.department,
            destination: request.destination,
            status: 'BORRADOR',
            items: [],
            ...totals,
            notes: '',
            supportFiles: canonicalStorageFiles,
            pendingFiscalXmls: [],
            createdAt: now,
            updatedAt: now,
          } as ExpenseVerification;
        } else {
          verification = {
            ...verification,
            // Canonical primero; el snapshot conserva además cualquier soporte
            // legado que no pertenezca a Storage.
            supportFiles: mergeSupportFiles(
              [...(verification.supportFiles || []), ...canonicalStorageFiles],
              verification.supportFiles || [],
            ),
          };
        }
      }

      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      return res.json({ success: true, request, verification, canEdit, statusNotice, userRole: user.role, isOwner: owner, isPrivileged: privileged });
    } catch (e: any) {
      console.error('[EXPENSE-SEARCH-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al buscar solicitud' });
    }
  });

  app.delete('/api/expenses/excel/:folio', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.params.folio || '').trim().toUpperCase();
      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para modificar este expediente' });
      if (request.status !== 'PAGADA' && !(request.status === 'COMPROBADA' && privileged)) return res.status(409).json({ success: false, error: 'El expediente no permite eliminar el reporte Excel en su estado actual.' });
      const existing = await getVerificationByFolio(folio);
      if (existing?.excelReports?.length) return res.status(409).json({success:false,error:'El Excel histórico se conserva en expedientes multirreporte.'});
      if (!existing?.originalExcelFile) return res.status(404).json({ success: false, error: 'No existe un reporte Excel original en este expediente.' });
      const now = new Date().toISOString();
      const saved = await saveVerification({ ...existing, originalExcelFile: undefined, excelAuditSummary: undefined, updatedAt: now });
      await recordAuditLog({ requestId: request.id, userId: user.id, action: 'COMPROBACION_EXCEL_ORIGINAL_ELIMINADO', details: { folio, filename: existing.originalExcelFile.name, deletedAt: now } });
      return res.json({ success: true, verification: saved, message: 'Reporte Excel original eliminado. Las partidas importadas se conservaron.' });
    } catch (e: any) {
      console.error('[EXPENSE-EXCEL-DELETE-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al eliminar el reporte Excel.' });
    }
  });

  app.post('/api/expenses/draft', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body.folio || '').trim().toUpperCase();
      const items: ExpenseItem[] = Array.isArray(req.body.items) ? req.body.items : [];
      const notes = String(req.body.notes || '').trim();
      const refund = req.body.refund || undefined;
      const confirmDocumentReview = req.body.confirmDocumentReview === true;
      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para guardar comprobantes en este folio' });
      if (request.status === 'COMPROBADA' && !privileged) {
        return res.status(409).json({ success: false, error: 'La comprobación ya fue finalizada y está cerrada. Solo Finanzas o Administrador puede corregirla.' });
      }
      if (request.status !== 'PAGADA' && request.status !== 'COMPROBADA') {
        return res.status(400).json({ success: false, error: `Solo se pueden registrar comprobantes en solicitudes pagadas. Estado actual: ${request.status}` });
      }
      if (items.length === 0) {
        return res.status(409).json({
          success: false,
          error: 'No se guardó el borrador porque no contiene partidas. El expediente y sus documentos no se modificaron; vuelve a cargar o recuperar las partidas antes de guardar.',
        });
      }

      const totals = calculateTotals(request, items, refund);
      // El autosave no necesita sincronizar toda la tabla audit_logs. Solo
      // requiere conocer la última versión de este expediente.
      const existing = await getVerificationByFolioFast(folio, request.id);
      const archiveLegacyRequested = req.body.archiveLegacyExcelId !== undefined;
      let excelReports;
      try {
        excelReports = validateExcelReports(folio,existing,req.body.excelReports,req.body.excelBaseRevision,items);
        if (archiveLegacyRequested) {
          if (!Array.isArray(excelReports) || excelReports.length >= 100) throw new Error('No se puede archivar el reporte anterior en esta captura.');
          const archive = archiveLegacyExcel(existing,req.body.archiveLegacyExcelId,new Date().toISOString());
          // No se borran partidas históricas ni se presume que pertenecen al último Excel.
          if ((existing?.items || []).some(i => !items.some(next => next.id === i.id))) throw new Error('El retiro histórico debe conservar todas las partidas actuales.');
          excelReports = [...excelReports,archive];
        }
        if (excelReports?.length) await assertExcelReportPersistenceReady();
      } catch (error: any) { return res.status(409).json({success:false,error:error.message}); }
      const now = new Date().toISOString();

      // Los documentos V2 son datos canónicos del expediente. El navegador puede
      // enviar una captura desfasada (por ejemplo al cambiar de submenú justo
      // después de una carga), pero nunca debe poder hacer que un documento ya
      // confirmado en Storage desaparezca del borrador.
      const canonicalStorageFiles = (await listDocumentsByRequestId(request.id))
        .map(documentAttachmentFromRecord)
        .filter((file) => file.id && file.documentStatus !== 'DELETED' && !isRefundDocumentId(file.id));

      const incomingSupportFiles = Array.isArray(req.body.supportFiles)
        ? req.body.supportFiles as ExpenseFileAttachment[]
        : [];

      // Para V2, Storage es la única autoridad sobre documentos persistidos.
      // La captura del navegador solo puede aportar soportes legacy sin storagePath;
      // nunca puede eliminar ni sustituir documentos que ya existen en
      // expense_documents.
      const legacyStoredSupportFiles = (existing?.supportFiles || []).filter((file) => !file?.storagePath);
      const legacyIncomingSupportFiles = incomingSupportFiles.filter((file) => !file?.storagePath);
      const mergedSupportFiles = [
        ...legacyIncomingSupportFiles,
        ...legacyStoredSupportFiles.filter(
          (stored) => !legacyIncomingSupportFiles.some((incoming) => incoming.id === stored.id),
        ),
        ...canonicalStorageFiles,
      ];

      const verification: ExpenseVerification = {
        id: existing?.id || `exp_${Date.now()}`,
        requestId: request.id, folio: request.folio,
        userId: existing?.userId || request.userId || user.id,
        userName: existing?.userName || request.requesterName || user.name,
        userEmail: existing?.userEmail || request.user?.email || user.email,
        department: request.department || user.department, destination: request.destination,
        status: 'BORRADOR', items, ...totals, notes,
        supportFiles: mergedSupportFiles,
        pendingFiscalXmls: Array.isArray(req.body.pendingFiscalXmls) ? req.body.pendingFiscalXmls : (existing?.pendingFiscalXmls || []),
        originalExcelFile: archiveLegacyRequested ? undefined : excelReports !== undefined ? existing?.originalExcelFile : (Object.prototype.hasOwnProperty.call(req.body,'originalExcelFile') ? req.body.originalExcelFile || undefined : existing?.originalExcelFile),
        excelAuditSummary: archiveLegacyRequested ? undefined : excelReports !== undefined ? existing?.excelAuditSummary : (Object.prototype.hasOwnProperty.call(req.body,'excelAuditSummary') ? req.body.excelAuditSummary || undefined : existing?.excelAuditSummary),
        excelReports,
        auditSnapshotId: existing?.auditSnapshotId,
        refund: refund !== undefined ? refund : existing?.refund,
        submittedAt: existing?.submittedAt, updatedAt: now, createdAt: existing?.createdAt || now,
      };
      // Guarda en memoria/cache sin disparar una sincronización global.
      // La persistencia durable continúa siendo el audit log que se inserta abajo.
      const saved = saveVerificationFast(verification);
      const reopen = request.status === 'COMPROBADA' && privileged;
      const atomic = Boolean(excelReports?.length);
      if (reopen && !atomic) {
        await updateRequest(request.id, {
          status:'PAGADA',updatedAt:now,
          comments:`${request.comments || ''} | Corrección de comprobación reabierta por ${user.name}`.trim(),
        });
      }
      await recordAuditLog({
        requestId: request.id,
        userId: user.id,
        action: request.status === 'COMPROBADA' ? 'CORRECCION_COMPROBACION_BORRADOR' : 'COMPROBACION_GASTOS_BORRADOR',
        details: { verification:saved, previousStatus:request.status,
          ...(atomic && reopen ? {atomicExpenseStatus:'PAGADA',atomicExpenseComments:`${request.comments || ''} | Corrección de comprobación reabierta por ${user.name}`.trim()} : {}) },
      });
      return res.json({ success: true, verification: saved });
    } catch (e: any) {
      console.error('[EXPENSE-DRAFT-ERROR]', e);
      return res.status(e.code === '40001' ? 409 : 500).json({ success: false, error: e.message || 'Error al guardar borrador' });
    }
  });

  app.post('/api/expenses/submit', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const folio = String(req.body.folio || '').trim().toUpperCase();
      const items: ExpenseItem[] = Array.isArray(req.body.items) ? req.body.items : [];
      const notes = String(req.body.notes || '').trim();
      const refund = req.body.refund || undefined;
      const confirmDocumentReview = req.body.confirmDocumentReview === true;
      if (!folio) return res.status(400).json({ success: false, error: 'Folio requerido' });
      if (!items.length) return res.status(400).json({ success: false, error: 'Debes agregar al menos un comprobante de gasto para finalizar.' });
      const request = await getRequest(folio);
      if (!request) return res.status(404).json({ success: false, error: 'Solicitud no encontrada' });
      const privileged = userIsAdminOrFinanzas(user);
      if (!privileged && !isOwner(request, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para finalizar esta comprobación' });
      if (request.status === 'COMPROBADA' && !privileged) {
        return res.status(409).json({ success: false, error: 'La comprobación ya fue finalizada. Solo Finanzas o Administrador puede corregirla.' });
      }
      if (request.status !== 'PAGADA' && request.status !== 'COMPROBADA') {
        return res.status(400).json({ success: false, error: `Solo se puede finalizar sobre solicitudes pagadas. Estado actual: ${request.status}` });
      }

      const itemError = validateItems(items);
      if (itemError) return res.status(400).json({ success: false, error: itemError });

      const documentsRequiringReview = getDocumentsRequiringReview(items);
      if (documentsRequiringReview.length > 0 && !confirmDocumentReview) {
        return res.status(409).json({
          success: false,
          error: 'Hay uno o más comprobantes cuya lectura automática requiere revisión. Confirma expresamente la revisión antes de enviar a Finanzas.',
          requiresDocumentReview: true,
          documentCount: documentsRequiringReview.length,
        });
      }

      // Los documentos V2 se validan desde su fuente canónica (Storage + expense_documents).
      // Una captura desfasada del navegador no debe ocultar ni duplicar documentos del expediente.
      const existing = await getVerificationByFolioFast(folio, request.id) || await getVerificationByFolio(folio);
      const canonicalStorageFiles = (await listDocumentsByRequestId(request.id))
        .map(documentAttachmentFromRecord)
        .filter((file) => file.id && file.documentStatus !== 'DELETED' && !isRefundDocumentId(file.id));
      const incomingSupportFiles = Array.isArray(req.body.supportFiles)
        ? req.body.supportFiles as ExpenseFileAttachment[]
        : undefined;
      const mergedSupportFiles = mergeSupportFiles(existing?.supportFiles, incomingSupportFiles);
      const supportFiles = mergeSupportFiles(mergedSupportFiles, canonicalStorageFiles);
      const pendingFiscalXmls = Array.isArray(req.body.pendingFiscalXmls)
        ? req.body.pendingFiscalXmls as ExpenseFileAttachment[]
        : (existing?.pendingFiscalXmls || []);

      let excelReports;
      try {
        excelReports = validateExcelReports(folio,existing,req.body.excelReports,req.body.excelBaseRevision,items);
        if (excelReports?.length) await assertExcelReportPersistenceReady();
      } catch (error: any) { return res.status(409).json({success:false,error:error.message}); }
      // La referencia Excel es informativa. El cierre conserva la regla documental vigente, incluida la captura manual.
      const reconciliationError = validateDocumentReconciliation(items, supportFiles, pendingFiscalXmls);
      if (reconciliationError) return res.status(400).json({ success: false, error: reconciliationError });

      const totalsBeforeRefund = calculateTotals(request, items);
      const refundError = validateRefund(totalsBeforeRefund.difference, refund);
      if (refundError) return res.status(400).json({ success: false, error: refundError });
      const totals = calculateTotals(request, items, refund);
      const now = new Date().toISOString();
      const verification: ExpenseVerification = {
        id: existing?.id || `exp_${Date.now()}`,
        requestId: request.id, folio: request.folio,
        userId: existing?.userId || request.userId || user.id,
        userName: existing?.userName || request.requesterName || user.name,
        userEmail: existing?.userEmail || request.user?.email || user.email,
        department: request.department || user.department, destination: request.destination,
        status: 'ENVIADA', items, ...totals, notes,
        supportFiles,
        pendingFiscalXmls,
        originalExcelFile: excelReports !== undefined ? existing?.originalExcelFile : req.body.originalExcelFile || existing?.originalExcelFile,
        excelAuditSummary: excelReports !== undefined ? existing?.excelAuditSummary : req.body.excelAuditSummary || existing?.excelAuditSummary,
        excelReports,
        auditSnapshotId: existing?.auditSnapshotId,
        refund: refund !== undefined ? refund : existing?.refund,
        submittedAt: now, updatedAt: now, createdAt: existing?.createdAt || now,
      };

      const saved = await saveVerification(verification);
      const atomic = Boolean(excelReports?.length);
      const updatedRequest = atomic ? {...request,status:'COMPROBADA' as const,updatedAt:now} : await updateRequest(request.id,{status:'COMPROBADA',updatedAt:now});
      await recordAuditLog({requestId:request.id,userId:user.id,action:'COMPROBACION_GASTOS_FINALIZADA',
        details:{verification:saved,folio:request.folio,submittedAt:now,...(atomic?{previousStatus:request.status,atomicExpenseStatus:'COMPROBADA'}:{})}});
      // En multirreporte el cambio de estado y el snapshot se confirman en la misma transacción PostgreSQL.

      const finanzasEmail = effectiveFinanzasEmail();
      if (finanzasEmail && finanzasEmail !== user.email.toLowerCase()) {
        const emailHtml = buildExpenseVerificationSubmittedEmailHtml({ request: updatedRequest, user, verification: saved, appUrl: resolveBaseUrl(req) });
        const subject = `[COMPROBACIÓN DE GASTOS RECIBIDA] Folio ${request.folio} - ${request.requesterName || user.name}`;
        try {
          console.log(`[EXPENSES-MAIL] Enviando notificación de comprobación a Finanzas: ${finanzasEmail}`);
          await sendEmail({ to: finanzasEmail, subject, html: emailHtml, requestId: request.id, folio: request.folio });
        } catch (mailErr) {
          console.error('[EXPENSES-MAIL-ERROR] Error al enviar notificación a Finanzas:', mailErr);
        }
      } else if (!finanzasEmail) {
        console.warn('[EXPENSES-MAIL-WARN] No hay FINANZAS_URL ni FINANZAS_EMAIL configurado. No se envía correo a Finanzas.');
      }

      return res.json({ success: true, request: updatedRequest, verification: saved, message: 'Comprobación finalizada y enviada a Finanzas con éxito.' });
    } catch (e: any) {
      console.error('[EXPENSE-SUBMIT-ERROR]', e);
      return res.status(e.code === '40001' ? 409 : 500).json({ success: false, error: e.message || 'Error al finalizar comprobación' });
    }
  });

  app.get('/api/expenses/list', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const all = await listAllVerificationSummaries();
      if (userIsAdminOrFinanzas(user)) return res.json({ success: true, verifications: all });
      return res.json({
        success: true,
        verifications: all.filter(v =>
          v.userId === user.id || v.userEmail?.toLowerCase() === user.email.toLowerCase(),
        ),
      });
    } catch (e: any) {
      console.error('[EXPENSE-LIST-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al listar comprobaciones' });
    }
  });

  app.get('/api/expenses/file/:fileId', async (req: Request, res: Response) => {
    try {
      const user = await getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, error: 'Autenticación requerida' });
      const fileId = String(req.params.fileId || '').trim();
      const requestedFolio = String(req.query.folio || '').trim().toUpperCase();
      if (!fileId) return res.status(400).json({ success: false, error: 'ID de archivo requerido' });

      // V2: los comprobantes nuevos viven en Supabase Storage y ya no conservan
      // el binario Base64 dentro de audit_logs. Servimos el objeto desde Storage
      // después de validar exactamente el mismo permiso del expediente.
      const v2Document = await getExpenseDocument(fileId);
      if (v2Document) {
        if (v2Document.status === 'DELETED') return res.status(404).json({ success: false, error: 'El documento ya no está disponible.' });
        const v2Request = await getRequest(v2Document.folio);
        if (!v2Request || v2Request.id !== v2Document.request_id) {
          return res.status(404).json({ success: false, error: 'Solicitud relacionada no encontrada' });
        }
        if (!userIsAdminOrFinanzas(user) && !isOwner(v2Request, user)) {
          return res.status(403).json({ success: false, error: 'No tienes permiso para consultar este archivo' });
        }

        const buffer = await downloadObject(v2Document.storage_path);
        const inline = String(req.query.inline || '') === '1';
        const safeName = String(v2Document.original_name || 'documento').replace(/[\r\n\"]/g, '_');
        res.setHeader('Content-Type', v2Document.mime_type || 'application/octet-stream');
        res.setHeader(
          'Content-Disposition',
          inline
            ? `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
            : `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
        );
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Length', buffer.length);
        return res.send(buffer);
      }

      const request = requestedFolio ? await getRequest(requestedFolio) : null;
      const found = request
        ? await findFileById(fileId, request.id)
        : await findFileById(fileId);
      if (!found) return res.status(404).json({ success: false, error: 'Archivo no encontrado' });

      if (request && found.folio !== request.folio) return res.status(404).json({success:false,error:'Archivo no encontrado en este expediente.'});
      const resolvedRequest = request || await getRequest(found.folio);
      if (!resolvedRequest) return res.status(404).json({ success: false, error: 'Solicitud relacionada no encontrada' });
      if (!userIsAdminOrFinanzas(user) && !isOwner(resolvedRequest, user)) return res.status(403).json({ success: false, error: 'No tienes permiso para consultar este archivo' });

      const file = found.file;
      const matches = String(file.dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
      let buffer: Buffer;
      let contentType: string;
      if (matches) {
        buffer = Buffer.from(matches[2], 'base64');
        contentType = matches[1] || file.type || 'application/octet-stream';
      } else if (file.storagePath) {
        // Los reportes Excel originales se conservan como objetos privados en Storage.
        buffer = await downloadObject(file.storagePath);
        contentType = file.type || OFFICIAL_TEMPLATE_MIME;
      } else {
        return res.status(404).json({
          success: false,
          error: 'El contenido binario de este documento ya no está disponible en el expediente.',
        });
      }
      const inline = String(req.query.inline || '') === '1';
      const safeName = String(file.name || 'documento').replace(/[\r\n"]/g, '_');

      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        inline
          ? `inline; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
          : `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Length', buffer.length);
      return res.send(buffer);
    } catch (e: any) {
      console.error('[EXPENSE-FILE-ERROR]', e);
      return res.status(500).json({ success: false, error: e.message || 'Error al servir archivo' });
    }
  });
}
