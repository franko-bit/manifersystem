import type { Product, UserProfile } from './workspace'

export type StockEvent = {
  eventId: string
  productId: string
  change: number
  timestamp: number
  userId: string
  reason: string
}

export type StockEventStatus = 'pending' | 'synced' | 'needs_review' | 'blocked'

export type QueuedStockEvent = StockEvent & {
  status: StockEventStatus
  message?: string
}

export type OfflineAllocation = {
  productId: string
  userId: string
  limitType: 'fixed' | 'percentage'
  limitValue: number
  allowance: number
  used: number
}

export type OfflineConflict = {
  eventId: string
  productId: string
  productName: string
  userId: string
  userName: string
  change: number
  balanceAfter: number
  reason: string
  reviewed: boolean
  reviewNote?: string
}

export type OfflineAllocationAudit = {
  id: string
  productId: string
  userId: string
  updatedBy: string
  limitType: 'fixed' | 'percentage'
  limitValue: number
  allowance: number
  previousAllowance: number
  updatedAt: number
}

export type OfflineSnapshot = {
  syncedAt: number
  offlineAllowancePercent: number
  products: Product[]
  allocations: OfflineAllocation[]
  team: Pick<UserProfile, 'id' | 'fullName' | 'role'>[]
  conflicts: OfflineConflict[]
  allocationHistory?: OfflineAllocationAudit[]
}

type CachedWorkspace = {
  userId: string
  profile: UserProfile
  products: Product[]
  savedAt: number
}

type StoredCachedWorkspace = Omit<CachedWorkspace, 'profile'> & {
  profile: Omit<UserProfile, 'role'> & { role: UserProfile['role'] | 'sales' }
}

type EventStatusRow = {
  eventId: string
  status: StockEventStatus
  message?: string
}

const databaseName = 'manifer-offline'
const databaseVersion = 1

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, databaseVersion)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains('workspace')) database.createObjectStore('workspace', { keyPath: 'userId' })
      if (!database.objectStoreNames.contains('events')) database.createObjectStore('events', { keyPath: 'eventId' })
      if (!database.objectStoreNames.contains('eventStates')) database.createObjectStore('eventStates', { keyPath: 'eventId' })
      if (!database.objectStoreNames.contains('offlineState')) database.createObjectStore('offlineState', { keyPath: 'userId' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Could not open offline storage.'))
  })
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Could not read offline storage.'))
  })
}

export async function saveCachedWorkspace(userId: string, profile: UserProfile, products: Product[]): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction('workspace', 'readwrite')
    transaction.objectStore('workspace').put({ userId, profile, products, savedAt: Date.now() } satisfies CachedWorkspace)
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error || new Error('Could not save the offline stock snapshot.'))
      transaction.onabort = () => reject(transaction.error || new Error('Saving the offline stock snapshot was cancelled.'))
    })
  } finally {
    database.close()
  }
}

export async function getCachedWorkspace(userId: string): Promise<CachedWorkspace | undefined> {
  const database = await openDatabase()
  try {
    const cached = await requestValue<StoredCachedWorkspace | undefined>(
      database.transaction('workspace').objectStore('workspace').get(userId),
    )
    if (!cached) return undefined
    return {
      ...cached,
      profile: {
        ...cached.profile,
        role: cached.profile.role === 'sales' ? 'storekeeper' : cached.profile.role,
      },
    }
  } finally {
    database.close()
  }
}

export async function saveOfflineSnapshot(userId: string, snapshot: OfflineSnapshot): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction('offlineState', 'readwrite')
    transaction.objectStore('offlineState').put({ userId, ...snapshot })
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error || new Error('Could not save offline allowances.'))
      transaction.onabort = () => reject(transaction.error || new Error('Saving offline allowances was cancelled.'))
    })
  } finally {
    database.close()
  }
}

export async function getOfflineSnapshot(userId: string): Promise<OfflineSnapshot | undefined> {
  const database = await openDatabase()
  try {
    const row = await requestValue<(OfflineSnapshot & { userId: string }) | undefined>(
      database.transaction('offlineState').objectStore('offlineState').get(userId),
    )
    if (!row) return undefined
    const { userId: _userId, ...snapshot } = row
    return snapshot
  } finally {
    database.close()
  }
}

