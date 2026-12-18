import { cert, getApps, initializeApp, type ServiceAccount } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { FieldValue, getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore'

type ApiRequest = AsyncIterable<Uint8Array | string> & {
  method?: string
  headers: { authorization?: string | string[] }
  body?: unknown
}

type ApiResponse = {
  statusCode: number
  setHeader: (name: string, value: string) => void
  end: (body?: string) => void
}

type Role = 'boss' | 'storekeeper' | 'production' | 'sales'
type Actor = { id: string; role: Role; fullName: string }

class ApiError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message)
  }
}

function getServices() {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
  let serviceAccount: ServiceAccount
  if (serviceAccountJson) {
    try {
      serviceAccount = JSON.parse(serviceAccountJson) as ServiceAccount
    } catch {
      throw new ApiError('The Firebase service account setting is not valid JSON.', 500)
    }
  } else {
    const projectId = process.env.FIREBASE_PROJECT_ID
    const privateKey = process.env.FIREBASE_PRIVATE_KEY
      ?.trim()
      .replace(/^["']|["']$/g, '')
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n')
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL
    if (!projectId || !privateKey || !clientEmail) {
      throw new ApiError('Server setup is missing the Firebase service account fields.', 500)
    }
    serviceAccount = { projectId, clientEmail, privateKey }
  }

  const app = getApps()[0] || initializeApp({ credential: cert(serviceAccount) })
  return { auth: getAuth(app), db: getFirestore(app) }
}

function send(res: ApiResponse, status: number, body: { error?: string; ok?: boolean }): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

async function readJson(req: ApiRequest): Promise<Record<string, unknown>> {
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>
  }
  if (typeof req.body === 'string') {
    try {
      const body: unknown = JSON.parse(req.body)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body')
      return body as Record<string, unknown>
    } catch {
      throw new ApiError('Request body must be valid JSON.')
    }
  }
  const chunks: Uint8Array[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
  }
  const size = chunks.reduce((total, chunk) => total + chunk.length, 0)
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body')
    return body as Record<string, unknown>
  } catch {
    throw new ApiError('Request body must be valid JSON.')
  }
}

function stringValue(value: unknown, label: string, maxLength: number): string {
  const result = typeof value === 'string' ? value.trim() : ''
  if (!result || result.length > maxLength) {
    throw new ApiError(`${label} is required and must be ${maxLength} characters or fewer.`)
  }
  return result
}

function numberValue(value: unknown, label: string, minimum = 0): number {
  const result = Number(value)
  if (!Number.isFinite(result) || result < minimum) {
    throw new ApiError(`${label} must be ${minimum === 0 ? 'zero or more' : 'above zero'}.`)
  }
  return result
}

function roleValue(value: unknown): Role {
  if (value === 'boss' || value === 'storekeeper' || value === 'production' || value === 'sales') return value
  throw new ApiError('Choose a valid MANIFER role.')
}

async function requireActor(req: ApiRequest): Promise<{ actor: Actor; services: ReturnType<typeof getServices> }> {
  const authorization = req.headers.authorization
  const header = Array.isArray(authorization) ? authorization[0] : authorization
  const token = header?.match(/^Bearer\s+(.+)$/i)?.[1]
  if (!token) throw new ApiError('Sign in before saving changes.', 401)

  const services = getServices()
  let decoded: Awaited<ReturnType<typeof services.auth.verifyIdToken>>
  try {
    decoded = await services.auth.verifyIdToken(token)
  } catch {
    throw new ApiError('Your login session is invalid or expired. Sign in again.', 401)
  }
  const profile = await services.db.collection('users').doc(decoded.uid).get()
  const data = profile.data()
  if (!profile.exists || !data) throw new ApiError('Your MANIFER role is not set up. Ask the Boss.', 403)
  const actor: Actor = {
    id: decoded.uid,
    role: roleValue(data.role),
    fullName: typeof data.fullName === 'string' ? data.fullName : '',
  }
  return { actor, services }
}

function requireRole(actor: Actor, allowed: Role[]): void {
  if (!allowed.includes(actor.role)) throw new ApiError('Your role cannot do this action.', 403)
}

