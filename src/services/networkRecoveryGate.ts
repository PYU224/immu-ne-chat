/** Ignore repeated connected callbacks and stale getStatus results. */
export class NetworkRecoveryGate {
  connected: boolean | undefined
  revision = 0
  observe(connected: boolean): boolean {
    const restored = this.connected === false && connected
    this.connected = connected
    this.revision++
    return restored
  }
}
