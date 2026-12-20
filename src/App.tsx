import { useCallback, useEffect, useRef, useState } from 'react'
import { onAuthStateChanged, signInWithEmailAndPassword, signOut } from 'firebase/auth'
import type { Auth, User } from 'firebase/auth'
import { collection, onSnapshot } from 'firebase/firestore'
import {
  ArrowDownLeft, ArrowDownToLine, ArrowLeftRight, ArrowRight, ArrowUpRight, Bell,
  Boxes, BriefcaseBusiness, Check, ChevronDown, CircleAlert, ClipboardList, CreditCard,
  Download, FileSpreadsheet, LayoutDashboard, LogOut, Menu, MessageCircle, Plus, Printer, Search, Settings2,
  ShoppingBag, Sparkles, TrendingUp, Truck, Volume2, VolumeX, X,
} from 'lucide-react'
import OfflineStock from './components/OfflineStock'
import { demoLedger, demoProducts, demoVouchers } from './lib/demo'
import { isInCurrentMonth } from './lib/dateFilters'
import { userFriendlyError as errorText } from './lib/errors'
import { firebaseAuth, firebaseConfigError, firestore } from './lib/firebase'
import { callFirebaseApi } from './lib/firebaseApi'
import { getCachedWorkspace, getStockQueue, saveCachedWorkspace } from './lib/offlineStock'
import { loadWorkspace, productFromFirestore, type LedgerEntry, type Product, type UserProfile, type Voucher } from './lib/workspace'

const navItems = [
  { label: 'Overview', icon: LayoutDashboard },
  { label: 'Inventory', icon: Boxes },
  { label: 'Stock In', icon: ArrowDownLeft },
  { label: 'Stock Out', icon: ClipboardList },
  { label: 'Returns', icon: ArrowLeftRight },
  { label: 'Cash records', icon: CreditCard },
  { label: 'Reports', icon: FileSpreadsheet },
  { label: 'Offline stock', icon: Boxes },
]

const roleLabels: Record<UserProfile['role'], string> = {
  boss: 'Boss',
  storekeeper: 'Storekeeper',
  production: 'Production Lead',
  sales: 'Sales',
}

const roleResponsibilities: { role: UserProfile['role']; access: string; responsibilities: string[] }[] = [
  {
    role: 'boss',
    access: 'View operations; manage offline access and conflicts',
    responsibilities: [
      'Check stock, prices, low-stock warnings, and reports.',
      'Review exit slips and cash records.',
      'Follow up on unpaid bills and items due back.',
      'Set offline stock allocations and resolve negative-stock conflicts.',
    ],
  },
  {
    role: 'storekeeper',
    access: 'Manage stock and store work',
    responsibilities: [
      'Add and update products. Upload stock from a CSV file.',
      'Receive new stock, set prices, and record supplier payments.',
      'Make exit slips for teams and customers. Record returns and customer payments.',
      'Keep stock counts correct and report damaged or missing items.',
      'Record stock movements offline within the allowance; synced history cannot be changed or deleted.',
    ],
  },
  {
    role: 'production',
    access: 'Manage the Production team',
    responsibilities: [
      'Plan production jobs with the team and check what materials they need.',
      'Check stock and make internal exit slips for jobs.',
      'Give clear job names and material amounts.',
      'Cannot add users or give people roles. Only the Boss can do this.',
    ],
  },
  {
    role: 'sales',
    access: 'Help customers buy stock',
    responsibilities: [
      'Check what is in stock and the prices.',
      'Make customer exit slips and record deposits.',
      'Track bills customers still need to pay and record later payments.',
    ],
  },
]

const money = (amount: number) => `${amount.toLocaleString('en-US')} RWF`

function internalProductionWhatsAppMessage(voucher: Voucher): string {
  return [
    `MANIFER internal production ${voucher.status === 'Pending stock' ? 'stockout request' : 'request'}`,
    `Request: #${voucher.number}`,
    `Department: ${voucher.department}`,
    `Materials: ${voucher.product}`,
    `Quantity requested: ${voucher.quantity} ${voucher.unit}`,
    ...(voucher.status === 'Pending stock'
      ? [
          `Available stock when requested: ${voucher.stockAvailableAtRequest ?? 0} ${voucher.unit}`,
          `Shortage: ${Math.max(0, voucher.quantity - (voucher.stockAvailableAtRequest ?? 0))} ${voucher.unit}`,
        ]
      : []),
    `Created: ${voucher.date}`,
    'Please review this request and coordinate the required materials.',
  ].join('\n')
}

type LowStockAlarm = { stop: () => void }
type CashChartEntry = { createdAt: number; entryType: 'CASH_IN' | 'CASH_OUT'; amount: number }
type InventoryActivity = {
  id: string
  title: string
  detail: string
  productId: string
  severity: 'critical' | 'warning' | 'info'
}

type ProductStockState = Pick<Product, 'name' | 'sku' | 'unit' | 'qty' | 'threshold'>

function startOfWeek(date: Date, weeksBack = 0): Date {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - weeksBack * 7)
  return start
}

function entriesInWeek(entries: CashChartEntry[], weekStart: Date): CashChartEntry[] {
  const weekEnd = new Date(weekStart)
  weekEnd.setDate(weekEnd.getDate() + 7)
  return entries.filter(entry => entry.createdAt >= weekStart.getTime() && entry.createdAt < weekEnd.getTime())
}

function getLowStockSoundPreference(): boolean {
  try {
    return window.localStorage.getItem('manifer-low-stock-sound') === 'on'
  } catch {
    return false
  }
}

async function startLowStockAlarm(): Promise<LowStockAlarm> {
  if (!window.AudioContext) throw new Error('This browser does not support alarm sound.')
  const context = new window.AudioContext()
  try {
    await context.resume()
    const sampleRate = context.sampleRate
    const bufferLength = Math.floor(sampleRate * 0.9)
    const buffer = context.createBuffer(1, bufferLength, sampleRate)
    const samples = buffer.getChannelData(0)
    for (let index = 0; index < bufferLength; index += 1) {
      const time = index / sampleRate
      const pulseTime = time % 0.45
      const fade = Math.min(1, pulseTime / 0.02, (0.18 - pulseTime) / 0.02)
      const volume = pulseTime < 0.18 ? Math.max(0, fade) * 0.18 : 0
      samples[index] = Math.sin(2 * Math.PI * 880 * time) * volume
    }
    const source = context.createBufferSource()
    source.buffer = buffer
    source.loop = true
    source.connect(context.destination)
    source.start()
    return {
      stop: () => {
        source.stop()
        void context.close()
      },
    }
  } catch (error) {
    await context.close()
    throw error
  }
}

function parseCsv(text: string): string[][] {
  return text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).map(line =>
    line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(cell => {
      const value = cell.trim()
      return value.startsWith('"') && value.endsWith('"')
        ? value.slice(1, -1).replace(/""/g, '"')
        : value
    }),
  )
}

function numericCell(row: string[], column: number): number {
  if (column < 0) return 0
  const parsed = Number(row[column]?.replace(/[,\sRWF$]/gi, ''))
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0
}

