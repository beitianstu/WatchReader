package com.watchreader.fanqie;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.ArrayList;
import java.io.File;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import static com.watchreader.fanqie.ReaderPlugin.*;

/** Real native watch UI with synthetic data only; no plugin, account or network is required. */
public final class WatchShelfInstrumentation extends Instrumentation {
    private FanqieActivity activity;
    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }

    @Override public void onStart() {
        Bundle result=new Bundle();
        String scope="test-"+UUID.randomUUID(), other=scope+"-other";
        try {
            WatchShelf shelf=new WatchShelf(getTargetContext(),scope);
            BookInfo saved=new BookInfo("81","收藏测试","");
            shelf.add(WatchShelf.ROOT,null,saved);
            shelf.add(WatchShelf.ROOT,null,saved);
            require(new WatchShelf(getTargetContext(),scope).books(WatchShelf.ROOT).size()==1,"duplicate-free persistent collection");
            require(new WatchShelf(getTargetContext(),other).books(WatchShelf.ROOT).isEmpty(),"account separation");
            shelf.add(null,"待读",saved);
            ShelfGroup group=shelf.groups().get(1);
            require(group.name.equals("待读")&&group.count==1&&WatchShelf.isLocal(group.id),"named local group");
            shelf.remove(group.id,saved.id);
            require(shelf.books(group.id).isEmpty()&&shelf.books(WatchShelf.ROOT).size()==1,"removal stays in its group");

            activity=(FanqieActivity)startActivitySync(new Intent(getTargetContext(),FanqieActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("progress_test_readonly",true));
            Fake fake=new Fake();
            runOnMainSync(()->{activity.plugin=fake;activity.home();});
            await("样本 0");
            runOnMainSync(()->{
                require(find("样本 11")!=null&&find("样本 12")==null,"first page allocates 12 rows");
                ScrollView scroll=findScroll(activity.getWindow().getDecorView());
                MotionEvent.PointerProperties p=new MotionEvent.PointerProperties();p.id=0;
                MotionEvent.PointerCoords c=new MotionEvent.PointerCoords();c.setAxisValue(MotionEvent.AXIS_SCROLL,-.3f);
                long now=SystemClock.uptimeMillis();
                MotionEvent event=MotionEvent.obtain(now,now,MotionEvent.ACTION_SCROLL,1,new MotionEvent.PointerProperties[]{p},new MotionEvent.PointerCoords[]{c},0,0,1,1,0,0,InputDevice.SOURCE_ROTARY_ENCODER,0);
                try{require(activity.dispatchGenericMotionEvent(event)&&scroll.getScrollY()>0,"crown moves native list");}
                finally{event.recycle();}
            });
            click("下一页"); await("样本 12");
            runOnMainSync(()->require(find("样本 0")==null&&find("样本 24")==null,"next page replaces previous rows"));
            click("样本 12"); click("查看详情"); await("最新：最后一章");
            runOnMainSync(()->{
                require(find("阅读位置尚未确认")!=null,"missing progress stays unknown");
                require(find("展开简介")!=null,"long synopsis starts collapsed");
            });
            click("展开简介"); await("收起简介");
            click("返回书籍菜单"); click("返回书架"); await("样本 12");
            require(fake.bookRequests==1,"return to cached page without another shelf request");
            verifyOfflineAssets(scope,fake);
            result.putString("stream","PASS: durable groups, scope isolation, 12-row pages, crown, source-page return, latest chapter, unknown progress, synopsis, offline cover and resume protection\n");
        }catch(Throwable error){result.putString("stream","FAIL: "+error+"\n");}
        finally {
            if(activity!=null)runOnMainSync(activity::finish);
            getTargetContext().deleteSharedPreferences("fanqie.watch-shelf."+scope);
            getTargetContext().deleteSharedPreferences("fanqie.watch-shelf."+other);
        }
        finish(result.getString("stream","").startsWith("PASS")?Activity.RESULT_OK:Activity.RESULT_CANCELED,result);
    }
    private void verifyOfflineAssets(String scope,Fake source)throws Exception {
        File books=new File(getTargetContext().getCacheDir(),scope+"-books"),work=new File(getTargetContext().getCacheDir(),scope+"-work");
        BookInfo book=new BookInfo("28901","离线样本","");
        File file=new LocalBookDownloader(books,work,1).download(scope,book,source.directory(book.id),source,()->false,(done,total)->{});
        String key="progress."+com.watchreader.Book.cacheId(file);
        SharedPreferences prefs=getTargetContext().getSharedPreferences("watchreader",0);
        try {
            ReadingProgress saved=new ReadingProgress(book.id,"2",1,0,0,-1,1000,.75,.5,"",false);
            WatchOfflineAssets.Position restore=WatchOfflineAssets.preparePosition(getTargetContext(),file,scope,source,saved);
            require(restore!=null,"position maps to downloaded chapter");
            runOnMainSync(restore::apply);
            int offset=prefs.getInt(key+".offset",0);
            require(offset>0&&prefs.getLong(key+".timestamp",0)==1000,"offline bookmark saved");
            prefs.edit().putInt(key+".offset",offset+2).putLong(key+".timestamp",2000).commit();
            runOnMainSync(restore::apply);
            require(prefs.getInt(key+".offset",0)==offset+2,"older download does not overwrite newer bookmark");
            Bitmap thumbnail=Bitmap.createBitmap(32,48,Bitmap.Config.ARGB_8888);
            try{WatchOfflineAssets.saveCover(file,thumbnail);}finally{thumbnail.recycle();}
            require(WatchOfflineAssets.coverFile(file).length()>0,"small offline cover saved");
        }finally{
            prefs.edit().remove(key).remove(key+".offset").remove(key+".timestamp").commit();
            WatchOfflineAssets.coverFile(file).delete();new File(file.getPath()+".fanqie.json").delete();file.delete();books.delete();work.delete();
        }
    }
    private TextView find(String label){return find(activity.getWindow().getDecorView(),label);}
    private static TextView find(View view,String label){
        if(view instanceof TextView&&label.contentEquals(((TextView)view).getText()))return (TextView)view;
        if(view instanceof ViewGroup){ViewGroup group=(ViewGroup)view;for(int i=0;i<group.getChildCount();i++){TextView match=find(group.getChildAt(i),label);if(match!=null)return match;}}
        return null;
    }
    private static ScrollView findScroll(View view){
        if(view instanceof ScrollView)return (ScrollView)view;
        if(view instanceof ViewGroup){ViewGroup group=(ViewGroup)view;for(int i=0;i<group.getChildCount();i++){ScrollView match=findScroll(group.getChildAt(i));if(match!=null)return match;}}
        return null;
    }
    private void await(String label){
        for(int i=0;i<40;i++){boolean[] visible={false};runOnMainSync(()->visible[0]=find(label)!=null);if(visible[0]){waitForIdleSync();return;}SystemClock.sleep(100);}
        throw new AssertionError("Missing control: "+label);
    }
    private void click(String label){await(label);runOnMainSync(()->require(find(label) instanceof Button&&find(label).performClick(),"click "+label));waitForIdleSync();}
    private static void require(boolean ok,String label){if(!ok)throw new AssertionError(label);}

    private static final class Fake implements ReaderPlugin {
        volatile int bookRequests;
        @Override public String id(){return "watch-synthetic";}
        @Override public Page<BookInfo> bookshelf(String cursor){
            bookRequests++;List<BookInfo> books=new ArrayList<>();
            for(int i=0;i<28;i++)books.add(new BookInfo(Integer.toString(100+i),"样本 "+i,""));
            return new Page<>(books,"",false);
        }
        @Override public Page<BookInfo> search(String query,String cursor){return bookshelf(cursor);}
        @Override public List<ChapterInfo> directory(String id){return Arrays.asList(new ChapterInfo("1","第一章",""),new ChapterInfo("2","最后一章",""));}
        @Override public BookDetails details(BookInfo book){return new BookDetails(book,"这是需要展开的简介。".repeat(30),"","第一章",2);}
        @Override public ChapterContent chapter(String book,ChapterInfo chapter){
            return new ChapterContent(book,chapter.id,chapter.title,chapter.version,Collections.singletonList(new Paragraph(0,"用于离线进度检查的合成正文。".repeat(20))));
        }
        @Override public Page<Comment> comments(ChapterContent chapter,Paragraph paragraph,String cursor){return new Page<>(Collections.emptyList(),"",false);}
        @Override public String publish(ChapterContent chapter,Paragraph paragraph,String text){throw new AssertionError("No posting allowed");}
    }
}
