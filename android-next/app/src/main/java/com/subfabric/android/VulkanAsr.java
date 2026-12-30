package com.subfabric.android;

import java.io.IOException;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 与 android/native/bridge.cpp JNI 签名 1:1 对应的 Vulkan 语音识别桥接类。
 * 保持在 com.subfabric.android 包名下以零修改复用 libsubfabric_asr.so。
 */
public final class VulkanAsr implements AutoCloseable {
    private static final String LOAD_ERROR;

    static {
        String error = null;
        try {
            System.loadLibrary("subfabric_asr");
        } catch (Throwable e) {
            error = "Vulkan 运行库无法加载：" + e.getMessage();
        }
        LOAD_ERROR = error;
    }

    public static JSONObject probe() throws JSONException {
        return LOAD_ERROR == null
            ? new JSONObject(probeNative())
            : new JSONObject()
                .put("available", false)
                .put("backend", "vulkan")
                .put("cpuFallback", false)
                .put("error", LOAD_ERROR);
    }

    private long handle;

    public VulkanAsr(String path, int kind, int threads) throws IOException {
        if (LOAD_ERROR != null) throw new IOException(LOAD_ERROR);
        handle = openNative(path, kind, threads);
        if (handle == 0) throw new IOException("Vulkan 模型初始化失败；CPU 识别已禁用");
    }

    public JSONObject recognize(float[] pcm, double offsetSec) throws Exception {
        if (handle == 0) throw new IOException("Vulkan 模型已释放");
        return new JSONObject(recognizeNative(handle, pcm, offsetSec));
    }

    public long[] align(float[] pcm, String[] words) throws IOException {
        if (handle == 0) throw new IOException("Vulkan 模型已释放");
        return alignNative(handle, pcm, words);
    }

    @Override
    public void close() {
        if (handle != 0) {
            closeNative(handle);
            handle = 0;
        }
    }

    private static native String probeNative();
    private static native long openNative(String path, int kind, int threads) throws IOException;
    private static native void closeNative(long handle);
    private static native String recognizeNative(long handle, float[] pcm, double offset) throws IOException;
    private static native long[] alignNative(long handle, float[] pcm, String[] words) throws IOException;
}
