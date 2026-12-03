package __PKG__;

import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/**
 * In-app update system (owner pattern, same as WESAL / Eleslam):
 * checks a version manifest on GitHub when the app opens (throttled to
 * once per 6 hours), shows an in-app dialog with the new version + notes,
 * downloads the APK with REAL progress into the app's PRIVATE cache only
 * (never the phone's Downloads folder), verifies SHA-256, then opens the
 * system install prompt.
 */
public class UpdateManager {
    private static final String MANIFEST_URL =
        "https://raw.githubusercontent.com/eslamfifty40-byte/program-updates/main/manifest.json";
    private static final long CHECK_INTERVAL_MS = 6L * 60L * 60L * 1000L;

    public static void checkOnOpen(final android.app.Activity activity) {
        SharedPreferences prefs = activity.getSharedPreferences("fleet_update", Context.MODE_PRIVATE);
        long last = prefs.getLong("last_check", 0);
        long now = System.currentTimeMillis();
        if (now - last < CHECK_INTERVAL_MS) return;
        prefs.edit().putLong("last_check", now).apply();
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String json = httpGet(MANIFEST_URL);
                    if (json == null) return;
                    JSONObject root = new JSONObject(json);
                    JSONObject apps = root.optJSONObject("apps");
                    if (apps == null) return;
                    JSONObject mine = apps.optJSONObject(activity.getPackageName());
                    if (mine == null) return;
                    int remoteCode = mine.optInt("versionCode", 0);
                    PackageInfo pi = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
                    if (remoteCode <= pi.versionCode) return;
                    final String versionName = mine.optString("versionName", "");
                    final String notes = mine.optString("notes", "");
                    final String apkUrl = mine.optString("apk", "");
                    final String sha = mine.optString("sha256", "");
                    if (apkUrl.isEmpty()) return;
                    activity.runOnUiThread(new Runnable() {
                        @Override public void run() { showDialog(activity, versionName, notes, apkUrl, sha); }
                    });
                } catch (Exception ignored) {
                    // Update checks must never break the app.
                }
            }
        }).start();
    }

    private static void showDialog(final android.app.Activity activity, String versionName,
                                   String notes, final String apkUrl, final String sha) {
        if (activity.isFinishing()) return;
        String msg = "فيه إصدار جديد من التطبيق: " + versionName
            + (notes != null && !notes.isEmpty() ? "\n\n" + notes : "")
            + "\n\nالتحديث بيتحمّل جوه التطبيق وبيتثبّت على طول من غير ما ينزل في ملفات التنزيلات.";
        new AlertDialog.Builder(activity)
            .setTitle("يوجد تحديث جديد")
            .setMessage(msg)
            .setCancelable(true)
            .setPositiveButton("حدّث الآن", new android.content.DialogInterface.OnClickListener() {
                @Override public void onClick(android.content.DialogInterface d, int w) { download(activity, apkUrl, sha); }
            })
            .setNegativeButton("لاحقاً", null)
            .show();
    }

    private static void download(final android.app.Activity activity, final String apkUrl, final String sha) {
        final ProgressDialog pd = new ProgressDialog(activity);
        pd.setTitle("جاري تحميل التحديث");
        pd.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        pd.setMax(100);
        pd.setCancelable(false);
        pd.show();
        new Thread(new Runnable() {
            @Override public void run() {
            File out = null;
            try {
                File dir = new File(activity.getCacheDir(), "updates");
                if (!dir.exists()) dir.mkdirs();
                out = new File(dir, activity.getPackageName() + ".apk");
                HttpURLConnection conn = (HttpURLConnection) new URL(apkUrl).openConnection();
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(60000);
                conn.connect();
                if (conn.getResponseCode() != 200) throw new Exception("http " + conn.getResponseCode());
                long total = conn.getContentLength();
                InputStream in = conn.getInputStream();
                FileOutputStream fos = new FileOutputStream(out);
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                byte[] buf = new byte[16384];
                long done = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    fos.write(buf, 0, n);
                    md.update(buf, 0, n);
                    done += n;
                    if (total > 0) {
                        final int pct = (int) (done * 100 / total);
                        activity.runOnUiThread(new Runnable() {
                            @Override public void run() { pd.setProgress(pct); }
                        });
                    }
                }
                fos.close();
                in.close();
                if (sha != null && !sha.isEmpty()) {
                    String hex = toHex(md.digest());
                    if (!hex.equalsIgnoreCase(sha)) {
                        activity.runOnUiThread(new Runnable() {
                            @Override public void run() {
                                pd.dismiss();
                                Toast.makeText(activity, "التحميل ما اكتملش صح — حاول تاني", Toast.LENGTH_LONG).show();
                            }
                        });
                        return;
                    }
                }
                final File apkFile = out;
                activity.runOnUiThread(new Runnable() {
                    @Override public void run() {
                        pd.setProgress(100);
                        pd.dismiss();
                        promptInstall(activity, apkFile);
                    }
                });
            } catch (Exception e) {
                activity.runOnUiThread(new Runnable() {
                    @Override public void run() {
                        pd.dismiss();
                        Toast.makeText(activity, "التحديث ما نزلش — اتأكد من النت وحاول تاني", Toast.LENGTH_LONG).show();
                    }
                });
            }
            }
        }).start();
    }

    private static void promptInstall(android.app.Activity activity, File apkFile) {
        if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) {
            Toast.makeText(activity, "فعّل «تثبيت التطبيقات» للتطبيق ده عشان التحديث يتثبّت", Toast.LENGTH_LONG).show();
            try {
                Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + activity.getPackageName()));
                activity.startActivity(s);
            } catch (Exception ignored) {}
            return;
        }
        Uri uri = Uri.parse("content://" + activity.getPackageName() + ".updates/" + apkFile.getName());
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            activity.startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(activity, "مش قادر أفتح المثبّت", Toast.LENGTH_LONG).show();
        }
    }

    private static String httpGet(String url) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(20000);
        conn.setRequestProperty("Cache-Control", "no-cache");
        if (conn.getResponseCode() != 200) return null;
        InputStream in = conn.getInputStream();
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
        in.close();
        return bos.toString("UTF-8");
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder();
        for (byte b : bytes) sb.append(String.format("%02x", b));
        return sb.toString();
    }
}
