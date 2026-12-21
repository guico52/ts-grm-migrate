export default {
  dialect: 'postgres',
  database: { connectionString: process.env.DATABASE_URL },
  models: ['./model.mjs'],
  migrationsDir: './migrations',
};
