package chat.immunechat.app

import android.os.Bundle
import android.content.Intent
import chat.immunechat.blemesh.MessageNotifier
import com.getcapacitor.BridgeActivity
import chat.immunechat.blemesh.BleMeshPlugin

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Capacitorプラグインはsuperよりも前に登録する
        registerPlugin(BleMeshPlugin::class.java)
        registerPlugin(WifiAwarePlugin::class.java)
        registerPlugin(SecureKeyPlugin::class.java)
        registerPlugin(NostrRetryPlugin::class.java)
        registerPlugin(NativeDbPlugin::class.java)
        super.onCreate(savedInstanceState)
        handleFileNotification(intent)
    }
    override fun onNewIntent(intent:Intent) {
        super.onNewIntent(intent)
        handleFileNotification(intent)
    }
    private fun handleFileNotification(intent:Intent?) {
        val peer=intent?.getStringExtra(MessageNotifier.EXTRA_OFFER_PEER)?:return
        val gid=intent.getStringExtra(MessageNotifier.EXTRA_OFFER_GID)?:return
        intent.removeExtra(MessageNotifier.EXTRA_OFFER_PEER)
        intent.removeExtra(MessageNotifier.EXTRA_OFFER_GID)
        LocalRuntime.get(this).notificationOpened(peer,gid)
    }
}


