/**
 * 音频切片工具（真 ffmpeg 调用）：静音检测 + 按时间段切片。
 *
 * 单独成文件是为了让"离线验证"能跑**同一份实现**（见 tools/chunk_probe.mjs），
 * 而不是在探针里另抄一遍 —— 抄一遍就验不出真正的那个 bug。
 * 纯 spawn，无状态；ffmpeg 路径由调用方传入（server.js 里是 FFMPEG 常量）。
 */
const childProcess = require('child_process');
const fs = require('fs');
const asrChunks = require('./asr-chunks.js');

/* spawn 缺省用原生实现, 保持本模块可被离线探针独立复用(见文件头注释)。
 * server.js 启动时会注入**登记版** spawn(见其 CHILDREN 注释): 让 ffmpeg 也进
 * 「完全退出」的回收清单 —— 否则服务退了, 静音检测/切片进程还在后台占着。 */
let spawnImpl = childProcess.spawn;
function setSpawnImpl(fn) { if (typeof fn === 'function') spawnImpl = fn; }

/** ffmpeg silencedetect 找静音区间；失败/超时返回 []（退化成名义切点，不阻塞识别） */
function detectSilences(ffmpeg, wav, timeoutMs = 10 * 60 * 1000, durationSec = 0, options = {}) {
  // Only the near-digital scan is evidence for skipping a complete 16-bit PCM block.
  const filter = options.nearDigital ? 'silencedetect=noise=-88dB:d=0.1' : 'silencedetect=noise=-35dB:d=0.35';
  return new Promise((resolve) => {
    let err = '';
    let timedOut = false;
    let p;
    try {
      p = spawnImpl(ffmpeg, ['-hide_banner', '-nostats', '-i', wav,
        '-af', filter, '-f', 'null', '-'], { windowsHide: true });
    } catch { return resolve([]); }
    if (p.stdout) p.stdout.resume();
    const t = setTimeout(() => { timedOut = true; try { p.kill(); } catch {} }, timeoutMs);
    p.stderr.on('data', (d) => { if (err.length < 200000) err += String(d); });
    p.on('error', () => { clearTimeout(t); resolve([]); });
    p.on('close', code => {
      clearTimeout(t);
      if (timedOut || code !== 0) return resolve([]);
      if (options.nearDigital && err.length >= 200000) return resolve([]);
      resolve(asrChunks.parseSilences(err, durationSec));
    });
  });
}

/** 从音频切出 [start,end) 到 out；asMp3=true 时直接转 16k 单声道 64kbps mp3（云端用） */
function sliceAudio(ffmpeg, src, start, end, out, asMp3) {
  const s = Number(start), e = Number(end);
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) {
    return Promise.reject(new Error(`音频切片时间无效: ${start} ~ ${end}`));
  }
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(s), '-t', String(e - s), '-i', src, '-vn'];
    if (asMp3) args.push('-ac', '1', '-ar', '16000', '-b:a', '64k');
    args.push(out);
    let err = '';
    let timedOut = false;
    const cleanup = () => { try { if (fs.existsSync(out)) fs.unlinkSync(out); } catch {} };
    const p = spawnImpl(ffmpeg, args, { windowsHide: true });
    if (p.stdout) p.stdout.resume();
    const t = setTimeout(() => { timedOut = true; try { p.kill(); } catch {} }, 30 * 60 * 1000);
    p.stderr.on('data', (d) => { if (err.length < 800) err += String(d); });
    p.on('error', (ex) => { clearTimeout(t); cleanup(); reject(new Error('ffmpeg 不可用: ' + ex.message)); });
    p.on('close', (c) => {
      clearTimeout(t);
      if (timedOut || c !== 0) {
        cleanup();
        return reject(new Error(timedOut ? '切片超时' : '切片失败: ' + err.slice(-200)));
      }
      try { if (!fs.statSync(out).size) throw new Error('空文件'); }
      catch (ex) { cleanup(); return reject(new Error('切片结果异常: ' + ex.message)); }
      resolve(out);
    });
  });
}

module.exports = { detectSilences, sliceAudio, setSpawnImpl };
