/**
 * ASR 常驻服务：让识别引擎的 Python 进程只启动一次、模型只加载一次。
 *
 * 为什么值得（实测，同一段 40 秒音频）：
 *   引擎                              冷启动一次   常驻后每次    省
 *   NPU（OpenVINO）                     6.36s        1.09s     5.3s（83%）
 *   GPU（sherpa-onnx / CUDA）          12.52s        2.23s    10.3s（82%）
 * 那笔差额是"启动 Python 进程 + 导入 OpenVINO / sherpa-onnx 运行时 + 加载模型"，
 * 与音频长度无关 —— 于是短视频、单句重识别、逐片并行全都被它拖累。
 * 我早期在进程内测的持续吞吐（21.9x / 16.1x）没算这笔账，所以和真实调用路径对不上。
 *
 * 协议（worker 侧见 asr_npu.py / asr.py 的 `--serve`）：
 *   worker → stdout   {"type":"ready"} / {"type":"ok","id":N,…} / {"type":"error","id":N,…}
 *   server → stdin    {"cmd":"transcribe","id":N,"audio":…,"tta":N} / {"cmd":"quit"}
 *   worker → stderr   newline-JSON 的 log/progress（本模块原样转发，保持日志面板不变）
 *
 * 生命周期：按 (脚本, 模型, provider) 缓存实例；空闲超时后关掉（免得几十 GB 模型常驻内存）；
 *           server 退出时统一 quit。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const IDLE_MS = 5 * 60 * 1000;        // 空闲 5 分钟就收掉，别让模型一直占内存
const aborted = () => Object.assign(new Error('识别任务已取消'), { name: 'AbortError' });
const raceAbort = (promise, signal) => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const cancel = () => reject(aborted());
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
};

/** 能跑常驻服务的引擎（脚本名 → 是否支持）。whisper.cpp/cloud 走自己的路径。
 *  variant 用来区分识别器构造期参数（线程数 / blank 惩罚等）：worker 启动后这些值
 *  固化在模型会话里，参数一变就必须另起一个进程，否则常驻实例会静默沿用旧设置。 */
export function serviceKey(script, model, provider, variant = '', python = '') {
  const py = python ? path.resolve(String(python)) : '';
  return `${path.basename(script)}|${model}|${provider}|${variant}|${py}`;
}

class Worker {
  constructor(opts) {
    this.key = opts.key;
    this.python = opts.python;
    this.script = opts.script;
    this.model = opts.model;
    this.provider = opts.provider;
    this.threads = Number(opts.threads) || 0;
    this.extra = opts.extra || [];
    this.onLog = opts.onLog || (() => {});
    this.proc = null;
    this.buf = '';
    this.pending = new Map();          // id → {resolve, reject, out, timer}
    this.nextId = 1;
    this.ready = false;
    this.readyWaiters = [];
    this.idleTimer = null;
    this.spawn = opts.spawnImpl || spawn;
    this.closed = false;
    this.active = 0;
    this.clearIdle = opts.clearIdle || clearTimeout;
    this.onExit = opts.onExit || (() => {});
    this.onIdleCheck = opts.onIdleCheck || (() => {});
  }

