/**
 * einvoicingService.js
 * Servicio central para emisión y gestión de facturas electrónicas SRI.
 * Usa osodreamer-sri-xml-signer.
 */
import { readFile } from 'fs/promises';
import PDFDocument from 'pdfkit';
import {
  generateXmlInvoice,
  signXml,
  validateXml,
  authorizeXml,
} from 'osodreamer-sri-xml-signer';
import { query, getClient } from '../config/database.js';
import logger from '../utils/logger.js';
import { sendInvoiceEmail } from './emailService.js';
import cloudinary from '../config/cloudinary.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { createInboxNotification } from './inboxService.js';
import { getPkcs12CertificateValidUntil } from '../utils/pkcs12Certificate.js';

const CLOUDINARY_SIGNATURE_PREFIX = 'cloudinary:';

// ------------------- Helpers --------------------
function pad(n, len) {
  return String(n).padStart(len, '0');
}

function serviceError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function isAccessKeyRegisteredError(value) {
  const message = typeof value === 'string'
    ? value
    : value?.message || value?.mensaje || '';
  return /CLAVE ACCESO REGISTRADA/i.test(message);
}

function normalizeAuthorizationResult(authResult) {
  if (!authResult) return { state: 'PENDIENTE', messages: [] };
  const estado = String(
    authResult.estadoAutorizacion ||
    authResult.estado ||
    authResult.estadoComprobante ||
    ''
  ).trim().toUpperCase();
  const mensajes = Array.isArray(authResult.mensajes)
    ? authResult.mensajes
    : Array.isArray(authResult.mensajes?.mensaje)
      ? authResult.mensajes.mensaje
      : authResult.mensajes?.mensaje
        ? [authResult.mensajes.mensaje]
        : authResult.mensaje
          ? [authResult.mensaje]
          : [];
  return {
    state: estado || 'PENDIENTE',
    accessKey: authResult.claveAcceso || authResult.claveAccesoConsultada || null,
    authorizationDate: authResult.fechaAutorizacion || authResult.fechaAutorizacionComprobante || null,
    messages: mensajes
  };
}

function formatSriComponent(value, width, label) {
  const component = String(value ?? '').trim();
  if (!/^\d+$/.test(component) || component.length > width || Number(component) <= 0) {
    throw serviceError(`${label} must contain 1 to ${width} digits`, 400);
  }
  return component.padStart(width, '0');
}

export function formatSriInvoiceNumber(establishmentCode, emissionPointCode, sequence) {
  const estab = formatSriComponent(establishmentCode, 3, 'Establishment code');
  const ptoEmi = formatSriComponent(emissionPointCode, 3, 'Emission point code');
  const numericSequence = Number(sequence);
  if (!Number.isSafeInteger(numericSequence) || numericSequence <= 0 ||
      numericSequence > 999999999) {
    throw serviceError('Invoice sequence exceeds the SRI 9-digit range', 409);
  }
  const secuencial = String(numericSequence).padStart(9, '0');
  return {
    estab,
    ptoEmi,
    secuencial,
    invoiceNumber: `${estab}-${ptoEmi}-${secuencial}`,
  };
}

export function assertSriAccessKeyMatchesInvoiceNumber(accessKey, { estab, ptoEmi, secuencial }) {
  if (!/^\d{49}$/.test(String(accessKey || ''))) {
    throw serviceError('SRI access key must contain exactly 49 digits', 502);
  }
  const key = String(accessKey);
  if (key.slice(24, 27) !== estab ||
      key.slice(27, 30) !== ptoEmi ||
      key.slice(30, 39) !== secuencial) {
    throw serviceError('SRI access key does not match the invoice establishment, point or sequence', 502);
  }
  return key;
}

function isAccountingRequired(value) {
  return value === true ||
    ['1', 'SI', 'TRUE'].includes(String(value ?? '').trim().toUpperCase());
}

export function getInvoiceIssuerFields(config, emissionPoint) {
  const matrixAddress = String(emissionPoint?.matrix_address || '').trim();
  const branchAddress = String(emissionPoint?.branch_address || '').trim();
  const configuredMatrixAddress = String(config?.direccion_matriz || '').trim();
  const configuredBranchAddress = String(config?.direccion_establecimiento || '').trim();
  return {
    dirMatriz: matrixAddress || configuredMatrixAddress || 'Ecuador',
    dirEstablecimiento: branchAddress || configuredBranchAddress ||
      matrixAddress || configuredMatrixAddress || 'Ecuador',
    obligadoContabilidad: isAccountingRequired(config?.obligado_contabilidad) ? 'SI' : 'NO',
  };
}

export async function getEmissionPointForInvoice(client, schema, opts) {
  let emissionPointId = opts.emission_point_id;
  let branchId = opts.authenticated_branch_id == null
    ? null
    : Number(opts.authenticated_branch_id);

  if (
    branchId !== null &&
    (!Number.isSafeInteger(branchId) || branchId <= 0)
  ) {
    throw serviceError('Invalid authenticated branch context', 403);
  }

  if (opts.order_id) {
    const { rows: orderRows } = await client.query(
      `SELECT branch_id, emission_point_id
       FROM "${schema}".pos_orders
       WHERE id = $1
       FOR SHARE`,
      [opts.order_id]
    );
    if (!orderRows.length) {
      throw serviceError('Order not found for this invoice', 404);
    }
    const orderBranchId = Number(orderRows[0].branch_id);
    if (branchId !== null && orderBranchId !== branchId) {
      throw serviceError('Order does not belong to the authenticated branch', 403);
    }
    branchId = orderBranchId;
    emissionPointId = orderRows[0].emission_point_id;
    if (!branchId || !emissionPointId) {
      throw serviceError('Order has no branch or emission point for invoicing', 409);
    }
  } else if (emissionPointId == null || emissionPointId === '') {
    if (!opts.authenticated_user_id) {
      throw serviceError('An order or emission point is required to issue this invoice', 409);
    }

    const { rows: sessions } = await client.query(
      `SELECT branch_id, emission_point_id
       FROM "${schema}".cash_register_sessions
       WHERE opened_by = $1
         AND status = 'open'
       ORDER BY opened_at DESC
       LIMIT 1
       FOR SHARE`,
      [opts.authenticated_user_id]
    );
    if (!sessions.length) {
      throw serviceError('No hay caja abierta. Debes aperturar caja antes de facturar.', 409);
    }
    branchId = Number(sessions[0].branch_id);
    emissionPointId = sessions[0].emission_point_id;
  }

  const numericEmissionPointId = Number(emissionPointId);
  if (!Number.isSafeInteger(numericEmissionPointId) || numericEmissionPointId <= 0) {
    throw serviceError('emission_point_id must be a positive integer', 400);
  }

  const { rows } = await client.query(
    `SELECT ep.id, ep.branch_id, ep.code, ep.sri_environment,
            branch.name AS branch_name,
            branch.sri_establishment_code,
            branch.address AS branch_address,
            matrix_branch.address AS matrix_address
     FROM "${schema}".emission_points ep
     JOIN "${schema}".branches branch ON branch.id = ep.branch_id
     LEFT JOIN LATERAL (
       SELECT candidate.address
       FROM "${schema}".branches candidate
       WHERE BTRIM(candidate.sri_establishment_code) = '001'
          OR UPPER(BTRIM(candidate.code)) = 'MATRIZ'
          OR UPPER(BTRIM(candidate.name)) = 'MATRIZ'
       ORDER BY CASE
         WHEN BTRIM(candidate.sri_establishment_code) = '001' THEN 0
         ELSE 1
       END, candidate.id
       LIMIT 1
     ) matrix_branch ON TRUE
     WHERE ep.id = $1
       AND ep.active = TRUE
       AND branch.active = TRUE
       AND ($2::INTEGER IS NULL OR ep.branch_id = $2)
     FOR SHARE OF ep, branch`,
    [numericEmissionPointId, branchId]
  );
  if (rows.length === 0) {
    throw serviceError('No active emission point was found for this invoice', 404);
  }

  const sriEnvironment = String(rows[0].sri_environment ?? '1');
  if (!['1', '2'].includes(sriEnvironment)) {
    throw serviceError('The emission point has an invalid sri_environment value', 500);
  }

  return { ...rows[0], sri_environment: sriEnvironment };
}

function getEnvironmentFromSignedXml(signedXml) {
  const match = String(signedXml || '').match(/<ambiente>\s*([12])\s*<\/ambiente>/);
  if (!match) {
    throw serviceError('Could not determine the SRI environment from the signed invoice XML', 409);
  }
  return match[1];
}


function ivaCode(rate) {
  const rateNum = Number(rate);
  if (rateNum === 0) return 0;
  if (rateNum === 5) return 5;
  if (rateNum === 8) return 8;
  if (rateNum === 12) return 2;
  if (rateNum === 13) return 10;
  if (rateNum === 14) return 3;
  if (rateNum === 15) return 4;
  throw serviceError(`Tarifa IVA ${rateNum}% no tiene correspondencia SRI vigente o histórica`, 400);
}

// ------------------- CONFIG Y SIGNATURE -------------------
async function ensureConfigRow(schema) {
  await query(
    `INSERT INTO "${schema}".einvoice_config (id)
     VALUES (1)
     ON CONFLICT DO NOTHING`
  );
}

export async function getConfig(schema) {
  await ensureConfigRow(schema);
  const { rows } = await query(`SELECT * FROM "${schema}".einvoice_config LIMIT 1`);
  return rows[0] || null;
}

export async function saveConfig(schema, data) {
  await ensureConfigRow(schema);
  const { rows } = await query(
    `UPDATE "${schema}".einvoice_config SET
       ruc                       = COALESCE($1,  ruc),
       razon_social              = COALESCE($2,  razon_social),
       nombre_comercial          = COALESCE($3,  nombre_comercial),
       direccion_matriz          = COALESCE($4,  direccion_matriz),
       direccion_establecimiento = COALESCE($5,  direccion_establecimiento),
       contribuyente_especial    = COALESCE($6,  contribuyente_especial),
       obligado_contabilidad     = COALESCE($7,  obligado_contabilidad),
       ambiente                  = COALESCE($8,  ambiente),
       serie_estab               = COALESCE($9,  serie_estab),
       serie_pto_emision         = COALESCE($10, serie_pto_emision),
       secuencial_actual         = COALESCE($11, secuencial_actual),
       p12_path                  = COALESCE($12, p12_path),
       p12_password              = COALESCE($13, p12_password),
       cert_valid_until          = COALESCE($14, cert_valid_until),
       logo_url                  = COALESCE($15, logo_url),
       updated_at                = NOW()
     RETURNING *`,
    [
      data.ruc, data.razon_social, data.nombre_comercial, data.direccion_matriz,
      data.direccion_establecimiento, data.contribuyente_especial, data.obligado_contabilidad,
      data.ambiente, data.serie_estab, data.serie_pto_emision,
      data.secuencial_actual != null ? parseInt(data.secuencial_actual, 10) : null,
      data.p12_path, data.p12_password, data.cert_valid_until,
      data.logo_url ?? null,
    ]
  );
  return rows[0];
}

export async function uploadLogo(schema, buffer) {
  await ensureConfigRow(schema);
  const url = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: `idon/${schema}`, public_id: 'business_logo', overwrite: true, resource_type: 'image' },
      (err, result) => { if (err) reject(err); else resolve(result.secure_url); }
    );
    stream.end(buffer);
  });
  await query(
    `UPDATE "${schema}".einvoice_config SET logo_url = $1, updated_at = NOW()`,
    [url]
  );
  return url;
}

export async function saveSignatureFile(schema, buffer, password) {
  const certValidUntil = getPkcs12CertificateValidUntil(buffer, password);
  await ensureConfigRow(schema);
  await query(`ALTER TABLE "${schema}".einvoice_config ADD COLUMN IF NOT EXISTS p12_base64 TEXT`);
  await query(
    `UPDATE "${schema}".einvoice_config
        SET p12_base64 = $1,
            p12_path = NULL,
            p12_password = $2,
            cert_valid_until = $3,
            has_signature = TRUE,
            updated_at = NOW()
      WHERE id = 1`,
    [buffer.toString('base64'), password, certValidUntil]
  );
}

export async function deleteSignatureFile(storedPath) {
  if (!storedPath?.startsWith(CLOUDINARY_SIGNATURE_PREFIX)) return;

  const publicId = storedPath.slice(CLOUDINARY_SIGNATURE_PREFIX.length);
  await cloudinary.uploader.destroy(publicId, {
    resource_type: 'raw',
    type: 'authenticated',
    invalidate: true,
  });
}

