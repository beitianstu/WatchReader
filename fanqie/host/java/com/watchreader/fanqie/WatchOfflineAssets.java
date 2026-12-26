package com.watchreader.fanqie;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.util.AtomicFile;
import com.watchreader.Book;
import com.watchreader.BookCache;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import static com.watchreader.fanqie.ReaderPlugin.*;

/** Optional assets for completed TXT downloads. The TXT remains usable if either sidecar fails. */
public final class WatchOfflineAssets {
    private WatchOfflineAssets() {}

    public static File coverFile(File book) {
        return new File(book.getParentFile(),book.getName()+".cover.jpg");
    }

    static void saveCover(File book,Bitmap image)throws IOException {
        AtomicFile atomic=new AtomicFile(coverFile(book));
        FileOutputStream out=atomic.startWrite();
        try {
            if(!image.compress(Bitmap.CompressFormat.JPEG,85,out))throw new IOException("封面保存失败");
            atomic.finishWrite(out);
        }catch(IOException|RuntimeException e){atomic.failWrite(out);throw e;}
    }

    /** Maps the stored chapter/page ratio without fetching chapter bodies again. Call on IO. */
    static Position preparePosition(Context context,File file,String scope,ReaderPlugin source,ReadingProgress progress)throws Exception {
        SharedPreferences prefs=context.getSharedPreferences("watchreader",Context.MODE_PRIVATE);
        String key="progress."+Book.cacheId(file);
        if(progress.timestamp<=prefs.getLong(key+".timestamp",0))return null;
        File cache=new File(context.getFilesDir(),"index");
        if(!cache.isDirectory()&&!cache.mkdirs())throw new IOException("无法创建索引目录");
        Book book=BookCache.open(file,cache,null);
        DownloadedNovel.Index index=DownloadedNovel.load(file,scope,source).index(book);
        if(!index.novel.info.id.equals(progress.bookId))return null;
        for(int i=0;i<index.novel.chapters.size();i++)if(index.novel.chapters.get(i).id.equals(progress.itemId)){
            double rate=Double.isFinite(progress.pageRate)?Math.max(0,Math.min(1,progress.pageRate)):0;
            int offset=index.bodyStarts[i]+(int)(rate*Math.max(0,index.ends[i]-index.bodyStarts[i]-1));
            return new Position(prefs,key,progress.timestamp,offset,100f*offset/Math.max(1,book.charCount()));
        }
        return null;
    }

    static final class Position {
        private final SharedPreferences prefs;
        private final String key;
        private final long timestamp;
        private final int offset;
        private final float percent;
        Position(SharedPreferences prefs,String key,long timestamp,int offset,float percent){
            this.prefs=prefs;this.key=key;this.timestamp=timestamp;this.offset=offset;this.percent=percent;
        }
        /** Run on the same UI thread as ReaderActivity's progress writes. */
        void apply(){
            if(timestamp<=prefs.getLong(key+".timestamp",0))return;
            prefs.edit().putLong(key+".timestamp",timestamp).putInt(key+".offset",offset)
                .putString(key,offset+"|0|"+percent).apply();
        }
    }
}