  start() {
    if (this.closed) throw aborted();
    if (this.proc) return;
    const args = [this.script, '--model', this.model, '--serve',
                  '--provider', this.provider];
    // 线程数是识别器构造期参数（sherpa-onnx 的 num_threads），和模型一起只在启动时生效。
    if (this.threads > 0) args.push('--threads', String(this.threads));
    args.push(...this.extra);
    this.onLog(`[asr-serve] 启动常驻识别进程：${path.basename(this.script)} (${this.provider})`);
    this.proc = this.spawn(this.python, args, {
      windowsHide: true, cwd: path.dirname(this.script), stdio: ['pipe', 'pipe', 'pipe'],
      /* ⚠ 必须显式指定 UTF-8：Windows 管道模式下 Python 默认按 **GBK** 写 stdout/stderr，
       *   而这边按 UTF-8 解码 → 中文日志全成乱码。实测用户日志里出现过
       *   `δʶ����������(ģ�����Ϊ��)`，其实就是「未识别到语音内容(模型输出为空)」——
       *   一条本来一眼能看懂的原因，因为编码问题变成了看不懂的噪声（server.js 的
       *   pySpawnEnv() 早就带了这两项，常驻服务这条 spawn 当初漏了）。 */
      env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
    });
    // 再保险一层：即使子进程仍按 GBK 输出，也别让 Node 用默认编码解出乱码
    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');
    this.proc.stdout.on('data', (c) => this._onStdout(String(c)));
    this.proc.stderr.on('data', (c) => {
      for (const line of String(c).split('\n')) {
        const t = line.trim();
        if (t) this.onLog(t);          // 进度/日志原样转发（server 会解析 progress）
      }
    });
    const proc = this.proc;
    this.proc.stdin.on('error', e => this._fail(e));
    this.proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      // ready 之前就退出（模型损坏/依赖崩溃）也要唤醒 waitReady —— 否则它干等满
      // 180s 超时才失败，初稿流水线白白卡 3 分钟。
      this._fail(new Error(`常驻识别进程退出（代码 ${code}）`),
        new Error(`常驻识别进程退出（代码 ${code}），模型未就绪`));
    });
    this.proc.on('error', (e) => {
      if (this.proc !== proc) return;
      this._fail(new Error('常驻识别进程启动失败：' + e.message));
    });
  }

  _onStdout(chunk) {
    if (this.closed) return;
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      let obj = null;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'ready') {
        this.ready = true;
        this.onLog('[asr-serve] 就绪（模型已加载，后续识别不再重载）');
        for (const w of this.readyWaiters) w.resolve();
        this.readyWaiters = [];
        this.onIdleCheck(this);
        continue;
      }
      const p = this.pending.get(obj.id);
      if (!p) continue;
      this.pending.delete(obj.id);
      clearTimeout(p.timer);
      if (obj.type === 'error') p.reject(new Error(obj.msg || '识别失败'));
      else p.resolve(obj);
      this.onIdleCheck(this);
    }
  }

  waitReady(timeoutMs = 180000, signal = null) {
    if (this.closed || signal?.aborted) return Promise.reject(aborted());
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let waiter;
      const cleanup = () => {
        clearTimeout(t);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        this.readyWaiters = this.readyWaiters.filter(w => w !== waiter);
        cleanup();
        reject(aborted());
        this.onIdleCheck(this);
      };
      const t = setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter(w => w !== waiter);
        cleanup();
        reject(new Error(`常驻识别进程 ${timeoutMs / 1000}s 内没有就绪`));
        this.onIdleCheck(this);
      }, timeoutMs);
      t.unref?.();
      // reject 也要存进 waiter: 进程在 ready 前崩溃时 close/error 要能逐个唤醒（见那边）
      waiter = {
        resolve: () => { cleanup(); resolve(); },
        reject: (e) => { cleanup(); reject(e); },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.readyWaiters.push(waiter);
    });
  }

  /** 送一次识别任务。返回 worker 的 ok 消息（含 segments）。
   *  `hotwords` 是**逐句**热词（仅作用于本次识别）：热词在 recognizer 构造时固化，
   *  worker 侧会在集合变化时重建识别器（实测 3.6s），集合没变则复用。 */
  transcribe(job, outPath, signal = null) {
    if (this.closed || signal?.aborted) return Promise.reject(aborted());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(aborted());
        this.onIdleCheck(this);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new Error('常驻识别超时（30 分钟）'));
        this.onIdleCheck(this);
      }, 30 * 60 * 1000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
        out: outPath,
        timer,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const req = { cmd: 'transcribe', id, audio: job.audio, tta: job.tta };
        if (Array.isArray(job.hotwords)) {
          req.hotwords = job.hotwords;
          if (Number.isFinite(Number(job.hotwordsScore))) {
            req.hotwords_score = Number(job.hotwordsScore);
          }
        }
        this.proc.stdin.write(JSON.stringify(req) + '\n');
      } catch (e) {
        this.pending.delete(id);
        cleanup();
        reject(new Error('写入常驻进程失败：' + e.message));
      }
    });
  }

  _fail(error, readyError = error) {
    this.closed = true; this.ready = false;
    if (this.idleTimer) this.clearIdle(this.idleTimer);
    this.idleTimer = null;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
    for (const w of this.readyWaiters) w.reject(readyError);
    this.readyWaiters = []; this.buf = '';
    this.onExit(this);
  }
  stop(graceMs = 2000) {
    if (this.stopPromise) return this.stopPromise;
    const p = this.proc;
    this._fail(aborted());
    if (!p) return Promise.resolve();
    this.stopPromise = new Promise(resolve => {
      let forceTimer, endTimer;
      const finish = () => { clearTimeout(forceTimer); clearTimeout(endTimer); this.proc = null; resolve(); };
      p.once('close', finish);
      forceTimer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, graceMs);
      endTimer = setTimeout(finish, graceMs + 500);
      try { p.stdin.write('{"cmd":"quit"}\n'); } catch { try { p.kill('SIGKILL'); } catch {} }
    });
    return this.stopPromise;
  }
}

export class AsrService {
  constructor(opts) {
    this.python = opts.python;
    this.onLog = opts.onLog || (() => {});
    this.workers = new Map();
    this.spawnImpl = opts.spawnImpl || spawn;
    this.owners = new Map();
    this.stopped = false;
    this.clock = opts.clock || { setTimeout, clearTimeout };
    this.idleMs = opts.idleMs ?? IDLE_MS;
  }

