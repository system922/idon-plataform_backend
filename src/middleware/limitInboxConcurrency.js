const MAX_ACTIVE_PER_USER_BUSINESS = 4;
const activeRequests = new Map();
const activeRequestsByUser = new Map();

export default function limitInboxConcurrency(req, res, next) {
  const userId = req.user?.userId || req.user?.id;
  if (!userId) return next();

  const businessId = req.businessId || req.user?.businessId || 'active';
  const userKey = String(userId);
  const key = `${userKey}:${String(businessId).slice(0, 128)}`;
  const activeCount = activeRequests.get(key) || 0;
  const userActiveCount = activeRequestsByUser.get(userKey) || 0;
  if (
    activeCount >= MAX_ACTIVE_PER_USER_BUSINESS ||
    userActiveCount >= MAX_ACTIVE_PER_USER_BUSINESS * 2
  ) {
    res.set('Retry-After', '1');
    return res.status(429).json({
      success: false,
      code: 'INBOX_REQUEST_LIMIT',
      message: 'Demasiadas solicitudes simultáneas de notificaciones',
    });
  }

  activeRequests.set(key, activeCount + 1);
  activeRequestsByUser.set(userKey, userActiveCount + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;

    const remaining = (activeRequests.get(key) || 1) - 1;
    if (remaining === 0) activeRequests.delete(key);
    else activeRequests.set(key, remaining);

    const remainingForUser = (activeRequestsByUser.get(userKey) || 1) - 1;
    if (remainingForUser === 0) activeRequestsByUser.delete(userKey);
    else activeRequestsByUser.set(userKey, remainingForUser);
  };

  res.once('finish', release);
  res.once('close', release);
  return next();
}
