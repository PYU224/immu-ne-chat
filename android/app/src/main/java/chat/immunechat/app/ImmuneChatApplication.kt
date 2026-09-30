package chat.immunechat.app

import android.app.Application
import chat.immunechat.blemesh.NativeDelivery

class ImmuneChatApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        val runtime=LocalRuntime.get(this)
        NativeDelivery.receive={message,address->runtime.receiveBle(message,address)}
    }
}
