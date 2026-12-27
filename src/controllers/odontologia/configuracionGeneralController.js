// src/controllers/odontologia/configuracionGeneralController.js
import * as configService from '../../services/odontologia/configuracionGeneralService.js';
import {
  deleteCache,
  getCache,
  setCache,
} from '../../utils/cacheHelper.js';

const ODONTO_CONFIG_CACHE_TTL_SECONDS = 3600;

const odontoConfigCacheKey = businessId => `tenant:${businessId}:odonto:config`;
const odontoHorarioCacheKey = businessId => `tenant:${businessId}:odonto:horario`;

async function invalidateOdontoConfig(businessId) {
  if (!businessId) return;
  await Promise.all([
    deleteCache(odontoConfigCacheKey(businessId)),
    deleteCache(odontoHorarioCacheKey(businessId)),
  ]);
}

const getSchema = (req, res) => {
  const schema = req.schema || req.schemaName || req.user?.schemaName;
  if (!schema) {
    res.status(400).json({ success: false, error: 'Business context required' });
    return null;
  }
  return schema;
};

// ============================================================
// OBTENER HORARIO DE ATENCIÓN (SOLO INICIO Y FIN)
// ============================================================
export const getHorarioAtencion = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const businessId = req.businessId;
    const cacheKey = businessId ? odontoHorarioCacheKey(businessId) : null;
    if (cacheKey) {
      const cachedResponse = await getCache(cacheKey);
      if (cachedResponse !== null) {
        return res.json(cachedResponse);
      }
    }

    const config = await configService.getConfig(schema);
    
    // Si no existe configuración, devolver valores por defecto
    if (!config) {
      const response = {
        success: true, 
        data: {
          inicio: 8,
          fin: 18,
          duracion_turno: 30,
          existe: false
        }
      };
      if (cacheKey) {
        await setCache(cacheKey, response, ODONTO_CONFIG_CACHE_TTL_SECONDS);
      }
      return res.json(response);
    }
    
    const response = {
      success: true, 
      data: {
        inicio: config.intervalo_inicio || 8,
        fin: config.intervalo_fin || 18,
        duracion_turno: config.duracion_turno || 30,
        existe: true
      }
    };
    if (cacheKey) {
      await setCache(cacheKey, response, ODONTO_CONFIG_CACHE_TTL_SECONDS);
    }
    res.json(response);
  } catch (err) {
    console.error('Error en getHorarioAtencion:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// ============================================================
// OBTENER CONFIGURACIÓN
// ============================================================
export const getConfig = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const businessId = req.businessId;
    const cacheKey = businessId ? odontoConfigCacheKey(businessId) : null;
    if (cacheKey) {
      const cachedResponse = await getCache(cacheKey);
      if (cachedResponse !== null) {
        return res.json(cachedResponse);
      }
    }

    const config = await configService.getConfig(schema);
    
    // Si no existe, devolver null
    if (!config) {
      const response = {
        success: true, 
        data: null,
        message: 'No hay configuración configurada' 
      };
      if (cacheKey) {
        await setCache(cacheKey, response, ODONTO_CONFIG_CACHE_TTL_SECONDS);
      }
      return res.json(response);
    }
    
    const response = { success: true, data: config };
    if (cacheKey) {
      await setCache(cacheKey, response, ODONTO_CONFIG_CACHE_TTL_SECONDS);
    }
    res.json(response);
  } catch (err) {
    console.error('Error en getConfig:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// ============================================================
// CREAR CONFIGURACIÓN
// ============================================================
export const createConfig = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const config = await configService.createConfig(schema, req.body);
    await invalidateOdontoConfig(req.businessId);
    res.status(201).json({ 
      success: true, 
      data: config, 
      message: 'Configuración creada exitosamente' 
    });
  } catch (err) {
    console.error('Error en createConfig:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// ============================================================
// ACTUALIZAR CONFIGURACIÓN
// ============================================================
export const updateConfig = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const config = await configService.updateConfig(schema, req.body);
    await invalidateOdontoConfig(req.businessId);
    res.json({ success: true, data: config, message: 'Configuración actualizada exitosamente' });
  } catch (err) {
    console.error('Error en updateConfig:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// ============================================================
// REINICIAR CONFIGURACIÓN
// ============================================================
export const resetConfig = async (req, res) => {
  try {
    const schema = getSchema(req, res);
    if (!schema) return;

    const config = await configService.resetConfig(schema);
    await invalidateOdontoConfig(req.businessId);
    res.json({ success: true, data: config, message: 'Configuración reiniciada a valores por defecto' });
  } catch (err) {
    console.error('Error en resetConfig:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};