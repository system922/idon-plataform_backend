const CONNECTION_ERROR_PATTERN =
  /connection terminated|timeout exceeded when trying to connect|ECONNRESET|ECONNREFUSED|57P01|08006|08003|08000/i;

export function isTransientConnectionError(error) {
  const message = error?.message || '';
  const code = error?.code || '';
  return CONNECTION_ERROR_PATTERN.test(`${message} ${code}`);
}

export async function withConnectionRetry(operation, {
  retries = 2,
  delayMs = 1000,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
} = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientConnectionError(error) || attempt >= retries) throw error;
      await sleep(delayMs * (2 ** attempt));
    }
  }
}