function idValue(value: unknown, label: string): string {
  return stringValue(value, label, 150)
}

function moneyValue(value: number): number {
  return Math.round(value * 100) / 100
}

async function issueVoucher(actor: Actor, db: Firestore, body: Record<string, unknown>): Promise<void> {
  const type = body.type
  if (type !== 'INTERNAL_PRODUCTION' && type !== 'EXTERNAL_SALE') throw new ApiError('Choose a valid slip type.')
  if (type === 'INTERNAL_PRODUCTION') requireRole(actor, ['storekeeper', 'production'])
  else requireRole(actor, ['storekeeper', 'sales'])

  const productId = idValue(body.productId, 'Product')
  const quantity = numberValue(body.quantity, 'Quantity', 0.000001)
  const recipient = stringValue(body.recipient, 'Recipient', 200)
  const department = type === 'INTERNAL_PRODUCTION'
    ? stringValue(body.department, 'Department', 100)
    : recipient
  const advance = numberValue(body.advance || 0, 'Advance payment')
  const returnable = body.returnable === true
  const productRef = db.collection('products').doc(productId)
  const voucherRef = db.collection('vouchers').doc()
  const itemRef = db.collection('voucher_items').doc()
  const counterRef = db.collection('counters').doc('voucher')
  const ledgerRef = db.collection('cash_and_audit_ledger').doc()

  await db.runTransaction(async transaction => {
    const [productSnapshot, counterSnapshot] = await Promise.all([
      transaction.get(productRef),
      transaction.get(counterRef),
    ])
    if (!productSnapshot.exists) throw new ApiError('Product not found.')
    const product = productSnapshot.data() || {}
    const currentQty = Number(product.currentQty || 0)
    const pendingStockRequest = type === 'INTERNAL_PRODUCTION' && currentQty < quantity
    if (currentQty < quantity && !pendingStockRequest) throw new ApiError(`Not enough stock. ${product.name}: ${currentQty} ${product.unit} left.`)
    const unitPrice = type === 'EXTERNAL_SALE' ? Number(product.sellingPrice || 0) : Number(product.costPrice || 0)
    const total = pendingStockRequest ? 0 : moneyValue(quantity * unitPrice)
    const paid = type === 'EXTERNAL_SALE' ? Math.min(advance, total) : 0
    const balance = type === 'EXTERNAL_SALE' ? moneyValue(total - paid) : 0
    const number = Number(counterSnapshot.data()?.lastNumber || 4850) + 1

    transaction.set(counterRef, { lastNumber: number }, { merge: true })
    transaction.set(voucherRef, {
      number,
      type,
      status: pendingStockRequest ? 'PENDING_STOCK' : balance > 0 ? 'PARTIAL_PAYMENT' : returnable ? 'PENDING_RETURN' : 'COMPLETED',
      departmentOrClient: department,
      demandeurName: actor.fullName,
      totalAmount: total,
      advancePaid: paid,
      balanceDue: balance,
      stockAvailableAtRequest: pendingStockRequest ? currentQty : null,
      notes: type === 'INTERNAL_PRODUCTION' ? `Job: ${recipient}` : null,
      createdBy: actor.id,
      createdAt: FieldValue.serverTimestamp(),
    })
    transaction.set(itemRef, {
      voucherId: voucherRef.id,
      productId,
      qtyRequested: quantity,
      qtyReturned: 0,
      unitPrice,
      lineTotal: total,
      isReturnable: !pendingStockRequest && returnable,
    })
    if (!pendingStockRequest) {
      transaction.update(productRef, {
        currentQty: currentQty - quantity,
        updatedAt: FieldValue.serverTimestamp(),
      })
    }
    if (paid > 0) {
      transaction.set(ledgerRef, {
        voucherId: voucherRef.id,
        entryType: 'CASH_IN',
        amount: paid,
        qtyChange: null,
        reason: 'Customer advance payment',
        recordedBy: actor.id,
        createdAt: FieldValue.serverTimestamp(),
      })
    }
  })
}

