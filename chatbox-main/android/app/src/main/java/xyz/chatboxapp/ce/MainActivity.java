package xyz.chatboxapp.ce;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.webkit.WebView;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(GenerationBackgroundPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        redrawWebView();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // Unlocking can restore window focus after onResume has already run.
        if (hasFocus) {
            redrawWebView();
        }
    }

    private void redrawWebView() {
        if (bridge == null || bridge.getWebView() == null) {
            return;
        }

        WebView webView = bridge.getWebView();
        webView.post(() -> {
            if (isDestroyed() || !webView.isAttachedToWindow() || !webView.hasWindowFocus()) {
                return;
            }

            // Ask the renderer for a fresh frame before invalidating the Android
            // view. This recovers a stale frame after resume without reloading
            // the page or waiting for a touch to trigger a draw.
            webView.postVisualStateCallback(0, new WebView.VisualStateCallback() {
                @Override
                public void onComplete(long requestId) {
                    if (!isDestroyed() && webView.isAttachedToWindow() && webView.hasWindowFocus()) {
                        webView.postInvalidateOnAnimation();
                    }
                }
            });
        });
    }
}
