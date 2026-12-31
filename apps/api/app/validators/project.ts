import vine from '@vinejs/vine'
import { identityVersion, isMaskedLabel, isLabelRevision } from '@toktaken/shared'
import { strictObject, wireId } from '#validators/telemetry'

const revision = () =>
  vine.number({ strict: true }).use(
    vine.createRule((value, _, field) => {
      if (!isLabelRevision(value)) field.report('Invalid version', 'revision', field)
    })()
  )
export const labelsValidator = vine.create(
  strictObject({
    identityVersion: vine.literal(identityVersion),
    labels: vine
      .array(
        strictObject({
          projectId: wireId(),
          maskedLabel: vine
            .string()
            .use(
              vine.createRule((value, _, field) => {
                if (!isMaskedLabel(value)) field.report('Invalid label', 'maskedLabel', field)
              })()
            )
            .nullable(),
          labelRevision: revision(),
        })
      )
      .minLength(1)
      .maxLength(200),
  })
)
export const listProjectsValidator = vine.create(
  strictObject({
    page: vine.number().withoutDecimals().min(1).max(1000000).optional(),
    pageSize: vine.number().withoutDecimals().min(1).max(100).optional(),
    search: vine.string().trim().maxLength(512).optional(),
  })
)
export const projectParamsValidator = vine.create({ projectId: wireId() })
export const patchProjectValidator = vine.create(
  strictObject({
    alias: vine.string().nullable(),
    aliasVersion: revision(),
  })
)
