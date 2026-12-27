export function groupNavigationRows(rows) {
  const modules = new Map();

  for (const row of rows) {
    const moduleKey = String(row.module_id);
    if (!modules.has(moduleKey)) {
      modules.set(moduleKey, {
        id: row.module_id,
        code: row.module_code,
        name: row.module_name,
        icon: row.module_icon,
        icon_code: row.module_icon_code,
        sort_order: row.module_sort_order,
        features: [],
      });
    }

    if (row.feature_id != null) {
      modules.get(moduleKey).features.push({
        id: row.feature_id,
        code: row.feature_code,
        name: row.feature_name,
        description: row.feature_description,
        icon_code: row.feature_icon_code,
      });
    }
  }

  return [...modules.values()];
}

export function hasNavigationFeature(modules, moduleCode, featureCode) {
  return modules.some(module =>
    module.code === moduleCode &&
    module.features.some(feature => feature.code === featureCode)
  );
}

export function coalescePendingRequest(pendingRequests, key, requestFactory) {
  if (pendingRequests.has(key)) {
    return pendingRequests.get(key);
  }

  const request = requestFactory();
  pendingRequests.set(key, request);
  const clearPending = () => {
    if (pendingRequests.get(key) === request) {
      pendingRequests.delete(key);
    }
  };
  request.then(clearPending, clearPending);
  return request;
}
