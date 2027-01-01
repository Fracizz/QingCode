package com.qingcode.next;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.io.StringReader;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.Arrays;
import java.util.Base64;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPOutputStream;

public final class PureLogicTest {
  private PureLogicTest() {}

  public static void main(String[] args) throws Exception {
    check("MWCuulIR6vodGBQyBPvGq9qkxdsJUKMjFkA2y_nZRGo".equals(
        AccountRules.additionalJoinKey("k".repeat(43), "alice", "b".repeat(32))), "member join compatibility");
    String quoted = Json.quote("x\n\u2028</script>");
    check(quoted.startsWith("\"") && quoted.endsWith("\""), "quote boundaries");
    check(quoted.contains("\\n"), "quote newline");
    check(quoted.contains("\\u2028"), "quote line separator");
    check(quoted.contains("\\u003C"), "quote angle bracket");
    check(!quoted.contains("\n") && !quoted.contains("\u2028"), "quote removes raw separators");
    check(Json.stringify(null).equals("null"), "stringify null");
    check(Json.stringify("a\n").equals("\"a\\n\""), "stringify string");
    check(Json.stringify(Boolean.TRUE).equals("true"), "stringify boolean");
    check(Json.stringify(Integer.valueOf(7)).equals("7"), "stringify number");

    byte[] bytes = new byte[32];
    StringBuilder uppercase = new StringBuilder();
    for (int i = 0; i < bytes.length; i++) {
      bytes[i] = (byte) i;
      if (i > 0) uppercase.append(':');
      uppercase.append(String.format("%02X", i));
    }
    String expected = Fingerprints.toHex(bytes);
    check(expected.length() == 64, "hex length");
    check(Fingerprints.sha256Hex(new byte[] { 0 }).equals(
      "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d"), "sha256");
    check(expected.equals(Fingerprints.normalize(uppercase.toString())), "normalize uppercase fp");
    check(Fingerprints.normalize("SHA256:" + expected) == null, "reject base64 fp");
    check(Fingerprints.normalize("zz") == null, "reject invalid fp");
    check(Fingerprints.normalize(null) == null, "reject null fp");
    verifyPairingLinks();
    String application = "com.qingcode.companion";
    check(NativeFileRules.sharedImageAddress("content", "media", "/external/images/1", application), "shared content URI accepted");
    check(!NativeFileRules.sharedImageAddress("file", null, "/sdcard/photo.png", application), "shared file URI rejected");
    check(!NativeFileRules.sharedImageAddress("content", application + ".provider", "/photo", application), "own provider rejected");
    check(!NativeFileRules.sharedImageAddress("content", "docs", "/Android/data/" + application + "/photo", application), "own storage path rejected");
    check(!NativeFileRules.sharedImageAddress("content", "10@media", "/photo", application), "cross-user URI rejected");
    check(DeviceNameRules.choose(" Example Phone 14 ", "Example", "N1400").equals("Example Phone 14"), "market name first");
    check(DeviceNameRules.choose("", "samsung", "SM-S9180").equals("samsung SM-S9180"), "manufacturer and model");
    check(DeviceNameRules.choose(null, "EXAMPLE", "Example N1400").equals("Example N1400"), "no repeated manufacturer");
    check(DeviceNameRules.choose(null, null, " \n").equals("Android"), "unknown device");
    check(DeviceNameRules.choose("x".repeat(79) + "\uD83D\uDCF1", null, null).equals("x".repeat(79)), "keep surrogate pairs whole");
    check(DeviceNameRules.headerValue("测试 14+").equals("%E6%B5%8B%E8%AF%95%2014%2B"), "device name header");
    verifyHubLogin();
    verifyAccountRules();
    verifyDownloadInputs();
    verifyProjectFileTransfer();
    verifyDownloadRecovery();
    verifyApkTransfer();
    verifyApkSigners();
    verifyReleaseUrls();
    verifyLanguageRules();
    verifyScreenCorner();
    verifyEventLines();
    verifyGzipBody();
    System.out.println("pure logic tests passed");
  }