function App() {
  const client = firebaseAuth
  const [activePage, setActivePage] = useState('Overview')
  const [session, setSession] = useState<User | null>(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [authError, setAuthError] = useState('')
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [demoProfile, setDemoProfile] = useState<UserProfile | null>(null)
  const [products, setProducts] = useState<Product[]>([])
  const [inventoryActivities, setInventoryActivities] = useState<InventoryActivity[]>([])
  const [vouchers, setVouchers] = useState<Voucher[]>([])
  const [ledger, setLedger] = useState<LedgerEntry[]>([])
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [dataError, setDataError] = useState('')
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [saving, setSaving] = useState(false)
  const [query, setQuery] = useState('')
  const [showVoucher, setShowVoucher] = useState(false)
  const [initialVoucherType, setInitialVoucherType] = useState<'internal' | 'external' | null>(null)
  const [showProduct, setShowProduct] = useState(false)
  const [payingVoucher, setPayingVoucher] = useState<Voucher | null>(null)
  const [editingProduct, setEditingProduct] = useState<Product | null>(null)
  const [mobileNav, setMobileNav] = useState(false)
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [online, setOnline] = useState(() => navigator.onLine)
  const [pendingStockCount, setPendingStockCount] = useState(0)
  const [stockSyncing, setStockSyncing] = useState(false)
  const [stockConflictCount, setStockConflictCount] = useState(0)
  const [installPrompt, setInstallPrompt] = useState<(Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> }) | null>(null)
  const [iosInstallGuide, setIosInstallGuide] = useState(false)
  const [updateAvailable, setUpdateAvailable] = useState(false)
  const reloadAfterUpdate = useRef(false)
  const previousProducts = useRef(new Map<string, ProductStockState>())
  const hasInitialProducts = useRef(false)

  useEffect(() => {
    const handleOnline = () => setOnline(navigator.onLine)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOnline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOnline)
    }
  }, [])

  useEffect(() => {
    const captureInstallPrompt = (event: Event) => {
      event.preventDefault()
      setInstallPrompt(event as Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> })
    }
    window.addEventListener('beforeinstallprompt', captureInstallPrompt)
    return () => window.removeEventListener('beforeinstallprompt', captureInstallPrompt)
  }, [])

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    let active = true
    const handleControllerChange = () => {
      if (reloadAfterUpdate.current) window.location.reload()
    }
    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange)
    void navigator.serviceWorker.register('/sw.js').then(registration => {
      if (!active) return
      if (registration.waiting && navigator.serviceWorker.controller) setUpdateAvailable(true)
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) setUpdateAvailable(true)
        })
      })
    }).catch(error => {
      if (active) setNotice(`Offline app setup failed: ${errorText(error)}`)
    })
    return () => {
      active = false
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange)
    }
  }, [])

  useEffect(() => {
    if (!client) {
      setAuthLoading(false)
      return
    }
    const unsubscribe = onAuthStateChanged(client, nextUser => {
      setSession(nextUser)
      setAuthError('')
      setAuthLoading(false)
    }, error => {
      setAuthError(errorText(error))
      setAuthLoading(false)
    })
    return unsubscribe
  }, [client])

  useEffect(() => {
    if (!client || !firestore || !session) {
      setProfile(null)
      setProducts([])
      setVouchers([])
      setLedger([])
      return
    }
    let active = true
    setProfile(null)
    setProducts([])
    setVouchers([])
    setLedger([])
    setWorkspaceLoading(true)
    setDataError('')
    loadWorkspace(session.uid)
      .then(async data => {
        if (data.products.length === 0) {
          await callFirebaseApi('ensureCatalog')
          data = await loadWorkspace(session.uid)
        }
        if (!active) return
        setProfile(data.profile)
        setProducts(data.products)
        setVouchers(data.vouchers)
        setLedger(data.ledger)
        void saveCachedWorkspace(session.uid, data.profile, data.products).catch(error => {
          if (active) setNotice(`Could not save an offline stock snapshot: ${errorText(error)}`)
        })
      })
      .catch(async error => {
        if (!active) return
        try {
          const cached = await getCachedWorkspace(session.uid)
          if (cached) {
            setProfile(cached.profile)
            setProducts(cached.products)
            setVouchers([])
            setLedger([])
            setDataError('')
          } else {
            setDataError(errorText(error))
          }
        } catch (cacheError) {
          setDataError(`Could not load live or saved stock: ${errorText(cacheError)}`)
        }
      })
      .finally(() => {
        if (active) setWorkspaceLoading(false)
      })
    return () => { active = false }
  }, [client, session, refreshVersion, online])

  useEffect(() => {
    previousProducts.current.clear()
    hasInitialProducts.current = false
    setInventoryActivities([])
    if (!firestore || !session || !online) return
    return onSnapshot(collection(firestore, 'products'), snapshot => {
      const nextProducts = snapshot.docs
        .map(item => productFromFirestore(item.id, item.data()))
        .sort((left, right) => left.name.localeCompare(right.name))
      const nextStates = new Map(nextProducts.map(product => [product.id, {
        name: product.name,
        sku: product.sku,
        unit: product.unit,
        qty: product.qty,
        threshold: product.threshold,
      }]))
      const activities: InventoryActivity[] = []

      if (hasInitialProducts.current) {
        for (const product of nextProducts) {
          const previous = previousProducts.current.get(product.id)
          if (!previous) continue
          if (previous.qty !== product.qty) {
            const stockout = product.qty <= 0 && previous.qty > 0
            const lowStock = product.qty > 0 && product.qty <= product.threshold && previous.qty > previous.threshold
            const increased = product.qty > previous.qty
            activities.push({
              id: `${product.id}-${Date.now()}-${activities.length}`,
              title: stockout ? 'Stockout alert' : lowStock ? 'Low-stock alert' : increased ? 'Stock increased' : 'Stock decreased',
              detail: `${product.name} (${product.sku}): ${previous.qty} → ${product.qty} ${product.unit}.`,
              productId: product.id,
              severity: stockout ? 'critical' : lowStock ? 'warning' : 'info',
            })
          }
          if (previous.threshold !== product.threshold) {
            activities.push({
              id: `${product.id}-threshold-${Date.now()}-${activities.length}`,
              title: 'Low-stock level changed',
              detail: `${product.name}: ${previous.threshold} → ${product.threshold} ${product.unit}.`,
              productId: product.id,
              severity: 'info',
            })
          }
        }
      }

      if (activities.length > 0) {
        setInventoryActivities(current => [...activities, ...current].slice(0, 20))
      }
      previousProducts.current = nextStates
      hasInitialProducts.current = true
      setProducts(nextProducts)
      if (profile) {
        void saveCachedWorkspace(session.uid, profile, nextProducts).catch(error => {
          setNotice(`Could not update the offline stock snapshot: ${errorText(error)}`)
        })
      }
    }, error => {
      setDataError(`Could not watch stock changes: ${errorText(error)}`)
    })
  }, [online, profile, session])

  useEffect(() => {
    if (!session) {
      setPendingStockCount(0)
      return
    }
    let active = true
    void getStockQueue(session.uid).then(queue => {
      if (active) setPendingStockCount(queue.filter(event => event.status === 'pending').length)
    }).catch(error => {
      if (active) setNotice(`Could not read the local stock queue: ${errorText(error)}`)
    })
    return () => { active = false }
  }, [session])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 3200)
    return () => window.clearTimeout(timer)
  }, [notice])

  async function refreshWorkspace(): Promise<void> {
    if (!client || !firestore || !session) throw new Error('Sign in before loading your data.')
    const data = await loadWorkspace(session.uid)
    setProfile(data.profile)
    setProducts(data.products)
    setVouchers(data.vouchers)
    setLedger(data.ledger)
  }

  async function performWrite(
    action: () => Promise<void>,
    successMessage: string,
    afterSuccess?: () => void,
  ): Promise<void> {
    if (demoProfile) {
      setNotice('Demo mode is read-only. No changes were saved.')
      return
    }
    setSaving(true)
    try {
      await action()
      await refreshWorkspace()
      afterSuccess?.()
      setNotice(successMessage)
    } catch (error) {
      setNotice(`Could not save: ${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  function createVoucher(formData: FormData): void {
    if (!client || !profile) return
    const productId = String(formData.get('product') || '')
    const selected = products.find(product => product.id === productId)
    if (!selected) return
    const quantity = Number(formData.get('quantity'))
    const recipient = String(formData.get('recipient') || '').trim()
    const internal = formData.get('type') === 'internal'
    const price = internal ? selected.cost : selected.price
    if (profile.role === 'boss' || (internal && profile.role === 'sales') || (!internal && profile.role === 'production')) {
      setNotice('You cannot make this exit slip.')
      return
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price < 0 || !recipient) {
      setNotice('Enter who will get the stock, the amount, and the price.')
      return
    }
    if (selected.qty < quantity && !internal) {
      setNotice(`Not enough stock. ${selected.name}: ${selected.qty} ${selected.unit} left.`)
      return
    }
    const total = quantity * price
    const advance = Math.min(Math.max(Number(formData.get('advance')) || 0, 0), total)
    const department = String(formData.get('department') || 'Pressroom')
    void performWrite(
      async () => await callFirebaseApi('issueVoucher', {
        type: internal ? 'INTERNAL_PRODUCTION' : 'EXTERNAL_SALE',
        recipient,
        department,
        productId: selected.id,
        quantity,
        advance: internal ? 0 : advance,
        returnable: formData.get('returnable') === 'on',
      }),
      internal ? 'Internal production request created. Review its status and notify the responsible person.' : 'Exit slip saved. Stock updated.',
      () => setShowVoucher(false),
    )
  }

  function confirmReturn(voucherId: string): void {
    if (!client || profile?.role !== 'storekeeper') return
    const voucher = vouchers.find(item => item.id === voucherId)
    if (!voucher?.returnItemId || voucher.returnQuantity <= 0) return
    void performWrite(
      async () => await callFirebaseApi('confirmReturn', {
        itemId: voucher.returnItemId,
        quantity: voucher.returnQuantity,
        reason: 'Return confirmed by storekeeper',
      }),
      `${voucher.returnQuantity} ${voucher.unit} of ${voucher.product} added back to stock.`,
    )
  }

  function settleVoucher(formData: FormData): void {
    if (!client || !profile || !payingVoucher) return
    if (profile.role !== 'storekeeper' && profile.role !== 'sales') {
      setNotice('Only Sales or Storekeeper can record customer payments.')
      return
    }
    const amount = Number(formData.get('amount'))
    const reason = String(formData.get('reason') || 'Customer payment').trim()
    if (!Number.isFinite(amount) || amount <= 0 || amount > payingVoucher.balance) {
      setNotice(`Enter an amount from 1 to ${money(payingVoucher.balance)}.`)
      return
    }
    void performWrite(
      async () => await callFirebaseApi('settleVoucher', {
        voucherId: payingVoucher.id,
        amount,
        reason,
      }),
      `Payment of ${money(amount)} saved.`,
      () => setPayingVoucher(null),
    )
  }

  function receiveStock(formData: FormData): void {
    if (!client || !profile || profile.role !== 'storekeeper') {
      setNotice('Only the Storekeeper can add stock.')
      return
    }
    const productId = String(formData.get('product') || '')
    const selected = products.find(product => product.id === productId)
    if (!selected) return
    const quantity = Number(formData.get('quantity'))
    const cost = Number(formData.get('cost'))
    const price = Number(formData.get('price'))
    const paid = Number(formData.get('paid')) || 0
    const supplier = String(formData.get('supplier') || '').trim()
    if (!supplier || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(cost) || cost < 0 || !Number.isFinite(price) || price < 0) {
      setNotice('Enter the supplier, an amount above zero, and buy and sell prices.')
      return
    }
    void performWrite(
      async () => await callFirebaseApi('receiveStock', {
        productId: selected.id,
        quantity,
        cost,
        price,
        paid: Math.max(paid, 0),
        supplier,
      }),
      `Added ${quantity} ${selected.unit} of ${selected.name}. Prices updated.`,
    )
  }

  async function saveProduct(formData: FormData): Promise<void> {
    if (demoProfile) {
      setNotice('Demo mode is read-only. No changes were saved.')
      return
    }
    if (!client || !profile || profile.role !== 'storekeeper') {
      setNotice('Only the Storekeeper can change products.')
      return
    }
    const name = String(formData.get('name') || '').trim()
    const sku = String(formData.get('sku') || '').trim()
    if (!name || !sku) {
      setNotice('Enter the product name and code.')
      return
    }
    const values = {
      name,
      sku,
      category: String(formData.get('category') || 'Promotional Items'),
      unit: String(formData.get('unit') || 'pieces'),
      costPrice: Math.max(0, Number(formData.get('cost')) || 0),
      sellingPrice: Math.max(0, Number(formData.get('price')) || 0),
      minThreshold: Math.max(0, Number(formData.get('threshold')) || 0),
    }
    setSaving(true)
    try {
      await callFirebaseApi('saveProduct', { id: editingProduct?.id, product: values })
      await refreshWorkspace()
      setShowProduct(false)
      setEditingProduct(null)
      setNotice(editingProduct ? `${name} updated.` : `${name} added.`)
    } catch (error) {
      setNotice(`Could not save product: ${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  async function importProducts(file: File) {
    try {
      if (demoProfile) throw new Error('This demo cannot be changed. Nothing was saved.')
      if (!client || !profile || profile.role !== 'storekeeper') throw new Error('Only the Storekeeper can upload stock.')
      const rows = parseCsv(await file.text())
      if (rows.length < 2) throw new Error('Add a heading row and at least one product to the file.')
      const headers = rows[0].map(value => value.toLowerCase().trim().replace(/[\s-]+/g, '_'))
      const column = (...names: string[]) => headers.findIndex(header => names.includes(header))
      const nameCol = column('name', 'product', 'product_name', 'item', 'item_name')
      if (nameCol < 0) throw new Error('The file needs a product name column, such as name or product_name.')
      const skuCol = column('sku', 'product_sku', 'code')
      const categoryCol = column('category', 'type')
      const unitCol = column('unit', 'uom')
      const qtyCol = column('current_qty', 'quantity', 'qty', 'stock', 'current_stock')
      const thresholdCol = column('min_threshold', 'minimum_stock', 'min_stock', 'threshold', 'reorder_level')
      const costCol = column('cost_price', 'unit_cost', 'cost', 'purchase_price')
      const priceCol = column('selling_price', 'unit_price', 'price')
      const imported = rows.slice(1).filter(row => row[nameCol]?.trim()).map((row, index) => {
        const categoryRaw = categoryCol < 0 ? 'Paper' : row[categoryCol]?.trim()
        const categoryMap: Record<string, string> = { paper: 'Paper', 'ink & toner': 'Ink & Toner', 'ink and toner': 'Ink & Toner', 'large format': 'Large Format', finishing: 'Finishing', packaging: 'Packaging', 'promotional items': 'Promotional Items', stationery: 'Stationery', 'gift sets': 'Gift Sets' }
        const category = categoryMap[(categoryRaw || '').toLowerCase()] || 'Promotional Items'
        return {
          name: row[nameCol].trim(),
          sku: (skuCol < 0 ? '' : row[skuCol]?.trim()) || `IMPORT-${Date.now().toString().slice(-5)}-${index + 1}`,
          category,
          unit: (unitCol < 0 ? '' : row[unitCol]?.trim()) || 'pieces',
          qty: numericCell(row, qtyCol),
          threshold: numericCell(row, thresholdCol),
          cost: numericCell(row, costCol),
          price: numericCell(row, priceCol),
        }
      })
      if (imported.length === 0) throw new Error('No products with names were found in the file.')
      setSaving(true)
      await callFirebaseApi('importProducts', { fileName: file.name, products: imported })
      await refreshWorkspace()
      setNotice(`Added ${imported.length} products from ${file.name}.`)
    } catch (error) {
      setNotice(`Upload failed: ${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  if (!client && !demoProfile) return <LoginScreen client={null} />
  if (!demoProfile && authLoading) return <LoadingScreen label="Connecting to MANIFER…" />
  if (!demoProfile && authError) return <ConnectionMessage message={`Could not check sign-in: ${authError}`} />
  if (!session && !demoProfile) return <LoginScreen client={client} />
  if (!demoProfile && workspaceLoading && !profile) return <LoadingScreen label="Loading MANIFER…" />
  if (!demoProfile && (dataError || !profile)) return <ConnectionMessage message={dataError || 'Your MANIFER profile could not be loaded.'} onRetry={() => setRefreshVersion(value => value + 1)} onSignOut={() => {
    if (client) void signOut(client).catch(error => setNotice(`Sign out failed: ${errorText(error)}`))
  }} />

  const viewProfile = demoProfile ?? profile
  if (!viewProfile) return <ConnectionMessage message="Your MANIFER profile could not be loaded." />
  const viewProducts = demoProfile ? demoProducts : products
  const viewVouchers = demoProfile ? demoVouchers : vouchers
  const viewLedger = demoProfile ? demoLedger : ledger
  const lowStock = viewProducts.filter(product => product.qty > 0 && product.qty <= product.threshold)
  const outOfStock = viewProducts.filter(product => product.qty <= 0)

  const visibleNav = navItems.filter(item => {
    if (item.label === 'Stock In' && (demoProfile || viewProfile.role !== 'storekeeper')) return false
    if (item.label === 'Returns' && viewProfile.role !== 'storekeeper' && viewProfile.role !== 'boss') return false
    if (item.label === 'Cash records' && viewProfile.role !== 'boss' && viewProfile.role !== 'storekeeper') return false
    if (item.label === 'Offline stock' && viewProfile.role !== 'boss' && viewProfile.role !== 'storekeeper') return false
    return true
  })
  const canIssue = !demoProfile && viewProfile.role !== 'boss'
  const canManageProducts = !demoProfile && viewProfile.role === 'storekeeper'
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
  const isIosDevice = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

  function signOutFromWorkspace(): void {
    setWorkspaceMenuOpen(false)
    if (demoProfile) {
      setDemoProfile(null)
      setActivePage('Overview')
      return
    }
    if (client) void signOut(client).catch(error => setNotice(`Sign out failed: ${errorText(error)}`))
  }

  return (
    <div className="app-shell">
      {mobileNav && <button className="mobile-backdrop" aria-label="Close navigation" onClick={() => setMobileNav(false)} />}
      <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}>
        <div className="brand">
          <div className="brand-mark"><img src="/manifer-logo.jpg" alt="MANIFER logo" /></div>
          <div><strong>MANIFER</strong><small>PRINTING HOUSE</small></div>
          <button className="icon-btn sidebar-close" onClick={() => setMobileNav(false)} aria-label="Close menu"><X size={18} /></button>
        </div>
        <div className="workspace-menu-wrap">
          <button
            className="workspace-switch"
            aria-haspopup="menu"
            aria-expanded={workspaceMenuOpen}
            onClick={() => setWorkspaceMenuOpen(value => !value)}
          >
            <div className="workspace-icon">M</div>
            <div><b>MANIFER Kigali</b><span>Workspace</span></div>
            <ChevronDown size={15} />
          </button>
          {workspaceMenuOpen && <div className="workspace-menu" role="menu">
            <div className="workspace-menu-user">{viewProfile.fullName}</div>
            <button className="workspace-menu-item" role="menuitem" onClick={signOutFromWorkspace}>
              <LogOut size={15} /> Log out
            </button>
          </div>}
        </div>
        <div className="nav-caption">WORKSPACE</div>
        <nav className="primary-nav">
          {visibleNav.map(({ label, icon: Icon }) => (
            <button key={label} className={`nav-link ${activePage === label ? 'active' : ''}`} onClick={() => { setActivePage(label); setMobileNav(false) }}>
              <Icon size={18} strokeWidth={1.8} /><span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="nav-caption tools-caption">MANAGEMENT</div>
        <nav className="primary-nav">
          <button className={`nav-link ${activePage === 'Team & access' ? 'active' : ''}`} onClick={() => { setActivePage('Team & access'); setMobileNav(false) }}><BriefcaseBusiness size={18} /><span>Team & access</span></button>
        </nav>
        <div className="sidebar-bottom">
          <button className="profile" onClick={signOutFromWorkspace}><div className="avatar">{viewProfile.fullName.split(/\s+/).map(part => part[0]).slice(0, 2).join('').toUpperCase()}</div><div className="profile-copy"><b>{viewProfile.fullName}</b><span>{demoProfile ? 'Demo mode · Exit' : roleLabels[viewProfile.role]}</span></div><LogOut size={16} /></button>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <button className="icon-btn mobile-menu" onClick={() => setMobileNav(true)} aria-label="Open menu"><Menu size={20} /></button>
          <div className="breadcrumb">MANIFER Kigali <span>/</span> <b>{activePage}</b></div>
          <div className="topbar-right">
            <div className={`live-status ${online ? '' : 'offline'}`}><span /> {demoProfile ? 'Demo view' : stockSyncing ? 'Syncing…' : online ? `Online · ${pendingStockCount} pending` : `Offline · ${pendingStockCount} pending`}</div>
            {!demoProfile && !online && <span className="offline-indicator"><span /> Offline</span>}
            {!demoProfile && updateAvailable && <button className="button button-secondary install-button" onClick={() => {
              reloadAfterUpdate.current = true
              navigator.serviceWorker.controller?.postMessage({ type: 'SKIP_WAITING' })
            }}>Update ready</button>}
            {!demoProfile && viewProfile.role === 'boss' && stockConflictCount > 0 && <button className="button button-review-conflicts" onClick={() => setActivePage('Offline stock')}>{stockConflictCount} stock conflict{stockConflictCount === 1 ? '' : 's'}</button>}
            {!demoProfile && !isStandalone && !installPrompt && isIosDevice && <button className="button button-secondary install-button" onClick={() => setIosInstallGuide(true)}><Download size={14} /> Install</button>}
            {!demoProfile && installPrompt && <button className="button button-secondary install-button" onClick={() => {
              const prompt = installPrompt
              void prompt.prompt().then(() => prompt.userChoice).then(() => setInstallPrompt(null)).catch(error => setNotice(`Could not open the install prompt: ${errorText(error)}`))
            }}><Download size={14} /> Install app</button>}
            <NotificationsMenu
              lowStock={lowStock}
              outOfStock={outOfStock}
              inventoryActivities={inventoryActivities}
              vouchers={viewVouchers}
              role={viewProfile.role}
              isDemo={Boolean(demoProfile)}
              onNavigate={page => { setActivePage(page); setMobileNav(false) }}
            />
            <div className="top-avatar">{viewProfile.fullName.split(/\s+/).map(part => part[0]).slice(0, 2).join('').toUpperCase()}</div>
          </div>
        </header>
        <div className="page-content">
          {demoProfile &&           <div className="demo-banner"><b>DEMO MODE</b><span>Sample data only. Changes are off and will not be saved.</span><button onClick={() => { setDemoProfile(null); setActivePage('Overview') }}>Exit demo</button></div>}
          {activePage === 'Overview' && <Dashboard products={viewProducts} vouchers={viewVouchers} ledger={viewLedger} lowStock={lowStock} onNavigate={setActivePage} onCreate={() => setShowVoucher(true)} canCreate={canIssue} isDemo={Boolean(demoProfile)} />}
          {activePage === 'Inventory' && <Inventory products={viewProducts.filter(product => `${product.name} ${product.sku} ${product.category}`.toLowerCase().includes(query.toLowerCase()))} query={query} setQuery={setQuery} onAdd={() => { setEditingProduct(null); setShowProduct(true) }} onEdit={product => { setEditingProduct(product); setShowProduct(true) }} onImport={file => { void importProducts(file) }} canManage={canManageProducts} />}
          {activePage === 'Stock In' && !demoProfile && viewProfile.role === 'storekeeper' && <StockIn products={viewProducts} onSubmit={receiveStock} saving={saving} />}
          {activePage === 'Stock Out' && <VoucherList vouchers={viewVouchers} onCreate={type => { setInitialVoucherType(type || null); setShowVoucher(true) }} onSettle={setPayingVoucher} canCreate={canIssue} canSettle={!demoProfile && (viewProfile.role === 'storekeeper' || viewProfile.role === 'sales')} isDemo={Boolean(demoProfile)} />}
          {activePage === 'Returns' && <Returns vouchers={viewVouchers} onReturn={confirmReturn} canReturn={!demoProfile && viewProfile.role === 'storekeeper'} />}
          {activePage === 'Cash records' && (viewProfile.role === 'boss' || viewProfile.role === 'storekeeper') && <CashLedger ledger={viewLedger} />}
          {activePage === 'Reports' && <Reports products={viewProducts} vouchers={viewVouchers} />}
          {activePage === 'Team & access' && <RoleResponsibilities currentRole={viewProfile.role} client={client} canManageUsers={!demoProfile && viewProfile.role === 'boss'} />}
          {!demoProfile && (viewProfile.role === 'boss' || viewProfile.role === 'storekeeper') && <OfflineStock hidden={activePage !== 'Offline stock'} profile={viewProfile} products={viewProducts} onProductsRefreshed={setProducts} onNotice={setNotice} onQueueCountChanged={setPendingStockCount} onSyncStateChange={setStockSyncing} onConflictCountChanged={setStockConflictCount} />}
        </div>
      </main>
      {showVoucher && !demoProfile && <VoucherModal products={viewProducts} role={viewProfile.role} initialType={initialVoucherType} onClose={() => setShowVoucher(false)} onSubmit={createVoucher} saving={saving} />}
      {showProduct && !demoProfile && <ProductModal product={editingProduct} onClose={() => { setShowProduct(false); setEditingProduct(null) }} onSubmit={saveProduct} saving={saving} />}
      {payingVoucher && !demoProfile && <SettlementModal voucher={payingVoucher} onClose={() => setPayingVoucher(null)} onSubmit={settleVoucher} saving={saving} />}
      {iosInstallGuide && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setIosInstallGuide(false) }}><div className="modal ios-install-modal" role="dialog" aria-modal="true" aria-labelledby="ios-install-title"><div className="modal-heading"><div><h2 id="ios-install-title">Install MANIFER</h2><p>Add MANIFER to your iPhone or iPad home screen.</p></div><button className="icon-btn" onClick={() => setIosInstallGuide(false)} aria-label="Close install instructions"><X size={17} /></button></div><ol><li>Tap the <b>Share</b> button in Safari.</li><li>Scroll down and choose <b>Add to Home Screen</b>.</li><li>Tap <b>Add</b> to finish.</li></ol><div className="modal-actions"><button className="button button-primary" onClick={() => setIosInstallGuide(false)}>Got it</button></div></div></div>}
      {notice && <div className="toast"><Check size={17} />{notice}<button onClick={() => setNotice('')} aria-label="Dismiss"><X size={15} /></button></div>}
    </div>
  )
}

function NotificationsMenu({ lowStock, outOfStock, inventoryActivities, vouchers, role, isDemo, onNavigate }: {
  lowStock: Product[]
  outOfStock: Product[]
  inventoryActivities: InventoryActivity[]
  vouchers: Voucher[]
  role: UserProfile['role']
  isDemo: boolean
  onNavigate: (page: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [soundEnabled, setSoundEnabled] = useState(getLowStockSoundPreference)
  const [alarmPlaying, setAlarmPlaying] = useState(false)
  const [soundError, setSoundError] = useState('')
  const previousLowStockIds = useRef(new Set<string>())
  const previousOutOfStockIds = useRef(new Set<string>())
  const alarmStopRef = useRef<(() => void) | null>(null)
  const alarmStartRef = useRef<Promise<void> | null>(null)
  const alarmRequestRef = useRef(0)
  const canSeeLowStock = role === 'boss' || role === 'storekeeper'
  const canSeeInventoryUpdates = role === 'boss' || role === 'storekeeper'
  const pendingReturns = vouchers.filter(item => item.returnable && !item.returned && item.type !== 'Stock in')
  const unpaidVouchers = vouchers.filter(item => item.type === 'External sale' && item.balance > 0)

  const startAlarm = useCallback(async () => {
    if (alarmStopRef.current) return
    if (alarmStartRef.current) return alarmStartRef.current
    const request = ++alarmRequestRef.current
    let pending: Promise<void>
    pending = startLowStockAlarm().then(alarm => {
      if (request !== alarmRequestRef.current) {
        alarm.stop()
        return
      }
      alarmStopRef.current = alarm.stop
      setAlarmPlaying(true)
    }).finally(() => {
      if (alarmStartRef.current === pending) alarmStartRef.current = null
    })
    alarmStartRef.current = pending
    return pending
  }, [])

  const stopAlarm = useCallback(() => {
    alarmRequestRef.current += 1
    alarmStopRef.current?.()
    alarmStopRef.current = null
    alarmStartRef.current = null
    setAlarmPlaying(false)
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem('manifer-low-stock-sound', soundEnabled ? 'on' : 'off')
    } catch (error) {
      setSoundError(`Could not save your sound setting: ${errorText(error)}`)
    }
  }, [soundEnabled])

  useEffect(() => () => {
    alarmRequestRef.current += 1
    alarmStopRef.current?.()
  }, [])

  useEffect(() => {
    const currentLowIds = new Set(lowStock.map(product => product.id))
    const currentOutIds = new Set(outOfStock.map(product => product.id))
    const newlyLow = [...currentLowIds].some(id =>
      !previousLowStockIds.current.has(id) && !previousOutOfStockIds.current.has(id),
    )
    const newlyOut = [...currentOutIds].some(id => !previousOutOfStockIds.current.has(id))
    previousLowStockIds.current = currentLowIds
    previousOutOfStockIds.current = currentOutIds
    if (soundEnabled && canSeeLowStock && (newlyLow || newlyOut)) {
      void startAlarm().catch(error => {
        setSoundError(`Could not play the alarm: ${errorText(error)}`)
      })
    }
  }, [lowStock, outOfStock, soundEnabled, canSeeLowStock, startAlarm])

  async function toggleSound(): Promise<void> {
    if (soundEnabled) {
      setSoundEnabled(false)
      stopAlarm()
      return
    }
    setSoundError('')
    try {
      if (canSeeLowStock && (lowStock.length > 0 || outOfStock.length > 0)) await startAlarm()
      setSoundEnabled(true)
    } catch (error) {
      setSoundError(`Could not play the alarm: ${errorText(error)}`)
    }
  }

  async function startAlarmFromClick(): Promise<void> {
    setSoundError('')
    try {
      await startAlarm()
    } catch (error) {
      setSoundError(`Could not play the alarm: ${errorText(error)}`)
    }
  }

  const alerts = [
    ...(canSeeLowStock && outOfStock.length > 0 ? [{
      title: 'Out of stock',
      detail: `${outOfStock.length} product${outOfStock.length === 1 ? ' is' : 's are'} unavailable.`,
      page: 'Inventory',
      count: outOfStock.length,
    }] : []),
    ...(canSeeLowStock && lowStock.length > 0 ? [{
      title: 'Low stock',
      detail: `${lowStock.length} product${lowStock.length === 1 ? ' needs' : 's need'} more stock.`,
      page: 'Inventory',
      count: lowStock.length,
    }] : []),
    ...(canSeeInventoryUpdates && inventoryActivities.length > 0 ? [{
      title: 'Inventory updates',
      detail: `${inventoryActivities.length} recent stock change${inventoryActivities.length === 1 ? '' : 's'} to review.`,
      page: 'Inventory',
      count: inventoryActivities.length,
    }] : []),
    ...((role === 'boss' || role === 'storekeeper') && pendingReturns.length > 0 ? [{
      title: 'Items to return',
      detail: `${pendingReturns.length} item${pendingReturns.length === 1 ? '' : 's'} must come back.`,
      page: 'Returns',
      count: pendingReturns.length,
    }] : []),
    ...((role === 'boss' || role === 'storekeeper' || role === 'sales') && unpaidVouchers.length > 0 ? [{
      title: 'Unpaid customer bills',
      detail: `${unpaidVouchers.length} customer bill${unpaidVouchers.length === 1 ? ' still needs' : 's still need'} payment.`,
      page: 'Stock Out',
      count: unpaidVouchers.length,
    }] : []),
  ]
  const alertCount = alerts.reduce((total, alert) => total + alert.count, 0)

  return <div className="notification-area">
    <button
      className="icon-btn notification-btn"
      aria-label={`Notifications${alertCount ? `, ${alertCount} alerts` : ''}`}
      aria-expanded={open}
      onClick={() => setOpen(value => !value)}
    >
      <Bell size={18} />
      {alertCount > 0 && <span className="notification-count">{alertCount > 99 ? '99+' : alertCount}</span>}
    </button>
    {open && <section className="notification-panel" aria-label="Notifications">
      <div className="notification-heading">
        <div><b>{role === 'boss' ? 'Inventory alerts' : 'Alerts'}</b><span>{isDemo ? 'Sample data' : 'Current data'}</span></div>
        <div className="notification-actions">
          {canSeeLowStock && <button
            className={`notification-sound ${soundEnabled ? 'enabled' : ''}`}
            aria-pressed={soundEnabled}
            onClick={() => { void toggleSound() }}
          >
            {soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
            {soundEnabled ? 'Disable sound' : 'Enable sound'}
          </button>}
          {soundEnabled && !alarmPlaying && (lowStock.length > 0 || outOfStock.length > 0) && <button className="notification-start-alarm" onClick={() => { void startAlarmFromClick() }}>Start alarm</button>}
          {alarmPlaying && <button className="notification-stop-alarm" onClick={stopAlarm}>Stop alarm</button>}
          <button className="notification-close" onClick={() => setOpen(false)} aria-label="Close alerts"><X size={15} /></button>
        </div>
      </div>
      {canSeeLowStock && outOfStock.length > 0 && <section className="low-stock-alerts out-of-stock-alerts" aria-label="Out-of-stock alert">
        <div className="low-stock-alert-heading">
          <b>Out of stock — urgent</b>
          <span>{outOfStock.length} product{outOfStock.length === 1 ? '' : 's'}</span>
        </div>
        <button className="out-of-stock-review" onClick={() => { onNavigate('Inventory'); setOpen(false) }}>
          {outOfStock.length} product{outOfStock.length === 1 ? ' is' : 's are'} unavailable. Review stock in Inventory.
        </button>
      </section>}
      {canSeeLowStock && lowStock.length > 0 && <section className="low-stock-alerts" aria-label="Low stock products">
        <div className="low-stock-alert-heading">
          <b>Low stock — action needed</b>
          <span>{lowStock.length} product{lowStock.length === 1 ? '' : 's'}</span>
        </div>
        {lowStock.map(product => <button
          key={product.id}
          className="low-stock-alert-item"
          onClick={() => { onNavigate('Inventory'); setOpen(false) }}
        >
          <span className="low-stock-product-name">{product.name}</span>
          <span className="low-stock-product-qty">
            Remaining <b>{product.qty} {product.unit}</b>
            <small>Low-stock level: {product.threshold} {product.unit}</small>
          </span>
        </button>)}
      </section>}
      {canSeeInventoryUpdates && inventoryActivities.length > 0 && <section className="inventory-activity-alerts" aria-label="Recent inventory updates">
        <div className="low-stock-alert-heading"><b>Recent inventory updates</b><span>{inventoryActivities.length}</span></div>
        <div className="notification-list">{inventoryActivities.slice(0, 8).map(activity => (
          <button key={activity.id} className="notification-item" onClick={() => { onNavigate('Inventory'); setOpen(false) }}>
            <span className={`notification-alert-icon ${activity.severity}`}><CircleAlert size={16} /></span>
            <span><b>{activity.title}</b><small>{activity.detail}</small></span>
            <ArrowRight size={14} />
          </button>
        ))}</div>
      </section>}
      {soundError && <p className="notification-sound-error" role="alert">{soundError}</p>}
      {alertCount === 0
        ? <p className="notification-empty">No alerts right now.</p>
        : <div className="notification-list">{alerts.map(alert => (
          <button key={alert.title} className="notification-item" onClick={() => { onNavigate(alert.page); setOpen(false) }}>
            <span className="notification-alert-icon"><CircleAlert size={16} /></span>
            <span><b>{alert.title}</b><small>{alert.detail}</small></span>
            <ArrowRight size={14} />
          </button>
        ))}</div>}
    </section>}
  </div>
}

function LoadingScreen({ label }: { label: string }) {
  return <main className="connection-screen"><div className="connection-card"><div className="brand-mark"><img src="/manifer-logo.jpg" alt="MANIFER logo" /></div><h1>MANIFER</h1><p>{label}</p></div></main>
}

function ConnectionMessage({ message, onRetry, onSignOut }: { message: string; onRetry?: () => void; onSignOut?: () => void }) {
  return <main className="connection-screen"><div className="connection-card"><div className="brand-mark"><img src="/manifer-logo.jpg" alt="MANIFER logo" /></div><h1>MANIFER</h1><p>{message}</p><div className="connection-actions">{onRetry && <button className="button button-primary" onClick={onRetry}>Retry connection</button>}{onSignOut && <button className="button button-secondary" onClick={onSignOut}>Sign out</button>}</div></div></main>
}

function LoginScreen({ client }: { client: Auth | null }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  async function signIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setLoading(true)
    setError('')
    try {
      if (!client) throw new Error(firebaseConfigError || 'Firebase is not configured.')
      await signInWithEmailAndPassword(client, email.trim(), password)
    } catch (signInError) {
      setError(errorText(signInError))
    } finally {
      setLoading(false)
    }
  }
  return <main className="connection-screen"><div className="login-card"><div className="login-brand"><div className="brand-mark"><img src="/manifer-logo.jpg" alt="MANIFER logo" /></div><div><strong>MANIFER</strong><small>PRINTING HOUSE</small></div></div><h1>Sign in</h1><p>Sign in to MANIFER.</p>{client ? <form onSubmit={signIn}><label className="form-label">Email<input type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} required /></label><label className="form-label">Password<input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required /></label>{error && <div className="login-error">{error}</div>}<button className="button button-primary login-submit" disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</button></form> : <div className="login-error">{firebaseConfigError || 'The database is not set up. Live sign-in is not ready.'}</div>}</div></main>
}

function PageHeading({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: React.ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{action}</div>
}

function RoleResponsibilities({ currentRole, client, canManageUsers }: { currentRole: UserProfile['role']; client: Auth | null; canManageUsers: boolean }) {
  return <>
    <PageHeading eyebrow="TEAM & ROLES" title="Team roles" description="See what each person can do and what work they do." />
    <div className="roles-grid">{roleResponsibilities.map(item => (
      <section className={`panel role-card ${item.role === currentRole ? 'role-card-current' : ''}`} key={item.role}>
        <div className="role-card-heading"><div><span className="eyebrow">MANIFER ROLE</span><h2>{roleLabels[item.role]}</h2></div>{item.role === currentRole && <span className="role-current-badge">Your role</span>}</div>
        <p className="role-access">{item.access}</p>
        <ul>{item.responsibilities.map(responsibility => <li key={responsibility}>{responsibility}</li>)}</ul>
      </section>
    ))}</div>
    <div className="role-note"><CircleAlert size={17} /><p><b>Adding users:</b> Only the Boss can add users and choose their roles. The Production Lead manages production work, not user access. Boss approval for large stock changes and cancelled slips is not yet in the app.</p></div>
    {canManageUsers && client
      ? <CreateUserForm client={client} />
      : <section className="panel account-access-note"><h2>User accounts</h2><p>Only the Boss can add users and choose roles. Ask the Boss if you need an account or a new role.</p></section>}
  </>
}

function CreateUserForm({ client }: { client: Auth }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  async function createAccount(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const formData = new FormData(form)
    const fullName = String(formData.get('fullName') || '').trim()
    const email = String(formData.get('email') || '').trim()
    const department = String(formData.get('department') || '').trim()
    const role = String(formData.get('role') || '')
    const roleLabel = Object.entries(roleLabels).find(([value]) => value === role)?.[1]
    const password = String(formData.get('password') || '')
    const confirmation = String(formData.get('confirmation') || '')

    setError('')
    setSuccess('')
    if (password.length < 12) {
      setError('Use a password with 12 or more characters.')
      return
    }
    if (password !== confirmation) {
      setError('The passwords do not match.')
      return
    }
    if (!roleLabel) {
      setError('Choose a role from the list.')
      return
    }

    setSaving(true)
    try {
      if (!client.currentUser) throw new Error('Sign in as the Boss to add users.')
      await callFirebaseApi('createUser', { fullName, email, department, role, password })
      form.reset()
      setSuccess(`Added ${fullName} as ${roleLabel}. Share the first password in a private message.`)
    } catch (createError) {
      setError(errorText(createError))
    } finally {
      setSaving(false)
    }
  }

  return <section className="panel create-user-panel">
    <div className="create-user-heading"><div><span className="eyebrow">BOSS ONLY</span><h2>Add a user</h2><p>Create a login and choose what the person can do.</p></div><div className="role-user-icon"><BriefcaseBusiness size={18} /></div></div>
    <form className="create-user-form" onSubmit={event => { void createAccount(event) }}>
      <label className="form-label">Full name<input name="fullName" autoComplete="name" maxLength={120} required /></label>
      <label className="form-label">Email<input name="email" type="email" autoComplete="email" maxLength={254} required /></label>
      <div className="form-row">
        <label className="form-label grow">Department<input name="department" maxLength={100} placeholder="e.g. Production" /></label>
        <label className="form-label grow">Role<select name="role" defaultValue="production">{Object.entries(roleLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      <div className="form-row">
        <label className="form-label grow">First password<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /></label>
        <label className="form-label grow">Type it again<input name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={128} required /></label>
      </div>
      <p className="password-help">Use a new password with 12 or more characters. Share it in a private message.</p>
      {error && <div className="login-error">{error}</div>}
      {success && <div className="account-success">{success}</div>}
      <button className="button button-primary" disabled={saving}>{saving ? 'Adding user…' : 'Add user'}</button>
    </form>
  </section>
}

function Dashboard({ products, vouchers, ledger, lowStock, onNavigate, onCreate, canCreate, isDemo }: { products: Product[]; vouchers: Voucher[]; ledger: LedgerEntry[]; lowStock: Product[]; onNavigate: (page: string) => void; onCreate: () => void; canCreate: boolean; isDemo: boolean }) {
  const [period, setPeriod] = useState<'month' | 'all'>('month')
  const [weekPeriod, setWeekPeriod] = useState<'current' | 'previous'>('current')
  const periodVouchers = period === 'month' ? vouchers.filter(item => isInCurrentMonth(item.createdAt)) : vouchers
  const periodLedger = period === 'month' ? ledger.filter(item => isInCurrentMonth(item.createdAt)) : ledger
  const stockValue = products.reduce((sum, product) => sum + product.qty * product.cost, 0)
  const ledgerCashIn = periodLedger.filter(item => item.entryType === 'CASH_IN').reduce((sum, entry) => sum + entry.amount, 0)
  const cashIn = ledger.length ? ledgerCashIn : periodVouchers.filter(item => item.type === 'External sale').reduce((sum, voucher) => sum + voucher.paid, 0)
  const cashOut = periodLedger.filter(item => item.entryType === 'CASH_OUT').reduce((sum, entry) => sum + entry.amount, 0)
  const openBalances = vouchers.filter(item => item.type === 'External sale' && item.balance > 0).length
  const inStockCount = products.filter(product => product.qty > product.threshold).length
  const lowStockCount = products.filter(product => product.qty > 0 && product.qty <= product.threshold).length
  const outOfStockCount = products.filter(product => product.qty === 0).length
  const stockCount = Math.max(products.length, 1)
  const chartEntries: CashChartEntry[] = ledger.length
    ? ledger.flatMap(item => item.entryType === 'CASH_IN' || item.entryType === 'CASH_OUT'
      ? [{ createdAt: item.createdAt, entryType: item.entryType, amount: item.amount }]
      : [])
    : vouchers.filter(item => item.type === 'External sale' && item.paid > 0)
      .map(item => ({ createdAt: item.createdAt, entryType: 'CASH_IN', amount: item.paid }))
  const selectedWeekStart = startOfWeek(new Date(), weekPeriod === 'current' ? 0 : 1)
  const weekEntries = entriesInWeek(chartEntries, selectedWeekStart)
  const weekCashIn = weekEntries.filter(item => item.entryType === 'CASH_IN').reduce((sum, item) => sum + item.amount, 0)
  const weekCashOut = weekEntries.filter(item => item.entryType === 'CASH_OUT').reduce((sum, item) => sum + item.amount, 0)
  return <>
    <PageHeading eyebrow={isDemo ? 'SAMPLE DATA' : 'TODAY'} title="MANIFER overview" description={isDemo ? 'Sample stock, recent changes, and money.' : 'See your stock, recent changes, and money.'} action={canCreate ? <button className="button button-primary" onClick={onCreate}><Plus size={17} /> New exit slip</button> : undefined} />
    <div className="snapshot-row"><div className="snapshot-label"><span className="snapshot-dot" /> {isDemo ? 'SAMPLE DATA' : 'CURRENT DATA'} <span className="snapshot-divider" /> <span>{isDemo ? 'For example only' : 'Updated just now'}</span></div><select aria-label="Filter dashboard by date" className="date-filter" value={period} onChange={event => setPeriod(event.target.value === 'all' ? 'all' : 'month')}><option value="month">This month</option><option value="all">All time</option></select></div>
    <section className="stats-grid">
      <StatCard label="Stock value" value={money(stockValue)} note="All products" icon={<Boxes size={18} />} tone="green" trend="+8.2%" trendUp />
      <StatCard label={`Money received ${period === 'month' ? 'this month' : 'all time'}`} value={money(cashIn)} note="Customer payments" icon={<ArrowDownLeft size={18} />} tone="blue" trend="+12.4%" trendUp />
      <StatCard label={`Money paid ${period === 'month' ? 'this month' : 'all time'}`} value={money(cashOut)} note="Stock and supplier costs" icon={<ArrowUpRight size={18} />} tone="orange" trend="Stock in" />
      <StatCard label="Unpaid customer bills" value={money(vouchers.filter(item => item.type === 'External sale').reduce((sum, item) => sum + item.balance, 0))} note="Money customers still owe" icon={<CreditCard size={18} />} tone="purple" trend={`${openBalances} open`} />
    </section>
    <section className="middle-grid">
      <div className="panel activity-panel">
        <div className="panel-heading"><div><h2>Money {weekPeriod === 'current' ? 'this week' : 'last week'}</h2><p>Money received and paid</p></div><select aria-label="Filter chart by week" className="select-small" value={weekPeriod} onChange={event => setWeekPeriod(event.target.value === 'previous' ? 'previous' : 'current')}><option value="current">This week</option><option value="previous">Last week</option></select></div>
        <div className="chart-total"><strong>{money(weekCashIn + weekCashOut)}</strong><span className="trend-positive"><TrendingUp size={14} /> {isDemo ? 'Sample' : 'Live'}</span><small>payments saved</small></div>
        <CashChart entries={weekEntries} weekStart={selectedWeekStart} />
        <div className="chart-legend"><span><i className="legend-in" /> Cash in <b>{money(weekCashIn)}</b></span><span><i className="legend-out" /> Cash out <b>{money(weekCashOut)}</b></span></div>
      </div>
      <div className="panel stock-panel">
        <div className="panel-heading"><div><h2>Stock status</h2><p>Stock at a glance</p></div><button className="text-link" onClick={() => onNavigate('Inventory')}>View stock <ArrowRight size={14} /></button></div>
        <div className="stock-ring-wrap"><div className="stock-ring" style={{ background: `conic-gradient(#4c9d68 0 ${(inStockCount / stockCount) * 100}%, #e8b56e ${(inStockCount / stockCount) * 100}% ${((inStockCount + lowStockCount) / stockCount) * 100}%, #e3e7e2 ${((inStockCount + lowStockCount) / stockCount) * 100}% 100%)` }}><div><strong>{products.length}</strong><span>products</span></div></div><div className="stock-legend"><span><i className="legend-good" /> In stock <b>{inStockCount}</b></span><span><i className="legend-low" /> Low stock <b>{lowStockCount}</b></span><span><i className="legend-out" /> Out of stock <b>{outOfStockCount}</b></span></div></div>
        <div className="stock-callout"><CircleAlert size={16} /><span><b>{lowStock.length} items</b> are below the low-stock level</span><button onClick={() => onNavigate('Inventory')}>Check</button></div>
      </div>
    </section>
    <section className="lower-grid">
      <div className="panel transactions-panel">
        <div className="panel-heading"><div><h2>Recent stock changes</h2><p>Latest stock in and stock out</p></div><button className="text-link" onClick={() => onNavigate('Stock Out')}>View all <ArrowRight size={14} /></button></div>
        <div className="table-wrap"><table><thead><tr><th>SLIP</th><th>FOR</th><th>TYPE</th><th>AMOUNT</th><th>STATUS</th></tr></thead><tbody>
          {periodVouchers.slice(0, 4).map(voucher => <tr key={voucher.id}><td><button className="voucher-number" onClick={() => onNavigate('Stock Out')}>#{voucher.number}</button><small>{voucher.date}</small></td><td><span className="recipient-cell">{voucher.recipient}</span><small>{voucher.department}</small></td><td><span className={`type-dot ${voucher.type === 'External sale' ? 'external' : voucher.type === 'Stock in' ? 'stockin' : 'internal'}`} />{voucher.type}</td><td className="amount-cell">{money(voucher.total)}</td><td><Status status={voucher.status} /></td></tr>)}
          {periodVouchers.length === 0 && <tr><td colSpan={5} className="empty-state">No stock changes in this period.</td></tr>}
        </tbody></table></div>
      </div>
      <div className="panel lowstock-panel">
        <div className="panel-heading"><div><h2>Low stock</h2><p>Order more before you run out</p></div><span className="count-badge">{lowStock.length}</span></div>
        <div className="attention-list">{lowStock.slice(0, 4).map(product => <div className="attention-item" key={product.id}><div className={`product-icon ${product.color}`}><FileSpreadsheet size={16} /></div><div className="attention-copy"><b>{product.name}</b><span>{product.sku}</span></div><div className="stock-amount"><b>{product.qty} <small>{product.unit}</small></b><span>min. {product.threshold}</span></div></div>)}</div>
        <button className="panel-footer-link" onClick={() => onNavigate('Inventory')}>View all low-stock items <ArrowRight size={14} /></button>
      </div>
    </section>
  </>
}

function StatCard({ label, value, note, icon, tone, trend, trendUp }: { label: string; value: string; note: string; icon: React.ReactNode; tone: string; trend: string; trendUp?: boolean }) {
  return <div className="stat-card"><div className="stat-top"><span>{label}</span><i className={`stat-icon ${tone}`}>{icon}</i></div><strong className="stat-value">{value}</strong><div className="stat-bottom"><span>{note}</span><em className={trendUp ? 'trend-positive' : 'trend-neutral'}>{trendUp && <TrendingUp size={13} />}{trend}</em></div></div>
}

function CashChart({ entries, weekStart }: { entries: CashChartEntry[]; weekStart: Date }) {
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(weekStart)
    date.setDate(date.getDate() + index)
    const dayStart = date.getTime()
    const nextDay = new Date(date)
    nextDay.setDate(nextDay.getDate() + 1)
    const dayEnd = nextDay.getTime()
    const dayEntries = entries.filter(entry => entry.createdAt >= dayStart && entry.createdAt < dayEnd)
    return {
      label: date.toLocaleDateString(undefined, { weekday: 'short' }),
      income: dayEntries.filter(entry => entry.entryType === 'CASH_IN').reduce((sum, entry) => sum + entry.amount, 0),
      expense: dayEntries.filter(entry => entry.entryType === 'CASH_OUT').reduce((sum, entry) => sum + entry.amount, 0),
    }
  })
  const maxAmount = Math.max(1, ...days.map(day => day.income + day.expense))
  const axisValue = (ratio: number) => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 0 }).format(maxAmount * ratio)
  return <div className="chart"><div className="chart-y"><span>{axisValue(1)}</span><span>{axisValue(2 / 3)}</span><span>{axisValue(1 / 3)}</span><span>0</span></div><div className="chart-area"><div className="chart-grid"><i /><i /><i /><i /></div><div className="chart-bars">{days.map((day, index) => <div className="bar-group" key={index}><div className="bar-pair"><i style={{ height: `${day.income / maxAmount * 100}%` }} /><i style={{ height: `${day.expense / maxAmount * 100}%` }} /></div><span>{day.label}</span></div>)}</div></div></div>
}

function Status({ status }: { status: string }) {
  const css = status === 'Completed' ? 'complete' : status === 'Partial payment' ? 'partial' : status === 'Pending return' ? 'pending' : status === 'Pending stock' ? 'stockout' : 'neutral'
  return <span className={`status-pill ${css}`}><i />{status}</span>
}

function Inventory({ products, query, setQuery, onAdd, onEdit, onImport, canManage }: { products: Product[]; query: string; setQuery: (value: string) => void; onAdd: () => void; onEdit: (product: Product) => void; onImport: (file: File) => void; canManage: boolean }) {
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [category, setCategory] = useState('All categories')
  const [stockStatus, setStockStatus] = useState<'all' | 'low' | 'out' | 'in'>('all')
  const categories = ['All categories', 'Large Format', 'Promotional Items', 'Stationery', 'Gift Sets']
  const rows = products.filter(item => {
    if (category !== 'All categories' && item.category !== category) return false
    if (stockStatus === 'low') return item.qty > 0 && item.qty <= item.threshold
    if (stockStatus === 'out') return item.qty <= 0
    if (stockStatus === 'in') return item.qty > item.threshold
    return true
  })
  const activeFilters = Number(category !== 'All categories') + Number(stockStatus !== 'all') + Number(query.trim() !== '')
  const clearFilters = () => {
    setCategory('All categories')
    setStockStatus('all')
    setQuery('')
    setFiltersOpen(false)
  }
  const stockStatusOptions = [
    { value: 'all', label: 'All stock' },
    { value: 'low', label: 'Low stock' },
    { value: 'out', label: 'Out of stock' },
    { value: 'in', label: 'In stock' },
  ] as const
  return <>
    <PageHeading eyebrow="STOCK" title="Inventory" description="See stock, prices, and what needs to be ordered." action={canManage ? <><label className="button button-secondary import-button"><ArrowDownToLine size={16} /> Upload stock file<input type="file" accept=".csv,text/csv" onChange={event => {
      const file = event.target.files?.[0]
      if (file) onImport(file)
      event.target.value = ''
    }} /></label><button className="button button-primary" onClick={onAdd}><Plus size={17} /> Add product</button></> : undefined} />
    <div className="inventory-summary"><div><span>Products</span><b>{products.length}</b></div><div><span>Low stock</span><b className="summary-warning">{products.filter(p => p.qty <= p.threshold).length}</b></div><div><span>Stock value</span><b>{money(products.reduce((sum, p) => sum + p.qty * p.cost, 0))}</b></div></div>
    <div className="panel inventory-panel"><div className="inventory-toolbar"><div className="search-field"><Search size={16} /><input placeholder="Search by name or code..." value={query} onChange={event => setQuery(event.target.value)} /><kbd>⌘ K</kbd></div><div className="toolbar-right"><select aria-label="Filter by category" value={category} onChange={event => setCategory(event.target.value)}>{categories.map(item => <option key={item}>{item}</option>)}</select><div className="inventory-filter-wrap"><button className="button button-secondary filter-button" aria-expanded={filtersOpen} aria-haspopup="true" onClick={() => setFiltersOpen(value => !value)}><Settings2 size={15} /> Filters{activeFilters > 0 && <span className="filter-count">{activeFilters}</span>}</button>{filtersOpen && <div className="inventory-filter-menu" role="group" aria-label="Stock status filters"><b>Stock status</b>{stockStatusOptions.map(option => <button key={option.value} className={stockStatus === option.value ? 'selected' : ''} aria-pressed={stockStatus === option.value} onClick={() => { setStockStatus(option.value); setFiltersOpen(false) }}>{option.label}</button>)}<div className="inventory-filter-footer"><span>{rows.length} products</span><button onClick={clearFilters}>Clear filters</button></div></div>}</div></div></div>
      <div className="table-wrap"><table className="inventory-table"><thead><tr><th>PRODUCT</th><th>TYPE</th><th>IN STOCK</th><th>BUY PRICE</th><th>SELL PRICE</th><th>STOCK STATUS</th><th>ACTIONS</th></tr></thead><tbody>{rows.map(product => <tr key={product.id}><td><div className="product-name-cell"><div className={`product-icon ${product.color}`}><FileSpreadsheet size={16} /></div><div><b>{product.name}</b><small>{product.sku}</small></div></div></td><td>{product.category}</td><td><b>{product.qty}</b> {product.unit}</td><td>{money(product.cost)}</td><td>{money(product.price)}</td><td><div className="level-cell"><span className={product.qty <= 0 || product.qty <= product.threshold ? 'level-low' : 'level-good'}><i />{product.qty <= 0 ? 'Out of stock' : product.qty <= product.threshold ? 'Low stock' : 'In stock'}</span><small>Min. {product.threshold}</small></div></td><td>{canManage && <button className="button button-secondary edit-product-button" onClick={() => onEdit(product)}>Edit</button>}</td></tr>)}</tbody></table>{rows.length === 0 && <div className="empty-state">No products found.</div>}</div>
      <div className="table-pagination"><span>Showing <b>{rows.length}</b> of <b>{products.length}</b> products</span><div><button disabled>Previous</button><button className="page-current">1</button><button disabled>Next</button></div></div>
    </div>
  </>
}

function InternalProductionWhatsAppModal({ voucher, onClose, isDemo }: { voucher: Voucher; onClose: () => void; isDemo: boolean }) {
  const [phone, setPhone] = useState('0789899540')
  const [message, setMessage] = useState(() => internalProductionWhatsAppMessage(voucher))
  const [error, setError] = useState('')
  const [whatsAppOpened, setWhatsAppOpened] = useState(false)

  function restoreGeneratedMessage() {
    setMessage(internalProductionWhatsAppMessage(voucher))
  }

  function openWhatsApp() {
    if (isDemo) {
      setError('Demo mode is preview-only. Sign in with a team account to open WhatsApp.')
      return
    }
    if (!message.trim()) {
      setError('Enter a message before opening WhatsApp.')
      return
    }
    const digits = phone.replace(/\D/g, '')
    const recipient = digits.startsWith('00')
      ? digits.slice(2)
      : digits.startsWith('0')
        ? `250${digits.slice(1)}`
        : digits
    if (recipient.length < 8 || recipient.length > 15) {
      setError('Enter a valid phone number, including its country code if needed.')
      return
    }

    setError('')
    const url = `https://wa.me/${recipient}?text=${encodeURIComponent(message.trim())}`
    window.open(url, '_blank', 'noopener,noreferrer')
    setWhatsAppOpened(true)
  }

  return <Modal title="Notify internal production" description="Preview and customize the request message before opening WhatsApp." onClose={onClose}>
    <div className="production-request-summary">
      <div><span>Request</span><b>#{voucher.number}</b></div>
      <div><span>Department</span><b>{voucher.department}</b></div>
      <div><span>Materials</span><b>{voucher.product}</b></div>
      <div><span>Quantity requested</span><b>{voucher.quantity} {voucher.unit}</b></div>
    </div>
    <label className="form-label">Responsible person's phone number<input type="tel" value={phone} onChange={event => setPhone(event.target.value)} placeholder="0789899540" autoComplete="tel" required /></label>
    <label className="form-label">Message preview — edit before sending<textarea rows={8} value={message} onChange={event => setMessage(event.target.value)} /></label>
    <div className="production-message-tools"><span>WhatsApp will open with this message ready to send.</span><button type="button" onClick={restoreGeneratedMessage}>Restore generated message</button></div>
    {error && <p className="production-error" role="alert">{error}</p>}
    {isDemo && <p className="production-opened" role="status">Demo mode: you can preview and edit this sample message, but it will not open WhatsApp.</p>}
    {whatsAppOpened && <p className="production-opened" role="status">Opening WhatsApp. If it does not open, allow pop-ups and try again.</p>}
    <div className="modal-actions"><button type="button" className="button button-secondary" onClick={onClose}>Close</button><button type="button" className="button button-whatsapp" onClick={openWhatsApp} disabled={isDemo}><MessageCircle size={15} /> {isDemo ? 'Preview only' : 'Send via WhatsApp'}</button></div>
  </Modal>
}

function StockIn({ products, onSubmit, saving }: { products: Product[]; onSubmit: (formData: FormData) => void; saving: boolean }) {
  const [productId, setProductId] = useState(String(products[0]?.id || ''))
  const product = products.find(item => item.id === productId)
  const [quantity, setQuantity] = useState(1)
  const [cost, setCost] = useState(product?.cost || 0)
  const [price, setPrice] = useState(product?.price || 0)
  const total = quantity * cost
  function chooseProduct(id: string) {
    setProductId(id)
    const selected = products.find(item => item.id === id)
    setCost(selected?.cost || 0)
    setPrice(selected?.price || 0)
  }
  return <>
    <PageHeading eyebrow="NEW STOCK" title="Stock In" description="Add stock, set prices, and record supplier payments." />
    <div className="stockin-layout">
      <form className="panel stockin-form" onSubmit={event => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)) }}>
        <div className="panel-heading"><div><h2>Add stock</h2><p>Enter what arrived.</p></div><div className="stock-in-icon"><ArrowDownLeft size={18} /></div></div>
        <label className="form-label">Supplier<input name="supplier" placeholder="Supplier name" required /></label>
        <label className="form-label">Product<select name="product" value={productId} onChange={event => chooseProduct(event.target.value)}>{products.map(item => <option key={item.id} value={item.id}>{item.name} — current stock: {item.qty} {item.unit}</option>)}</select></label>
        <div className="form-row">
          <label className="form-label grow">Amount ({product?.unit || 'pieces'})<input name="quantity" type="number" min="0.001" step="0.001" value={quantity} onChange={event => setQuantity(Math.max(0, Number(event.target.value)))} required /></label>
          <label className="form-label grow">Buy price per item (RWF)<input name="cost" type="number" min="0" value={cost} onChange={event => setCost(Math.max(0, Number(event.target.value)))} required /></label>
        </div>
        <div className="form-row">
          <label className="form-label grow">Sell price per item (RWF)<input name="price" type="number" min="0" value={price} onChange={event => setPrice(Math.max(0, Number(event.target.value)))} required /></label>
          <label className="form-label grow">Amount paid to supplier (RWF)<input name="paid" type="number" min="0" placeholder="0 if not paid" /></label>
        </div>
        <div className="stockin-total"><span>Total cost</span><strong>{money(total)}</strong><small>{quantity} {product?.unit || 'pieces'} × {money(cost)} per item</small></div>
        <button className="button button-primary stockin-submit" disabled={saving}><ArrowDownLeft size={16} /> {saving ? 'Saving…' : 'Add stock'}</button>
      </form>
      <div className="stockin-side">
        <div className="panel stockin-help"><div className="help-icon"><Sparkles size={16} /></div><h3>What changes?</h3><ul><li>The amount is added to stock.</li><li>Buy and sell prices are saved.</li><li>Supplier payments are added to Money paid.</li></ul></div>
        <div className="panel stockin-help"><div className="help-icon"><Boxes size={16} /></div><h3>Products</h3><p>{products.length} products are ready. You can change them in Inventory.</p></div>
      </div>
    </div>
  </>
}

function VoucherList({ vouchers, onCreate, onSettle, canCreate, canSettle, isDemo }: { vouchers: Voucher[]; onCreate: (type?: 'internal' | 'external') => void; onSettle: (voucher: Voucher) => void; canCreate: boolean; canSettle: boolean; isDemo: boolean }) {
  const [filter, setFilter] = useState('All slips')
  const [notificationVoucher, setNotificationVoucher] = useState<Voucher | null>(null)
  const internalProductionView = filter === 'Internal Production'
  const rows = filter === 'All slips'
    ? vouchers
    : vouchers.filter(item => item.type === (filter === 'Customer sales' ? 'External sale' : filter === 'Stock In' ? 'Stock in' : 'Internal production'))
  return <>
    <PageHeading eyebrow={internalProductionView ? 'INTERNAL PRODUCTION' : 'STOCK OUT'} title={internalProductionView ? 'Internal Production' : 'Stock Out'} description={internalProductionView ? 'Review production requests and notify the responsible person.' : 'Give stock to a team or a customer.'} action={canCreate ? <button className="button button-primary" onClick={() => onCreate(internalProductionView ? 'internal' : undefined)}><Plus size={17} /> {internalProductionView ? 'New production request' : 'New exit slip'}</button> : undefined} />
    <div className="inventory-summary voucher-summary"><div><span>Slips</span><b>{vouchers.length}</b></div><div><span>Production</span><b>{vouchers.filter(v => v.type === 'Internal production').length}</b></div><div><span>Customer sales</span><b>{vouchers.filter(v => v.type === 'External sale').length}</b></div></div>
    <div className="panel inventory-panel"><div className="inventory-toolbar"><div className="tab-switch">{['All slips', 'Internal Production', 'Customer sales', 'Stock In'].map(item => <button key={item} className={filter === item ? 'selected' : ''} onClick={() => setFilter(item)}>{item}</button>)}</div><button className="button button-secondary"><ArrowDownToLine size={15} /> Save file</button></div>
      <div className="table-wrap"><table><thead><tr><th>SLIP</th><th>FOR</th><th>ITEM</th><th>DATE</th><th>TOTAL</th><th>PAID</th><th>OWED</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>{rows.map(item => <tr key={item.id}><td><span className="voucher-number">#{item.number}</span><small>{item.type}</small></td><td><b>{item.recipient}</b><small>{item.department}</small></td><td>{item.product}</td><td>{item.date}</td><td className="amount-cell">{money(item.total)}</td><td>{money(item.paid)}</td><td>{money(item.balance)}</td><td><Status status={item.status} /></td><td><div className="voucher-row-actions">{item.type === 'Internal production' && item.status !== 'Void' && <button className="button button-whatsapp" onClick={() => setNotificationVoucher(item)}><MessageCircle size={13} /> {isDemo ? 'Preview WhatsApp' : 'Send via WhatsApp'}</button>}{canSettle && item.type === 'External sale' && item.balance > 0 && <button className="button button-return" onClick={() => onSettle(item)}>Add payment</button>}</div></td></tr>)}</tbody></table>{rows.length === 0 && <div className="empty-state">No slips yet.</div>}</div>
    </div>
    {notificationVoucher && <InternalProductionWhatsAppModal key={notificationVoucher.id} voucher={notificationVoucher} onClose={() => setNotificationVoucher(null)} isDemo={isDemo} />}
  </>
}

function Returns({ vouchers, onReturn, canReturn }: { vouchers: Voucher[]; onReturn: (voucherId: string) => void; canReturn: boolean }) {
  const pending = vouchers.filter(item => item.returnable && !item.returned && item.type !== 'Stock in')
  return <>
    <PageHeading eyebrow="ITEMS TO RETURN" title="Returns" description="See what must come back. Add items to stock when they are returned." />
    <div className="panel inventory-panel"><div className="panel-heading section-heading"><div><h2>Waiting to come back</h2><p>Items marked to be returned on an exit slip</p></div><span className="count-badge">{pending.length}</span></div>
      {pending.length === 0 ? <div className="empty-state">No items are waiting to be returned.</div> : <div className="table-wrap"><table><thead><tr><th>ITEM</th><th>TAKEN BY</th><th>SLIP</th><th>DATE</th><th>AMOUNT OUT</th><th /></tr></thead><tbody>{pending.map(item => <tr key={item.id}><td><b>{item.product}</b><small>Must be returned</small></td><td>{item.recipient}</td><td><span className="voucher-number">#{item.number}</span></td><td>{item.date}</td><td><b>{item.returnQuantity}</b> {item.unit}</td><td>{canReturn && <button className="button button-return" onClick={() => onReturn(item.id)}><Check size={14} /> Add back to stock</button>}</td></tr>)}</tbody></table></div>}
    </div>
  </>
}

function CashLedger({ ledger }: { ledger: LedgerEntry[] }) {
  const [period, setPeriod] = useState<'month' | 'all'>('month')
  const visibleLedger = period === 'month' ? ledger.filter(item => isInCurrentMonth(item.createdAt)) : ledger
  const entries = visibleLedger.map(entry => ({
    ...entry,
    label: entry.entryType === 'CASH_IN' ? 'Cash in' : entry.entryType === 'CASH_OUT' ? 'Cash out' : entry.entryType === 'RETURN_BACK' ? 'Return back' : 'Stock adjustment',
  }))
  const totalIn = entries.filter(item => item.entryType === 'CASH_IN').reduce((sum, item) => sum + item.amount, 0)
  const totalOut = entries.filter(item => item.entryType === 'CASH_OUT').reduce((sum, item) => sum + item.amount, 0)
  const periodLabel = period === 'month' ? 'this month' : 'all time'
  return <>
    <PageHeading eyebrow="MONEY" title="Cash records" description="See money paid by customers and money paid to suppliers." action={<button className="button button-secondary" onClick={() => window.print()}><Printer size={15} /> Print</button>} />
    <div className="stats-grid cash-stats"><StatCard label="Money received" value={money(totalIn)} note={periodLabel} icon={<ArrowDownLeft size={18} />} tone="green" trend="+12.4%" trendUp /><StatCard label="Money paid" value={money(totalOut)} note={periodLabel} icon={<ArrowUpRight size={18} />} tone="orange" trend="−4.1%" /><StatCard label="Money left" value={money(totalIn - totalOut)} note="Received minus paid" icon={<ArrowLeftRight size={18} />} tone="blue" trend="Healthy" trendUp /></div>
    <div className="panel inventory-panel"><div className="inventory-toolbar"><span className="section-description">{entries.length} payments and changes · {periodLabel}</span><select aria-label="Filter cash records by date" className="date-filter" value={period} onChange={event => setPeriod(event.target.value === 'all' ? 'all' : 'month')}><option value="month">This month</option><option value="all">All time</option></select></div><div className="table-wrap"><table><thead><tr><th>DETAILS</th><th>SLIP</th><th>DATE</th><th>TYPE</th><th>AMOUNT</th></tr></thead><tbody>{entries.map(item => <tr key={item.id}><td><div className="cash-description"><i className={item.entryType === 'CASH_IN' ? 'cash-in-icon' : 'cash-out-icon'}>{item.entryType === 'CASH_IN' ? <ArrowDownLeft size={15} /> : <ArrowUpRight size={15} />}</i><b>{item.label}</b></div><small>{item.qtyChange === null ? item.reason : `${item.reason} · Amount ${item.qtyChange > 0 ? '+' : ''}${item.qtyChange}`}</small></td><td>{item.voucherNumber ? `#${item.voucherNumber}` : '—'}</td><td>{item.date}</td><td><span className={`cash-type ${item.entryType === 'CASH_IN' ? 'cash-type-in' : item.entryType === 'CASH_OUT' ? 'cash-type-out' : 'cash-type-neutral'}`}>{item.label}</span></td><td className={`amount-cell ${item.entryType === 'CASH_IN' ? 'positive-amount' : item.entryType === 'CASH_OUT' ? 'negative-amount' : ''}`}>{money(item.amount)}</td></tr>)}</tbody></table>{entries.length === 0 && <div className="empty-state">No cash records in this period.</div>}</div></div>
  </>
}

function Reports({ products, vouchers }: { products: Product[]; vouchers: Voucher[] }) {
  const downloadCsv = () => {
    const rows = [['SKU', 'Product', 'Category', 'Quantity', 'Unit', 'Cost price', 'Selling price'], ...products.map(item => [item.sku, item.name, item.category, String(item.qty), item.unit, String(item.cost), String(item.price)])]
    const csv = rows.map(row => row.map(value => `"${value.replace(/"/g, '""')}"`).join(',')).join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'manifer-inventory.csv'
    link.click()
    URL.revokeObjectURL(url)
  }
  return <>
    <PageHeading eyebrow="REPORTS" title="Reports" description="Save or print stock and exit slip details." />
    <div className="report-grid"><div className="report-card"><div className="report-icon report-green"><Boxes size={20} /></div><h3>Stock value</h3><p>See stock amounts, buy and sell prices, and low-stock levels.</p><div className="report-meta"><span>{products.length} products</span><span>CSV file</span></div><button className="button button-secondary" onClick={downloadCsv}><ArrowDownToLine size={15} /> Save stock file</button></div><div className="report-card"><div className="report-icon report-purple"><ClipboardList size={20} /></div><h3>Exit slip list</h3><p>See who received stock, what they got, and payment details.</p><div className="report-meta"><span>{vouchers.length} slips</span><span>CSV file</span></div><button className="button button-secondary" onClick={() => { const csv = ['Slip,For,Type,Total,Paid,Status', ...vouchers.map(v => `${v.number},"${v.recipient}",${v.type},${v.total},${v.paid},${v.status}`)].join('\n'); const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); link.download = 'manifer-vouchers.csv'; link.click() }}><ArrowDownToLine size={15} /> Save slip list</button></div><div className="report-card"><div className="report-icon report-amber"><Truck size={20} /></div><h3>Supplier payments</h3><p>See stock bought and payments made to suppliers.</p><div className="report-meta"><span>By month</span><span>CSV file</span></div><button className="button button-secondary" onClick={() => window.print()}><Printer size={15} /> Print report</button></div></div>
  </>
}

function VoucherModal({ products, role, initialType, onClose, onSubmit, saving }: { products: Product[]; role: UserProfile['role']; initialType: 'internal' | 'external' | null; onClose: () => void; onSubmit: (formData: FormData) => void; saving: boolean }) {
  const [type, setType] = useState(initialType || (role === 'production' ? 'internal' : 'external'))
  const [productId, setProductId] = useState(String(products[0]?.id || ''))
  const [qty, setQty] = useState(1)
  const product = products.find(item => item.id === productId)
  const [unitPrice, setUnitPrice] = useState(role === 'production' ? products[0]?.cost || 0 : products[0]?.price || 0)
  const total = qty * unitPrice
  return <Modal title={type === 'internal' ? 'New internal production request' : 'New exit slip'} description={type === 'internal' ? 'Request materials for a production job or department.' : 'Give stock to a customer and make an exit slip.'} onClose={onClose}><form onSubmit={event => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)) }}>
    {role === 'storekeeper' && <div className="form-tabs"><button type="button" className={type === 'external' ? 'selected' : ''} onClick={() => { setType('external'); setUnitPrice(product?.price || 0) }}><ShoppingBag size={15} /> External sale</button><button type="button" className={type === 'internal' ? 'selected' : ''} onClick={() => { setType('internal'); setUnitPrice(product?.cost || 0) }}><BriefcaseBusiness size={15} /> Internal production</button></div>}
    <input type="hidden" name="type" value={type} />
    <label className="form-label">{type === 'external' ? 'Customer name' : 'Job name or department'}<input name="recipient" placeholder={type === 'external' ? 'e.g. Kigali Creative Studio' : 'e.g. Pressroom — Job #2051'} required autoFocus /></label>
    {type === 'internal' && <label className="form-label">Department<select name="department"><option>Pressroom</option><option>Sample</option><option>Design</option><option>Finishing</option></select></label>}
    <div className="form-row"><label className="form-label grow">Product<select name="product" value={productId} onChange={event => { setProductId(event.target.value); const selected = products.find(item => item.id === event.target.value); setUnitPrice(type === 'external' ? selected?.price || 0 : selected?.cost || 0) }}>{products.map(item => <option key={item.id} value={item.id}>{item.name} — {item.qty} {item.unit} left</option>)}</select></label><label className="form-label qty-field">Amount<input name="quantity" type="number" min="1" max={type === 'external' ? product?.qty || 1 : undefined} value={qty} onChange={event => setQty(Math.max(1, Number(event.target.value)))} required /></label></div>
    <label className="form-label">Price per item (RWF)<input type="number" min="0" value={unitPrice} readOnly /><small className="input-hint">Change prices in Inventory. This slip uses the saved price.</small></label>
    <label className="returnable-toggle"><input name="returnable" type="checkbox" /> This item must come back</label>
    {type === 'external' && <label className="form-label">Paid now (RWF)<input name="advance" type="number" min="0" max={total} placeholder="0" /></label>}
    <div className="modal-total"><span>{qty} × {money(unitPrice)}</span><b>Total <strong>{money(total)}</strong></b></div>
    <div className="modal-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancel</button><button className="button button-primary" disabled={saving}><Check size={16} /> {saving ? 'Saving…' : type === 'internal' ? 'Create request' : 'Create slip'}</button></div>
  </form></Modal>
}

function ProductModal({ product, onClose, onSubmit, saving }: { product: Product | null; onClose: () => void; onSubmit: (formData: FormData) => void; saving: boolean }) {
  return <Modal title={product ? 'Edit product' : 'Add product'} description={product ? 'Change the product name, stock level, or prices.' : 'Add a product to the stock list.'} onClose={onClose}><form onSubmit={event => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)) }}>
    <label className="form-label">Product name<input name="name" placeholder="e.g. Coffee mugs" defaultValue={product?.name || ''} required autoFocus /></label>
    <div className="form-row"><label className="form-label grow">Product code (SKU)<input name="sku" placeholder="e.g. MAN-MUG-003" defaultValue={product?.sku || ''} required /></label><label className="form-label grow">Type<select name="category" defaultValue={product?.category || 'Promotional Items'}><option>Large Format</option><option>Promotional Items</option><option>Stationery</option><option>Gift Sets</option></select></label></div>
    {product && <div className="product-current-qty">In stock now: <b>{product.qty} {product.unit}</b>. Use Stock In or an exit slip to change this amount.</div>}
    <div className="form-row"><label className="form-label grow">Unit<select name="unit" defaultValue={product?.unit || 'pieces'}><option>pieces</option><option>reams</option><option>sheets</option><option>rolls</option><option>meters</option><option>bottles</option></select></label><label className="form-label grow">Show low stock at<input name="threshold" type="number" min="0" step="0.001" defaultValue={product?.threshold ?? 0} /></label></div>
    <div className="form-row"><label className="form-label grow">Buy price per item (RWF)<input name="cost" type="number" min="0" defaultValue={product?.cost ?? 0} /></label><label className="form-label grow">Sell price per item (RWF)<input name="price" type="number" min="0" defaultValue={product?.price ?? 0} /></label></div>
    <div className="modal-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancel</button><button className="button button-primary" disabled={saving}>{product ? <Check size={16} /> : <Plus size={16} />}{saving ? 'Saving…' : product ? 'Save changes' : 'Add product'}</button></div>
  </form></Modal>
}

function SettlementModal({ voucher, onClose, onSubmit, saving }: { voucher: Voucher; onClose: () => void; onSubmit: (formData: FormData) => void; saving: boolean }) {
  return <Modal title={`Add payment — #${voucher.number}`} description={`Enter the payment. Amount still owed: ${money(voucher.balance)}.`} onClose={onClose}><form onSubmit={event => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)) }}>
    <label className="form-label">Amount paid (RWF)<input name="amount" type="number" min="1" max={voucher.balance} defaultValue={voucher.balance} required autoFocus /></label>
    <label className="form-label">Note<input name="reason" placeholder="e.g. Final payment" defaultValue="Customer payment" required /></label>
    <div className="modal-actions"><button type="button" className="button button-secondary" onClick={onClose}>Cancel</button><button className="button button-primary" disabled={saving}><Check size={16} /> {saving ? 'Saving…' : 'Record payment'}</button></div>
  </form></Modal>
}

function Modal({ title, description, onClose, children }: { title: string; description: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onClose])
  return <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}><div className="modal"><div className="modal-heading"><div><h2>{title}</h2><p>{description}</p></div><button className="icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button></div>{children}</div></div>
}

export default App
