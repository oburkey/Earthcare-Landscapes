'use client'

import { useSyncExternalStore } from 'react'
import { getServerSnapshot, getSnapshot, subscribe, type QueueState } from './queue'

export function usePhotoQueue(): QueueState {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
