import { readFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import {
  signXml,
  validateXml,
  authorizeXml,
} from 'osodreamer-sri-xml-signer';
import { query, getClient } from '../config/database.js';
import cloudinary from '../config/cloudinary.js';
import logger from '../utils/logger.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import {
  getConfig,
  getEmissionPointForInvoice,
  generateSriAccessKey,
  assertSriAccessKeyMatchesInvoiceNumber,
} from './einvoicingService.js';
import {
  assertValidRemissionPayload,
  buildRemissionXml,
} from './remissionXml.js';
import { createRemissionPdf } from './remissionPdf.js';

const CLOUDINARY_SIGNATURE_PREFIX = 'cloudinary:';

function serviceError(message, statusCode = 500) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  try {
    return JSON.parse(value || JSON.stringify(fallback));
  } catch {
    throw serviceError('Datos JSONB de guía inválidos', 409);
  }

  function validateRemissionId(id) {
    if (!/^\d+$/.test(String(id || ''))) {
      throw serviceError('Identificador de guía inválido', 400);
    }
  }

  function assertRemissionBranch(remission, options = {}) {
    const authenticatedBranchId = options.authenticatedBranchId;
    if (authenticatedBranchId == null || authenticatedBranchId === '') return;
    const remissionBranchId = remission?.data?.branch_id;
    if (!remissionBranchId ||
        String(remissionBranchId) !== String(authenticatedBranchId)) {
      throw serviceError('La guía no pertenece a la sucursal autenticada', 403);
    }
  }
}

function parseRemissionRow(row) {
  const data = parseJson(row?.data, {});
  return {
    id: row.id,
    number: row.number || data.number || null,
    emission_date: row.emission_date || data.issue_date || null,
    status: data.status || row.status || 'borrador',
    data,
    created_at: row.created_at,
  };
}

function toPublicRemission(row) {
  const parsed = parseRemissionRow(row);
  const data = parsed.data;
  const firstRecipient = Array.isArray(data.recipients) ? data.recipients[0] : null;
  const carrier = data.carrier || {};
  return {
    id: parsed.id,
    number: parsed.number,
    emission_date: parsed.emission_date,
    status: parsed.status,
    destinatario: firstRecipient?.name || null,
    ruc_destinatario: firstRecipient?.identification || null,
    direccion_destino: firstRecipient?.destination_address || null,
    motivo_traslado: firstRecipient?.reason || null,
    fecha_inicio_transporte: data.start_transport_date || null,
    fecha_fin_transporte: data.end_transport_date || null,
    transportista: carrier.name || null,
    ruc_transportista: carrier.identification || null,
    placa: carrier.plate || null,
    signed_xml: data.signed_xml || null,
    access_key: data.access_key || null,
    auth_number: data.auth_number || null,
    auth_date: data.auth_date || null,
    sri_message: data.sri_message || null,
    sri_json: data.sri_json || null,
    data,
    created_at: parsed.created_at,
  };
}

function formatSriComponent(value, width, label) {
  const component = String(value ?? '').trim();
  if (!/^\d+$/.test(component) || component.length > width || Number(component) <= 0) {
    throw serviceError(`${label} inválido`, 400);
  }
  return component.padStart(width, '0');
}

function formatSriInvoiceNumber(establishmentCode, emissionPointCode, sequence) {
  const estab = formatSriComponent(establishmentCode, 3, 'Establecimiento');
  const ptoEmi = formatSriComponent(emissionPointCode, 3, 'Punto de emisión');
  const numericSequence = Number(sequence);
  if (!Number.isSafeInteger(numericSequence) ||
      numericSequence <= 0 ||
      numericSequence > 999999999) {
    throw serviceError('Secuencia SRI fuera del rango permitido', 409);
  }
  const secuencial = String(numericSequence).padStart(9, '0');
  return {
    estab,
    ptoEmi,
    secuencial,
    invoiceNumber: `${estab}-${ptoEmi}-${secuencial}`,
  };
}

