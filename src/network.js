// Network error formatting (with phase, cause, and query-free host+path) and transient retry helper.
import { redact } from './redact.js';

export const NETWORK_RETRY_MAX = 3;
export const NETWORK_RETRY_BASE_MS = 1_000;

const RETRIABLE_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

function isRetriableCode(code) {
  if (typeof code !== 'string' || !code) return false;
  if (RETRIABLE_CODES.has(code)) return true;
  return code.startsWith('UND_ERR_') && code !== 'UND_ERR_ABORTED';
}

export function urlHostPath(value) {
  if (!value) return '';
  try {
    const parsed = new URL(String(value));
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return '';
  }
}

export function describeFetchError(error, { phase, url, status, secrets = [] } = {}) {
  const hostPath = urlHostPath(url);
  const httpStatus = status ?? (typeof error?.status === 'number' ? error.status : undefined);
  const header = [
    phase || '',
    hostPath ? `(${hostPath})` : '',
    httpStatus != null ? `HTTP ${httpStatus}` : '',
  ].filter(Boolean).join(' ');

  const rawName = typeof error?.name === 'string' ? error.name : '';
  const message = error?.message ?? String(error ?? 'unknown error');
  const errCode = typeof error?.code === 'string' ? error.code : '';
  const includeName = rawName && rawName !== 'Error' && rawName !== 'DriftverkError' && !message.startsWith(`${rawName}:`);
  let detail = includeName ? `${rawName}: ${message}` : message;
  if (errCode && !detail.includes(errCode)) detail += ` [${errCode}]`;

  const cause = error?.cause;
  const causeCode = typeof cause?.code === 'string' ? cause.code : '';
  const causeMessage = typeof cause?.message === 'string' ? cause.message : '';
  const causeParts = [];
  if (causeCode) causeParts.push(causeCode);
  if (causeMessage && causeMessage !== message && causeMessage !== causeCode) causeParts.push(causeMessage);
  if (causeParts.length > 0) detail += ` (cause: ${causeParts.join(': ')})`;

  const full = header ? `${header}: ${detail}` : detail;
  return redact(full, secrets);
}

export function wrapFetchError(error, { phase, url, status } = {}) {
  const wrapped = new Error(describeFetchError(error, { phase, url, status }), { cause: error });
  wrapped.phase = phase;
  wrapped.url = urlHostPath(url);
  if (status != null) wrapped.httpStatus = status;
  return wrapped;
}

export function networkErrorCode(error) {
  let cur = error;
  for (let depth = 0; cur && depth < 4; depth++, cur = cur.cause) {
    if (typeof cur.code === 'string' && cur.code) return cur.code;
  }
  return error?.cause?.name || error?.name || 'network_error';
}

export function isRetriableNetworkError(error) {
  if (!error) return false;
  if (typeof error.status === 'number') return false;

  let sawFetchFailed = false;
  let cur = error;
  for (let depth = 0; cur && depth < 4; depth++, cur = cur.cause) {
    if (typeof cur.status === 'number') return false;
    if (cur.name === 'TimeoutError' || cur.name === 'AbortError') return false;
    if (typeof cur.code === 'string' && cur.code) {
      if (isRetriableCode(cur.code)) return true;
      if (cur.code === 'UND_ERR_ABORTED') return false;
    }
    if (cur.name === 'TypeError' && typeof cur.message === 'string' && cur.message.includes('fetch failed')) {
      sawFetchFailed = true;
    }
  }
  return sawFetchFailed;
}

export async function withNetworkRetry({
  fn, phase, deadline, sleep, now, log, maxRetries = NETWORK_RETRY_MAX, baseDelayMs = NETWORK_RETRY_BASE_MS,
}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= maxRetries || !isRetriableNetworkError(error)) throw error;
      if (deadline !== undefined && now() >= deadline) throw error;
      const delay = baseDelayMs * (2 ** attempt);
      const waitMs = deadline !== undefined ? Math.min(delay, Math.max(0, deadline - now())) : delay;
      if (deadline !== undefined && waitMs <= 0) throw error;
      log.info(`retrying ${phase} after ${networkErrorCode(error)} (attempt ${attempt + 1})`);
      await sleep(waitMs);
    }
  }
}
