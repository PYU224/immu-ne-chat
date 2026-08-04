/**
 * debugLogger.ts
 * アプリ全体のデバッグログを収集・管理するシングルトン
 * BLE/Nostr/WiFi-Direct のイベントを時系列で記録
 */
import { Device } from '@capacitor/device'
import { BleMesh } from '../../ble-mesh-plugin/src/index'

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS'
export type LogTag = 'BLE' | 'GATT' | 'NOSTR' | 'WIFI' | 'WIFI_AWARE' | 'WIFI_DIRECT' | 'TRANSPORT' | 'DB' | 'APP' | 'PERM' | 'E2EE'

export interface LogEntry {
  id: number
  ts: number          // Unix ms
  level: LogLevel
  tag: LogTag
  msg: string
  detail?: string     // スタックトレースや追加JSONなど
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

const MAX_ENTRIES = 1000

class DebugLogger {
  private entries: LogEntry[] = []
  private counter = 0
  private listeners: (() => void)[] = []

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
    } catch (e: any) {
      this.warn('APP', `collectEnvInfo failed: ${e?.message}`)
    }
  }

  // ── ログ追加 ────────────────────────────────────────────────────

  private add(level: LogLevel, tag: LogTag, msg: string, detail?: string) {
    const entry: LogEntry = { id: ++this.counter, ts: Date.now(), level, tag, msg, detail }
    this.entries.push(entry)
    if (this.entries.length > MAX_ENTRIES) this.entries.shift()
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

  // ── エクスポート ─────────────────────────────────────────────────

  /** CSV/テキストエクスポート用文字列 */
  exportText(): string {
    const header = 'ID\tTime\tLevel\tTag\tMessage\tDetail\n'
    const rows = this.entries.map(e => {
      const time = new Date(e.ts).toISOString()
      return `${e.id}\t${time}\t${e.level}\t${e.tag}\t${e.msg}\t${e.detail ?? ''}`
    }).join('\n')
    return header + rows
  }

  /** JSON エクスポート（環境情報を先頭ブロックとして付与） */
  exportJSON(): string {
    const output = {
      _env: this.envInfo ?? { note: 'collectEnvInfo() was not called' },
      logs: this.entries,
    }
    return JSON.stringify(output, null, 2)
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
