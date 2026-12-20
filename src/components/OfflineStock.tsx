import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDownLeft, ArrowUpRight, Check, CircleAlert, RefreshCw, Wifi, WifiOff } from 'lucide-react'
import type { Product, UserProfile } from '../lib/workspace'
import {
  enqueueStockEvent,
  getOfflineSnapshot,
  getStockQueue,
  recordSyncedAllowance,
  saveOfflineSnapshot,
  setStockEventStatus,
  type OfflineAllocation,
  type OfflineConflict,
  type OfflineSnapshot,
  type QueuedStockEvent,
} from '../lib/offlineStock'
import { callFirebaseApiResult } from '../lib/firebaseApi'

type Props = {
  hidden: boolean
  profile: UserProfile
  products: Product[]
  onProductsRefreshed: (products: Product[]) => void
  onNotice: (message: string) => void
  onQueueCountChanged: (count: number) => void
  onSyncStateChange: (syncing: boolean) => void
  onConflictCountChanged: (count: number) => void
}

type StateResponse = {
  products: Product[]
  allocations: OfflineAllocation[]
  team: OfflineSnapshot['team']
  conflicts: OfflineConflict[]
  allocationHistory: NonNullable<OfflineSnapshot['allocationHistory']>
}

type SyncResponse = {
  results: { eventId: string; status: 'synced' | 'needs_review' | 'blocked'; message?: string; allocationUsedAfter?: number }[]
}

function isOnline(): boolean {
  return navigator.onLine
}

