package com.qingcode.next;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Base64;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class SecureStorage {
  private static final String PREFS_NAME = "qingcode_next_native";
  private static final String VALUE_PREFIX = "enc_";
  private static final String DOWNLOAD = "native_project_download_v1";
  private static final String HUB_LOGIN = "native_hub_login_v1";
  private static final String KEY_ALIAS = "qingcode_next_storage_key";
  private static final String PROVIDER = "AndroidKeyStore";
  private static final String TRANSFORMATION = "AES/GCM/NoPadding";
  private static final int TAG_LENGTH_BITS = 128;
  private static final int MAX_HISTORY_PAGE_BYTES = 600 * 1024;

  private final SharedPreferences preferences;
  private final File historyDirectory;
  private final KeyStore keyStore;
  private SecretKey secretKey;

  SecureStorage(Context context) throws Exception {
    preferences = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    historyDirectory = new File(context.getNoBackupFilesDir(), "offline-history");
    keyStore = KeyStore.getInstance(PROVIDER);
    keyStore.load(null);
    secretKey = loadOrCreateKey();
  }

  String get(String key) throws Exception {
    AtomicFile page = historyPage(key);
    if (page != null) {
      try {
        return decrypt(new String(page.readFully(), StandardCharsets.UTF_8), key);
      } catch (FileNotFoundException ignored) {
        return null;
      }
    }
    String stored = preferences.getString(VALUE_PREFIX + key, null);
    if (stored == null) return null;
    try {
      return decrypt(stored, null);
    } catch (Exception ignored) {
      // 密文或 Keystore 密钥异常时不能回显原文，交给页面重新配对。
      throw new BridgeException("storage", "本地存储数据无法解密，请重新配对");
    }
  }

  void set(String key, String value) throws Exception {
    AtomicFile page = historyPage(key);
    if (page != null) {
      if (value == null) {
        page.delete();
        if (page.getBaseFile().exists()) throw new IOException("离线历史页清除失败");
        return;
      }
      if (value.getBytes(StandardCharsets.UTF_8).length > MAX_HISTORY_PAGE_BYTES) throw new IOException("离线历史页过大");
      byte[] bytes = encrypt(value, key).getBytes(StandardCharsets.UTF_8);
      FileOutputStream output = page.startWrite();
      try {
        output.write(bytes);
        output.getFD().sync();
        page.finishWrite(output);
      } catch (IOException error) {
        page.failWrite(output);
        throw error;
      }
      return;
    }
    SharedPreferences.Editor editor = preferences.edit();
    if (value == null) {
      editor.remove(VALUE_PREFIX + key);
    } else {
      editor.putString(VALUE_PREFIX + key, encrypt(value, null));
    }
    if (!editor.commit()) throw new IOException("本地存储写入失败");
  }

  // 下载恢复信息只供原生服务使用。与 WebView 可读写的 enc_* 键及 Hub 登录相互隔离。
  static boolean hasDownload(Context context) {
    return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).contains(DOWNLOAD);
  }

  String getDownload() throws Exception {
    String stored = preferences.getString(DOWNLOAD, null);
    return stored == null ? null : decrypt(stored, DOWNLOAD);
  }

  void setDownload(String value) throws Exception {
    if (!preferences.edit().putString(DOWNLOAD, encrypt(value, DOWNLOAD)).commit()) {
      throw new IOException("无法保存下载进度");
    }
  }

  static void clearDownload(Context context) {
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().remove(DOWNLOAD).commit();
  }

  String getHubLogin() throws Exception {
    // 只在原生管理层读取，以独立的存储键和认证上下文与 storage.* 隔离。
    String stored = preferences.getString(HUB_LOGIN, null);
    return stored == null ? null : decrypt(stored, HUB_LOGIN);
  }

  void setHubLogin(String value) throws Exception {
    SharedPreferences.Editor editor = preferences.edit();
    if (value == null) editor.remove(HUB_LOGIN);
    else editor.putString(HUB_LOGIN, encrypt(value, HUB_LOGIN));
    if (!editor.commit()) throw new IOException("本地存储写入失败");
  }

  private AtomicFile historyPage(String key) {
    // 正文逐页写入私有目录，避免一个对话更新时重写整份设置。
    if (!key.matches("offline-history-v1-page-[a-z0-9-]{1,80}")) return null;
    return new AtomicFile(new File(historyDirectory, key));
  }

  private String encrypt(String value, String page) throws Exception {
    Cipher cipher = Cipher.getInstance(TRANSFORMATION);
    cipher.init(Cipher.ENCRYPT_MODE, loadOrCreateKey());
    if (page != null) cipher.updateAAD(page.getBytes(StandardCharsets.UTF_8));
    byte[] iv = cipher.getIV();
    byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
    return Base64.encodeToString(iv, Base64.NO_WRAP) + "."
      + Base64.encodeToString(encrypted, Base64.NO_WRAP);
  }

  private String decrypt(String stored, String page) throws Exception {
    int separator = stored.indexOf('.');
    if (separator <= 0 || separator == stored.length() - 1) {
      throw new IOException("本地存储格式错误");
    }
    byte[] iv = Base64.decode(stored.substring(0, separator), Base64.NO_WRAP);
    byte[] encrypted = Base64.decode(stored.substring(separator + 1), Base64.NO_WRAP);
    Cipher cipher = Cipher.getInstance(TRANSFORMATION);
    cipher.init(Cipher.DECRYPT_MODE, loadOrCreateKey(), new GCMParameterSpec(TAG_LENGTH_BITS, iv));
    if (page != null) cipher.updateAAD(page.getBytes(StandardCharsets.UTF_8));
    return new String(cipher.doFinal(encrypted), StandardCharsets.UTF_8);
  }

  private synchronized SecretKey loadOrCreateKey() throws Exception {
    if (secretKey != null) return secretKey;
    if (!keyStore.containsAlias(KEY_ALIAS)) {
      KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
      KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(KEY_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build();
      generator.init(spec);
      generator.generateKey();
    }
    SecretKey key = (SecretKey) keyStore.getKey(KEY_ALIAS, null);
    if (key == null) throw new IOException("本地加密密钥不可用");
    secretKey = key;
    return key;
  }
}
