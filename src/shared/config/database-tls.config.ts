import { X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';

/** Railway accepts a PEM as multiple lines or with escaped line breaks. */
export function databaseTlsOptions(value = process.env.DATABASE_TLS_CA) {
  if (value === undefined || value === '') return {};
  const ca = value.replace(/\\n/g, '\n').trim();
  try {
    if (!new X509Certificate(ca).ca) throw new Error();
  } catch {
    throw new Error('DATABASE_TLS_CA must be a PEM-encoded CA certificate.');
  }
  // postgres.js supplies the server name from the connection URL. Keep
  // system trust for the pooler when migrations use a different endpoint.
  return { ssl: { ca: [...rootCertificates, ca], rejectUnauthorized: true } };
}
