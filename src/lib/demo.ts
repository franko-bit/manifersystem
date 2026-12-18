import type { LedgerEntry, Product, UserProfile, Voucher } from './workspace'

export const demoUsers: UserProfile[] = [
  { id: 'demo-boss', fullName: 'Demo Boss', role: 'boss', department: 'Management' },
  { id: 'demo-storekeeper', fullName: 'Demo Storekeeper', role: 'storekeeper', department: 'Stores' },
  { id: 'demo-production', fullName: 'Demo Production Lead', role: 'production', department: 'Production' },
  { id: 'demo-sales', fullName: 'Demo Sales User', role: 'sales', department: 'Sales' },
]

export const demoProducts: Product[] = [
  { id: 'demo-product-1', sku: 'MAN-001', name: 'Pull up stand', category: 'Large Format', unit: 'pieces', qty: 12, threshold: 4, cost: 18500, price: 25000, color: 'purple' },
  { id: 'demo-product-2', sku: 'MAN-002', name: 'Pull up material', category: 'Large Format', unit: 'rolls', qty: 3, threshold: 5, cost: 74000, price: 92000, color: 'purple' },
  { id: 'demo-product-3', sku: 'MAN-003', name: 'Coffee mugs', category: 'Promotional Items', unit: 'pieces', qty: 85, threshold: 20, cost: 2200, price: 3500, color: 'cyan' },
  { id: 'demo-product-4', sku: 'MAN-004', name: 'Water bottles', category: 'Promotional Items', unit: 'pieces', qty: 14, threshold: 20, cost: 3800, price: 5500, color: 'cyan' },
  { id: 'demo-product-5', sku: 'MAN-005', name: 'Agenda', category: 'Stationery', unit: 'pieces', qty: 44, threshold: 15, cost: 4200, price: 6500, color: 'blue' },
  { id: 'demo-product-6', sku: 'MAN-006', name: 'Pen', category: 'Stationery', unit: 'pieces', qty: 240, threshold: 50, cost: 350, price: 700, color: 'blue' },
  { id: 'demo-product-7', sku: 'MAN-007', name: 'Gift set', category: 'Gift Sets', unit: 'pieces', qty: 8, threshold: 10, cost: 12500, price: 18000, color: 'amber' },
]

export const demoVouchers: Voucher[] = [
  {
    id: 'demo-voucher-4', number: 4852, type: 'Internal production', recipient: 'Pressroom',
    department: 'Pressroom', date: 'Dec 15, 2026, 9:05 AM', total: 0, paid: 0,
    balance: 0, status: 'Pending stock', product: 'Pull up material', quantity: 5,
    unit: 'rolls', stockAvailableAtRequest: 3, returnable: false, returned: false,
    returnItemId: null, returnQuantity: 0,
  },
  {
    id: 'demo-voucher-1', number: 4851, type: 'External sale', recipient: 'Kigali Events Ltd',
    department: 'External client', date: 'Dec 14, 2026, 10:30 AM', total: 110000, paid: 60000,
    balance: 50000, status: 'Partial payment', product: 'Pull up stand', quantity: 4,
    unit: 'pieces', returnable: false, returned: false, returnItemId: null, returnQuantity: 0,
  },
  {
    id: 'demo-voucher-2', number: 4850, type: 'Internal production', recipient: 'Pressroom',
    department: 'Pressroom', date: 'Dec 13, 2026, 2:15 PM', total: 42000, paid: 0,
    balance: 0, status: 'Completed', product: 'Agenda, Pen', quantity: 20,
    unit: 'pieces', returnable: false, returned: false, returnItemId: null, returnQuantity: 0,
  },
  {
    id: 'demo-voucher-3', number: 4849, type: 'External sale', recipient: 'Sample Studio',
    department: 'External client', date: 'Dec 12, 2026, 9:05 AM', total: 18000, paid: 18000,
    balance: 0, status: 'Pending return', product: 'Gift set', quantity: 1,
    unit: 'pieces', returnable: true, returned: false, returnItemId: 'demo-item-3', returnQuantity: 1,
  },
]

export const demoLedger: LedgerEntry[] = [
  { id: 'demo-ledger-1', voucherNumber: 4851, entryType: 'CASH_IN', amount: 60000, qtyChange: null, reason: 'Advance payment — Kigali Events Ltd', recordedBy: 'Demo Sales User', date: 'Dec 14, 2026, 10:30 AM' },
  { id: 'demo-ledger-2', voucherNumber: null, entryType: 'CASH_OUT', amount: 148000, qtyChange: null, reason: 'Supplier payment — Kigali Supplies', recordedBy: 'Demo Storekeeper', date: 'Dec 14, 2026, 9:15 AM' },
  { id: 'demo-ledger-3', voucherNumber: null, entryType: 'STOCK_ADJUSTMENT', amount: 0, qtyChange: -2, reason: 'Damaged material (sample record)', recordedBy: 'Demo Storekeeper', date: 'Dec 13, 2026, 4:00 PM' },
]
