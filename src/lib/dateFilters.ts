export function isInCurrentMonth(timestamp: number, now = new Date()): boolean {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return false
  const date = new Date(timestamp)
  return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()
}
