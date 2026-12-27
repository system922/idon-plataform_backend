export async function lockOpenWaterCashSession(client, { schema, userId }) {
  const { rows } = await client.query(
    `SELECT crs.id, crs.journey_id, crs.branch_id, crs.emission_point_id
     FROM ${schema}.cash_register_sessions crs
     JOIN ${schema}.branches b ON b.id = crs.branch_id
     JOIN ${schema}.emission_points ep
       ON ep.id = crs.emission_point_id
      AND ep.branch_id = crs.branch_id
     WHERE crs.opened_by = $1
       AND crs.status = 'open'
       AND b.active = TRUE
       AND ep.active = TRUE
     ORDER BY crs.opened_at DESC
     LIMIT 1
     FOR UPDATE OF crs`,
    [userId]
  );
  const session = rows[0];
  if (!session) {
    const error = new Error('Debe abrir caja antes de vender.');
    error.statusCode = 409;
    throw error;
  }
  if (!session.journey_id) {
    const error = new Error('La sesión de caja abierta no tiene una jornada activa. No se puede vender.');
    error.statusCode = 409;
    throw error;
  }

  return {
    cashSessionId: String(session.id),
    journeyId: session.journey_id ? String(session.journey_id) : null,
    branchId: Number(session.branch_id),
    emissionPointId: Number(session.emission_point_id)
  };
}

export function getWaterCommercialStatus(saleMode, payments) {
  const hasImmediatePayment = payments.some(payment => Number(payment.amount) > 0);
  return saleMode === 'credit' && !hasImmediatePayment ? 'draft' : 'paid';
}

export function shouldMarkWaterSaleInventoryProcessed(storageMode, routeId) {
  return storageMode === 'shared_pos' && !routeId;
}
