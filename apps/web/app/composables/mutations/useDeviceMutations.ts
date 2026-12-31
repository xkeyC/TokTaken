import type { CreateDeviceRequest, UpdateDeviceRequest } from '@toktaken/shared'
import { useMutation, useQueryClient } from '@tanstack/vue-query'
import { queryKeys } from '~/lib/query-keys'
import { deviceService } from '~/services/device.service'

export function useCreateDeviceMutation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (payload: CreateDeviceRequest) => deviceService.createDevice(payload),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.devices.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all }),
      ])
    },
  })
}

export function useUpdateDeviceMutation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (input: { id: string; payload: UpdateDeviceRequest }) =>
      deviceService.updateDevice(input.id, input.payload),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.devices.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all }),
      ])
    },
  })
}

export function useRotateDeviceKeyMutation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => deviceService.rotateDeviceKey(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.devices.all })
    },
  })
}

export function useRevokeDeviceMutation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => deviceService.revokeDevice(id),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.devices.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all }),
      ])
    },
  })
}

export function useDeleteDeviceMutation() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => deviceService.deleteDevice(id),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.devices.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.analytics.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
      ])
    },
  })
}
