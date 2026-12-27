export class RemissionValidationError extends Error {
  constructor(errors) {
    super(errors[0]?.message || 'Datos de guía de remisión inválidos');
    this.name = 'RemissionValidationError';
    this.statusCode = 400;
    this.errors = errors;
  }
}

const RECIPIENT_IDENTIFICATION_TYPES = new Set(['04', '05', '06', '07']);
const CARRIER_IDENTIFICATION_TYPES = new Set(['04', '05', '06', '07', '08']);

function text(value) {
  return String(value ?? '').trim();
}

function addError(errors, field, message) {
  errors.push({ field, message });
}

function isValidDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(text(value));
}

function validateIdentification(
  errors,
  field,
  type,
  identification,
  allowedTypes,
  { consumerFinalRequired = true } = {}
) {
  const normalizedType = text(type);
  const normalizedIdentification = text(identification);
  if (!allowedTypes.has(normalizedType)) {
    addError(errors, field, 'Tipo de identificación inválido');
    return;
  }
  if (!normalizedIdentification) {
    addError(errors, field, 'Identificación requerida');
    return;
  }

  if (normalizedType === '04' && !/^\d{13}$/.test(normalizedIdentification)) {
    addError(errors, field, 'El RUC debe tener 13 dígitos');
  }
  if (normalizedType === '05' && !/^\d{10}$/.test(normalizedIdentification)) {
    addError(errors, field, 'La cédula debe tener 10 dígitos');
  }
  if (normalizedType === '06' && !/^[0-9A-Za-z]{1,20}$/.test(normalizedIdentification)) {
    addError(errors, field, 'El pasaporte debe tener hasta 20 caracteres');
  }
  if (consumerFinalRequired &&
      normalizedType === '07' &&
      normalizedIdentification !== '9999999999999') {
    addError(errors, field, 'Consumidor final requiere 9999999999999');
  }
}

