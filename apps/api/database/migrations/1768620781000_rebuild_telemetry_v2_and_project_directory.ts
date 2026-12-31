import { BaseSchema } from '@adonisjs/lucid/schema'

const ROLLUP_TABLES = [
  'telemetry_turn_model_rollup_1d',
  'telemetry_turn_model_rollup_1h',
  'telemetry_request_rollup_1d',
  'telemetry_request_rollup_1h',
  'telemetry_turn_rollup_1d',
  'telemetry_turn_rollup_1h',
] as const

/**
 * V2 identity reset. All historical telemetry is disposable test data, so this migration
 * truncates the telemetry plane by dropping and recreating its fact, rollup and queue tables.
 * Control-plane users, organizations, devices, identities and model pricing are untouched.
 */
export default class extends BaseSchema {
  async up() {
    for (const tableName of ROLLUP_TABLES) this.schema.dropTableIfExists(tableName)
    this.schema.dropTableIfExists('telemetry_user_watermarks')
    this.schema.dropTableIfExists('telemetry_dirty_buckets')
    this.schema.dropTableIfExists('telemetry_requests')
    this.schema.dropTableIfExists('telemetry_turns')

    this.schema.createTable('telemetry_turns', (table) => {
      table.timestamp('occurred_at', { useTz: true }).notNullable()
      table.timestamp('ingested_at', { useTz: true }).notNullable()
      table.uuid('device_id').notNullable()
      table.integer('owner_user_id').notNullable()
      table.uuid('session_id').notNullable()
      table.uuid('turn_id').notNullable()
      table.uuid('parent_turn_id').nullable()
      table.uuid('project_id').nullable()
      table.string('harness', 64).notNullable()
      table.string('harness_version', 64).nullable()
      table.string('status', 32).notNullable()
      table.timestamp('started_at', { useTz: true }).nullable()
      table.timestamp('ended_at', { useTz: true }).notNullable()
      table.bigInteger('duration_ms').notNullable()
      table.string('duration_source', 16).nullable()
      table.integer('request_count').notNullable()
      table.integer('error_request_count').notNullable()
      table.bigInteger('input_tokens').notNullable()
      table.bigInteger('output_tokens').notNullable()
      table.bigInteger('cache_read_tokens').notNullable()
      table.bigInteger('cache_write_tokens').notNullable()
      table.jsonb('cache_write_by_ttl').notNullable().defaultTo('{}')
      table.bigInteger('reasoning_tokens').notNullable()
      table.bigInteger('total_tokens').notNullable()
      table.bigInteger('cost_nano_usd').notNullable()
      table.bigInteger('cache_savings_nano_usd').notNullable()
      table.jsonb('tags').nullable()

      table.unique(['device_id', 'session_id', 'turn_id'], {
        indexName: 'telemetry_turns_idempotency_unique',
      })
      table.index(['owner_user_id', 'occurred_at'], 'telemetry_turns_owner_occurred_idx')
      table.index(['device_id', 'occurred_at'], 'telemetry_turns_device_occurred_idx')
      table.index(
        ['owner_user_id', 'project_id', 'occurred_at'],
        'telemetry_turns_owner_project_occurred_idx'
      )
    })

    this.schema.createTable('telemetry_requests', (table) => {
      table.timestamp('occurred_at', { useTz: true }).notNullable()
      table.timestamp('ingested_at', { useTz: true }).notNullable()
      table.uuid('device_id').notNullable()
      table.integer('owner_user_id').notNullable()
      table.uuid('session_id').notNullable()
      table.uuid('turn_id').notNullable()
      table.uuid('request_id').notNullable()
      table.uuid('project_id').nullable()
      table.integer('sequence').notNullable()
      table.string('harness', 64).notNullable()
      table.string('harness_version', 64).nullable()
      table.string('provider', 64).nullable()
      table.string('model', 128).notNullable()
      table.string('request_type', 32).notNullable()
      table.string('subagent_role', 64).nullable()
      table.string('reasoning_effort', 32).nullable()
      table.string('status', 32).notNullable()
      table.string('error_code', 64).nullable()
      table.integer('http_status').nullable()
      table.string('stop_reason', 32).nullable()
      table.boolean('streaming').nullable()
      table.timestamp('started_at', { useTz: true }).nullable()
      table.bigInteger('ttft_ms').nullable()
      table.bigInteger('duration_ms').notNullable()
      table.bigInteger('input_tokens').notNullable()
      table.bigInteger('output_tokens').notNullable()
      table.bigInteger('cache_read_tokens').notNullable()
      table.bigInteger('cache_write_tokens').notNullable()
      table.jsonb('cache_write_by_ttl').notNullable().defaultTo('{}')
      table.bigInteger('reasoning_tokens').notNullable()
      table.bigInteger('total_tokens').notNullable()
      table.bigInteger('cost_nano_usd').notNullable()
      table.bigInteger('cache_savings_nano_usd').notNullable()
      table.jsonb('tags').nullable()

      table.unique(['device_id', 'request_id'], {
        indexName: 'telemetry_requests_idempotency_unique',
      })
      table.index(['owner_user_id', 'occurred_at'], 'telemetry_requests_owner_occurred_idx')
      table.index(['occurred_at'], 'telemetry_requests_recent_idx')
      table.index(['device_id', 'session_id', 'turn_id'], 'telemetry_requests_turn_idx')
      table.index(['device_id', 'occurred_at'], 'telemetry_requests_device_occurred_idx')
      table.index(
        ['owner_user_id', 'project_id', 'occurred_at'],
        'telemetry_requests_owner_project_occurred_idx'
      )
    })

    this.schema.createTable('telemetry_project_directory', (table) => {
      table.integer('owner_user_id').notNullable()
      table.uuid('project_id').notNullable()
      table.string('alias', 512).nullable()
      table.string('masked_label', 128).nullable()
      table.bigInteger('label_revision').notNullable().defaultTo(-1)
      table.bigInteger('alias_version').notNullable().defaultTo(0)
      table.timestamp('updated_at', { useTz: true }).notNullable()
      table.primary(['owner_user_id', 'project_id'], {
        constraintName: 'telemetry_project_directory_pkey',
      })
      table.foreign('owner_user_id').references('users.id').onDelete('CASCADE')
      table.index(['owner_user_id', 'updated_at'], 'telemetry_project_directory_owner_updated_idx')
    })

    this.schema.createTable('telemetry_project_devices', (table) => {
      table.integer('owner_user_id').notNullable()
      table.uuid('project_id').notNullable()
      table.uuid('device_id').notNullable().references('devices.id').onDelete('CASCADE')
      table.primary(['owner_user_id', 'project_id', 'device_id'])
      table.index(['device_id'])
      table
        .foreign(['owner_user_id', 'project_id'])
        .references(['owner_user_id', 'project_id'])
        .inTable('telemetry_project_directory')
        .onDelete('CASCADE')
    })

    this.schema.createTable('telemetry_dirty_buckets', (table) => {
      table.integer('owner_user_id').notNullable()
      table.timestamp('bucket_start', { useTz: true }).notNullable()
      table.timestamp('first_dirty_at', { useTz: true }).notNullable()
      table.timestamp('last_dirty_at', { useTz: true }).notNullable()
      table.bigInteger('revision').notNullable().defaultTo(1)
      table.primary(['owner_user_id', 'bucket_start'], {
        constraintName: 'telemetry_dirty_buckets_pkey',
      })
      table.index(['last_dirty_at', 'bucket_start'], 'telemetry_dirty_buckets_schedule_idx')
    })

    this.schema.createTable('telemetry_user_watermarks', (table) => {
      table.integer('owner_user_id').notNullable()
      table.bigInteger('rollup_revision').notNullable().defaultTo(1)
      table.timestamp('updated_at', { useTz: true }).notNullable()
      table.primary(['owner_user_id'], { constraintName: 'telemetry_user_watermarks_pkey' })
    })

    for (const suffix of ['1h', '1d'] as const) {
      const tableName = `telemetry_turn_rollup_${suffix}`
      this.schema.createTable(tableName, (table) => {
        table.timestamp('bucket_start', { useTz: true }).notNullable()
        table.integer('owner_user_id').notNullable()
        table.uuid('device_id').notNullable()
        table.boolean('has_project').notNullable()
        table.uuid('project_id_norm').notNullable()
        table.string('harness', 64).notNullable()
        table.string('status', 32).notNullable()
        table.bigInteger('turn_count').notNullable()
        table.bigInteger('request_count').notNullable()
        table.bigInteger('error_request_count').notNullable()
        table.bigInteger('input_tokens').notNullable()
        table.bigInteger('output_tokens').notNullable()
        table.bigInteger('cache_read_tokens').notNullable()
        table.bigInteger('cache_write_tokens').notNullable()
        table.bigInteger('reasoning_tokens').notNullable()
        table.bigInteger('total_tokens').notNullable()
        table.bigInteger('cost_nano_usd').notNullable()
        table.bigInteger('cache_savings_nano_usd').notNullable()
        table.bigInteger('valid_turn_duration_count').notNullable()
        table.bigInteger('raw_turn_duration_sum_ms').notNullable()
        table.bigInteger('capped_30m_turn_duration_sum_ms').notNullable()
        table.primary(
          [
            'owner_user_id',
            'bucket_start',
            'device_id',
            'has_project',
            'project_id_norm',
            'harness',
            'status',
          ],
          { constraintName: `${tableName}_pkey` }
        )
        table.index(['bucket_start'], `${tableName}_bucket_idx`)
      })
    }

    for (const suffix of ['1h', '1d'] as const) {
      const tableName = `telemetry_request_rollup_${suffix}`
      this.schema.createTable(tableName, (table) => {
        table.timestamp('bucket_start', { useTz: true }).notNullable()
        table.integer('owner_user_id').notNullable()
        table.uuid('device_id').notNullable()
        table.string('harness', 64).notNullable()
        table.string('provider_norm', 64).notNullable()
        table.string('model', 128).notNullable()
        table.string('request_type', 32).notNullable()
        table.string('reasoning_effort_norm', 32).notNullable()
        table.string('status', 32).notNullable()
        table.bigInteger('request_count').notNullable()
        table.bigInteger('error_count').notNullable()
        table.bigInteger('turn_count').notNullable()
        table.bigInteger('input_tokens').notNullable()
        table.bigInteger('output_tokens').notNullable()
        table.bigInteger('cache_read_tokens').notNullable()
        table.bigInteger('cache_write_tokens').notNullable()
        table.bigInteger('reasoning_tokens').notNullable()
        table.bigInteger('total_tokens').notNullable()
        table.bigInteger('cost_nano_usd').notNullable()
        table.bigInteger('cache_savings_nano_usd').notNullable()
        table.bigInteger('valid_duration_count').notNullable()
        table.bigInteger('valid_duration_sum_ms').notNullable()
        table.bigInteger('valid_ttft_count').notNullable()
        table.bigInteger('valid_ttft_sum_ms').notNullable()
        table.bigInteger('speed_output_tokens_sum').notNullable()
        table.bigInteger('speed_duration_sum_ms').notNullable()
        table.primary(
          [
            'owner_user_id',
            'bucket_start',
            'device_id',
            'harness',
            'provider_norm',
            'model',
            'request_type',
            'reasoning_effort_norm',
            'status',
          ],
          { constraintName: `${tableName}_pkey` }
        )
        table.index(['bucket_start'], `${tableName}_bucket_idx`)
      })
    }

    for (const suffix of ['1h', '1d'] as const) {
      const tableName = `telemetry_turn_model_rollup_${suffix}`
      this.schema.createTable(tableName, (table) => {
        table.timestamp('bucket_start', { useTz: true }).notNullable()
        table.integer('owner_user_id').notNullable()
        table.string('dim_kind', 24).notNullable()
        table.string('harness', 64).notNullable()
        table.string('dim_key', 128).notNullable()
        table.string('secondary_key', 128).notNullable().defaultTo('')
        table.bigInteger('turn_count').notNullable()
        table.bigInteger('valid_turn_duration_count').notNullable()
        table.bigInteger('raw_turn_duration_sum_ms').notNullable()
        table.bigInteger('capped_30m_turn_duration_sum_ms').notNullable()
        table.primary(
          ['owner_user_id', 'bucket_start', 'dim_kind', 'harness', 'dim_key', 'secondary_key'],
          { constraintName: `${tableName}_pkey` }
        )
        table.index(['bucket_start'], `${tableName}_bucket_idx`)
      })
    }
  }

  async down() {
    throw new Error(
      'Telemetry V2 reset is irreversible. Legacy telemetry is intentionally not restored.'
    )
  }
}
