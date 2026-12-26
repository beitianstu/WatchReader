package com.watchreader.fanqie;

import android.app.*;
import android.content.*;
import android.os.*;
import android.view.*;
import com.watchreader.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.lang.reflect.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;
import org.json.*;
import static com.watchreader.fanqie.ReaderPlugin.*;

/** Source-position conversion and shared UI; all cloud writes are sent to a fake only. */
public final class SharedReadingInstrumentation extends Instrumentation {
    final JSONArray checks=new JSONArray(),failures=new JSONArray();String stage="start";Activity activity;DownloadedReading reading;
    String scope="shared-reader-test-"+System.currentTimeMillis();Fake fake=new Fake();
    void check(String name,boolean ok){if(!ok)throw new AssertionError(name);checks.put(name);}
    void main(Runnable run){runOnMainSync(run);waitForIdleSync();}
    Object field(Object object,String name){try{Field f=object.getClass().getDeclaredField(name);f.setAccessible(true);return f.get(object);}catch(Exception e){throw new RuntimeException(e);}}
    void set(Object object,String name,Object value){try{Field f=object.getClass().getDeclaredField(name);f.setAccessible(true);f.set(object,value);}catch(Exception e){throw new RuntimeException(e);}}
    void await(BooleanSupplier ready)throws Exception{long end=System.currentTimeMillis()+20000;while(System.currentTimeMillis()<end){boolean[] ok={false};main(()->ok[0]=ready.getAsBoolean());if(ok[0])return;Thread.sleep(100);}throw new IOException("Timeout "+stage);}
    @SuppressWarnings("unchecked") List<ReaderView.MenuItem> menu(ReaderView view){return new ArrayList<>((List<ReaderView.MenuItem>)field(view,"menuItems"));}
    ReaderView local(){return (ReaderView)field(activity,"readerView");}
    void invoke(Object object,String name){try{Method m=object.getClass().getDeclaredMethod(name);m.setAccessible(true);m.invoke(object);}catch(Exception e){throw new RuntimeException(e);}}
    @Override public void onCreate(Bundle args){super.onCreate(args);start();}
    @Override public void onStart(){
        File fixture=new File(getTargetContext().getFilesDir(),scope);SharedPreferences prefs=getTargetContext().getSharedPreferences("watchreader",0);
        int oldSize=prefs.getInt("fontSize",13);String oldFamily=prefs.getString("fontFamily","sans-serif");
        try{
            stage="source-mapping";BookInfo info=new BookInfo("993761","共享阅读测试","");
            File file=new LocalBookDownloader(new File(fixture,"books"),new File(fixture,"work"),3).download(scope,info,fake.directory(info.id),fake,()->false,(d,t)->{});
            Book book=Book.open(file,new File(fixture,"index"));DownloadedNovel novel=DownloadedNovel.load(file,scope,fake);DownloadedNovel.Index index=novel.index(book);
            check("completed-download-retains-source-metadata",novel.info.id.equals(info.id)&&novel.chapters.size()==3);
            check("source-file-detected-only-in-owned-library",DownloadedNovel.candidate(file,file.getParentFile())&&!DownloadedNovel.candidate(file,new File(fixture,"other")));
            DownloadedNovel.Match middle=index.match(1,fake.chapter(info.id,fake.chapters.get(1)));int target=book.text.indexOf("第二段",index.starts[1])+3;
            ReadingProgress captured=middle.capture(target,1000);
            check("local-offset-maps-to-real-item-id",captured.itemId.equals("9937611")&&captured.chapter==1);
            check("nonsequential-paragraph-id-preserved",captured.paragraph==11&&captured.paragraphOffset==3);
            check("local-offset-round-trips-exactly",middle.offset(captured)==target);
            check("download-offset-is-not-misused-as-online-char-offset",captured.charOffset==-1);
            int multiline=book.text.indexOf("第二行",index.starts[1])+2;ReadingProgress multilineProgress=middle.capture(multiline,1000);
            check("normalized-multiline-offset-round-trips",middle.offset(multilineProgress)==multiline);
            check("normalized-offset-preserves-raw-server-coordinate",multilineProgress.paragraph==24&&multilineProgress.paragraphOffset==fake.chapter(info.id,fake.chapters.get(1)).paragraphs.get(2).text.indexOf("第二行")+2);
            check("cloud-book-rate-is-bounded",captured.bookRate>0&&captured.bookRate<1);
            check("chapter-heading-maps-to-current-chapter",index.chapterAt(index.starts[2])==2);
            boolean rejected=false;try{DownloadedNovel.load(file,"other-account",fake);}catch(Exception e){rejected=true;}check("different-account-cannot-adopt-download",rejected);
            ChapterContent wrong=new ChapterContent(info.id,"9937611","第二章","changed",Collections.singletonList(new Paragraph(11,"内容已经变更")));
            rejected=false;try{index.match(1,wrong);}catch(Exception e){rejected=true;}check("changed-chapter-cannot-upload-wrong-coordinate",rejected);
            File metadata=new File(file.getParentFile(),file.getName()+".fanqie.json");byte[] saved=java.nio.file.Files.readAllBytes(metadata.toPath());
            check("legacy-downloader-file-migrates-by-directory",metadata.delete()&&DownloadedNovel.load(file,scope,fake).index(book).starts.length==3);java.nio.file.Files.write(metadata.toPath(),saved);
            try(FileOutputStream out=new FileOutputStream(file,true)){out.write('x');}
            rejected=false;try{DownloadedNovel.load(file,scope,fake);}catch(Exception e){rejected=true;}check("modified-local-file-cannot-upload-stale-map",rejected);
            try(RandomAccessFile out=new RandomAccessFile(file,"rw")){out.setLength(out.length()-1);}file.setLastModified(System.currentTimeMillis());
            stage="local-reader-sync";activity=startActivitySync(new Intent(getTargetContext(),ReaderActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(ReaderActivity.EXTRA_PATH,file.getAbsolutePath()));
            await(()->local()!=null&&local().getCharCount()>0);
            final int[] restored={-1};final String[] status={""};
            fake.remote=captured.clean();
            main(()->{reading=new DownloadedReading(activity,book,fake,scope,0,0,new DownloadedReading.Listener(){public void restore(int offset,long time){restored[0]=offset;try{Method apply=ReaderActivity.class.getDeclaredMethod("applySourceProgress",int.class,long.class);apply.setAccessible(true);apply.invoke(activity,offset,time);}catch(Exception e){throw new RuntimeException(e);}}public void status(String value){status[0]=value;}});reading.synchronize(false);});
            await(()->restored[0]==target);
            check("cloud-position-restored-in-main-reader",restored[0]==target&&local().getCharOffset()==target);
            check("opening-reader-does-not-upload-zero",fake.uploads==0);
            int later=book.text.indexOf("第二段",index.starts[2])+5;
            main(()->reading.changed(later,2000));main(()->reading.synchronize(true));await(()->fake.uploads==1&&fake.remote.timestamp==2000);
            check("main-reader-uploads-source-paragraph",fake.remote.itemId.equals("9937612")&&fake.remote.paragraph==11&&fake.remote.paragraphOffset==5);
            ProgressStore shared=new ProgressStore(getTargetContext(),scope);check("online-and-local-use-same-clean-progress-store",shared.get(info.id).same(fake.remote)&&!shared.get(info.id).dirty);
            ChapterContent last=fake.chapter(info.id,fake.chapters.get(2));int online=ChapterPosition.offset(last,shared.get(info.id));ReadingProgress onlinePosition=ChapterPosition.capture(last,2,3,online,3000);
            check("online-reader-resumes-same-paragraph",onlinePosition.paragraph==11&&onlinePosition.paragraphOffset==5);
            stage="offline-pending";fake.offline=true;main(()->reading.changed(target,4000));main(()->reading.synchronize(true));await(()->status[0].contains("失败"));
            check("offline-failure-retains-dirty-position",shared.get(info.id).dirty&&shared.get(info.id).timestamp==4000);
            fake.offline=false;main(()->reading.synchronize(true));await(()->fake.remote.timestamp==4000&&!sharedDirty(shared,info.id));check("reconnect-retries-pending-position",fake.remote.itemId.equals("9937611"));
            stage="inflight-page-turn";CountDownLatch entered=new CountDownLatch(1),release=new CountDownLatch(1);fake.readEntered=entered;fake.readRelease=release;main(()->reading.synchronize(false));check("cloud-read-entered",entered.await(5,TimeUnit.SECONDS));main(()->reading.changed(later,5000));release.countDown();await(()->fake.remote.timestamp==5000);check("page-turn-during-cloud-read-wins",fake.remote.itemId.equals("9937612"));
            stage="main-reader-callback";
            main(()->{set(activity,"downloadedReading",reading);local().seekTo(target);});
            await(()->fake.remote.timestamp>5000&&fake.remote.itemId.equals("9937611"));
            check("main-reader-page-callback-schedules-upload",fake.remote.paragraph==11&&fake.remote.paragraphOffset==3);
            ReadingProgress remotePosition=index.match(2,fake.chapter(info.id,fake.chapters.get(2))).capture(later,fake.remote.timestamp+1).clean();fake.remote=remotePosition;
            main(()->callActivityOnResume(activity));await(()->local().getCharOffset()==later);
            check("main-reader-resume-pulls-newer-online-position",local().getCharOffset()==later);
            int beforeRestoreUploads=fake.uploads;main(()->reading.synchronize(true));await(()->!(Boolean)field(reading,"busy"));check("cloud-restore-does-not-echo-as-new-reading",fake.uploads==beforeRestoreUploads);
            Intent feature=reading.actionIntent("comments");check("source-submenu-navigation-keeps-current-book-and-chapter",feature!=null&&feature.getStringExtra("reader_book").equals(info.id)&&feature.getStringExtra("reader_item").equals("9937612")&&feature.getStringExtra("reader_action").equals("comments"));
            main(()->{set(activity,"downloadedReading",null);reading.close();});reading=null;
            stage="shared-menu";main(()->{new ReadingMenu(activity,local(),()->{},()->{},()->{}).open();});List<ReaderView.MenuItem> localItems=menu(local());
            check("shared-menu-keeps-main-reader-title","阅读设置".equals(field(local(),"menuTitle")));
            check("shared-menu-has-source-submenu",localItems.stream().anyMatch(i->i.label.equals("番茄功能 ›")));
            check("plugin-actions-do-not-flatten-root-menu",localItems.stream().noneMatch(i->i.label.contains("段评")||i.label.contains("同步")||i.label.contains("封面")));
            main(()->{local().setMenuSelection(0);activity.onKeyDown(66,new KeyEvent(KeyEvent.ACTION_DOWN,66));});check("local-menu-side-key-uses-shared-confirm",!local().isMenuOpen());
            main(()->activity.finish());activity=null;
            // Online Activity uses the same controller and the same menu surface, without a real cloud write.
            FanqieActivity onlineActivity=(FanqieActivity)startActivitySync(new Intent(getTargetContext(),FanqieActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("progress_test_readonly",true));activity=onlineActivity;
            await(()->field(onlineActivity,"progressSync")!=null);
            main(()->{onlineActivity.plugin=fake;set(onlineActivity,"bookId",info.id);set(onlineActivity,"selectedBook",info);set(onlineActivity,"chapters",fake.chapters);set(onlineActivity,"chapterIndex",1);onlineActivity.current=fake.chapter(info.id,fake.chapters.get(1));onlineActivity.showReader();onlineActivity.readerMenu();});
            ReaderView view=(ReaderView)field(onlineActivity,"reader");List<ReaderView.MenuItem> onlineItems=menu(view);
            check("online-menu-is-same-controller",field(onlineActivity,"readingMenu") instanceof ReadingMenu);
            check("local-online-menu-labels-match",labels(localItems).equals(labels(onlineItems))||sameExceptFont(localItems,onlineItems));
            main(()->onlineItems.stream().filter(i->i.label.equals("番茄功能 ›")).findFirst().get().action.run());
            check("source-actions-live-in-drawn-submenu","番茄功能".equals(field(view,"menuTitle"))&&menu(view).stream().anyMatch(i->i.label.contains("段评")));
            main(()->{view.closeMenu();invoke(onlineActivity,"readerToc");});check("online-long-press-toc-uses-same-overlay","目录".equals(field(view,"menuTitle"))&&view.getMenuSelection()==1);
            main(onlineActivity::onBackPressed);check("online-back-closes-menu-before-leaving-reader",!view.isMenuOpen()&&"reader".equals(field(onlineActivity,"screen")));
            stage="real-chapter-position-map";RemotePluginClient live=(RemotePluginClient)field(onlineActivity,"account");
            BookInfo real=live.bookshelf("").items.get(0);List<ChapterInfo> directory=live.directory(real.id);List<ChapterInfo> sample=directory.subList(0,Math.min(2,directory.size()));
            File liveFile=new LocalBookDownloader(new File(fixture,"live-books"),new File(fixture,"live-work")).download(live.accountScope(),real,sample,live,()->false,(d,t)->{});
            Book realBook=Book.open(liveFile,new File(fixture,"live-index"));DownloadedNovel.Index realIndex=DownloadedNovel.load(liveFile,live.accountScope(),live).index(realBook);
            for(int i=0;i<sample.size();i++){ChapterContent chapter=live.chapter(real.id,sample.get(i));DownloadedNovel.Match mapped=realIndex.match(i,chapter);ReadingProgress coordinate=mapped.capture(realIndex.bodyStarts[i]+6,1);check("real-downloaded-chapter-maps-to-server:"+i,coordinate.itemId.equals(chapter.itemId)&&coordinate.paragraph==chapter.paragraphs.get(0).index);}

        }catch(Throwable e){failures.put(stage+": "+e.getClass().getSimpleName()+" "+e.getMessage());}
        finally{if(reading!=null)main(()->reading.close());if(activity!=null)main(()->activity.finish());prefs.edit().putInt("fontSize",oldSize).putString("fontFamily",oldFamily).commit();getTargetContext().getSharedPreferences("fanqie.progress.v1."+scope,0).edit().clear().commit();
            try{JSONObject report=new JSONObject().put("checks",checks).put("failures",failures).put("real_cloud_writes",0).put("real_public_posts",0);try(FileOutputStream out=new FileOutputStream(new File(getTargetContext().getFilesDir(),"shared-reading-report.json"))){out.write(report.toString(2).getBytes(StandardCharsets.UTF_8));}Bundle b=new Bundle();b.putString("summary","shared reading checks="+checks.length()+" failures="+failures.length());b.putString("failures",failures.toString());finish(failures.length()==0?Activity.RESULT_OK:Activity.RESULT_CANCELED,b);}catch(Exception e){finish(0,new Bundle());}}
    }
    boolean sharedDirty(ProgressStore store,String id){try{return store.get(id).dirty;}catch(Exception e){return true;}}
    List<String> labels(List<ReaderView.MenuItem> items){List<String> labels=new ArrayList<>();for(ReaderView.MenuItem i:items)labels.add(i.label);return labels;}
    boolean sameExceptFont(List<ReaderView.MenuItem>a,List<ReaderView.MenuItem>b){return labels(a).subList(2,a.size()).equals(labels(b).subList(2,b.size()));}
    static final class Fake implements ReaderPlugin {
        List<ChapterInfo> chapters=Arrays.asList(new ChapterInfo("9937610","第一章 开始","v1"),new ChapterInfo("9937611","第二章 中段","v1"),new ChapterInfo("9937612","第三章 结束","v1"));
        volatile ReadingProgress remote;volatile int uploads;volatile boolean offline;volatile CountDownLatch readEntered,readRelease;
        public String id(){return "shared-test";}public Page<BookInfo> bookshelf(String c){return new Page<>(Collections.emptyList(),"",false);}public Page<BookInfo> search(String q,String c){return bookshelf(c);}public List<ChapterInfo> directory(String book){return chapters;}
        public ChapterContent chapter(String book,ChapterInfo info){List<Paragraph> p=new ArrayList<>();p.add(new Paragraph(7,"第一段，带有表情🙂，用于验证字符位置。"));p.add(new Paragraph(11,"第二段用于进度映射；"+String.join("",Collections.nCopies(50,"共享阅读器与断点下载。"))));p.add(new Paragraph(24,"最后一段，不假定服务端段落编号连续。\r\n第二行带有\u00a0空格和\u0000字符。"));return new ChapterContent(book,info.id,info.title,info.version,p);}
        public Page<Comment> comments(ChapterContent c,Paragraph p,String cursor){return new Page<>(Collections.emptyList(),"",false);}public String publish(ChapterContent c,Paragraph p,String text){throw new AssertionError("No public posts");}
        public ReadingProgress readProgress(String book)throws Exception{CountDownLatch entered=readEntered,release=readRelease;if(entered!=null){readEntered=null;entered.countDown();if(!release.await(8,TimeUnit.SECONDS))throw new IOException("Read latch timeout");}return remote;}
        public void uploadProgress(ReadingProgress p)throws Exception{if(offline)throw new IOException("Offline");remote=p.clean();uploads++;}
    }
}
