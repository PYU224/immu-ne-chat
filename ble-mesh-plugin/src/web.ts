import { WebPlugin } from '@capacitor/core'
import type { BleMeshPlugin, InitializeOptions, SendOptions, BroadcastOptions, PermissionStatus, StartResult } from './definitions'

export class BleMeshWeb extends WebPlugin implements BleMeshPlugin {
  async sendConnectionControl(_options: any): Promise<void> { throw new Error('BLE unavailable') }
  async setAppLanguage(_options: { language: 'en' | 'ja' }): Promise<void> {}
  async getBackgroundDiagnostics(): Promise<Record<string, unknown>> { return { supported: false, events: [] } }
  async clearBackgroundDiagnostics(): Promise<void> {}
  async getPendingMessages(): Promise<{ messages: any[] }> { return { messages: [] } }
  async acknowledgePendingMessage(_options: { wireId: string }): Promise<{ removed: boolean }> {
    return { removed: false }
  }
  async startForegroundService(): Promise<void> {
    console.log('startForegroundService: web stub')
  }
  async stopForegroundService(): Promise<void> {
    console.log('stopForegroundService: web stub')
  }
  async checkPermissions(): Promise<PermissionStatus> {
    return { bluetooth: 'denied', location: 'denied' }
  }
  async requestPermissions(): Promise<PermissionStatus> {
    return { bluetooth: 'denied', location: 'denied' }
  }
  async initialize(_options: InitializeOptions): Promise<void> {
    console.warn('BleMesh: Android only')
  }
  async start(): Promise<StartResult> {
    return { success: false }
  }
  async stop(): Promise<void> {}
  async requestDiscovery(): Promise<StartResult> { return { success: false } }
  async send(_options: SendOptions): Promise<void> {}
  async broadcast(_options: BroadcastOptions): Promise<void> {}
  async getConnectedPeers() {
    return { peers: [] }
  }
  // WiFi Direct: Android only stubs
  async sendFileViaWifiDirect(_options: any): Promise<void> {
    console.log('sendFileViaWifiDirect: web stub')
  }
  async wifiDirectConnect(_options: any): Promise<void> {}
  async wifiDirectSend(_options: any): Promise<void> {}
  async wifiDirectDisconnect(_options: any): Promise<void> {}
  async isWifiDirectConnected(_options: any): Promise<{ connected: boolean }> {
    return { connected: false }
  }
}

