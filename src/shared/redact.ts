// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
/**
 * Strips obvious secrets from anything sent to guests. This is a safety net, not a guarantee:
 * it catches known token shapes, private keys, credentials in URLs and secret-looking
 * assignments. The host always sees the original.
 */

export const REDACTED = '[redacted]';

const SECRET_NAME =
  '[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth|dsn|database_url|connection_string)[A-Za-z0-9_.-]*';

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

// scheme://user:password@host
const URL_CREDS = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@/]+)@/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g;
// NAME=value, NAME: value, "name": "value" where the name looks secret.
const ASSIGNMENT = new RegExp(
  `((?:^|[\\s,{("'\`])(?:export\\s+)?["']?${SECRET_NAME}["']?\\s*[:=]\\s*)(\\[redacted\\]|"[^"\\n]*"|'[^'\\n]*'|\`[^\`\\n]*\`|[^\\s,;)}\\]]+)`,
  'gim',
);

export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const re of PATTERNS) out = out.replace(re, REDACTED);
  out = out.replace(URL_CREDS, `$1:${REDACTED}@`);
  out = out.replace(BEARER, `$1 ${REDACTED}`);
  out = out.replace(ASSIGNMENT, (whole: string, lead: string, value: string) => {
    // Leave code that only names a variable, such as `token = getToken()` or `password: string`.
    if (value.includes(REDACTED) || looksLikeCode(value)) return whole;
    return `${lead}${REDACTED}`;
  });
  return out;
}

function looksLikeCode(value: string): boolean {
  if (/^["'`]/.test(value)) return value.length <= 2;
  if (/[(<>]/.test(value)) return true;
  if (
    /^(?:string|number|boolean|null|undefined|true|false|none|str|int|bool|any|unknown)\b/i.test(
      value,
    )
  )
    return true;
  // process.env.X, os.environ, config.token, and other dotted references
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return true;
  return false;
}

const SECRET_LINE = /(?:secret|token|passw|pwd|key|credential|auth|bearer|dsn|:\/\/)/i;

/**
 * For streamed text. Returns the redacted part that is safe to show now, holding back anything a
 * later chunk could turn into a secret: the unfinished last word, an unfinished line that looks
 * like a secret assignment, and an open private key block.
 */
export function redactStream(acc: string): string {
  let cut = acc.search(/\S*$/);
  const lineStart = acc.lastIndexOf('\n') + 1;
  if (SECRET_LINE.test(acc.slice(lineStart))) cut = Math.min(cut, lineStart);
  const begin = acc.lastIndexOf('-----BEGIN');
  if (begin !== -1 && !/-----END [A-Z ]*-----/.test(acc.slice(begin))) cut = Math.min(cut, begin);
  return redact(acc.slice(0, cut));
}

const SENSITIVE_PATH =
  /(?:^|[\\/\s"'=])(?:\.env(?:\.[\w.-]+)?|[\w.-]*\.pem|[\w.-]*\.key|[\w.-]*\.pfx|[\w.-]*\.p12|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pgpass|\.git-credentials|credentials(?:\.\w+)?|secrets?(?:\.\w+)?|\.aws[\\/][\w.-]+|\.ssh[\\/][\w.-]+|\.credentials\.json)(?=$|[\s"'`;|&>)])/i;

/** True when a path or shell command touches a file that usually holds secrets. */
export function touchesSensitiveFile(text: string): boolean {
  return SENSITIVE_PATH.test(text) && !/\.env\.(?:example|sample|template)\b/i.test(text);
}
