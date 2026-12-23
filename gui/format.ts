// Formatting of numbers, time and durations. Pure functions.

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

/** Local time HH:MM:SS. */
export function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—"
  const d = new Date(ts)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** Duration: 350ms / 4.2s / 2m 05s / 1h 12m. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—"
  if (ms < 1000) return `${Math.round(ms)}мс`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}с`
  const totalSec = Math.round(ms / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h}ч ${pad2(m)}м`
  if (m > 0) return `${m}м ${pad2(s)}с`
  return `${s}с`
}

/** Compact number: 950 / 12.3k / 4.5M. */
export function formatNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—"
  const abs = Math.abs(n)
  if (abs < 1000) return String(Math.round(n))
  if (abs < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  if (abs < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  return `${(n / 1_000_000_000).toFixed(1)}B`
}

/** Tokens with separators. */
export function formatTokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—"
  return String(Math.round(n))
}

/** Cost in USD: $0.0042 / $1.23 / $0. */
export function formatCost(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return "—"
  if (usd === 0) return "$0"
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

/** Short path for tight spots: keeps the tail. */
export function shortenPath(path: string, maxLen: number): string {
  if (path.length <= maxLen) return path
  return "…" + path.slice(path.length - maxLen + 1)
}

/** File name from a path. */
export function baseName(path: string): string {
  const norm = path.replace(/\\/g, "/")
  const idx = norm.lastIndexOf("/")
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

/** Directory of a path (without the file name), for grouping. */
export function dirOf(path: string): string {
  const norm = path.replace(/\\/g, "/")
  const idx = norm.lastIndexOf("/")
  return idx > 0 ? norm.slice(0, idx) : ""
}