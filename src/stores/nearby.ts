/**
 * stores/nearby.ts
 * 近傍ピア管理（BLE + Nostr、距離順ソート）
 */
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { NearbyPeer } from '@/types'

export const useNearbyStore = defineStore('nearby', () => {
  const peers = ref<Map<string, NearbyPeer>>(new Map())

  /** RSSI値から推定距離（m）を返す簡易計算 */
  function rssiToDistance(rssi: number): number {
    // Free-space path loss model (BLE, txPower = -59dBm at 1m)
    if (rssi === 0) return 999
    const ratio = rssi / -59
    if (ratio < 1.0) return Math.pow(ratio, 10)
    return 0.89976 * Math.pow(ratio, 7.7095) + 0.111
  }

  /** 距離順にソートされたピア一覧 */
  const sortedPeers = computed(() => {
    return Array.from(peers.value.values()).sort((a, b) => {
      // BLEはRSSIで距離計算、Nostrはgeohashの精度で大まかに
      if (a.transport === 'ble' && b.transport === 'ble') {
        const distA = a.rssi ? rssiToDistance(a.rssi) : 999
        const distB = b.rssi ? rssiToDistance(b.rssi) : 999
        return distA - distB
      }
      // BLEを先に、Nostrを後に
      if (a.transport === 'ble' && b.transport !== 'ble') return -1
      if (a.transport !== 'ble' && b.transport === 'ble') return 1
      // Nostr同士はgeohash距離で（精度が高い方が近い）
      const ghA = a.geohashDistance ?? 999
      const ghB = b.geohashDistance ?? 999
      return ghA - ghB
    })
  })

  function addOrUpdatePeer(peer: NearbyPeer): void {
    const key = peer.pubkey ?? peer.peerId
    const existing = peers.value.get(key)
    if (existing) {
      // マージ（新しい情報を優先）
      peers.value.set(key, {
        ...existing,
        ...peer,
        rssi: peer.rssi ?? existing.rssi,
      })
    } else {
      peers.value.set(key, peer)
    }
  }

  function removePeer(peerId: string): void {
    // peerIdまたはpubkeyで削除
    for (const [key, peer] of peers.value) {
      if (peer.peerId === peerId || peer.pubkey === peerId) {
        peers.value.delete(key)
        break
      }
    }
  }

  function updateRssi(peerId: string, rssi: number): void {
    for (const [key, peer] of peers.value) {
      if (peer.peerId === peerId) {
        peers.value.set(key, { ...peer, rssi })
        break
      }
    }
  }

  function clearNostrPeers(): void {
    for (const [key, peer] of peers.value) {
      if (peer.transport === 'nostr') {
        peers.value.delete(key)
      }
    }
  }

  return {
    peers,
    sortedPeers,
    rssiToDistance,
    addOrUpdatePeer,
    removePeer,
    updateRssi,
    clearNostrPeers,
  }
})
