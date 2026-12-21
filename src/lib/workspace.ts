import { collection, getDocs, getDoc, doc, Timestamp } from 'firebase/firestore'
import { firestore } from './firebase'

export type UserProfile = {
  id: string
  fullName: string
  role: 'boss' | 'storekeeper' | 'production'
  department: string | null
}

export type Product = {
  id: string
  name: string
  sku: string
  category: string
  unit: string
  qty: number
  threshold: number
  cost: number
  price: number
  color: string
  updatedAt?: number
}

export type Voucher = {
  id: string
  number: number
  type: 'Internal production' | 'External sale' | 'Stock in'
  recipient: string
  department: string
  date: string
  createdAt: number
  total: number
  paid: number
  balance: number
  status: string
  product: string
  quantity: number
  unit: string
  stockAvailableAtRequest?: number | null
  returnable: boolean
  returned: boolean
  returnItemId: string | null
  returnQuantity: number
}

export type LedgerEntry = {
  id: string
  voucherNumber: number | null
  entryType: 'CASH_IN' | 'CASH_OUT' | 'RETURN_BACK' | 'STOCK_ADJUSTMENT'
  amount: number
  qtyChange: number | null
  stockEventId?: string
  productId?: string
  productName?: string
  unit?: string
  reason: string
  recordedBy: string
  recordedByName?: string
  date: string
  createdAt: number
}

export type WorkspaceData = {
  profile: UserProfile
  products: Product[]
  vouchers: Voucher[]
  ledger: LedgerEntry[]
}

type VoucherItemRow = {
  id: string
  voucherId: string
  productId: string
  qtyRequested: number
  qtyReturned: number
  unitPrice: number
  isReturnable: boolean
}

