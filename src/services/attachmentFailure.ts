/** Keep the original diagnostic error in storage; translate only its UI explanation. */
export function attachmentFailureKey(error?: string): string | undefined {
  if (error?.includes('recipient_nan_unsupported')) return 'ui.recipient_does_not_support_wifi_aware'
  if (error?.includes('nan_unsupported')) return 'ui.this_device_does_not_support_wifi_aware'
  if (error?.includes('file transfer timed out (no accept)') ||
      error?.includes('file metadata recovery exhausted') || error?.includes('NAN preparation timed out') ||
      error?.includes('NAN transfer slot timed out')) {
    return 'ui.file_connection_setup_timeout'
  }
  if (error?.includes('datapath_recovery_exhausted') || error?.includes('datapath_setup_timeout')) {
    return 'ui.file_connection_unavailable'
  }
  return undefined
}