  private static void verifyGzipBody() throws Exception {
    InputStream plain = new ByteArrayInputStream(new byte[] { 1 });
    check(GzipBody.open(plain, null) == plain, "identity body unchanged");
    check(GzipBody.open(null, "gzip") == null, "missing error body");

    PipedInputStream raw = new PipedInputStream(64 * 1024);
    PipedOutputStream pipe = new PipedOutputStream(raw);
    GZIPOutputStream gzip = new GZIPOutputStream(pipe, 512, true);
    gzip.write("{\"name\":\"ping\"}\n".getBytes(StandardCharsets.UTF_8));
    gzip.flush();
    // 连接未结束、后面没有新数据时，已冲刷的一行也必须立即可读。
    ExecutorService reader = Executors.newSingleThreadExecutor(task -> {
      Thread thread = new Thread(task);
      thread.setDaemon(true);
      return thread;
    });
    try {
      EventLines lines = new EventLines(
        new InputStreamReader(GzipBody.open(raw, "gzip"), StandardCharsets.UTF_8), 1024);
      check("{\"name\":\"ping\"}".equals(reader.submit(lines::next).get(5, TimeUnit.SECONDS)), "flushed gzip line");
      gzip.write("中文\n".getBytes(StandardCharsets.UTF_8));
      gzip.flush();
      check("中文".equals(reader.submit(lines::next).get(5, TimeUnit.SECONDS)), "next gzip line");
      gzip.close();
      check(reader.submit(lines::next).get(5, TimeUnit.SECONDS) == null, "gzip end");
      check(raw.read() < 0, "raw body drained");
    } finally {
      reader.shutdownNow();
    }
  }

  private static void verifyEventLines() throws Exception {
    String longLine = "中".repeat(8193);
    EventLines reader = new EventLines(new StringReader("short\r\n" + longLine + "\n\nend"), longLine.length());
    check("short".equals(reader.next()), "NDJSON CRLF");
    check(longLine.equals(reader.next()), "NDJSON retains multi-chunk lines");
    check("".equals(reader.next()), "NDJSON empty line");
    check("end".equals(reader.next()) && reader.next() == null, "NDJSON final line");
    try {
      new EventLines(new StringReader(longLine), longLine.length() - 1).next();
      throw new AssertionError("NDJSON must enforce the line limit");
    } catch (IOException expected) {
      check(expected.getMessage() != null, "NDJSON overlong line reports error");
    }
  }

  private static void verifyPairingLinks() {
    String link = "qingcode-next://pair?v=1&host=%5B%3A%3A1%5D&port=38500";
    check(link.equals(NativeFileRules.pairingLink(link)), "keeps encoded pairing fields");
    check(NativeFileRules.pairingLink("https://pair/?v=1") == null, "rejects another scheme");
    check(NativeFileRules.pairingLink("qingcode-next://pair.example?v=1") == null, "rejects another host");
    check(NativeFileRules.pairingLink("qingcode-next://user@pair?v=1") == null, "rejects authority credentials");
    check(NativeFileRules.pairingLink("qingcode-next://pair:38500?v=1") == null, "rejects authority ports");
    check(NativeFileRules.pairingLink("qingcode-next://pair/path?v=1") == null, "rejects path");
    check(NativeFileRules.pairingLink("qingcode-next://pair?v=1#fragment") == null, "rejects fragments");
    check(NativeFileRules.pairingLink("qingcode-next://pair") == null, "requires pairing fields");
    check(NativeFileRules.pairingLink("qingcode-next://pair?") == null, "rejects empty query");
    String invite = "qingcode-next://account?v=1&host=10.0.0.2&port=47391&code=abc";
    check(invite.equals(NativeFileRules.pairingLink(invite)), "keeps account invites");
    check(NativeFileRules.pairingLink("qingcode-next://accounts?v=1") == null, "rejects a similar host");
    check(NativeFileRules.pairingLink("qingcode-next://account/path?v=1") == null, "rejects account paths");
    check(NativeFileRules.pairingLink("qingcode-next://account") == null, "requires invite fields");
  }

