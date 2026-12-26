package com.watchreader.fanqie;

/** Safe diagnostic categories: never expose raw exception text, URLs or request headers. */
public final class PluginErrors {
    public static String message(Exception error) {
        if(error instanceof java.net.SocketTimeoutException)return "网络连接或读取超时，请稍后重试；账号已保留";
        if(error instanceof java.net.UnknownHostException)return "网络域名解析失败，请检查网络或代理；账号已保留";
        if(error instanceof javax.net.ssl.SSLException)return "网络安全连接失败，请检查系统时间或网络；账号已保留";
        if(error instanceof java.net.ConnectException)return "网络连接失败，请检查网络或代理；账号已保留";
        if(error instanceof java.net.SocketException)return "网络连接已中断，请重试；账号已保留";
        String text=error.getMessage();
        if(text!=null&&(text.startsWith("番茄")||text.startsWith("登录")||text.startsWith("请先")||
            text.startsWith("本章")||text.startsWith("这本")||text.startsWith("设备")||text.startsWith("网络")||
            text.startsWith("段评")||text.startsWith("请求过快")))return text;
        if("接口返回空响应，请稍后重试".equals(text)||"接口响应格式已变化".equals(text))return text;
        if(error instanceof org.json.JSONException)return "番茄接口响应格式异常，请稍后重试";
        return "番茄插件请求失败，请检查网络或账号";
    }
    private PluginErrors() {}
}
