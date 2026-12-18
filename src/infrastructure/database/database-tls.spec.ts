import { rootCertificates } from 'node:tls';
import postgres from 'postgres';
import { databaseTlsOptions } from '../../shared/config/database-tls.config';

describe('database TLS', () => {
  it('leaves local connection options alone when unset', () => {
    expect(databaseTlsOptions('')).toEqual({});
  });

  it('rejects invalid configuration without disclosing the value', () => {
    expect(() => databaseTlsOptions('synthetic-invalid')).toThrow(
      /^DATABASE_TLS_CA must be a PEM-encoded CA certificate\.$/,
    );
  });

  it('requires certificate verification even if the URL previously disabled TLS', async () => {
    const ca = rootCertificates[0];
    const options = databaseTlsOptions(ca.replaceAll('\n', '\\n'));
    const client = postgres(
      'postgresql://test@localhost/test?sslmode=disable',
      options,
    );
    try {
      expect(client.options.ssl).toMatchObject({
        rejectUnauthorized: true,
      });
      expect(options.ssl?.ca).toContain(ca.trim());
    } finally {
      await client.end();
    }
  });
});
