package com.watchreader.fanqie;

import android.app.*;
import android.content.*;
import android.graphics.Color;
import android.os.Bundle;
import android.text.InputType;
import android.view.*;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;
import com.watchreader.Book;
import com.watchreader.ReaderView;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import static com.watchreader.fanqie.ReaderPlugin.*;

/** Small native UI with round-screen insets, built on WatchReader's renderer. */
public final class FanqieActivity extends Activity {
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private LinearLayout root,body,nav;private TextView heading;
    private ScrollView scroll;private final CrownScroller crownScroller=new CrownScroller();
    private RemotePluginClient account;ReaderPlugin plugin;
    private final ExecutorService downloads=Executors.newSingleThreadExecutor();private volatile boolean downloadBusy,cancelDownload;private String downloadBookId="";private volatile String downloadStatus="";
    private volatile int generation=0;private volatile boolean alive=true;private boolean posting=false;
    private String screen="home",keyword="",bookId="",bookTitle="";
    private String shelfGroup="",shelfName="全部";private BookInfo selectedBook;
    private boolean chapterLoading=false;private Integer entryOffset;
    private final Map<String,BookDetails> detailsCache=new LinkedHashMap<String,BookDetails>(){protected boolean removeEldestEntry(Map.Entry<String,BookDetails> e){return size()>12;}};
    private String cachedDirectoryKey="";
    private List<ChapterInfo> cachedDirectory=Collections.emptyList();
    private long directoryCachedAt;
    private final android.util.LruCache<String,android.graphics.Bitmap> coverCache=new android.util.LruCache<String,android.graphics.Bitmap>(1024*1024){
        @Override protected int sizeOf(String key,android.graphics.Bitmap bitmap){return bitmap.getAllocationByteCount();}
    };
    private final ExecutorService coverWorker=Executors.newSingleThreadExecutor();
    private final ExecutorService shelfWorker=Executors.newSingleThreadExecutor();
    private static final int SHELF_PAGE_SIZE=12;
    private Runnable backToBooks;
    private volatile int shelfPageRevision;
    // Only the last displayed page's confirmed cloud positions, owned by shelfWorker.
    private List<String> cachedProgressIds=Collections.emptyList();
    private Map<String,ReadingProgress> cachedProgress=Collections.emptyMap();
    private ProgressSync cachedProgressOwner;
    private long progressCheckedAt;
    private List<ChapterInfo> chapters=Collections.emptyList();private int chapterIndex=0;
    ChapterContent current;Paragraph selected;private ReaderView reader;
    private final LinkedHashMap<String,ChapterContent> cache=new LinkedHashMap<String,ChapterContent>(8,.75f,true){protected boolean removeEldestEntry(Map.Entry<String,ChapterContent> e){return size()>8;}};
    private final ArrayDeque<Runnable> history=new ArrayDeque<>();private Runnable retryAction;
    private final Set<String> listedBooks=new HashSet<>();
    private final android.os.Handler syncHandler=new android.os.Handler(android.os.Looper.getMainLooper());
    private ProgressSync progressSync;private ReadingProgress resumeProgress;
    private String syncStatus="尚未同步";private TextView syncLabel;
    private boolean progressReadOnly=false,syncBusy=false,syncAgain=false,entryDirty=false;
    private final Runnable syncRunnable=()->flushSavedProgress();
    private com.watchreader.ReadingMenu readingMenu;
    private String requestedReaderItem="",pendingReaderAction="";
    private boolean externalReaderAction;

