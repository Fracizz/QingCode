package com.qingcode.next;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import org.json.JSONException;
import org.json.JSONObject;

import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.spec.ECGenParameterSpec;

/**
 * 账户成员身份：Android Keystore 里不可导出的 P-256 密钥，以及到节点网关的账户请求。
 * 密钥操作不加锁，调用方须在同一个线程上串行执行，避免并发生成时后一把覆盖前一把。
 */
final class NativeAccount {
  private static final String PROVIDER = "AndroidKeyStore";
  private static final String KEY_ALIAS = "qingcode_next_account_key";

  private NativeAccount() {}

  static JSONObject identity() throws BridgeException {
    KeyStore store = keyStore();
    try {
      if (!store.containsAlias(KEY_ALIAS)) generate();
    } catch (Exception error) {
      throw unavailable();
    }
    // 已有密钥读不出时不能悄悄换一把：公钥已经写进账户名单，换了只会让登录一直失败。
    try {
      Certificate certificate = store.getCertificate(KEY_ALIAS);
      if (certificate == null || privateKey(store) == null) throw invalidKey();
      return new JSONObject().put("publicKey", AccountRules.base64Url(certificate.getPublicKey().getEncoded()))
        .put("deviceName", DeviceName.get());
    } catch (BridgeException error) {
      throw error;
    } catch (Exception error) {
      throw invalidKey();
    }
  }

  static JSONObject sign(JSONObject params) throws BridgeException {
    Object data = params.opt("data");
    if (!(data instanceof String) || !AccountRules.signable((String) data)) {
      throw new BridgeException("bad_request", "只能签名账户登录内容");
    }
    KeyStore store = keyStore();
    try {
      if (!store.containsAlias(KEY_ALIAS)) {
        throw new BridgeException("storage", "本机账户密钥不存在，请移除账户后重新加入");
      }
      PrivateKey key = privateKey(store);
      if (key == null) throw invalidKey();
      Signature signer = Signature.getInstance("SHA256withECDSA");
      signer.initSign(key);
      signer.update(((String) data).getBytes(StandardCharsets.UTF_8));
      return new JSONObject().put("signature", AccountRules.base64Url(signer.sign()));
    } catch (BridgeException error) {
      throw error;
    } catch (Exception error) {
      throw invalidKey();
    }
  }

  static JSONObject verify(JSONObject params) throws BridgeException, JSONException {
    Object publicKey = params.opt("publicKey");
    Object data = params.opt("data");
    Object signature = params.opt("signature");
    if (!(publicKey instanceof String) || !(data instanceof String) || !(signature instanceof String)) {
      throw new BridgeException("bad_request", "签名校验参数格式不正确");
    }
    return new JSONObject().put("ok", AccountRules.verify((String) publicKey, (String) data, (String) signature));
  }

  static JSONObject reset() throws BridgeException, JSONException {
    KeyStore store = keyStore();
    try {
      if (store.containsAlias(KEY_ALIAS)) store.deleteEntry(KEY_ALIAS);
    } catch (Exception error) {
      throw new BridgeException("storage", "无法删除本机账户密钥，请重试");
    }
    return new JSONObject().put("ok", true);
  }

  static JSONObject request(JSONObject params) throws Exception {
    String path = params.optString("path", "");
    if (!AccountRules.requestPath(path)) throw new BridgeException("bad_request", "账户请求路径不受支持");
    String fingerprint = NativeBridge.requireFingerprint(params);
    String token = params.isNull("token") ? null : NativeBridge.requireToken(params);
    Object body = params.opt("body");
    if (!(body instanceof JSONObject)) throw new BridgeException("bad_request", "账户请求内容格式不正确");
    URL target = PinnedHttps.url(params, path);
    Object response = PinnedHttps.exchangeJson(target, fingerprint, token, (JSONObject) body,
      AccountRules.MAX_RESPONSE_BYTES);
    if (!(response instanceof JSONObject)) throw new BridgeException("protocol", "电脑返回的数据格式不正确");
    return (JSONObject) response;
  }

  private static KeyStore keyStore() throws BridgeException {
    try {
      KeyStore store = KeyStore.getInstance(PROVIDER);
      store.load(null);
      return store;
    } catch (Exception error) {
      throw unavailable();
    }
  }

  private static PrivateKey privateKey(KeyStore store) throws Exception {
    Key key = store.getKey(KEY_ALIAS, null);
    return key instanceof PrivateKey ? (PrivateKey) key : null;
  }

  private static void generate() throws Exception {
    KeyPairGenerator generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, PROVIDER);
    // 不要求解锁验证：节点令牌失效时要能在后台自动重新登录。
    generator.initialize(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .build());
    generator.generateKeyPair();
  }

  private static BridgeException unavailable() {
    return new BridgeException("storage", "系统密钥库不可用，无法使用账户功能");
  }

  private static BridgeException invalidKey() {
    return new BridgeException("storage", "本机账户密钥已失效，请移除账户后重新加入");
  }
}
