import { BaseSchema } from '@adonisjs/lucid/schema'

export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('telemetry_turns', (table) => {
      table.bigInteger('duration_ms').notNullable().alter()
      table.string('duration_source', 16).nullable()
    })
    this.schema.alterTable('telemetry_requests', (table) => {
      table.bigInteger('duration_ms').notNullable().alter()
      table.bigInteger('ttft_ms').nullable().alter()
    })
  }

  async down() {
    // Let the transactional downgrade fail if a timing no longer fits. Never truncate history.
    this.schema.alterTable('telemetry_requests', (table) => {
      table.integer('duration_ms').notNullable().alter()
      table.integer('ttft_ms').nullable().alter()
    })
    this.schema.alterTable('telemetry_turns', (table) => {
      table.integer('duration_ms').notNullable().alter()
      table.dropColumn('duration_source')
    })
  }
}
