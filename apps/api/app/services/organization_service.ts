import { randomBytes } from 'node:crypto'
import { inject } from '@adonisjs/core'
import emitter from '@adonisjs/core/services/emitter'
import type {
  CreateOrganizationRequest,
  CreateOrganizationResponse,
  LeaveOrganizationResponse,
  OrganizationDetailResponse,
  OrganizationListResponse,
  OrganizationMemberRoleUpdate,
  RemoveOrganizationMemberResponse,
  TransferOrganizationOwnershipResponse,
  UpdateOrganizationMemberRoleResponse,
} from '@toktaken/shared'
import {
  OrganizationInvalidTransferException,
  OrganizationMemberNotFoundException,
  OrganizationNotFoundException,
  OrganizationOwnerCannotLeaveException,
  OrganizationRoleForbiddenException,
  OrganizationSlugTakenException,
} from '#exceptions/organization_exception'
import OrganizationRepository from '#repositories/organization_repository'

const MAX_SLUG_BASE_LENGTH = 38
const MAX_SLUG_GENERATION_ATTEMPTS = 8

declare module '@adonisjs/core/types' {
  interface EventsList {
    'organization:memberRemoved': { organizationId: number; userId: number }
  }
}

@inject()
export default class OrganizationService {
  constructor(private readonly organizationRepository: OrganizationRepository) {}

  async listOrganizations(userId: number): Promise<OrganizationListResponse> {
    const organizations = await this.organizationRepository.listDetailedForUser(userId)
    return { organizations }
  }

