package chat.immunechat.app

import android.os.Bundle
import com.getcapacitor.BridgeActivity
import chat.immunechat.blemesh.BleMeshPlugin

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(BleMeshPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
