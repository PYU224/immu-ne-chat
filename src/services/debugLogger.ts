/**
 * debugLogger.ts
 * アプリ全体のデバッグログを収集・管理するシングルトン
 * BLE/Nostr/WiFi-Direct のイベントを時系列で記録
 */
import { Device } from '@capacitor/device'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { BleMesh } from '../../ble-mesh-plugin/src/index'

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

  clear() { this.entries = []; this.listeners.forEach(fn => fn()) }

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
      const old = dir.files.map(f => f.name)
        .filter(name => name.startsWith(SESSION_FILE_PREFIX) && name.endsWith('.ndjson'))
        .sort().slice(0, -5)
      await Promise.all(old.map(path => Filesystem.deleteFile({ path, directory: Directory.Cache })))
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

  /** 再起動前を含む直近3セッションと診断スナップショットをまとめる。 */
  async exportFullJSON(diagnostics: Record<string, unknown> = {}): Promise<string> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.flushPersistent()
    const collected: LogEntry[] = []
    let sessionFiles: string[] = []
    try {
      const dir = await Filesystem.readdir({ path: '', directory: Directory.Cache })
      sessionFiles = dir.files.map(f => f.name)
        .filter(name => name.startsWith(SESSION_FILE_PREFIX) && name.endsWith('.ndjson'))
        .sort().slice(-3)
      for (const name of sessionFiles) {
        const read = await Filesystem.readFile({
          path: name, directory: Directory.Cache, encoding: Encoding.UTF8,
        })
        const raw = typeof read.data === 'string' ? read.data : ''
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue
          try { collected.push(JSON.parse(line) as LogEntry) } catch { /* 壊れた末尾行だけ無視 */ }
        }
      }
    } catch (e) {
      diagnostics.persistentLogReadError = String(e)
      collected.push(...this.entries)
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
