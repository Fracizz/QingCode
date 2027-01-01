package com.qingcode.next;

import java.net.URI;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.Set;

final class NativeFileRules {
  static final int MAX_IMAGE_COUNT = 20;
  static final int MAX_IMAGE_BYTES = 700 * 1024;
  private static final int MAX_PREVIEW_BYTES = 10 * 1024 * 1024;
  static final int DATA_CHUNK_BYTES = 256 * 1024;
  static final long MAX_DOWNLOAD_BYTES = 512L * 1024 * 1024;

  private NativeFileRules() {}

  static boolean sharedImageAddress(String scheme, String authority, String path, String packageName) {
    String owner = packageName.toLowerCase(Locale.ROOT);
    return "content".equals(scheme) && authority != null && !authority.trim().isEmpty() && !authority.contains("@")
      && !authority.toLowerCase(Locale.ROOT).startsWith(owner)
      && (path == null || !path.toLowerCase(Locale.ROOT).contains(owner));
  }

  // 配对链接和账户加入链接走同一条通道，由页面按主机名区分。
  static String pairingLink(String raw) {
    if (raw == null || raw.length() > 4096) return null;
    String value = raw.trim();
    try {
      URI uri = URI.create(value);
      String host = uri.getHost();
      if (!"qingcode-next".equalsIgnoreCase(uri.getScheme())
        || !("pair".equalsIgnoreCase(host) || "account".equalsIgnoreCase(host))
        || uri.getPort() != -1 || uri.getRawUserInfo() != null || uri.getRawQuery() == null || uri.getRawQuery().isEmpty()
        || uri.getRawFragment() != null) return null;
      String path = uri.getRawPath();
      return (path == null || path.isEmpty()) ? value : null;
    } catch (IllegalArgumentException ignored) {
      return null;
    }
  }

  static URI releaseMetadataUrl(String raw) {
    URI uri = releaseHttpsUrl(raw);
    if (uri == null || !"per_page=100".equals(uri.getRawQuery())) return null;
    String path = uri.getRawPath();
    if ("api.github.com".equalsIgnoreCase(uri.getHost()) && "/repos/Fracizz/QingCode/releases".equalsIgnoreCase(path)) return uri;
    if ("gitee.com".equalsIgnoreCase(uri.getHost())
      && path.matches("/api/v5/repos/[\\w.-]+/[\\w.-]+/releases(?:/[1-9]\\d*/attach_files)?")) return uri;
    return null;
  }

  static URI releaseDownloadUrl(String raw, String version) {
    URI uri = releaseHttpsUrl(raw);
    if (uri == null || !version.matches("\\d+\\.\\d+\\.\\d+(?:-beta\\.\\d+)?")) return null;
    String path = uri.getRawPath();
    if ("github.com".equalsIgnoreCase(uri.getHost()) && path.equalsIgnoreCase(
      "/Fracizz/QingCode/releases/download/next-v" + version + "/QingCode-Next-" + version + "-android.apk")) return uri;
    if ("gitee.com".equalsIgnoreCase(uri.getHost())
      && path.matches("/(?:api/v5/repos/)?[\\w.-]+/[\\w.-]+/releases/.+")) return uri;
    return null;
  }

  static URI releaseRedirectUrl(URI from, String location, boolean github) {
    if (location == null || location.isEmpty()) return null;
    try {
      URI uri = releaseHttpsUrl(from.resolve(location).toString());
      if (uri == null) return null;
      String host = uri.getHost().toLowerCase(Locale.ROOT);
      boolean allowed = github
        ? "github.com".equals(host) || "release-assets.githubusercontent.com".equals(host) || "objects.githubusercontent.com".equals(host)
        : "gitee.com".equals(host) || "foruda.gitee.com".equals(host)
          || "giteeusercontent.com".equals(host) || host.endsWith(".giteeusercontent.com")
          || "gitee-objects.oschina.net".equals(host);
      return allowed ? uri : null;
    } catch (IllegalArgumentException ignored) {
      return null;
    }
  }

  private static URI releaseHttpsUrl(String raw) {
    if (raw == null || raw.length() > 4096) return null;
    try {
      URI uri = URI.create(raw);
      return "https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null && uri.getRawUserInfo() == null
        && uri.getPort() == -1 && uri.getRawFragment() == null ? uri : null;
    } catch (IllegalArgumentException ignored) {
      return null;
    }
  }

  static boolean matchingSigners(Set<String> installed, Set<String> candidate) {
    return !candidate.isEmpty() && installed.equals(candidate);
  }

  static String fileName(String raw, String fallback) {
    String value = raw == null ? "" : raw.trim();
    int slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
    value = value.substring(slash + 1).replaceAll("[\\p{Cc}\\p{Cf}<>:\"|?*]", "_").trim();
    if (value.isEmpty() || ".".equals(value) || "..".equals(value)) return fallback;
    int codePoints = value.codePointCount(0, value.length());
    if (codePoints <= 120) return value;
    int dot = value.lastIndexOf('.');
    String suffix = dot >= 0 && value.length() - dot <= 15 ? value.substring(dot) : "";
    return value.substring(0, value.offsetByCodePoints(0, 120 - suffix.length())) + suffix;
  }

