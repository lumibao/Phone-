package dev.cloudphone.client

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import androidx.appcompat.app.AppCompatDelegate
import java.net.URL

/**
 * Holds the one piece of persistent client state: the address of the owner's
 * cloud phone server. It is not a server credential — the password is typed
 * into the dashboard and becomes an HttpOnly cookie inside the WebView.
 */
class CloudPhoneApp : Application() {

    companion object {
        private const val PREFS = "cloud_phone_client"

        /** Normalise what the user typed into a safe https base URL. */
        fun normaliseServerUrl(raw: String): String? {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isEmpty()) return null
            val withScheme = if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                trimmed
            } else {
                "https://$trimmed"
            }
            return try {
                val url = URL(withScheme)
                if (url.host.isNullOrBlank()) return null
                // Plain http is only tolerated on loopback for adb-port testing.
                if (url.protocol != "https" &&
                    url.host != "localhost" && url.host != "127.0.0.1" && url.host != "10.0.2.2"
                ) return null
                if (url.protocol != "https" && url.protocol != "http") return null
                withScheme
            } catch (_: Exception) {
                null
            }
        }

        fun prefs(context: Context): SharedPreferences =
            context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        fun savedServer(context: Context): String? =
            prefs(context).getString("server_url", null)

        fun saveServer(context: Context, url: String) {
            prefs(context).edit().putString("server_url", url).apply()
        }
    }

    override fun onCreate() {
        super.onCreate()
        // The viewer is a dark UI; keep it consistent regardless of system theme.
        AppCompatDelegate.setDefaultNightMode(AppCompatDelegate.MODE_NIGHT_YES)
    }
}
