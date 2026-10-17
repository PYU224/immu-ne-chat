/**
 * debugLogger.ts
 * アプリ全体のデバッグログを収集・管理するシングルトン
 * BLE/Nostr/WiFi-Direct のイベントを時系列で記録
 */
import { Device } from '@capacitor/device'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { BleMesh } from '../../ble-mesh-plugin/src/index'
import { expiredLogFile, logCutoff } from './logRetention'

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS'
export type LogTag = 'BLE' | 'GATT' | 'NOSTR' | 'WIFI' | 'WIFI_AWARE' | 'WIFI_DIRECT' | 'TRANSPORT' | 'POLICY' | 'DB' | 'APP' | 'PERM' | 'E2EE' | 'DIAG'

export type TraceStage =
  | 'POLICY_EVALUATED'
  | 'QUEUED'
  | 'ROUTE_ATTEMPT'
  | 'TRANSPORT_ACCEPTED'
  | 'REMOTE_RECEIVED'
  | 'REMOTE_PROCESSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'ROUTE_BLOCKED'

export interface TraceContext {
  traceId: string
  operation: string
  stage: TraceStage
  transport?: 'ble' | 'aware' | 'nostr'
  peerPubkey?: string
  messageId?: string
  requestId?: string
  attempt?: number
  elapsedMs?: number
  outcome?: 'success' | 'failure' | 'skipped'
  reason?: string
}

export interface LogEntry {
  id: number
  ts: number          // Unix ms
  level: LogLevel
  tag: LogTag
  msg: string
  detail?: string     // スタックトレースや追加JSONなど
  sessionId: string
  monoMs: number      // 同一プロセス内の経過時間(時計補正の影響を受けない)
  trace?: TraceContext
}

export interface DeviceEnvInfo {
  /** 機種名 (例: "Pixel 7") */
  deviceModel: string
  /** OS バージョン (例: "Android 14") */
  osVersion: string
  /** 取得日時 */
  capturedAt: string
  /** 権限状態 */
  permissions: Record<string, string>
  /** アカウント公開鍵（先頭16文字） */
  accountPubkey?: string
  /** アカウント表示名 */
  accountName?: string
}

const MAX_ENTRIES = 10_000
const SESSION_FILE_PREFIX = 'immunechat-debug-session-'
/** 通信モード5種＋途中の再起動をまとめて追跡できるセッション数。 */
const PERSISTENT_SESSION_LIMIT = 10

class DebugLogger {
  private entries: LogEntry[] = []
  private counter = 0
  private listeners: (() => void)[] = []
  private readonly sessionStartedAt = Date.now()
  private readonly sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  private readonly sessionFile = `${SESSION_FILE_PREFIX}${this.sessionId}.ndjson`
  private droppedCount = 0
  private persistQueue: string[] = []
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private persistInFlight: Promise<void> | null = null
  private sessionFileInitialized = false
  private persistentRestoreCompleted = false
  private retentionDays = 30

  setRetentionDays(days: number): void {
    this.retentionDays = days
    const cutoff = logCutoff(days)
    this.entries = this.entries.filter(entry => entry.ts >= cutoff)
    this.listeners.forEach(fn => fn())
    void this.prunePersistentLogs()
  }

  /** 環境情報（ログ先頭に付与） */
  private envInfo: DeviceEnvInfo | null = null
  /** 機種名スラッグ（ファイル名用） */
  private deviceSlug = 'unknown'

  // ── 環境情報収集 ────────────────────────────────────────────────

  /**
   * アプリ起動時に一度呼ぶ。
   * Device API で機種名・OS情報を取得し、権限状態と合わせてログ先頭に記録する。
   */
  async collectEnvInfo(): Promise<void> {
    try {
      // WebView reload（通信モード変更を含む）より前のログを画面へ戻す。
      await this.restorePersistentLogs()
      const info = await Device.getInfo()
      const battery = await Device.getBatteryInfo().catch(() => null)

      // 権限状態を取得（BleMesh plugin）
      let perms: Record<string, string> = {}
      try {
        const p = await BleMesh.checkPermissions() as any
        perms = { ...p }
      } catch { /* 権限取得失敗は無視 */ }

      this.envInfo = {
        deviceModel: `${info.manufacturer ?? ''} ${info.model ?? ''}`.trim() || 'unknown',
        osVersion: `${info.operatingSystem} ${info.osVersion}`,
        capturedAt: new Date().toISOString(),
        permissions: perms,
      }

      // ファイル名用スラッグ: スペース・特殊文字をアンダースコアに置換
      this.deviceSlug = this.envInfo.deviceModel.replace(/[^a-zA-Z0-9\-]/g, '_').slice(0, 32)

      this.info('APP', `Device: ${this.envInfo.deviceModel} / ${this.envInfo.osVersion}`)
      const permStr = Object.entries(perms).map(([k, v]) => `${k}=${v}`).join(' ')
      this.info('PERM', `Permissions at startup: ${permStr || '(none)'}`)
      if (battery) {
        this.info('APP', `Battery: ${Math.round((battery.batteryLevel ?? 0) * 100)}% charging=${battery.isCharging}`)
      }
      void this.prunePersistentLogs()
    } catch (e: any) {
      this.warn('APP', `collectEnvInfo failed: ${e?.message}`)
    }
  }