async function receiveStock(actor: Actor, db: Firestore, body: Record<string, unknown>): Promise<void> {
  requireRole(actor, ['storekeeper'])
  const productId = idValue(body.productId, 'Product')
  const quantity = numberValue(body.quantity, 'Quantity', 0.000001)
  const cost = numberValue(body.cost, 'Buy price')
  const price = numberValue(body.price, 'Sell price')
  const paid = numberValue(body.paid || 0, 'Supplier payment')
  const supplier = stringValue(body.supplier, 'Supplier', 200)
  const productRef = db.collection('products').doc(productId)
  const voucherRef = db.collection('vouchers').doc()
  const itemRef = db.collection('voucher_items').doc()
  const counterRef = db.collection('counters').doc('voucher')
  const ledgerRef = db.collection('cash_and_audit_ledger').doc()

  await db.runTransaction(async transaction => {
    const [productSnapshot, counterSnapshot] = await Promise.all([
      transaction.get(productRef),
      transaction.get(counterRef),
    ])
    if (!productSnapshot.exists) throw new ApiError('Product not found.')
    const product = productSnapshot.data() || {}
    const total = moneyValue(quantity * cost)
    const number = Number(counterSnapshot.data()?.lastNumber || 4850) + 1
    transaction.set(counterRef, { lastNumber: number }, { merge: true })
    transaction.set(voucherRef, {
      number,
      type: 'STOCK_IN',
      status: 'COMPLETED',
      departmentOrClient: supplier,
      demandeurName: actor.fullName,
      totalAmount: total,
      advancePaid: paid,
      balanceDue: Math.max(0, moneyValue(total - paid)),
      notes: null,
      createdBy: actor.id,
      createdAt: FieldValue.serverTimestamp(),
    })
    transaction.set(itemRef, {
      voucherId: voucherRef.id,
      productId,
      qtyRequested: quantity,
      qtyReturned: 0,
      unitPrice: cost,
      lineTotal: total,
      isReturnable: false,
    })
    transaction.update(productRef, {
      currentQty: Number(product.currentQty || 0) + quantity,
      costPrice: cost,
      sellingPrice: price,
      updatedAt: FieldValue.serverTimestamp(),
    })
    if (paid > 0) {
      transaction.set(ledgerRef, {
        voucherId: voucherRef.id,
        entryType: 'CASH_OUT',
        amount: paid,
        qtyChange: null,
        reason: `Supplier payment: ${supplier}`,
        recordedBy: actor.id,
        createdAt: FieldValue.serverTimestamp(),
      })
    }
  })
}

async function confirmReturn(actor: Actor, db: Firestore, body: Record<string, unknown>): Promise<void> {
  requireRole(actor, ['storekeeper'])
  const itemId = idValue(body.itemId, 'Item')
  const itemRef = db.collection('voucher_items').doc(itemId)
  const itemSnapshot = await itemRef.get()
  if (!itemSnapshot.exists) throw new ApiError('Voucher item not found.')
  const item = itemSnapshot.data() || {}
  const productRef = db.collection('products').doc(String(item.productId))
  const voucherRef = db.collection('vouchers').doc(String(item.voucherId))
  const ledgerRef = db.collection('cash_and_audit_ledger').doc()
  const requested = Number(item.qtyRequested || 0)
  const alreadyReturned = Number(item.qtyReturned || 0)
  const quantity = numberValue(body.quantity, 'Return amount', 0.000001)
  if (!item.isReturnable) throw new ApiError('This item was not marked to come back.')
  if (alreadyReturned + quantity > requested) throw new ApiError('Return amount is more than the amount still out.')

  await db.runTransaction(async transaction => {
    const [currentItem, productSnapshot, voucherSnapshot] = await Promise.all([
      transaction.get(itemRef),
      transaction.get(productRef),
      transaction.get(voucherRef),
    ])
    if (!currentItem.exists || !productSnapshot.exists || !voucherSnapshot.exists) {
      throw new ApiError('The return record could not be found.')
    }
    const currentItemData = currentItem.data() || {}
    const currentReturned = Number(currentItemData.qtyReturned || 0)
    const currentRequested = Number(currentItemData.qtyRequested || 0)
    if (currentReturned + quantity > currentRequested) throw new ApiError('Return amount is more than the amount still out.')
    const product = productSnapshot.data() || {}
    const voucher = voucherSnapshot.data() || {}
    const returnedTotal = currentReturned + quantity
    const allReturned = returnedTotal >= currentRequested
    transaction.update(itemRef, { qtyReturned: returnedTotal })
    transaction.update(productRef, {
      currentQty: Number(product.currentQty || 0) + quantity,
      updatedAt: FieldValue.serverTimestamp(),
    })
    transaction.update(voucherRef, {
      status: allReturned
        ? Number(voucher.balanceDue || 0) > 0 ? 'PARTIAL_PAYMENT' : 'COMPLETED'
        : 'PENDING_RETURN',
    })
    transaction.set(ledgerRef, {
      voucherId: item.voucherId,
      entryType: 'RETURN_BACK',
      amount: 0,
      qtyChange: quantity,
      reason: stringValue(body.reason || 'Return confirmed by storekeeper', 'Return reason', 200),
      recordedBy: actor.id,
      createdAt: FieldValue.serverTimestamp(),
    })
  })
}

