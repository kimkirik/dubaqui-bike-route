package com.kimkirik.dubaquibike;

import android.media.AudioAttributes;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import java.util.Locale;

public class MainActivity extends BridgeActivity {
    private final Object ttsLock = new Object();
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private boolean ttsFailed = false;
    private String pendingUtterance = null;
    private boolean jsBridgeAttached = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        initTts();
        attachTtsJavascriptInterface();
    }

    @Override
    public void onStart() {
        super.onStart();
        attachTtsJavascriptInterface();
    }

    private void attachTtsJavascriptInterface() {
        if (jsBridgeAttached) return;
        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.addJavascriptInterface(new TtsBridge(), "AndroidTts");
            jsBridgeAttached = true;
        }
    }

    private void initTts() {
        synchronized (ttsLock) {
            if (tts != null) return;
            ttsReady = false;
            ttsFailed = false;
            tts = new TextToSpeech(getApplicationContext(), status -> {
                synchronized (ttsLock) {
                    if (tts == null) return;
                    if (status != TextToSpeech.SUCCESS) {
                        ttsFailed = true;
                        ttsReady = false;
                        return;
                    }

                    int langRes = tts.setLanguage(Locale.KOREAN);
                    if (langRes == TextToSpeech.LANG_MISSING_DATA || langRes == TextToSpeech.LANG_NOT_SUPPORTED) {
                        langRes = tts.setLanguage(Locale.KOREA);
                    }
                    if (langRes == TextToSpeech.LANG_MISSING_DATA || langRes == TextToSpeech.LANG_NOT_SUPPORTED) {
                        tts.setLanguage(Locale.getDefault());
                    }

                    tts.setAudioAttributes(
                        new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    );
                    tts.setSpeechRate(1.05f);
                    tts.setPitch(1.0f);
                    ttsReady = true;

                    if (pendingUtterance != null && !pendingUtterance.isEmpty()) {
                        String text = pendingUtterance;
                        pendingUtterance = null;
                        tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "dubaqui-init-" + System.currentTimeMillis());
                    }
                }
            });
        }
    }

    @Override
    public void onDestroy() {
        synchronized (ttsLock) {
            pendingUtterance = null;
            ttsReady = false;
            if (tts != null) {
                try {
                    tts.stop();
                    tts.shutdown();
                } catch (Exception ignored) {
                    // 종료 시 예외 무시
                }
                tts = null;
            }
        }
        super.onDestroy();
    }

    /**
     * WebView JavaScript에서 네이티브 한국어 음성 안내를 직접 호출하는 브리지.
     */
    private class TtsBridge {
        @JavascriptInterface
        public boolean speak(String text, boolean flush) {
            if (text == null) return false;
            String trimmed = text.trim();
            if (trimmed.isEmpty()) return false;

            synchronized (ttsLock) {
                if (ttsFailed || tts == null) {
                    return false;
                }
                if (!ttsReady) {
                    pendingUtterance = trimmed;
                    return true;
                }
                int queueMode = flush ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
                int result = tts.speak(trimmed, queueMode, null, "dubaqui-" + System.currentTimeMillis());
                return result == TextToSpeech.SUCCESS;
            }
        }

        @JavascriptInterface
        public void stop() {
            synchronized (ttsLock) {
                pendingUtterance = null;
                if (tts != null) {
                    try {
                        tts.stop();
                    } catch (Exception ignored) {
                        // 무시
                    }
                }
            }
        }

        @JavascriptInterface
        public boolean isReady() {
            synchronized (ttsLock) {
                return ttsReady && !ttsFailed;
            }
        }
    }
}
