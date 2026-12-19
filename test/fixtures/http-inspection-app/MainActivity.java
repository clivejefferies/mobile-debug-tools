package tools.mobiledebug.httpinspectionfixture;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.util.Base64;
import android.util.Log;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.List;
import java.util.Map;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

public class MainActivity extends Activity {
  private TextView modeView;
  private TextView statusView;
  private TextView detailView;
  private final Handler mainHandler = new Handler(Looper.getMainLooper());

  @Override
  public void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout layout = new LinearLayout(this);
    layout.setOrientation(LinearLayout.VERTICAL);
    layout.setPadding(32, 120, 32, 32);

    TextView title = new TextView(this);
    title.setText("HTTP Inspection Fixture");
    title.setContentDescription("fixture-ready");
    layout.addView(title);

    modeView = new TextView(this);
    modeView.setText("MODE idle");
    modeView.setContentDescription("http-mode");
    layout.addView(modeView);

    statusView = new TextView(this);
    statusView.setText("STATUS idle");
    statusView.setContentDescription("http-status");
    layout.addView(statusView);

    detailView = new TextView(this);
    detailView.setText("DETAIL waiting");
    detailView.setContentDescription("http-detail");
    layout.addView(detailView);

    Button triggerBtn = new Button(this);
    triggerBtn.setText("Run configured request");
    triggerBtn.setContentDescription("run-request");
    triggerBtn.setOnClickListener(v -> runFromIntent(getIntent()));
    layout.addView(triggerBtn);

