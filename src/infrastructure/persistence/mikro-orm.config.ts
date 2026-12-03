import { defineConfig, PostgreSqlDriver } from '@mikro-orm/postgresql';
import { entities } from './entities';

const ormConfig = defineConfig({
  driver: PostgreSqlDriver,
  host: process.env.POSTGRES_HOST ?? 'localhost',
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  dbName: process.env.POSTGRES_DB ?? 'wagering',
  user: process.env.POSTGRES_USER ?? 'wagering',
  password: process.env.POSTGRES_PASSWORD ?? 'wagering',
  entities,
  migrations: {
    path: './dist/infrastructure/persistence/migrations',
    pathTs: './src/infrastructure/persistence/migrations',
  },
});

export default ormConfig;
