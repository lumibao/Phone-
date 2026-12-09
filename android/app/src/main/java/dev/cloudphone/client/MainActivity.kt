package dev.cloudphone.client

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.net.Uri
import android.net.http.SslErrorHandler
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

/**
 * The Cloud Phone client.
 *
 * It is a native Android shell around the owner's self-hosted dashboard:
 *
 *  - the screen viewer is the real Android screen streamed as JPEG frames over
 *    an authenticated WebSocket, drawn inside a WebView;
 *  - the in-page "Fullscreen" button is bridged to real immersive mode
 *    (fullscreen + exit fullscreen) through [CloudPhoneBridge];
 *  - "Rotate device" / portrait / landscape map to real Activity orientation;
 *  - installing an APK: downloads initiated by the dashboard are handed to
 *    Android's DownloadManager and opened with the system installer, which is
 *    how apps get onto the VM.
 *
 * This app does NOT contain a virtual machine. The VM is the Android emulator on
 * the owner's server; this is the remote control for it.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var connectPanel: LinearLayout
    private lateinit var urlInput: EditText
    private lateinit var status: TextView
    private lateinit var progress: ProgressBar

    private var currentUrl: String? = null
    private var deviceInLandscape = false
    private var fullscreenActive = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }

        webView = WebView(this).apply {
            settings.configureForCloudPhone()
            setBackgroundColor(Color.BLACK)
            CookieManager.getInstance().setAcceptCookie(true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
            }
        }
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )

        progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            visibility = View.GONE
        }
        root.addView(
            progress,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3)
            )
        )

        connectPanel = buildConnectPanel()
        root.addView(
            connectPanel,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )

        setContentView(root)

        webView.webViewClient = CloudPhoneWebViewClient()
        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                runOnUiThread { request?.deny() }
            }
        }
        webView.addJavascriptInterface(CloudPhoneBridge(), "CloudPhoneNative")
        webView.setDownloadListener(CloudPhoneDownloadListener())

        // Android back button: while in immersive fullscreen, leave fullscreen
        // first (same behaviour as a desktop browser's Esc); otherwise go back
        // in the WebView, and only then leave the app.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    fullscreenActive -> setImmersiveFullscreen(false)
                    webView.canGoBack() && currentUrl != null -> webView.goBack()
                    else -> {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                    }
                }
            }
        })

        val saved = CloudPhoneApp.savedServer(this)
        val fromIntent = intent?.getStringExtra(EXTRA_SERVER)
        val target = CloudPhoneApp.normaliseServerUrl(fromIntent ?: saved ?: BuildConfig.DEFAULT_SERVER)
        if (target != null && (saved != null || fromIntent != null)) {
            openServer(target)
        } else {
            showConnectPanel()
        }
    }

    /* ------------------------------------------------------------------ */
    /* Connect screen                                                      */
    /* ------------------------------------------------------------------ */
    private fun buildConnectPanel(): LinearLayout {
        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.bg))
            visibility = View.GONE
        }

        panel.addView(TextView(this).apply {
            text = getString(R.string.app_name)
            textSize = 26f
            setTextColor(ContextCompat.getColor(this@MainActivity, R.color.text))
            gravity = android.view.Gravity.CENTER
        })

        panel.addView(TextView(this).apply {
            text = "Connect to your self-hosted VM"
            textSize = 13f
            setTextColor(0xFF93A0BB.toInt())
            gravity = android.view.Gravity.CENTER
            setPadding(0, dp(6), 0, dp(20))
        })

        urlInput = EditText(this).apply {
            hint = getString(R.string.server_hint)
            setSingleLine(true)
            inputType = android.text.InputType.TYPE_TEXT_VARIATION_URI
            setText(CloudPhoneApp.savedServer(this@MainActivity) ?: "https://")
            setTextColor(ContextCompat.getColor(this@MainActivity, R.color.text))
            setHintTextColor(0xFF5C6B85.toInt())
        }
        panel.addView(urlInput, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ))

        status = TextView(this).apply {
            textSize = 12f
            setTextColor(0xFFF87171.toInt())
            setPadding(0, dp(8), 0, 0)
        }
        panel.addView(status)

        panel.addView(Button(this).apply {
            text = getString(R.string.connect)
            setOnClickListener { saveAndOpen() }
        }, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { topMargin = dp(16) })

        panel.addView(TextView(this).apply {
            text = "Tip: add this page to your home screen or open the server URL " +
                "directly with the ?server= parameter."
            textSize = 11f
            setTextColor(0xFF5C6B85.toInt())
            setPadding(0, dp(16), 0, 0)
        })

        return panel
    }

    private fun showConnectPanel() {
        connectPanel.visibility = View.VISIBLE
        webView.visibility = View.GONE
    }

    private fun saveAndOpen() {
        val normalised = CloudPhoneApp.normaliseServerUrl(urlInput.text.toString())
        if (normalised == null) {
            status.text = getString(R.string.error_url)
            return
        }
        status.text = getString(R.string.connecting)
        CloudPhoneApp.saveServer(this, normalised)
        openServer(normalised)
    }

    private fun openServer(url: String) {
        currentUrl = url
        connectPanel.visibility = View.GONE
        webView.visibility = View.VISIBLE
        webView.loadUrl(url)
    }

    /* ------------------------------------------------------------------ */
    /* Immersive fullscreen (real, and exits cleanly)                      */
    /* ------------------------------------------------------------------ */
    private fun setImmersiveFullscreen(on: Boolean) {
        fullscreenActive = on
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val controller = window.insetsController
            if (on) {
                window.setDecorFitsSystemWindows(false)
                controller?.hide(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                controller?.systemBarsBehavior =
                    WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            } else {
                window.setDecorFitsSystemWindows(true)
                controller?.show(WindowInsets.Type.statusBars() or WindowInsets.Type.navigationBars())
                controller?.systemBarsBehavior = WindowInsetsController.BEHAVIOR_DEFAULT
            }
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = if (on) {
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                    View.SYSTEM_UI_FLAG_FULLSCREEN or
                    View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                    View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                    View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
            } else {
                View.SYSTEM_UI_FLAG_VISIBLE
            }
        }
        // Keep the screen awake while the VM is being watched fullscreen.
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /* ------------------------------------------------------------------ */
    /* Orientation: the phone's own screen, and the far side's device       */
    /* ------------------------------------------------------------------ */
    private fun lockOrientation(landscape: Boolean) {
        deviceInLandscape = landscape
        requestedOrientation = if (landscape) {
            ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
        } else {
            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
    }

    private fun rotateOrientation() = lockOrientation(!deviceInLandscape)

    private fun allowAutoOrientation() {
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    }

    /* ------------------------------------------------------------------ */
    /* JS bridge — only the small set of native actions we want            */
    /* ------------------------------------------------------------------ */
    inner class CloudPhoneBridge {
        @JavascriptInterface
        fun setFullscreen(on: Boolean) {
            runOnUiThread { setImmersiveFullscreen(on) }
        }

        @JavascriptInterface
        fun lockOrientation(landscape: Boolean) {
            runOnUiThread { lockOrientation(landscape) }
        }

        @JavascriptInterface
        fun rotateOrientation() {
            runOnUiThread { rotateOrientation() }
        }

        @JavascriptInterface
        fun unlockOrientation() {
            runOnUiThread { allowAutoOrientation() }
        }

        @JavascriptInterface
        fun isApp(): Boolean = true

        @JavascriptInterface
        fun toast(message: String) {
            runOnUiThread {
                Toast.makeText(this@MainActivity, message.take(180), Toast.LENGTH_SHORT).show()
            }
        }
    }

    /* ------------------------------------------------------------------ */
    /* WebView behaviour                                                   */
    /* ------------------------------------------------------------------ */
    private inner class CloudPhoneWebViewClient : WebViewClient() {
        override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
            progress.visibility = View.VISIBLE
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            progress.visibility = View.GONE
            injectAppBridgeJs(view)
        }

        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            val target = request?.url ?: return false
            // Keep our own server in the WebView; open everything else outside.
            val server = currentUrl
            if (server != null && target.toString().startsWith(server)) return false
            return try {
                startActivity(Intent(Intent.ACTION_VIEW, target))
                true
            } catch (_: ActivityNotFoundException) {
                false
            }
        }

        override fun onReceivedSslError(
            view: WebView?,
            handler: SslErrorHandler?,
            error: android.net.http.SslError?
        ) {
            // Never bypass TLS errors: a wrong certificate could be a MITM.
            handler?.cancel()
            Toast.makeText(
                this@MainActivity,
                "TLS error — check the server certificate",
                Toast.LENGTH_LONG
            ).show()
        }

        private fun injectAppBridgeJs(view: WebView?) {
            // Teach the dashboard that it is running inside the app, so its
            // Fullscreen / Rotate buttons call native immersive mode instead of
            // the (less capable) web APIs.
            val js = """
                (function () {
                  if (!window.CloudPhoneNative) return;
                  window.CLOUD_PHONE_APP = true;
                  document.documentElement.classList.add('in-app');
                  window.addEventListener('cloudphone:fullscreen', function (e) {
                    try { window.CloudPhoneNative.setFullscreen(!!e.detail); } catch (err) {}
                  });
                  window.addEventListener('cloudphone:rotate', function (e) {
                    try {
                      var landscape = !!e.detail;
                      window.CloudPhoneNative.lockOrientation(landscape);
                    } catch (err) {}
                  });
                  window.addEventListener('cloudphone:unlock-rotation', function () {
                    try { window.CloudPhoneNative.unlockOrientation(); } catch (err) {}
                  });
                })();
            """.trimIndent()
            view?.evaluateJavascript(js, null)
        }
    }

    /* ------------------------------------------------------------------ */
    /* Downloads → APK install                                             */
    /* ------------------------------------------------------------------ */
    private inner class CloudPhoneDownloadListener : DownloadListener {
        override fun onDownloadStart(
            url: String,
            userAgent: String,
            contentDisposition: String,
            mimeType: String,
            contentLength: Long
        ) {
            if (!url.startsWith("https://") && !url.startsWith("http://")) return
            // Cleartext is allowed only for loopback targets, matching the app manifest.
            val host = Uri.parse(url).host ?: return
            if (url.startsWith("http://") && host != "localhost" && host != "127.0.0.1" && host != "10.0.2.2") {
                Toast.makeText(this@MainActivity, "Refusing cleartext download", Toast.LENGTH_SHORT).show()
                return
            }

            // If the server is dialable over adb (10.0.2.2 / localhost), hand the
            // file to the debug installer flow instead of the system browser.
            val request = DownloadManager.Request(Uri.parse(url)).apply {
                setTitle(url.substringAfterLast('/'))
                setMimeType(mimeType)
                setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                )
                setDestinationInExternalPublicDir(
                    Environment.DIRECTORY_DOWNLOADS,
                    url.substringAfterLast('/').ifBlank { "download.bin" }
                )
                addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url) ?: "")
            }
            try {
                val manager = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                manager.enqueue(request)
                Toast.makeText(
                    this@MainActivity,
                    getString(R.string.choose_file),
                    Toast.LENGTH_LONG
                ).show()
            } catch (e: Exception) {
                // Fall back to the browser, which knows how to handle it.
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: ActivityNotFoundException) {
                    Toast.makeText(this@MainActivity, "Download failed", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val target = intent.getStringExtra(EXTRA_SERVER)?.let { CloudPhoneApp.normaliseServerUrl(it) }
        if (target != null && target != currentUrl) {
            CloudPhoneApp.saveServer(this, target)
            openServer(target)
        }
    }

    /* ------------------------------------------------------------------ */
    /* Lifecycle                                                           */
    /* ------------------------------------------------------------------ */
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        // Re-apply immersive mode if the system bars came back (e.g. after a
        // keyboard dismissal) while fullscreen is meant to be active.
        if (hasFocus && fullscreenActive) setImmersiveFullscreen(true)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean("fullscreen", fullscreenActive)
        outState.putBoolean("landscape", deviceInLandscape)
        webView.saveState(outState)
    }

    override fun onRestoreInstanceState(savedInstanceState: Bundle) {
        super.onRestoreInstanceState(savedInstanceState)
        webView.restoreState(savedInstanceState)
        if (savedInstanceState.getBoolean("fullscreen", false)) setImmersiveFullscreen(true)
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    companion object {
        const val EXTRA_SERVER = "server"

        @SuppressLint("SetJavaScriptEnabled")
        private fun WebSettings.configureForCloudPhone() {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadsImagesAutomatically = true
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = false
            builtInZoomControls = false
            displayZoomControls = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(false)
            allowFileAccess = false
            allowContentAccess = false
            // The dashboard is a modern SPA; enable modern web features when
            // the device's WebView supports them.
            if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
                WebSettingsCompat.setAlgorithmicDarkeningAllowed(this, true)
            }
            userAgentString = "$userAgentString CloudPhoneApp/${BuildConfig.VERSION_NAME}"
        }
    }
}
