// controllers/productosController.js
import * as productService from '../services/productosService.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { emitToBusiness } from '../socket.js';
import { invalidateReports } from '../utils/financialCache.js';

const getSchema = (req, res) => {
  if (!req.schema && !req.user?.businessId) {
    res.status(400).json({ error: 'Business context required' });
    return null;
  }
  return req.schema;
};

export const getAll = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const { all, category_id, warehouse_id, branch_id } = req.query;
    const includeInactive = all === '1';
    const parsedWarehouseId = warehouse_id == null ? null : Number(warehouse_id);
    if (warehouse_id != null &&
        (!Number.isSafeInteger(parsedWarehouseId) || parsedWarehouseId <= 0)) {
      return res.status(400).json({ error: 'Bodega inválida' });
    }
    const parsedBranchId = branch_id == null ? null : Number(branch_id);
    if (branch_id != null &&
        (!Number.isSafeInteger(parsedBranchId) || parsedBranchId <= 0)) {
      return res.status(400).json({ error: 'Sucursal inválida' });
    }
    const contextBranchId = Number(req.branchId || req.user?.branchId);
    if (parsedBranchId != null && Number.isSafeInteger(contextBranchId) &&
        contextBranchId > 0 && parsedBranchId !== contextBranchId) {
      return res.status(403).json({ error: 'Sucursal no autorizada' });
    }
    const effectiveBranchId = parsedBranchId ??
      (Number.isSafeInteger(contextBranchId) && contextBranchId > 0
        ? contextBranchId
        : null);
    const products = await productService.getAll(
      schema,
      includeInactive,
      category_id,
      parsedWarehouseId,
      effectiveBranchId
    );

    res.json(products);
  } catch (err) {
    console.error('Error en getAll:', err);
    res.status(500).json({ error: err.message });
  }
};

export const getById = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const product = await productService.getById(schema, req.params.id);
    if (!product) return res.status(404).json({ error: 'Producto no encontrado' });

    console.log('✅ getById - PRODUCTO COMPLETO devuelto:', {
      id: product.id,
      name: product.name,
      product_type: product.product_type,
      is_taxable: product.is_taxable,
      tax_rate: product.tax_rate,
      selling_price: product.selling_price,
    });

    res.json(product);
  } catch (err) {
    console.error('Error en getById:', err);
    res.status(500).json({ error: err.message });
  }
};

export const create = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const { name, nombre, price, precioVenta } = req.body;
    const productName = name || nombre;
    const productPrice = price || precioVenta;

    if (!productName) return res.status(400).json({ error: 'Nombre requerido' });
    if (!productPrice) return res.status(400).json({ error: 'Precio requerido' });

    const product = await productService.create(schema, req.body);
    await invalidateReports(req.businessId);
    emitToBusiness(req.user.businessId, 'data_changed', { entity: 'products', action: 'created' });
    res.status(201).json(product);
  } catch (err) {
    console.error('Error en create:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
};

export const update = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const { id } = req.params;
    
    const existingProduct = await productService.getById(schema, id);
    if (!existingProduct) {
      return res.status(404).json({ error: 'Producto no encontrado' });
    }

    const product = await productService.update(schema, id, req.body);
    await invalidateReports(req.businessId);
    emitToBusiness(req.user.businessId, 'data_changed', { entity: 'products', action: 'updated' });
    res.json(product);
  } catch (err) {
    console.error('Error en update:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
};

// controllers/productosController.js

export const remove = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    // Verificar si el producto existe
    const existingProduct = await productService.getById(schema, req.params.id);
    if (!existingProduct) {
      return res.status(404).json({ error: 'Producto no encontrado' });
    }

    // Eliminar físicamente
    await productService.remove(schema, req.params.id);
    await invalidateReports(req.businessId);
    
    emitToBusiness(req.user.businessId, 'data_changed', { entity: 'products', action: 'deleted' });
    res.json({ success: true, message: 'Producto eliminado exitosamente' });
  } catch (err) {
    console.error('Error en remove:', err);
    res.status(500).json({ error: err.message });
  }
};

export const getNextCode = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const result = await productService.getNextCode(schema, req.query.categoria);
    res.json(result);
  } catch (err) {
    console.error('Error en getNextCode:', err);
    res.status(500).json({ error: err.message });
  }
};

export const getFiscalRates = async (req, res) => {
  try {
    const rates = await productService.getFiscalRates();
    res.json(rates);
  } catch (err) {
    console.error('Error en getFiscalRates:', err);
    res.status(500).json({ error: err.message });
  }
};