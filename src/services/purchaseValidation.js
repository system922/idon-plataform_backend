function validationError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function validatePurchaseOrderItems(dbQuery, schema, orderType, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw validationError('Se requieren items para la orden');
  }
  if (!['COMMERCIAL', 'MANUFACTURED'].includes(orderType)) {
    throw validationError('order_type debe ser COMMERCIAL o MANUFACTURED');
  }

  for (const item of items) {
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0 ||
        (orderType === 'COMMERCIAL' && !Number.isInteger(quantity)) ||
        (orderType === 'MANUFACTURED' &&
          Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-8)) {
      throw validationError('Cantidad debe ser mayor a 0 y respetar la precisión del tipo de orden');
    }

    if (!item.product_id) {
      throw validationError(`${orderType} requiere product_id`);
    }
    const product = await dbQuery(
      `SELECT id FROM "${schema}".products WHERE id = $1 AND is_active = TRUE`,
      [item.product_id]
    );
    if (!product.rows.length) {
      throw validationError(`Producto ${item.product_id} no encontrado o inactivo`);
    }

    if (orderType === 'MANUFACTURED') {
      if (!item.raw_material_id || !item.recipe_id) {
        throw validationError('MANUFACTURED requiere raw_material_id y recipe_id');
      }
      const requiredQuantity = Number(item.required_quantity ?? quantity);
      if (!Number.isFinite(requiredQuantity) || requiredQuantity <= 0 ||
          Math.abs(requiredQuantity * 1000 - Math.round(requiredQuantity * 1000)) > 1e-8) {
        throw validationError('required_quantity debe ser mayor a 0 y tener hasta tres decimales');
      }
      const ingredient = await dbQuery(
        `SELECT id FROM "${schema}".recipe_ingredients
         WHERE recipe_id = $1 AND raw_material_id = $2`,
        [item.recipe_id, item.raw_material_id]
      );
      if (!ingredient.rows.length) {
        throw validationError(
          `La materia prima ${item.raw_material_id} no pertenece a la receta ${item.recipe_id}`
        );
      }
      const rawMaterial = await dbQuery(
        `SELECT id FROM "${schema}".raw_materials WHERE id = $1 AND is_active = TRUE`,
        [item.raw_material_id]
      );
      if (!rawMaterial.rows.length) {
        throw validationError(`Materia prima ${item.raw_material_id} no encontrada o inactiva`);
      }
    }
  }
}

export async function getActiveCentralWarehouse(dbQuery, schema) {
  const result = await dbQuery(
    `SELECT id FROM "${schema}".warehouses
     WHERE type = 'CENTRAL' AND active = TRUE
     FOR SHARE`
  );
  if (result.rows.length !== 1) {
    const error = validationError(
      'La bodega CENTRAL del negocio no existe o no está activa',
      409
    );
    throw error;
  }
  return result.rows[0].id;
}

export async function findSupplierItemAssignment(
  dbQuery,
  schema,
  orderType,
  orderItemId,
  supplierId
) {
  const itemColumn = orderType === 'COMMERCIAL' ? 'item_comm_id' : 'item_man_id';
  const result = await dbQuery(
    `SELECT id, supplier_id
     FROM "${schema}".purchase_order_item_suppliers
     WHERE ${itemColumn} = $1
     FOR SHARE`,
    [orderItemId]
  );
  return result.rows.find(row => row.supplier_id === supplierId) || null;
}

export function assertReceiptQuantityWithinPending(requestedQuantity, orderedQuantity, receivedQuantity) {
  if (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0) {
    throw validationError('La cantidad recibida debe ser mayor que cero');
  }
  const pendingQuantity = Number(orderedQuantity) - Number(receivedQuantity || 0);
  if (requestedQuantity > pendingQuantity) {
    throw validationError(
      `La cantidad solicitada supera la pendiente (${pendingQuantity})`,
      409
    );
  }
}

export function assertSupplierIsActive(rows, supplierId) {
  if (!rows.length) {
    throw validationError(`Proveedor ${supplierId} no encontrado o inactivo`, 409);
  }
  return rows[0];
}

export function resolvePriorReceiptRequest(priorRequest, purchaseOrderId, payloadHash) {
  if (!priorRequest) {
    throw new Error('No se pudo resolver el resultado de una solicitud duplicada');
  }
  if (priorRequest.purchase_order_id !== purchaseOrderId ||
      priorRequest.payload_hash !== payloadHash) {
    throw validationError('La clave de idempotencia ya se usó con otra solicitud', 409);
  }
  if (!priorRequest.response) {
    throw new Error('La solicitud anterior no tiene una respuesta registrada');
  }
  return priorRequest.response;
}
