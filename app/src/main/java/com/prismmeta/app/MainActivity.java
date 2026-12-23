package com.prismmeta.app;

import android.annotation.SuppressLint;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends AppCompatActivity {
    private static final int REQ_MEDIA_PERMS = 1001;

    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private Intent pendingPermissionIntent;
    private volatile boolean pageLoaded = false;

    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final ConcurrentHashMap<String, TransferSession> outgoingSessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, IncomingItem> incomingFiles = new ConcurrentHashMap<>();
    private final ConcurrentLinkedQueue<IncomingItem> pendingShares = new ConcurrentLinkedQueue<>();

    private static class TransferSession {
        final File tempFile;
        final String fileName;
        final String mimeType;
        final String mode;

        TransferSession(File tempFile, String fileName, String mimeType, String mode) {
            this.tempFile = tempFile;
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.mode = mode;
        }
    }

    private static class IncomingItem {
        final String id;
        final String name;
        final String mime;
        final long size;
        final File file;
        final boolean recovered;

        IncomingItem(String id, String name, String mime, long size, File file, boolean recovered) {
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.size = size;
            this.file = file;
            this.recovered = recovered;
        }
    }

    private final ActivityResultLauncher<Intent> filePickerLauncher =
        registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
            if (filePathCallback == null) return;
            Uri[] results = null;
            if (result.getResultCode() == RESULT_OK && result.getData() != null) {
                Intent data = result.getData();
                ClipData clipData = data.getClipData();
                if (clipData != null) {
                    results = new Uri[clipData.getItemCount()];
                    for (int i = 0; i < clipData.getItemCount(); i++) {
                        results[i] = clipData.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{ data.getData() };
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
        });

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setDatabaseEnabled(true);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded = true;
                notifyWebOfPendingShares();
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                filePickerLauncher.launch(intent);
                return true;
            }
        });

        Intent launchIntent = getIntent();
        boolean shareLaunch = isShareIntent(launchIntent);
        if (MediaResolver.requestMissingPermissions(this, REQ_MEDIA_PERMS)) {
            if (shareLaunch) pendingPermissionIntent = launchIntent;
        } else if (shareLaunch) {
            handleIncomingIntent(launchIntent);
        }

        webView.loadUrl("file:///android_asset/index.html");
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MEDIA_PERMS && pendingPermissionIntent != null) {
            Intent deferred = pendingPermissionIntent;
            pendingPermissionIntent = null;
            handleIncomingIntent(deferred);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    @Override
    protected void onDestroy() {
        ioExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    private boolean isShareIntent(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        return Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action);
    }

    @SuppressWarnings("deprecation")
    private void handleIncomingIntent(Intent intent) {
        if (!isShareIntent(intent)) return;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();

        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) uris.add(uri);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }

        if (uris.isEmpty() && intent.getClipData() != null) {
            ClipData cd = intent.getClipData();
            for (int i = 0; i < cd.getItemCount(); i++) {
                Uri u = cd.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }
        if (uris.isEmpty()) return;

        ioExecutor.execute(() -> {
            File dir = new File(getCacheDir(), "incoming_shares");
            if (!dir.exists()) dir.mkdirs();

            for (Uri uri : uris) {
                try {
                    String name = resolveDisplayName(uri);
                    String mime = getContentResolver().getType(uri);
                    if (mime == null || mime.isEmpty()) mime = "application/octet-stream";

                    MediaResolver.ResolvedStream resolved = MediaResolver.openBestStream(this, uri, name, mime);
                    if (resolved.stream == null) continue;

                    String id = UUID.randomUUID().toString();
                    File dest = new File(dir, id + ".bin");
                    long total = 0;

                    try (InputStream in = resolved.stream;
                         FileOutputStream out = new FileOutputStream(dest)) {
                        byte[] buf = new byte[16384];
                        int read;
                        while ((read = in.read(buf)) != -1) {
                            out.write(buf, 0, read);
                            total += read;
                        }
                    }

                    IncomingItem item = new IncomingItem(id, name, mime, total, dest, resolved.recoveredOriginal);
                    incomingFiles.put(id, item);
                    pendingShares.add(item);
                } catch (Exception e) {
                    runOnUiThread(() -> Toast.makeText(
                        MainActivity.this,
                        "Could not read shared file: " + e.getMessage(),
                        Toast.LENGTH_SHORT
                    ).show());
                }
            }
            notifyWebOfPendingShares();
        });
    }

    private void notifyWebOfPendingShares() {
        if (!pageLoaded || webView == null || pendingShares.isEmpty()) return;
        runOnUiThread(() -> webView.evaluateJavascript(
            "if (window.__prismPullPendingShares) { window.__prismPullPendingShares(); }", null
        ));
    }

    private String resolveDisplayName(Uri uri) {
        String name = null;
        try (Cursor cursor = getContentResolver().query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) name = cursor.getString(idx);
            }
        } catch (Exception ignored) {}
        if (name == null || name.trim().isEmpty()) {
            String last = uri.getLastPathSegment();
            name = (last != null && !last.trim().isEmpty()) ? last : "shared_file";
        }
        return sanitizeFileName(name);
    }

    private String sanitizeFileName(String raw) {
        if (raw == null) return "cleaned_file";
        String clean = raw.replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_").trim();
        while (clean.startsWith(".")) clean = clean.substring(1);
        return clean.isEmpty() ? "cleaned_file" : clean;
    }

    private void streamFileToDownloads(File source, String safeName, String safeMime) throws Exception {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
            values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new Exception("MediaStore insert failed");
            try (InputStream in = new BufferedInputStream(new FileInputStream(source));
                 OutputStream out = getContentResolver().openOutputStream(uri)) {
                if (out == null) throw new Exception("Cannot open output stream");
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            }
        } else {
            File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            File outFile = new File(downloads, safeName);
            try (InputStream in = new BufferedInputStream(new FileInputStream(source));
                 FileOutputStream out = new FileOutputStream(outFile)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            }
        }
    }

    public class AndroidBridge {
        @JavascriptInterface
        public String beginTransfer(String fileName, String mimeType, String mode) {
            try {
                String safeName = sanitizeFileName(fileName);
                String safeMime = (mimeType == null || mimeType.isEmpty()) ? "application/octet-stream" : mimeType;
                String safeMode = "share".equals(mode) ? "share" : "download";
                File dir = new File(getCacheDir(), "share".equals(safeMode) ? "shared_clean" : "transfers");
                if (!dir.exists()) dir.mkdirs();

                String sessionId = UUID.randomUUID().toString();
                File temp = "share".equals(safeMode) ? new File(dir, safeName) : new File(dir, sessionId + ".tmp");
                if (temp.exists()) temp.delete();

                outgoingSessions.put(sessionId, new TransferSession(temp, safeName, safeMime, safeMode));
                return sessionId;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean appendTransferChunk(String sessionId, String base64Chunk) {
            TransferSession session = outgoingSessions.get(sessionId);
            if (session == null) return false;
            try {
                byte[] bytes = Base64.decode(base64Chunk, Base64.DEFAULT);
                try (FileOutputStream fos = new FileOutputStream(session.tempFile, true)) {
                    fos.write(bytes);
                }
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String finishTransfer(String sessionId) {
            TransferSession session = outgoingSessions.remove(sessionId);
            if (session == null) return "ERR:Invalid session";
            try {
                if ("share".equals(session.mode)) {
                    Uri contentUri = FileProvider.getUriForFile(
                        MainActivity.this, getPackageName() + ".fileprovider", session.tempFile
                    );
                    runOnUiThread(() -> {
                        Intent shareIntent = new Intent(Intent.ACTION_SEND);
                        shareIntent.setType(session.mimeType);
                        shareIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
                        shareIntent.setClipData(ClipData.newRawUri(session.fileName, contentUri));
                        shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        startActivity(Intent.createChooser(shareIntent, "Share clean file via"));
                    });
                    return "OK:SHARED";
                } else {
                    streamFileToDownloads(session.tempFile, session.fileName, session.mimeType);
                    session.tempFile.delete();
                    runOnUiThread(() -> Toast.makeText(
                        MainActivity.this, "Saved to Downloads: " + session.fileName, Toast.LENGTH_LONG
                    ).show());
                    return "OK:DOWNLOADED";
                }
            } catch (Exception e) {
                session.tempFile.delete();
                runOnUiThread(() -> Toast.makeText(
                    MainActivity.this, "Transfer failed: " + e.getMessage(), Toast.LENGTH_LONG
                ).show());
                return "ERR:" + e.getMessage();
            }
        }

        @JavascriptInterface
        public void abortTransfer(String sessionId) {
            TransferSession session = outgoingSessions.remove(sessionId);
            if (session != null && session.tempFile.exists()) session.tempFile.delete();
        }

        @JavascriptInterface
        public String consumePendingSharesJson() {
            JSONArray arr = new JSONArray();
            IncomingItem item;
            while ((item = pendingShares.poll()) != null) {
                try {
                    JSONObject obj = new JSONObject();
                    obj.put("id", item.id);
                    obj.put("name", item.name);
                    obj.put("mime", item.mime);
                    obj.put("size", item.size);
                    obj.put("recovered", item.recovered);
                    arr.put(obj);
                } catch (Exception ignored) {}
            }
            return arr.toString();
        }

        @JavascriptInterface
        public String readIncomingChunk(String id, int offset, int length) {
            IncomingItem item = incomingFiles.get(id);
            if (item == null || !item.file.exists()) return "";
            try (RandomAccessFile raf = new RandomAccessFile(item.file, "r")) {
                raf.seek(offset);
                int toRead = (int) Math.min(length, Math.max(0, item.size - offset));
                if (toRead <= 0) return "";
                byte[] buf = new byte[toRead];
                raf.readFully(buf);
                return Base64.encodeToString(buf, Base64.NO_WRAP);
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void releaseIncomingFile(String id) {
            IncomingItem item = incomingFiles.remove(id);
            if (item != null && item.file.exists()) item.file.delete();
        }

        @JavascriptInterface
        public void saveBase64File(String base64Data, String fileName, String mimeType) {
            String sid = beginTransfer(fileName, mimeType, "download");
            if (!sid.isEmpty() && appendTransferChunk(sid, base64Data)) finishTransfer(sid);
            else abortTransfer(sid);
        }
    }
}
