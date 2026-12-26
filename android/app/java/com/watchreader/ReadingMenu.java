package com.watchreader;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.text.InputType;
import android.widget.EditText;
import android.widget.Toast;
import java.util.ArrayList;
import java.util.List;

/** One menu controller for local and source-backed reading. */
public final class ReadingMenu {
    private final Activity activity;
    private final ReaderView reader;
    private final Runnable toc,library,source;
    private final SharedPreferences prefs;
    public ReadingMenu(Activity activity,ReaderView reader,Runnable toc,Runnable library,Runnable source){
        this.activity=activity;this.reader=reader;this.toc=toc;this.library=library;this.source=source;
        prefs=activity.getSharedPreferences("watchreader",0);
        reader.setFontSize(prefs.getInt("fontSize",13));
        reader.setFontFamily(prefs.getString("fontFamily","sans-serif"));
    }
    public void open(){
        int size=prefs.getInt("fontSize",13);
        List<ReaderView.MenuItem> items=new ArrayList<>();
        items.add(new ReaderView.MenuItem("调大字号 ("+size+" → "+Math.min(30,size+1)+")",()->font(size+1)));
        items.add(new ReaderView.MenuItem("调小字号 ("+size+" → "+Math.max(12,size-1)+")",()->font(size-1)));
        items.add(new ReaderView.MenuItem("切换字体（黑体/等宽/衬线）",()->{
            String current=reader.getFontFamily(),next="sans-serif".equals(current)?"monospace":"monospace".equals(current)?"serif":"sans-serif";
            prefs.edit().putString("fontFamily",next).apply();reader.setFontFamily(next);
        }));
        items.add(new ReaderView.MenuItem("目录",toc));
        items.add(new ReaderView.MenuItem("按百分比跳转",this::seek));
        if(source!=null)items.add(new ReaderView.MenuItem("番茄功能 ›",source));
        items.add(new ReaderView.MenuItem("返回书库",library));
        reader.openMenu("阅读设置",items,null);
    }
    private void font(int size){size=Math.max(12,Math.min(30,size));prefs.edit().putInt("fontSize",size).apply();reader.setFontSize(size);}
    private void seek(){
        EditText input=new EditText(activity);input.setInputType(InputType.TYPE_CLASS_NUMBER);
        input.setText(String.valueOf(Math.round(100f*reader.getCharOffset()/Math.max(1,reader.getCharCount()))));input.setSelectAllOnFocus(true);
        new AlertDialog.Builder(activity).setTitle("跳到百分之几（0~100）").setView(input).setPositiveButton("跳转",(d,w)->{
            try{int p=Math.max(0,Math.min(100,Integer.parseInt(input.getText().toString().trim())));reader.seekTo((int)((long)reader.getCharCount()*p/100));}
            catch(Exception e){Toast.makeText(activity,"请输入数字",Toast.LENGTH_SHORT).show();}
        }).setNegativeButton("取消",null).show();
    }
    public static boolean confirm(ReaderView reader,int key){
        if(reader!=null&&reader.isMenuOpen()&&(key==186||key==23||key==66||key==160)){reader.confirmMenuSelection();return true;}return false;
    }
}