function numberValue(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function dateLabel(value: unknown): string {
  const date = value instanceof Timestamp
    ? value.toDate()
    : typeof value === 'string' || typeof value === 'number'
      ? new Date(value)
      : new Date(0)
  return date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

function dateMillis(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis()
  if (typeof value === 'string' || typeof value === 'number') return new Date(value).getTime()
  return 0
}

function productColor(category: string): string {
  if (category === 'Large Format') return 'purple'
  if (category === 'Stationery') return 'blue'
  if (category === 'Gift Sets') return 'amber'
  return 'cyan'
}

function userRole(value: unknown): UserProfile['role'] | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
  if (normalized === 'boss') return 'boss'
  if (['storekeeper', 'stockkeeper', 'stokekeeper', 'sales'].includes(normalized)) return 'storekeeper'
  if (['production', 'production lead', 'manager', 'manager (production lead)'].includes(normalized)) return 'production'
  return null
}

export function productFromFirestore(id: string, row: Record<string, unknown>): Product {
  const category = String(row.category || '')
  return {
    id,
    name: String(row.name || ''),
    sku: String(row.sku || ''),
    category,
    unit: String(row.unit || 'pieces'),
    qty: numberValue(row.currentQty),
    threshold: numberValue(row.minThreshold),
    cost: numberValue(row.costPrice),
    price: numberValue(row.sellingPrice),
    color: productColor(category),
    updatedAt: dateMillis(row.updatedAt),
  }
}

export async function loadWorkspace(userId: string): Promise<WorkspaceData> {
  if (!firestore) throw new Error('Firebase is not configured.')

  const profileSnapshot = await getDoc(doc(firestore, 'users', userId))
  if (!profileSnapshot.exists()) {
    throw new Error('Your account is not set up for MANIFER. Ask the Boss to add your role.')
  }
  const profileRow = profileSnapshot.data()
  const role = userRole(profileRow.role)
  if (!role) {
    throw new Error('Your MANIFER role is not valid. Ask the Boss to check your account.')
  }

  const [productsSnapshot, vouchersSnapshot, itemsSnapshot, ledgerSnapshot] = await Promise.all([
    getDocs(collection(firestore, 'products')),
    getDocs(collection(firestore, 'vouchers')),
    getDocs(collection(firestore, 'voucher_items')),
    role === 'boss' || role === 'storekeeper'
      ? getDocs(collection(firestore, 'cash_and_audit_ledger'))
      : Promise.resolve(null),
  ])

  const products: Product[] = productsSnapshot.docs
    .map(snapshot => productFromFirestore(snapshot.id, snapshot.data()))
    .sort((left, right) => left.name.localeCompare(right.name))
  const productById = new Map(products.map(product => [product.id, product]))
  const itemsByVoucher = new Map<string, VoucherItemRow[]>()
  for (const snapshot of itemsSnapshot.docs) {
    const row = snapshot.data()
    const item: VoucherItemRow = {
      id: snapshot.id,
      voucherId: String(row.voucherId || ''),
      productId: String(row.productId || ''),
      qtyRequested: numberValue(row.qtyRequested),
      qtyReturned: numberValue(row.qtyReturned),
      unitPrice: numberValue(row.unitPrice),
      isReturnable: Boolean(row.isReturnable),
    }
    const items = itemsByVoucher.get(item.voucherId) || []
    items.push(item)
    itemsByVoucher.set(item.voucherId, items)
  }

  const voucherRows = vouchersSnapshot.docs.map(snapshot => ({ id: snapshot.id, data: snapshot.data() }))
    .sort((left, right) => dateMillis(right.data.createdAt) - dateMillis(left.data.createdAt))
    .slice(0, 500)
  const voucherNumberById = new Map(voucherRows.map(row => [row.id, numberValue(row.data.number)]))
  const vouchers: Voucher[] = voucherRows.map(row => {
    const data = row.data
    const items = itemsByVoucher.get(row.id) || []
    const returnItem = items.find(item => item.isReturnable && item.qtyReturned < item.qtyRequested)
    const type = data.type === 'STOCK_IN'
      ? 'Stock in'
      : data.type === 'INTERNAL_PRODUCTION'
        ? 'Internal production'
        : 'External sale'
    const status = data.status === 'PARTIAL_PAYMENT'
      ? 'Partial payment'
      : data.status === 'PENDING_STOCK'
        ? 'Pending stock'
        : data.status === 'PENDING_RETURN'
          ? 'Pending return'
          : data.status === 'VOID'
            ? 'Void'
            : 'Completed'
    const firstItem = items[0]
    return {
      id: row.id,
      number: numberValue(data.number),
      type,
      recipient: String(data.departmentOrClient || ''),
      department: type === 'External sale' ? 'External client' : type === 'Stock in' ? 'Supplier' : String(data.departmentOrClient || ''),
      date: dateLabel(data.createdAt),
      createdAt: dateMillis(data.createdAt),
      total: numberValue(data.totalAmount),
      paid: numberValue(data.advancePaid),
      balance: numberValue(data.balanceDue),
      status,
      product: items.map(item => productById.get(item.productId)?.name || 'Unknown product').join(', ') || '—',
      quantity: items.reduce((sum, item) => sum + item.qtyRequested, 0),
      unit: firstItem ? productById.get(firstItem.productId)?.unit || 'pieces' : 'pieces',
      stockAvailableAtRequest: data.status === 'PENDING_STOCK' ? numberValue(data.stockAvailableAtRequest) : null,
      returnable: items.some(item => item.isReturnable),
      returned: items.length > 0 && items.every(item => !item.isReturnable || item.qtyReturned >= item.qtyRequested),
      returnItemId: returnItem?.id || null,
      returnQuantity: returnItem ? returnItem.qtyRequested - returnItem.qtyReturned : 0,
    }
  })

  const allowedLedgerTypes = ['CASH_IN', 'CASH_OUT', 'RETURN_BACK', 'STOCK_ADJUSTMENT'] as const
  const ledger = ledgerSnapshot
    ? ledgerSnapshot.docs
      .sort((left, right) => dateMillis(right.data().createdAt) - dateMillis(left.data().createdAt))
      .slice(0, 1000)
      .map(snapshot => {
      const row = snapshot.data()
      if (!allowedLedgerTypes.includes(row.entryType)) throw new Error('A cash record has an unknown entry type.')
      return {
        id: snapshot.id,
        voucherNumber: row.voucherId ? voucherNumberById.get(String(row.voucherId)) ?? null : null,
        entryType: row.entryType,
        amount: numberValue(row.amount),
        qtyChange: row.qtyChange === null || row.qtyChange === undefined ? null : numberValue(row.qtyChange),
        stockEventId: typeof row.stockEventId === 'string' ? row.stockEventId : undefined,
        productId: typeof row.productId === 'string' ? row.productId : undefined,
        productName: typeof row.productName === 'string' ? row.productName : undefined,
        unit: typeof row.unit === 'string' ? row.unit : undefined,
        reason: String(row.reason || ''),
        recordedBy: String(row.recordedBy || ''),
        recordedByName: typeof row.recordedByName === 'string' ? row.recordedByName : undefined,
        date: dateLabel(row.createdAt),
        createdAt: dateMillis(row.createdAt),
      }
    })
    : []

  return {
    profile: {
      id: profileSnapshot.id,
      fullName: String(profileRow.fullName || ''),
      role,
      department: typeof profileRow.department === 'string' ? profileRow.department : null,
    },
    products,
    vouchers,
    ledger,
  }
}
