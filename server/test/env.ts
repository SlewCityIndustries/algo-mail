import { generateKeyPairSync } from 'node:crypto';
// Imported first by every test: config.ts reads the environment when it loads.
Object.assign(process.env, {
  MAIL_DOMAIN: 'example.com', PUBLIC_URL: 'https://mail.example.com', APP_SECRET: 'x'.repeat(64),
  DB_HOST: process.env.DB_HOST ?? '127.0.0.1', DB_PASSWORD: process.env.DB_PASSWORD ?? 'test', LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
});
export const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    dns: `v=DKIM1; k=rsa; p=${(publicKey.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64')}`,
  };
};