export default function OfflineStock({ hidden, profile, products, onProductsRefreshed, onNotice, onQueueCountChanged, onSyncStateChange, onConflictCountChanged }: Props) {
  const [online, setOnline] = useState(isOnline)
  const [queue, setQueue] = useState<QueuedStockEvent[]>([])
  const [snapshot, setSnapshot] = useState<OfflineSnapshot>()
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [direction, setDirection] = useState<'in' | 'out'>('out')
  const [productId, setProductId] = useState(products[0]?.id || '')
  const [quantity, setQuantity] = useState(1)
  const [reason, setReason] = useState('')
  const [selectedUser, setSelectedUser] = useState('')
  const [limitType, setLimitType] = useState<'fixed' | 'percentage'>('fixed')
  const [limitValue, setLimitValue] = useState(0)
  const [reviewEvent, setReviewEvent] = useState('')
  const [reviewDecision, setReviewDecision] = useState<'accept' | 'override'>('accept')
  const [reviewBalance, setReviewBalance] = useState(0)
  const [reviewNote, setReviewNote] = useState('')
  const syncingRef = useRef(false)
  const pendingCount = queue.filter(event => event.status === 'pending').length

  const refreshQueue = useCallback(async () => {
    setQueue(await getStockQueue(profile.id))
  }, [profile.id])

  const refreshSnapshot = useCallback(async () => {
    if (!isOnline()) return
    try {
      const state = await callFirebaseApiResult<StateResponse>('getOfflineState')
      const nextSnapshot = { ...state, syncedAt: Date.now() }
      await saveOfflineSnapshot(profile.id, nextSnapshot)
      setSnapshot(nextSnapshot)
      onProductsRefreshed(state.products)
    } catch (error) {
      const saved = await getOfflineSnapshot(profile.id)
      if (saved) {
        setSnapshot(saved)
        onProductsRefreshed(saved.products)
      }
      else if (error instanceof Error) onNotice(`Could not refresh offline stock: ${error.message}`)
    }
  }, [onNotice, onProductsRefreshed, profile.id])

  const syncPending = useCallback(async () => {
    if (!isOnline() || syncingRef.current || profile.role !== 'storekeeper') return
    syncingRef.current = true
    setSyncing(true)
    try {
      const pending = (await getStockQueue(profile.id)).filter(event => event.status === 'pending')
      if (pending.length === 0) return
      for (let offset = 0; offset < pending.length; offset += 100) {
        const batch = pending.slice(offset, offset + 100)
        const response = await callFirebaseApiResult<SyncResponse>('syncStockEvents', {
          events: batch.map(({ eventId, productId: itemId, change, timestamp, reason: eventReason }) => ({
            eventId,
            productId: itemId,
            change,
            timestamp,
            reason: eventReason,
          })),
        })
        for (const result of response.results) {
          await setStockEventStatus(result.eventId, result.status, result.message)
          const event = batch.find(item => item.eventId === result.eventId)
          if (event && event.change < 0 && result.allocationUsedAfter !== undefined) {
            await recordSyncedAllowance(profile.id, event.productId, result.allocationUsedAfter)
          }
        }
      }
      await refreshQueue()
      await refreshSnapshot()
      onNotice('Offline stock movements synchronized.')
    } catch (error) {
      if (error instanceof Error) onNotice(`Sync paused. Your pending movements are safe: ${error.message}`)
    } finally {
      syncingRef.current = false
      setSyncing(false)
    }
  }, [onNotice, profile.id, profile.role, refreshQueue, refreshSnapshot])

  useEffect(() => {
    let active = true
    void Promise.all([
      getStockQueue(profile.id),
      getOfflineSnapshot(profile.id),
    ]).then(async ([savedQueue, savedSnapshot]) => {
      if (!active) return
      setQueue(savedQueue)
      if (savedSnapshot) {
        setSnapshot(savedSnapshot)
        onProductsRefreshed(savedSnapshot.products)
      }
      await refreshSnapshot()
      if (active) void syncPending()
      if (active) setLoading(false)
    }).catch(error => {
      if (active) {
        setLoading(false)
        onNotice(`Could not read offline stock storage: ${error instanceof Error ? error.message : 'Unknown error'}`)
      }
    })
    return () => { active = false }
  }, [onNotice, onProductsRefreshed, profile.id, refreshSnapshot, syncPending])

  useEffect(() => {
    if (!online) return
    const interval = window.setInterval(() => { void refreshSnapshot() }, 30000)
    return () => window.clearInterval(interval)
  }, [online, refreshSnapshot])

  useEffect(() => {
    const updateOnline = () => {
      setOnline(isOnline())
      if (navigator.onLine) {
        void refreshSnapshot()
        void syncPending()
      }
    }
    window.addEventListener('online', updateOnline)
    window.addEventListener('offline', updateOnline)
    return () => {
      window.removeEventListener('online', updateOnline)
      window.removeEventListener('offline', updateOnline)
    }
  }, [refreshSnapshot, syncPending])

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const handleWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type === 'SYNC_STOCK_EVENTS') void syncPending()
    }
    navigator.serviceWorker.addEventListener('message', handleWorkerMessage)
    return () => navigator.serviceWorker.removeEventListener('message', handleWorkerMessage)
  }, [syncPending])

  useEffect(() => {
    if (!online || pendingCount === 0 || !('serviceWorker' in navigator)) return
    void navigator.serviceWorker.ready.then(registration => {
      const backgroundSync = (registration as ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }).sync
      if (backgroundSync) return backgroundSync.register('manifer-stock-sync')
      return undefined
    }).catch(error => {
      onNotice(`Background sync could not be registered; keep MANIFER open to sync: ${error instanceof Error ? error.message : 'Unknown error'}`)
    })
  }, [onNotice, online, pendingCount])

  useEffect(() => {
    const currentProduct = products.find(item => item.id === productId)
    if (!currentProduct && products[0]) setProductId(products[0].id)
  }, [productId, products])

  const currentProduct = products.find(item => item.id === productId)
  const myAllocation = snapshot?.allocations.find(item => item.productId === productId && item.userId === profile.id)
  const pendingForProduct = queue
    .filter(event => event.productId === productId && event.status === 'pending' && event.change < 0)
    .reduce((total, event) => total + Math.abs(event.change), 0)
  const pendingStockDelta = queue
    .filter(event => event.productId === productId && event.status === 'pending')
    .reduce((total, event) => total + event.change, 0)
  const remainingAllowance = myAllocation
    ? Math.max(0, myAllocation.allowance - myAllocation.used - pendingForProduct)
    : 0

  useEffect(() => onQueueCountChanged(pendingCount), [onQueueCountChanged, pendingCount])

  useEffect(() => onSyncStateChange(syncing), [onSyncStateChange, syncing])

  async function recordMovement(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!currentProduct || !Number.isFinite(quantity) || quantity <= 0) {
      onNotice('Choose a product and enter an amount above zero.')
      return
    }
    if (direction === 'out' && online && currentProduct.qty < quantity) {
      onNotice(`Not enough stock. ${currentProduct.name}: ${currentProduct.qty} ${currentProduct.unit} left.`)
      return
    }
    try {
      await enqueueStockEvent(profile.id, currentProduct, direction === 'out' ? -quantity : quantity, reason)
      await refreshQueue()
      setQuantity(1)
      setReason('')
      onNotice(online ? 'Stock movement saved. Synchronizing…' : 'Stock movement saved on this device.')
      if (online) void syncPending()
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Could not save this stock movement.')
    }
  }

  async function saveAllocation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedUser || !currentProduct) return
    try {
      await callFirebaseApiResult('setOfflineAllocation', {
        productId: currentProduct.id,
        userId: selectedUser,
        limitType,
        limitValue,
      })
      await refreshSnapshot()
      onNotice('Offline allowance updated.')
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Could not save the offline allowance.')
    }
  }

  async function resolveConflict(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const conflict = snapshot?.conflicts.find(item => item.eventId === reviewEvent)
    if (!conflict) return
    try {
      await callFirebaseApiResult('resolveStockConflict', {
        eventId: conflict.eventId,
        decision: reviewDecision,
        balance: reviewBalance,
        note: reviewNote,
      })
      setReviewEvent('')
      setReviewNote('')
      await refreshSnapshot()
      onNotice('Stock conflict review saved to the audit trail.')
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Could not resolve this stock conflict.')
    }
  }

  useEffect(() => onConflictCountChanged(snapshot?.conflicts.filter(item => !item.reviewed).length || 0), [onConflictCountChanged, snapshot])

  return <section className="offline-stock" hidden={hidden}>
    <div className="offline-status panel">
      <div className={`offline-status-icon ${online ? 'connected' : 'disconnected'}`}>{online ? <Wifi size={18} /> : <WifiOff size={18} />}</div>
      <div><b>{syncing ? 'Syncing stock movements…' : online ? 'Online' : 'Offline'}</b><span>{pendingCount} pending on this device · {snapshot ? `Stock snapshot ${new Date(snapshot.syncedAt).toLocaleString()}` : 'No offline snapshot saved'}</span></div>
      <button className="button button-secondary" disabled={!online || syncing} onClick={() => { void syncPending() }}><RefreshCw size={14} /> Sync now</button>
    </div>

    {profile.role === 'storekeeper' && <div className="offline-columns">
      <form className="panel offline-form" onSubmit={event => { void recordMovement(event) }}>
        <div className="panel-heading"><div><h2>Record stock movement</h2><p>Movements are saved as immutable quantity changes.</p></div></div>
        <div className="offline-direction">
          <button type="button" className={direction === 'out' ? 'selected' : ''} onClick={() => setDirection('out')}><ArrowUpRight size={15} /> Stock out</button>
          <button type="button" className={direction === 'in' ? 'selected' : ''} onClick={() => setDirection('in')}><ArrowDownLeft size={15} /> Stock in</button>
        </div>
        <label className="form-label">Product<select value={productId} onChange={event => setProductId(event.target.value)} required>{products.map(item => <option key={item.id} value={item.id}>{item.name} · {item.sku}</option>)}</select></label>
        {currentProduct && <div className="offline-quantity"><span>Last synced stock</span><b>{currentProduct.qty} {currentProduct.unit}</b><span>Product last updated</span><b>{currentProduct.updatedAt ? new Date(currentProduct.updatedAt).toLocaleString() : 'Not available'}</b><span>Estimated local stock</span><b>{currentProduct.qty + pendingStockDelta} {currentProduct.unit}</b>
          {direction === 'out' && <><span>Offline allowance remaining</span><b>{myAllocation ? `${remainingAllowance} ${currentProduct.unit}` : 'Not allocated'}</b></>}
        </div>}
        <label className="form-label">Quantity<input type="number" min="0.001" step="0.001" value={quantity} onChange={event => setQuantity(Number(event.target.value))} required /></label>
        <label className="form-label">Reason<input value={reason} onChange={event => setReason(event.target.value)} maxLength={200} placeholder="Sale, restock, damaged stock…" /></label>
        <button className="button button-primary" disabled={loading || !products.length}><Check size={15} /> Save {online ? 'movement' : 'offline movement'}</button>
        {direction === 'out' && !myAllocation && <p className="offline-help">A Boss must allocate an offline allowance before you can record stock out while offline.</p>}
      </form>

      <div className="panel offline-queue">
        <div className="panel-heading"><div><h2>My movement queue</h2><p>Events sync in time order and are never deleted.</p></div></div>
        {loading ? <p className="offline-empty">Loading local queue…</p> : queue.length === 0 ? <p className="offline-empty">No stock movements recorded on this device.</p> : <div className="offline-event-list">
          {queue.map(item => <div className="offline-event" key={item.eventId}>
            <span className={`offline-event-status ${item.status}`}>{item.status === 'synced' ? <Check size={13} /> : item.status === 'needs_review' || item.status === 'blocked' ? <CircleAlert size={13} /> : <RefreshCw size={13} />}</span>
            <div><b>{products.find(product => product.id === item.productId)?.name || 'Product'} · {item.change > 0 ? '+' : ''}{item.change}</b><small>{new Date(item.timestamp).toLocaleString()} · {item.reason}</small>{item.message && <small className="offline-event-message">{item.message}</small>}</div>
            <span className={`offline-event-label ${item.status}`}>{item.status.replace('_', ' ')}</span>
          </div>)}
        </div>}
      </div>
    </div>}

    {profile.role === 'boss' && <div className="offline-admin-grid">
      <form className="panel offline-form" onSubmit={event => { void saveAllocation(event) }}>
        <div className="panel-heading"><div><h2>Allocate offline stock</h2><p>Reserve stock per product and Storekeeper to prevent online sales using it.</p></div></div>
        <label className="form-label">Product<select value={productId} onChange={event => setProductId(event.target.value)}>{products.map(item => <option key={item.id} value={item.id}>{item.name} · {item.qty} {item.unit}</option>)}</select></label>
        <label className="form-label">Storekeeper<select value={selectedUser} onChange={event => setSelectedUser(event.target.value)} required><option value="">Choose a Storekeeper</option>{snapshot?.team.filter(user => user.role === 'storekeeper').map(user => <option key={user.id} value={user.id}>{user.fullName}</option>)}</select></label>
        <div className="offline-direction">
          <button type="button" className={limitType === 'fixed' ? 'selected' : ''} onClick={() => setLimitType('fixed')}>Fixed units</button>
          <button type="button" className={limitType === 'percentage' ? 'selected' : ''} onClick={() => setLimitType('percentage')}>Percentage</button>
        </div>
        <label className="form-label">Limit ({limitType === 'percentage' ? '%' : currentProduct?.unit || 'units'})<input type="number" min="0" max={limitType === 'percentage' ? 100 : undefined} step="0.001" value={limitValue} onChange={event => setLimitValue(Number(event.target.value))} required /></label>
        <button className="button button-primary" disabled={!selectedUser || !currentProduct}>Save allowance</button>
        <div className="offline-allocation-list">{snapshot?.allocations.map(allocation => {
          const item = products.find(product => product.id === allocation.productId)
          const user = snapshot.team.find(person => person.id === allocation.userId)
          return <div key={`${allocation.productId}-${allocation.userId}`}><b>{item?.name || 'Unknown product'}</b><span>{user?.fullName || 'Unknown user'} · {Math.max(0, allocation.allowance - allocation.used)} / {allocation.allowance} {item?.unit || ''} available</span></div>
        })}</div>
        <div className="offline-allocation-history">
          <b>Recent allowance changes</b>
          {!snapshot?.allocationHistory?.length && <span>No allowance changes recorded yet.</span>}
          {snapshot?.allocationHistory?.map(entry => {
            const item = products.find(product => product.id === entry.productId)
            return <span key={entry.id}>
              {item?.name || 'Product'} · {snapshot.team.find(user => user.id === entry.userId)?.fullName || 'Storekeeper'} · {entry.previousAllowance} → {entry.allowance} {item?.unit || 'units'} · {new Date(entry.updatedAt).toLocaleString()}
            </span>
          })}
        </div>
      </form>

      <div className="panel offline-conflicts">
        <div className="panel-heading"><div><h2>Stock conflicts</h2><p>Offline events remain in the ledger; review adds an immutable decision record.</p></div><b className="conflict-count">{snapshot?.conflicts.filter(item => !item.reviewed).length || 0}</b></div>
        {!snapshot?.conflicts.length && <p className="offline-empty">No stock conflicts need review.</p>}
        {snapshot?.conflicts.map(conflict => <article className={`offline-conflict ${conflict.reviewed ? 'reviewed' : ''}`} key={conflict.eventId}>
          <div><b>{conflict.productName} · {conflict.change}</b><span>{conflict.userName} · balance after sync: {conflict.balanceAfter}</span><small>{conflict.reason}</small></div>
          {conflict.reviewed ? <p className="offline-review-note">Reviewed: {conflict.reviewNote}</p> : <button className="button button-secondary" onClick={() => {
            setReviewEvent(conflict.eventId)
            setReviewBalance(Math.max(0, conflict.balanceAfter))
          }}>Review</button>}
        </article>)}
      </div>
    </div>}

    {profile.role === 'boss' && reviewEvent && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setReviewEvent('') }}>
      <form className="modal offline-review-modal" onSubmit={event => { void resolveConflict(event) }}>
        <div className="modal-heading"><div><h2>Review stock conflict</h2><p>The synced movement is retained in the historical ledger.</p></div><button type="button" className="icon-btn" onClick={() => setReviewEvent('')} aria-label="Close review">×</button></div>
        <label className="form-label">Decision<select value={reviewDecision} onChange={event => setReviewDecision(event.target.value as 'accept' | 'override')}><option value="accept">Accept movement and negative balance</option><option value="override">Correct master balance</option></select></label>
        {reviewDecision === 'override' && <label className="form-label">Corrected stock balance<input type="number" min="0" step="0.001" value={reviewBalance} onChange={event => setReviewBalance(Number(event.target.value))} required /></label>}
        <label className="form-label">Audit note<input value={reviewNote} onChange={event => setReviewNote(event.target.value)} maxLength={200} required /></label>
        <div className="modal-actions"><button type="button" className="button button-secondary" onClick={() => setReviewEvent('')}>Cancel</button><button className="button button-primary">Save review</button></div>
      </form>
    </div>}
  </section>
}
