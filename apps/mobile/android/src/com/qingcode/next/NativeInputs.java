package com.qingcode.next;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorSpace;
import android.graphics.ImageDecoder;
import android.graphics.Paint;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.ext.SdkExtensions;
import android.provider.MediaStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

final class NativeInputs {
  private static final int MAX_BITMAP_PIXELS = 120_000_000;
  /** 档位的最长边放不下预算时，依次退到这些边长。 */
  private static final int[] FALLBACK_EDGES = { 1080, 720, 480 };
  /** Enough to hide the decoding time of several photos without holding many bitmaps at once. */
  private static final int PHOTO_THREADS = 3;
  private final ContentResolver resolver;
  private final ActivityRequests requests;

  NativeInputs(Context context, ActivityRequests requests) {
    resolver = context.getContentResolver();
    this.requests = requests;
  }

  JSONObject pickImages(JSONObject params) throws Exception {
    int count = cap(params.optInt("maxCount", NativeFileRules.MAX_IMAGE_COUNT), NativeFileRules.MAX_IMAGE_COUNT);
    int maxBytes = cap(params.optInt("maxBytes", NativeFileRules.MAX_IMAGE_BYTES), NativeFileRules.MAX_IMAGE_BYTES);
    NativeFileRules.ImagePreset preset = NativeFileRules.imagePreset(params.optString("compression", "medium"));
    Intent result = showImagePicker(count);
    JSONArray entries = new JSONArray();
    if (result == null) return new JSONObject().put("images", entries).put("skipped", 0);
    Set<Uri> selected = new LinkedHashSet<>();
    ClipData clips = result.getClipData();
    int picked = 0;
    if (clips != null) {
      picked = clips.getItemCount();
      for (int index = 0; index < Math.min(picked, count); index++) {
        Uri uri = clips.getItemAt(index).getUri();
        if (uri != null) selected.add(uri);
      }
    } else if (result.getData() != null) {
      picked = 1;
      selected.add(result.getData());
    }

    int heifUnsupported = 0;
    if (!selected.isEmpty()) {
      // Every photo gets the same share, so the photos do not wait for each other's size.
      int budget = maxBytes / selected.size();
      ExecutorService workers = Executors.newFixedThreadPool(Math.min(PHOTO_THREADS, selected.size()));
      try {
        List<Future<PickedPhoto>> photos = new ArrayList<>();
        for (Uri uri : selected) {
          int index = photos.size();
          photos.add(workers.submit(() -> readPicked(uri, index, budget, preset)));
        }
        // Reading the results in order keeps the order of the selection.
        for (Future<PickedPhoto> photo : photos) {
          try {
            PickedPhoto read = photo.get();
            if (read == PickedPhoto.HEIF_UNSUPPORTED) heifUnsupported++;
            else if (read != null) entries.put(read.entry);
          } catch (ExecutionException ignored) {
            // 单张照片无效或授权失效时，保留本次成功读入的其他照片。
          }
        }
      } finally {
        workers.shutdownNow();
      }
    }
    // 超出张数的单独返回，让界面提示「最多 N 张」，而不是误报为图片太大。
    int overLimit = Math.max(0, picked - count);
    return new JSONObject().put("images", entries)
      .put("skipped", Math.max(0, picked - overLimit - heifUnsupported - entries.length()))
      .put("overLimit", overLimit).put("heifUnsupported", heifUnsupported);
  }

