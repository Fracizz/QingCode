package com.qingcode.next;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.util.Arrays;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** 账户互联里不依赖 Android 的校验规则，单独成类便于用 JDK 单测。 */
final class AccountRules {
  static final String LOGIN_PREFIX = "qn-account-login-v1\n";
  static final String JOIN_PROOF_PREFIX = "qn-account-join-v1-proof\n";
  static final int MAX_SIGN_BYTES = 1024;
  // 名单最多 512 条、单条 4 KiB，留出转义和签名的余量。
  static final int MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

  // 待验内容是单条声明（上限 4 KiB），其余两项是 P-256 的公钥和签名。
  private static final int MAX_VERIFY_DATA_CHARS = 16 * 1024;
  private static final int MAX_PUBLIC_KEY_CHARS = 512;
  private static final int MAX_SIGNATURE_CHARS = 256;

  private AccountRules() {}

  static boolean requestPath(String path) {
    return "/account/enroll".equals(path) || "/account/challenge".equals(path)
      || "/account/login".equals(path) || "/account/roster".equals(path) || "/account/request".equals(path);
  }

  /** 设备密钥只用于节点登录，页面不能借它给其他内容背书。 */
  static boolean signable(String data) {
    return data != null && data.startsWith(LOGIN_PREFIX) && data.length() <= MAX_SIGN_BYTES
      && data.getBytes(StandardCharsets.UTF_8).length <= MAX_SIGN_BYTES;
  }

  /** Hub 登录 key 只用来证明加入申请，页面不能借它给其他内容背书。不符合时返回 null。 */
  static String joinProof(String key, String data) throws GeneralSecurityException {
    if (data == null || !data.startsWith(JOIN_PROOF_PREFIX) || data.length() > MAX_SIGN_BYTES) return null;
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
    return base64Url(mac.doFinal(data.getBytes(StandardCharsets.UTF_8)));
  }

  // Only the original login gets a salt, and only additional-login targets
  // need this key. Never send either key to the WebView.
  static String additionalJoinKey(String key, String user, String salt) throws GeneralSecurityException {
    if (!user.matches("[a-z][a-z0-9_-]{0,39}") || !salt.matches("[a-f0-9]{32}")) return null;
    MessageDigest hash = MessageDigest.getInstance("SHA-256");
    StringBuilder scope = new StringBuilder();
    for (byte b : hash.digest(key.getBytes(StandardCharsets.US_ASCII))) {
      scope.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
    }
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(key.getBytes(StandardCharsets.US_ASCII), "HmacSHA256"));
    String context = "qingcode-hub/member-password/v1/" + user + "/" + scope + "/" + salt;
    String password = base64Url(Arrays.copyOf(mac.doFinal(context.getBytes(StandardCharsets.US_ASCII)), 16));
    return base64Url(hash.digest(("qingcode-hub-v1:" + user + ":" + password).getBytes(StandardCharsets.US_ASCII)));
  }

  static String base64Url(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  /** 只接受无填充的 base64url，超长或格式不对时返回 null。 */
  static byte[] decodeBase64Url(String raw, int maxChars) {
    if (raw == null || raw.isEmpty() || raw.length() > maxChars || !raw.matches("[A-Za-z0-9_-]+")) return null;
    try {
      return Base64.getUrlDecoder().decode(raw);
    } catch (IllegalArgumentException ignored) {
      return null;
    }
  }

  /** 公钥、签名来自网络，任何解析失败都只表示验签不通过。 */
  static boolean verify(String publicKey, String data, String signature) {
    byte[] encodedKey = decodeBase64Url(publicKey, MAX_PUBLIC_KEY_CHARS);
    byte[] signed = decodeBase64Url(signature, MAX_SIGNATURE_CHARS);
    if (encodedKey == null || signed == null || data == null || data.length() > MAX_VERIFY_DATA_CHARS) return false;
    try {
      PublicKey key = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(encodedKey));
      Signature verifier = Signature.getInstance("SHA256withECDSA");
      verifier.initVerify(key);
      verifier.update(data.getBytes(StandardCharsets.UTF_8));
      return verifier.verify(signed);
    } catch (GeneralSecurityException | RuntimeException ignored) {
      return false;
    }
  }
}
