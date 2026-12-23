package com.prismmeta.app;

import android.Manifest;
import android.app.Activity;
import android.content.ContentUris;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public final class MediaResolver {
    private static final String READ_VISUAL_SELECTED = "android.permission.READ_MEDIA_VISUAL_USER_SELECTED";

    public static final class ResolvedStream {
        public final InputStream stream;
        public final boolean recoveredOriginal;

        public ResolvedStream(InputStream stream, boolean recoveredOriginal) {
            this.stream = stream;
            this.recoveredOriginal = recoveredOriginal;
        }
    }

    private MediaResolver() {}

    public static boolean requestMissingPermissions(Activity activity, int requestCode) {
        List<String> needed = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            boolean hasFull = ContextCompat.checkSelfPermission(activity, Manifest.permission.READ_MEDIA_IMAGES)
                == PackageManager.PERMISSION_GRANTED;
            boolean hasPartial = Build.VERSION.SDK_INT >= 34
                && ContextCompat.checkSelfPermission(activity, READ_VISUAL_SELECTED) == PackageManager.PERMISSION_GRANTED;
            if (!hasFull && !hasPartial) {
                needed.add(Manifest.permission.READ_MEDIA_IMAGES);
            }
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.ACCESS_MEDIA_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.ACCESS_MEDIA_LOCATION);
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.READ_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.READ_EXTERNAL_STORAGE);
            }
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.ACCESS_MEDIA_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.ACCESS_MEDIA_LOCATION);
            }
        } else {
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.READ_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
                needed.add(Manifest.permission.READ_EXTERNAL_STORAGE);
            }
        }

        if (needed.isEmpty()) return false;
        ActivityCompat.requestPermissions(activity, needed.toArray(new String[0]), requestCode);
        return true;
    }

    public static boolean hasImageReadAccess(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_IMAGES)
                == PackageManager.PERMISSION_GRANTED) return true;
            return Build.VERSION.SDK_INT >= 34
                && ContextCompat.checkSelfPermission(ctx, READ_VISUAL_SELECTED) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE)
            == PackageManager.PERMISSION_GRANTED;
    }

    public static ResolvedStream openBestStream(Context ctx, Uri sharedUri, String displayName, String mimeType) throws Exception {
        if (sharedUri != null && "content".equals(sharedUri.getScheme())
            && MediaStore.AUTHORITY.equals(sharedUri.getAuthority())) {
            InputStream directOrig = openMediaUri(ctx, sharedUri);
            if (directOrig != null) return new ResolvedStream(directOrig, true);
        }

        if (isImageCandidate(displayName, mimeType) && hasImageReadAccess(ctx)) {
            Uri matched = findOriginalInMediaStore(ctx, displayName);
            if (matched != null) {
                InputStream orig = openMediaUri(ctx, matched);
                if (orig != null) return new ResolvedStream(orig, true);
            }
        }

        return new ResolvedStream(ctx.getContentResolver().openInputStream(sharedUri), false);
    }

    private static boolean isImageCandidate(String name, String mime) {
        if (mime != null && mime.toLowerCase(Locale.ROOT).startsWith("image/")) return true;
        if (name == null) return false;
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.endsWith(".jpg") || lower.endsWith(".jpeg")
            || lower.endsWith(".png") || lower.endsWith(".webp") || lower.endsWith(".heic");
    }

    private static Uri findOriginalInMediaStore(Context ctx, String displayName) {
        if (displayName == null || displayName.trim().isEmpty()) return null;
        String clean = displayName.trim();

        Uri exact = queryMediaImage(ctx, MediaStore.Images.Media.DISPLAY_NAME + " = ?", new String[]{ clean });
        if (exact != null) return exact;

        int dot = clean.lastIndexOf('.');
        String stem = (dot > 0) ? clean.substring(0, dot) : clean;
        if (stem.length() >= 10) {
            return queryMediaImage(ctx, MediaStore.Images.Media.DISPLAY_NAME + " LIKE ?", new String[]{ stem + ".%" });
        }
        return null;
    }

    private static Uri queryMediaImage(Context ctx, String selection, String[] args) {
        String[] projection = new String[]{ MediaStore.Images.Media._ID };
        String sortOrder = MediaStore.Images.Media.DATE_MODIFIED + " DESC";
        try (Cursor cursor = ctx.getContentResolver().query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection, selection, args, sortOrder
        )) {
            if (cursor != null && cursor.moveToFirst()) {
                long id = cursor.getLong(0);
                return ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static InputStream openMediaUri(Context ctx, Uri mediaUri) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                InputStream orig = ctx.getContentResolver().openInputStream(MediaStore.setRequireOriginal(mediaUri));
                if (orig != null) return orig;
            } catch (Exception ignored) {}
        }
        try {
            return ctx.getContentResolver().openInputStream(mediaUri);
        } catch (Exception ignored) {
            return null;
        }
    }
}