  private PickedPhoto readPicked(Uri uri, int index, int budget, NativeFileRules.ImagePreset preset) throws Exception {
    if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) return null;
    // Android 9 起系统才能解码 HEIF；更低版本单独计数，提示原因而不是笼统地说图片太大。
    if (Build.VERSION.SDK_INT < 28 && NativeFileRules.isHeif(readHeader(uri), resolver.getType(uri))) {
      return PickedPhoto.HEIF_UNSUPPORTED;
    }
    Photo photo = readPhoto(uri, budget, preset);
    if (photo == null) return null;
    String name = ProjectDownloads.displayName(resolver, uri, fallbackName(index, photo.mime));
    if (NativeFileRules.isPickerId(name)) name = fallbackName(index, photo.mime);
    if (photo.converted && !name.toLowerCase(Locale.ROOT).endsWith(".jpg")) {
      int dot = name.lastIndexOf('.');
      name = (dot > 0 ? name.substring(0, dot) : name) + ".jpg";
    }
    String dataUrl = "data:" + photo.mime + ";base64," + Base64.getEncoder().encodeToString(photo.bytes);
    return new PickedPhoto(new JSONObject().put("name", name).put("mime", photo.mime).put("dataUrl", dataUrl));
  }

  /**
   * Opens the system photo picker, where a tap selects each photo and the grid loads from ready thumbnails.
   * The documents screen needs a long press to select several, so it only serves systems without the picker.
   */
  private Intent showImagePicker(int count) throws Exception {
    if (hasPhotoPicker()) {
      Intent photos = new Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*");
      // The picker rejects a limit of 1 and a limit above its own maximum.
      int limit = Math.min(count, MediaStore.getPickImagesMaxLimit());
      if (limit > 1) photos.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, limit);
      try {
        return requests.choose(photos, "photo_picker_unavailable", "当前设备无法打开系统图片选择界面");
      } catch (BridgeException error) {
        if (!"photo_picker_unavailable".equals(error.code)) throw error;
      }
    }
    Intent documents = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("image/*")
      .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, count > 1);
    return requests.choose(documents, "photo_picker_unavailable", "当前设备无法打开系统文件选择界面");
  }

  /** Built in since Android 13. Android 11 and 12 get it through a system module update. */
  private static boolean hasPhotoPicker() {
    return Build.VERSION.SDK_INT >= 33
      || Build.VERSION.SDK_INT >= 30 && SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2;
  }

  private Photo readPhoto(Uri uri, int limit, NativeFileRules.ImagePreset preset) throws IOException {
    if (limit <= 0) return null;
    return readPhoto(uri, readAtMost(uri, limit), limit, preset);
  }

  JSONObject readSharedImage(Uri uri, int index, int budget, String compression) throws IOException, org.json.JSONException, BridgeException {
    // 先读进有限缓冲区，再用同一份字节校验和解码。分享提供方即使换内容也无法绕开限制。
    byte[] original = readAtMost(uri, 16 * 1024 * 1024);
    if (original == null) throw new BridgeException("size", "图片超过大小限制");
    boolean heif = NativeFileRules.isHeif(java.util.Arrays.copyOf(original, Math.min(4096, original.length)), null);
    if (NativeFileRules.imageMime(original) == null && !heif || heif && Build.VERSION.SDK_INT < 28) {
      throw new BridgeException("format", "图片格式无法读取");
    }
    Photo photo = readPhoto(uri, original, budget, NativeFileRules.imagePreset(compression));
    if (photo == null) throw new BridgeException("format_or_size", "图片损坏或压缩后仍超过大小限制");
    String dataUrl = "data:" + photo.mime + ";base64," + Base64.getEncoder().encodeToString(photo.bytes);
    return new JSONObject().put("name", fallbackName(index, photo.mime)).put("mime", photo.mime)
      .put("dataUrl", dataUrl).put("bytes", photo.bytes.length);
  }

  private Photo readPhoto(Uri uri, byte[] original, int limit, NativeFileRules.ImagePreset preset) throws IOException {
    String mime = original == null ? null : NativeFileRules.imageMime(original);
    Photo kept = null;
    if (mime != null) {
      // 已经读入的截图可直接校验尺寸，无需再向相册提供方请求一遍。
      BitmapFactory.Options bounds = readBounds(uri, original);
      if (!validDimensions(bounds.outWidth, bounds.outHeight)) return null;
      if (original.length <= limit) kept = new Photo(original, mime, false);
      // GIF 重新编码会丢动画；低压缩档位在体积允许时保留原图。
      boolean fits = Math.max(bounds.outWidth, bounds.outHeight) <= preset.maxEdge;
      if ("image/gif".equals(mime) || (kept != null && preset.keepOriginal && fits)) return kept;
      if (!fits) kept = null;
    }

    // HEIF 等模型不接受的格式走这里，统一转成 JPEG。
    Bitmap source = decodeSmall(uri, original, preset.maxEdge);
    if (source == null) return kept;
    try {
      Photo compressed = compressedPhoto(source, limit, preset);
      // 小图重新编码可能反而更大，此时保留原图。
      if (kept != null && (compressed == null || compressed.bytes.length >= kept.bytes.length)) return kept;
      return compressed;
    } finally {
      source.recycle();
    }
  }

  private byte[] readHeader(Uri uri) throws IOException {
    try (InputStream input = resolver.openInputStream(uri)) {
      if (input == null) return null;
      byte[] header = new byte[64];
      int length = 0;
      int read;
      while (length < header.length && (read = input.read(header, length, header.length - length)) != -1) length += read;
      return java.util.Arrays.copyOf(header, length);
    }
  }

  private byte[] readAtMost(Uri uri, int limit) throws IOException {
    try (AssetFileDescriptor asset = resolver.openAssetFileDescriptor(uri, "r")) {
      if (asset == null) return null;
      long length = asset.getLength();
      if (length > limit) return null;
      ByteArrayOutputStream data = new ByteArrayOutputStream(length > 0 ? (int) length : 8192);
      try (InputStream input = asset.createInputStream()) {
        byte[] buffer = new byte[8192];
        int read;
        while ((read = input.read(buffer, 0, Math.min(buffer.length, limit - data.size() + 1))) != -1) {
          if (read > limit - data.size()) return null;
          data.write(buffer, 0, read);
        }
      }
      return data.toByteArray();
    }
  }

  private BitmapFactory.Options readBounds(Uri uri, byte[] original) throws IOException {
    BitmapFactory.Options bounds = new BitmapFactory.Options();
    bounds.inJustDecodeBounds = true;
    if (original != null) {
      BitmapFactory.decodeByteArray(original, 0, original.length, bounds);
    } else {
      try (InputStream input = resolver.openInputStream(uri)) {
        if (input != null) BitmapFactory.decodeStream(input, null, bounds);
      }
    }
    return bounds;
  }

  private static boolean validDimensions(int width, int height) {
    return width > 0 && height > 0 && (long) width * height <= MAX_BITMAP_PIXELS;
  }

  private Bitmap decodeSmall(Uri uri, byte[] original, int maxEdge) throws IOException {
    if (Build.VERSION.SDK_INT >= 28) {
      ImageDecoder.Source image = original == null ? ImageDecoder.createSource(resolver, uri)
        : ImageDecoder.createSource(ByteBuffer.wrap(original));
      return ImageDecoder.decodeBitmap(image, (decoder, info, src) -> {
        int width = info.getSize().getWidth();
        int height = info.getSize().getHeight();
        if (!validDimensions(width, height)) throw new IllegalArgumentException("图片尺寸不受支持");
        double ratio = Math.min(1.0, (double) maxEdge / Math.max(width, height));
        decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
        // HEIF 照片常带 Display P3 或 10 位色彩，转成 sRGB 再编码 JPEG，避免偏色。
        decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB));
        decoder.setTargetSize(Math.max(1, (int) (width * ratio)), Math.max(1, (int) (height * ratio)));
      });
    }
    BitmapFactory.Options bounds = readBounds(uri, original);
    if (!validDimensions(bounds.outWidth, bounds.outHeight)) return null;
    BitmapFactory.Options options = new BitmapFactory.Options();
    options.inSampleSize = 1;
    while (Math.max(bounds.outWidth, bounds.outHeight) / options.inSampleSize > maxEdge) options.inSampleSize *= 2;
    if (original != null) return BitmapFactory.decodeByteArray(original, 0, original.length, options);
    try (InputStream input = resolver.openInputStream(uri)) {
      return input == null ? null : BitmapFactory.decodeStream(input, null, options);
    }
  }

  private static Photo compressedPhoto(Bitmap source, int limit, NativeFileRules.ImagePreset preset) {
    int sourceWidth = source.getWidth();
    int sourceHeight = source.getHeight();
    int longest = Math.max(sourceWidth, sourceHeight);
    int previousEdge = 0;
    ByteArrayOutputStream encoded = new ByteArrayOutputStream();
    int[] edges = new int[FALLBACK_EDGES.length + 1];
    edges[0] = preset.maxEdge;
    System.arraycopy(FALLBACK_EDGES, 0, edges, 1, FALLBACK_EDGES.length);
    for (int maxEdge : edges) {
      int edge = Math.min(longest, maxEdge);
      // 只往小退：比档位最长边还大的回退边长跳过。
      if (edge == previousEdge || maxEdge > preset.maxEdge) continue;
      previousEdge = edge;
      int width = Math.max(1, sourceWidth * edge / longest);
      int height = Math.max(1, sourceHeight * edge / longest);
      Bitmap output = source;
      try {
        if (edge < longest || source.hasAlpha()) {
          output = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
          Canvas canvas = new Canvas(output);
          canvas.drawColor(Color.WHITE);
          canvas.drawBitmap(source, null, new Rect(0, 0, width, height), new Paint(Paint.FILTER_BITMAP_FLAG));
        }
        for (int quality : preset.qualities) {
          encoded.reset();
          if (output.compress(Bitmap.CompressFormat.JPEG, quality, encoded) && encoded.size() <= limit) {
            return new Photo(encoded.toByteArray(), "image/jpeg", true);
          }
        }
      } finally {
        if (output != source) output.recycle();
      }
    }
    return null;
  }

  private static int cap(int requested, int maximum) {
    return Math.max(1, Math.min(requested, maximum));
  }

  private static String fallbackName(int index, String mime) {
    String extension = "image/jpeg".equals(mime) ? "jpg" : mime.substring("image/".length());
    return "image-" + (index + 1) + "." + extension;
  }

  private static final class PickedPhoto {
    static final PickedPhoto HEIF_UNSUPPORTED = new PickedPhoto(null);
    final JSONObject entry;

    PickedPhoto(JSONObject entry) {
      this.entry = entry;
    }
  }

  private static final class Photo {
    final byte[] bytes;
    final String mime;
    final boolean converted;

    Photo(byte[] bytes, String mime, boolean converted) {
      this.bytes = bytes;
      this.mime = mime;
      this.converted = converted;
    }
  }
}