export async function getStockQueue(userId: string): Promise<QueuedStockEvent[]> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(['events', 'eventStates'])
    const [events, statuses] = await Promise.all([
      requestValue<StockEvent[]>(transaction.objectStore('events').getAll()),
      requestValue<EventStatusRow[]>(transaction.objectStore('eventStates').getAll()),
    ])
    const statusById = new Map(statuses.map(row => [row.eventId, row]))
    return events
      .filter(event => event.userId === userId)
      .map(event => {
        const status = statusById.get(event.eventId)
        return { ...event, status: status?.status || 'pending', message: status?.message }
      })
      .sort((left, right) => left.timestamp - right.timestamp || left.eventId.localeCompare(right.eventId))
  } finally {
    database.close()
  }
}

export async function enqueueStockEvent(userId: string, product: Product, change: number, reason: string): Promise<StockEvent> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(['events', 'eventStates', 'offlineState'], 'readwrite')
    const eventsStore = transaction.objectStore('events')
    const statusesStore = transaction.objectStore('eventStates')
    const snapshotStore = transaction.objectStore('offlineState')
    const [events, statuses, savedSnapshot] = await Promise.all([
      requestValue<StockEvent[]>(eventsStore.getAll()),
      requestValue<EventStatusRow[]>(statusesStore.getAll()),
      requestValue<(OfflineSnapshot & { userId: string }) | undefined>(snapshotStore.get(userId)),
    ])
    if (!savedSnapshot?.products.some(item => item.id === product.id)) {
      transaction.abort()
      throw new Error('This product is not in your saved offline stock list. Reconnect and refresh stock first.')
    }

    if (change < 0) {
      const allocation = savedSnapshot.allocations.find(item => item.productId === product.id && item.userId === userId)
      if (!allocation) {
        transaction.abort()
        throw new Error(`No offline stock allowance is available for ${product.name}. Reconnect to refresh automatic stock.`)
      }
      const statusById = new Map(statuses.map(row => [row.eventId, row.status]))
      const pendingDeduction = events
        .filter(event => event.userId === userId && event.productId === product.id && event.change < 0)
        .filter(event => !statusById.has(event.eventId) || statusById.get(event.eventId) === 'pending')
        .reduce((total, event) => total + Math.abs(event.change), 0)
      const remaining = allocation.allowance - allocation.used - pendingDeduction
      if (Math.abs(change) > remaining) {
        transaction.abort()
        throw new Error(`Offline allowance reached for ${product.name}. ${Math.max(0, remaining)} ${product.unit} remain.`)
      }
    }

    const event: StockEvent = {
      eventId: typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      productId: product.id,
      change,
      timestamp: Date.now(),
      userId,
      reason: reason.trim().slice(0, 200) || 'Offline stock movement',
    }
    eventsStore.add(event)
    statusesStore.add({ eventId: event.eventId, status: 'pending' } satisfies EventStatusRow)
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error || new Error('Could not save the stock movement offline.'))
      transaction.onabort = () => reject(transaction.error || new Error('Saving the stock movement offline was cancelled.'))
    })
    return event
  } finally {
    database.close()
  }
}

export async function setStockEventStatus(eventId: string, status: StockEventStatus, message?: string): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction('eventStates', 'readwrite')
    transaction.objectStore('eventStates').put({ eventId, status, message } satisfies EventStatusRow)
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error || new Error('Could not update the sync status.'))
      transaction.onabort = () => reject(transaction.error || new Error('Updating the sync status was cancelled.'))
    })
  } finally {
    database.close()
  }
}

export async function recordSyncedAllowance(userId: string, productId: string, used: number): Promise<void> {
  const snapshot = await getOfflineSnapshot(userId)
  if (!snapshot) return
  const allocation = snapshot.allocations.find(item => item.userId === userId && item.productId === productId)
  if (!allocation) return
  allocation.used = Math.max(allocation.used, used)
  await saveOfflineSnapshot(userId, snapshot)
}