  static String documentMime(String raw) {
    String value = raw == null ? "" : raw.toLowerCase(Locale.ROOT);
    return value.matches("[a-z0-9][a-z0-9!#$&^_.+-]{0,62}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}")
      ? value : "application/octet-stream";
  }

  static byte[] decodeChunk(String raw) throws BridgeException {
    if (raw == null || raw.isEmpty() || raw.length() > ((DATA_CHUNK_BYTES + 2) / 3) * 4) {
      throw new BridgeException("bad_request", "下载分块大小不正确");
    }
    byte[] bytes;
    try {
      bytes = Base64.getDecoder().decode(raw);
    } catch (IllegalArgumentException ignored) {
      throw new BridgeException("bad_request", "下载分块不是有效的 base64");
    }
    if (bytes.length == 0 || bytes.length > DATA_CHUNK_BYTES) {
      throw new BridgeException("bad_request", "下载分块大小不正确");
    }
    return bytes;
  }

  static byte[] decodePreviewImage(String raw, String mime) throws BridgeException {
    if (raw.length() > ((MAX_PREVIEW_BYTES + 2) / 3) * 4) {
      throw new BridgeException("bad_request", "图片超过大小限制。");
    }
    byte[] bytes;
    try {
      bytes = Base64.getDecoder().decode(raw);
    } catch (IllegalArgumentException ignored) {
      throw new BridgeException("bad_request", "图片格式不受支持或文件已损坏。");
    }
    if (bytes.length > MAX_PREVIEW_BYTES) throw new BridgeException("bad_request", "图片超过大小限制。");
    if (mime == null || !mime.equals(imageMime(bytes))) {
      throw new BridgeException("bad_request", "图片格式不受支持或文件已损坏。");
    }
    return bytes;
  }

  static String imageMime(byte[] bytes) {
    if (startsWith(bytes, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
    if (startsWith(bytes, 0, 0xff, 0xd8, 0xff)) return "image/jpeg";
    if (startsWith(bytes, 0, 'G', 'I', 'F', '8', '7', 'a')
      || startsWith(bytes, 0, 'G', 'I', 'F', '8', '9', 'a')) return "image/gif";
    if (startsWith(bytes, 0, 'R', 'I', 'F', 'F') && startsWith(bytes, 8, 'W', 'E', 'B', 'P')) {
      return "image/webp";
    }
    return null;
  }

  /** 压缩档位：档位越高体积越小。返回最长边与依次尝试的 JPEG 质量，未知值按默认中档。 */
  static ImagePreset imagePreset(String level) {
    if ("high".equals(level)) return new ImagePreset(1080, new int[] { 64, 48, 36 }, false);
    // 低压缩优先保留画质：在体积允许时原样发送 PNG/JPEG/WebP。
    if ("low".equals(level)) return new ImagePreset(2048, new int[] { 90, 82, 64, 48 }, true);
    return new ImagePreset(1600, new int[] { 82, 64, 48 }, false);
  }

  static final class ImagePreset {
    final int maxEdge;
    final int[] qualities;
    final boolean keepOriginal;

    ImagePreset(int maxEdge, int[] qualities, boolean keepOriginal) {
      this.maxEdge = maxEdge;
      this.qualities = qualities;
      this.keepOriginal = keepOriginal;
    }
  }

  /** The system photo picker hides the real file name and reports the media id, such as 1000012345.jpg. */
  static boolean isPickerId(String name) {
    return name != null && name.matches("\\d+(\\.[A-Za-z0-9]+)?");
  }

  /** 识别 HEIF/HEIC：ISO BMFF 的 ftyp 盒，主品牌或兼容品牌属于 HEIF 系列。 */
  static boolean isHeif(byte[] bytes, String declaredMime) {
    if (declaredMime != null) {
      String mime = declaredMime.toLowerCase(Locale.ROOT);
      if (mime.equals("image/heif") || mime.equals("image/heic") || mime.startsWith("image/heif-")
        || mime.startsWith("image/heic-")) return true;
    }
    if (bytes == null || bytes.length < 12 || !startsWith(bytes, 4, 'f', 't', 'y', 'p')) return false;
    long boxSize = ((bytes[0] & 0xffL) << 24) | ((bytes[1] & 0xff) << 16) | ((bytes[2] & 0xff) << 8) | (bytes[3] & 0xff);
    int end = (int) Math.min(bytes.length, boxSize < 16 ? 12 : boxSize);
    for (int offset = 8; offset + 4 <= end; offset += 4) {
      // offset 12 是次版本号，不是品牌。
      if (offset == 12) continue;
      String brand = new String(bytes, offset, 4, java.nio.charset.StandardCharsets.US_ASCII);
      if (HEIF_BRANDS.contains(brand)) return true;
    }
    return false;
  }

  // 启动更新会加载此类，初始化也必须兼容最低支持的 Android API 26。
  private static final List<String> HEIF_BRANDS = Arrays.asList("heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1");

  private static boolean startsWith(byte[] bytes, int offset, int... signature) {
    if (bytes.length < offset + signature.length) return false;
    for (int index = 0; index < signature.length; index++) {
      if ((bytes[offset + index] & 0xff) != signature[index]) return false;
    }
    return true;
  }
}
