export function quoteTenantSchema(schemaName) {
  if (
    typeof schemaName !== 'string' ||
    !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(schemaName)
  ) {
    return null;
  }

  return `"${schemaName}"`;
}