async function settleVoucher(actor: Actor, db: Firestore, body: Record<string, unknown>): Promise<void> {
  requireRole(actor, ['storekeeper', 'sales'])
  const voucherId = idValue(body.voucherId, 'Slip')
  const amount = numberValue(body.amount, 'Payment', 0.000001)
  const reason = stringValue(body.reason || 'Balance settlement', 'Payment reason', 200)
  const voucherRef = db.collection('vouchers').doc(voucherId)
  const ledgerRef = db.collection('cash_and_audit_ledger').doc()
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(voucherRef)
    if (!snapshot.exists) throw new ApiError('Customer slip not found.')
    const voucher = snapshot.data() || {}
    const balance = Number(voucher.balanceDue || 0)
    if (voucher.type !== 'EXTERNAL_SALE') throw new ApiError('Only customer sale slips can receive payments.')
    if (amount > balance) throw new ApiError('Payment is more than the balance due.')
    const newBalance = moneyValue(balance - amount)
    transaction.update(voucherRef, {
      advancePaid: moneyValue(Number(voucher.advancePaid || 0) + amount),
      balanceDue: newBalance,
      status: newBalance === 0 && voucher.status !== 'PENDING_RETURN' ? 'COMPLETED' : newBalance > 0 ? 'PARTIAL_PAYMENT' : voucher.status,
    })
    transaction.set(ledgerRef, {
      voucherId,
      entryType: 'CASH_IN',
      amount,
      qtyChange: null,
      reason,
      recordedBy: actor.id,
      createdAt: FieldValue.serverTimestamp(),
    })
  })
}

async function saveProduct(actor: Actor, db: Firestore, body: Record<string, unknown>): Promise<void> {
  requireRole(actor, ['storekeeper'])
  const product = body.product
  if (!product || typeof product !== 'object' || Array.isArray(product)) throw new ApiError('Product details are missing.')
  const values = product as Record<string, unknown>
  const name = stringValue(values.name, 'Product name', 120)
  const sku = stringValue(values.sku, 'Product code', 80)
  const category = stringValue(values.category, 'Product type', 50)
  const unit = stringValue(values.unit, 'Unit', 30)
  const allowedCategories = ['Paper', 'Ink & Toner', 'Large Format', 'Finishing', 'Packaging', 'Promotional Items', 'Stationery', 'Gift Sets']
  const allowedUnits = ['reams', 'sheets', 'rolls', 'meters', 'bottles', 'pieces']
  if (!allowedCategories.includes(category) || !allowedUnits.includes(unit)) throw new ApiError('Choose a valid product type and unit.')
  const data = {
    name,
    sku,
    category,
    unit,
    costPrice: numberValue(values.costPrice, 'Buy price'),
    sellingPrice: numberValue(values.sellingPrice, 'Sell price'),
    minThreshold: numberValue(values.minThreshold, 'Low-stock level'),
    updatedAt: FieldValue.serverTimestamp(),
  }
  const id = typeof body.id === 'string' && body.id ? body.id : null
  const productRef = id ? db.collection('products').doc(id) : db.collection('products').doc()
  const duplicateQuery = db.collection('products').where('sku', '==', sku)
  await db.runTransaction(async transaction => {
    const [existing, duplicates] = await Promise.all([
      transaction.get(productRef),
      transaction.get(duplicateQuery),
    ])
    if (id && !existing.exists) throw new ApiError('Product not found.')
    if (duplicates.docs.some(snapshot => snapshot.id !== productRef.id)) throw new ApiError('That product code is already in use.')
    if (existing.exists) transaction.update(productRef, data)
    else transaction.set(productRef, { ...data, currentQty: 0 })
  })
}

