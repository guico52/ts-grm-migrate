import { readFile } from 'node:fs/promises';
import { migrateOnStart } from 'ts-grm-migrate';

const {
  DATABASE_URL,
  EXPECTED_DATABASE,
  FRAMEWORK = 'express',
  PORT = '3000',
  PLAN = 'review.json.verified.json',
  ACCEPT_RISK,
} = process.env;
if (!['express', 'fastify', 'nest'].includes(FRAMEWORK)) throw Error('Unknown framework');
if (!DATABASE_URL || !EXPECTED_DATABASE) throw Error('Set DATABASE_URL and EXPECTED_DATABASE');
const { plan } = JSON.parse(await readFile(PLAN, 'utf8'));
if (plan.digest !== process.env.APPROVED_PLAN) throw Error('Missing approval for this expansion');
const { applied } = await migrateOnStart({
  requirePlan: PLAN,
  acceptRisk: ACCEPT_RISK,
  lockRetries: 12,
  verifyTarget: async (db) =>
    (await db.query('select current_database() as name')).rows[0]?.name === EXPECTED_DATABASE,
  rolling: {
    expansions: Object.fromEntries(plan.pending.map((f) => [f.id, f.checksum])),
    retired: async () => false,
  },
});
console.log(JSON.stringify({ applied }));
const port = Number(PORT);
if (FRAMEWORK === 'express') {
  const { default: express } = await import('express');
  const app = express();
  app.get('/ready', (_, res) => res.send('ok'));
  app.listen(port, '0.0.0.0');
} else if (FRAMEWORK === 'fastify') {
  const { default: fastify } = await import('fastify');
  const app = fastify();
  app.get('/ready', async () => 'ok');
  await app.listen({ port, host: '0.0.0.0' });
} else if (FRAMEWORK === 'nest') {
  await import('reflect-metadata');
  const { Module, Controller, Get } = await import('@nestjs/common');
  const { NestFactory } = await import('@nestjs/core');
  class Health {
    ready() {
      return 'ok';
    }
  }
  Controller()(Health);
  Get('ready')(
    Health.prototype,
    'ready',
    Object.getOwnPropertyDescriptor(Health.prototype, 'ready'),
  );
  class App {}
  Module({ controllers: [Health] })(App);
  const app = await NestFactory.create(App);
  await app.listen(port, '0.0.0.0');
} else throw Error('Unknown framework');