  async createOrganization(
    userId: number,
    payload: CreateOrganizationRequest
  ): Promise<CreateOrganizationResponse> {
    const name = payload.name.trim()
    const explicitSlug = payload.slug?.trim().toLowerCase()
    const slug = explicitSlug
      ? await this.ensureExplicitSlugAvailable(explicitSlug)
      : await this.generateUniqueSlug(name)

    try {
      const organization = await this.organizationRepository.createWithOwner({
        name,
        slug,
        createdByUserId: userId,
      })

      return { organization }
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new OrganizationSlugTakenException(slug)
      }
      throw error
    }
  }

  async getOrganizationDetail(
    userId: number,
    organizationId: number
  ): Promise<OrganizationDetailResponse> {
    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      userId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const members = await this.organizationRepository.listMembers(organizationId)
    return {
      organization,
      members,
    }
  }

  async updateMemberRole(
    actorUserId: number,
    organizationId: number,
    targetUserId: number,
    role: OrganizationMemberRoleUpdate
  ): Promise<UpdateOrganizationMemberRoleResponse> {
    const actorMembership = await this.organizationRepository.findMembership(
      organizationId,
      actorUserId
    )
    if (!actorMembership) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const targetMembership = await this.organizationRepository.findMembership(
      organizationId,
      targetUserId
    )
    if (!targetMembership) {
      throw new OrganizationMemberNotFoundException(organizationId, targetUserId)
    }

    if (targetUserId === actorUserId) {
      throw new OrganizationRoleForbiddenException('You cannot change your own organization role.')
    }

    const actorRole = this.organizationRepository.normalizeRole(actorMembership.role)
    const targetRole = this.organizationRepository.normalizeRole(targetMembership.role)

    if (targetRole === 'owner') {
      throw new OrganizationRoleForbiddenException(
        'Cannot change the role of the organization owner.'
      )
    }

    if (actorRole === 'owner') {
      // Owners can set any non-owner member to admin or member.
    } else if (actorRole === 'admin') {
      if (targetRole === 'admin') {
        throw new OrganizationRoleForbiddenException(
          'Admins cannot modify or demote another admin.'
        )
      }
      if (role !== 'admin') {
        throw new OrganizationRoleForbiddenException('Admins can only promote members to admin.')
      }
    } else {
      throw new OrganizationRoleForbiddenException(
        'Only organization owners and admins can manage member roles.'
      )
    }

    const member = await this.organizationRepository.updateMemberRole(
      organizationId,
      targetUserId,
      role
    )
    if (!member) {
      throw new OrganizationMemberNotFoundException(organizationId, targetUserId)
    }

    return { member }
  }

  async removeMember(
    actorUserId: number,
    organizationId: number,
    targetUserId: number
  ): Promise<RemoveOrganizationMemberResponse> {
    const actorMembership = await this.organizationRepository.findMembership(
      organizationId,
      actorUserId
    )
    if (!actorMembership) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const targetMembership = await this.organizationRepository.findMembership(
      organizationId,
      targetUserId
    )
    if (!targetMembership) {
      throw new OrganizationMemberNotFoundException(organizationId, targetUserId)
    }

    if (targetUserId === actorUserId) {
      throw new OrganizationRoleForbiddenException(
        'Use the leave endpoint to leave an organization.'
      )
    }

    const actorRole = this.organizationRepository.normalizeRole(actorMembership.role)
    const targetRole = this.organizationRepository.normalizeRole(targetMembership.role)

    if (targetRole === 'owner') {
      throw new OrganizationRoleForbiddenException('Cannot remove the organization owner.')
    }

    if (actorRole === 'owner') {
      // Owners can remove any non-owner member.
    } else if (actorRole === 'admin') {
      if (targetRole === 'admin') {
        throw new OrganizationRoleForbiddenException('Admins cannot remove another admin.')
      }
    } else {
      throw new OrganizationRoleForbiddenException(
        'Only organization owners and admins can remove members.'
      )
    }

    await this.organizationRepository.removeMember(organizationId, targetUserId)
    await emitter.emit('organization:memberRemoved', { organizationId, userId: targetUserId })

    return {
      organizationId,
      removedUserId: targetUserId,
    }
  }

  async transferOwnership(
    actorUserId: number,
    organizationId: number,
    targetUserId: number
  ): Promise<TransferOrganizationOwnershipResponse> {
    const actorMembership = await this.organizationRepository.findMembership(
      organizationId,
      actorUserId
    )
    if (!actorMembership) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const actorRole = this.organizationRepository.normalizeRole(actorMembership.role)
    if (actorRole !== 'owner') {
      throw new OrganizationRoleForbiddenException(
        'Only the organization owner can transfer ownership.'
      )
    }

    if (targetUserId === actorUserId) {
      throw new OrganizationInvalidTransferException()
    }

    const targetMembership = await this.organizationRepository.findMembership(
      organizationId,
      targetUserId
    )
    if (!targetMembership) {
      throw new OrganizationMemberNotFoundException(organizationId, targetUserId)
    }

    await this.organizationRepository.transferOwnership(organizationId, actorUserId, targetUserId)

    const organization = await this.organizationRepository.getListItemForUser(
      organizationId,
      actorUserId
    )
    if (!organization) {
      throw new OrganizationNotFoundException(organizationId)
    }

    return {
      organization,
      previousOwnerUserId: actorUserId,
      newOwnerUserId: targetUserId,
    }
  }

  async leaveOrganization(
    actorUserId: number,
    organizationId: number
  ): Promise<LeaveOrganizationResponse> {
    const membership = await this.organizationRepository.findMembership(organizationId, actorUserId)
    if (!membership) {
      throw new OrganizationNotFoundException(organizationId)
    }

    const role = this.organizationRepository.normalizeRole(membership.role)
    if (role === 'owner') {
      throw new OrganizationOwnerCannotLeaveException(organizationId)
    }

    await this.organizationRepository.removeMember(organizationId, actorUserId)
    await emitter.emit('organization:memberRemoved', { organizationId, userId: actorUserId })

    return {
      organizationId,
      left: true,
    }
  }

  private async ensureExplicitSlugAvailable(slug: string): Promise<string> {
    const existing = await this.organizationRepository.findBySlug(slug)
    if (existing) {
      throw new OrganizationSlugTakenException(slug)
    }

    return slug
  }

  private async generateUniqueSlug(name: string): Promise<string> {
    const base = slugifyAscii(name)

    if (base.length >= 2) {
      const existing = await this.organizationRepository.findBySlug(base)
      if (!existing) {
        return base
      }
    }

    const prefix = base.length >= 2 ? base : 'org'
    for (let attempt = 0; attempt < MAX_SLUG_GENERATION_ATTEMPTS; attempt++) {
      const candidate = `${prefix}-${randomHex(6)}`
      const existing = await this.organizationRepository.findBySlug(candidate)
      if (!existing) {
        return candidate
      }
    }

    return `org-${randomHex(10)}`
  }
}

function slugifyAscii(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_BASE_LENGTH)
    .replace(/-+$/g, '')
}

function randomHex(length: number): string {
  return randomBytes(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length)
}

function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  )
}
