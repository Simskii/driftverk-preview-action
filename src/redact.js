// Redacts secrets, URLs, tokens and control characters, and caps the length.
export function redact(value, secrets = []) {
  let text = String(value);
  for (const secret of secrets) {
    if (secret?.trim()) text = text.replaceAll(secret.trim(), '[redacted]');
  }
  return text.replace(/https?:\/\/[^\s<>"'`]+/gi, '[redacted URL]')
    .replace(/\b(?:github_pat_|gh[pousr]_|dvk_live_)[A-Za-z0-9_.-]+/g, '[redacted]')
    .replace(/Bearer\s+[^\s,"']+/gi, 'Bearer [redacted]')
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .slice(0, 240);
}