  private static void verifyAccountRules() throws Exception {
    for (String path : new String[] { "/account/enroll", "/account/challenge", "/account/login", "/account/roster", "/account/request" }) {
      check(AccountRules.requestPath(path), "allows " + path);
    }
    for (String path : new String[] { null, "", "/rpc", "/account", "/account/", "/account/login/",
      "/account/login?x=1", "/account/../rpc", "/Account/login" }) {
      check(!AccountRules.requestPath(path), "rejects path " + path);
    }

    // 与电脑端 HubService.loginProof 相同输入的结果。
    String hubKey = "k".repeat(43);
    String proofData = "qn-account-join-v1-proof\n" + "a".repeat(64) + "\n" + "b".repeat(64);
    check("jAMX7t24qn9b_pk9tv4IiJbPsm4ZqhjMcFEz_VlYi8M".equals(AccountRules.joinProof(hubKey, proofData)), "proves a join request");
    check(AccountRules.joinProof(hubKey, "x" + proofData) == null, "proves nothing else with the Hub key");
    check(AccountRules.joinProof(hubKey, proofData + "x".repeat(1024)) == null, "limits the proof content");
    check(AccountRules.joinProof(hubKey, null) == null, "requires proof content");

    String prefix = "qn-account-login-v1\n";
    check(AccountRules.signable(prefix + "account\nfingerprint\nmember\nnonce"), "signs login content");
    check(AccountRules.signable(prefix + "x".repeat(1024 - prefix.length())), "signs up to 1 KiB");
    check(!AccountRules.signable(prefix + "x".repeat(1025 - prefix.length())), "rejects oversized content");
    check(!AccountRules.signable(prefix + "中".repeat(400)), "limits UTF-8 bytes rather than characters");
    check(!AccountRules.signable("qn-account-login-v1"), "requires the full prefix");
    check(!AccountRules.signable("x" + prefix), "rejects a shifted prefix");
    check(!AccountRules.signable(null), "rejects missing content");

    java.security.KeyPairGenerator generator = java.security.KeyPairGenerator.getInstance("EC");
    generator.initialize(new java.security.spec.ECGenParameterSpec("secp256r1"));
    java.security.KeyPair pair = generator.generateKeyPair();
    String data = "{\"v\":1,\"name\":\"书房电脑\"}";
    java.security.Signature signer = java.security.Signature.getInstance("SHA256withECDSA");
    signer.initSign(pair.getPrivate());
    signer.update(data.getBytes(StandardCharsets.UTF_8));
    String publicKey = AccountRules.base64Url(pair.getPublic().getEncoded());
    String signature = AccountRules.base64Url(signer.sign());
    check(publicKey.indexOf('=') < 0 && signature.indexOf('=') < 0, "omits base64url padding");
    check(AccountRules.verify(publicKey, data, signature), "verifies a signature");
    check(!AccountRules.verify(publicKey, data + " ", signature), "rejects changed content");
    check(!AccountRules.verify(publicKey, data, AccountRules.base64Url(new byte[70])), "rejects a malformed signature");
    check(!AccountRules.verify(AccountRules.base64Url(new byte[91]), data, signature), "rejects a malformed key");
    check(!AccountRules.verify(publicKey + "=", data, signature), "rejects padded input");
    check(!AccountRules.verify(publicKey, data, "+/"), "rejects standard base64");
    check(!AccountRules.verify(publicKey, null, signature), "rejects missing data");
  }

