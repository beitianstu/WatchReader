package com.watchreader.fanqie;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import static com.watchreader.fanqie.ReaderPlugin.*;

/** Explicit local additions only. Cloud refreshes never write this account-scoped store. */
final class WatchShelf {
    static final String ROOT = "watch-local:default";
    private static final String PREFIX = "watch-local:";
    private static final Object LOCK = new Object();
    private final SharedPreferences preferences;

    WatchShelf(Context context, String scope) {
        preferences = context.getSharedPreferences("fanqie.watch-shelf." + scope, Context.MODE_PRIVATE);
    }

    static boolean isLocal(String id) { return id.startsWith(PREFIX); }

    private JSONObject read() throws Exception {
        return new JSONObject(preferences.getString("groups", "{}"));
    }

    List<ShelfGroup> groups() throws Exception {
        synchronized (LOCK) {
            JSONObject data = read();
            List<ShelfGroup> result = new ArrayList<>();
            JSONArray defaults = data.optJSONArray(ROOT);
            result.add(new ShelfGroup(ROOT, "本机收藏", defaults == null ? 0 : defaults.length() - 1));
            java.util.Iterator<String> keys = data.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                if (!ROOT.equals(key)) {
                    JSONArray rows = data.getJSONArray(key);
                    result.add(new ShelfGroup(key, rows.getString(0), rows.length() - 1));
                }
            }
            return result;
        }
    }

    List<BookInfo> books(String group) throws Exception {
        synchronized (LOCK) {
            JSONArray rows = read().optJSONArray(group);
            List<BookInfo> result = new ArrayList<>();
            if (rows != null) for (int i = 1; i < rows.length(); i++) result.add(PluginWire.book(rows.getJSONObject(i)));
            return result;
        }
    }

    void add(String group, String newName, BookInfo book) throws Exception {
        synchronized (LOCK) {
            if (!book.id.matches("[0-9]+")) throw new IOException("无效书籍编号");
            JSONObject data = read();
            if (newName != null) {
                if (newName.trim().isEmpty() || newName.length() > 24) throw new IOException("分组名称应为 1–24 个字符");
                if (data.length() >= 32) throw new IOException("本机分组已达上限");
                group = PREFIX + UUID.randomUUID();
                data.put(group, new JSONArray().put(newName.trim()));
            } else if (ROOT.equals(group) && !data.has(group)) {
                data.put(group, new JSONArray().put("本机收藏"));
            }
            JSONArray rows = data.optJSONArray(group);
            if (rows == null) throw new IOException("本机分组已不存在");
            for (int i = 1; i < rows.length(); i++) if (book.id.equals(rows.getJSONObject(i).getString("id"))) return;
            if (rows.length() > 200) throw new IOException("该分组已达 200 本");
            rows.put(PluginWire.book(book));
            write(data);
        }
    }

    void remove(String group, String bookId) throws Exception {
        synchronized (LOCK) {
            JSONObject data = read();
            JSONArray rows = data.optJSONArray(group);
            if (rows == null) return;
            for (int i = 1; i < rows.length(); i++) {
                if (bookId.equals(rows.getJSONObject(i).getString("id"))) {
                    rows.remove(i);
                    write(data);
                    return;
                }
            }
        }
    }

    private void write(JSONObject data) throws IOException {
        if (!preferences.edit().putString("groups", data.toString()).commit()) throw new IOException("本机书架保存失败");
    }
}