  setPython(py) {
    if (!py || path.resolve(String(py)) === path.resolve(String(this.python || ''))) {
      this.python = py;
      return;
    }
    this.python = py;
    // 切换解释器后，不打断正在运行的旧识别任务，但立即收掉已经空闲的旧解释器 worker。
    for (const [key, w] of [...this.workers.entries()]) {
      const busy = w.active > 0 || w.pending.size > 0 || w.readyWaiters.length > 0;
      if (!busy && path.resolve(String(w.python || '')) !== path.resolve(String(py))) {
        this.workers.delete(key);
        w.stop();
      }
    }
  }

  /**
   * 跑一次识别，把结果 JSON 写到 outPath（与原有 CLI 契约保持一致，调用方不用改）。
   * 失败时抛错，调用方可以退回原来的 spawn 路径。
   */
  async transcribe({ script, model, provider, extra, audio, tta, outPath, language,
                     hotwords, hotwordsScore, variant, threads, owner, signal }) {
    if (this.stopped || signal?.aborted) throw aborted();
    const ctl = new AbortController();
    const relay = () => ctl.abort();
    signal?.addEventListener('abort', relay, { once: true });
    let tasks = this.owners.get(owner);
    if (!tasks) { tasks = new Set(); this.owners.set(owner, tasks); }
    tasks.add(ctl);
    const key = serviceKey(script, model, provider,
      `${variant || ''}|threads=${Number(threads) || 0}`, this.python);
    let w = this.workers.get(key);
    if (!w) {
      w = new Worker({ key, python: this.python, script, model, provider, extra, threads, onLog: this.onLog, spawnImpl: this.spawnImpl,
        clearIdle: t => this.clock.clearTimeout(t),
        onExit: old => { if (this.workers.get(key) === old) this.workers.delete(key); },
        onIdleCheck: cur => { this._scheduleIdle(key, cur); } });
      this.workers.set(key, w);
    }
    if (w.idleTimer) { this.clock.clearTimeout(w.idleTimer); w.idleTimer = null; }
    w.active++;
    try {
      w.start();
      await raceAbort(w.waitReady(180000, ctl.signal), ctl.signal);
      if (ctl.signal.aborted || this.stopped) throw aborted();
      const res = await raceAbort(w.transcribe({ audio, tta, hotwords, hotwordsScore }, outPath, ctl.signal), ctl.signal);
      if (ctl.signal.aborted || this.stopped) throw aborted();
      const payload = {
        duration: res.duration, language: res.language || language || 'en',
        segments: res.segments || [],
      };
      if (res.confidence) payload.confidence = res.confidence;
      if (res.rebuilt !== undefined) payload.rebuilt = res.rebuilt;
      if (res.hotwords !== undefined) payload.hotwords = res.hotwords;
      const tmp = outPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload));
      fs.renameSync(tmp, outPath);
      return payload;
    } finally {
      w.active--;
      // 成功与失败都在 active 归还后检查空闲，避免重复调度和遗漏失败路径。
      this._scheduleIdle(key, w);
      tasks.delete(ctl); if (!tasks.size) this.owners.delete(owner);
      signal?.removeEventListener('abort', relay);
    }
  }

  /** 空闲超时收掉：模型可能占几 GB 内存，不该一直挂着 */
  _scheduleIdle(key, w) {
    if (w.idleTimer) this.clock.clearTimeout(w.idleTimer);
    w.idleTimer = null;
    const busy = () => w.active > 0 || w.pending.size > 0 || w.readyWaiters.length > 0;
    if (this.stopped || w.closed || this.workers.get(key) !== w || busy()) return;
    w.idleTimer = this.clock.setTimeout(() => {
      w.idleTimer = null;
      if (this.stopped || this.workers.get(key) !== w || busy()) return;
      this.onLog('[asr-serve] 空闲超时，关闭常驻识别进程释放内存');
      w.stop();
      if (this.workers.get(key) === w) this.workers.delete(key);
    }, this.idleMs);
    w.idleTimer.unref?.();
  }

  cancelOwner(owner) {
    for (const ctl of this.owners.get(owner) || []) ctl.abort();
  }
  async stopAll(graceMs = 2000) {
    this.stopped = true;
    for (const tasks of this.owners.values()) for (const ctl of tasks) ctl.abort();
    this.owners.clear();
    const workers = [...this.workers.values()];
    this.workers.clear();
    await Promise.all(workers.map(w => w.stop(graceMs)));
  }

  /** 当前常驻了哪些引擎（状态页/日志用）。 */
  status() {
    return [...this.workers.values()].map((w) => ({
      key: w.key, ready: w.ready, running: !!w.proc, pending: w.pending.size,
    }));
  }
}