  private static void verifyHubLogin() throws BridgeException {
    String host = "203.0.113.24";
    String fingerprint = "a".repeat(64);
    String key = "k".repeat(43);
    String code = "qnhub://login?fp=" + fingerprint + "&host=" + host + "&key=" + key + "&port=16003";
    HubLogin shortLogin = HubLogin.parse("alice@PoOrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urqzIwMy4wLjExMy4yNA:AAECAwQFBgcICQoLDA0ODw");
    check(shortLogin.endpoint().equals("203.0.113.24:16003") && shortLogin.fingerprint.equals("ab".repeat(32)) &&
      shortLogin.key.equals("9KbgseC1CCn_RpgVtoktYYbP-Qb_jQvU9xtcjiHZuA8"), "compact Hub login");
    HubLogin target = HubLogin.passwordTarget("alice@PoOrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urqzIwMy4wLjExMy4yNA: 自定义:密码 # ");
    check(target.key == null && target.endpoint().equals(shortLogin.endpoint()) &&
      target.fingerprint.equals(shortLogin.fingerprint), "password exchange requires pinned destination");
    try {
      HubLogin.passwordTarget("alice@2fwAAAT6DB:password");
      throw new AssertionError("unpinned Hub accepted");
    } catch (BridgeException expected) {
      check(expected.code.equals("bad_request"), "reject unpinned exchange");
    }
    HubLogin login = HubLogin.parse("\uFEFF  " + code + "\n");
    check("203.0.113.24:16003".equals(login.endpoint()), "IP Hub login on shared port");
    check(fingerprint.equals(login.fingerprint) && key.equals(login.key), "Hub credentials retained in native parser");
    check("hub.example:16003".equals(HubLogin.parse(code.replace(host, "hub.example")).endpoint()), "DNS Hub login");
    check("[::1]:16003".equals(HubLogin.parse(code.replace(host, "%5B%3A%3A1%5D")).endpoint()), "encoded IPv6 Hub login");
    check("[::ffff:192.0.2.1]:16003".equals(HubLogin.parse(code.replace(host, "::ffff:192.0.2.1")).endpoint()),
      "IPv4-mapped IPv6 Hub login");
    check(login.endpoint().equals(HubLogin.parse(code.replace("port=16003", "port=%2016003%20")).endpoint()),
      "port whitespace matches desktop URL params");
    for (String invalid : new String[] {
      code + "&host=other.example", code + "&debug=1", code + "#fragment", code.replace("qnhub", "https"),
      code.replace(host, "203.0.113.256"), code.replace(host, "example.com%40127.0.0.1"),
      code.replace(host, "example.com%2Fpath"), code.replace(host, key), code.replace(host, "127.0.0.1:16003"),
      code.replace(host, "%20" + host), code.replace(host, "::ffff:192.00.2.1"),
      code.replace("16003", "65536"), code.replace(fingerprint, "A".repeat(64)), code.replace(key, "abc")
    }) {
      try {
        HubLogin.parse(invalid);
        throw new AssertionError("accepted malformed Hub login");
      } catch (BridgeException error) {
        check("bad_request".equals(error.code) && !error.getMessage().contains(key), "Hub error omits credentials");
      }
    }
  }