    interface Work<T>{T get()throws Exception;} interface Done<T>{void accept(T value);}
    private int dp(float value){return Math.round(value*getResources().getDisplayMetrics().density);}
    @Override public void onCreate(Bundle state){super.onCreate(state);getWindow().setFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN,WindowManager.LayoutParams.FLAG_FULLSCREEN);immersive();getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);progressReadOnly=(getApplicationInfo().flags&android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE)!=0&&getIntent().getBooleanExtra("progress_test_readonly",false);account=new RemotePluginClient(this);plugin=account;bootstrapPlugin();}
    private void bootstrapPlugin(){page("连接番茄插件","connecting");try{startActivityForResult(account.bootstrapIntent(),4);}catch(Exception e){note(safeError(e));action("重新连接",()->bootstrapPlugin());action("本地书库",()->localLibrary());}}
    private void connectPlugin(){page("连接番茄插件","connecting");load("正在连接数据源…",()->{account.refresh();List<ReadingProgress> legacy=account.legacyProgress();ProgressStore storage=new ProgressStore(this,account.accountScope());for(ReadingProgress p:legacy){ReadingProgress local=storage.get(p.bookId);if(local==null||local.timestamp<p.timestamp)storage.put(p);}return true;},ready->{try{resetProgressSync();String requested=getIntent().getStringExtra("reader_book");
            if(requested!=null&&requested.matches("[0-9]+")){
                requestedReaderItem=getIntent().getStringExtra("reader_item");pendingReaderAction=getIntent().getStringExtra("reader_action");externalReaderAction=true;
                openBook(new BookInfo(requested,getIntent().getStringExtra("reader_title")==null?"番茄小说":getIntent().getStringExtra("reader_title"),""),true);
            }else home();}catch(Exception e){fatal("账号进度无法打开");}});}
    private void resetProgressSync()throws Exception {
        syncHandler.removeCallbacks(syncRunnable);syncBusy=false;syncAgain=false;resumeProgress=null;syncStatus="尚未同步";
        final String scope=account.accountScope();progressSync=new ProgressSync(new ProgressSync.Client(){private void guard()throws Exception{if(!scope.equals(account.accountScope()))throw new Exception("登录账号已变更");}public ReadingProgress read(String book)throws Exception{guard();return account.readProgress(book);}public void upload(ReadingProgress p)throws Exception{guard();account.uploadProgress(p);}},new ProgressStore(this,scope));
    }
    private boolean canSync(){return plugin==account&&account!=null&&account.loggedIn()&&progressSync!=null;}
    private void status(String value){syncStatus=value;if(syncLabel!=null)syncLabel.setText(value);}
    private void scheduleProgressSync(){if(!canSync())return;syncHandler.removeCallbacks(syncRunnable);syncHandler.postDelayed(syncRunnable,2000);}
    void flushSavedProgress(){
        if(!canSync()||progressReadOnly||worker.isShutdown())return;if(syncBusy){syncAgain=true;return;}syncBusy=true;final ProgressSync engine=progressSync;
        worker.execute(()->{String result=null;boolean retry=false;try{int count=0;for(String book:engine.store.pending()){if(count++>=10){retry=true;break;}ProgressSync.Result sent=engine.flush(book);if(sent==ProgressSync.Result.SENT)result="已与番茄同步";if(sent==ProgressSync.Result.REMOTE_NEWER)result="云端有较新进度，可立即同步到此处";if(sent==ProgressSync.Result.DEFERRED)retry=true;}}catch(Exception e){result="同步失败，本地进度待上传";}final String message=result;final boolean more=retry;runOnUiThread(()->{if(alive&&engine==progressSync){syncBusy=false;if(message!=null)status(message);if(syncAgain||more){syncAgain=false;scheduleProgressSync();}}});});
    }
    private void rememberPosition(ChapterContent chapter,int index,int count,int offset){
        if(!canSync()||progressReadOnly)return;try{ReadingProgress previous=progressSync.store.get(chapter.bookId);long timestamp=Math.max(System.currentTimeMillis(),previous==null?0:previous.timestamp+1);ReadingProgress p=ChapterPosition.capture(chapter,index,count,offset,timestamp);if(p.paragraph<0)return;progressSync.store.put(p);resumeProgress=p;status("本地已保存，等待同步");scheduleProgressSync();}catch(Exception e){status("阅读进度保存失败");}
    }
    private void clearLegacyProgress(){android.content.SharedPreferences.Editor edit=getPreferences(0).edit();for(String key:getPreferences(0).getAll().keySet())if(key.startsWith("chapter.")||key.startsWith("offset."))edit.remove(key);edit.apply();}
    private void immersive(){getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN|View.SYSTEM_UI_FLAG_HIDE_NAVIGATION|View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);}
    @Override public void onWindowFocusChanged(boolean focus){super.onWindowFocusChanged(focus);if(focus)immersive();}
    @Override public boolean dispatchGenericMotionEvent(MotionEvent event){if(reader==null&&crownScroller.handle(event,scroll))return true;return super.dispatchGenericMotionEvent(event);}
    private void fatal(String message){TextView t=new TextView(this);t.setText(message);t.setTextColor(Color.WHITE);t.setBackgroundColor(0xff0b0f14);t.setPadding(dp(28),dp(40),dp(28),dp(28));setContentView(t);}
    private void page(String title,String name){crownScroller.reset();chapterLoading=false;generation++;screen=name;reader=null;retryAction=null;syncLabel=null;
        root=new LinearLayout(this);root.setOrientation(1);root.setBackgroundColor(0xff0b0f14);root.setPadding(dp(24),dp(16),dp(24),dp(20));
        heading=text(title,15);heading.setSingleLine();heading.setEllipsize(android.text.TextUtils.TruncateAt.END);heading.setGravity(Gravity.CENTER);root.addView(heading,new LinearLayout.LayoutParams(-1,dp(27)));
        nav=new LinearLayout(this);nav.setGravity(Gravity.CENTER);root.addView(nav,new LinearLayout.LayoutParams(-1,dp(32)));
        small(nav,"书架",()->home());small(nav,"搜索",()->searchForm());small(nav,"账号",()->accountPage());
        scroll=new ScrollView(this);scroll.setFillViewport(false);body=new LinearLayout(this);body.setOrientation(1);body.setPadding(dp(2),dp(4),dp(2),dp(16));scroll.addView(body);root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));setContentView(root);
    }
    private TextView text(String s,int size){TextView t=new TextView(this);t.setText(s);t.setTextSize(size);t.setTextColor(0xffe6edf5);t.setPadding(dp(4),dp(3),dp(4),dp(3));return t;}
    private Button button(String label,Runnable action){Button b=new Button(this);b.setText(label);b.setTextSize(12);b.setAllCaps(false);b.setTextColor(0xffe6edf5);b.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xff1b293a));b.setMinHeight(dp(38));b.setMinimumHeight(dp(38));b.setPadding(dp(4),dp(3),dp(4),dp(3));b.setOnClickListener(v->action.run());return b;}
    private void small(LinearLayout row,String label,Runnable action){Button b=button(label,action);b.setTextSize(11);b.setMinWidth(0);b.setMinimumWidth(0);row.addView(b,new LinearLayout.LayoutParams(0,-1,1));}
    private void action(String label,Runnable run){body.addView(button(label,run),new LinearLayout.LayoutParams(-1,dp(43)));}
    private void note(String label){body.addView(text(label,12));}
    private EditText input(String hint,int type){EditText e=new EditText(this);e.setTextColor(0xffe6edf5);e.setHintTextColor(0xff8c9bad);e.setTextSize(13);e.setHint(hint);e.setInputType(type);body.addView(e,new LinearLayout.LayoutParams(-1,-2));return e;}
    private void hideKeyboard(){((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(root.getWindowToken(),0);}
    private <T> void load(String label,Work<T> task,Done<T> done){final int token=generation;TextView status=text(label,12);body.addView(status);retryAction=()->load(label,task,done);
        worker.execute(()->{try{T result=task.get();runOnUiThread(()->{if(alive&&generation==token){body.removeView(status);retryAction=null;done.accept(result);}});}catch(Exception e){String error=safeError(e);runOnUiThread(()->{if(alive&&generation==token){body.removeView(status);note(error);action("重试",()->{page(heading.getText().toString(),screen);load(label,task,done);});}});}});
    }
    private static String safeError(Exception e){if(e instanceof java.net.SocketTimeoutException)return "网络超时，请检查连接后重试";if(e instanceof java.net.UnknownHostException||e instanceof javax.net.ssl.SSLException)return "无法连接番茄服务器，请检查网络";String m=e.getMessage();if(m!=null&&(m.startsWith("番茄")||m.startsWith("登录")||m.startsWith("请先")||m.startsWith("接口")||m.startsWith("本章")||m.startsWith("这本")||m.startsWith("设备")||m.startsWith("网络")||m.startsWith("服务端")||m.startsWith("段评")||m.startsWith("封面")||m.startsWith("下载")||m.startsWith("请求过快")))return m;return "操作未完成，请稍后重试";}
    void home(){history.clear();backToBooks=null;page("番茄书架","home");if(account!=null&&!account.loggedIn()&&plugin==account){note("导入番茄账号后查看书架");action("导入账号",()->accountPage());action("本地 TXT",()->localLibrary());return;}showShelf();}
    private WatchShelf localShelf(){return new WatchShelf(this,account.accountScope());}
    private void showShelf(){
        shelfGroup="";shelfName="全部";
        addShelfActions();
        loadBooks(false,"",true);
    }
    private void addShelfActions(){
        action("书架分类",this::showGroups);
        if(canSync())action("本机分组",()->showLocalGroups());
    }
    private void shelfCategories(List<ShelfGroup> groups){
        page("书架分类","groups");
        for(ShelfGroup group:groups) action(group.name+(group.count<0?"":"（"+group.count+"）"),()->{
            shelfGroup=group.id;shelfName=group.name;
            page(group.name,"shelf");action("切换分类",()->shelfCategories(groups));loadBooks(false,"",true);
        });
    }
    private void showLocalGroups(){
        page("本机分组","local-groups");final WatchShelf shelf=localShelf();
        load("正在读取本机书架…",shelf::groups,groups->{
            for(ShelfGroup group:groups)action(group.name+"（"+group.count+"）",()->showLocalGroup(group));
        });
    }
    private void showLocalGroup(ShelfGroup group){
        showLocalGroup(group,0);
    }
    private void showLocalGroup(ShelfGroup group,int start){
        page(group.name,"local-group");final WatchShelf shelf=localShelf();
        load("正在读取本机分组…",()->shelf.books(group.id),books->renderBookPage(books,
            Math.min(start,Math.max(0,(books.size()-1)/SHELF_PAGE_SIZE*SHELF_PAGE_SIZE)),()->showLocalGroups(),(book,pageStart)->{
            backToBooks=()->showLocalGroup(group,pageStart);bookActions(book);
            action("从此分组移除",()->{
                page("移除收藏","save-book");
                load("正在保存…",()->{shelf.remove(group.id,book.id);return true;},ignored->showLocalGroup(group,pageStart));
            });
        },null));
    }
    private void saveToShelf(BookInfo book){
        if(!canSync())return;
        page("加入本机书架","save-book");final WatchShelf shelf=localShelf();
        load("正在读取分组…",shelf::groups,groups->{
            for(ShelfGroup group:groups)action(group.name,()->saveToGroup(shelf,book,group.id,null));
            action("新建分组",()->{
                page("新建本机分组","save-book");EditText name=input("分组名称",InputType.TYPE_CLASS_TEXT);name.setSingleLine();
                name.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(24)});
                action("创建并加入",()->{String value=name.getText().toString().trim();if(value.isEmpty()){name.setError("请输入分组名称");return;}hideKeyboard();saveToGroup(shelf,book,null,value);});
            });
            action("返回书籍菜单",()->bookActions(book));
        });
    }
    private void saveToGroup(WatchShelf shelf,BookInfo book,String group,String name){
        page("加入本机书架","save-book");
        load("正在保存…",()->{shelf.add(group,name,book);return true;},ignored->{bookActions(book);Toast.makeText(this,"已加入本机书架",Toast.LENGTH_SHORT).show();});
    }
    private void loadBooks(boolean search,String cursor,boolean append){
        if(!append)body.removeAllViews();
        if(cursor.isEmpty())listedBooks.clear();
        final String requestedKeyword=keyword,group=shelfGroup;
        final ReaderPlugin source=plugin;
        load("正在加载…",()->search?source.search(requestedKeyword,cursor):source.bookshelf(group,cursor),result->{
            List<BookInfo> unique=new ArrayList<>();
            for(BookInfo book:result.items)if(listedBooks.add(book.id))unique.add(book);
            Runnable more=result.more&&!result.next.isEmpty()&&!result.next.equals(cursor)
                ? ()->loadBooks(search,result.next,true):null;
            renderRemoteBooks(unique,0,search,more);
        });
    }
    private void renderRemoteBooks(List<BookInfo> books,int start,boolean search,Runnable more){
        // The first render keeps the shelf header. Page changes replace just the current result page.
        renderBookPage(books,start,()->{if(search)searchForm();else if(shelfGroup.isEmpty())localLibrary();else showGroups();},(book,pageStart)->{
            backToBooks=()->{page(search?"搜索："+keyword:shelfName,search?"results":shelfGroup.isEmpty()?"home":"shelf");
                if(!search&&shelfGroup.isEmpty())addShelfActions();renderRemoteBooks(books,pageStart,search,more);};
            bookActions(book);
        },more);
    }
    interface OpenBookRow { void open(BookInfo book,int pageStart); }
    private void renderBookPage(List<BookInfo> books,int start,Runnable back,OpenBookRow open,Runnable more){
        final int revision=++shelfPageRevision;
        LinearLayout pageRows=new LinearLayout(this);pageRows.setOrientation(LinearLayout.VERTICAL);body.addView(pageRows);
        int end=Math.min(books.size(),start+SHELF_PAGE_SIZE);
        Map<String,Button> buttons=new LinkedHashMap<>();
        for(int i=start;i<end;i++){
            BookInfo book=books.get(i);
            Button row=button(bookLabel(book,null),()->open.open(book,start));
            row.setSingleLine(false);row.setMaxLines(3);row.setEllipsize(android.text.TextUtils.TruncateAt.END);
            pageRows.addView(row,new LinearLayout.LayoutParams(-1,-2));buttons.put(book.id,row);
        }
        if(start==end)pageRows.addView(text("暂无书籍",12));
        if(start>0||end<books.size()||more!=null){
            LinearLayout pager=new LinearLayout(this);pageRows.addView(pager,new LinearLayout.LayoutParams(-1,dp(40)));
            if(start>0)small(pager,"上一页",()->{body.removeView(pageRows);renderBookPage(books,Math.max(0,start-SHELF_PAGE_SIZE),back,open,more);scroll.scrollTo(0,0);});
            if(end<books.size())small(pager,"下一页",()->{body.removeView(pageRows);renderBookPage(books,end,back,open,more);scroll.scrollTo(0,0);});
            else if(more!=null)small(pager,"加载更多",()->{body.removeView(pageRows);more.run();scroll.scrollTo(0,0);});
        }
        pageRows.addView(button("返回",back),new LinearLayout.LayoutParams(-1,dp(43)));
        if(buttons.isEmpty()||!canSync())return;
        final ProgressSync engine=progressSync;final ReaderPlugin source=plugin;
        final int token=generation;final boolean queryCloud=account.supportsBatchProgress();
        shelfWorker.execute(()->{
            if(!alive||generation!=token||shelfPageRevision!=revision)return;
            Map<String,ReadingProgress> positions=new LinkedHashMap<>();
            for(String id:buttons.keySet())try{ReadingProgress p=engine.store.get(id);if(p!=null)positions.put(id,p);}catch(Exception ignored){}
            boolean confirmed=false;
            if(queryCloud)try{
                List<String> ids=new ArrayList<>(buttons.keySet());
                if(engine!=cachedProgressOwner||!ids.equals(cachedProgressIds)
                    ||android.os.SystemClock.elapsedRealtime()-progressCheckedAt>=60_000){
                    cachedProgress=source.readProgressBatch(ids);
                    cachedProgressIds=ids;cachedProgressOwner=engine;progressCheckedAt=android.os.SystemClock.elapsedRealtime();
                }
                Map<String,ReadingProgress> remote=cachedProgress;
                for(ReadingProgress p:remote.values()){ReadingProgress local=positions.get(p.bookId);if(local==null||local.timestamp<p.timestamp)positions.put(p.bookId,p);}
                confirmed=true;
            }catch(Exception ignored){}
            final boolean known=confirmed;
            runOnUiThread(()->{
                if(!alive||generation!=token||shelfPageRevision!=revision||engine!=progressSync||pageRows.getParent()!=body)return;
                for(int i=start;i<end;i++){
                    BookInfo b=books.get(i);ReadingProgress p=positions.get(b.id);
                    buttons.get(b.id).setText(bookLabel(b,p==null?(known?"未读":null):"读到第 "+(p.chapter+1)+" 章"));
                }
            });
        });
    }
    private static String bookLabel(BookInfo book,String progress){
        return book.title+(book.author.isEmpty()?"":"\n"+book.author)+(progress==null?"":"\n"+progress);
    }
    private void showGroups(){
        page("书架分类","groups");
        load("正在读取书架分类…",()->plugin.shelfGroups(),this::shelfCategories);
    }
    void bookActions(BookInfo book){
        selectedBook=book;page(book.title,"book");if(!book.author.isEmpty())note(book.author);
        action("开始 / 继续阅读",()->openBook(book,true));action("章节目录",()->openBook(book));
        action("查看详情",()->bookDetails(book));action("下载到本地",()->downloadPage(book));
        action("查看封面",()->bookCover(book));
        if(canSync())action("加入本机书架",()->saveToShelf(book));
        action("返回书架",()->returnToBooks());
    }
    private void returnToBooks(){if(backToBooks==null)home();else backToBooks.run();}
    private BookDetails fetchDetails(ReaderPlugin source,BookInfo book)throws Exception {
        BookDetails cached=detailsCache.get(book.id);if(cached!=null)return cached;
        BookDetails detail=source.details(book);detailsCache.put(book.id,detail);return detail;
    }
    private List<ChapterInfo> fetchDirectory(ReaderPlugin source,String id)throws Exception{
        String key=source.id()+":"+id;
        long now=android.os.SystemClock.elapsedRealtime();
        if(key.equals(cachedDirectoryKey)&&now-directoryCachedAt<60_000)return cachedDirectory;
        List<ChapterInfo> list=source.directory(id);
        cachedDirectoryKey=key;cachedDirectory=list;directoryCachedAt=android.os.SystemClock.elapsedRealtime();
        return list;
    }
    void bookDetails(BookInfo book){
        selectedBook=book;page("书籍详情","details");
        action("开始 / 继续阅读",()->openBook(book,true));
        action("章节目录",()->openBook(book));
        if(canSync())action("加入本机书架",()->saveToShelf(book));
        final ReaderPlugin source=plugin;final ProgressSync engine=canSync()?progressSync:null;
        load("正在加载详情…",()->fetchDetails(source,book),detail->{
            note(detail.book.title);
            if(!detail.book.author.isEmpty())note(detail.book.author);
            if(detail.chapters>0)note("共 "+detail.chapters+" 章");
            TextView latest=text("正在读取最新章节…",12),position=text("正在读取阅读位置…",12);
            body.addView(latest);body.addView(position);
            if(!detail.coverUrl.isEmpty())addCoverPreview(book,detail.coverUrl);
            String description=detail.description.trim();
            if(!description.isEmpty()){
                TextView summary=text(description,12);summary.setMaxLines(3);summary.setEllipsize(android.text.TextUtils.TruncateAt.END);body.addView(summary);
                Button expand=button("展开简介",()->{});expand.setOnClickListener(v->{boolean collapsed=summary.getMaxLines()==3;summary.setMaxLines(collapsed?Integer.MAX_VALUE:3);expand.setText(collapsed?"收起简介":"展开简介");});
                body.addView(expand,new LinearLayout.LayoutParams(-1,dp(43)));
            }
            action("返回书籍菜单",()->bookActions(book));
            int token=generation;
            worker.execute(()->{
                List<ChapterInfo> list=Collections.emptyList();
                ReadingProgress saved=null;
                if(!alive||generation!=token)return;
                try{list=fetchDirectory(source,book.id);}catch(Exception ignored){}
                if(engine!=null)try{saved=engine.store.get(book.id);}catch(Exception ignored){}
                String last=latestTitle(list,detail.latestChapter);
                String progress=saved==null?"阅读位置尚未确认":"阅读到"+positionTitle(list,saved);
                runOnUiThread(()->{
                    if(alive&&generation==token&&selectedBook==book&&source==plugin){
                        latest.setText(last.isEmpty()?"最新章节暂不可用":"最新："+last);
                        position.setText(progress);
                    }
                });
            });
        });
    }
    private void addCoverPreview(BookInfo book,String url){
        ImageView view=new ImageView(this);view.setScaleType(ImageView.ScaleType.FIT_CENTER);
        view.setContentDescription("放大查看"+book.title+"的封面");view.setOnClickListener(v->bookCover(book));
        view.setFocusable(true);view.setVisibility(View.GONE);
        LinearLayout.LayoutParams size=new LinearLayout.LayoutParams(dp(72),dp(103));size.gravity=Gravity.CENTER_HORIZONTAL;
        body.addView(view,size);
        action("查看封面",()->bookCover(book));
        final int token=generation;
        coverWorker.execute(()->{try{
            if(!alive||generation!=token)return;
            android.graphics.Bitmap image=coverCache.get(url);
            if(image==null){image=CoverLoader.load(url,96);coverCache.put(url,image);}
            final android.graphics.Bitmap cover=image;
            runOnUiThread(()->{if(alive&&generation==token&&selectedBook==book){view.setImageBitmap(cover);view.setVisibility(View.VISIBLE);}});
        }catch(Exception ignored){}});
    }
    static String latestTitle(List<ChapterInfo> list,String fallback){
        for(int i=list.size()-1;i>=0;i--){String title=list.get(i).title.trim();if(!title.isEmpty())return title;}
        return fallback==null?"":fallback.trim();
    }
    static String positionTitle(List<ChapterInfo> list,ReadingProgress progress){
        for(ChapterInfo chapter:list)if(chapter.id.equals(progress.itemId)&&!chapter.title.trim().isEmpty())return chapter.title;
        return "第 "+(progress.chapter+1)+" 章";
    }
    void bookCover(BookInfo book){selectedBook=book;page("书籍封面","cover");action("返回书籍菜单",()->bookActions(book));final ReaderPlugin source=plugin;load("正在加载封面…",()->{BookDetails detail=fetchDetails(source,book);if(detail.coverUrl.isEmpty())throw new Exception("这本书暂无封面");return CoverLoader.load(detail.coverUrl);},image->{FrameLayout frame=new FrameLayout(this);frame.setBackgroundColor(0xff0b0f14);ImageView view=new ImageView(this);view.setImageBitmap(image);view.setScaleType(ImageView.ScaleType.FIT_CENTER);view.setPadding(dp(24),dp(20),dp(24),dp(44));view.setContentDescription(book.title+"封面");frame.addView(view,new FrameLayout.LayoutParams(-1,-1));Button back=button("返回",()->bookActions(book));FrameLayout.LayoutParams position=new FrameLayout.LayoutParams(dp(64),dp(32),Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL);position.bottomMargin=dp(8);frame.addView(back,position);setContentView(frame);});}
    void searchForm(){history.clear();page("搜索番茄小说","search");EditText e=input("书名 / 作者",InputType.TYPE_CLASS_TEXT);e.setSingleLine();e.setText(keyword);action("开始搜索",()->{keyword=e.getText().toString().trim();if(keyword.isEmpty()){e.setError("请输入关键词");return;}hideKeyboard();showSearch();});}
    private void showSearch(){page("搜索："+keyword,"results");loadBooks(true,"",false);}
    void openBook(BookInfo book){openBook(book,false);}
    private void openBook(BookInfo book,boolean readNow){selectedBook=book;bookId=book.id;bookTitle=book.title;resumeProgress=null;page(book.title,"catalog");final ProgressSync engine=progressSync;final boolean online=canSync();final ReadingProgress[] progress={null};final String[] state={"本地进度"};load("正在读取目录与进度…",()->{List<ChapterInfo> list=fetchDirectory(plugin,book.id);if(online){try{progress[0]=engine.pull(book.id);state[0]=progress[0]==null?"暂无云端进度":progress[0].dirty?"有本地待同步进度":"已读取云端进度";}catch(Exception e){progress[0]=engine.store.get(book.id);state[0]="云端暂不可用，使用本地进度";}}return list;},list->{chapters=list;resumeProgress=progress[0];status(state[0]);int saved=getPreferences(0).getInt("chapter."+book.id,0);if(resumeProgress!=null){for(int i=0;i<list.size();i++)if(list.get(i).id.equals(resumeProgress.itemId)){saved=i;break;}}if(requestedReaderItem!=null&&!requestedReaderItem.isEmpty()){for(int i=0;i<list.size();i++)if(list.get(i).id.equals(requestedReaderItem)){saved=i;break;}requestedReaderItem="";}
            chapterIndex=Math.min(Math.max(0,saved),list.size()-1);if(list.isEmpty()){note("这本书暂时没有可读章节");return;}if(readNow){openChapter(chapterIndex,false);return;}note(state[0]);action("继续阅读 · "+(chapterIndex+1),()->openChapter(chapterIndex,false));showCatalog(0);});}
    private void showCatalog(int start){int end=Math.min(start+30,chapters.size());for(int i=start;i<end;i++){final int n=i;action((i+1)+" "+chapters.get(i).title,()->openChapter(n));}if(end<chapters.size()){Button more=button("更多章节",()->{});more.setOnClickListener(v->{body.removeView(more);showCatalog(end);});body.addView(more);}}
    private void catalog(){page(bookTitle,"catalog");action("继续阅读",()->{if(current!=null&&current.bookId.equals(bookId))showReader();else openChapter(chapterIndex,false);});showCatalog(0);}
    void openChapter(int index){openChapter(index,true);}
    private String chapterKey(String owner,ChapterInfo info){return owner+"/"+info.id+"/"+info.version;}
    private ChapterContent fetchChapter(ReaderPlugin source,String owner,ChapterInfo info)throws Exception {String key=chapterKey(owner,info);ChapterContent ch=cache.get(key);if(ch==null){ch=source.chapter(owner,info);if(ch==null||!owner.equals(ch.bookId)||!info.id.equals(ch.itemId)||ch.paragraphs.isEmpty())throw new Exception("本章内容暂不可读");cache.put(key,ch);}return ch;}
    private void openChapter(int index,boolean explicit){if(index<0||index>=chapters.size())return;ChapterInfo info=chapters.get(index);String owner=bookId;final ReaderPlugin source=plugin;page(info.title,"loading");load("正在加载章节…",()->fetchChapter(source,owner,info),ch->{chapterIndex=index;current=ch;entryDirty=explicit;entryOffset=explicit?0:null;getPreferences(0).edit().putInt("chapter."+owner,index).apply();showReader();});}
    private void adjacentChapter(boolean forward){
        if(chapterLoading||reader==null||!screen.equals("reader"))return;int index=chapterIndex+(forward?1:-1);if(index<0||index>=chapters.size()){Toast.makeText(this,forward?"已到最后一章":"已到第一章",Toast.LENGTH_SHORT).show();return;}
        chapterLoading=true;final int token=generation;syncHandler.postDelayed(()->{if(alive&&generation==token&&chapterLoading)Toast.makeText(this,forward?"正在加载下一章…":"正在加载上一章…",Toast.LENGTH_SHORT).show();},700);final ChapterContent previous=current;final String owner=bookId;final ChapterInfo info=chapters.get(index);final ReaderPlugin source=plugin;
        worker.execute(()->{try{ChapterContent chapter=fetchChapter(source,owner,info);runOnUiThread(()->{if(!alive||generation!=token||current!=previous)return;chapterLoading=false;chapterIndex=index;current=chapter;entryDirty=true;entryOffset=forward?0:-1;getPreferences(0).edit().putInt("chapter."+owner,index).apply();showReader();});}catch(Exception e){runOnUiThread(()->{if(alive&&generation==token){chapterLoading=false;Toast.makeText(this,safeError(e)+"，再次翻页重试",Toast.LENGTH_LONG).show();}});}});
    }
    private void prefetchNext(){final int index=chapterIndex+1;if(index>=chapters.size())return;final ChapterInfo info=chapters.get(index);final String owner=bookId;final ReaderPlugin source=plugin;worker.execute(()->{try{fetchChapter(source,owner,info);}catch(Exception ignored){}});}
    void showReader(){if(current==null){home();return;}generation++;chapterLoading=false;screen="reader";history.clear();
        StringBuilder b=new StringBuilder();List<int[]> lines=new ArrayList<>();for(Paragraph p:current.paragraphs){int start=b.length();b.append("　　").append(p.text.replace('\n',' '));lines.add(new int[]{start,b.length()});b.append('\n');}
        Book book=new Book(new File(getCacheDir(),current.itemId+".txt"),b.length(),1,current.title,"","UTF-8",b.toString(),lines.toArray(new int[0][]),0);
        reader=new ReaderView(this);reader.setBook(book);reader.setFontSize(getSharedPreferences("watchreader",0).getInt("fontSize",13));
        final ChapterContent bound=current;final ReaderView boundView=reader;final int boundIndex=chapterIndex,boundCount=chapters.size();final boolean explicit=entryDirty;entryDirty=false;final boolean[] initial={true};final int[] last={-1};
        reader.setListener(new ReaderView.Listener(){public void onProgressChanged(int offset,float p){if(current!=bound||reader!=boundView)return;if(chapterLoading){generation++;chapterLoading=false;}getPreferences(0).edit().putInt("offset."+bound.itemId,offset).apply();if(initial[0]){initial[0]=false;last[0]=offset;if(explicit)rememberPosition(bound,boundIndex,boundCount,offset);return;}if(offset!=last[0]){last[0]=offset;rememberPosition(bound,boundIndex,boundCount,offset);}}public void onPageChanged(int i,int n){}public void onSeekRequested(){readerMenu();}public void onTocRequested(){readerToc();}public void onChapterBoundary(boolean forward){if(current==bound&&reader==boundView)adjacentChapter(forward);}});
        int restore=getPreferences(0).getInt("offset."+current.itemId,0);if(canSync()){try{ReadingProgress saved=progressSync.store.get(current.bookId);if(saved!=null&&saved.itemId.equals(current.itemId))restore=ChapterPosition.offset(current,saved);}catch(Exception ignored){}}
        Integer target=entryOffset;entryOffset=null;if(target!=null&&target==-1)reader.restoreToEnd();else reader.restoreTo(target==null?restore:target);setContentView(reader);reader.requestFocus();reader.setContentDescription("小说正文；连续翻页自动切换章节，长按打开目录");
        readingMenu=new com.watchreader.ReadingMenu(this,reader,this::readerToc,()->home(),this::sourceMenu);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        prefetchNext();
        String pending=pendingReaderAction;pendingReaderAction="";
        if("comments".equals(pending))paragraphs(0);else if("details".equals(pending)&&selectedBook!=null)bookDetails(selectedBook);else if("cover".equals(pending)&&selectedBook!=null)bookCover(selectedBook);else if("download".equals(pending)&&selectedBook!=null)downloadPage(selectedBook);
    }
    void readerMenu(){if(reader!=null&&readingMenu!=null)readingMenu.open();}
    private void readerToc(){
        if(reader==null)return;List<ReaderView.MenuItem> items=new ArrayList<>();
        for(int i=0;i<chapters.size();i++){final int n=i;items.add(new ReaderView.MenuItem(chapters.get(i).title,()->openChapter(n)));}
        reader.openMenu("目录",items,null);reader.setMenuSelection(chapterIndex);
    }
    private void sourceMenu(){
        List<ReaderView.MenuItem> items=new ArrayList<>();
        items.add(new ReaderView.MenuItem(syncStatus,()->Toast.makeText(this,syncStatus,Toast.LENGTH_LONG).show()));
        if(canSync())items.add(new ReaderView.MenuItem("立即同步进度",this::syncNow));
        items.add(new ReaderView.MenuItem("段评 · 选择段落",()->paragraphs(0)));
        items.add(new ReaderView.MenuItem("下一章",()->openChapter(chapterIndex+1)));
        items.add(new ReaderView.MenuItem("上一章",()->openChapter(chapterIndex-1)));
        if(selectedBook!=null){items.add(new ReaderView.MenuItem("书籍详情",()->bookDetails(selectedBook)));items.add(new ReaderView.MenuItem("查看封面",()->bookCover(selectedBook)));items.add(new ReaderView.MenuItem("下载到本地",()->downloadPage(selectedBook)));}
        items.add(new ReaderView.MenuItem("返回阅读设置",this::readerMenu));reader.openMenu("番茄功能",items,null);
    }
    @Override public boolean onKeyDown(int key,KeyEvent event){if(screen.equals("reader")&&com.watchreader.ReadingMenu.confirm(reader,key))return true;return super.onKeyDown(key,event);}
    private void syncNow(){if(!canSync())return;final ProgressSync engine=progressSync;final String owner=bookId;page("同步阅读进度","sync");load("正在与番茄同步…",()->{if(!progressReadOnly)engine.flush(owner);return engine.pull(owner);},p->{resumeProgress=p;status(p==null?"暂无云端进度":"已与番茄同步，阅读到"+positionTitle(chapters,p));if(p!=null)for(int i=0;i<chapters.size();i++)if(chapters.get(i).id.equals(p.itemId)){openChapter(i,false);return;}showReader();});}
    void paragraphs(int start){page("选择段落","paragraphs");action("返回正文",()->showReader());showParagraphs(start);}
    private void showParagraphs(int start){int end=Math.min(start+15,current.paragraphs.size());for(int i=start;i<end;i++){Paragraph p=current.paragraphs.get(i);String snippet=p.text.length()>38?p.text.substring(0,38)+"…":p.text;action((p.index<0?"?":Integer.toString(p.index+1))+" "+snippet,()->showComments(p,"",false));}if(end<current.paragraphs.size()){Button more=button("更多段落",()->{});more.setOnClickListener(v->{body.removeView(more);showParagraphs(end);});body.addView(more);}}
    void showComments(Paragraph p,String cursor,boolean append){selected=p;if(!append){page("第 "+(p.index+1)+" 段 · 段评","comments");note(p.text);action("写段评",()->compose(p,""));action("返回段落",()->paragraphs(0));}load("正在加载段评…",()->plugin.comments(current,p,cursor),result->{if(result.items.isEmpty())note("暂无段评");for(Comment c:result.items){note(c.author);note(c.text);View line=new View(this);line.setBackgroundColor(0xff344052);body.addView(line,new LinearLayout.LayoutParams(-1,dp(1)));}if(result.more&&!result.next.isEmpty()&&!result.next.equals(cursor)){Button more=button("更多段评",()->{});more.setOnClickListener(v->{body.removeView(more);showComments(p,result.next,true);});body.addView(more);}});}
    void compose(Paragraph para,String draft){page("写段评","compose");note("第 "+(para.index+1)+" 段："+para.text);EditText edit=input("输入段评（最多500字）",InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE);edit.setText(draft);edit.setMinLines(2);edit.setMaxLines(5);
        action("预览发送",()->{String content=edit.getText().toString().trim();if(content.isEmpty()||content.codePointCount(0,content.length())>500){edit.setError("请输入1–500字");return;}hideKeyboard();preview(para,content);});action("取消",()->showComments(para,"",false));}
    void preview(Paragraph p,String content){page("确认发表段评","confirm");note(current.title+" · 第 "+(p.index+1)+" 段");note("原文："+p.text);note("段评："+content);note("确认后将使用当前账号公开发表。");Button send=button("确认公开发送",()->{});send.setOnClickListener(v->send(p,content,send));body.addView(send,new LinearLayout.LayoutParams(-1,dp(43)));action("返回修改",()->compose(p,content));action("取消",()->showComments(p,"",false));}
    private void send(Paragraph para,String content,Button send){if(posting)return;posting=true;send.setEnabled(false);send.setText("发送中…");final int token=generation;ChapterContent target=current;
        worker.execute(()->{String message;boolean success;try{plugin.publish(target,para,content);message="已发表";success=true;}catch(Exception e){message="发送结果未确认："+safeError(e)+"。请先刷新段评，勿重复发送。";success=false;}final String result=message;final boolean ok=success;runOnUiThread(()->{posting=false;if(alive&&generation==token){if(ok)showComments(para,"",false);else{body.removeAllViews();note(result);action("刷新确认",()->showComments(para,"",false));action("返回修改",()->compose(para,content));}}});});}
    void accountPage(){history.clear();page("番茄插件","account");note(account.loggedIn()?"已连接 · 账号由插件保管":"请先在插件中导入账号");action("插件账号设置",()->{try{cancelDownload=true;startActivityForResult(account.configureIntent(),3);}catch(Exception e){note(safeError(e));}});action("本地 TXT 书库",()->localLibrary());action("返回主程序书库",()->{startActivity(new Intent(this,com.watchreader.MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP));finish();});}
    private void pickFile(int request){Intent i=new Intent(Intent.ACTION_OPEN_DOCUMENT);i.addCategory(Intent.CATEGORY_OPENABLE);i.setType("*/*");startActivityForResult(i,request);}
    void localLibrary(){page("本地 TXT 书库","local");action("导入 TXT",()->pickFile(2));File folder=new File(getFilesDir(),"books");File[] books=folder.listFiles((dir,name)->name.toLowerCase(Locale.ROOT).endsWith(".txt"));if(books==null||books.length==0){note("导入后可离线阅读");return;}Arrays.sort(books,Comparator.comparing(File::getName));for(File file:books)action(file.getName().replaceFirst("(?i)\\.txt$",""),()->{Intent intent=new Intent(this,com.watchreader.ReaderActivity.class);intent.putExtra(com.watchreader.ReaderActivity.EXTRA_PATH,file.getAbsolutePath());startActivity(intent);});}
    @Override protected void onActivityResult(int request,int result,Intent data){super.onActivityResult(request,result,data);if(request==3||request==4){worker.execute(()->{cache.clear();detailsCache.clear();cachedDirectoryKey="";cachedDirectory=Collections.emptyList();});coverCache.evictAll();connectPlugin();return;}if(request!=2||result!=RESULT_OK||data==null||data.getData()==null)return;final android.net.Uri uri=data.getData();
        page("导入 TXT","local");load("正在导入…",()->{String name="本地小说";try(android.database.Cursor c=getContentResolver().query(uri,new String[]{android.provider.OpenableColumns.DISPLAY_NAME},null,null,null)){if(c!=null&&c.moveToFirst())name=c.getString(0);}name=name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]","_");if(!name.toLowerCase(Locale.ROOT).endsWith(".txt"))throw new Exception("仅支持 TXT 文件");File folder=new File(getFilesDir(),"books");folder.mkdirs();File target=new File(folder,name);if(target.exists())target=new File(folder,System.currentTimeMillis()+"_"+name);byte[] bytes=PluginWire.readLimited(getContentResolver().openInputStream(uri),16*1024*1024);try(FileOutputStream output=new FileOutputStream(target)){output.write(bytes);}return true;},v->localLibrary());}
    void downloadPage(BookInfo book){page("下载到本地","download");note(book.title);note("完整下载后加入 WatchReader 本地书库，可脱离网络和插件离线阅读。");if(downloadBusy){if(!book.id.equals(downloadBookId)){note("另一本书正在下载，完成或暂停后可下载此书。");action("返回书籍菜单",()->bookActions(book));return;}note(downloadStatus);action("暂停并保留进度",()->{cancelDownload=true;});action("查看进度",()->downloadPage(book));return;}load("正在读取下载目录…",()->plugin.directory(book.id),list->{note("共 "+list.size()+" 章；中断后可从已完成章节继续。");Button concurrency=button("下载线程："+downloadThreads()+"（点击切换）",()->{});concurrency.setOnClickListener(v->{int n=downloadThreads()%downloadThreadLimit()+1;getSharedPreferences("watchreader",0).edit().putInt("downloadThreads",n).apply();concurrency.setText("下载线程："+n+"（点击切换）");});body.addView(concurrency,new LinearLayout.LayoutParams(-1,dp(43)));action("开始 / 继续下载",()->startDownload(book,list));action("返回书籍菜单",()->bookActions(book));});}
    private int downloadThreads(){return Math.max(1,Math.min(downloadThreadLimit(),getSharedPreferences("watchreader",0).getInt("downloadThreads",LocalBookDownloader.DEFAULT_THREADS)));}
    private int downloadThreadLimit(){
        int deviceLimit=getResources().getConfiguration().isScreenRound()?4:LocalBookDownloader.MAX_THREADS;
        return plugin==account&&account!=null?Math.min(deviceLimit,account.maxChapterThreads()):deviceLimit;
    }
    void startDownload(BookInfo book,List<ChapterInfo> list){
        if(downloadBusy)return;
        downloadBusy=true;cancelDownload=false;downloadBookId=book.id;downloadStatus="准备下载…";
        page("正在下载","download");
        final int token=generation;TextView progress=text(downloadStatus,12);body.addView(progress);
        action("暂停并保留进度",()->{cancelDownload=true;progress.setText("正在暂停，已完成章节会保留…");});
        action("返回书架",()->home());
        final ReaderPlugin source=plugin;
        final String scope=account.accountScope();
        final ProgressSync engine=canSync()?progressSync:null;
        final int threadCount=downloadThreads();
        downloads.execute(()->{
            try {
                File file=new LocalBookDownloader(new File(getFilesDir(),"books"),new File(getFilesDir(),"fanqie-downloads"),threadCount)
                    .download(scope,book,list,source,()->cancelDownload||!scope.equals(account.accountScope()),(done,total)->{
                        if(done==0||done==total||done%5==0){
                            downloadStatus="已下载 "+done+" / "+total+" 章";
                            runOnUiThread(()->{if(alive&&generation==token)progress.setText(downloadStatus);});
                        }
                    });
                if(file!=null&&engine!=null&&scope.equals(account.accountScope())){
                    try{
                        ReadingProgress saved=engine.store.get(book.id);
                        if(saved!=null){
                            WatchOfflineAssets.Position restored=WatchOfflineAssets.preparePosition(this,file,scope,source,saved);
                            if(restored!=null)runOnUiThread(restored::apply);
                        }
                    }catch(Exception ignored){ /* Offline TXT is already complete. */ }
                }
                runOnUiThread(()->{
                    downloadBusy=false;
                    if(!alive||generation!=token)return;
                    page(file==null?"下载已暂停":"下载完成","download");
                    note(file==null?"已保留进度，下次可继续下载。":"已保存到主程序本地书库。");
                    if(file!=null)action("离线阅读",()->openLocal(file));
                    action("返回本地书库",()->localLibrary());action("返回书籍菜单",()->bookActions(book));
                });
                if(file!=null&&engine!=null)runOnUiThread(()->{
                    if(!alive||cancelDownload||!scope.equals(account.accountScope()))return;
                    // A slow CDN must not hold up the completed book or the next download.
                    coverWorker.execute(()->{try{
                        if(!alive||!scope.equals(account.accountScope()))return;
                        String url=source.details(book).coverUrl;
                        if(!url.isEmpty()&&alive&&scope.equals(account.accountScope())){
                            android.graphics.Bitmap image=CoverLoader.load(url,180);
                            try{if(file.isFile()&&alive&&scope.equals(account.accountScope()))WatchOfflineAssets.saveCover(file,image);}
                            finally{image.recycle();}
                        }
                    }catch(Exception ignored){ /* A missing cover does not invalidate the downloaded book. */ }});
                });
            } catch(Exception error){
                runOnUiThread(()->{
                    downloadBusy=false;
                    if(!alive||generation!=token)return;
                    page("下载已暂停","download");note(safeError(error));note("已完成章节保留，可再次下载继续。");
                    action("继续下载",()->downloadPage(book));action("返回书籍菜单",()->bookActions(book));
                });
            }
        });
    }
    private void openLocal(File file){Intent intent=new Intent(this,com.watchreader.ReaderActivity.class);intent.putExtra(com.watchreader.ReaderActivity.EXTRA_PATH,file.getAbsolutePath());startActivity(intent);}
    @Override public void onBackPressed(){if(screen.equals("reader")&&reader!=null&&reader.isMenuOpen()){reader.closeMenu();return;}if(externalReaderAction&&!posting){finish();return;}if(posting){Toast.makeText(this,"正在发送，请稍候",Toast.LENGTH_SHORT).show();return;}getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);switch(screen){case "reader":readerMenu();break;case "menu":case "paragraphs":showReader();break;case "comments":paragraphs(0);break;case "compose":case "confirm":showComments(selected,"",false);break;case "details":case "cover":if(selectedBook!=null)bookActions(selectedBook);else home();break;case "catalog":if(selectedBook!=null)bookActions(selectedBook);else home();break;case "book":returnToBooks();break;case "save-book":if(selectedBook!=null)bookActions(selectedBook);else home();break;case "local-group":showLocalGroups();break;case "shelf":showGroups();break;case "results":searchForm();break;case "home":super.onBackPressed();break;default:home();}}
    @Override protected void onResume(){super.onResume();if(account!=null)flushSavedProgress();}
    @Override protected void onPause(){flushSavedProgress();super.onPause();}
    @Override protected void onDestroy(){alive=false;generation++;syncHandler.removeCallbacks(syncRunnable);cancelDownload=true;downloads.shutdown();coverWorker.shutdownNow();shelfWorker.shutdownNow();worker.shutdown();if(account!=null)account.close();super.onDestroy();}
}
