import * as fiscalConfigService from '../services/fiscalConfigService.js';
import { deleteCache, getCache, setCache } from '../utils/cacheHelper.js';

const FISCAL_CONFIG_CACHE_KEY = 'global:fiscal:config';
const FISCAL_CONFIG_CACHE_TTL_SECONDS = 1800;

export const getFiscalConfig = async (req, res) => {
  try {
    const cachedConfig = await getCache(FISCAL_CONFIG_CACHE_KEY);
    if (cachedConfig !== null) {
      return res.json(cachedConfig.config === null ? {} : { data: cachedConfig.config });
    }

    const cfg = await fiscalConfigService.getFiscalConfig();
    await setCache(
      FISCAL_CONFIG_CACHE_KEY,
      { config: cfg ?? null },
      FISCAL_CONFIG_CACHE_TTL_SECONDS
    );
    res.json({ data: cfg });
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
};

export const updateFiscalConfig = async (req, res) => {
  try {
    const updated = await fiscalConfigService.updateFiscalConfig(req.body);
    await deleteCache(FISCAL_CONFIG_CACHE_KEY);
    res.json({ data: updated, message: 'Configuración fiscal actualizada' });
  } catch (e) {
    res.status(500).json({ message: e.message });
  }
};