/**
 * `keepPreviousData` scoped to one account. Observers outlive a cache clear, so the
 * previous result is reused only while its query key carries the current user ID.
 */
export function keepPreviousWithinAccount(userId: () => number | null | undefined) {
  return <T>(
    previous: T | undefined,
    previousQuery: { queryKey: readonly unknown[] } | undefined
  ): T | undefined => {
    const id = userId()
    return typeof id === 'number' && previousQuery?.queryKey.includes(id) ? previous : undefined
  }
}
