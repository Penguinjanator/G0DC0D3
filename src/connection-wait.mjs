// A failed HTTP transport can be retried before the model response enters
// tool dispatch. Never replay a CLI session or route to another provider.
export function connectionDelay(error, elapsed, failures) {
  if (error?.httpStatus || error?.status || error?.retryable === false) return null;
  const disconnected = [error?.code, error?.cause?.code].some(code =>
    /^(?:ECONNREFUSED|ECONNRESET|ENETDOWN|ENETUNREACH|EHOSTDOWN|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ERR_STREAM_PREMATURE_CLOSE)$/.test(code));
  if (!disconnected) return null;
  return Math.max(0, Math.min(1800000 - elapsed, 30000, 1000 * 2 ** Math.min(5, failures)));
}