  private static void verifyDownloadInputs() throws BridgeException {
    check("文件.txt".equals(NativeFileRules.fileName("C:\\项目\\文件.txt", "download")), "download basename");
    check("download".equals(NativeFileRules.fileName("/tmp/..", "download")), "rejects dot segments");
    check("a_.txt".equals(NativeFileRules.fileName("a\u202e.txt", "download")), "removes bidi controls");
    String longName = "😀".repeat(130) + ".txt";
    String fileName = NativeFileRules.fileName(longName, "download");
    check(fileName.codePointCount(0, fileName.length()) == 120 && fileName.endsWith(".txt"), "limits name with extension");
    check("text/plain".equals(NativeFileRules.documentMime("TEXT/PLAIN")), "normalizes MIME");
    check("application/octet-stream".equals(NativeFileRules.documentMime("*/*")), "rejects wildcard MIME");
    check(Arrays.equals(new byte[] { 1, 2, 3 }, NativeFileRules.decodeChunk("AQID")), "decodes base64 chunks");
    String largestChunk = Base64.getEncoder().encodeToString(new byte[NativeFileRules.DATA_CHUNK_BYTES]);
    check(NativeFileRules.decodeChunk(largestChunk).length == NativeFileRules.DATA_CHUNK_BYTES, "accepts exact chunk cap");
    rejectsDownloadChunk(Base64.getEncoder().encodeToString(new byte[NativeFileRules.DATA_CHUNK_BYTES + 1]));
    rejectsDownloadChunk("@@");
    rejectsDownloadChunk("");
    check("image/png".equals(NativeFileRules.imageMime(new byte[] { (byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10 })), "PNG signature");
    check("image/webp".equals(NativeFileRules.imageMime("RIFF0000WEBP".getBytes(java.nio.charset.StandardCharsets.US_ASCII))), "WebP signature");
    check(NativeFileRules.imageMime(new byte[] { '<', 's', 'v', 'g', '>' }) == null, "rejects unknown image payloads");
    byte[] preview = { (byte) 0xff, (byte) 0xd8, (byte) 0xff, 0, 1 };
    String encoded = Base64.getEncoder().encodeToString(preview);
    check(Arrays.equals(preview, NativeFileRules.decodePreviewImage(encoded, "image/jpeg")), "preserves preview bytes");
    String oversizedPng = "iVBORw0KGgoA" + "A".repeat(14 * 1024 * 1024);
    for (String invalid : new String[] { encoded, "@@", "", oversizedPng }) {
      try {
        NativeFileRules.decodePreviewImage(invalid, "image/png");
        throw new AssertionError("accepted invalid preview image");
      } catch (BridgeException expected) {
        check("bad_request".equals(expected.code), "invalid preview image error");
      }
    }
    byte[] heic = { 0, 0, 0, 24, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c', 0, 0, 0, 0, 'm', 'i', 'f', '1', 'h', 'e', 'i', 'c' };
    check(NativeFileRules.isHeif(heic, null), "HEIC major brand");
    byte[] compatible = { 0, 0, 0, 20, 'f', 't', 'y', 'p', 'a', 'b', 'c', 'd', 0, 0, 0, 0, 'm', 'i', 'f', '1' };
    check(NativeFileRules.isHeif(compatible, null), "HEIF compatible brand");
    byte[] mp4 = { 0, 0, 0, 20, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 'h', 'e', 'i', 'c', 'm', 'p', '4', '1' };
    check(!NativeFileRules.isHeif(mp4, null), "minor version is not a brand");
    check(NativeFileRules.isHeif(null, "image/HEIC"), "HEIC declared mime");
    check(!NativeFileRules.isHeif(new byte[] { (byte) 0xff, (byte) 0xd8, (byte) 0xff }, "image/jpeg"), "JPEG is not HEIF");
    check(NativeFileRules.isPickerId("1000012345.jpg") && NativeFileRules.isPickerId("42"), "photo picker id");
    check(!NativeFileRules.isPickerId("Screenshot_2027.png") && !NativeFileRules.isPickerId("2027-01-01.png")
      && !NativeFileRules.isPickerId(null), "real file name is kept");
    check(NativeFileRules.imagePreset("medium").maxEdge == 1600, "medium preset");
    check(NativeFileRules.imagePreset(null).maxEdge == 1600, "default preset is medium");
    check(NativeFileRules.imagePreset("high").maxEdge < NativeFileRules.imagePreset("medium").maxEdge, "high compresses more");
    check(NativeFileRules.imagePreset("low").keepOriginal && !NativeFileRules.imagePreset("medium").keepOriginal, "low keeps originals");
  }

  private static void verifyProjectFileTransfer() throws Exception {
    int block = NativeFileRules.DATA_CHUNK_BYTES;
    for (int size : new int[] { 0, 1, block, block + 1, 2 * block }) {
      byte[] file = new byte[size];
      if (size > 0) file[size - 1] = 42;
      ByteArrayOutputStream saved = new ByteArrayOutputStream();
      int[] requests = { 0 };
      ProjectFileTransfer.copy(size, (offset, version) -> {
        // 模拟最后一个有效分块到达后立即断网，空文件只允许首次读取。
        if (requests[0] > 0 && offset >= size) throw new IOException("offline after last chunk");
        check(offset == requests[0]++ * block, "sequential offsets");
        check(offset == 0 ? version == null : "v1".equals(version), "reuse initial version");
        byte[] data = Arrays.copyOfRange(file, (int) offset, Math.min((int) offset + block, size));
        return new ProjectFileTransfer.Chunk(size, "v1", data.length, Base64.getEncoder().encodeToString(data));
      }, saved, written -> check(written == saved.size(), "report only written bytes"));
      check(requests[0] == Math.max(1, (size + block - 1) / block), "no end-of-file request");
      check(Arrays.equals(saved.toByteArray(), file), "complete file after disconnect");
    }

    String first = Base64.getEncoder().encodeToString(new byte[block]);
    int size = block + 1;
    for (ProjectFileTransfer.Chunk invalid : new ProjectFileTransfer.Chunk[] {
      new ProjectFileTransfer.Chunk(size, "v2", 1, "AQ=="),
      new ProjectFileTransfer.Chunk(size + 1, "v1", 1, "AQ=="),
      new ProjectFileTransfer.Chunk(size, "v1", 0, ""),
      new ProjectFileTransfer.Chunk(size, "v1", 1, "AQI=")
    }) {
      ByteArrayOutputStream saved = new ByteArrayOutputStream();
      try {
        ProjectFileTransfer.copy(size, (offset, version) ->
          offset == 0 ? new ProjectFileTransfer.Chunk(size, "v1", block, first) : invalid, saved, written -> {});
        throw new AssertionError("accepted invalid final chunk");
      } catch (BridgeException expected) {
        check(saved.size() == block, "reject invalid final chunk before writing");
      }
    }
  }

  private static void verifyDownloadRecovery() throws Exception {
    int block = NativeFileRules.DATA_CHUNK_BYTES;
    int size = block + 3;
    byte[] bytes = new byte[size];
    bytes[0] = 7;
    bytes[block] = 19;
    bytes[size - 1] = 42;
    Path file = Files.createTempFile("qn-transfer", ".part");
    try {
      try {
        ProjectFileTransfer.stage(file.toFile(), size, null, (offset, version) -> {
          if (offset != 0) throw new IOException("process stopped");
          return new ProjectFileTransfer.Chunk(size, "v1", block,
            Base64.getEncoder().encodeToString(Arrays.copyOf(bytes, block)));
        }, written -> {});
        throw new AssertionError("expected interruption");
      } catch (IOException expected) {
        check(Files.size(file) == block, "retain completed chunks");
      }
      Files.write(file, new byte[] { 99 }, StandardOpenOption.APPEND);
      try {
        ProjectFileTransfer.stage(file.toFile(), size, "v1", (offset, version) -> {
          check(offset == block && "v1".equals(version), "resume on a chunk boundary with original version");
          return new ProjectFileTransfer.Chunk(size, "v2", 3, "AAAA");
        }, written -> {});
        throw new AssertionError("joined two file versions");
      } catch (BridgeException expected) {
        check("conflict".equals(expected.code) && Files.size(file) == block, "no partial or changed chunk");
      }
      ProjectFileTransfer.stage(file.toFile(), size, "v1", (offset, version) -> {
        check(offset == block && "v1".equals(version), "do not restart from zero");
        return new ProjectFileTransfer.Chunk(size, "v1", 3,
          Base64.getEncoder().encodeToString(Arrays.copyOfRange(bytes, block, size)));
      }, written -> check(written == block || written == size, "resume progress"));
      ProjectFileTransfer.stage(file.toFile(), size, "v1", (offset, version) -> {
        throw new AssertionError("completed download must publish offline");
      }, written -> check(written == size, "ready to publish"));
      check(Arrays.equals(bytes, Files.readAllBytes(file)), "exact content after recovery");
      ProjectFileTransfer.stage(file.toFile(), size, null, (offset, version) -> {
        check(offset == 0 && version == null, "missing version discards stale bytes");
        throw new IOException("offline");
      }, written -> {});
      throw new AssertionError("reused stale file");
    } catch (IOException expected) {
      check("offline".equals(expected.getMessage()) && Files.size(file) == 0, "no unversioned bytes");
    } finally {
      Files.deleteIfExists(file);
    }
  }

  private static void rejectsDownloadChunk(String raw) {
    try {
      NativeFileRules.decodeChunk(raw);
      throw new AssertionError("accepted invalid download chunk");
    } catch (BridgeException expected) {
      check("bad_request".equals(expected.code), "invalid download chunk error");
    }
  }

  private static void verifyApkTransfer() throws Exception {
    byte[] bytes = new byte[64 * 1024 + 1];
    bytes[bytes.length - 1] = 42;
    InputStream fixed = new ByteArrayInputStream(bytes) {
      @Override public synchronized int read(byte[] buffer, int offset, int count) {
        if (available() == 0) throw new AssertionError("waited for EOF after Content-Length");
        return super.read(buffer, offset, count);
      }
    };
    ByteArrayOutputStream saved = new ByteArrayOutputStream();
    long length = ApkTransfer.length(bytes.length, bytes.length);
    ApkTransfer.copy(fixed, saved, length, true, () -> false, count -> check(count == saved.size(), "APK progress"));
    check(Arrays.equals(bytes, saved.toByteArray()), "fixed length APK without EOF");

    saved.reset();
    ApkTransfer.copy(new ByteArrayInputStream(bytes), saved, -1, false, () -> false, null);
    check(Arrays.equals(bytes, saved.toByteArray()), "unknown length APK");
    try {
      ApkTransfer.length(3, 4);
      throw new AssertionError("accepted conflicting Content-Length");
    } catch (BridgeException error) {
      check("update_size".equals(error.code), "APK response size mismatch");
    }
    for (int size : new int[] { 0, 2, 4 }) {
      try {
        ApkTransfer.copy(new ByteArrayInputStream(new byte[size]), new ByteArrayOutputStream(),
          3, size < 3, () -> false, null);
        throw new AssertionError("accepted wrong APK size");
      } catch (BridgeException error) {
        check("update_size".equals(error.code), "incomplete or oversized APK");
      }
    }
  }

  private static void verifyApkSigners() {
    check(NativeFileRules.matchingSigners(Set.of("A", "B"), Set.of("B", "A")), "requires same signer set");
    check(!NativeFileRules.matchingSigners(Set.of("A"), Set.of("A", "B")), "rejects new signer");
    check(!NativeFileRules.matchingSigners(Set.of("A", "B"), Set.of("A")), "rejects missing signer");
    check(!NativeFileRules.matchingSigners(Set.of(), Set.of()), "rejects unsigned packages");
  }

  private static void verifyReleaseUrls() {
    String version = "0.0.3-beta.10";
    String github = "https://github.com/Fracizz/QingCode/releases/download/next-v" + version
      + "/QingCode-Next-" + version + "-android.apk";
    URI asset = NativeFileRules.releaseDownloadUrl(github, version);
    check(asset != null, "accepts the official GitHub APK");
    check(NativeFileRules.releaseDownloadUrl("https://example.com/Next.apk", version) == null, "rejects a custom APK URL");
    check(NativeFileRules.releaseDownloadUrl(github, "0.0.3") == null, "checks the GitHub release version");
    check(NativeFileRules.releaseDownloadUrl("https://gitee.com/owner/repo/releases/download/next-v0.0.3/file.apk", "0.0.3") != null,
      "accepts Gitee release attachments");
    check(NativeFileRules.releaseMetadataUrl("https://api.github.com/repos/Fracizz/QingCode/releases?per_page=100") != null,
      "accepts GitHub metadata");
    check(NativeFileRules.releaseMetadataUrl("https://gitee.com/api/v5/repos/owner/repo/releases/12/attach_files?per_page=100") != null,
      "accepts Gitee attachment metadata");
    check(NativeFileRules.releaseMetadataUrl("https://github.com/other/project/releases?per_page=100") == null,
      "rejects an unrelated metadata endpoint");
    check(NativeFileRules.releaseRedirectUrl(asset, "https://release-assets.githubusercontent.com/object?sig=abc", true) != null,
      "allows GitHub asset delivery");
    check(NativeFileRules.releaseRedirectUrl(asset, "https://release-assets.githubusercontent.com.evil.invalid/object", true) == null,
      "rejects a deceptive redirect host");
    check(NativeFileRules.releaseRedirectUrl(asset, "http://github.com/object", true) == null, "rejects a plaintext redirect");
    URI giteeAsset = NativeFileRules.releaseDownloadUrl("https://gitee.com/owner/repo/releases/download/next-v0.0.3/file.apk", "0.0.3");
    check(NativeFileRules.releaseRedirectUrl(giteeAsset, "https://foruda.gitee.com/attachment/file.apk?sig=abc", false) != null,
      "allows Gitee's attachment host");
    check(NativeFileRules.releaseRedirectUrl(giteeAsset, "https://foruda.gitee.com.evil.invalid/file.apk", false) == null,
      "rejects a deceptive Gitee redirect host");
    check(NativeFileRules.releaseRedirectUrl(asset, "https://foruda.gitee.com/attachment/file.apk", true) == null,
      "keeps GitHub and Gitee redirect hosts separate");
  }

  private static void verifyLanguageRules() {
    check(LanguageRules.validPreference("system") && LanguageRules.validPreference("zh")
      && LanguageRules.validPreference("en"), "accepts language preferences");
    check(!LanguageRules.validPreference(null) && !LanguageRules.validPreference("")
      && !LanguageRules.validPreference("zh-CN"), "rejects other language preferences");
    for (String tag : new String[] { "zh", "zh-CN", "zh-Hant-TW", "ZH_hk" }) {
      check("zh".equals(LanguageRules.resolve("system", tag)), "follows Chinese system language " + tag);
    }
    for (String tag : new String[] { "en-US", "ja-JP", "zha", "", null }) {
      check("en".equals(LanguageRules.resolve("system", tag)), "falls back to English for " + tag);
    }
    check("en".equals(LanguageRules.resolve("en", "zh-CN")), "English preference wins");
    check("zh".equals(LanguageRules.resolve("zh", "en-US")), "Chinese preference wins");
  }

  private static void verifyScreenCorner() {
    check(ScreenCorner.extraBottomGap(0, 0, 0) == 0, "square screen needs no gap");
    check(ScreenCorner.extraBottomGap(18, 0, 0) == 0, "tiny corner needs no gap");
    check(Math.abs(ScreenCorner.extraBottomGap(30, 0, 0) - 8f) < 0.1f, "gap for 30 radius");
    check(Math.abs(ScreenCorner.extraBottomGap(40, 0, 0) - 13.6f) < 0.1f, "gap for 40 radius");
    check(Math.abs(ScreenCorner.extraBottomGap(55, 0, 0) - 23.4f) < 0.1f, "gap for 55 radius");
    check(ScreenCorner.extraBottomGap(40, 24, 0) == 0, "navigation area already clears the corner");
    check(ScreenCorner.extraBottomGap(40, 300, 0) == 0, "keyboard needs no gap");
    check(ScreenCorner.extraBottomGap(40, 0, 40) == 0, "side inset moves the box past the corner");
  }

  private static void check(boolean condition, String name) {
    if (!condition) throw new AssertionError(name);
  }
}