  // ── ログ追加 ────────────────────────────────────────────────────

  private add(level: LogLevel, tag: LogTag, msg: string, detail?: string, trace?: TraceContext) {
    const now = Date.now()
    const entry: LogEntry = {
      id: ++this.counter, ts: now, level, tag, msg, detail,
      sessionId: this.sessionId, monoMs: now - this.sessionStartedAt, trace,
    }
    this.entries.push(entry)
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.shift()
      this.droppedCount++
    }
    this.persistQueue.push(JSON.stringify(entry))
    this.schedulePersist()
    const line = `[${tag}] ${msg}${detail ? ' | ' + detail : ''}`
    if (level === 'ERROR') console.error(line)
    else if (level === 'WARN') console.warn(line)
    else console.log(line)
    this.listeners.forEach(fn => fn())
  }

  debug(tag: LogTag, msg: string, detail?: string)   { this.add('DEBUG',   tag, msg, detail) }
  /**
   * アカウント情報をログに記録する。
   * アカウント読み込み完了後に一度呼ぶ。
   * @param pubkey - 公開鍵（フル長）
   * @param displayName - 表示名（未設定時は pubkey先頭8文字）
   */
  logAccountInfo(pubkey: string, displayName?: string): void {
    if (this.envInfo) {
      this.envInfo.accountPubkey = pubkey.slice(0, 16)
      this.envInfo.accountName = displayName || pubkey.slice(0, 8)
    }
    const name = displayName ? `"${displayName}"` : '(名前未設定)'
    this.info('APP', `Account: ${name} pubkey=${pubkey.slice(0, 16)}...`)
  }

  info(tag: LogTag, msg: string, detail?: string)    { this.add('INFO',    tag, msg, detail) }
  warn(tag: LogTag, msg: string, detail?: string)    { this.add('WARN',    tag, msg, detail) }
  error(tag: LogTag, msg: string, detail?: string)   { this.add('ERROR',   tag, msg, detail) }
  success(tag: LogTag, msg: string, detail?: string) { this.add('SUCCESS', tag, msg, detail) }

  /** 端末間で突き合わせられる相関IDを生成する。秘密情報は含めない。 */
  createTraceId(prefix = 'op'): string {
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`
  }

  /**
   * 経路選択・OS受理・相手側受信などを同じ形式で記録する。
   * `TRANSPORT_ACCEPTED` は相手への到達保証ではない点を明示的に区別する。
   */
  trace(level: LogLevel, context: TraceContext, message?: string): void {
    const peer = context.peerPubkey ? context.peerPubkey.slice(0, 16) : '-'
    const route = context.transport ?? '-'
    const msg = message ?? `trace ${context.operation} ${context.stage}`
    this.add(level, 'TRANSPORT', msg,
      `trace=${context.traceId} stage=${context.stage} route=${route} peer=${peer}` +
      `${context.messageId ? ` mid=${context.messageId}` : ''}` +
      `${context.requestId ? ` requestId=${context.requestId}` : ''}` +
      `${context.elapsedMs != null ? ` elapsed=${context.elapsedMs}ms` : ''}` +
      `${context.reason ? ` reason=${context.reason}` : ''}` , context)
  }

  // ── 参照 ────────────────────────────────────────────────────────

  getEntries(tag?: LogTag, level?: LogLevel): LogEntry[] {
    return this.entries.filter(e =>
      (!tag || e.tag === tag) && (!level || e.level === level)
    )
  }

  getAll(): LogEntry[] { return [...this.entries] }

  getEnvInfo(): DeviceEnvInfo | null { return this.envInfo }

  /** ファイル名用の機種スラッグ */
  getDeviceSlug(): string { return this.deviceSlug }

  /** Only opaque identifiers belong in background diagnostics, never packet bodies. */
  diagnosticId(value: unknown): string {
    return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : 'unknown'
  }

  async clear(): Promise<void> {
    // Native history survives WebView/process recreation and must be cleared explicitly too.
    await BleMesh.clearBackgroundDiagnostics()
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    this.persistQueue = []
    if (this.persistInFlight) await this.persistInFlight
    try {
      const dir = await Filesystem.readdir({ path: '', directory: Directory.Cache })
      const files = dir.files.map(f => f.name)
        .filter(name => name.startsWith(SESSION_FILE_PREFIX) && name.endsWith('.ndjson'))
      await Promise.all(files.map(path =>
        Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => undefined)))
    } catch { /* Cache未作成 */ }
    this.entries = []
    this.droppedCount = 0
    this.sessionFileInitialized = false
    this.listeners.forEach(fn => fn())
  }

  onChange(fn: () => void): () => void {
    this.listeners.push(fn)
    return () => { this.listeners = this.listeners.filter(l => l !== fn) }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.flushPersistent()
    }, 400)
  }

  /** モード変更等のreload直前に、末尾ログを確実にファイルへ同期する。 */
  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.flushPersistent()
  }

  /**
   * 直近セッションをメモリへ復元する。永続ファイルは従来も存在したが、
   * getAll()へ読み戻していなかったためデバッグ画面上では消えたように見えていた。
   */
  private async restorePersistentLogs(): Promise<void> {
    if (this.persistentRestoreCompleted) return
    this.persistentRestoreCompleted = true
    try {
      const dir = await Filesystem.readdir({ path: '', directory: Directory.Cache })
      const files = dir.files.map(f => f.name)
        .filter(name => name.startsWith(SESSION_FILE_PREFIX) && name.endsWith('.ndjson'))
        .filter(name => name !== this.sessionFile)
        .sort().slice(-PERSISTENT_SESSION_LIMIT)
      const restored: LogEntry[] = []
      for (const name of files) {
        const read = await Filesystem.readFile({
          path: name, directory: Directory.Cache, encoding: Encoding.UTF8,
        })
        const raw = typeof read.data === 'string' ? read.data : ''
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue
          try {
            const entry = JSON.parse(line) as LogEntry
            if (entry.ts >= logCutoff(this.retentionDays)) restored.push(entry)
          } catch { /* 壊れた末尾行 */ }
        }
      }
      if (restored.length > 0) {
        const current = this.entries
        this.entries = [...restored, ...current]
          .sort((a, b) => a.ts - b.ts)
          .slice(-MAX_ENTRIES)
        this.listeners.forEach(fn => fn())
      }
    } catch { /* 初回起動・Cache消去済み */ }
  }

  private async flushPersistent(): Promise<void> {
    if (this.persistInFlight) await this.persistInFlight
    if (this.persistQueue.length === 0) return
    const batch = this.persistQueue.splice(0).join('\n') + '\n'
    this.persistInFlight = (async () => {
      if (!this.sessionFileInitialized) {
        await Filesystem.writeFile({
          path: this.sessionFile, data: batch,
          directory: Directory.Cache, encoding: Encoding.UTF8,
        })
        this.sessionFileInitialized = true
      } else {
        await Filesystem.appendFile({
          path: this.sessionFile, data: batch,
          directory: Directory.Cache, encoding: Encoding.UTF8,
        })
      }
    })().catch((e) => {
      // 永続化失敗をdebugLogger自身へ書くと再帰するためconsoleだけに出す。
      console.warn(`[DIAG] persistent log write failed: ${e}`)
    }).finally(() => { this.persistInFlight = null })
    await this.persistInFlight
    if (this.persistQueue.length > 0) this.schedulePersist()
  }

  private async prunePersistentLogs(): Promise<void> {
    try {
      const dir = await Filesystem.readdir({ path: '', directory: Directory.Cache })
      const files = dir.files.map(f => f.name)
        .filter(name => name.startsWith(SESSION_FILE_PREFIX) && name.endsWith('.ndjson'))
        .sort()
      const countExpired = new Set(files.slice(0, -PERSISTENT_SESSION_LIMIT))
      const cutoff = logCutoff(this.retentionDays)
      for (const path of files) {
        if (path === this.sessionFile) continue
        if (countExpired.has(path)) {
          await Filesystem.deleteFile({ path, directory: Directory.Cache })
        } else if (expiredLogFile(path, cutoff)) {
          // A long-running session can contain recent entries despite its old name.
          const read = await Filesystem.readFile({ path, directory: Directory.Cache, encoding: Encoding.UTF8 })
          const raw = typeof read.data === 'string' ? read.data : ''
          const kept = raw.split('\n').filter(line => {
            try { return JSON.parse(line).ts >= cutoff } catch { return false }
          })
          if (kept.length === 0) await Filesystem.deleteFile({ path, directory: Directory.Cache })
          else await Filesystem.writeFile({ path, data: kept.join('\n') + '\n', directory: Directory.Cache, encoding: Encoding.UTF8 })
        }
      }
    } catch { /* Cache未作成などは次回に再試行 */ }
  }

  // ── エクスポート ─────────────────────────────────────────────────

  /** CSV/テキストエクスポート用文字列 */
  exportText(): string {
    const header = 'ID\tTime\tLevel\tTag\tTraceId\tStage\tTransport\tMessage\tDetail\n'
    const rows = this.entries.map(e => {
      const time = new Date(e.ts).toISOString()
      return `${e.id}\t${time}\t${e.level}\t${e.tag}\t${e.trace?.traceId ?? ''}\t${e.trace?.stage ?? ''}\t${e.trace?.transport ?? ''}\t${e.msg}\t${e.detail ?? ''}`
    }).join('\n')
    return header + rows
  }

  /** JSON エクスポート（環境情報を先頭ブロックとして付与） */
  exportJSON(): string {
    const output = {
      _env: this.envInfo ?? { note: 'collectEnvInfo() was not called' },
      _export: {
        exportedAt: new Date().toISOString(), sessionId: this.sessionId,
        droppedFromMemory: this.droppedCount, persistentSessionsIncluded: 0,
      },
      logs: this.entries,
    }
    return JSON.stringify(output, null, 2)
  }

  /** 再起動前を含む直近10セッションと診断スナップショットをまとめる。 */
  async exportFullJSON(diagnostics: Record<string, unknown> = {}): Promise<string> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.flushPersistent()
    await this.prunePersistentLogs()
    try {
      diagnostics.nativeBackground = await BleMesh.getBackgroundDiagnostics()
    } catch (e) {
      diagnostics.nativeBackground = { unavailable: true, errorType: e instanceof Error ? e.name : 'unknown' }
    }
    const collected: LogEntry[] = []
    let sessionFiles: string[] = []
    try {
      const dir = await Filesystem.readdir({ path: '', directory: Directory.Cache })
      sessionFiles = dir.files.map(f => f.name)
        .filter(name => name.startsWith(SESSION_FILE_PREFIX) && name.endsWith('.ndjson'))
        .sort().slice(-PERSISTENT_SESSION_LIMIT)
      for (const name of sessionFiles) {
        const read = await Filesystem.readFile({
          path: name, directory: Directory.Cache, encoding: Encoding.UTF8,
        })
        const raw = typeof read.data === 'string' ? read.data : ''
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue
          try {
            const entry = JSON.parse(line) as LogEntry
            if (entry.ts >= logCutoff(this.retentionDays)) collected.push(entry)
          } catch { /* 壊れた末尾行だけ無視 */ }
        }
      }
    } catch (e) {
      diagnostics.persistentLogReadError = String(e)
      collected.push(...this.entries.filter(entry => entry.ts >= logCutoff(this.retentionDays)))
    }
    return JSON.stringify({
      _env: this.envInfo ?? { note: 'collectEnvInfo() was not called' },
      _export: {
        exportedAt: new Date().toISOString(), sessionId: this.sessionId,
        droppedFromMemory: this.droppedCount,
        persistentSessionsIncluded: sessionFiles.length,
      },
      _diagnostics: diagnostics,
      logs: collected,
    }, null, 2)
  }

  /**
   * ファイル名を生成する。
   * 形式: `ImmuneChat_Debug_Log_<機種名スラッグ>_<timestamp>.json`
   * 例:  `ImmuneChat_Debug_Log_Google_Pixel_7_1773202401200.json`
   */
  buildFileName(): string {
    return `ImmuneChat_Debug_Log_${this.deviceSlug}_${Date.now()}.json`
  }
}

export const debugLogger = new DebugLogger()

