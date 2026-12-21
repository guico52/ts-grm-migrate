export default {
  dialect: 'sqlite',
  database: { file: 'team.sqlite' },
  models: ['./model.mjs'],
  migrationsDir: './migrations',
};