type ImportedProduct = {
  name: string
  sku: string
  category: string
  unit: string
  qty: number
  threshold: number
  cost: number
  price: number
}

async function importProducts(actor: Actor, db: Firestore, body: Record<string, unknown>): Promise<void> {
  requireRole(actor, ['storekeeper'])
  if (!Array.isArray(body.products) || body.products.length === 0 || body.products.length > 200) {
    throw new ApiError('Upload between 1 and 200 products at a time.')
  }
  const fileName = typeof body.fileName === 'string' ? body.fileName.slice(0, 120) : 'stock file'
  const products = body.products as ImportedProduct[]
  const seenSkus = new Set<string>()
  for (let index = 0; index < products.length; index += 1) {
    const item = products[index]
    try {
      const name = stringValue(item.name, 'Product name', 120)
      const sku = stringValue(item.sku, 'Product code', 80)
      const category = stringValue(item.category, 'Product type', 50)
      const unit = stringValue(item.unit, 'Unit', 30)
      const qty = numberValue(item.qty, 'Stock amount')
      const threshold = numberValue(item.threshold, 'Low-stock level')
      const cost = numberValue(item.cost, 'Buy price')
      const price = numberValue(item.price, 'Sell price')
      const allowedCategories = ['Paper', 'Ink & Toner', 'Large Format', 'Finishing', 'Packaging', 'Promotional Items', 'Stationery', 'Gift Sets']
      const allowedUnits = ['reams', 'sheets', 'rolls', 'meters', 'bottles', 'pieces']
      if (!allowedCategories.includes(category) || !allowedUnits.includes(unit)) {
        throw new ApiError('Choose a valid product type and unit.')
      }
      if (seenSkus.has(sku.toLowerCase())) throw new ApiError(`The file repeats product code ${sku}.`)
      seenSkus.add(sku.toLowerCase())
      const productQuery = db.collection('products').where('sku', '==', sku)
      const ledgerRef = db.collection('cash_and_audit_ledger').doc()
      const newProductRef = db.collection('products').doc()
      await db.runTransaction(async transaction => {
        const match = await transaction.get(productQuery)
        if (match.size > 1) throw new ApiError(`More than one product uses code ${sku}.`)
        const existing = match.docs[0]
        const productRef = existing ? existing.ref : newProductRef
        const oldQty = Number(existing?.data().currentQty || 0)
        const productData = {
          name,
          sku,
          category,
          unit,
          costPrice: cost,
          sellingPrice: price,
          minThreshold: threshold,
          currentQty: qty,
          updatedAt: FieldValue.serverTimestamp(),
        }
        if (existing) transaction.update(productRef, productData)
        else transaction.set(productRef, productData)
        const change = Math.round((qty - oldQty) * 1000) / 1000
        if (change !== 0) {
          transaction.set(ledgerRef, {
            entryType: 'STOCK_ADJUSTMENT',
            amount: 0,
            qtyChange: change,
            reason: `CSV inventory import: ${fileName}`,
            recordedBy: actor.id,
            createdAt: FieldValue.serverTimestamp(),
          })
        }
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      throw new ApiError(`Upload stopped at row ${index + 2} (${item.name || 'unnamed'}): ${message}${index > 0 ? ' Earlier rows were saved.' : ''}`)
    }
  }
}

async function ensureCatalog(db: Firestore): Promise<void> {
  const products = [
    { sku: 'MAN-001', name: 'Pull up stand', category: 'Large Format', unit: 'pieces', minThreshold: 4 },
    { sku: 'MAN-002', name: 'Pull up material', category: 'Large Format', unit: 'rolls', minThreshold: 5 },
    { sku: 'MAN-003', name: 'Coffee mugs', category: 'Promotional Items', unit: 'pieces', minThreshold: 20 },
    { sku: 'MAN-004', name: 'Water bottles', category: 'Promotional Items', unit: 'pieces', minThreshold: 20 },
    { sku: 'MAN-005', name: 'Agenda', category: 'Stationery', unit: 'pieces', minThreshold: 15 },
    { sku: 'MAN-006', name: 'Pen', category: 'Stationery', unit: 'pieces', minThreshold: 50 },
    { sku: 'MAN-007', name: 'Gift set', category: 'Gift Sets', unit: 'pieces', minThreshold: 10 },
  ]
  const collectionRef = db.collection('products')
  const seededRefs = products.map(product => collectionRef.doc(product.sku))
  await db.runTransaction(async transaction => {
    const existingProducts = await transaction.get(collectionRef.limit(1))
    if (!existingProducts.empty) return
    const snapshots = await transaction.getAll(...seededRefs)
    products.forEach((product, index) => {
      if (snapshots[index].exists) return
      transaction.set(seededRefs[index], {
        ...product,
        currentQty: 0,
        costPrice: 0,
        sellingPrice: 0,
        updatedAt: FieldValue.serverTimestamp(),
      })
    })
  })
}

async function createUser(actor: Actor, services: ReturnType<typeof getServices>, body: Record<string, unknown>): Promise<void> {
  requireRole(actor, ['boss'])
  const fullName = stringValue(body.fullName, 'Full name', 120)
  const email = stringValue(body.email, 'Email', 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError('Enter a valid email address.')
  const department = typeof body.department === 'string' ? body.department.trim().slice(0, 100) : ''
  const role = roleValue(body.role)
  const password = typeof body.password === 'string' ? body.password : ''
  if (password.length < 12 || password.length > 128) {
    throw new ApiError('Use a first password from 12 to 128 characters.')
  }

  let createdUser: Awaited<ReturnType<ReturnType<typeof getAuth>['createUser']>>
  try {
    createdUser = await services.auth.createUser({ email, password, displayName: fullName, emailVerified: true })
  } catch (error) {
    throw new ApiError(error instanceof Error ? `Could not create the login: ${error.message}` : 'Could not create the login.')
  }
  try {
    await services.db.collection('users').doc(createdUser.uid).create({
      fullName,
      role,
      department: department || null,
      createdAt: FieldValue.serverTimestamp(),
    })
  } catch (error) {
    try {
      await services.auth.deleteUser(createdUser.uid)
    } catch (rollbackError) {
      throw new ApiError(`Profile creation failed, and the login could not be removed: ${error instanceof Error ? error.message : 'unknown error'}; ${rollbackError instanceof Error ? rollbackError.message : 'unknown error'}`, 500)
    }
    throw new ApiError(`Could not create the MANIFER profile. The login was removed: ${error instanceof Error ? error.message : 'unknown error'}`, 500)
  }
}

async function runAction(actor: Actor, services: ReturnType<typeof getServices>, body: Record<string, unknown>): Promise<void> {
  const action = body.action
  if (action === 'issueVoucher') return issueVoucher(actor, services.db, body)
  if (action === 'receiveStock') return receiveStock(actor, services.db, body)
  if (action === 'confirmReturn') return confirmReturn(actor, services.db, body)
  if (action === 'settleVoucher') return settleVoucher(actor, services.db, body)
  if (action === 'saveProduct') return saveProduct(actor, services.db, body)
  if (action === 'importProducts') return importProducts(actor, services.db, body)
  if (action === 'ensureCatalog') return ensureCatalog(services.db)
  if (action === 'createUser') return createUser(actor, services, body)
  throw new ApiError('Unknown action.')
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (req.method !== 'POST') {
    send(res, 405, { error: 'Use POST for MANIFER actions.' })
    return
  }
  try {
    const body = await readJson(req)
    const { actor, services } = await requireActor(req)
    await runAction(actor, services, body)
    send(res, 200, { ok: true })
  } catch (error) {
    const status = error instanceof ApiError ? error.status : 500
    const message = error instanceof Error ? error.message : 'The server could not complete this action.'
    send(res, status, { error: message })
  }
}
