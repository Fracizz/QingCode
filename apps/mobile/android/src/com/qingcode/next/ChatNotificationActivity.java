package com.qingcode.next;

import android.app.Activity;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.PendingIntent;
import android.app.RemoteInput;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.UUID;

/** 只有应用自己创建的显式 PendingIntent 能进入。导出的 MainActivity 不接受任何通知参数。 */
public final class ChatNotificationActivity extends Activity {
  private static final String REPLY = "reply";
  private static final ArrayDeque<JSONObject> pending = new ArrayDeque<>();

  static String tag(JSONObject address) {
    // JSONObject 键的顺序没有保证。终端事件也可能只有 termId，没有 Agent 元数据。
    JSONArray key = new JSONArray().put(address.optString("desktopId")).put(address.optString("targetId"));
    if (address.has("termId")) key.put("term").put(address.optString("termId"));
    else key.put(address.optString("agent")).put(address.optString("threadId"));
    return "chat-" + UUID.nameUUIDFromBytes(key.toString().getBytes(StandardCharsets.UTF_8));
  }

  static PendingIntent open(Context context, JSONObject address) {
    if (address == null) return PendingIntent.getActivity(context, 0, new Intent(context, MainActivity.class),
      PendingIntent.FLAG_IMMUTABLE);
    return intent(context, address, "open", "");
  }

  private static PendingIntent intent(Context context, JSONObject address, String action, String revision) {
    // 每次提醒的操作单独编号。旧按钮不能被 UPDATE_CURRENT 换成下一条请求的参数。
    boolean opening = "open".equals(action);
    Intent route = new Intent(context, ChatNotificationActivity.class)
      .setAction(opening ? tag(address) : UUID.randomUUID().toString())
      .putExtra("address", address.toString()).putExtra("operation", action).putExtra("revision", revision);
    int flags = opening ? PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_ONE_SHOT;
    flags |= REPLY.equals(action) ? PendingIntent.FLAG_MUTABLE : PendingIntent.FLAG_IMMUTABLE;
    return PendingIntent.getActivity(context, 0, route, flags);
  }

  static void actions(Context context, Notification.Builder builder, JSONObject address, JSONObject params) {
    if (Build.VERSION.SDK_INT < 31 || address == null) return;
    String revision = params.optString("revision");
    if (revision.isEmpty()) return;
    switch (params.optString("buttons")) {
      case "approval":
        add(context, builder, address, revision, "accept", R.string.chat_allow);
        add(context, builder, address, revision, "decline", R.string.chat_deny);
        break;
      case "reply":
        add(context, builder, address, revision, REPLY, R.string.chat_reply);
        break;
    }
  }

  private static void add(Context context, Notification.Builder builder, JSONObject address,
                          String revision, String action, int label) {
    String title = NativeLocale.string(context, label);
    Notification.Action.Builder button = new Notification.Action.Builder(null, title, intent(context, address, action, revision))
      .setAuthenticationRequired(true).setAllowGeneratedReplies(false);
    if (REPLY.equals(action)) button.addRemoteInput(new RemoteInput.Builder(REPLY).setLabel(title).build());
    builder.addAction(button.build());
  }

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    Intent source = getIntent();
    try {
      if (saved == null && source != null) {
        JSONObject address = new JSONObject(source.getStringExtra("address"));
        String operation = source.getStringExtra("operation");
        JSONObject event = new JSONObject().put("address", address).put("operation", operation)
          .put("revision", source.getStringExtra("revision"));
        if (REPLY.equals(operation)) {
          Bundle result = RemoteInput.getResultsFromIntent(source);
          CharSequence text = result == null ? null : result.getCharSequence(REPLY);
          if (text != null && text.length() <= 4096) event.put("text", text.toString());
        }
        synchronized (pending) {
          if (pending.size() >= 16) pending.removeFirst();
          pending.addLast(event);
        }
      }
    } catch (JSONException | RuntimeException ignored) {
      // 无有效去向时只打开应用，异常信息可能含用户回复。
    }
    startActivity(new Intent(this, MainActivity.class));
    finish();
  }

  static JSONObject take(Context context) {
    KeyguardManager lock = context.getSystemService(KeyguardManager.class);
    if (lock == null || lock.isDeviceLocked()) return null;
    synchronized (pending) {
      return pending.pollFirst();
    }
  }
}
