package chat.immunechat.app

import android.os.Bundle
import com.getcapacitor.BridgeActivity
import chat.immunechat.blemesh.BleMeshPlugin

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Capacitorプラグインはsuperよりも前に登録する
        registerPlugin(BleMeshPlugin::class.java)
        registerPlugin(WifiAwarePlugin::class.java)
        registerPlugin(SecureKeyPlugin::class.java)
        registerPlugin(NativeDbPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