async function getSignatureBuffer(config) {
  if (config.p12_base64) {
    return Buffer.from(config.p12_base64, 'base64');
  }
  if (config.p12_path?.startsWith(CLOUDINARY_SIGNATURE_PREFIX)) {
    const publicId = config.p12_path
      .slice(CLOUDINARY_SIGNATURE_PREFIX.length)
      .replace(/\.p12$/i, '');
    const downloadUrl = cloudinary.utils.private_download_url(publicId, 'p12', {
      resource_type: 'raw',
      type: 'authenticated',
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    const response = await fetch(downloadUrl);
    if (!response.ok) {
      throw serviceError(`No se pudo descargar la firma electrónica (HTTP ${response.status})`, 502);
    }
    return Buffer.from(await response.arrayBuffer());
  }
  if (config.p12_path) return readFile(config.p12_path);
  throw serviceError('No hay firma electrónica cargada', 409);
}

function getEnvironmentFromSignedXml(signedXml) {
  const match = String(signedXml || '').match(/<ambiente>\s*([12])\s*<\/ambiente>/);
  if (!match) throw serviceError('No se pudo determinar el ambiente SRI', 409);
  return match[1];
}

function xmlTag(xml, tagName) {
  const match = String(xml || '').match(
    new RegExp(`<${tagName}>\\s*([^<]+?)\\s*</${tagName}>`)
  );
  return match?.[1]?.trim() || null;
}

function assertRemissionSignedXml(signedXml, accessKey, emissionPoint, number) {
  const xmlAccessKey = xmlTag(signedXml, 'claveAcceso');
  const xmlDocumentType = xmlTag(signedXml, 'codDoc');
  const xmlEstablishment = xmlTag(signedXml, 'estab');
  const xmlEmissionPoint = xmlTag(signedXml, 'ptoEmi');
  const xmlSequence = xmlTag(signedXml, 'secuencial');
  if (!xmlAccessKey ||
      xmlAccessKey !== accessKey ||
      xmlDocumentType !== '06' ||
      !xmlEstablishment ||
      !xmlEmissionPoint ||
      !xmlSequence) {
    throw serviceError('El XML firmado no corresponde a una guía de remisión válida', 409);
  }
  const numbering = formatSriNumbering(emissionPoint, Number(xmlSequence));
  if (xmlEstablishment !== numbering.estab ||
      xmlEmissionPoint !== numbering.ptoEmi ||
      xmlSequence !== numbering.secuencial) {
    throw serviceError('El XML firmado no corresponde al punto de emisión seleccionado', 409);
  }
  assertSriAccessKeyMatchesInvoiceNumber(accessKey, numbering);
  if (number && String(number) !== numbering.invoiceNumber) {
    throw serviceError('El número guardado no coincide con el XML firmado', 409);
  }
  getEnvironmentFromSignedXml(signedXml);
}

function normalizeAuthorizationResult(authResult) {
  if (!authResult) return { state: 'PENDIENTE', messages: [] };
  const state = String(
    authResult.estadoAutorizacion ||
    authResult.estado ||
    authResult.estadoComprobante ||
    ''
  ).trim().toUpperCase();
  const messages = Array.isArray(authResult.mensajes)
    ? authResult.mensajes
    : Array.isArray(authResult.mensajes?.mensaje)
      ? authResult.mensajes.mensaje
      : authResult.mensajes?.mensaje
        ? [authResult.mensajes.mensaje]
        : authResult.mensaje
          ? [authResult.mensaje]
          : [];
  return {
    state: state || 'PENDIENTE',
    accessKey: authResult.claveAcceso || authResult.claveAccesoConsultada || null,
    authorizationDate: authResult.fechaAutorizacion ||
      authResult.fechaAutorizacionComprobante || null,
    messages,
  };
}

function isAccessKeyRegisteredError(value) {
  const message = typeof value === 'string'
    ? value
    : value?.message || value?.mensaje || '';
  return /CLAVE ACCESO REGISTRADA/i.test(message);
}

function buildDraftData(payload, options = {}) {
  const now = new Date().toISOString();
  return {
    version: 1,
    status: 'borrador',
    issue_date: payload.issue_date,
    start_transport_date: payload.start_transport_date,
    end_transport_date: payload.end_transport_date,
    departure_address: payload.departure_address,
    carrier: payload.carrier,
    recipients: payload.recipients,
    additional_info: payload.additional_info || [],
    idempotency_key: payload.idempotency_key,
    branch_id: payload.branch_id || null,
    emission_point_id: Number(payload.emission_point_id),
    created_by: options.userId || null,
    events: [{
      type: 'created',
      at: now,
      user_id: options.userId || null,
    }],
  };
}

function mergeDraftData(current, payload, options = {}) {
  const now = new Date().toISOString();
  return {
    ...current,
    status: 'borrador',
    issue_date: payload.issue_date,
    start_transport_date: payload.start_transport_date,
    end_transport_date: payload.end_transport_date,
    departure_address: payload.departure_address,
    carrier: payload.carrier,
    recipients: payload.recipients,
    additional_info: payload.additional_info || [],
    idempotency_key: current.idempotency_key,
    branch_id: payload.branch_id || current.branch_id || null,
    emission_point_id: Number(payload.emission_point_id),
    events: [
      ...(Array.isArray(current.events) ? current.events : []),
      {
        type: 'updated',
        at: now,
        user_id: options.userId || null,
      },
    ],
  };
}

async function updateRemissionRow(schema, id, {
  number,
  emissionDate,
  status,
  data,
  expectedStatus,
  expectedDataStatus,
}) {
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const conditions = ['id = $5'];
  const params = [number || null, emissionDate || null, status, JSON.stringify(data), id];
  if (expectedStatus) {
    params.push(expectedStatus);
    conditions.push(`status = $${params.length}`);
  }
  if (expectedDataStatus) {
    params.push(expectedDataStatus);
    conditions.push(`data->>'status' = $${params.length}`);
  }
  const { rows } = await query(
    `UPDATE ${schemaQuoted}.einvoice_remissions
        SET number = COALESCE($1, number),
            emission_date = COALESCE($2, emission_date),
            status = $3,
            data = $4::jsonb
      WHERE ${conditions.join(' AND ')}
      RETURNING *`,
    params
  );
  if (!rows[0]) {
    if (expectedStatus || expectedDataStatus) return null;
    throw serviceError('Guía de remisión no encontrada', 404);
  }
  return toPublicRemission(rows[0]);
}

async function claimRemissionTransmission(schema, id, claimId) {
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const { rows } = await query(
    `UPDATE ${schemaQuoted}.einvoice_remissions
        SET data = jsonb_set(
          data,
          '{transmission_claim}',
          to_jsonb($1::text),
          true
        )
      WHERE id = $2
        AND status = 'pendiente'
        AND data->>'transmission_claim' IS NULL
      RETURNING *`,
    [claimId, id]
  );
  return rows[0] ? toPublicRemission(rows[0]) : null;
}

function formatSriNumbering(emissionPoint, sequence) {
  return formatSriInvoiceNumber(
    emissionPoint.sri_establishment_code,
    emissionPoint.code,
    sequence
  );
}

async function transmitRemissionToSri(schema, remission, config, emissionPoint) {
  const data = remission.data || {};
  const signedXml = data.signed_xml;
  const accessKey = data.access_key;
  const environment = getEnvironmentFromSignedXml(signedXml);
  const envStr = environment === '2' ? 'prod' : 'test';
  const receiveDelays = [1000, 2000];
  const authorizationDelays = [1000, 2000, 3000, 5000];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let receiptResponse = null;
  let receiptSent = data.receipt_sent === true;
  let sriMessage = null;

  if (!receiptSent) {
    for (let attempt = 0; attempt <= receiveDelays.length; attempt += 1) {
      try {
        receiptResponse = await validateXml({
          xml: new TextEncoder().encode(signedXml),
          env: envStr,
        });
        if (receiptResponse?.estado) break;
      } catch (error) {
        if (isAccessKeyRegisteredError(error)) {
          receiptResponse = { estado: 'RECIBIDA', alreadyRegistered: true };
          break;
        }
        sriMessage = error?.message || 'Error temporal recibiendo guía';
        if (attempt < receiveDelays.length) {
          await sleep(receiveDelays[attempt]);
          continue;
        }
      }
    }
    receiptSent = receiptResponse?.estado === 'RECIBIDA' ||
      receiptResponse?.alreadyRegistered === true;
  }

  let nextData = {
    ...data,
    transmission_claim: null,
    receipt_sent: receiptSent,
    receipt_response: receiptResponse || data.receipt_response || null,
    sri_message: sriMessage,
  };

  if (!receiptSent) {
    nextData.status = 'pendiente';
    nextData.events = [
      ...(Array.isArray(data.events) ? data.events : []),
      { type: 'receipt_pending', at: new Date().toISOString(), message: sriMessage },
    ];
    const receiptUpdate = await updateRemissionRow(schema, remission.id, {
      status: 'pendiente',
      data: nextData,
      expectedStatus: 'pendiente',
      expectedDataStatus: 'pendiente',
    });
    if (!receiptUpdate) return getRemission(schema, remission.id);
    return toPublicRemission({
      id: remission.id,
      number: remission.number,
      emission_date: remission.emission_date,
      status: 'pendiente',
      data: nextData,
      created_at: remission.created_at,
    });
  }

  let authorizationResult = null;
  let status = 'pendiente';
  let authNumber = null;
  let authDate = null;
  let authorizationMessage = null;

  for (let attempt = 0; attempt <= authorizationDelays.length; attempt += 1) {
    try {
      authorizationResult = await authorizeXml({ claveAcceso: accessKey, env: envStr });
      const normalized = normalizeAuthorizationResult(authorizationResult);
      if (normalized.state === 'AUTORIZADO') {
        status = 'autorizada';
        authNumber = normalized.accessKey || accessKey;
        authDate = normalized.authorizationDate
          ? new Date(normalized.authorizationDate)
          : new Date();
        authorizationMessage = null;
        break;
      }
      if (['NO AUTORIZADO', 'RECHAZADA', 'DEVUELTA'].includes(normalized.state)) {
        status = 'rechazada';
        authorizationMessage = normalized.messages
          .map(message => typeof message === 'string' ? message : message?.mensaje)
          .filter(Boolean)
          .join(' | ') || normalized.state;
        break;
      }
      authorizationMessage = normalized.messages
        .map(message => typeof message === 'string' ? message : message?.mensaje)
        .filter(Boolean)
        .join(' | ') || normalized.state;
    } catch (error) {
      authorizationMessage = error?.message || 'Autorización pendiente';
    }

    if (attempt < authorizationDelays.length) {
      await sleep(authorizationDelays[attempt]);
    }
  }

  nextData = {
    ...nextData,
    transmission_claim: null,
    status,
    auth_number: authNumber,
    auth_date: authDate ? authDate.toISOString() : null,
    sri_message: authorizationMessage,
    sri_json: authorizationResult,
    events: [
      ...(Array.isArray(data.events) ? data.events : []),
      {
        type: status === 'autorizada' ? 'authorized' : status,
        at: new Date().toISOString(),
        message: authorizationMessage,
      },
    ],
  };

  const updated = await updateRemissionRow(schema, remission.id, {
    status,
    data: nextData,
    expectedStatus: 'pendiente',
    expectedDataStatus: 'pendiente',
  });
  if (!updated) return getRemission(schema, remission.id);
  logger.info({
    remissionId: remission.id,
    status,
    environment,
    emissionPointId: emissionPoint.id,
  }, 'Remission SRI transmission completed');
  return updated;
}

export async function listRemissions(schema, {
  limit = 100,
  offset = 0,
  search = '',
  date = '',
  status = '',
  branchId = '',
  authenticatedBranchId = null,
} = {}) {
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const searchTerm = String(search || '').trim();
  const dateTerm = String(date || '').trim();
  const statusTerm = String(status || '').trim();
  const requestedBranchTerm = String(branchId || '').trim();
  const authenticatedBranchTerm = authenticatedBranchId == null
    ? ''
    : String(authenticatedBranchId).trim();
  if (authenticatedBranchTerm &&
      requestedBranchTerm &&
      requestedBranchTerm !== authenticatedBranchTerm) {
    throw serviceError('La sucursal solicitada no coincide con el contexto autenticado', 403);
  }
  const branchTerm = authenticatedBranchTerm || requestedBranchTerm;
  if (dateTerm && !/^\d{4}-\d{2}-\d{2}$/.test(dateTerm)) {
    throw serviceError('Fecha de filtro inválida', 400);
  }
  if (statusTerm && !['borrador', 'pendiente', 'autorizada', 'rechazada', 'error'].includes(statusTerm)) {
    throw serviceError('Estado de filtro inválido', 400);
  }
  const { rows } = await query(
    `SELECT id, number, emission_date, status, data, created_at
       FROM ${schemaQuoted}.einvoice_remissions
      WHERE ($1 = '' OR number::text ILIKE $1 OR data::text ILIKE $1)
        AND ($2 = '' OR emission_date::date = $2::date)
        AND ($3 = '' OR status = $3)
        AND ($4 = '' OR data->>'branch_id' = $4)
      ORDER BY emission_date DESC NULLS LAST, created_at DESC
      LIMIT $5 OFFSET $6`,
    [
      searchTerm ? `%${searchTerm}%` : '',
      dateTerm,
      statusTerm,
      branchTerm,
      safeLimit,
      safeOffset,
    ]
  );
  return rows.map(toPublicRemission);
}

export async function getRemission(schema, id, options = {}) {
  validateRemissionId(id);
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const { rows } = await query(
    `SELECT id, number, emission_date, status, data, created_at
       FROM ${schemaQuoted}.einvoice_remissions
      WHERE id = $1
      LIMIT 1`,
    [id]
  );
  if (!rows[0]) throw serviceError('Guía de remisión no encontrada', 404);
  const remission = toPublicRemission(rows[0]);
  assertRemissionBranch(remission, options);
  return remission;
}

export async function createRemissionDraft(schema, payload, options = {}) {
  const normalizedPayload = {
    ...payload,
    idempotency_key: payload.idempotency_key || randomUUID(),
  };
  assertValidRemissionPayload(normalizedPayload);
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
      [schema, normalizedPayload.idempotency_key]
    );
    const { rows: existingRows } = await client.query(
      `SELECT id, number, emission_date, status, data, created_at
         FROM ${schemaQuoted}.einvoice_remissions
        WHERE data->>'idempotency_key' = $1
        LIMIT 1`,
      [normalizedPayload.idempotency_key]
    );
    if (existingRows[0]) {
      await client.query('COMMIT');
      return toPublicRemission(existingRows[0]);
    }
    const emissionPoint = await getEmissionPointForInvoice(client, schema, {
      emission_point_id: normalizedPayload.emission_point_id,
      authenticated_branch_id: options.authenticatedBranchId ?? normalizedPayload.branch_id ?? null,
    });
    const data = buildDraftData({
      ...normalizedPayload,
      branch_id: String(emissionPoint.branch_id),
      emission_point_id: emissionPoint.id,
    }, options);
    const { rows } = await client.query(
      `INSERT INTO ${schemaQuoted}.einvoice_remissions
         (number, emission_date, status, data)
       VALUES (NULL, $1, 'borrador', $2::jsonb)
       RETURNING id, number, emission_date, status, data, created_at`,
      [`${normalizedPayload.issue_date}T12:00:00Z`, JSON.stringify(data)]
    );
    await client.query('COMMIT');
    return toPublicRemission(rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function updateRemissionDraft(schema, id, payload, options = {}) {
  validateRemissionId(id);
  assertValidRemissionPayload(payload);
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, number, emission_date, status, data, created_at
         FROM ${schemaQuoted}.einvoice_remissions
        WHERE id = $1
        FOR UPDATE`,
      [id]
    );
    if (!rows[0]) throw serviceError('Guía de remisión no encontrada', 404);
    const current = parseRemissionRow(rows[0]);
    assertRemissionBranch(current, options);
    if (current.status !== 'borrador') {
      throw serviceError('Solo se puede editar una guía en borrador', 409);
    }
    const emissionPoint = await getEmissionPointForInvoice(client, schema, {
      emission_point_id: payload.emission_point_id,
      authenticated_branch_id: options.authenticatedBranchId ?? payload.branch_id ?? null,
    });
    const data = mergeDraftData(current.data, {
      ...payload,
      branch_id: String(emissionPoint.branch_id),
      emission_point_id: emissionPoint.id,
    }, options);
    const { rows: updatedRows } = await client.query(
      `UPDATE ${schemaQuoted}.einvoice_remissions
          SET emission_date = $1, status = 'borrador', data = $2::jsonb
        WHERE id = $3
        RETURNING id, number, emission_date, status, data, created_at`,
      [`${payload.issue_date}T12:00:00Z`, JSON.stringify(data), id]
    );
    await client.query('COMMIT');
    return toPublicRemission(updatedRows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function emitRemission(schema, id, options = {}) {
  validateRemissionId(id);
  const schemaQuoted = quoteTenantSchema(schema);
  if (!schemaQuoted) throw serviceError('Tenant schema inválido', 400);
  const client = await getClient();
  let remission;
  let config;
  let emissionPoint;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, number, emission_date, status, data, created_at
         FROM ${schemaQuoted}.einvoice_remissions
        WHERE id = $1
        FOR UPDATE`,
      [id]
    );
    if (!rows[0]) throw serviceError('Guía de remisión no encontrada', 404);
    remission = parseRemissionRow(rows[0]);
    assertRemissionBranch(remission, options);
    if (remission.status === 'autorizada') {
      await client.query('COMMIT');
      return toPublicRemission(rows[0]);
    }

    config = await getConfig(schema);
    if (!config?.ruc) throw serviceError('RUC del emisor no configurado', 409);
    if (!config?.razon_social) {
      throw serviceError('Razón social del emisor no configurada', 409);
    }
    if (!config?.direccion_matriz) {
      throw serviceError('Dirección matriz del emisor no configurada', 409);
    }
    if (!['1', '2'].includes(String(config?.ambiente))) {
      throw serviceError('Ambiente SRI del emisor no configurado', 409);
    }
    if (!config.p12_base64 && !config.p12_path) {
      throw serviceError('No hay firma electrónica cargada', 409);
    }

    emissionPoint = await getEmissionPointForInvoice(client, schema, {
      emission_point_id: remission.data.emission_point_id,
      authenticated_branch_id: options.authenticatedBranchId ?? remission.data.branch_id ?? null,
    });

    let data = { ...remission.data };
    if (!data.signed_xml || !data.access_key) {
      const sequenceResult = await client.query(
        `SELECT current_sequence
           FROM ${schemaQuoted}.sri_sequences
          WHERE emission_point_id = $1
            AND document_type = '06'
          FOR UPDATE`,
        [emissionPoint.id]
      );
      if (!sequenceResult.rows[0]) {
        throw serviceError('No existe secuencia SRI para guía de remisión', 409);
      }
      const sequence = Number(sequenceResult.rows[0].current_sequence) + 1;
      await client.query(
        `UPDATE ${schemaQuoted}.sri_sequences
            SET current_sequence = $2, updated_at = NOW()
          WHERE emission_point_id = $1
            AND document_type = '06'`,
        [emissionPoint.id, sequence]
      );

      const numbering = formatSriNumbering(emissionPoint, sequence);
      const accessKey = generateSriAccessKey({
        date: new Date(`${data.issue_date}T12:00:00Z`),
        documentType: '06',
        ruc: config.ruc,
        environment: emissionPoint.sri_environment,
        establishment: numbering.estab,
        emissionPoint: numbering.ptoEmi,
        sequence,
      });
      assertSriAccessKeyMatchesInvoiceNumber(accessKey, numbering);
      const xml = buildRemissionXml({
        payload: data,
        config,
        numbering,
        accessKey,
        environment: emissionPoint.sri_environment,
      });
      const signedXml = await signXml({
        p12Buffer: new Uint8Array(await getSignatureBuffer(config)),
        password: config.p12_password || '',
        xmlBuffer: new TextEncoder().encode(xml),
      });
      const normalizedSignedXml = typeof signedXml === 'string'
        ? signedXml
        : new TextDecoder().decode(signedXml);
      data = {
        ...data,
        status: 'pendiente',
        number: numbering.invoiceNumber,
        sequence,
        access_key: accessKey,
        signed_xml: normalizedSignedXml,
        receipt_sent: false,
        receipt_response: null,
        sri_message: null,
        sri_json: null,
        events: [
          ...(Array.isArray(data.events) ? data.events : []),
          { type: 'signed', at: new Date().toISOString(), number: numbering.invoiceNumber },
        ],
      };
      const updated = await client.query(
        `UPDATE ${schemaQuoted}.einvoice_remissions
            SET number = $1,
                emission_date = $2,
                status = 'pendiente',
                data = $3::jsonb
          WHERE id = $4
          RETURNING id, number, emission_date, status, data, created_at`,
        [numbering.invoiceNumber, `${data.issue_date}T12:00:00Z`, JSON.stringify(data), id]
      );
      remission = parseRemissionRow(updated.rows[0]);
    } else {
      assertRemissionSignedXml(
        data.signed_xml,
        data.access_key,
        emissionPoint,
        remission.number
      );
      data.status = 'pendiente';
      const updated = await client.query(
        `UPDATE ${schemaQuoted}.einvoice_remissions
            SET status = 'pendiente', data = $1::jsonb
          WHERE id = $2
          RETURNING id, number, emission_date, status, data, created_at`,
        [JSON.stringify(data), id]
      );
      remission = parseRemissionRow(updated.rows[0]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  try {
    const claim = await claimRemissionTransmission(
      schema,
      id,
      randomUUID()
    );
    if (!claim) return getRemission(schema, id);
    return await transmitRemissionToSri(schema, claim, config, emissionPoint);
  } catch (error) {
    const failedData = {
      ...remission.data,
      transmission_claim: null,
      status: 'error',
      sri_message: error?.message || 'Error transmitiendo guía',
      events: [
        ...(Array.isArray(remission.data.events) ? remission.data.events : []),
        { type: 'error', at: new Date().toISOString(), message: error?.message },
      ],
    };
    await updateRemissionRow(schema, id, {
      status: 'error',
      data: failedData,
      expectedStatus: 'pendiente',
      expectedDataStatus: 'pendiente',
    });
    throw error;
  }
}

export async function getRemissionXml(schema, id, options = {}) {
  const remission = await getRemission(schema, id, options);
  if (!remission.data?.signed_xml) {
    throw serviceError('XML firmado no disponible', 409);
  }
  return remission.data.signed_xml;
}

export async function generateRemissionPdf(schema, id, options = {}) {
  const remission = await getRemission(schema, id, options);
  if (remission.status !== 'autorizada' ||
      !remission.data?.signed_xml ||
      !remission.data?.access_key) {
    throw serviceError('El PDF estará disponible cuando la guía esté autorizada', 409);
  }
  const config = await getConfig(schema);
  return createRemissionPdf(remission, config);
}

export async function recordRemissionEmail(schema, id, {
  email,
  userId,
  options = {},
}) {
  validateRemissionId(id);
  const remission = await getRemission(schema, id, options);
  const now = new Date().toISOString();
  const data = {
    ...remission.data,
    email_history: [
      ...(Array.isArray(remission.data?.email_history)
        ? remission.data.email_history
        : []),
      {
        email,
        sent_at: now,
        user_id: userId || null,
        status: 'sent',
      },
    ],
    events: [
      ...(Array.isArray(remission.data?.events) ? remission.data.events : []),
      {
        type: 'email_sent',
        at: now,
        user_id: userId || null,
        email,
      },
    ],
  };
  await updateRemissionRow(schema, id, {
    status: remission.status,
    data,
    expectedStatus: remission.status,
    expectedDataStatus: remission.status,
  });
  return { email, sent_at: now };
}
