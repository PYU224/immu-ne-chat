package chat.immunechat.blemesh

import android.app.NotificationManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import java.util.Locale

/** Notification language follows the saved app choice even without a WebView. */
object AppLanguage {
    private const val PREFS = "immunechat_language"

    fun save(context: Context, language: String) {
        require(language == "en" || language == "ja")
        check(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString("language", language).commit())
        if (Build.VERSION.SDK_INT >= 26) {
            val manager = context.getSystemService(NotificationManager::class.java)
            for ((id, resource) in mapOf(
                "messages" to R.string.ic_message_channel,
                "requests" to R.string.ic_request_channel,
                "immunechat_bg" to R.string.ic_background_channel,
                "immunechat_wake" to R.string.ic_wake_channel
            )) {
                manager?.getNotificationChannel(id)?.let { channel ->
                    channel.name = text(context, resource)
                    if (id == "immunechat_bg") channel.description = text(context, R.string.ic_background_description)
                    manager.createNotificationChannel(channel)
                }
            }
        }
    }

    fun text(context: Context, resource: Int): String {
        val saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("language", null)
        val language = saved ?: if (Locale.getDefault().language == "ja") "ja" else "en"
        val config = Configuration(context.resources.configuration)
        config.setLocale(Locale.forLanguageTag(language))
        return context.createConfigurationContext(config).getString(resource)
    }
}
