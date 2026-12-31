/*
|--------------------------------------------------------------------------
| Environment variables service
|--------------------------------------------------------------------------
|
| The `Env.create` method creates an instance of the Env service. The
| service validates the environment variables and also cast values
| to JavaScript data types.
|
*/

import { Env } from '@adonisjs/core/env'

export default await Env.create(new URL('../', import.meta.url), {
  // Node
  NODE_ENV: Env.schema.enum(['development', 'production', 'test'] as const),
  PORT: Env.schema.number(),
  HOST: Env.schema.string({ format: 'host' }),
  LOG_LEVEL: Env.schema.string(),

  // App
  APP_KEY: Env.schema.secret(),
  APP_URL: Env.schema.string({ format: 'url', tld: false }),
  WEB_APP_URL: Env.schema.string.optional(),

  // Third-Party OAuth / OIDC Providers
  GITHUB_CLIENT_ID: Env.schema.string.optional(),
  GITHUB_CLIENT_SECRET: Env.schema.secret.optional(),

  LOGTO_ENDPOINT: Env.schema.string.optional(),
  LOGTO_APP_ID: Env.schema.string.optional(),
  LOGTO_APP_SECRET: Env.schema.secret.optional(),
  LOGTO_SCOPES: Env.schema.string.optional(),

  // Session
  SESSION_DRIVER: Env.schema.enum(['cookie', 'memory', 'database'] as const),
  SESSION_AGE: Env.schema.string.optional(),
  REMEMBER_ME_TOKEN_AGE: Env.schema.string.optional(),
  REMEMBER_ME_ROTATION_GRACE_SECONDS: Env.schema.number.optional(),

  // Control-Plane Database (PostgreSQL)
  DB_HOST: Env.schema.string({ format: 'host' }),
  DB_PORT: Env.schema.number(),
  DB_USER: Env.schema.string(),
  DB_PASSWORD: Env.schema.string.optional(),
  DB_DATABASE: Env.schema.string(),
  DB_SSL: Env.schema.boolean.optional(),

  // Pluggable Time-Series Telemetry Store
  TELEMETRY_STORE_DRIVER: Env.schema.enum.optional(['postgres', 'doris'] as const),
  TELEMETRY_EMBEDDED_ROLLUP_WORKER: Env.schema.boolean.optional(),
  TELEMETRY_ROLLUP_WORKER_MODE: Env.schema.enum.optional([
    'disabled',
    'embedded',
    'external',
  ] as const),
  TELEMETRY_ROLLUP_WORKER_INTERVAL_MS: Env.schema.number.optional(),
  TELEMETRY_ROLLUP_READS_ENABLED: Env.schema.boolean.optional(),
  TELEMETRY_REALTIME_SEED_PAGE_SIZE: Env.schema.number.optional(),
  TELEMETRY_REALTIME_WS_MAX_BUFFERED_BYTES: Env.schema.number.optional(),

  // Optional Apache Doris Configuration (used when TELEMETRY_STORE_DRIVER=doris)
  DORIS_FE_HTTP_URL: Env.schema.string.optional(),
  DORIS_MYSQL_HOST: Env.schema.string.optional({ format: 'host' }),
  DORIS_MYSQL_PORT: Env.schema.number.optional(),
  DORIS_USER: Env.schema.string.optional(),
  DORIS_PASSWORD: Env.schema.secret.optional(),
  DORIS_DATABASE: Env.schema.string.optional(),

  // CLI Version & Upgrade Metadata
  CLI_PACKAGE_NAME: Env.schema.string.optional(),
  CLI_LATEST_VERSION: Env.schema.string.optional(),
  CLI_MIN_SUPPORTED_VERSION: Env.schema.string.optional(),
  CLI_UPGRADE_COMMAND: Env.schema.string.optional(),
  CLI_RELEASE_NOTES_URL: Env.schema.string.optional(),
  CLI_UPDATE_MESSAGE: Env.schema.string.optional(),

  // CORS
  CORS_ORIGINS: Env.schema.string.optional(),
})