    setContentView(layout);
    handleAutoRun(getIntent());
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    handleAutoRun(intent);
  }

  private void handleAutoRun(Intent intent) {
    if (intent != null
        && intent.getStringExtra("target_url") != null
        && !intent.getBooleanExtra("wait_for_tap", false)) {
      runFromIntent(intent);
    }
  }

  private void runFromIntent(Intent intent) {
    final String urlStr = intent != null ? intent.getStringExtra("target_url") : null;
    final String mode = (intent != null && intent.getStringExtra("mode") != null)
        ? intent.getStringExtra("mode")
        : "standard_https";
    final String pinSpki = intent != null ? intent.getStringExtra("pin_spki") : null;
    final boolean instrument = intent != null && intent.getBooleanExtra("instrument", false);
    final String runTag = (intent != null && intent.getStringExtra("run_tag") != null)
        ? intent.getStringExtra("run_tag")
        : "run";

    if (urlStr == null || urlStr.isEmpty()) {
      statusView.setText("STATUS missing_url");
      return;
    }

    modeView.setText("MODE " + mode + " " + runTag);
    statusView.setText("STATUS running " + runTag);
    detailView.setText("DETAIL starting");

    new Thread(() -> executeHttpsPost(urlStr, mode, pinSpki, instrument, runTag)).start();
  }

  private void executeHttpsPost(
      String urlStr, String mode, String pinSpki, boolean instrument, String runTag) {
    long startedAtMs = System.currentTimeMillis();
    HttpsURLConnection conn = null;
    String reqBody = "{\"item\":\"widget\",\"apiKey\":\"android-body-secret-555\",\"qty\":2}";
    if ("pinned_https".equals(mode) && (pinSpki == null || pinSpki.isEmpty())) {
      final String uiStatus = "STATUS ERROR MISSING_PIN_SPKI " + runTag;
      final String uiDetail = "DETAIL pinned_https requires non-empty pin_spki";
      mainHandler.post(() -> {
        statusView.setText(uiStatus);
        detailView.setText(uiDetail);
      });
      return;
    }
    try {
      URL url = new URL(urlStr);
      conn = "direct_bypass".equals(mode)
          ? (HttpsURLConnection) url.openConnection(Proxy.NO_PROXY)
          : (HttpsURLConnection) url.openConnection();
      conn.setConnectTimeout(8000);
      conn.setReadTimeout(8000);
      conn.setUseCaches(false);
      conn.setRequestMethod("POST");
      conn.setDoOutput(true);
      conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
      conn.setRequestProperty("Authorization", "Bearer android-header-secret-222");
      conn.setRequestProperty("Cookie", "sid=android-cookie-secret-333");
      conn.setRequestProperty("X-Fixture-Mode", mode);

      if ("pinned_https".equals(mode) && pinSpki != null && !pinSpki.isEmpty()) {
        final HostnameVerifier defaultVerifier = HttpsURLConnection.getDefaultHostnameVerifier();
        conn.setHostnameVerifier((hostname, session) -> {
          if (!defaultVerifier.verify(hostname, session)) return false;
          try {
            Certificate[] certs = session.getPeerCertificates();
            if (certs.length == 0 || !(certs[0] instanceof X509Certificate)) return false;
            byte[] spki = ((X509Certificate) certs[0]).getPublicKey().getEncoded();
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(spki);
            String actual = Base64.encodeToString(digest, Base64.NO_WRAP);
            return pinSpki.equals(actual);
          } catch (Exception e) {
            return false;
          }
        });
      }

      byte[] payload = reqBody.getBytes(StandardCharsets.UTF_8);
      conn.setFixedLengthStreamingMode(payload.length);
      try (OutputStream os = conn.getOutputStream()) {
        os.write(payload);
      }

      int code = conn.getResponseCode();
      InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
      String respText = readStream(is);
      JSONObject actualResHeaders = new JSONObject();
      for (Map.Entry<String, List<String>> entry : conn.getHeaderFields().entrySet()) {
        if (entry.getKey() != null && entry.getValue() != null && !entry.getValue().isEmpty()) {
          actualResHeaders.put(entry.getKey(), String.join(", ", entry.getValue()));
        }
      }
      long completedAtMs = System.currentTimeMillis();

      if (instrument && !"direct_bypass".equals(mode)) {
        emitInstrumentation(urlStr, code, null, null, startedAtMs, completedAtMs, reqBody, respText, actualResHeaders);
      }
      final String uiStatus = "STATUS HTTP " + code + " " + runTag;
      final String uiDetail = "DETAIL durationMs=" + (completedAtMs - startedAtMs);
      mainHandler.post(() -> {
        statusView.setText(uiStatus);
        detailView.setText(uiDetail);
      });
    } catch (Exception e) {
      long completedAtMs = System.currentTimeMillis();
      String errClass = e.getClass().getSimpleName();
      String errMsg = e.getMessage() != null ? e.getMessage() : errClass;
      if (instrument && !"direct_bypass".equals(mode)) {
        emitInstrumentation(urlStr, null, errClass, errMsg, startedAtMs, completedAtMs, reqBody, null, null);
      }
      final String uiStatus = "STATUS ERROR " + errClass + " " + runTag;
      final String uiDetail = "DETAIL " + errMsg;
      mainHandler.post(() -> {
        statusView.setText(uiStatus);
        detailView.setText(uiDetail);
      });
    } finally {
      if (conn != null) conn.disconnect();
    }
  }

  private void emitInstrumentation(
      String url,
      Integer statusCode,
      String networkError,
      String errorDetail,
      long startedAtMs,
      long completedAtMs,
      String reqBody,
      String respBody,
      JSONObject actualResHeaders) {
    try {
      JSONObject evt = new JSONObject();
      evt.put("method", "POST");
      evt.put("url", url);
      evt.put("statusCode", statusCode != null ? statusCode : JSONObject.NULL);
      evt.put("networkError", networkError != null ? networkError : JSONObject.NULL);
      evt.put("errorDetail", errorDetail != null ? errorDetail : JSONObject.NULL);
      evt.put("startedAtMs", startedAtMs);
      evt.put("completedAtMs", completedAtMs);
      evt.put("appId", getPackageName());
      evt.put("pid", Process.myPid());
      JSONObject reqHeaders = new JSONObject();
      reqHeaders.put("Content-Type", "application/json; charset=utf-8");
      reqHeaders.put("Authorization", "Bearer android-header-secret-222");
      reqHeaders.put("Cookie", "sid=android-cookie-secret-333");
      evt.put("requestHeaders", reqHeaders);
      if (actualResHeaders != null) {
        evt.put("responseHeaders", actualResHeaders);
      } else {
        evt.put("responseHeaders", JSONObject.NULL);
      }
      evt.put("requestBody", reqBody != null ? reqBody : JSONObject.NULL);
      evt.put("responseBody", respBody != null ? respBody : JSONObject.NULL);
      Log.i("MCPHttp", "MCP_HTTP_INSTRUMENTATION " + evt.toString());
    } catch (Exception ignored) {
      // ignore serialization error in debug fixture
    }
  }

  private static String readStream(InputStream is) throws Exception {
    if (is == null) return "";
    ByteArrayOutputStream bos = new ByteArrayOutputStream();
    byte[] buf = new byte[1024];
    int n;
    while ((n = is.read(buf)) != -1) {
      bos.write(buf, 0, n);
    }
    return new String(bos.toByteArray(), StandardCharsets.UTF_8);
  }
}