export function validateRemissionPayload(payload = {}) {
  const errors = [];

  if (payload.idempotency_key &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        text(payload.idempotency_key)
      )) {
    addError(errors, 'idempotency_key', 'Clave de idempotencia inválida');
  }

  if (!Number.isSafeInteger(Number(payload.emission_point_id)) ||
      Number(payload.emission_point_id) <= 0) {
    addError(errors, 'emission_point_id', 'Punto de emisión requerido');
  }
  if (!isValidDate(payload.issue_date)) {
    addError(errors, 'issue_date', 'Fecha de emisión requerida');
  }
  if (!isValidDate(payload.start_transport_date)) {
    addError(errors, 'start_transport_date', 'Fecha inicial de transporte requerida');
  }
  if (!isValidDate(payload.end_transport_date)) {
    addError(errors, 'end_transport_date', 'Fecha final de transporte requerida');
  }
  if (isValidDate(payload.start_transport_date) &&
      isValidDate(payload.end_transport_date) &&
      payload.end_transport_date < payload.start_transport_date) {
    addError(errors, 'end_transport_date', 'La fecha final no puede ser anterior a la inicial');
  }
  if (!text(payload.departure_address)) {
    addError(errors, 'departure_address', 'Dirección de partida requerida');
  } else if (text(payload.departure_address).length > 300) {
    addError(errors, 'departure_address', 'Dirección de partida excede 300 caracteres');
  }

  const carrier = payload.carrier || {};
  if (!CARRIER_IDENTIFICATION_TYPES.has(text(carrier.identification_type))) {
    addError(errors, 'carrier.identification_type', 'Tipo de identificación del transportista inválido');
  }
  validateIdentification(
    errors,
    'carrier.identification',
    carrier.identification_type,
    carrier.identification,
    CARRIER_IDENTIFICATION_TYPES,
    { consumerFinalRequired: false }
  );
  if (!text(carrier.name)) {
    addError(errors, 'carrier.name', 'Razón social o nombre del transportista requerido');
  } else if (text(carrier.name).length > 300) {
    addError(errors, 'carrier.name', 'Nombre del transportista excede 300 caracteres');
  }
  if (!text(carrier.plate)) {
    addError(errors, 'carrier.plate', 'Placa requerida');
  } else if (text(carrier.plate).length > 20) {
    addError(errors, 'carrier.plate', 'Placa excede 20 caracteres');
  }

  if (!Array.isArray(payload.recipients) || payload.recipients.length === 0) {
    addError(errors, 'recipients', 'Debe registrar al menos un destinatario');
  }

  (payload.recipients || []).forEach((recipient, recipientIndex) => {
    const prefix = `recipients[${recipientIndex}]`;
    validateIdentification(
      errors,
      `${prefix}.identification`,
      recipient.identification_type,
      recipient.identification,
      RECIPIENT_IDENTIFICATION_TYPES
    );
    if (!text(recipient.name)) {
      addError(errors, `${prefix}.name`, 'Nombre del destinatario requerido');
    } else if (text(recipient.name).length > 300) {
      addError(errors, `${prefix}.name`, 'Nombre del destinatario excede 300 caracteres');
    }
    if (!text(recipient.destination_address)) {
      addError(errors, `${prefix}.destination_address`, 'Dirección de destino requerida');
    } else if (text(recipient.destination_address).length > 300) {
      addError(errors, `${prefix}.destination_address`, 'Dirección de destino excede 300 caracteres');
    }
    if (!text(recipient.reason)) {
      addError(errors, `${prefix}.reason`, 'Motivo de traslado requerido');
    } else if (text(recipient.reason).length > 300) {
      addError(errors, `${prefix}.reason`, 'Motivo de traslado excede 300 caracteres');
    }
    if (recipient.destination_establishment &&
        !/^\d{3}$/.test(text(recipient.destination_establishment))) {
      addError(errors, `${prefix}.destination_establishment`, 'El establecimiento destino debe tener 3 dígitos');
    }
    if (recipient.customs_document &&
        !/^\d{13}$/.test(text(recipient.customs_document))) {
      addError(errors, `${prefix}.customs_document`, 'El documento aduanero debe tener 13 dígitos');
    }
    if (recipient.route && text(recipient.route).length > 300) {
      addError(errors, `${prefix}.route`, 'Ruta excede 300 caracteres');
    }

    const support = recipient.support_document || null;
    if (support && Object.values(support).some(value => text(value))) {
      if (!/^\d{2}$/.test(text(support.document_type))) {
        addError(errors, `${prefix}.support_document.document_type`, 'Código de documento sustento inválido');
      }
      if (!/^\d{3}-\d{3}-\d{9}$/.test(text(support.document_number))) {
        addError(errors, `${prefix}.support_document.document_number`, 'Número de documento sustento inválido');
      }
      if (support.authorization_number &&
          !/^\d{10,49}$/.test(text(support.authorization_number))) {
        addError(errors, `${prefix}.support_document.authorization_number`, 'Número de autorización inválido');
      }
      if (support.issue_date && !isValidDate(support.issue_date)) {
        addError(errors, `${prefix}.support_document.issue_date`, 'Fecha de documento sustento inválida');
      }
    }

    if (!Array.isArray(recipient.items) || recipient.items.length === 0) {
      addError(errors, `${prefix}.items`, 'Debe registrar al menos un producto');
    }
    (recipient.items || []).forEach((item, itemIndex) => {
      const itemPrefix = `${prefix}.items[${itemIndex}]`;
      if (!text(item.description)) {
        addError(errors, `${itemPrefix}.description`, 'Descripción del producto requerida');
      } else if (text(item.description).length > 300) {
        addError(errors, `${itemPrefix}.description`, 'Descripción excede 300 caracteres');
      }
      if (item.code && text(item.code).length > 25) {
        addError(errors, `${itemPrefix}.code`, 'Código interno excede 25 caracteres');
      }
      if (item.additional_code && text(item.additional_code).length > 25) {
        addError(errors, `${itemPrefix}.additional_code`, 'Código adicional excede 25 caracteres');
      }
      const quantity = Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        addError(errors, `${itemPrefix}.quantity`, 'Cantidad inválida');
      }
      if (Array.isArray(item.additional_details) && item.additional_details.length > 3) {
        addError(errors, `${itemPrefix}.additional_details`, 'Máximo 3 detalles adicionales');
      }
      (item.additional_details || []).forEach((detail, detailIndex) => {
        const detailPrefix = `${itemPrefix}.additional_details[${detailIndex}]`;
        if (!text(detail.name) || !text(detail.value)) {
          addError(errors, detailPrefix, 'Nombre y valor del detalle adicional son requeridos');
        } else {
          if (text(detail.name).length > 300) {
            addError(errors, `${detailPrefix}.name`, 'Nombre excede 300 caracteres');
          }
          if (text(detail.value).length > 300) {
            addError(errors, `${detailPrefix}.value`, 'Valor excede 300 caracteres');
          }
        }
      });
    });
  });

  if (Array.isArray(payload.additional_info)) {
    if (payload.additional_info.length > 15) {
      addError(errors, 'additional_info', 'Máximo 15 campos adicionales');
    }
    payload.additional_info.forEach((field, fieldIndex) => {
      const fieldPrefix = `additional_info[${fieldIndex}]`;
      if (!text(field.name) || !text(field.value)) {
        addError(errors, fieldPrefix, 'Nombre y valor son requeridos');
      } else {
        if (text(field.name).length > 300) {
          addError(errors, `${fieldPrefix}.name`, 'Nombre excede 300 caracteres');
        }
        if (text(field.value).length > 300) {
          addError(errors, `${fieldPrefix}.value`, 'Valor excede 300 caracteres');
        }
      }
    });
  }

  return errors;
}