async function getSignatureBuffer(config) {
  if (config.p12_base64) {
    return Buffer.from(config.p12_base64, 'base64');
  }

  if (config.p12_path?.startsWith(CLOUDINARY_SIGNATURE_PREFIX)) {
    const storedPublicId = config.p12_path.slice(CLOUDINARY_SIGNATURE_PREFIX.length);
    const publicId = storedPublicId.replace(/\.p12$/i, '');
    const downloadUrl = cloudinary.utils.private_download_url(publicId, 'p12', {
      resource_type: 'raw',
      type: 'authenticated',
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    const response = await fetch(downloadUrl);
    if (!response.ok) {
      throw new Error(`No se pudo descargar la firma electrónica desde Cloudinary (HTTP ${response.status}).`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  if (config.p12_path) {
    return readFile(config.p12_path);
  }
  throw new Error('No hay firma electrónica cargada');
}

export async function getOrExtractCertificateValidUntil(schema) {
  const config = await getConfig(schema);
  if (config?.cert_valid_until) return config.cert_valid_until;
  if (!config?.p12_base64 && !config?.p12_path) return null;

  const p12Buffer = await getSignatureBuffer(config);
  const certValidUntil = getPkcs12CertificateValidUntil(
    p12Buffer,
    config.p12_password || ''
  );
  await saveConfig(schema, { cert_valid_until: certValidUntil });
  return certValidUntil;
}

// ------------------- CORE: Emisión (USANDO VALORES DEL FRONTEND) -------------------
export async function emitInvoice(schema, opts = {}) {
  const cfg = await getConfig(schema);
  if (!cfg) throw new Error('Configuración de facturación electrónica no encontrada');
  if (!cfg.p12_base64 && !cfg.p12_path) throw new Error('No hay firma electrónica cargada');
  if (!cfg.ruc) throw new Error('RUC del emisor no configurado');

  const { rows: providerConfigRows } = await query(
    'SELECT ruc_proveedor FROM public.platform_einvoice_config WHERE id = 1'
  );
  const rucProveedor = String(providerConfigRows[0]?.ruc_proveedor || '').trim();
  if (!/^\d{13}$/.test(rucProveedor)) {
    throw new Error('Configure un RUC Proveedor válido de 13 dígitos en la facturación de plataforma');
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');

    if (opts.order_id) {
      await client.query(
        `SELECT id
         FROM "${schema}".pos_orders
         WHERE id = $1
         FOR UPDATE`,
        [opts.order_id]
      );
      const { rows: existingInvoices } = await client.query(
        `SELECT *
         FROM "${schema}".einvoices
         WHERE order_id = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [opts.order_id]
      );
      if (existingInvoices.length) {
        const existingInvoice = existingInvoices[0];
        await client.query('COMMIT');
        if (existingInvoice.status !== 'autorizada' && existingInvoice.signed_xml) {
          const ambiente = getEnvironmentFromSignedXml(existingInvoice.signed_xml);
          const envStr = ambiente === '2' ? 'prod' : 'test';
          _authorizeSriBackground(
            schema,
            existingInvoice,
            existingInvoice.signed_xml,
            existingInvoice.access_key,
            envStr
          ).catch(error => {
            logger.warn({ err: error.message }, 'Existing invoice authorization retry failed');
          });
        }
        return existingInvoice;
      }
    }

    const emissionPoint = await getEmissionPointForInvoice(client, schema, opts);
    const issuerFields = getInvoiceIssuerFields(cfg, emissionPoint);
    const ambiente = emissionPoint.sri_environment;
    const envEnum = Number(ambiente);
    const envStr = envEnum === 2 ? 'prod' : 'test';

    const { rows: sequenceRows } = await client.query(
      `SELECT current_sequence
       FROM "${schema}".sri_sequences
       WHERE emission_point_id = $1
         AND document_type = '01'
       FOR UPDATE`,
      [emissionPoint.id]
    );
    if (sequenceRows.length === 0) {
      throw serviceError('Invoice sequence is not configured for this emission point', 409);
    }
    const nextSequence = Number(sequenceRows[0].current_sequence) + 1;
    if (!Number.isSafeInteger(nextSequence) || nextSequence > 999999999) {
      throw serviceError('Invoice sequence exceeds the SRI 9-digit range', 409);
    }
    const { rows: updatedSequenceRows } = await client.query(
      `UPDATE "${schema}".sri_sequences
       SET current_sequence = $2, updated_at = NOW()
       WHERE emission_point_id = $1
         AND document_type = '01'
       RETURNING current_sequence`,
      [emissionPoint.id, nextSequence]
    );
    if (!updatedSequenceRows.length) {
      throw serviceError('Invoice sequence is not configured for this emission point', 409);
    }
    const secuencial = updatedSequenceRows[0].current_sequence;

    const now = new Date();
    const {
      estab,
      ptoEmi,
      secuencial: formattedSequence,
      invoiceNumber
    } = formatSriInvoiceNumber(
      emissionPoint.sri_establishment_code,
      emissionPoint.code,
      secuencial
    );
    const customer = opts.customer || {};
    const tipoId = customer.tipo_identificacion || '07';
    const idComprador = customer.ruc || '9999999999';
    const razonComprador = customer.name || 'CONSUMIDOR FINAL';
    
    // 🔥 USAR LOS VALORES QUE YA VIENEN DEL FRONTEND
    const totalDescuento = parseFloat(opts.descuento || 0);
    const subtotalConDescuento = parseFloat(opts.subtotal || 0);
    const ivaAmountTotal = parseFloat(opts.iva_amount || 0);
    const totalFactura = parseFloat(opts.total || 0);

    console.log('💰💰💰 VALORES RECIBIDOS DEL FRONTEND:', {
      subtotalConDescuento,
      ivaAmountTotal,
      totalFactura,
      totalDescuento,
      itemsCount: opts.items?.length
    });

    // 🔥 Agrupar por tasa IVA para totales
    const ivaGroupsForTotal = {};  // { tasa: { base: 0, valor: 0 } }
    const sourceItems = opts.items || [];
    const waterPosDiscountMode = opts.discount_mode === 'water_pos';
    const hasExplicitItemDiscounts = !waterPosDiscountMode &&
      sourceItems.length > 0 &&
      sourceItems.every(item =>
        item.discount_amount !== undefined &&
        Number.isFinite(Number(item.discount_amount)) &&
        Number(item.discount_amount) >= 0
      );
    if (hasExplicitItemDiscounts) {
      const itemDiscountTotal = Math.round(sourceItems.reduce((sum, item) =>
        sum + Number(item.discount_amount), 0) * 100) / 100;
      if (Math.abs(itemDiscountTotal - totalDescuento) > 0.005) {
        throw new Error('El descuento por producto no coincide con el descuento total de la factura');
      }
    }
    let waterPosAdjustments = null;
    if (waterPosDiscountMode) {
      const itemSubtotals = sourceItems.map(item => parseFloat(item.subtotal || 0));
      const giftIndexes = sourceItems
        .map((item, index) => item.is_gift ? index : -1)
        .filter(index => index >= 0);
      const regularIndexes = sourceItems
        .map((item, index) => item.is_gift ? -1 : index)
        .filter(index => index >= 0);
      const giftSubtotal = giftIndexes.reduce((sum, index) => sum + itemSubtotals[index], 0);
      const regularSubtotal = regularIndexes.reduce((sum, index) => sum + itemSubtotals[index], 0);
      const giftDiscount = Math.min(totalDescuento, giftSubtotal);
      const regularDiscount = Math.min(regularSubtotal, Math.max(0, totalDescuento - giftDiscount));
      let allocatedRegularDiscount = 0;
      waterPosAdjustments = sourceItems.map((item, index) => {
        const subtotalItem = itemSubtotals[index];
        let itemDiscount = 0;
        if (item.is_gift) {
          itemDiscount = Math.min(subtotalItem, giftDiscount);
        } else if (regularSubtotal > 0) {
          const isLastRegular = regularIndexes[regularIndexes.length - 1] === index;
          itemDiscount = isLastRegular
            ? Math.round((regularDiscount - allocatedRegularDiscount) * 100) / 100
            : Math.round((regularDiscount * subtotalItem / regularSubtotal) * 100) / 100;
          allocatedRegularDiscount += itemDiscount;
        }
        const netSubtotal = Math.max(0, subtotalItem - itemDiscount);
        const grossTax = parseFloat(item.iva_amount || 0);
        const netTax = item.is_gift || subtotalItem <= 0
          ? 0
          : Math.round((grossTax * netSubtotal / subtotalItem) * 100) / 100;
        return {
          discount: itemDiscount,
          subtotal: netSubtotal,
          iva: netTax,
        };
      });

      const expectedNetTax = Math.round(ivaAmountTotal * 100) / 100;
      const calculatedNetTax = waterPosAdjustments.reduce((sum, item) => sum + item.iva, 0);
      const finalTaxableIndex = [...regularIndexes].reverse().find(index =>
        Number(sourceItems[index].iva_amount) > 0
      );
      if (finalTaxableIndex !== undefined) {
        waterPosAdjustments[finalTaxableIndex].iva = Math.max(
          0,
          Math.round((waterPosAdjustments[finalTaxableIndex].iva +
            expectedNetTax - calculatedNetTax) * 100) / 100
        );
      }
    }

    const detalleItems = sourceItems.map((item, index) => {
      const qty = parseFloat(item.qty || item.quantity || 1);
      const unitPrice = parseFloat(item.unit_price || 0);
      const grossSubtotalItem = Math.round(parseFloat(item.subtotal || 0) * 100) / 100;
      const explicitItemDiscount = hasExplicitItemDiscounts
        ? Math.round(Number(item.discount_amount) * 100) / 100
        : 0;
      const subtotalItem = waterPosDiscountMode
        ? waterPosAdjustments[index].subtotal
        : hasExplicitItemDiscounts
          ? Math.round(Math.max(0, grossSubtotalItem - explicitItemDiscount) * 100) / 100
          : grossSubtotalItem;
      const grossIvaItem = parseFloat(item.iva_amount || 0);
      const ivaItem = waterPosDiscountMode
        ? waterPosAdjustments[index].iva
        : hasExplicitItemDiscounts && grossSubtotalItem > 0
          ? Math.round(grossIvaItem * (subtotalItem / grossSubtotalItem) * 100) / 100
          : grossIvaItem;
      
      // 🔥 OBTENER LA TASA IVA DEL ITEM (puede ser 0, 5, 8, 12, 15)
      let itemIvaRate = parseFloat(item.iva_rate_pct || 0);
      
      // Si no viene tasa explícita pero tiene IVA > 0, usar la tasa que corresponda
      if (itemIvaRate === 0 && ivaItem > 0 && subtotalItem > 0) {
        // Inferir la tasa del monto de IVA y la base
        const inferredRate = Math.round((ivaItem / subtotalItem) * 100);
        if ([0, 5, 8, 12, 15].includes(inferredRate)) {
          itemIvaRate = inferredRate;
        } else if (ivaItem > 0) {
          itemIvaRate = 15; // default
        }
      }
      
      // 🔥 Para items con IVA 0, asegurar que la tasa sea 0
      if (ivaItem === 0 && itemIvaRate !== 0 &&
          !(waterPosDiscountMode && item.is_gift)) {
        itemIvaRate = 0;
      }
      
      console.log(`📦 Item: ${item.description || item.name}, tasa: ${itemIvaRate}%, IVA: ${ivaItem}, subtotal: ${subtotalItem}`);

      // 🔥 Acumular para totalConImpuestos por tasa
      if (!ivaGroupsForTotal[itemIvaRate]) {
        ivaGroupsForTotal[itemIvaRate] = { base: 0, valor: 0 };
      }
      ivaGroupsForTotal[itemIvaRate].base  += subtotalItem;
      ivaGroupsForTotal[itemIvaRate].valor += ivaItem;

      // Descuento proporcional por item
      let descuentoItem = 0;
      const totalGlobal = subtotalConDescuento + ivaAmountTotal + totalDescuento;
      if (waterPosDiscountMode) {
        descuentoItem = waterPosAdjustments[index].discount;
      } else if (hasExplicitItemDiscounts) {
        descuentoItem = explicitItemDiscount;
      } else if (totalDescuento > 0 && totalGlobal > 0) {
        const totalItem = subtotalItem + ivaItem;
        descuentoItem = totalDescuento * (totalItem / totalGlobal);
      }

      return {
        codigoPrincipal: item.code || item.codigo || 'PROD',
        codigoAuxiliar: item.aux_code || '',
        descripcion: item.description || item.name || 'Producto',
        cantidad: qty,
        precioUnitario: unitPrice,
        descuento: Math.round(descuentoItem * 100) / 100,
        precioTotalSinImpuesto: subtotalItem,
        impuestos: {
          impuesto: [{
            codigo: 2,
            codigoPorcentaje: ivaCode(itemIvaRate),
            tarifa: itemIvaRate,
            baseImponible: subtotalItem,
            valor: ivaItem,
          }],
        },
      };
    });

    // 🔥 Construir totalConImpuestos con todas las tasas encontradas
    const totalImpuestoArray = Object.entries(ivaGroupsForTotal)
      .filter(([_, g]) => g.base > 0 || g.valor > 0)  // Solo tasas con valores
      .map(([rate, g]) => ({
        codigo: 2,
        codigoPorcentaje: ivaCode(Number(rate)),
        baseImponible: Math.round(g.base * 100) / 100,
        valor: Math.round(g.valor * 100) / 100,
      }));

    // 🔥 Ordenar por tasa descendente para mejor legibilidad
    totalImpuestoArray.sort((a, b) => b.codigoPorcentaje - a.codigoPorcentaje);

    console.log('📊 TOTALES POR TASA IVA:', totalImpuestoArray);
    console.log('📊 IVA GROUPS:', ivaGroupsForTotal);

    // Si no hay ningún grupo, agregar bloque con tasa 0
    if (totalImpuestoArray.length === 0) {
      totalImpuestoArray.push({
        codigo: 2,
        codigoPorcentaje: 0,
        baseImponible: subtotalConDescuento,
        valor: 0,
      });
    }

    const comprobante = {
      infoTributaria: {
        ruc: cfg.ruc,
        ambiente: envEnum,
        dirMatriz: issuerFields.dirMatriz,
        estab,
        ptoEmi,
        secuencial: formattedSequence,
        razonSocial: cfg.razon_social,
        ...(cfg.nombre_comercial ? { nombreComercial: cfg.nombre_comercial } : {}),
      },
      infoFactura: {
        fechaEmision: now,
        dirEstablecimiento: issuerFields.dirEstablecimiento,
        ...(cfg.contribuyente_especial ? { contribuyenteEspecial: cfg.contribuyente_especial } : {}),
        obligadoContabilidad: issuerFields.obligadoContabilidad,
        tipoIdentificacionComprador: tipoId,
        razonSocialComprador: razonComprador,
        identificacionComprador: idComprador,
        totalSinImpuestos: subtotalConDescuento,
        totalDescuento: totalDescuento,
        propina: 0,
        importeTotal: totalFactura,
        moneda: 'USD',
        totalConImpuestos: {
          totalImpuesto: totalImpuestoArray,
        },
        pagos: {
          pago: [{
            formaPago: opts.forma_pago || '01',
            total: totalFactura,
            ...(opts.plazo
              ? {
                  plazo: Number(opts.plazo),
                  tiempo: opts.tiempo || 'Dias'
                }
              : {}),
          }],
        },
      },
      detalles: {
        detalle: detalleItems,
      },
      rucProveedor,
    };

    // Generar XML
    const { generatedXml } = await generateXmlInvoice(comprobante);
    const claveMatch = generatedXml.match(/<claveAcceso>([^<]+)<\/claveAcceso>/);
    const claveAcceso = assertSriAccessKeyMatchesInvoiceNumber(
      claveMatch?.[1],
      { estab, ptoEmi, secuencial: formattedSequence }
    );

    const p12Buffer = await getSignatureBuffer(cfg);
    
    const signedXml = await signXml({
      p12Buffer: new Uint8Array(p12Buffer),
      password: cfg.p12_password || '',
      xmlBuffer: new TextEncoder().encode(generatedXml),
    });

    const phone = customer.phone || opts.customer_phone || null;

    try {
      await client.query(`ALTER TABLE "${schema}".einvoices ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(10,2) DEFAULT 0`);
    } catch { }
    
    console.log('💾 GUARDANDO EN DB:', {
      subtotalConDescuento: subtotalConDescuento.toFixed(2),
      ivaAmountTotal: ivaAmountTotal.toFixed(2),
      totalFactura: totalFactura.toFixed(2),
      totalDescuento: totalDescuento.toFixed(2)
    });

    const { rows } = await client.query(
      `INSERT INTO "${schema}".einvoices
         (order_id, invoice_number, access_key, auth_number,
          customer_id, customer_name, customer_ruc, customer_email, customer_phone,
          subtotal, iva_amount, total, items, discount_amount,
          branch_id, emission_point_id,
          signed_xml, status, sri_message, sri_json, emission_date, auth_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       RETURNING *`,
      [
        opts.order_id || null, invoiceNumber, claveAcceso, null,
        customer.id || null, razonComprador, idComprador, customer.email || null, phone,
        subtotalConDescuento.toFixed(2), ivaAmountTotal.toFixed(2), totalFactura.toFixed(2),
        JSON.stringify(opts.items || []),
        totalDescuento.toFixed(2),
        emissionPoint.branch_id,
        emissionPoint.id,
        signedXml,
        'pendiente', null, null,
        now, null,
      ]
    );

    await client.query('COMMIT');
    const savedInvoice = rows[0];

    // Enviar a autorización SRI en segundo plano
    _authorizeSriBackground(schema, savedInvoice, signedXml, claveAcceso, envStr).catch((err) => {
      console.error('Error en autorización SRI background:', err);
    });

    return savedInvoice;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error en emitInvoice:', err);
    throw err;
  } finally {
    if (client) client.release();
  }
}

// ── Autorización SRI en background ────────────────────
async function _authorizeSriBackground(schema, invoice, signedXml, claveAcceso, envStr) {
  const current = await query(
    `SELECT status FROM "${schema}".einvoices WHERE id = $1 LIMIT 1`,
    [invoice.id]
  );
  if (current.rows[0]?.status === 'autorizada') return;

  let status = 'pendiente';
  let authNumber = null;
  let authDate = null;
  let sriMessage = null;
  let sriJson = null;

  const receiveDelays = [1000, 2000];
  const authorizationDelays = [1000, 2000, 3000, 5000, 5000, 5000];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  let recResult = null;
  for (let attempt = 0; attempt <= receiveDelays.length; attempt++) {
    try {
      recResult = await validateXml({
        xml: new TextEncoder().encode(signedXml),
        env: envStr,
      });
      if (recResult?.estado) break;
    } catch (receiveError) {
      if (isAccessKeyRegisteredError(receiveError)) {
        recResult = { estado: 'RECIBIDA', alreadyRegistered: true };
        break;
      }
      sriMessage = receiveError?.message || 'Error temporal recibiendo comprobante';
      if (attempt < receiveDelays.length) {
        await sleep(receiveDelays[attempt]);
        continue;
      }
    }
  }

  logger.info({ recResult }, 'SRI recepción (bg)');

  if (recResult?.estado !== 'RECIBIDA' &&
      !isAccessKeyRegisteredError(recResult?.mensaje)) {
    status = 'pendiente';
    sriMessage = sriMessage || recResult?.mensaje || 'Comprobante recibido sin estado RECIBIDA';
  } else {
    for (let attempt = 0; attempt <= authorizationDelays.length; attempt++) {
      try {
        const authResult = await authorizeXml({ claveAcceso, env: envStr });
        logger.info({ authResult }, 'SRI autorización (bg)');
        sriJson = authResult;
        const normalized = normalizeAuthorizationResult(authResult);

        if (normalized.state === 'AUTORIZADO') {
          status = 'autorizada';
          authNumber = normalized.accessKey || claveAcceso;
          authDate = normalized.authorizationDate
            ? new Date(normalized.authorizationDate)
            : new Date();
          sriMessage = null;
          break;
        }

        const authMessage = normalized.messages
          .map(m => typeof m === 'string' ? m : m?.mensaje)
          .filter(Boolean)
          .join(' | ');
        if (['NO AUTORIZADO', 'RECHAZADA', 'DEVUELTA'].includes(normalized.state)) {
          status = 'rechazada';
          sriMessage = authMessage || authResult?.estadoAutorizacion || 'Rechazada por el SRI';
          break;
        }

        status = 'pendiente';
        sriMessage = authMessage || normalized.state || 'Autorización pendiente';
      } catch (authError) {
        const message = String(authError?.message || '');
        sriJson = sriJson || { error: message };
        status = 'pendiente';
        sriMessage = message;

        const recoverable = /informaci[oó]n de autorizaci[oó]n|NO AUTORIZADO|EN PROCESO|PENDIENTE/i.test(message);
        if (!recoverable) {
          const rejected = /RECHAZADA|DEVUELTA|CLAVE ACCESO REGISTRADA/i.test(message);
          if (rejected && !/CLAVE ACCESO REGISTRADA/i.test(message)) {
            status = 'rechazada';
          }
        }
      }

      if (status === 'autorizada' || status === 'rechazada') break;
      if (attempt < authorizationDelays.length) {
        await sleep(authorizationDelays[attempt]);
      }
    }
  }

  const { rows: updated } = await query(
    `UPDATE "${schema}".einvoices
        SET status = $1, auth_number = $2, auth_date = $3,
            sri_message = $4, sri_json = $5, updated_at = NOW()
      WHERE id = $6
      RETURNING *`,
    [status, authNumber, authDate, sriMessage, sriJson ? JSON.stringify(sriJson) : null, invoice.id]
  );

  const updatedInvoice = updated[0];
  if (!updatedInvoice) return;

  if (
    ['autorizada', 'rechazada'].includes(status) &&
    current.rows[0]?.status !== status
  ) {
    try {
      const { rows: businessRows } = await query(
        `SELECT id::TEXT AS id
         FROM public.businesses
         WHERE schema_name = $1
         LIMIT 1`,
        [schema]
      );
      if (!businessRows.length) {
        throw new Error('No se encontró la empresa correspondiente al esquema tenant');
      }
      const authorized = status === 'autorizada';
      await createInboxNotification({
        businessId: businessRows[0].id,
        schemaName: schema,
        notification: {
          type: authorized ? 'SRI_INVOICE_AUTHORIZED' : 'SRI_INVOICE_REJECTED',
          category: 'OPERATIONAL',
          severity: authorized ? 'SUCCESS' : 'CRITICAL',
          audience: { type: 'ROLE' },
          title: authorized ? 'Factura autorizada por el SRI' : 'Factura rechazada por el SRI',
          message: authorized
            ? `La factura ${updatedInvoice.invoice_number} fue autorizada.`
            : `La factura ${updatedInvoice.invoice_number} fue rechazada por el SRI.`,
          details: {
            invoiceId: updatedInvoice.id,
            invoiceNumber: updatedInvoice.invoice_number,
            status,
            message: authorized ? null : sriMessage,
          },
          actionUrl: '/pos/pos.einvoicing',
          idempotencyKey: `sri:${updatedInvoice.id}:${status}`,
        },
      });
    } catch (error) {
      logger.warn(
        { invoiceId: updatedInvoice.id, err: error.message },
        'No se pudo crear la notificación de resultado SRI'
      );
    }
  }

  if (status === 'autorizada' && updatedInvoice.customer_email) {
    try {
      const cfg = await getConfig(schema);
      const bizName = cfg?.nombre_comercial || cfg?.razon_social || 'Empresa';
      const pdfBuf = await generateInvoicePdf(schema, updatedInvoice.id);
      await sendInvoiceEmail(updatedInvoice, pdfBuf, updatedInvoice.customer_email, bizName);
    } catch (e) {
      logger.warn({ err: e.message }, 'Email send failed (non-blocking)');
    }
  }
}

// ------------------- RESEND -------------------
export async function resendInvoice(schema, invoiceId) {
  const cfg = await getConfig(schema);
  if (!cfg?.p12_base64 && !cfg?.p12_path) throw new Error('No hay firma electrónica cargada');

  const { rows } = await query(
    `SELECT * FROM "${schema}".einvoices WHERE id = $1`, [invoiceId]
  );
  const inv = rows[0];
  if (!inv) throw new Error('Factura no encontrada');
  if (!inv.signed_xml) throw new Error('XML firmado no disponible');

  const ambiente = getEnvironmentFromSignedXml(inv.signed_xml);
  const envStr = ambiente === '2' ? 'prod' : 'test';
  let status = 'pendiente';
  let authNumber = null;
  let authDate = null;
  let sriMessage = null;
  let sriJson = null;
  const receiveDelays = [1000, 2000];
  const delays = [1000, 2000, 3000, 5000, 5000, 5000];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  try {
    let received = false;
    for (let attempt = 0; attempt <= receiveDelays.length; attempt++) {
      try {
        await validateXml({
          xml: new TextEncoder().encode(inv.signed_xml),
          env: envStr,
        });
        received = true;
        break;
      } catch (receiveError) {
        if (isAccessKeyRegisteredError(receiveError)) {
          received = true;
          break;
        }
        sriMessage = receiveError?.message || 'Error temporal enviando comprobante';
        if (attempt < receiveDelays.length) {
          await sleep(receiveDelays[attempt]);
        }
      }
    }

    for (let attempt = 0; received && attempt <= delays.length; attempt++) {
      try {
        const authResult = await authorizeXml({
          claveAcceso: inv.access_key,
          env: envStr,
        });
        sriJson = authResult;
        const normalized = normalizeAuthorizationResult(authResult);

        if (normalized.state === 'AUTORIZADO') {
          status = 'autorizada';
          authNumber = normalized.accessKey || inv.access_key;
          authDate = normalized.authorizationDate
            ? new Date(normalized.authorizationDate)
            : new Date();
          sriMessage = null;
          break;
        }

        const authMessage = normalized.messages
          .map(m => typeof m === 'string' ? m : m?.mensaje)
          .filter(Boolean)
          .join(' | ');
        if (['NO AUTORIZADO', 'RECHAZADA', 'DEVUELTA'].includes(normalized.state)) {
          status = 'rechazada';
          sriMessage = authMessage || authResult?.estadoAutorizacion || 'Rechazada por el SRI';
          break;
        }
        status = 'pendiente';
        sriMessage = authMessage || normalized.state || 'Autorización pendiente';
      } catch (sriErr) {
        const message = String(sriErr?.message || 'Error temporal consultando autorización');
        sriJson = sriJson || { error: message };
        status = 'pendiente';
        sriMessage = message;
        if (/RECHAZADA|DEVUELTA/i.test(message)) {
          status = 'rechazada';
        }
      }

      if (status === 'autorizada' || status === 'rechazada') break;
      if (attempt < delays.length) await sleep(delays[attempt]);
    }
  } catch (sriErr) {
    status = 'pendiente';
    sriMessage = sriErr.message;
  }

  const { rows: updated } = await query(
    `UPDATE "${schema}".einvoices
       SET status = $1, auth_number = $2, auth_date = $3,
           sri_message = $4, sri_json = $5, updated_at = NOW()
     WHERE id = $6
     RETURNING *`,
    [status, authNumber, authDate, sriMessage, sriJson ? JSON.stringify(sriJson) : null, invoiceId]
  );
  return updated[0];
}

// ------------------- HISTORIAL -------------------
function getInvoiceCreditNoteBlock(invoice) {
  const total = Number(invoice.total || 0);
  const creditedAmount = Number(invoice.credited_amount || 0);
  const creditNoteCount = Number(invoice.credit_note_count || 0);
  const creditNoteTotal = Number(invoice.credit_note_total_amount || 0);
  const authorizedCount = Number(invoice.authorized_credit_note_count || 0);
  const authorizedAmount = Number(invoice.authorized_credit_note_amount || 0);
  const recordedCredit = Math.max(creditedAmount, creditNoteTotal);
  const blocked = creditNoteCount > 0 || creditedAmount > 0;
  const coversTotal = total > 0 && recordedCredit >= total - 0.01;
  const totalAuthorized = total > 0 && authorizedAmount >= total - 0.01;
  const status = !blocked
    ? 'sin_nc'
    : totalAuthorized
      ? 'total'
      : coversTotal
        ? 'total_pendiente'
        : 'parcial';
  const blockedReason = !blocked
    ? null
    : status === 'total'
      ? 'Factura con NC total autorizada: no puede anularse en línea.'
      : status === 'total_pendiente'
        ? 'Las NC registradas cubren el total; verifica su estado SRI. No puede anularse en línea.'
        : 'Factura con NC parcial: use una NC para el remanente; no puede anularse en línea.';

  return {
    credit_note_count: creditNoteCount,
    authorized_credit_note_count: authorizedCount,
    credit_note_total_amount: Number(creditNoteTotal.toFixed(2)),
    authorized_credit_note_amount: Number(authorizedAmount.toFixed(2)),
    available_credit_note_balance: Number(Math.max(0, total - recordedCredit).toFixed(2)),
    credit_note_status: status,
    bloqueada_por_nc: blocked,
    blocked_reason: blockedReason,
  };
}

export async function listInvoices(schema, {
  limit = 50,
  offset = 0,
  status,
  branchId = null,
  emissionPointId = null,
} = {}) {
  await query(`ALTER TABLE IF EXISTS "${schema}".einvoices ADD COLUMN IF NOT EXISTS credited_amount NUMERIC(10,2) DEFAULT 0`);
  const conditions = [];
  const params = [];
  const parsedLimit = Number.parseInt(limit, 10);
  const parsedOffset = Number.parseInt(offset, 10);
  if (status) {
    params.push(status);
    conditions.push(`ei.status = $${params.length}`);
  }
  if (branchId != null) {
    params.push(branchId);
    conditions.push(`ei.branch_id = $${params.length}`);
  }
  if (emissionPointId != null) {
    params.push(emissionPointId);
    conditions.push(`ei.emission_point_id = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(Number.isSafeInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50);
  const limitPlaceholder = `$${params.length}`;
  params.push(Number.isSafeInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0);
  const offsetPlaceholder = `$${params.length}`;
  const { rows } = await query(
    `SELECT ei.id, ei.invoice_number, ei.access_key, ei.auth_number,
            ei.customer_id, ei.customer_name, ei.customer_ruc, ei.customer_email, ei.customer_phone,
            ei.subtotal, ei.iva_amount, ei.total, ei.discount_amount, ei.items,
            ei.branch_id, ei.emission_point_id,
            COALESCE(ei.credited_amount, 0) AS credited_amount,
            COALESCE(cn_summary.credit_note_count, 0) AS credit_note_count,
            COALESCE(cn_summary.authorized_credit_note_count, 0) AS authorized_credit_note_count,
            COALESCE(cn_summary.credit_note_total_amount, 0) AS credit_note_total_amount,
            COALESCE(cn_summary.authorized_credit_note_amount, 0) AS authorized_credit_note_amount,
            ei.status, ei.sri_message, ei.sri_json,
            ei.emission_date, ei.auth_date, ei.created_at,
            (ei.signed_xml IS NOT NULL AND ei.signed_xml <> '') AS has_signed_xml
       FROM "${schema}".einvoices ei
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS credit_note_count,
                COUNT(*) FILTER (
                  WHERE cn.status IN ('autorizada', 'utilizada', 'anulada')
                )::int AS authorized_credit_note_count,
                COALESCE(SUM(cn.total), 0) AS credit_note_total_amount,
                COALESCE(SUM(cn.total) FILTER (
                  WHERE cn.status IN ('autorizada', 'utilizada', 'anulada')
                ), 0) AS authorized_credit_note_amount
           FROM "${schema}".credit_notes cn
          WHERE cn.invoice_id = ei.id
       ) cn_summary ON TRUE
       ${where}
       ORDER BY ei.created_at DESC
       LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
    params
  );
  return rows.map(invoice => ({
    ...invoice,
    ...getInvoiceCreditNoteBlock(invoice),
  }));
}

// ------------------- PARSEO XML -------------------
export async function parseFacturaFromXml(xmlText) {
  const { parseStringPromise } = await import('xml2js');
  const parsed = await parseStringPromise(xmlText, { explicitArray: false, ignoreAttrs: false });

  const root = parsed['factura'] || parsed['ns0:factura'] || parsed;
  const factura = root?.infoTributaria
    ? root
    : parsed?.factura
    ?? Object.values(parsed).find(v => v?.infoTributaria)
    ?? root;

  const str = v => (typeof v === 'object' ? v?._ ?? Object.values(v)[0] : v) ?? '';
  const num = v => parseFloat(str(v)) || 0;

  const it = factura?.infoTributaria ?? {};
  const inf = factura?.infoFactura ?? {};
  let rawCamposAdicionales = factura?.infoAdicional?.campoAdicional ?? [];
  if (!Array.isArray(rawCamposAdicionales)) rawCamposAdicionales = [rawCamposAdicionales];
  const rucProveedor = rawCamposAdicionales.find(
    campo => campo?.$?.nombre === 'RUC Proveedor'
  );

  let rawDetalles = factura?.detalles?.detalle ?? [];
  if (!Array.isArray(rawDetalles)) rawDetalles = [rawDetalles];

  // Mapeo de códigos de porcentaje SRI a tasas
  const codigoPorcentajeMap = {
    '0': 0,   // IVA 0%
    '2': 12,  // IVA 12%
    '3': 14,  // IVA 14% histórico
    '4': 15,  // IVA 15%
    '5': 5,   // IVA 5%
    '6': 0,   // No objeto de IVA
    '7': 0,   // Exento de IVA
    '8': 8,   // IVA diferenciado 8%
    '10': 13, // IVA 13%
  };

  const items = rawDetalles.map(d => {
    let rawImp = d?.impuestos?.impuesto ?? [];
    if (!Array.isArray(rawImp)) rawImp = [rawImp];
    
    // Buscar el impuesto con código 2 (IVA)
    const ivaImp = rawImp.find(i => str(i?.codigo) === '2') || rawImp[0] || {};
    
    let tarifa = 0;
    
    // 1. Intentar obtener la tarifa directamente
    const tarifaRaw = num(ivaImp?.tarifa);
    if (tarifaRaw > 0) {
      if (tarifaRaw <= 1) {
        tarifa = Math.round(tarifaRaw * 100);
      } else if (tarifaRaw <= 100) {
        tarifa = Math.round(tarifaRaw);
      } else {
        tarifa = 15;
      }
    }
    
    // 2. Si no hay tarifa, usar el códigoPorcentaje
    if (tarifa === 0) {
      const codigoPorcentaje = str(ivaImp?.codigoPorcentaje);
      tarifa = codigoPorcentajeMap[codigoPorcentaje] ?? 0;
    }
    
    // 3. Si sigue siendo 0, verificar si el item tiene IVA
    const valorIVA = num(ivaImp?.valor);
    if (tarifa === 0 && valorIVA > 0) {
      // Inferir tarifa del valor del IVA y la base imponible
      const baseImponible = num(d?.precioTotalSinImpuesto);
      if (baseImponible > 0) {
        const tarifaInferida = Math.round((valorIVA / baseImponible) * 100);
        if ([0, 5, 8, 12, 13, 14, 15].includes(tarifaInferida)) {
          tarifa = tarifaInferida;
        }
      }
    }
    
    console.log(`📊 Ítem: ${str(d?.codigoPrincipal)} - Tarifa IVA: ${tarifa}%, Valor IVA: ${valorIVA}`);
    
    return {
      codigoPrincipal: str(d?.codigoPrincipal),
      codigoAuxiliar: str(d?.codigoAuxiliar),
      descripcion: str(d?.descripcion),
      cantidad: num(d?.cantidad),
      unitPrice: num(d?.precioUnitario),
      descuento: num(d?.descuento),
      lineTotal: num(d?.precioTotalSinImpuesto),
      ivaRate: tarifa,
      ivaValue: valorIVA,
      ivaCode: str(ivaImp?.codigo),
      ivaPercentageCode: str(ivaImp?.codigoPorcentaje),
      ivaBase: num(ivaImp?.baseImponible),
    };
  });

  // Calcular subtotales por tasa
  const subtotalByRate = {};
  const ivaByRate = {};
  for (const item of items) {
    const rate = item.ivaRate;
    subtotalByRate[rate] = (subtotalByRate[rate] || 0) + item.lineTotal;
    ivaByRate[rate] = (ivaByRate[rate] || 0) + item.ivaValue;
  }
  
  // Obtener totales del XML o calcular desde items
  const totalSinImpuestos = num(inf?.totalSinImpuestos);
  const totalDescuento = num(inf?.totalDescuento || 0);
  
  // Calcular IVA total desde los items
  const ivaTotal = items.reduce((sum, item) => sum + item.ivaValue, 0);
  
  const importeTotal = num(inf?.importeTotal);

  console.log('💰 Totales parseados:', {
    subtotalByRate,
    ivaByRate,
    totalSinImpuestos,
    totalDescuento,
    ivaTotal,
    importeTotal,
    itemsCount: items.length
  });

  return {
    razonSocial: str(it?.razonSocial),
    ruc: str(it?.ruc),
    rucProveedor: str(rucProveedor),
    nombreComercial: str(it?.nombreComercial),
    dirMatriz: str(it?.dirMatriz),
    dirEstab: str(inf?.dirEstablecimiento),
    obligadoContabilidad: str(inf?.obligadoContabilidad),
    claveAcceso: str(it?.claveAcceso),
    ambiente: str(it?.ambiente),
    estab: str(it?.estab),
    ptoEmi: str(it?.ptoEmi),
    secuencial: str(it?.secuencial),
    fechaEmision: str(inf?.fechaEmision),
    tipoIdComprador: str(inf?.tipoIdentificacionComprador),
    razonComprador: str(inf?.razonSocialComprador),
    idComprador: str(inf?.identificacionComprador),
    subtotal: totalSinImpuestos,
    totalDescuento: totalDescuento,
    iva: ivaTotal,
    total: importeTotal,
    formaPago: str(inf?.pagos?.pago?.formaPago ?? inf?.pagos?.pago?.[0]?.formaPago),
    plazo: str(inf?.pagos?.pago?.plazo ?? inf?.pagos?.pago?.[0]?.plazo),
    tiempo: str(inf?.pagos?.pago?.tiempo ?? inf?.pagos?.pago?.[0]?.tiempo),
    items,
    subtotalByRate,
    ivaByRate,
  };
}

async function generateBarcode(text) {
  try {
    const bwipjs = await import('bwip-js');
    const fn = bwipjs.default?.toBuffer || bwipjs.toBuffer;
    return await fn({ bcid: 'code128', text, scale: 2, height: 10, includetext: false, backgroundcolor: 'ffffff' });
  } catch { return null; }
}

function roundInvoicePdfMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function calculateInvoicePdfSubtotalBeforeDiscount(items) {
  return roundInvoicePdfMoney(items.reduce(
    (sum, item) => sum + roundInvoicePdfMoney(item.cantidad * item.unitPrice),
    0
  ));
}

export function resolveInvoicePdfItems(xmlItems, storedItemsValue, totalDiscount) {
  const parsedStoredItems = typeof storedItemsValue === 'string'
    ? JSON.parse(storedItemsValue)
    : storedItemsValue;
  const storedItems = Array.isArray(parsedStoredItems) ? parsedStoredItems : [];
  const discount = roundInvoicePdfMoney(totalDiscount);
  const storedSubtotals = xmlItems.map((_, index) => {
    const value = storedItems[index]?.subtotal;
    return value == null || value === '' ? null : Number(value);
  });
  const grossSubtotals = xmlItems.map((item, index) => {
    const quantity = Number(item.cantidad) || Number(storedItems[index]?.qty ?? storedItems[index]?.quantity) || 1;
    const unitPrice = Number(item.unitPrice) || Number(storedItems[index]?.unit_price) || 0;
    return roundInvoicePdfMoney(quantity * unitPrice);
  });
  const grossSubtotalTotal = roundInvoicePdfMoney(grossSubtotals.reduce(
    (sum, value) => sum + value,
    0
  ));
  const xmlDiscountTotal = roundInvoicePdfMoney(xmlItems.reduce(
    (sum, item) => sum + (Number(item.descuento) || 0),
    0
  ));
  const hasStoredLineDiscounts = storedItems.length === xmlItems.length &&
    storedItems.every(item =>
      item?.discount_amount != null &&
      Number.isFinite(Number(item.discount_amount)) &&
      Number(item.discount_amount) >= 0
    );
  const storedLineDiscounts = hasStoredLineDiscounts
    ? storedItems.map(item => roundInvoicePdfMoney(item.discount_amount))
    : [];
  const storedDiscountTotal = roundInvoicePdfMoney(storedLineDiscounts.reduce(
    (sum, value) => sum + value,
    0
  ));
  const storedBaseDiscounts = storedSubtotals.every(value =>
    Number.isFinite(value)
  )
    ? grossSubtotals.map((gross, index) =>
      roundInvoicePdfMoney(gross - storedSubtotals[index])
    )
    : [];
  const storedBaseDiscountTotal = roundInvoicePdfMoney(storedBaseDiscounts.reduce(
    (sum, value) => sum + value,
    0
  ));
  const xmlDetailsMatch = discount > 0 &&
    Math.abs(xmlDiscountTotal - discount) <= 0.005;
  const storedDiscountsMatch = hasStoredLineDiscounts &&
    Math.abs(storedDiscountTotal - discount) <= 0.005;
  const storedNetBasesMatch = storedBaseDiscounts.length > 0 &&
    storedBaseDiscounts.every(value => value >= 0) &&
    Math.abs(storedBaseDiscountTotal - discount) <= 0.005;

  let allocatedDiscount = 0;
  const lastDiscountableIndex = grossSubtotals.reduce(
    (lastIndex, subtotal, index) => subtotal > 0 ? index : lastIndex,
    -1
  );
  return xmlItems.map((item, index) => {
    const stored = storedItems[index] || {};
    const storedTax = Number(stored.iva_amount) || 0;
    let lineDiscount = Number(item.descuento) || 0;
    let lineTotal = Number(item.lineTotal) || 0;
    if (discount > 0 && !xmlDetailsMatch) {
      if (storedDiscountsMatch) {
        lineDiscount = storedLineDiscounts[index];
        lineTotal = roundInvoicePdfMoney(grossSubtotals[index] - lineDiscount);
      } else if (storedNetBasesMatch) {
        lineDiscount = storedBaseDiscounts[index];
        lineTotal = roundInvoicePdfMoney(storedSubtotals[index]);
      } else {
        lineDiscount = index === lastDiscountableIndex
          ? roundInvoicePdfMoney(discount - allocatedDiscount)
          : Math.min(
            roundInvoicePdfMoney(discount - allocatedDiscount),
            grossSubtotalTotal > 0
              ? roundInvoicePdfMoney(
                discount * (grossSubtotals[index] / grossSubtotalTotal)
              )
              : 0
          );
        allocatedDiscount = roundInvoicePdfMoney(allocatedDiscount + lineDiscount);
        lineTotal = roundInvoicePdfMoney(grossSubtotals[index] - lineDiscount);
      }
    } else if (!(lineTotal > 0)) {
      const storedSubtotal = storedSubtotals[index];
      lineTotal = Number.isFinite(storedSubtotal)
        ? storedDiscountsMatch
          ? roundInvoicePdfMoney(grossSubtotals[index] - storedLineDiscounts[index])
          : roundInvoicePdfMoney(storedSubtotal)
        : grossSubtotals[index];
    }

    let ivaValue = Number(item.ivaValue) || storedTax;
    if (!(Number(item.ivaValue) > 0) && storedTax > 0 &&
        (storedDiscountsMatch || (!xmlDetailsMatch && !storedNetBasesMatch))) {
      ivaValue = grossSubtotals[index] > 0
        ? roundInvoicePdfMoney(storedTax * (lineTotal / grossSubtotals[index]))
        : 0;
    }

    return {
      ...item,
      descuento: roundInvoicePdfMoney(lineDiscount),
      lineTotal: roundInvoicePdfMoney(lineTotal),
      ivaRate: Number(item.ivaRate) || Number(stored.iva_rate_pct ?? stored.tax_rate) || 0,
      ivaValue,
    };
  });
}

// ------------------- PDF NOTA DE CRÉDITO -------------------
// ------------------- GENERACIÓN PDF (CON DESCUENTO) -------------------
// ------------------- GENERACIÓN PDF (CON DESCUENTO) -------------------
export async function generateInvoicePdf(schema, invoiceId) {
  const { rows: invRows } = await query(
    `SELECT * FROM "${schema}".einvoices WHERE id = $1`, [invoiceId]
  );
  const inv = invRows[0];
  if (!inv) throw new Error('Factura no encontrada');
  if (!inv.signed_xml) throw new Error('XML firmado no disponible');

  const d = await parseFacturaFromXml(inv.signed_xml);
  const cfg = await getConfig(schema);

  let logoBuf = null;
  if (cfg?.logo_url) {
    try {
      const res = await fetch(cfg.logo_url);
      if (res.ok) logoBuf = Buffer.from(await res.arrayBuffer());
    } catch { }
  }

  const razonSocial = d.razonSocial || cfg?.razon_social || 'EMISOR';
  const ruc = d.ruc || cfg?.ruc || '-';
  const dirMatriz = d.dirMatriz || cfg?.direccion_matriz || '';
  const dirSucursal = d.dirEstab || cfg?.direccion_establecimiento || dirMatriz || '';
  const xmlHasAccountingObligation =
    d.obligadoContabilidad !== '' && d.obligadoContabilidad != null;
  const accountingObligation = isAccountingRequired(
    xmlHasAccountingObligation ? d.obligadoContabilidad : cfg?.obligado_contabilidad
  ) ? 'SI' : 'NO';
  const nroFactura = inv.invoice_number || `${d.estab}-${d.ptoEmi}-${d.secuencial}`;
  const esProduccion = d.ambiente === '2';

  const subtotal = d.subtotal || parseFloat(inv.subtotal || 0);
  const totalDescuento = d.totalDescuento || parseFloat(inv.discount_amount || 0);
  const total = d.total || parseFloat(inv.total || 0);
  const pdfItems = resolveInvoicePdfItems(d.items, inv.items, totalDescuento);

  const FORMA_PAGO_LABELS = {
    '01': 'SIN UTILIZACIÓN DEL SISTEMA FINANCIERO',
    '15': 'COMPENSACIÓN DE DEUDAS',
    '16': 'TARJETA DE DÉBITO',
    '17': 'DINERO ELECTRÓNICO',
    '18': 'TARJETA PREPAGO',
    '19': 'TARJETA DE CRÉDITO',
    '20': 'OTROS CON UTILIZACIÓN DEL SISTEMA FINANCIERO',
    '21': 'ENDOSO DE TÍTULOS',
  };
  const formaPagoLabel = FORMA_PAGO_LABELS[d.formaPago] || (d.formaPago || 'SIN UTILIZACIÓN DEL SISTEMA FINANCIERO');

  const claveAcceso = d.claveAcceso || inv.access_key || '';
  const barcodeBuf = await generateBarcode(claveAcceso);

  // Calcular subtotales por tasa correctamente
  const subtotalByRate = {};
  const ivaByRate = {};
  for (const item of pdfItems) {
    const rate = item.ivaRate;
    subtotalByRate[rate] = (subtotalByRate[rate] || 0) + item.lineTotal;
    ivaByRate[rate] = (ivaByRate[rate] || 0) + item.ivaValue;
  }
  
  const ivaRates = Object.keys(subtotalByRate).map(Number).sort((a, b) => b - a);
  const subtotalBeforeDiscount = calculateInvoicePdfSubtotalBeforeDiscount(pdfItems);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const M = 30;
    const PW = doc.page.width;
    const W = PW - M * 2;
    const BK = '#000000';
    const GR = '#666666';
    const LGR = '#eeeeee';
    const VLGR = '#f9f9f9';
    const WHT = '#ffffff';
    const BLU = '#1a56db';
    const BDR = '#999999';

    const bord = (x, y2, w, h, lw = 0.5) => doc.rect(x, y2, w, h).lineWidth(lw).stroke(BDR);
    const fill = (x, y2, w, h, color) => doc.rect(x, y2, w, h).fill(color);

    let y = M;

    // ==================== HEADER CON RECUADRO ====================
    const leftW = Math.round(W * 0.52);
    const rightW = W - leftW - 4;
    const rightX = M + leftW + 4;
    const logoColumnW = Math.round(leftW * 0.41);
    const issuerInfoX = M + logoColumnW + 8;
    const issuerInfoW = leftW - logoColumnW - 16;
    const issuerDividerX = M + logoColumnW;
    const identityBottom = y + 116;

    const issuerDetails = [
      ['Dir. Matriz:', dirMatriz || '—'],
      ['Dir. Sucursal:', dirSucursal || '—'],
      ...(cfg?.contribuyente_especial
        ? [['Contribuyente Especial:', cfg.contribuyente_especial]]
        : []),
      ['OBLIGADO A LLEVAR CONTABILIDAD:', accountingObligation],
    ];
    const detailsStartY = identityBottom + 8;
    const issuerDetailWidth = leftW - 16;
    doc.fontSize(7).font('Helvetica');
    const issuerDetailRows = issuerDetails.map(([label, value]) => {
      const line = `${label} ${value}`;
      return {
        line,
        height: doc.heightOfString(line, { width: issuerDetailWidth }) + 2,
      };
    });
    const detailsHeight = issuerDetailRows.reduce((height, row) => height + row.height, 0);
    const hH = Math.max(160, detailsStartY - y + detailsHeight + 6);

    bord(M, y, leftW, hH, 0.8);
    bord(rightX, y, rightW, hH, 0.8);

    doc.moveTo(issuerDividerX, y).lineTo(issuerDividerX, identityBottom)
      .lineWidth(0.5).stroke(BDR);
    doc.moveTo(M, identityBottom).lineTo(M + leftW, identityBottom)
      .lineWidth(0.5).stroke(BDR);

    const LOGO_FIT = 110;
    if (logoBuf) {
      try {
        doc.image(logoBuf, M + (logoColumnW - LOGO_FIT) / 2, y + 3, {
          fit: [LOGO_FIT, LOGO_FIT],
        });
      } catch { }
    }
    let identityY = y + 20;
    doc.fillColor(BK).fontSize(8.5).font('Helvetica')
      .text(`R.U.C.:  ${ruc}`, issuerInfoX, identityY, { width: issuerInfoW, height: 14, ellipsis: true });
    identityY += 20;
    doc.fontSize(8.5).font('Helvetica-Bold')
      .text(razonSocial, issuerInfoX, identityY, { width: issuerInfoW, height: 18, ellipsis: true });
    identityY += 21;
    const nombreComercial = d.nombreComercial || cfg?.nombre_comercial || '';
    if (nombreComercial) {
      doc.fontSize(8).font('Helvetica')
        .text(nombreComercial, issuerInfoX, identityY, { width: issuerInfoW, height: 18, ellipsis: true });
    }

    let detailsY = detailsStartY;
    for (const row of issuerDetailRows) {
      doc.fontSize(7).font('Helvetica');
      doc.text(row.line, M + 8, detailsY, { width: issuerDetailWidth });
      detailsY += row.height;
    }

    let ry = y + 10;
    doc.fillColor(BK).fontSize(13).font('Helvetica-Bold')
       .text('F  A  C  T  U  R  A', rightX, ry, { width: rightW, align: 'center' });
    ry += 20;
    doc.fillColor(BLU).fontSize(11).font('Helvetica-Bold')
       .text('No.   ' + nroFactura, rightX, ry, { width: rightW, align: 'center' });
    ry += 16;
    doc.moveTo(rightX + 6, ry).lineTo(rightX + rightW - 6, ry).lineWidth(0.4).stroke(BDR);
    ry += 7;

    doc.fillColor(BK).fontSize(7.5).font('Helvetica')
       .text('NÚMERO DE AUTORIZACIÓN', rightX, ry, { width: rightW, align: 'center' });
    ry += 11;

    const authNum = inv.auth_number || claveAcceso || '';
    doc.fontSize(6).font('Courier')
       .text(authNum, rightX + 4, ry, { width: rightW - 8, align: 'center', charSpacing: 0.2 });
    ry += 11;

    const fmtDate = (d2) => d2
      ? new Date(d2).toLocaleString('es-EC', {
          day: '2-digit', month: '2-digit', year: 'numeric',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        })
      : '-';
    const authDateStr = fmtDate(inv.auth_date || inv.emission_date);

    doc.fontSize(7).font('Helvetica').fillColor(BK)
       .text('FECHA Y HORA DE AUTORIZACIÓN   ' + authDateStr, rightX + 4, ry, { width: rightW - 8 });
    ry += 10;
    doc.text('AMBIENTE   ' + (esProduccion ? 'PRODUCCION' : 'PRUEBAS'), rightX + 4, ry, { width: rightW - 8 });
    ry += 10;
    doc.text('EMISIÓN:   NORMAL', rightX + 4, ry, { width: rightW - 8 });
    ry += 10;
    doc.fontSize(7.5).font('Helvetica')
       .text('CLAVE DE ACCESO', rightX, ry, { width: rightW, align: 'center' });
    ry += 8;

    if (barcodeBuf) {
      const bW = rightW - 10, bH = 28;
      try { doc.image(barcodeBuf, rightX + 5, ry, { width: bW, height: bH }); } catch { }
      ry += bH + 2;
    }
    doc.fontSize(5.8).font('Courier').fillColor(BK)
       .text(claveAcceso, rightX + 4, ry, { width: rightW - 8, align: 'center', charSpacing: 0.2 });

    y = M + hH + 4;

    // ==================== CLIENTE (CON INFORMACIÓN COMPLETA) ====================
    const razonComp = d.razonComprador || inv.customer_name || 'CONSUMIDOR FINAL';
    const idComp = d.idComprador || inv.customer_ruc || '-';
    const fechaEmDisplay = d.fechaEmision
      || (inv.emission_date
          ? new Date(inv.emission_date).toLocaleDateString('es-EC',
              { day: '2-digit', month: '2-digit', year: 'numeric' })
          : '-');
    const customerEmail = inv.customer_email || '';

    const cliH = 35;
    bord(M, y, W, cliH);

    const cW1 = W * 0.18, cW2 = W * 0.32, cW3 = W * 0.18, cW4 = W * 0.27;
    const cX1 = M + 4, cX2 = cX1 + cW1 + 2, cX3 = cX2 + cW2 + 2, cX4 = cX3 + cW3 + 2;

    doc.fontSize(7.5).font('Helvetica').fillColor(BK)
       .text('Razón Social / Nombres', cX1, y + 4, { width: cW1 });
    doc.fontSize(8).font('Helvetica-Bold')
       .text(razonComp, cX2, y + 4, { width: cW2 });
    
    doc.fontSize(7.5).font('Helvetica')
       .text('RUC / CI:', cX3, y + 4, { width: cW3 });
    doc.fontSize(8).font('Helvetica-Bold')
       .text(idComp, cX4, y + 4, { width: cW4 });

    doc.fontSize(7.5).font('Helvetica')
       .text('Fecha Emisión:', cX1, y + 20, { width: cW1 });
    doc.fontSize(8).font('Helvetica-Bold')
       .text(fechaEmDisplay, cX2, y + 20, { width: cW2 });

    if (customerEmail) {
      doc.fontSize(7.5).font('Helvetica')
         .text('Correo Electrónico:', cX3, y + 20, { width: cW3 });
      doc.fontSize(8).font('Helvetica')
         .text(customerEmail, cX4, y + 20, { width: cW4 });
    }

    y += cliH + 2;

    // ==================== TABLA DE ITEMS ====================
    // 🔥 COLUMNAS AJUSTADAS: más ancho para código, menos para descripción
    const COLS = [
      { h: 'Código', w: 0.14, a: 'left' },
      { h: 'Cant', w: 0.06, a: 'right' },
      { h: 'Descripción', w: 0.32, a: 'left' },
      { h: 'P.Unitario', w: 0.11, a: 'right' },
      { h: 'Dcto', w: 0.08, a: 'right' },
      { h: 'Total', w: 0.11, a: 'right' },
    ];

    const thH = 18;
    const drawItemsHeader = () => {
      fill(M, y, W, thH, LGR);
      bord(M, y, W, thH, 0.5);
      let headerX = M;
      for (const col of COLS) {
        const cw = W * col.w;
        doc.fillColor(BK).fontSize(7).font('Helvetica-Bold')
           .text(col.h, headerX + 2, y + 5, { width: cw - 4, align: col.a === 'right' ? 'right' : 'center' });
        if (headerX > M) doc.moveTo(headerX, y).lineTo(headerX, y + thH).lineWidth(0.3).stroke(BDR);
        headerX += cw;
      }
      y += thH;
    };
    drawItemsHeader();

    let alt = false;
    for (const item of pdfItems) {
      const descripcion = item.descripcion || '';
      const descripcionWidth = W * COLS[2].w - 4;
      doc.font('Helvetica').fontSize(7);
      const descripcionHeight = doc.heightOfString(descripcion, { width: descripcionWidth });
      const rH = Math.max(14, Math.ceil(descripcionHeight) + 6);

      if (y + rH > doc.page.height - 160) {
        doc.addPage();
        y = M;
        drawItemsHeader();
      }

      fill(M, y, W, rH, alt ? VLGR : WHT);
      bord(M, y, W, rH, 0.25);
      let cx = M;
      
      const descuentoItem = item.descuento || 0;
      const precioUnitario = item.unitPrice;
      const precioTotal = item.lineTotal;
      
      // Limpiar código: eliminar "PROD-" si es solo eso
      let codigo = item.codigoPrincipal || '';
      if (codigo === 'PROD-' || codigo === 'PROD') codigo = '';
      
      const rv = [
        codigo.length > 15 ? codigo.substring(0, 12) + '...' : codigo,
        item.cantidad.toFixed(2),
        descripcion,
        precioUnitario.toFixed(2),
        descuentoItem > 0 ? descuentoItem.toFixed(2) : '0.00',
        precioTotal.toFixed(2),
      ];
      
      for (let i = 0; i < COLS.length; i++) {
        const cw = W * COLS[i].w;
        const align = COLS[i].a;
        const textY = i === 2 ? y + 3 : y + Math.max(3, (rH - 8) / 2);
        doc.fillColor(BK).fontSize(7).font('Helvetica')
           .text(rv[i], cx + 2, textY, {
             width: cw - 4, 
             align: align,
             lineBreak: i === 2
           });
        cx += cw;
      }
      y += rH;
      alt = !alt;
    }
    
    if (pdfItems.length === 0) {
      fill(M, y, W, 14, WHT);
      doc.fillColor(GR).fontSize(7).text('(sin ítems registrados)', M + 6, y + 3);
      y += 14;
    }
    y += 3;

    // ==================== TOTALES ====================
    const infoW = W * 0.55;
    const totW = W - infoW - 4;
    const totX = M + infoW + 4;

    const additionalInfoH = 18;
    const additionalDataH = 22;
    fill(M, y, infoW, additionalInfoH, LGR);
    bord(M, y, infoW, additionalInfoH);
    doc.fillColor(BK).fontSize(9).font('Helvetica-Bold')
       .text('Información Adicional', M + 4, y + 4, { width: infoW - 8 });
    fill(M, y + additionalInfoH, infoW, additionalDataH, WHT);
    bord(M, y + additionalInfoH, infoW, additionalDataH);
    doc.fillColor(BK).fontSize(9).font('Helvetica')
       .text(
         `${d.rucProveedor ? 'RUC Proveedor' : 'RUC Emisor'}: ${d.rucProveedor || ruc}`,
         M + 4,
         y + additionalInfoH + 5,
         { width: infoW - 8 }
       );

    const totRows = [];
    
    totRows.push(['SUBTOTAL SIN DESCUENTO', subtotalBeforeDiscount.toFixed(2)]);

    for (const rate of ivaRates) {
      const subtotalRate = subtotalByRate[rate] || 0;
      if (subtotalRate > 0) {
        totRows.push([`SUBTOTAL ${rate}%`, subtotalRate.toFixed(2)]);
      }
    }
    
    totRows.push(['SUBTOTAL SIN IMPUESTOS', subtotal.toFixed(2)]);
    
    if (totalDescuento > 0) {
      totRows.push(['TOTAL DESCUENTO', `-${totalDescuento.toFixed(2)}`]);
    } else {
      totRows.push(['TOTAL DESCUENTO', '0.00']);
    }
    
    totRows.push(['ICE', '0.00']);
    
    for (const rate of ivaRates) {
      const ivaAmount = ivaByRate[rate] || 0;
      if (ivaAmount > 0) {
        totRows.push([`IVA ${rate}%`, ivaAmount.toFixed(2)]);
      }
    }
    
    totRows.push(['PROPINA', '0.00']);

    const totRowH = 12;

    let ty = y;
    for (const [label, val] of totRows) {
      fill(totX, ty, totW, totRowH, ty % 24 < 12 ? VLGR : WHT);
      bord(totX, ty, totW, totRowH, 0.3);
      doc.fillColor(BK).fontSize(7).font('Helvetica')
         .text(label, totX + 4, ty + 2, { width: totW * 0.65 })
         .text(val, totX + 4, ty + 2, { width: totW - 8, align: 'right' });
      ty += totRowH;
    }
    fill(totX, ty, totW, 14, BK);
    doc.fillColor(WHT).fontSize(8).font('Helvetica-Bold')
       .text('VALOR TOTAL', totX + 4, ty + 3, { width: totW * 0.65 })
       .text(total.toFixed(2), totX + 4, ty + 3, { width: totW - 8, align: 'right' });
    ty += 14;

    y = Math.max(ty, y) + 10;

    // ==================== FORMA DE PAGO ====================
    fill(M, y, W, 12, LGR);
    bord(M, y, W, 12);
    doc.fillColor(BK).fontSize(7).font('Helvetica-Bold')
       .text('Forma de Pago', M + 6, y + 3, { width: W * 0.55 })
       .text('Valor', M + W * 0.57, y + 3, { width: W * 0.14, align: 'right' })
       .text('Plazo', M + W * 0.73, y + 3, { width: W * 0.12, align: 'right' })
       .text('Tiempo', M + W * 0.87, y + 3, { width: W * 0.11, align: 'right' });
    y += 12;

    fill(M, y, W, 12, WHT);
    bord(M, y, W, 12, 0.3);
    doc.fillColor(BK).fontSize(7.5).font('Helvetica')
       .text(formaPagoLabel, M + 6, y + 3, { width: W * 0.55 })
       .text(total.toFixed(2), M + W * 0.57, y + 3, { width: W * 0.14, align: 'right' })
       .text(d.plazo || '0', M + W * 0.73, y + 3, { width: W * 0.12, align: 'right' })
       .text(d.tiempo || 'Dias', M + W * 0.87, y + 3, { width: W * 0.11, align: 'right' });
    y += 12 + 8;

    doc.fillColor(GR).fontSize(7).font('Helvetica')
       .text('Página 1 de 1', M, y, { width: W, align: 'center' });

    doc.end();
  });
}

function xmlText(value) {
  if (Array.isArray(value)) return xmlText(value[0]);
  if (value && typeof value === 'object') return String(value._ ?? '');
  return String(value ?? '');
}

function xmlList(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

async function parseSignedNoteXml(xml, rootName) {
  const { parseStringPromise } = await import('xml2js');
  const parsed = await parseStringPromise(xml, { explicitArray: false, ignoreAttrs: false });
  const root = parsed[rootName] || Object.values(parsed).find(value => value?.infoTributaria);
  if (!root?.infoTributaria) {
    throw creditNoteServiceError('El XML firmado no contiene la estructura del comprobante esperado', 422);
  }
  return root;
}

function formatDocumentNumber(infoTributaria) {
  const establishment = xmlText(infoTributaria?.estab);
  const point = xmlText(infoTributaria?.ptoEmi);
  const sequence = xmlText(infoTributaria?.secuencial);
  return [establishment, point, sequence].every(Boolean)
    ? `${establishment}-${point}-${sequence}`
    : '';
}

function formatPdfMoney(value) {
  if (value == null || value === '') return '—';
  const amount = Number(value);
  return Number.isFinite(amount) ? `$${amount.toFixed(2)}` : '—';
}

function formatRideDate(value) {
  const raw = xmlText(value);
  if (!raw) return '—';
  if (/^\d{2}\/\d{2}\/\d{4}/.test(raw)) return raw;
  const date = new Date(raw);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString('es-EC', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      })
    : raw;
}

function getStoredAuthorizationDate(snapshot) {
  const candidates = [
    snapshot?.fechaAutorizacion,
    snapshot?.fechaAutorizacionComprobante,
    snapshot?.authorization?.fechaAutorizacion,
    snapshot?.authorization?.fechaAutorizacionComprobante,
    snapshot?.autorizacion?.fechaAutorizacion,
    snapshot?.autorizacion?.fechaAutorizacionComprobante,
  ];
  const value = candidates.find(candidate => candidate != null && candidate !== '');
  return value == null
    ? 'NO DISPONIBLE EN LA RESPUESTA SRI ALMACENADA'
    : formatRideDate(value);
}

function getStoredAuthorizationNumber(snapshot) {
  // The installed SRI client maps numeroAutorizacion to rucEmisor.
  const candidates = [
    snapshot?.numeroAutorizacion,
    snapshot?.rucEmisor,
    snapshot?.authorization?.numeroAutorizacion,
    snapshot?.authorization?.rucEmisor,
    snapshot?.autorizacion?.numeroAutorizacion,
  ];
  const value = candidates.find(candidate => candidate != null && String(candidate).trim() !== '');
  return value == null
    ? 'NO DISPONIBLE EN LA RESPUESTA SRI ALMACENADA'
    : String(value).trim();
}

function getNoteTaxLabel(code, rate) {
  if (code === '6') return 'NO OBJETO DE IVA';
  if (code === '7') return 'EXENTO DE IVA';
  if (rate !== '—') return `IVA ${rate}%`;
  return `CÓDIGO IVA ${code || 'NO DISPONIBLE'}`;
}

async function generateAuthorizedNotePdf(note, documentType, schema) {
  const isCreditNote = documentType === 'credit_note';
  const rootName = isCreditNote ? 'notaCredito' : 'notaDebito';
  const root = await parseSignedNoteXml(note.signed_xml, rootName);
  const infoTributaria = root.infoTributaria || {};
  const taxInfo = root[isCreditNote ? 'infoNotaCredito' : 'infoNotaDebito'] || {};
  const taxGroupsNode = isCreditNote
    ? taxInfo?.totalConImpuestos?.totalImpuesto
    : taxInfo?.impuestos?.impuesto;
  const taxGroups = xmlList(taxGroupsNode);
  const documentDetails = xmlList(root?.detalles?.detalle);
  const sriSnapshot = parseJsonValue(note.sri_json, {});
  const debitDetails = isCreditNote ? [] : xmlList(sriSnapshot.details);
  const expectedDocumentCode = isCreditNote ? '04' : '05';
  const xmlDocumentCode = xmlText(infoTributaria.codDoc);
  if (xmlDocumentCode !== expectedDocumentCode) {
    throw creditNoteServiceError('El XML firmado no corresponde al tipo de comprobante solicitado', 409);
  }

  const accessKey = xmlText(infoTributaria.claveAcceso);
  const storedAccessKey = String(note.access_key || '');
  if (!/^\d{49}$/.test(accessKey) || accessKey.slice(8, 10) !== expectedDocumentCode ||
      (storedAccessKey && storedAccessKey !== accessKey)) {
    throw creditNoteServiceError('La clave de acceso del XML firmado no coincide con la nota autorizada', 409);
  }
  const barcode = await generateBarcode(accessKey);
  if (!barcode) {
    throw creditNoteServiceError('No se pudo generar el código de barras de la clave de acceso', 500);
  }

  const documentNumber = formatDocumentNumber(infoTributaria);
  const storedDocumentNumber = String(
    isCreditNote ? note.credit_note_number || '' : note.debit_note_number || ''
  );
  if (!documentNumber || (storedDocumentNumber && storedDocumentNumber !== documentNumber)) {
    throw creditNoteServiceError('El número de comprobante del XML firmado no coincide con la nota', 409);
  }
  const issuerName = xmlText(infoTributaria.razonSocial);
  const issuerRuc = xmlText(infoTributaria.ruc);
  const customerName = xmlText(taxInfo.razonSocialComprador);
  const customerId = xmlText(taxInfo.identificacionComprador);
  const emissionDate = xmlText(taxInfo.fechaEmision);
  const authorizationNumber = getStoredAuthorizationNumber(sriSnapshot);
  if (!issuerName || !issuerRuc || !customerName || !customerId || !emissionDate) {
    throw creditNoteServiceError('Faltan datos firmados o de autorización necesarios para representar la nota', 409);
  }

  const documentTitle = isCreditNote ? 'NOTA DE CRÉDITO' : 'NOTA DE DÉBITO';
  const supportNumber = xmlText(taxInfo.numDocModificado);
  const supportDate = xmlText(taxInfo.fechaEmisionDocSustento);
  const supportReason = isCreditNote
    ? [xmlText(taxInfo.motivo)].filter(Boolean)
    : xmlList(root?.motivos?.motivo).map(motive => {
        const reason = xmlText(motive?.razon);
        const value = xmlText(motive?.valor);
        return [reason, value ? `Valor: ${formatPdfMoney(value)}` : ''].filter(Boolean).join(' — ');
      }).filter(Boolean);

  const rateByGroup = new Map();
  documentDetails.forEach(detail => {
    xmlList(detail?.impuestos?.impuesto).forEach(tax => {
      const code = `${xmlText(tax?.codigo)}:${xmlText(tax?.codigoPorcentaje)}`;
      const rate = xmlText(tax?.tarifa);
      if (code && rate) rateByGroup.set(code, rate);
    });
  });

  const details = isCreditNote
    ? documentDetails.map(detail => ({
        code: xmlText(detail.codigoPrincipal) || xmlText(detail.codigoAuxiliar) || '—',
        quantity: xmlText(detail.cantidad) || '—',
        description: xmlText(detail.descripcion) || '—',
        unitPrice: xmlText(detail.precioUnitario) || '—',
        discount: xmlText(detail.descuento) || '0.00',
        base: xmlText(detail.precioTotalSinImpuesto),
        tax: '',
        total: '',
      }))
    : debitDetails.map(detail => ({
        type: detail.type === 'product'
          ? 'Producto relacionado'
          : detail.type === 'general' ? 'Cargo general' : 'Tipo no disponible',
        description: String(detail.description || '—'),
        base: detail.amount,
        tax: detail.iva_amount,
        total: detail.total,
        taxCode: String(detail.codigoPorcentaje ?? ''),
        taxRate: String(detail.tarifa ?? ''),
      }));
  if (!details.length) {
    throw creditNoteServiceError('El comprobante autorizado no contiene detalles para representar', 409);
  }

  const taxRows = taxGroups.map(group => {
    const taxCode = xmlText(group.codigo);
    const percentageCode = xmlText(group.codigoPorcentaje);
    const rate = xmlText(group.tarifa) ||
      rateByGroup.get(`${taxCode}:${percentageCode}`) || '—';
    return {
      label: getNoteTaxLabel(percentageCode, rate),
      code: percentageCode,
      rate,
      base: xmlText(group.baseImponible),
      value: xmlText(group.valor),
    };
  });
  const totalValue = xmlText(isCreditNote ? taxInfo.valorModificacion : taxInfo.valorTotal);
  const subtotalValue = xmlText(taxInfo.totalSinImpuestos);
  if (!taxRows.length || taxRows.some(group =>
      !group.code || group.base === '' || group.value === '' ||
      !Number.isFinite(Number(group.base)) || !Number.isFinite(Number(group.value))
  ) || totalValue === '' || subtotalValue === '') {
    throw creditNoteServiceError('El XML firmado no contiene los totales necesarios para representar la nota', 409);
  }

  const cfg = await getConfig(schema);
  let logoBuffer = null;
  if (cfg?.logo_url) {
    try {
      const response = await fetch(cfg.logo_url);
      if (response.ok) logoBuffer = Buffer.from(await response.arrayBuffer());
    } catch { }
  }

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true });
    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const M = 30;
    const W = doc.page.width - M * 2;
    const H = doc.page.height;
    const BLACK = '#000000';
    const GRAY = '#666666';
    const LIGHT_GRAY = '#eeeeee';
    const VERY_LIGHT_GRAY = '#f7f7f7';
    const WHITE = '#ffffff';
    const BLUE = '#1a56db';
    const BORDER = '#999999';
    const border = (x, y, width, height, lineWidth = 0.5) => {
      doc.rect(x, y, width, height).lineWidth(lineWidth).stroke(BORDER);
    };
    const fill = (x, y, width, height, color) => {
      doc.rect(x, y, width, height).fill(color);
    };

    let y = M;
    const headerHeight = 178;
    const leftWidth = Math.round(W * 0.52);
    const rightX = M + leftWidth + 4;
    const rightWidth = W - leftWidth - 4;
    border(rightX, y, rightWidth, headerHeight, 0.8);

    if (logoBuffer) {
      try {
        doc.image(logoBuffer, M, y, { fit: [100, 100] });
      } catch {
        logoBuffer = null;
      }
    }

    let issuerY = logoBuffer ? y + 104 : y + 4;
    const issuerFields = [
      ['R.U.C.:', issuerRuc],
      ['Razón Social:', issuerName],
      ['Nombre Comercial:', xmlText(infoTributaria.nombreComercial)],
      ['Dir. Matriz:', xmlText(infoTributaria.dirMatriz)],
      ['Dir. Establecimiento:', xmlText(taxInfo.dirEstablecimiento)],
    ];
    issuerFields.forEach(([label, value]) => {
      if (!value) return;
      doc.fillColor(BLACK).fontSize(label === 'Razón Social:' ? 8.5 : 7.5)
        .font(label === 'Razón Social:' ? 'Helvetica-Bold' : 'Helvetica')
        .text(`${label} ${value}`, M, issuerY, { width: leftWidth - 2, height: 18, ellipsis: true });
      issuerY += label === 'Razón Social:' ? 12 : 10;
    });
    const specialTaxpayer = xmlText(taxInfo.contribuyenteEspecial);
    const accountingObligation = xmlText(taxInfo.obligadoContabilidad);
    if (specialTaxpayer) {
      doc.fillColor(BLACK).fontSize(7.5).font('Helvetica')
        .text(`Contribuyente Especial: ${specialTaxpayer}`, M, issuerY, { width: leftWidth - 2, height: 12, ellipsis: true });
      issuerY += 10;
    }
    if (accountingObligation) {
      doc.fillColor(BLACK).fontSize(7.5).font('Helvetica')
        .text(`OBLIGADO A LLEVAR CONTABILIDAD: ${accountingObligation}`, M, issuerY, {
          width: leftWidth - 2, height: 12, ellipsis: true,
        });
    }

    let rightY = y + 10;
    doc.fillColor(BLACK).fontSize(12).font('Helvetica-Bold')
      .text(documentTitle, rightX, rightY, { width: rightWidth, align: 'center' });
    rightY += 19;
    doc.fillColor(BLUE).fontSize(10).font('Helvetica-Bold')
      .text(`No. ${documentNumber}`, rightX, rightY, { width: rightWidth, align: 'center' });
    rightY += 15;
    doc.moveTo(rightX + 6, rightY).lineTo(rightX + rightWidth - 6, rightY)
      .lineWidth(0.4).stroke(BORDER);
    rightY += 6;
    doc.fillColor(BLACK).fontSize(7).font('Helvetica')
      .text('NÚMERO DE AUTORIZACIÓN', rightX, rightY, { width: rightWidth, align: 'center' });
    rightY += 10;
    doc.fontSize(6).font('Courier')
      .text(authorizationNumber, rightX + 4, rightY, { width: rightWidth - 8, align: 'center', charSpacing: 0.1 });
    rightY += 10;
    doc.fillColor(BLACK).fontSize(6.5).font('Helvetica')
      .text(`FECHA Y HORA DE AUTORIZACIÓN  ${getStoredAuthorizationDate(sriSnapshot)}`, rightX + 4, rightY, {
        width: rightWidth - 8, height: 18, ellipsis: true,
      });
    rightY += 10;
    const environmentCode = xmlText(infoTributaria.ambiente);
    const environmentLabel = environmentCode === '2'
      ? 'PRODUCCIÓN'
      : environmentCode === '1' ? 'PRUEBAS' : 'NO DISPONIBLE';
    doc.fontSize(7).text(
      `AMBIENTE  ${environmentLabel}`,
      rightX + 4, rightY, { width: rightWidth - 8 }
    );
    rightY += 9;
    doc.fontSize(6.5).text(`TIPO DE EMISIÓN  ${xmlText(infoTributaria.tipoEmision) || 'NO DISPONIBLE'}`,
      rightX + 4, rightY, { width: rightWidth - 8 });
    rightY += 9;
    doc.fontSize(7.5).text('CLAVE DE ACCESO', rightX, rightY, { width: rightWidth, align: 'center' });
    rightY += 8;
    doc.image(barcode, rightX + 5, rightY, { width: rightWidth - 10, height: 25 });
    rightY += 27;
    doc.fontSize(5.5).font('Courier')
      .text(accessKey, rightX + 4, rightY, { width: rightWidth - 8, align: 'center', charSpacing: 0.1 });

    y = M + headerHeight + 4;
    const clientHeight = 35;
    border(M, y, W, clientHeight);
    const clientColumns = [0.18, 0.32, 0.18, 0.27];
    const clientX = [M + 4];
    for (let index = 1; index < clientColumns.length; index += 1) {
      clientX.push(clientX[index - 1] + W * clientColumns[index - 1] + 2);
    }
    const clientFields = [
      ['Razón Social / Nombres', customerName, clientX[0], W * clientColumns[0]],
      ['', '', clientX[1], W * clientColumns[1]],
      ['RUC / CI:', customerId, clientX[2], W * clientColumns[2]],
      ['', '', clientX[3], W * clientColumns[3]],
    ];
    clientFields.forEach(([label, value, x, width], index) => {
      if (label) {
        doc.fillColor(BLACK).fontSize(7.2).font('Helvetica').text(label, x, y + 4, { width });
        doc.fontSize(7.8).font('Helvetica-Bold')
          .text(value, clientX[index + 1], y + 4, { width: W * clientColumns[index + 1], height: 12, ellipsis: true });
      }
    });
    doc.fillColor(BLACK).fontSize(7.2).font('Helvetica')
      .text('Fecha Emisión:', clientX[0], y + 20, { width: W * clientColumns[0] });
    doc.fontSize(7.8).font('Helvetica-Bold')
      .text(formatRideDate(emissionDate).split(',')[0], clientX[1], y + 20, {
        width: W * clientColumns[1], height: 12, ellipsis: true,
      });
    doc.fontSize(7.2).font('Helvetica')
      .text('Tipo ID:', clientX[2], y + 20, { width: W * clientColumns[2] });
    doc.fontSize(7.8).font('Helvetica-Bold')
      .text(xmlText(taxInfo.tipoIdentificacionComprador) || '—', clientX[3], y + 20, {
        width: W * clientColumns[3], height: 12, ellipsis: true,
      });
    y += clientHeight + 2;

    const supportHeight = 27;
    border(M, y, W, supportHeight);
    fill(M, y, W, 13, LIGHT_GRAY);
    doc.fillColor(BLACK).fontSize(7).font('Helvetica-Bold')
      .text('DOCUMENTO DE SUSTENTO', M + 5, y + 3, { width: W * 0.55 });
    doc.fontSize(7).text('FECHA DEL SUSTENTO', M + W * 0.62, y + 3, { width: W * 0.35 });
    doc.fontSize(8).font('Helvetica')
      .text(supportNumber || 'No disponible en el XML firmado', M + 5, y + 16, {
        width: W * 0.55 - 8, height: 10, ellipsis: true,
      })
      .text(supportDate ? formatRideDate(supportDate).split(',')[0] : 'No disponible en el XML firmado',
        M + W * 0.62, y + 16, { width: W * 0.35 - 8, height: 10, ellipsis: true });
    y += supportHeight + 3;

    const columns = isCreditNote
      ? [
          { title: 'Código', width: 0.13, align: 'left' },
          { title: 'Cant.', width: 0.07, align: 'right' },
          { title: 'Descripción', width: 0.35, align: 'left' },
          { title: 'P. Unitario', width: 0.14, align: 'right' },
          { title: 'Dcto.', width: 0.10, align: 'right' },
          { title: 'Base', width: 0.21, align: 'right' },
        ]
      : [
          { title: 'Tipo / concepto', width: 0.18, align: 'left' },
          { title: 'Descripción del cargo', width: 0.34, align: 'left' },
          { title: 'Base imponible', width: 0.17, align: 'right' },
          { title: 'IVA', width: 0.13, align: 'right' },
          { title: 'Total', width: 0.18, align: 'right' },
        ];
    const tableHeaderHeight = 18;
    const drawTableHeader = () => {
      fill(M, y, W, tableHeaderHeight, LIGHT_GRAY);
      border(M, y, W, tableHeaderHeight, 0.5);
      let x = M;
      columns.forEach(column => {
        const columnWidth = W * column.width;
        doc.fillColor(BLACK).fontSize(7).font('Helvetica-Bold')
          .text(column.title, x + 2, y + 5, {
            width: columnWidth - 4,
            align: column.align === 'right' ? 'right' : 'center',
          });
        if (x > M) doc.moveTo(x, y).lineTo(x, y + tableHeaderHeight).lineWidth(0.3).stroke(BORDER);
        x += columnWidth;
      });
      y += tableHeaderHeight;
    };
    drawTableHeader();

    let alternate = false;
    const bottomLimit = H - 34;
    details.forEach(detail => {
      const values = isCreditNote
        ? [detail.code, detail.quantity, detail.description, detail.unitPrice, detail.discount, detail.base]
        : [
            `${detail.type}${detail.taxCode ? ` · cód. ${detail.taxCode}${detail.taxRate ? ` (${detail.taxRate}%)` : ''}` : ''}`,
            detail.description,
            detail.base,
            detail.tax,
            detail.total,
          ];
      const heights = values.map((value, index) => {
        const columnWidth = W * columns[index].width - 7;
        doc.font('Helvetica').fontSize(7);
        return doc.heightOfString(String(value || '—'), { width: columnWidth });
      });
      const rowHeight = Math.max(15, Math.ceil(Math.max(...heights)) + 6);
      if (y + rowHeight > bottomLimit) {
        doc.addPage();
        y = M;
        drawTableHeader();
      }
      fill(M, y, W, rowHeight, alternate ? VERY_LIGHT_GRAY : WHITE);
      border(M, y, W, rowHeight, 0.25);
      let x = M;
      values.forEach((value, index) => {
        const columnWidth = W * columns[index].width;
        if (index > 0) doc.moveTo(x, y).lineTo(x, y + rowHeight).lineWidth(0.25).stroke(BORDER);
        doc.fillColor(BLACK).fontSize(7).font('Helvetica')
          .text(String(value || '—'), x + 3, y + 3, {
            width: columnWidth - 6,
            height: rowHeight - 5,
            align: columns[index].align,
            ellipsis: true,
          });
        x += columnWidth;
      });
      y += rowHeight;
      alternate = !alternate;
    });

    const discount = isCreditNote
      ? documentDetails.reduce((sum, detail) => sum + (Number(xmlText(detail.descuento)) || 0), 0)
      : 0;
    const taxTotal = taxRows.reduce((sum, group) => sum + (Number(group.value) || 0), 0);
    const totals = [];
    taxRows.forEach(group => {
      totals.push([`BASE ${group.label} (cód. ${group.code || '—'})`, formatPdfMoney(group.base)]);
      if (Number(group.value) !== 0) {
        totals.push([`IMPUESTO ${group.label}`, formatPdfMoney(group.value)]);
      }
    });
    totals.push(['SUBTOTAL SIN IMPUESTOS', formatPdfMoney(subtotalValue)]);
    if (isCreditNote && discount > 0) totals.push(['TOTAL DESCUENTO', formatPdfMoney(discount)]);
    totals.push(['TOTAL IMPUESTOS', formatPdfMoney(taxTotal)]);
    const totalLabel = isCreditNote ? 'VALOR TOTAL ACREDITADO' : 'TOTAL NOTA DE DÉBITO';

    const additionalFields = xmlList(root?.infoAdicional?.campoAdicional)
      .map(field => {
        const label = String(field?.$?.nombre || 'Información adicional');
        const value = xmlText(field);
        return value ? `${label}: ${value}` : '';
      })
      .filter(Boolean);
    const leftLines = [
      ...supportReason.map(reason => `Motivo: ${reason}`),
      ...additionalFields,
    ];
    if (!leftLines.length) leftLines.push('Sin información adicional registrada en el XML firmado.');
    const leftWidthTotal = W * 0.55;
    const totalWidth = W - leftWidthTotal - 4;
    const totalX = M + leftWidthTotal + 4;
    const summaryRowHeight = 13;
    doc.font('Helvetica').fontSize(7.5);
    const leftContentHeight = leftLines.reduce((sum, line) =>
      sum + Math.max(12, Math.ceil(doc.heightOfString(line, { width: leftWidthTotal - 10 })) + 2), 0);
    const summaryHeight = Math.max(leftContentHeight + 20, totals.length * summaryRowHeight + 16);
    if (y + summaryHeight > bottomLimit) {
      doc.addPage();
      y = M;
    }

    fill(M, y, leftWidthTotal, 18, LIGHT_GRAY);
    border(M, y, leftWidthTotal, 18);
    doc.fillColor(BLACK).fontSize(8).font('Helvetica-Bold')
      .text('MOTIVO / INFORMACIÓN ADICIONAL', M + 4, y + 5, { width: leftWidthTotal - 8 });
    fill(M, y + 18, leftWidthTotal, summaryHeight - 18, WHITE);
    border(M, y + 18, leftWidthTotal, summaryHeight - 18);
    let informationY = y + 23;
    leftLines.forEach(line => {
      doc.font('Helvetica').fontSize(7.5);
      const textHeight = Math.max(10, doc.heightOfString(line, { width: leftWidthTotal - 10 }));
      doc.fillColor(BLACK).fontSize(7.5).font('Helvetica')
        .text(line, M + 5, informationY, { width: leftWidthTotal - 10, height: textHeight + 1, ellipsis: true });
      informationY += textHeight + 2;
    });

    let totalY = y;
    totals.forEach(([label, value], index) => {
      fill(totalX, totalY, totalWidth, summaryRowHeight, index % 2 ? WHITE : VERY_LIGHT_GRAY);
      border(totalX, totalY, totalWidth, summaryRowHeight, 0.3);
      doc.fillColor(BLACK).fontSize(6.7).font('Helvetica')
        .text(label, totalX + 4, totalY + 3, { width: totalWidth * 0.7 - 6, height: 8, ellipsis: true })
        .text(value, totalX + 4, totalY + 3, { width: totalWidth - 8, align: 'right' });
      totalY += summaryRowHeight;
    });
    fill(totalX, totalY, totalWidth, 16, BLACK);
    doc.fillColor(WHITE).fontSize(7.5).font('Helvetica-Bold')
      .text(totalLabel, totalX + 4, totalY + 4, { width: totalWidth * 0.68 - 6, height: 9, ellipsis: true })
      .text(formatPdfMoney(totalValue), totalX + 4, totalY + 4, { width: totalWidth - 8, align: 'right' });
    y += summaryHeight + 8;

    if (!isCreditNote) {
      const payments = xmlList(taxInfo?.pagos?.pago);
      if (payments.length) {
        const paymentHeight = 15 + payments.length * 14;
        if (y + paymentHeight > bottomLimit) {
          doc.addPage();
          y = M;
        }
        fill(M, y, W, 15, LIGHT_GRAY);
        border(M, y, W, 15);
        doc.fillColor(BLACK).fontSize(7).font('Helvetica-Bold')
          .text('FORMA DE PAGO', M + 5, y + 4, { width: W * 0.72 })
          .text('VALOR', M + W * 0.74, y + 4, { width: W * 0.22, align: 'right' });
        y += 15;
        payments.forEach(payment => {
          border(M, y, W, 14, 0.3);
          doc.fillColor(BLACK).fontSize(7).font('Helvetica')
            .text(`Código SRI ${xmlText(payment.formaPago) || '—'}`, M + 5, y + 4, { width: W * 0.72 })
            .text(formatPdfMoney(xmlText(payment.total)), M + W * 0.74, y + 4, {
              width: W * 0.22, align: 'right',
            });
          y += 14;
        });
      }
    }

    const pageRange = doc.bufferedPageRange();
    for (let pageIndex = pageRange.start; pageIndex < pageRange.start + pageRange.count; pageIndex += 1) {
      doc.switchToPage(pageIndex);
      doc.moveTo(M, H - 25).lineTo(W + M, H - 25).lineWidth(0.4).stroke(BORDER);
      doc.fillColor(GRAY).fontSize(7).font('Helvetica')
        .text('Representación impresa basada en el XML firmado y la autorización almacenada.',
          M, H - 19, { width: W * 0.8 });
      doc.text(`Página ${pageIndex + 1} de ${pageRange.count}`, M, H - 19, {
        width: W, align: 'right',
      });
    }
    doc.end();
  });
}

export async function generateCreditNotePdf(schema, creditNoteId) {
  const { rows } = await query(
    `SELECT cn.*, ei.invoice_number AS support_invoice_number
       FROM "${schema}".credit_notes cn
       LEFT JOIN "${schema}".einvoices ei ON ei.id = cn.invoice_id
      WHERE cn.id = $1`,
    [creditNoteId]
  );
  const note = rows[0];
  if (!note) throw new Error('Nota de crédito no encontrada');
  if (note.status !== 'autorizada' || !note.signed_xml || !note.access_key) {
    throw creditNoteServiceError('El PDF estará disponible cuando la nota de crédito esté autorizada por el SRI', 409);
  }
  return generateAuthorizedNotePdf(note, 'credit_note', schema);
}

export async function generateDebitNotePdf(schema, debitNoteId) {
  const { rows } = await query(
    `SELECT dn.*, ei.invoice_number AS support_invoice_number
       FROM "${schema}".debit_notes dn
       LEFT JOIN "${schema}".einvoices ei ON ei.id = dn.invoice_id
      WHERE dn.id = $1`,
    [debitNoteId]
  );
  const note = rows[0];
  if (!note) throw creditNoteServiceError('Nota de débito no encontrada', 404);
  if (note.status !== 'autorizada' || !note.signed_xml || !note.access_key) {
    throw creditNoteServiceError('El PDF estará disponible cuando la Nota de Débito esté autorizada por el SRI', 409);
  }
  return generateAuthorizedNotePdf(note, 'debit_note', schema);
}

function creditNoteServiceError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.status = statusCode;
  return error;
}

function parseJsonValue(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw creditNoteServiceError(`No se pudo leer un snapshot fiscal de la nota de crédito: ${error.message}`, 409);
  }
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlTag(name, value) {
  return `<${name}>${xmlEscape(value)}</${name}>`;
}

function formatSriDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getFullYear() < 2000 || date.getFullYear() > 2099) {
    throw creditNoteServiceError('No se pudo determinar una fecha válida para la nota de crédito');
  }
  return `${pad(date.getDate(), 2)}/${pad(date.getMonth() + 1, 2)}/${date.getFullYear()}`;
}

function formatSriAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) {
    throw creditNoteServiceError('El XML contiene un valor monetario no válido');
  }
  return (Math.round(amount * 100) / 100).toFixed(2);
}

function formatSriQuantity(value) {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw creditNoteServiceError('La cantidad de un detalle de la nota de crédito debe ser mayor que cero');
  }
  return quantity.toFixed(6).replace(/\.?0+$/, '');
}

function modulo11(value) {
  if (!/^\d+$/.test(value)) {
    throw creditNoteServiceError('No se pudo generar la clave de acceso SRI');
  }
  const sum = value.split('').reduce(
    (total, digit, index) => total + Number(digit) * (7 - index % 6),
    0
  );
  const digit = 11 - (sum % 11);
  return digit === 11 ? 0 : digit === 10 ? 1 : digit;
}

function formatKeyDate(date) {
  return `${pad(date.getDate(), 2)}${pad(date.getMonth() + 1, 2)}${date.getFullYear()}`;
}

export function generateSriAccessKey({
  date = new Date(),
  documentType,
  ruc,
  environment,
  establishment,
  emissionPoint,
  sequence,
  emissionType = '1'
}) {
  const issueDate = new Date(date);
  if (!Number.isFinite(issueDate.getTime())) {
    throw creditNoteServiceError('La fecha de emisión no es válida');
  }
  const issuerRuc = String(ruc || '').trim();
  if (!/^\d{13}$/.test(issuerRuc)) {
    throw creditNoteServiceError('El RUC del emisor debe tener 13 dígitos', 409);
  }
  if (!['1', '2'].includes(String(environment))) {
    throw creditNoteServiceError('El ambiente SRI debe ser 1 o 2', 409);
  }
  const code = String(documentType || '');
  if (!/^\d{2}$/.test(code)) {
    throw creditNoteServiceError('El código de documento SRI debe tener dos dígitos');
  }
  const number = Number(sequence);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 999999999) {
    throw creditNoteServiceError('La secuencia SRI excede el máximo de 9 dígitos', 409);
  }
  const estab = formatSriComponent(establishment, 3, 'Establishment code');
  const ptoEmi = formatSriComponent(emissionPoint, 3, 'Emission point code');
  const secuencial = String(number).padStart(9, '0');
  const datePart = formatKeyDate(issueDate);
  const codigoBase = `${pad(issueDate.getDate(), 2)}${pad(issueDate.getMonth() + 1, 2)}${String(number).padStart(3, '0').slice(-3)}`;
  const codigo = `${codigoBase}${modulo11(codigoBase)}`;
  const keyWithoutDigit = `${datePart}${code}${issuerRuc}${environment}${estab}${ptoEmi}${secuencial}${codigo.padStart(8, '0')}${emissionType}`;
  return `${keyWithoutDigit}${modulo11(keyWithoutDigit)}`;
}

function xmlTagFromSignedInvoice(xml, name) {
  const match = String(xml || '').match(new RegExp(`<${name}>([^<]*)<\\/${name}>`));
  return match?.[1]?.trim() || null;
}

function inferCustomerIdentificationType(signedXml, customerNumber) {
  const originalType = xmlTagFromSignedInvoice(signedXml, 'tipoIdentificacionComprador');
  if (originalType === '07') {
    throw creditNoteServiceError('No se puede emitir una nota de crédito para una factura de Consumidor Final', 400);
  }
  if (originalType && /^0[4-8]$/.test(originalType)) return originalType;
  const number = String(customerNumber || '').trim();
  if (['9999999999', '9999999999999', '9999999999998'].includes(number.replace(/\D/g, ''))) {
    throw creditNoteServiceError('No se puede emitir una nota de crédito para una factura de Consumidor Final', 400);
  }
  if (/^\d{13}$/.test(number)) return '04';
  if (/^\d{10}$/.test(number)) return '05';
  throw creditNoteServiceError(
    'No se pudo recuperar el tipo de identificación del cliente desde la factura soporte; requiere corrección fiscal',
    409
  );
}

function getSourceIvaRate(item, fiscalSnapshot) {
  const explicitCode = Number(item?.iva_percentage_code ?? item?.codigoPorcentaje);
  const rateByCode = {
    0: 0,
    2: 12,
    3: 14,
    4: 15,
    5: 5,
    6: 0,
    7: 0,
    8: 8,
    10: 13
  };
  if (Number.isInteger(explicitCode) && rateByCode[explicitCode] != null) {
    return rateByCode[explicitCode];
  }
  const explicitRate = item?.iva_rate_pct ?? item?.iva_rate ?? item?.tax_rate_pct;
  if (explicitRate != null && explicitRate !== '') {
    const rate = Number(explicitRate);
    if (Number.isFinite(rate) && [0, 5, 8, 12, 13, 14, 15].includes(rate)) return rate;
  }

  const sourceBase = Number(item?.subtotal || 0);
  const sourceTax = Number(item?.iva_amount || 0);
  if (sourceBase > 0 && sourceTax > 0) {
    const inferredRate = Math.round((sourceTax / sourceBase) * 100);
    if ([5, 8, 12, 13, 14, 15].includes(inferredRate)) return inferredRate;
  }
  if (Number(fiscalSnapshot?.ivaAmount ?? fiscalSnapshot?.iva_amount ?? 0) === 0) return 0;
  throw creditNoteServiceError(
    `No se puede determinar la tarifa IVA original del artículo "${item?.description || item?.name || ''}"`,
    409
  );
}

function creditNoteIvaCode(rate) {
  const codes = new Map([
    [0, 0],
    [5, 5],
    [8, 8],
    [12, 2],
    [13, 10],
    [14, 3],
    [15, 4]
  ]);
  if (!codes.has(Number(rate))) {
    throw creditNoteServiceError(`La tarifa IVA ${rate}% no tiene un código SRI configurado`, 409);
  }
  return codes.get(Number(rate));
}

export const SRI_IVA_CATALOG = Object.freeze({
  IVA_0: Object.freeze({ code: 0, rate: 0, treatment: 'tasa0' }),
  IVA_5: Object.freeze({ code: 5, rate: 5, treatment: 'gravado' }),
  IVA_8_DIFERENCIADO: Object.freeze({ code: 8, rate: 8, treatment: 'gravado' }),
  IVA_12_HISTORICO: Object.freeze({ code: 2, rate: 12, treatment: 'historico' }),
  IVA_13: Object.freeze({ code: 10, rate: 13, treatment: 'gravado' }),
  IVA_14_HISTORICO: Object.freeze({ code: 3, rate: 14, treatment: 'historico' }),
  IVA_15: Object.freeze({ code: 4, rate: 15, treatment: 'gravado' }),
  NO_OBJETO: Object.freeze({ code: 6, rate: 0, treatment: 'no_objeto' }),
  EXENTO: Object.freeze({ code: 7, rate: 0, treatment: 'exento' })
});

export function calculateSriIva(base, catalogEntry) {
  const baseCents = Math.round((Number(base) || 0) * 100);
  if (!catalogEntry || !Number.isInteger(catalogEntry.code) || !Number.isFinite(catalogEntry.rate)) {
    throw creditNoteServiceError('Tratamiento tributario IVA inválido', 400);
  }
  if (!['tasa0', 'gravado', 'historico', 'no_objeto', 'exento'].includes(catalogEntry.treatment)) {
    throw creditNoteServiceError('Tratamiento tributario IVA inválido', 400);
  }
  const ivaCents = catalogEntry.treatment === 'gravado'
    ? Math.round(baseCents * catalogEntry.rate / 100)
    : catalogEntry.treatment === 'historico'
      ? Math.round(baseCents * catalogEntry.rate / 100)
      : 0;
  return {
    code: catalogEntry.code,
    rate: catalogEntry.rate,
    baseCents,
    base: baseCents / 100,
    ivaCents,
    iva: ivaCents / 100,
    totalCents: baseCents + ivaCents,
    total: (baseCents + ivaCents) / 100
  };
}

function getCreditNoteSourceIvaCode(item, rate) {
  const code = Number(item?.iva_percentage_code ?? item?.codigoPorcentaje);
  const rateByCode = {
    0: 0,
    2: 12,
    3: 14,
    4: 15,
    5: 5,
    6: 0,
    7: 0,
    8: 8,
    10: 13,
  };
  if (Number.isInteger(code) && rateByCode[code] === Number(rate)) return code;
  return creditNoteIvaCode(rate);
}

function findSourceItemIndex(noteItem, sourceItems, usedIndexes, preferredIndex) {
  const explicitIndex = Number(noteItem?.source_index);
  if (Number.isInteger(explicitIndex) && explicitIndex >= 0 &&
      sourceItems[explicitIndex] && !usedIndexes.has(explicitIndex)) {
    return explicitIndex;
  }
  const productId = String(noteItem?.product_id ?? '');
  const code = String(noteItem?.code ?? noteItem?.codigo ?? '');
  const description = String(noteItem?.description ?? noteItem?.name ?? '').trim().toLowerCase();
  const index = sourceItems.findIndex((sourceItem, sourceIndex) => {
    if (usedIndexes.has(sourceIndex)) return false;
    if (productId && String(sourceItem?.product_id ?? '') === productId) return true;
    if (code && String(sourceItem?.code ?? sourceItem?.codigo ?? '') === code) return true;
    return description && String(sourceItem?.description ?? sourceItem?.name ?? '')
      .trim().toLowerCase() === description;
  });
  if (index >= 0) return index;
  return !usedIndexes.has(preferredIndex) && sourceItems[preferredIndex]
    ? preferredIndex
    : -1;
}

function assertCreditNoteSupportEligibility(creditNote) {
  const invoiceSnapshot = parseJsonValue(creditNote.invoice_snapshot, {});
  const fiscalSnapshot = parseJsonValue(creditNote.fiscal_snapshot, {});
  const customerName = String(invoiceSnapshot.customerName || creditNote.support_customer_name ||
    creditNote.customer_name || '').trim().normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toUpperCase();
  const customerNumber = String(invoiceSnapshot.customerRuc || creditNote.support_customer_ruc ||
    creditNote.customer_ruc || '');
  const supportIdentificationType = xmlTagFromSignedInvoice(
    creditNote.support_signed_xml,
    'tipoIdentificacionComprador'
  );
  if (customerName === 'CONSUMIDOR FINAL' ||
      ['9999999999', '9999999999999', '9999999999998'].includes(customerNumber.replace(/\D/g, '')) ||
      supportIdentificationType === '07') {
    throw creditNoteServiceError('No se puede emitir una nota de crédito para una factura de Consumidor Final', 400);
  }
  if (creditNote.support_invoice_status !== 'autorizada') {
    throw creditNoteServiceError('La factura soporte debe estar autorizada por el SRI', 409);
  }
  const issueDate = new Date(
    fiscalSnapshot.emissionDate || fiscalSnapshot.emission_date || creditNote.support_emission_date
  );
  if (!Number.isFinite(issueDate.getTime())) {
    throw creditNoteServiceError('No se pudo determinar la fecha de emisión de la factura soporte', 409);
  }
  const expiry = new Date(issueDate);
  const day = expiry.getUTCDate();
  expiry.setUTCDate(1);
  expiry.setUTCMonth(expiry.getUTCMonth() + 12);
  const lastDay = new Date(Date.UTC(
    expiry.getUTCFullYear(),
    expiry.getUTCMonth() + 1,
    0
  )).getUTCDate();
  expiry.setUTCDate(Math.min(day, lastDay));
  if (Date.now() > expiry.getTime()) {
    throw creditNoteServiceError('La nota de crédito solo puede emitirse dentro de los 12 meses de la factura original', 400);
  }
}

export function buildCreditNoteXml(creditNote, config, secuencial, claveAcceso) {
  const invoiceSnapshot = parseJsonValue(creditNote.invoice_snapshot, {});
  const fiscalSnapshot = parseJsonValue(creditNote.fiscal_snapshot, {});
  const sourceItems = parseJsonValue(invoiceSnapshot.items ?? fiscalSnapshot.items, []);
  const noteItems = parseJsonValue(creditNote.items, []);
  if (!Array.isArray(sourceItems) || !Array.isArray(noteItems) || noteItems.length === 0) {
    throw creditNoteServiceError('La nota de crédito necesita detalles de la factura soporte');
  }

  const establishment = formatSriComponent(
    config.sri_establishment_code || config.serie_estab,
    3,
    'Establishment code'
  );
  const emissionPoint = formatSriComponent(
    config.sri_emission_point_code || config.serie_pto_emision,
    3,
    'Emission point code'
  );
  const formattedSequence = formatSriInvoiceNumber(establishment, emissionPoint, secuencial);
  const checkedKey = assertSriAccessKeyMatchesInvoiceNumber(claveAcceso, formattedSequence);
  if (checkedKey.slice(8, 10) !== '04') {
    throw creditNoteServiceError('La clave de acceso no corresponde a una nota de crédito', 409);
  }

  const issueDate = new Date(creditNote.emission_date || new Date());
  const customerName = String(invoiceSnapshot.customerName || creditNote.support_customer_name ||
    creditNote.customer_name || '').trim();
  const customerNumber = String(invoiceSnapshot.customerRuc || creditNote.support_customer_ruc ||
    creditNote.customer_ruc || '').trim();
  if (!String(customerName || '').trim() || !String(customerNumber || '').trim()) {
    throw creditNoteServiceError('La factura soporte no contiene los datos de identificación del cliente', 409);
  }
  const customerType = inferCustomerIdentificationType(
    creditNote.support_signed_xml,
    customerNumber
  );
  const sourceNumber = invoiceSnapshot.invoiceNumber || creditNote.support_invoice_number ||
    creditNote.reference_invoice;
  if (!/^\d{3}-\d{3}-\d{9}$/.test(String(sourceNumber || ''))) {
    throw creditNoteServiceError('La factura soporte no tiene un número SRI válido', 409);
  }
  const sourceDate = fiscalSnapshot.emissionDate || fiscalSnapshot.emission_date ||
    creditNote.support_emission_date;
  const reason = String(creditNote.reason || '').replace(/[\r\n]+/g, ' ').trim();
  if (!reason || reason.length > 300) {
    throw creditNoteServiceError('El motivo SRI debe tener entre 1 y 300 caracteres');
  }

  const usedIndexes = new Set();
  const sourceGrossBases = [];
  const sourceItemsMapped = noteItems.map((noteItem, noteIndex) => {
    const sourceIndex = findSourceItemIndex(noteItem, sourceItems, usedIndexes, noteIndex);
    if (sourceIndex < 0) {
      throw creditNoteServiceError(
        `No se pudo asociar el detalle "${noteItem?.description || ''}" con la factura soporte`,
        409
      );
    }
    usedIndexes.add(sourceIndex);
    const sourceItem = sourceItems[sourceIndex];
    const quantity = Number(noteItem?.quantity ?? noteItem?.qty ?? 0);
    const subtotal = Number(noteItem?.subtotal ?? noteItem?.subtotal_credited);
    const unitPrice = Number(sourceItem?.unit_price ?? noteItem?.unit_price ?? 0);
    if (!Number.isFinite(subtotal) || subtotal < 0 || !Number.isFinite(unitPrice) || unitPrice < 0) {
      throw creditNoteServiceError('Un detalle de la nota de crédito contiene valores no válidos');
    }
    const sourceQuantity = Number(sourceItem?.quantity ?? sourceItem?.qty ?? 0);
    const sourceSubtotal = Number(sourceItem?.subtotal ?? 0);
    if (sourceQuantity > 0 && quantity > sourceQuantity + 0.000001) {
      throw creditNoteServiceError('La cantidad acreditada supera la cantidad de la factura soporte', 409);
    }
    if (sourceQuantity > 0 && sourceSubtotal > 0 &&
        subtotal > sourceSubtotal * quantity / sourceQuantity + 0.01) {
      throw creditNoteServiceError('El subtotal acreditado supera el valor de la factura soporte', 409);
    }
    const rate = getSourceIvaRate(sourceItem, fiscalSnapshot);
    const taxCode = getCreditNoteSourceIvaCode(sourceItem, rate);
    sourceGrossBases.push(Math.round(subtotal * 100));
    return { noteItem, sourceItem, quantity, subtotal, unitPrice, rate, taxCode };
  });

  const grossBaseCents = sourceGrossBases.reduce((sum, value) => sum + value, 0);
  const declaredSubtotalCents = Math.round(Number(creditNote.subtotal || 0) * 100);
  if (grossBaseCents <= 0 || Math.abs(grossBaseCents - declaredSubtotalCents) > 1) {
    throw creditNoteServiceError('El subtotal de la nota no coincide con sus detalles', 409);
  }
  const discountCents = Math.round(Number(creditNote.discount_amount || 0) * 100);
  if (discountCents < 0 || discountCents > grossBaseCents) {
    throw creditNoteServiceError('El descuento de la nota de crédito no es válido', 409);
  }
  const hasLineDiscounts = sourceItemsMapped.every(line =>
    line.noteItem?.discount_amount != null &&
    Number.isFinite(Number(line.noteItem.discount_amount))
  );
  const lineDiscountCents = sourceItemsMapped.map(line =>
    Math.round(Number(line.noteItem.discount_amount || 0) * 100)
  );
  if (hasLineDiscounts &&
      lineDiscountCents.reduce((sum, value) => sum + value, 0) !== discountCents) {
    throw creditNoteServiceError('El descuento por detalle no coincide con el descuento total', 409);
  }

  let allocatedDiscountCents = 0;
  let calculatedIvaCents = 0;
  const taxGroups = new Map();
  const detailXml = sourceItemsMapped.map((line, index) => {
    const discountForLine = hasLineDiscounts
      ? lineDiscountCents[index]
      : index === sourceItemsMapped.length - 1
        ? discountCents - allocatedDiscountCents
        : Math.round(discountCents * sourceGrossBases[index] / grossBaseCents);
    if (discountForLine > sourceGrossBases[index]) {
      throw creditNoteServiceError('El descuento asignado supera el valor del detalle', 409);
    }
    allocatedDiscountCents += discountForLine;
    const netBaseCents = sourceGrossBases[index] - discountForLine;
    const calculatedLineIvaCents = Math.round(netBaseCents * line.rate / 100);
    const declaredLineIvaCents = line.noteItem?.iva_amount == null
      ? null
      : Math.round(Number(line.noteItem.iva_amount) * 100);
    if (declaredLineIvaCents != null &&
        (!Number.isFinite(declaredLineIvaCents) ||
          Math.abs(declaredLineIvaCents - calculatedLineIvaCents) > 1)) {
      throw creditNoteServiceError('El IVA por detalle no coincide con la tarifa de la factura soporte', 409);
    }
    const ivaCents = declaredLineIvaCents ?? calculatedLineIvaCents;
    calculatedIvaCents += ivaCents;
    const code = line.taxCode;
    const groupKey = `${code}:${line.rate}`;
    const group = taxGroups.get(groupKey) || { code, rate: line.rate, baseCents: 0, ivaCents: 0 };
    group.baseCents += netBaseCents;
    group.ivaCents += ivaCents;
    taxGroups.set(groupKey, group);

    const productCode = line.sourceItem?.code || line.sourceItem?.codigo ||
      line.sourceItem?.product_code || line.noteItem?.product_id;
    const description = line.sourceItem?.description || line.sourceItem?.name ||
      line.noteItem?.description || 'Producto';
    const detail = [];
    if (productCode) detail.push(xmlTag('codigoInterno', productCode));
    detail.push(
      xmlTag('descripcion', description),
      xmlTag('cantidad', formatSriQuantity(line.quantity)),
      xmlTag('precioUnitario', formatSriAmount(line.unitPrice))
    );
    if (discountForLine > 0) {
      detail.push(xmlTag('descuento', formatSriAmount(discountForLine / 100)));
    }
    detail.push(
      xmlTag('precioTotalSinImpuesto', formatSriAmount(netBaseCents / 100)),
      `<impuestos><impuesto>${xmlTag('codigo', 2)}${xmlTag('codigoPorcentaje', code)}${xmlTag('tarifa', line.rate)}${xmlTag('baseImponible', formatSriAmount(netBaseCents / 100))}${xmlTag('valor', formatSriAmount(ivaCents / 100))}</impuesto></impuestos>`
    );
    return `<detalle>${detail.join('')}</detalle>`;
  });

  const declaredIvaCents = Math.round(Number(creditNote.iva_amount || 0) * 100);
  if (Math.abs(calculatedIvaCents - declaredIvaCents) > 1) {
    throw creditNoteServiceError('El IVA de la nota no coincide con las tarifas de la factura soporte', 409);
  }
  const netBaseCents = grossBaseCents - discountCents;
  const calculatedTotalCents = netBaseCents + calculatedIvaCents;
  if (Math.abs(calculatedTotalCents - Math.round(Number(creditNote.total || 0) * 100)) > 1) {
    throw creditNoteServiceError('El total de la nota no coincide con sus bases e impuestos', 409);
  }

  const totalTaxesXml = [...taxGroups.values()]
    .sort((left, right) => right.code - left.code)
    .map(group => `<totalImpuesto>${xmlTag('codigo', 2)}${xmlTag('codigoPorcentaje', group.code)}${xmlTag('baseImponible', formatSriAmount(group.baseCents / 100))}${xmlTag('valor', formatSriAmount(group.ivaCents / 100))}</totalImpuesto>`)
    .join('');
  const environment = String(config.sri_environment || config.ambiente || '');
  if (!['1', '2'].includes(environment)) {
    throw creditNoteServiceError('El ambiente SRI debe ser 1 o 2', 409);
  }
  const issuerRuc = String(config.ruc || '').trim();
  if (!/^\d{13}$/.test(issuerRuc)) {
    throw creditNoteServiceError('El RUC del emisor debe tener 13 dígitos', 409);
  }
  if (!String(config.razon_social || '').trim()) {
    throw creditNoteServiceError('La razón social del emisor no está configurada', 409);
  }
  const accountingRequired = config.obligado_contabilidad === true ||
    String(config.obligado_contabilidad).toUpperCase() === 'SI';

  const infoTributaria = [
    xmlTag('ambiente', environment),
    xmlTag('tipoEmision', '1'),
    xmlTag('razonSocial', config.razon_social),
    ...(config.nombre_comercial ? [xmlTag('nombreComercial', config.nombre_comercial)] : []),
    xmlTag('ruc', issuerRuc),
    xmlTag('claveAcceso', checkedKey),
    xmlTag('codDoc', '04'),
    xmlTag('estab', formattedSequence.estab),
    xmlTag('ptoEmi', formattedSequence.ptoEmi),
    xmlTag('secuencial', formattedSequence.secuencial),
    xmlTag('dirMatriz', config.direccion_matriz || 'Ecuador'),
    ...(config.agente_retencion ? [xmlTag('agenteRetencion', config.agente_retencion)] : []),
    ...(config.contribuyente_rimpe ? [xmlTag('contribuyenteRimpe', config.contribuyente_rimpe)] : [])
  ].join('');
  const infoNotaCredito = [
    xmlTag('fechaEmision', formatSriDate(issueDate)),
    ...(config.direccion_establecimiento || config.direccion_matriz
      ? [xmlTag('dirEstablecimiento', config.direccion_establecimiento || config.direccion_matriz)]
      : []),
    xmlTag('tipoIdentificacionComprador', customerType),
    xmlTag('razonSocialComprador', customerName || 'Cliente'),
    xmlTag('identificacionComprador', customerNumber),
    ...(config.contribuyente_especial
      ? [xmlTag('contribuyenteEspecial', config.contribuyente_especial)]
      : []),
    xmlTag('obligadoContabilidad', accountingRequired ? 'SI' : 'NO'),
    xmlTag('codDocModificado', '01'),
    xmlTag('numDocModificado', sourceNumber),
    xmlTag('fechaEmisionDocSustento', formatSriDate(sourceDate)),
    xmlTag('totalSinImpuestos', formatSriAmount(netBaseCents / 100)),
    xmlTag('valorModificacion', formatSriAmount(calculatedTotalCents / 100)),
    xmlTag('moneda', 'USD'),
    `<totalConImpuestos>${totalTaxesXml}</totalConImpuestos>`,
    xmlTag('motivo', reason)
  ].join('');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<notaCredito id="comprobante" version="1.1.0"><infoTributaria>${infoTributaria}</infoTributaria><infoNotaCredito>${infoNotaCredito}</infoNotaCredito><detalles>${detailXml.join('')}</detalles></notaCredito>`
  ].join('');
}

const scheduledSriBackgroundJobs = new Set();

export function scheduleSriBackground(jobKey, task) {
  const key = String(jobKey || '');
  if (!key || typeof task !== 'function') {
    throw new TypeError('A background job key and task are required');
  }
  if (scheduledSriBackgroundJobs.has(key)) return false;
  scheduledSriBackgroundJobs.add(key);
  setImmediate(async () => {
    try {
      await task();
    } catch (error) {
      logger.error(
        { err: error.message, jobKey: key },
        'SRI credit-note background job failed'
      );
    } finally {
      scheduledSriBackgroundJobs.delete(key);
    }
  });
  return true;
}

function getCreditNoteEnvironment(signedXml) {
  const environment = xmlTagFromSignedInvoice(signedXml, 'ambiente');
  if (!['1', '2'].includes(environment)) {
    throw creditNoteServiceError('No se pudo determinar el ambiente SRI de la nota de crédito', 409);
  }
  return environment === '2' ? 'prod' : 'test';
}

async function setCreditNoteSriState(schema, creditNoteId, state) {
  const { rows } = await query(
    `UPDATE "${schema}".credit_notes
        SET status = $1, auth_number = $2, auth_date = $3,
            sri_message = $4, sri_json = $5, updated_at = NOW()
      WHERE id = $6 AND status NOT IN ('autorizada', 'utilizada', 'anulada')
      RETURNING *`,
    [
      state.status,
      state.authNumber || null,
      state.authDate || null,
      state.message || null,
      state.sriJson ? JSON.stringify(state.sriJson) : null,
      creditNoteId
    ]
  );
  if (rows[0]) return rows[0];
  const { rows: currentRows } = await query(
    `SELECT * FROM "${schema}".credit_notes WHERE id = $1`,
    [creditNoteId]
  );
  return currentRows[0] || null;
}

async function transmitCreditNoteToSri(schema, creditNote, signedXml, accessKey, envStr) {
  let status = 'pendiente';
  let message = null;
  let sriJson = null;
  let authNumber = null;
  let authDate = null;
  const receiveDelays = [1000, 2000];
  const authorizationDelays = [1000, 2000, 3000, 5000, 5000, 5000];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let receiveResult = null;

  for (let attempt = 0; attempt <= receiveDelays.length; attempt += 1) {
    try {
      receiveResult = await validateXml({
        xml: new TextEncoder().encode(signedXml),
        env: envStr
      });
      if (receiveResult?.estado) break;
      message = receiveResult?.mensaje || 'El SRI recibió la solicitud sin informar estado';
    } catch (error) {
      if (isAccessKeyRegisteredError(error)) {
        receiveResult = { estado: 'RECIBIDA', alreadyRegistered: true };
        break;
      }
      message = error.message || 'Error temporal al enviar la nota de crédito al SRI';
      if (attempt < receiveDelays.length) await sleep(receiveDelays[attempt]);
    }
  }

  if (receiveResult?.estado === 'DEVUELTA' || receiveResult?.estado === 'NO RECIBIDA') {
    status = 'rechazada';
    message = receiveResult.mensaje || 'El SRI devolvió la nota de crédito';
    sriJson = receiveResult;
  } else if (receiveResult?.estado !== 'RECIBIDA' &&
      !isAccessKeyRegisteredError(receiveResult?.mensaje)) {
    status = receiveResult?.estado ? 'rechazada' : 'error';
    message = message || receiveResult?.mensaje || 'No se pudo confirmar la recepción de la nota de crédito';
    sriJson = receiveResult;
  } else {
    for (let attempt = 0; attempt <= authorizationDelays.length; attempt += 1) {
      try {
        const result = await authorizeXml({ claveAcceso: accessKey, env: envStr });
        sriJson = result;
        const normalized = normalizeAuthorizationResult(result);
        const detailMessage = normalized.messages
          .map(item => typeof item === 'string' ? item : item?.mensaje)
          .filter(Boolean)
          .join(' | ');

        if (normalized.state === 'AUTORIZADO') {
          status = 'autorizada';
          authNumber = normalized.accessKey || accessKey;
          authDate = normalized.authorizationDate
            ? new Date(normalized.authorizationDate)
            : new Date();
          message = null;
          break;
        }
        if (['NO AUTORIZADO', 'RECHAZADA', 'DEVUELTA'].includes(normalized.state)) {
          status = 'rechazada';
          message = detailMessage || normalized.state;
          break;
        }
        status = 'pendiente';
        message = detailMessage || normalized.state || 'Autorización SRI pendiente';
      } catch (error) {
        status = 'error';
        message = error.message || 'Error al consultar autorización en el SRI';
        sriJson = { error: message };
      }
      if (status === 'autorizada' || status === 'rechazada') break;
      if (attempt < authorizationDelays.length) await sleep(authorizationDelays[attempt]);
    }
  }

  return setCreditNoteSriState(schema, creditNote.id, {
    status,
    message,
    sriJson,
    authNumber,
    authDate
  });
}

export async function emitCreditNote(schemaName, creditNoteId) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw creditNoteServiceError('Business context required', 400);
  if (!creditNoteId) throw creditNoteServiceError('Credit note id is required', 400);

  let client = null;
  let transactionStarted = false;
  let creditNote = null;
  let signedXml = null;
  let accessKey = null;
  try {
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const { rows } = await client.query(
      `SELECT cn.*,
              ei.status AS support_invoice_status,
              ei.signed_xml AS support_signed_xml,
              ei.emission_date AS support_emission_date,
              ei.customer_name AS support_customer_name,
              ei.customer_ruc AS support_customer_ruc,
              ei.invoice_number AS support_invoice_number
         FROM ${schema}.credit_notes cn
         LEFT JOIN ${schema}.einvoices ei ON ei.id = cn.invoice_id
        WHERE cn.id = $1
        FOR UPDATE OF cn`,
      [creditNoteId]
    );
    creditNote = rows[0];
    if (!creditNote) throw creditNoteServiceError('Nota de crédito no encontrada', 404);
    if (creditNote.status === 'autorizada') {
      await client.query('COMMIT');
      transactionStarted = false;
      return creditNote;
    }
    if (['utilizada', 'anulada'].includes(String(creditNote.status))) {
      throw creditNoteServiceError('La nota de crédito no se puede emitir en su estado actual', 409);
    }
    assertCreditNoteSupportEligibility(creditNote);

    signedXml = creditNote.signed_xml || null;
    accessKey = creditNote.access_key || null;
    if (!signedXml || !accessKey) {
      const { rows: configRows } = await client.query(
        `SELECT * FROM ${schema}.einvoice_config WHERE id = 1`
      );
      const config = configRows[0];
      if (!config) {
        throw creditNoteServiceError('Configuración de facturación electrónica no encontrada', 409);
      }
      if (!config.p12_base64 && !config.p12_path) {
        throw creditNoteServiceError('No hay firma electrónica cargada', 409);
      }
      if (!config.ruc) {
        throw creditNoteServiceError('RUC del emisor no configurado', 409);
      }

      const emissionPoint = await getEmissionPointForInvoice(client, schema.slice(1, -1), {
        emission_point_id: creditNote.emission_point_id,
        authenticated_branch_id: creditNote.branch_id
      });
      const environment = String(emissionPoint.sri_environment);
      const { rows: sequenceRows } = await client.query(
        `SELECT current_sequence
           FROM ${schema}.sri_sequences
          WHERE emission_point_id = $1
            AND document_type = '04'
          FOR UPDATE`,
        [emissionPoint.id]
      );
      if (!sequenceRows.length) {
        throw creditNoteServiceError(
          'La secuencia de notas de crédito no está configurada para este punto de emisión',
          409
        );
      }
      const nextSequence = Number(sequenceRows[0].current_sequence) + 1;
      if (!Number.isSafeInteger(nextSequence) || nextSequence > 999999999) {
        throw creditNoteServiceError('La secuencia SRI excede el máximo de 9 dígitos', 409);
      }
      const { rows: updatedSequences } = await client.query(
        `UPDATE ${schema}.sri_sequences
            SET current_sequence = $2, updated_at = NOW()
          WHERE emission_point_id = $1
            AND document_type = '04'
          RETURNING current_sequence`,
        [emissionPoint.id, nextSequence]
      );
      if (!updatedSequences.length) {
        throw creditNoteServiceError('No se pudo reservar la secuencia de la nota de crédito', 409);
      }

      const numbering = formatSriInvoiceNumber(
        emissionPoint.sri_establishment_code,
        emissionPoint.code,
        updatedSequences[0].current_sequence
      );
      const issueDate = new Date();
      accessKey = generateSriAccessKey({
        date: issueDate,
        documentType: '04',
        ruc: config.ruc,
        environment,
        establishment: numbering.estab,
        emissionPoint: numbering.ptoEmi,
        sequence: numbering.secuencial
      });
      assertSriAccessKeyMatchesInvoiceNumber(accessKey, numbering);
      signedXml = await signXml({
        p12Buffer: new Uint8Array(await getSignatureBuffer(config)),
        password: config.p12_password || '',
        xmlBuffer: new TextEncoder().encode(buildCreditNoteXml(
          {
            ...creditNote,
            support_signed_xml: creditNote.support_signed_xml,
            support_emission_date: creditNote.support_emission_date,
            support_customer_name: creditNote.support_customer_name,
            support_customer_ruc: creditNote.support_customer_ruc,
            support_invoice_number: creditNote.support_invoice_number,
            emission_date: issueDate
          },
          {
            ...config,
            sri_environment: environment,
            sri_establishment_code: emissionPoint.sri_establishment_code,
            sri_emission_point_code: emissionPoint.code
          },
          updatedSequences[0].current_sequence,
          accessKey
        ))
      });
      if (typeof signedXml !== 'string') {
        signedXml = new TextDecoder().decode(signedXml);
      }
      const { rows: updatedNotes } = await client.query(
        `UPDATE ${schema}.credit_notes
            SET credit_note_number = $1,
                access_key = $2,
                signed_xml = $3,
                status = 'pendiente',
                sri_message = NULL,
                sri_json = NULL,
                emission_date = $4,
                updated_at = NOW()
          WHERE id = $5
          RETURNING *`,
        [numbering.invoiceNumber, accessKey, signedXml, issueDate, creditNote.id]
      );
      creditNote = updatedNotes[0] || creditNote;
    }

    const xmlAccessKey = xmlTagFromSignedInvoice(signedXml, 'claveAcceso');
    if (!xmlAccessKey || xmlAccessKey !== accessKey || xmlAccessKey.slice(8, 10) !== '04') {
      throw creditNoteServiceError('La clave de acceso guardada no coincide con el XML de la nota de crédito', 409);
    }

    await client.query('COMMIT');
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted && client) {
      await client.query('ROLLBACK').catch(() => {});
      transactionStarted = false;
    }
    if (creditNote?.id) {
      try {
        await query(
          `UPDATE ${schema}.credit_notes
              SET status = 'error', sri_message = $1, sri_json = $2, updated_at = NOW()
            WHERE id = $3 AND status NOT IN ('autorizada', 'utilizada', 'anulada')`,
          [error.message, JSON.stringify({ error: error.message }), creditNote.id]
        );
      } catch (updateError) {
        logger.error({ err: updateError.message, creditNoteId }, 'Could not persist credit-note emission error');
      }
    }
    throw error;
  } finally {
    if (client) client.release();
  }

  try {
    const envStr = getCreditNoteEnvironment(signedXml);
    return await transmitCreditNoteToSri(
      schema.slice(1, -1),
      creditNote,
      signedXml,
      accessKey,
      envStr
    );
  } catch (error) {
    const updated = await setCreditNoteSriState(schema.slice(1, -1), creditNote.id, {
      status: 'error',
      message: error.message,
      sriJson: { error: error.message }
    });
    if (!updated) throw error;
    return updated;
  }
}

export async function emitCreditNoteToSri(schema, creditNoteId) {
  return emitCreditNote(schema, creditNoteId);
}

export async function resendCreditNote(schema, creditNoteId) {
  return emitCreditNote(schema, creditNoteId);
}

function getDebitNoteEnvironment(signedXml) {
  const environment = xmlTagFromSignedInvoice(signedXml, 'ambiente');
  if (!['1', '2'].includes(environment)) {
    throw creditNoteServiceError('No se pudo determinar el ambiente SRI de la nota de débito', 409);
  }
  return environment === '2' ? 'prod' : 'test';
}

async function setDebitNoteSriState(schema, debitNoteId, state) {
  const { rows: currentRows } = await query(
    `SELECT sri_json FROM "${schema}".debit_notes WHERE id = $1`,
    [debitNoteId]
  );
  const existing = parseJsonValue(currentRows[0]?.sri_json, {});
  const history = Array.isArray(existing.emission_history) ? existing.emission_history : [];
  const nextHistoryEntry = {
    at: new Date().toISOString(),
    status: state.status,
    message: state.message || null,
    authorization_number: state.authNumber || null
  };
  const sriJson = {
    ...existing,
    ...state.sriJson,
    acceptance_process: existing.acceptance_process ?? null,
    emission_history: [...history, nextHistoryEntry].slice(-50)
  };
  const { rows } = await query(
    `UPDATE "${schema}".debit_notes
        SET status = $1, auth_number = $2,
            sri_message = $3, sri_json = $4, updated_at = NOW()
      WHERE id = $5 AND status NOT IN ('autorizada')
      RETURNING *`,
    [
      state.status,
      state.authNumber || null,
      state.message || null,
      JSON.stringify(sriJson),
      debitNoteId
    ]
  );
  if (rows[0]) return rows[0];
  const { rows: current } = await query(
    `SELECT * FROM "${schema}".debit_notes WHERE id = $1`,
    [debitNoteId]
  );
  return current[0] || null;
}

async function transmitDebitNoteToSri(schema, debitNote, signedXml, accessKey, envStr, options = {}) {
  let status = 'pendiente';
  let message = null;
  let sriJson = null;
  let authNumber = null;
  const receiveDelays = [1000, 2000];
  const authorizationDelays = [1000, 2000, 3000, 5000, 5000, 5000];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let receiveResult = null;

  for (let attempt = 0; attempt <= receiveDelays.length && !options.skipReceipt; attempt += 1) {
    try {
      receiveResult = await validateXml({
        xml: new TextEncoder().encode(signedXml),
        env: envStr
      });
      if (receiveResult?.estado) break;
      message = receiveResult?.mensaje || 'El SRI recibió la solicitud sin informar estado';
    } catch (error) {
      if (isAccessKeyRegisteredError(error)) {
        receiveResult = { estado: 'RECIBIDA', alreadyRegistered: true };
        break;
      }
      message = error.message || 'Error temporal al enviar la nota de débito al SRI';
      if (attempt < receiveDelays.length) await sleep(receiveDelays[attempt]);
    }
  }

  if (receiveResult?.estado === 'DEVUELTA' || receiveResult?.estado === 'NO RECIBIDA') {
    status = 'rechazada';
    message = receiveResult.mensaje || 'El SRI devolvió la nota de débito';
    sriJson = receiveResult;
  } else if (receiveResult?.estado !== 'RECIBIDA' &&
      !isAccessKeyRegisteredError(receiveResult?.mensaje)) {
    status = receiveResult?.estado ? 'rechazada' : 'error';
    message = message || receiveResult?.mensaje || 'No se pudo confirmar la recepción';
    sriJson = receiveResult;
  } else {
    for (let attempt = 0; attempt <= authorizationDelays.length; attempt += 1) {
      try {
        const result = await authorizeXml({ claveAcceso: accessKey, env: envStr });
        sriJson = result;
        const normalized = normalizeAuthorizationResult(result);
        const detailMessage = normalized.messages
          .map(item => typeof item === 'string' ? item : item?.mensaje)
          .filter(Boolean)
          .join(' | ');
        if (normalized.state === 'AUTORIZADO') {
          status = 'autorizada';
          authNumber = normalized.accessKey || accessKey;
          message = null;
          break;
        }
        if (['NO AUTORIZADO', 'RECHAZADA', 'DEVUELTA'].includes(normalized.state)) {
          status = 'rechazada';
          message = detailMessage || normalized.state;
          break;
        }
        status = 'pendiente';
        message = detailMessage || normalized.state || 'Autorización SRI pendiente';
      } catch (error) {
        status = 'error';
        message = error.message || 'Error al consultar autorización';
        sriJson = { error: message };
      }
      if (status === 'autorizada' || status === 'rechazada') break;
      if (attempt < authorizationDelays.length) await sleep(authorizationDelays[attempt]);
    }
  }

  return setDebitNoteSriState(schema, debitNote.id, {
    status,
    message,
    sriJson,
    authNumber
  });
}

export async function emitDebitNote(schemaName, debitNoteId) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw creditNoteServiceError('Business context required', 400);
  let client = null;
  let debitNote = null;
  let signedXml = null;
  let accessKey = null;
  let existingEmission = false;
  let transactionStarted = false;
  try {
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const { rows } = await client.query(
      `SELECT dn.*,
              ei.status AS support_invoice_status,
              ei.signed_xml AS support_signed_xml,
              ei.emission_date AS support_emission_date,
              ei.customer_name AS support_customer_name,
              ei.customer_ruc AS support_customer_ruc,
              ei.invoice_number AS support_invoice_number,
              ei.items AS support_items
         FROM ${schema}.debit_notes dn
         LEFT JOIN ${schema}.einvoices ei ON ei.id = dn.invoice_id
        WHERE dn.id = $1
        FOR UPDATE OF dn`,
      [debitNoteId]
    );
    debitNote = rows[0];
    if (!debitNote) throw creditNoteServiceError('Nota de débito no encontrada', 404);
    if (debitNote.status === 'autorizada') {
      await client.query('COMMIT');
      transactionStarted = false;
      return debitNote;
    }
    if (debitNote.support_invoice_status !== 'autorizada') {
      throw creditNoteServiceError('La factura soporte debe estar autorizada', 409);
    }
    const supportNumber = String(debitNote.support_customer_ruc || debitNote.customer_ruc || '').trim();
    if (['9999999999', '9999999999999', '9999999999998'].includes(supportNumber.replace(/\D/g, ''))) {
      throw creditNoteServiceError('No se puede emitir una Nota de Débito para Consumidor Final', 400);
    }
    signedXml = debitNote.signed_xml || null;
    accessKey = debitNote.access_key || null;
    existingEmission = Boolean(signedXml && accessKey);
    if (!signedXml || !accessKey) {
      const { rows: configRows } = await client.query(
        `SELECT * FROM ${schema}.einvoice_config WHERE id = 1`
      );
      const config = configRows[0];
      if (!config?.p12_base64 && !config?.p12_path) {
        throw creditNoteServiceError('No hay firma electrónica cargada', 409);
      }
      if (!config.ruc) throw creditNoteServiceError('RUC del emisor no configurado', 409);
      const debitSnapshot = parseJsonValue(debitNote.sri_json, {});
      const emissionPoint = await getEmissionPointForInvoice(client, schema.slice(1, -1), {
        emission_point_id: debitSnapshot.emission_point_id || null,
        authenticated_branch_id: debitSnapshot.branch_id || null
      });
      const environment = String(emissionPoint.sri_environment);
      const { rows: sequenceRows } = await client.query(
        `SELECT current_sequence
           FROM ${schema}.sri_sequences
          WHERE emission_point_id = $1
            AND document_type = '05'
          FOR UPDATE`,
        [emissionPoint.id]
      );
      if (!sequenceRows.length) {
        throw creditNoteServiceError('La secuencia tipo 05 no está configurada para este punto de emisión', 409);
      }
      const nextSequence = Number(sequenceRows[0].current_sequence) + 1;
      if (!Number.isSafeInteger(nextSequence) || nextSequence > 999999999) {
        throw creditNoteServiceError('La secuencia SRI excede el máximo de 9 dígitos', 409);
      }
      await client.query(
        `UPDATE ${schema}.sri_sequences
            SET current_sequence = $2, updated_at = NOW()
          WHERE emission_point_id = $1 AND document_type = '05'`,
        [emissionPoint.id, nextSequence]
      );
      const numbering = formatSriInvoiceNumber(
        emissionPoint.sri_establishment_code,
        emissionPoint.code,
        nextSequence
      );
      const issueDate = new Date();
      accessKey = generateSriAccessKey({
        date: issueDate,
        documentType: '05',
        ruc: config.ruc,
        environment,
        establishment: numbering.estab,
        emissionPoint: numbering.ptoEmi,
        sequence: numbering.secuencial
      });
      signedXml = await signXml({
        p12Buffer: new Uint8Array(await getSignatureBuffer(config)),
        password: config.p12_password || '',
        xmlBuffer: new TextEncoder().encode(buildDebitNoteXml(
          {
            ...debitNote,
            support_signed_xml: debitNote.support_signed_xml,
            support_emission_date: debitNote.support_emission_date,
            support_customer_name: debitNote.support_customer_name,
            support_customer_ruc: debitNote.support_customer_ruc,
            emission_date: issueDate
          },
          {
            ...config,
            sri_environment: environment,
            sri_establishment_code: emissionPoint.sri_establishment_code,
            sri_emission_point_code: emissionPoint.code
          },
          nextSequence,
          accessKey
        ))
      });
      if (typeof signedXml !== 'string') signedXml = new TextDecoder().decode(signedXml);
      const { rows: updated } = await client.query(
        `UPDATE ${schema}.debit_notes
            SET debit_note_number = $1, access_key = $2, signed_xml = $3,
                status = 'pendiente', sri_message = NULL, emission_date = $4,
                updated_at = NOW()
          WHERE id = $5
          RETURNING *`,
        [numbering.invoiceNumber, accessKey, signedXml, issueDate, debitNote.id]
      );
      debitNote = updated[0] || debitNote;
    }

    const xmlAccessKey = xmlTagFromSignedInvoice(signedXml, 'claveAcceso');
    if (!xmlAccessKey || xmlAccessKey !== accessKey || xmlAccessKey.slice(8, 10) !== '05') {
      throw creditNoteServiceError('La clave de acceso guardada no coincide con el XML de la Nota de Débito', 409);
    }
    await client.query('COMMIT');
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted && client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    if (debitNote?.id) {
      await query(
        `UPDATE ${schema}.debit_notes
            SET status = 'error', sri_message = $1, updated_at = NOW()
          WHERE id = $2 AND status NOT IN ('autorizada')`,
        [error.message, debitNote.id]
      ).catch(() => {});
    }
    throw error;
  } finally {
    if (client) client.release();
  }

  try {
    return await transmitDebitNoteToSri(
      schema.slice(1, -1),
      debitNote,
      signedXml,
      accessKey,
      getDebitNoteEnvironment(signedXml) === 'prod' ? 'prod' : 'test',
      { skipReceipt: existingEmission }
    );
  } catch (error) {
    return setDebitNoteSriState(schema.slice(1, -1), debitNote.id, {
      status: 'error',
      message: error.message,
      sriJson: { error: error.message }
    });
  }
}

export async function resendDebitNote(schema, debitNoteId) {
  return emitDebitNote(schema, debitNoteId);
}

// ── Nota de Débito SRI tipo 05 ─────────────────────────────────────────────

function debitNoteIvaCode(rate) {
  const catalog = new Map([
    [0, 0],
    [5, 5],
    [8, 8],
    [12, 2],
    [13, 10],
    [14, 3],
    [15, 4]
  ]);
  if (!catalog.has(Number(rate))) {
    throw creditNoteServiceError(`La tarifa IVA ${rate}% no tiene un código SRI configurado`, 409);
  }
  return catalog.get(Number(rate));
}

function debitNoteTaxes(debitNote) {
  const snapshot = parseJsonValue(debitNote.sri_json, {});
  const fiscalSnapshot = parseJsonValue(snapshot.fiscal_snapshot, {});
  const invoiceSnapshot = parseJsonValue(snapshot.invoice_snapshot, {});
  const sourceItems = parseJsonValue(invoiceSnapshot.items ?? fiscalSnapshot.items, []);
  const baseCents = Math.round(Number(debitNote.subtotal || 0) * 100);
  if (baseCents <= 0) throw creditNoteServiceError('La Nota de Débito debe tener un subtotal mayor a cero');
  const details = parseJsonValue(snapshot.details, []);
  if (!Array.isArray(details) || details.length === 0) {
    throw creditNoteServiceError('La Nota de Débito no tiene detalles tributarios');
  }

  const catalog = new Map([
    [0, 0], [5, 5], [8, 8], [12, 2], [13, 10], [14, 3], [15, 4]
  ]);
  const groups = new Map();
  let calculatedBaseCents = 0;
  details.forEach((detail, index) => {
    const amountCents = Math.round(Number(detail.amount ?? 0) * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      throw creditNoteServiceError(`El detalle tributario ${index + 1} tiene un monto inválido`);
    }
    calculatedBaseCents += amountCents;

    let code;
    let rate;
    if (detail.type === 'product') {
      const sourceIndex = Number(detail.source_item_index);
      if (!Array.isArray(sourceItems) || !sourceItems[sourceIndex]) {
        throw creditNoteServiceError(`El detalle ${index + 1} no corresponde a la factura soporte`, 409);
      }
      rate = getSourceIvaRate(sourceItems[sourceIndex], fiscalSnapshot);
      const sourceCode = Number(sourceItems[sourceIndex]?.iva_percentage_code ??
        sourceItems[sourceIndex]?.codigoPorcentaje);
      if (sourceCode === 6) {
        code = 6;
        rate = 0;
      } else if (sourceCode === 7) {
        code = 7;
        rate = 0;
      } else {
        code = getCreditNoteSourceIvaCode(sourceItems[sourceIndex], rate);
      }
    } else if (detail.type === 'general') {
      const treatment = String(detail.tax_treatment || '');
      if (treatment === 'gravado') {
        rate = Number(detail.tarifa);
        if (!catalog.has(rate)) {
          throw creditNoteServiceError(`El cargo general "${detail.description}" tiene una tarifa no válida`, 409);
        }
        code = catalog.get(rate);
      } else if (treatment === 'tasa0') {
        rate = 0;
        code = 0;
      } else if (treatment === 'no_objeto') {
        rate = 0;
        code = 6;
      } else if (treatment === 'exento') {
        rate = 0;
        code = 7;
      } else {
        throw creditNoteServiceError(`El cargo general "${detail.description}" no tiene clasificación tributaria`, 409);
      }
    } else {
      throw creditNoteServiceError(`El detalle tributario ${index + 1} tiene un tipo inválido`, 409);
    }

    const ivaCents = detail.type === 'product' || detail.tax_treatment === 'gravado'
      ? Math.round(amountCents * rate / 100)
      : 0;
    const key = `${code}:${rate}`;
    const group = groups.get(key) || { code, rate, baseCents: 0, ivaCents: 0 };
    group.baseCents += amountCents;
    group.ivaCents += ivaCents;
    groups.set(key, group);
  });

  if (calculatedBaseCents !== baseCents) {
    throw creditNoteServiceError('Los detalles no coinciden con el subtotal de la Nota de Débito', 409);
  }
  return [...groups.values()];
}

export function buildDebitNoteXml(debitNote, config, secuencial, claveAcceso) {
  const snapshot = parseJsonValue(debitNote.sri_json, {});
  const invoiceSnapshot = parseJsonValue(snapshot.invoice_snapshot, {});
  const fiscalSnapshot = parseJsonValue(snapshot.fiscal_snapshot, {});
  const sourceItems = parseJsonValue(invoiceSnapshot.items ?? fiscalSnapshot.items, []);
  if (!Array.isArray(sourceItems) || sourceItems.length === 0) {
    throw creditNoteServiceError('La Nota de Débito necesita detalles fiscales de la factura soporte');
  }

  const establishment = formatSriComponent(
    config.sri_establishment_code || config.serie_estab,
    3,
    'Establishment code'
  );
  const emissionPoint = formatSriComponent(
    config.sri_emission_point_code || config.serie_pto_emision,
    3,
    'Emission point code'
  );
  const numbering = formatSriInvoiceNumber(establishment, emissionPoint, secuencial);
  assertSriAccessKeyMatchesInvoiceNumber(claveAcceso, numbering);
  if (String(claveAcceso).slice(8, 10) !== '05') {
    throw creditNoteServiceError('La clave de acceso no corresponde a una nota de débito', 409);
  }

  const customerName = String(
    snapshot.customerName || invoiceSnapshot.customerName || debitNote.customer_name || ''
  ).trim();
  const customerNumber = String(
    snapshot.customerRuc || invoiceSnapshot.customerRuc || debitNote.customer_ruc || ''
  ).trim();
  if (!customerName || !customerNumber) {
    throw creditNoteServiceError('La factura soporte no contiene los datos del comprador', 409);
  }
  if (String(customerNumber).replace(/\D/g, '') === '9999999999') {
    throw creditNoteServiceError('No se puede emitir una Nota de Débito para Consumidor Final', 400);
  }
  const customerType = inferCustomerIdentificationType(debitNote.support_signed_xml, customerNumber);
  const sourceNumber = String(
    invoiceSnapshot.invoiceNumber || snapshot.invoice_number || debitNote.reference_invoice || ''
  );
  if (!/^\d{3}-\d{3}-\d{9}$/.test(sourceNumber)) {
    throw creditNoteServiceError('La factura soporte no tiene un número SRI válido', 409);
  }
  const sourceDate = fiscalSnapshot.emissionDate || fiscalSnapshot.emission_date ||
    debitNote.support_emission_date;

  const baseCents = Math.round(Number(debitNote.subtotal || 0) * 100);
  const taxGroups = debitNoteTaxes(debitNote);
  const ivaCents = taxGroups.reduce((sum, group) => sum + group.ivaCents, 0);
  const totalCents = baseCents + ivaCents;
  if (totalCents !== Math.round(Number(debitNote.total || 0) * 100)) {
    throw creditNoteServiceError('El total no coincide con el subtotal e IVA de la Nota de Débito', 409);
  }

  const environment = String(config.sri_environment || config.ambiente || '');
  if (!['1', '2'].includes(environment)) throw creditNoteServiceError('Ambiente SRI inválido', 409);
  const issuerRuc = String(config.ruc || '').trim();
  if (!/^\d{13}$/.test(issuerRuc)) throw creditNoteServiceError('RUC del emisor inválido', 409);
  if (!String(config.razon_social || '').trim()) {
    throw creditNoteServiceError('La razón social del emisor no está configurada', 409);
  }

  const totalTaxesXml = taxGroups.map(group =>
    `<impuesto>${xmlTag('codigo', 2)}${xmlTag('codigoPorcentaje', group.code)}${xmlTag('tarifa', formatSriAmount(group.rate))}${xmlTag('baseImponible', formatSriAmount(group.baseCents / 100))}${xmlTag('valor', formatSriAmount(group.ivaCents / 100))}</impuesto>`
  ).join('');
  const issueDate = new Date(debitNote.emission_date || new Date());
  const accountingRequired = config.obligado_contabilidad === true ||
    String(config.obligado_contabilidad).toUpperCase() === 'SI';

  const infoTributaria = [
    xmlTag('ambiente', environment),
    xmlTag('tipoEmision', '1'),
    xmlTag('razonSocial', config.razon_social),
    ...(config.nombre_comercial ? [xmlTag('nombreComercial', config.nombre_comercial)] : []),
    xmlTag('ruc', issuerRuc),
    xmlTag('claveAcceso', claveAcceso),
    xmlTag('codDoc', '05'),
    xmlTag('estab', numbering.estab),
    xmlTag('ptoEmi', numbering.ptoEmi),
    xmlTag('secuencial', numbering.secuencial),
    xmlTag('dirMatriz', config.direccion_matriz || 'Ecuador')
  ].join('');
  const infoNotaDebito = [
    xmlTag('fechaEmision', formatSriDate(issueDate)),
    ...(config.direccion_establecimiento || config.direccion_matriz
      ? [xmlTag('dirEstablecimiento', config.direccion_establecimiento || config.direccion_matriz)]
      : []),
    xmlTag('tipoIdentificacionComprador', customerType),
    xmlTag('razonSocialComprador', customerName),
    xmlTag('identificacionComprador', customerNumber),
    ...(config.contribuyente_especial ? [xmlTag('contribuyenteEspecial', config.contribuyente_especial)] : []),
    xmlTag('obligadoContabilidad', accountingRequired ? 'SI' : 'NO'),
    xmlTag('codDocModificado', '01'),
    xmlTag('numDocModificado', sourceNumber),
    xmlTag('fechaEmisionDocSustento', formatSriDate(sourceDate)),
    xmlTag('totalSinImpuestos', formatSriAmount(baseCents / 100)),
    `<impuestos>${totalTaxesXml}</impuestos>`,
    xmlTag('valorTotal', formatSriAmount(totalCents / 100)),
    `<pagos><pago>${xmlTag('formaPago', snapshot.forma_pago || '01')}${xmlTag('total', formatSriAmount(totalCents / 100))}</pago></pagos>`
  ].join('');

  const reasons = parseJsonValue(snapshot.reasons, null);
  const reasonList = Array.isArray(reasons) && reasons.length
    ? reasons
    : [{ razon: debitNote.reason, valor: formatSriAmount(baseCents / 100) }];
  const reasonsXml = reasonList.map(item =>
    `<motivo>${xmlTag('razon', item.razon || debitNote.reason)}${xmlTag('valor', formatSriAmount(item.valor))}</motivo>`
  ).join('');
  const additionalInfo = [
    debitNote.customer_email
      ? `<campoAdicional nombre="Email">${xmlEscape(debitNote.customer_email)}</campoAdicional>`
      : ''
  ].join('');

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<notaDebito id="comprobante" version="1.0.0"><infoTributaria>${infoTributaria}</infoTributaria><infoNotaDebito>${infoNotaDebito}</infoNotaDebito><motivos>${reasonsXml}</motivos>${additionalInfo ? `<infoAdicional>${additionalInfo}</infoAdicional>` : ''}</notaDebito>`
  ].join('');
}

const SRI_VOID_PORTAL_URL = 'https://srienlinea.sri.gob.ec/comprobantes-electronicos-internet/pages/solicitud/anulacion/menuAnulacion.jsf';
const VOID_REASON_RECORD_FORMAT = 'idon-sri-void-v1';

function decodeVoidReason(value) {
  const reason = String(value || '');
  try {
    const record = JSON.parse(reason);
    if (record?.format === VOID_REASON_RECORD_FORMAT) {
      return {
        description: String(record.description || ''),
        request: record.request || null,
        confirmation: record.confirmation || null,
      };
    }
  } catch {
    return { description: reason, request: null, confirmation: null };
  }
  return { description: reason, request: null, confirmation: null };
}

function encodeVoidReason({ description, request, confirmation }) {
  return JSON.stringify({
    format: VOID_REASON_RECORD_FORMAT,
    description,
    request: request || null,
    confirmation: confirmation || null,
  });
}

function getVoidPortalRecord(row, invoice = {}) {
  const trace = decodeVoidReason(row.reason);
  const status = row.status === 'pendiente_sri'
    ? 'pendiente_anulacion_sri'
    : row.status;
  const accessKey = invoice.portal_access_key || row.portal_access_key ||
    invoice.access_key || row.access_key || null;
  const authorizationNumber = invoice.portal_auth_number ||
    row.portal_auth_number || invoice.auth_number || row.auth_number || accessKey;
  const customerId = invoice.portal_customer_id ||
    row.portal_customer_id || invoice.customer_ruc || row.customer_ruc || null;
  const customerEmail = invoice.portal_customer_email ||
    row.portal_customer_email || invoice.customer_email || row.customer_email || null;
  const authorizationDate = invoice.portal_auth_date ||
    row.portal_auth_date || invoice.auth_date || row.auth_date || null;
  return {
    ...row,
    reason: trace.description,
    status,
    branch_id: invoice.branch_id || row.portal_branch_id || null,
    emission_point_id: invoice.emission_point_id || row.portal_emission_point_id || null,
    access_key: accessKey,
    auth_number: authorizationNumber,
    auth_date: authorizationDate,
    customer_id: customerId,
    customer_email: customerEmail,
    portal_url: SRI_VOID_PORTAL_URL,
    instructions: 'En SRI en línea abre Facturación Electrónica > Producción > Anulación y confirma la solicitud.',
    deadline: trace.request?.deadline || null,
    portal_data: {
      access_key: accessKey,
      auth_number: authorizationNumber,
      auth_date: authorizationDate,
      customer_id: customerId,
      customer_email: customerEmail,
    },
    restrictions_confirmed: trace.request?.restrictionsConfirmed === true,
    manual_confirmation: trace.confirmation,
    sri_verified: false,
    processing_message: status === 'anulada'
      ? 'Confirmación registrada manualmente; IDON no verificó el trámite con el SRI.'
      : 'Pendiente de realizar y confirmar la anulación en el portal SRI.',
  };
}

function getEcuadorDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Guayaquil',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function getEasterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function getEcuadorNationalHolidays(year) {
  const holidays = new Set([
    `${year}-01-01`,
    `${year}-05-01`,
    `${year}-05-24`,
    `${year}-08-10`,
    `${year}-10-09`,
    `${year}-11-02`,
    `${year}-11-03`,
    `${year}-12-25`,
  ]);
  const easterSunday = getEasterSunday(year);
  for (const offset of [-48, -47, -2]) {
    const holiday = new Date(easterSunday);
    holiday.setUTCDate(holiday.getUTCDate() + offset);
    holidays.add(holiday.toISOString().slice(0, 10));
  }
  return holidays;
}

function getSriVoidDeadline(emissionDate) {
  const emissionDateKey = getEcuadorDateKey(emissionDate);
  if (!emissionDateKey) return null;
  const [year, month] = emissionDateKey.split('-').map(Number);
  const deadline = new Date(Date.UTC(year, month, 10));
  while (
    deadline.getUTCDay() === 0 ||
    deadline.getUTCDay() === 6 ||
    getEcuadorNationalHolidays(deadline.getUTCFullYear()).has(
      deadline.toISOString().slice(0, 10)
    )
  ) {
    deadline.setUTCDate(deadline.getUTCDate() + 1);
  }
  return deadline.toISOString().slice(0, 10);
}

function isTruthyRestriction(value) {
  return value === true || ['1', 'true', 'yes', 'si', 'sí', 'usada', 'negociada']
    .includes(String(value || '').trim().toLowerCase());
}

function hasExplicitVoidRestriction(invoice) {
  let sriData = invoice.sri_json;
  if (typeof sriData === 'string') {
    try {
      sriData = JSON.parse(sriData);
    } catch {
      sriData = null;
    }
  }
  const records = [invoice, sriData].filter(value =>
    value && typeof value === 'object' && !Array.isArray(value)
  );
  const taxRefundKeys = [
    'used_for_tax_refund',
    'tax_refund_used',
    'tax_refund_claimed',
    'devolucion_impuestos',
  ];
  const negotiatedKeys = [
    'commercial_negotiable_traded',
    'commercial_invoice_negotiated',
    'comercial_negociable_negociada',
  ];
  return records.some(record =>
    taxRefundKeys.some(key => isTruthyRestriction(record[key])) ||
    negotiatedKeys.some(key => isTruthyRestriction(record[key]))
  );
}

function assertInvoiceVoidEligibility(invoice, restrictionsConfirmed) {
  if (String(invoice.status).toLowerCase() !== 'autorizada') {
    throw serviceError('Solo se puede solicitar la anulación de una factura autorizada por el SRI', 409);
  }
  const identificationType = xmlTagFromSignedInvoice(
    invoice.signed_xml,
    'tipoIdentificacionComprador'
  );
  const customerName = String(invoice.customer_name || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const customerNumber = String(invoice.customer_ruc || '').replace(/\D/g, '');
  if (identificationType === '07' ||
      customerName === 'CONSUMIDOR FINAL' ||
      ['9999999999', '9999999999999', '9999999999998'].includes(customerNumber)) {
    throw serviceError('Consumidor Final no puede anularse ni modificarse mediante nota de crédito', 400);
  }
  if (hasExplicitVoidRestriction(invoice)) {
    throw serviceError('La factura consta usada para devolución de impuestos o negociada; no se puede anular', 409);
  }
  if (restrictionsConfirmed !== true) {
    throw serviceError(
      'Confirma que la factura no fue usada para devolución de impuestos ni negociada comercialmente',
      400
    );
  }

  const deadline = getSriVoidDeadline(invoice.emission_date);
  const today = getEcuadorDateKey(new Date());
  if (!deadline || !today) {
    throw serviceError('No se pudo determinar el plazo SRI de anulación', 409);
  }
  if (today > deadline) {
    const error = serviceError(
      `Plazo de anulación en línea vencido (${deadline}). Use Nota de Crédito total dentro del plazo aplicable.`,
      409
    );
    error.code = 'VOID_DEADLINE_EXPIRED';
    error.useCreditNote = true;
    error.deadline = deadline;
    throw error;
  }
  return deadline;
}

function assertTenantSchema(schemaName) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  return schema;
}

export async function listManualInvoiceVoids(schemaName, limit = 100, offset = 0, scope = {}) {
  const schema = assertTenantSchema(schemaName);
  const conditions = [];
  const params = [];
  if (scope.branchId != null) {
    params.push(scope.branchId);
    conditions.push(`ei.branch_id = $${params.length}`);
  }
  if (scope.emissionPointId != null) {
    params.push(scope.emissionPointId);
    conditions.push(`ei.emission_point_id = $${params.length}`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit, offset);
  const { rows } = await query(
    `SELECT v.*,
            ei.branch_id AS portal_branch_id,
            ei.emission_point_id AS portal_emission_point_id,
            ei.access_key AS portal_access_key,
            COALESCE(ei.auth_number, ei.access_key) AS portal_auth_number,
            ei.auth_date AS portal_auth_date,
            ei.customer_ruc AS portal_customer_id,
            ei.customer_email AS portal_customer_email
       FROM ${schema}.einvoice_voids v
       LEFT JOIN ${schema}.einvoices ei ON ei.id = v.invoice_id
       ${whereClause}
      ORDER BY v.void_date DESC NULLS LAST, v.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows.map(row => getVoidPortalRecord(row));
}

export async function createManualInvoiceVoid({
  schemaName,
  invoiceId,
  reason,
  restrictionsConfirmed,
  userId,
}) {
  const schema = assertTenantSchema(schemaName);
  const normalizedReason = String(reason || '').trim();
  if (!invoiceId || !/^[0-9a-f-]{36}$/i.test(String(invoiceId))) {
    throw serviceError('invoice_id inválido', 400);
  }
  if (!normalizedReason || normalizedReason.length > 300) {
    throw serviceError('El motivo debe tener entre 1 y 300 caracteres', 400);
  }

  let client = null;
  let transactionStarted = false;
  try {
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const { rows: invoiceRows } = await client.query(
      `SELECT *
         FROM ${schema}.einvoices
        WHERE id = $1
        FOR UPDATE`,
      [invoiceId]
    );
    const invoice = invoiceRows[0];
    if (!invoice) throw serviceError('Factura no encontrada', 404);
    const { rows: creditNoteSummaryRows } = await client.query(
      `SELECT COUNT(*)::int AS credit_note_count,
              COUNT(*) FILTER (
                WHERE status IN ('autorizada', 'utilizada', 'anulada')
              )::int AS authorized_credit_note_count,
              COALESCE(SUM(total), 0) AS credit_note_total_amount,
              COALESCE(SUM(total) FILTER (
                WHERE status IN ('autorizada', 'utilizada', 'anulada')
              ), 0) AS authorized_credit_note_amount
         FROM ${schema}.credit_notes
        WHERE invoice_id = $1`,
      [invoice.id]
    );
    const creditNoteBlock = getInvoiceCreditNoteBlock({
      ...invoice,
      ...creditNoteSummaryRows[0],
    });
    if (creditNoteBlock.bloqueada_por_nc) {
      const error = serviceError(
        'La factura ya tiene Nota(s) de Crédito; no puede anularse en línea',
        409
      );
      error.code = 'INVOICE_BLOCKED_BY_CREDIT_NOTE';
      error.blockedByCreditNote = true;
      error.blockedReason = creditNoteBlock.blocked_reason;
      throw error;
    }
    const deadline = assertInvoiceVoidEligibility(invoice, restrictionsConfirmed);

    const { rows: existingRows } = await client.query(
      `SELECT *
         FROM ${schema}.einvoice_voids
        WHERE invoice_id = $1
          AND status IN ('pendiente_sri', 'pendiente', 'en_proceso', 'anulada')
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE`,
      [invoice.id]
    );
    if (existingRows[0]?.status === 'anulada') {
      throw serviceError('La anulación ya fue confirmada manualmente', 409);
    }
    if (existingRows[0]) {
      if (existingRows[0].status !== 'pendiente_sri') {
        throw serviceError(
          'Existe una solicitud anterior de anulación que requiere revisión antes de crear otra',
          409
        );
      }
      await client.query('COMMIT');
      transactionStarted = false;
      return {
        ...getVoidPortalRecord(existingRows[0], invoice),
        already_exists: true,
        deadline,
      };
    }

    const request = {
      restrictionsConfirmed: true,
      requestedBy: userId || null,
      requestedAt: new Date().toISOString(),
      deadline,
    };
    const { rows } = await client.query(
      `INSERT INTO ${schema}.einvoice_voids
         (invoice_id, invoice_number, customer_name, customer_ruc, reason,
          total, void_date, status)
       VALUES ($1,$2,$3,$4,$5,$6,NULL,'pendiente_sri')
       RETURNING *`,
      [
        invoice.id,
        invoice.invoice_number,
        invoice.customer_name,
        invoice.customer_ruc,
        encodeVoidReason({
          description: normalizedReason,
          request,
          confirmation: null,
        }),
        Number(invoice.total || 0),
      ]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return {
      ...getVoidPortalRecord(rows[0], invoice),
      deadline,
    };
  } catch (error) {
    if (transactionStarted && client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw error;
  } finally {
    if (client) client.release();
  }
}

export async function confirmManualInvoiceVoid({
  schemaName,
  requestId,
  manualConfirmation,
  restrictionsConfirmed,
  notes = '',
  userId,
}) {
  const schema = assertTenantSchema(schemaName);
  const id = Number(requestId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw serviceError('Id de solicitud inválido', 400);
  }
  if (manualConfirmation !== true || restrictionsConfirmed !== true) {
    throw serviceError('Confirma que completaste el trámite en SRI y que se cumplen las restricciones', 400);
  }
  const confirmationNotes = String(notes || '').trim();
  if (confirmationNotes.length > 500) {
    throw serviceError('Las notas de confirmación no pueden superar 500 caracteres', 400);
  }

  let client = null;
  let transactionStarted = false;
  try {
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const { rows: requestRows } = await client.query(
      `SELECT *
         FROM ${schema}.einvoice_voids
        WHERE id = $1
        FOR UPDATE`,
      [id]
    );
    const requestRow = requestRows[0];
    if (!requestRow) throw serviceError('Solicitud de anulación no encontrada', 404);
    const trace = decodeVoidReason(requestRow.reason);
    const { rows: invoiceRows } = await client.query(
      `SELECT access_key, auth_number, auth_date, customer_ruc, customer_email,
              branch_id, emission_point_id
         FROM ${schema}.einvoices
        WHERE id = $1`,
      [requestRow.invoice_id]
    );
    const invoice = invoiceRows[0];
    if (!invoice) throw serviceError('No se encontró la factura asociada a la solicitud', 404);
    if (requestRow.status === 'anulada') {
      await client.query('COMMIT');
      transactionStarted = false;
      return getVoidPortalRecord(requestRow, invoice);
    }
    if (requestRow.status !== 'pendiente_sri' ||
        trace.request?.restrictionsConfirmed !== true) {
      throw serviceError('Solo se pueden confirmar solicitudes SRI pendientes creadas con la validación requerida', 409);
    }
    const confirmation = {
      manual: true,
      sriVerified: false,
      restrictionsConfirmed: true,
      confirmedBy: userId || null,
      confirmedAt: new Date().toISOString(),
      notes: confirmationNotes || null,
    };
    const { rows } = await client.query(
      `UPDATE ${schema}.einvoice_voids
          SET status = 'anulada',
              void_date = CURRENT_DATE,
              reason = $2
        WHERE id = $1
        RETURNING *`,
      [
        id,
        encodeVoidReason({
          description: trace.description,
          request: trace.request,
          confirmation,
        }),
      ]
    );
    await client.query('COMMIT');
    transactionStarted = false;
    return getVoidPortalRecord(rows[0], invoice);
  } catch (error) {
    if (transactionStarted && client) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw error;
  } finally {
    if (client) client.release();
  }
}