export function assertValidRemissionPayload(payload) {
  const errors = validateRemissionPayload(payload);
  if (errors.length > 0) throw new RemissionValidationError(errors);
  return payload;
}

function xmlEscape(value) {
  return text(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatSriDate(value) {
  const match = text(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return '';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function formatQuantity(value) {
  return Number(value).toFixed(6);
}

function buildAdditionalDetails(details) {
  if (!Array.isArray(details) || details.length === 0) return '';
  return `<detallesAdicionales>${details.map(detail =>
    `<detAdicional nombre="${xmlEscape(detail.name)}" valor="${xmlEscape(detail.value)}"/>`
  ).join('')}</detallesAdicionales>`;
}

function buildRecipientXml(recipient) {
  const support = recipient.support_document || {};
  const supportXml = text(support.document_type) && text(support.document_number)
    ? [
      `<codDocSustento>${xmlEscape(support.document_type)}</codDocSustento>`,
      `<numDocSustento>${xmlEscape(support.document_number)}</numDocSustento>`,
      text(support.authorization_number)
        ? `<numAutDocSustento>${xmlEscape(support.authorization_number)}</numAutDocSustento>`
        : '',
      text(support.issue_date)
        ? `<fechaEmisionDocSustento>${formatSriDate(support.issue_date)}</fechaEmisionDocSustento>`
        : '',
    ].join('')
    : '';

  const detailsXml = recipient.items.map(item => `
      <detalle>
        ${text(item.code) ? `<codigoInterno>${xmlEscape(item.code)}</codigoInterno>` : ''}
        ${text(item.additional_code) ? `<codigoAdicional>${xmlEscape(item.additional_code)}</codigoAdicional>` : ''}
        <descripcion>${xmlEscape(item.description)}</descripcion>
        <cantidad>${formatQuantity(item.quantity)}</cantidad>
        ${buildAdditionalDetails(item.additional_details)}
      </detalle>`).join('');

  return `
    <destinatario>
      <identificacionDestinatario>${xmlEscape(recipient.identification)}</identificacionDestinatario>
      <razonSocialDestinatario>${xmlEscape(recipient.name)}</razonSocialDestinatario>
      <dirDestinatario>${xmlEscape(recipient.destination_address)}</dirDestinatario>
      <motivoTraslado>${xmlEscape(recipient.reason)}</motivoTraslado>
      ${text(recipient.customs_document) ? `<docAduaneroUnico>${xmlEscape(recipient.customs_document)}</docAduaneroUnico>` : ''}
      ${text(recipient.destination_establishment) ? `<codEstabDestino>${xmlEscape(recipient.destination_establishment)}</codEstabDestino>` : ''}
      ${text(recipient.route) ? `<ruta>${xmlEscape(recipient.route)}</ruta>` : ''}
      ${supportXml}
      <detalles>${detailsXml}</detalles>
    </destinatario>`;
}

export function buildRemissionXml({
  payload,
  config,
  numbering,
  accessKey,
  environment,
}) {
  assertValidRemissionPayload(payload);

  if (!/^\d{49}$/.test(text(accessKey)) || text(accessKey).slice(8, 10) !== '06') {
    throw new RemissionValidationError([
      { field: 'access_key', message: 'Clave de acceso inválida para guía de remisión' },
    ]);
  }

  const estab = text(numbering?.estab);
  const ptoEmi = text(numbering?.ptoEmi);
  const secuencial = text(numbering?.secuencial);
  if (!/^\d{3}$/.test(estab) || !/^\d{3}$/.test(ptoEmi) || !/^\d{9}$/.test(secuencial)) {
    throw new RemissionValidationError([
      { field: 'numbering', message: 'Numeración SRI inválida' },
    ]);
  }

  const additionalInfo = (payload.additional_info || [])
    .filter(field => text(field.name) && text(field.value))
    .map(field =>
      `<campoAdicional nombre="${xmlEscape(field.name)}">${xmlEscape(field.value)}</campoAdicional>`
    )
    .join('');

  const recipientsXml = payload.recipients.map(buildRecipientXml).join('');
  const environmentCode = ['1', '2'].includes(text(environment)) ? text(environment) : text(config.ambiente);
  const obligatedAccounting = text(config.obligado_contabilidad).toUpperCase();
  const obligatedAccountingXml = ['SI', 'NO'].includes(obligatedAccounting)
    ? `<obligadoContabilidad>${obligatedAccounting}</obligadoContabilidad>`
    : '';
  const specialContributorXml = text(config.contribuyente_especial)
    ? `<contribuyenteEspecial>${xmlEscape(config.contribuyente_especial)}</contribuyenteEspecial>`
    : '';
  const establishmentAddressXml = text(config.direccion_establecimiento)
    ? `<dirEstablecimiento>${xmlEscape(config.direccion_establecimiento)}</dirEstablecimiento>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<guiaRemision id="comprobante" version="1.1.0">
  <infoTributaria>
    <ambiente>${environmentCode}</ambiente>
    <tipoEmision>1</tipoEmision>
    <razonSocial>${xmlEscape(config.razon_social)}</razonSocial>
    ${text(config.nombre_comercial) ? `<nombreComercial>${xmlEscape(config.nombre_comercial)}</nombreComercial>` : ''}
    <ruc>${xmlEscape(config.ruc)}</ruc>
    <claveAcceso>${accessKey}</claveAcceso>
    <codDoc>06</codDoc>
    <estab>${estab}</estab>
    <ptoEmi>${ptoEmi}</ptoEmi>
    <secuencial>${secuencial}</secuencial>
    <dirMatriz>${xmlEscape(config.direccion_matriz)}</dirMatriz>
  </infoTributaria>
  <infoGuiaRemision>
    ${establishmentAddressXml}
    <dirPartida>${xmlEscape(payload.departure_address)}</dirPartida>
    <razonSocialTransportista>${xmlEscape(payload.carrier.name)}</razonSocialTransportista>
    <tipoIdentificacionTransportista>${xmlEscape(payload.carrier.identification_type)}</tipoIdentificacionTransportista>
    <rucTransportista>${xmlEscape(payload.carrier.identification)}</rucTransportista>
    ${obligatedAccountingXml}
    ${specialContributorXml}
    <fechaIniTransporte>${formatSriDate(payload.start_transport_date)}</fechaIniTransporte>
    <fechaFinTransporte>${formatSriDate(payload.end_transport_date)}</fechaFinTransporte>
    <placa>${xmlEscape(payload.carrier.plate)}</placa>
  </infoGuiaRemision>
  <destinatarios>${recipientsXml}</destinatarios>
  ${additionalInfo ? `<infoAdicional>${additionalInfo}</infoAdicional>` : ''}
</guiaRemision>`;
}
