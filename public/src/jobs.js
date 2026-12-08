// 计次作业领取控制器（题 172-3）。
//
// 账目规则（与题面一一对应）：
//   1. 初始额度 10；只有“实际开始”的作业计次——J1 执行失败仍计次、J2 正常计次，
//      J3 仍在排队即取消、从未开始，不计次。执行样例后：实际执行 2、余额 8。
//   2. “领取”只是取回已就绪的结果，不再扣余额；同一结果连续领取多次，
//      余额恒为 8，只累加接收记录。
//   3. 两份 J2 明细（原始/修订）各自从独立初始状态加载，下载内容随选中明细变化。
//
// 并发与主线程保护：
//   - 重计算在 Worker（job-worker.js）内执行，主线程只做消息收发与下载触发；
//   - 连续点击“领取”不会丢单：请求进入 FIFO 队列串行处理，每次都生成一份文件；
//   - 控制器不持有任何 UI 禁用逻辑，“查看次数依据”按钮在等待期间始终可操作。

const INITIAL_BALANCE = 10;

// 执行批次：charged 表示该作业实际开始并占用额度。
// J3 在排队阶段取消，charged=false，绝不扣减余额。
const EXECUTION_PLAN = [
  { id: 'J1', status: 'failed', charged: true, note: '执行失败，失败仍计次' },
  { id: 'J2', status: 'ready', charged: true, note: '结果就绪，可领取' },
  { id: 'J3', status: 'cancelled', charged: false, note: '排队中取消，未开始不计次' },
];

export class JobCenter {
  constructor({ workerUrl, downloader }) {
    this.worker = new Worker(workerUrl);
    this.downloader = downloader;
    this._seq = 0;
    this._pending = new Map(); // requestId -> { resolve, reject }
    this._queue = []; // 等待 Worker 处理的领取请求
    this._busy = false;

    this.worker.onmessage = (event) => this._onWorkerMessage(event);
    this.worker.onerror = (event) => this._onWorkerError(event);

    this.balance = INITIAL_BALANCE;
    this.startedCount = 0; // 实际执行次数（计次依据）
    this.receiptCount = 0; // 接收记录数（领取次数，不影响余额）
    this.executed = false;
    this.variant = 0; // 0=原始明细，1=修订明细
    this.assets = null;
    this.assetsKey = null; // 当前明细指纹，用于核对“随输入变化”
    this.jobs = []; // 执行批次台账
    this.history = []; // 每次领取的接收记录
    this._loadPromise = null; // 在途的明细加载（切换明细时存在）
    this._listeners = new Set();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of this._listeners) fn();
  }

  // 切换明细：执行前仅记录选择；执行后切换会免费重新拉取对应明细，
  // 保证之后每次领取都严格对应“当前实际选中”的明细（不再次计次）。
  async chooseVariant(variant) {
    const next = Number(variant);
    if (next !== 0 && next !== 1) return;
    this.variant = next;
    if (this.executed) await this._loadAssets();
    this._emit();
  }

  async _loadAssets() {
    const task = (async () => {
      const res = await fetch(`/data/job-${this.variant}.json`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`明细加载失败：job-${this.variant}.json ${res.status}`);
      const rows = await res.json();
      this.assets = rows;
      // 指纹只取长度与首尾元素，足以区分 0..2399 与 1..2400 两份输入
      this.assetsKey = `len=${rows.length};first=${rows[0]};last=${rows[rows.length - 1]}`;
    })();
    // 记录在途加载，供领取流程等待，避免切换明细的拉取窗口内用到旧行
    this._loadPromise = task;
    try {
      await task;
    } finally {
      if (this._loadPromise === task) this._loadPromise = null;
    }
  }

  // 执行样例：拉取选中明细并按批次计次。整批只计一次，重复触发直接跳过。
  async runSample() {
    if (this.executed) return { skipped: true };
    await this._loadAssets();
    this.jobs = EXECUTION_PLAN.map((job) => ({ ...job }));
    let charged = 0;
    for (const job of this.jobs) {
      if (job.charged) {
        this.balance -= 1;
        this.startedCount += 1;
        charged += 1;
      }
    }
    this.executed = true;
    this._emit();
    return { skipped: false, charged, balance: this.balance };
  }

  // 领取 J2 结果：不扣余额。连续点击进入队列，由 Worker 串行产出字节一致的文件。
  claim() {
    if (!this.executed) {
      return Promise.reject(new Error('结果未就绪：请先执行样例'));
    }
    performance.mark('job:claim-enqueue-start');
    const promise = new Promise((resolve, reject) => {
      this._queue.push({ resolve, reject });
      this._emit(); // 队列长度变化立即反映到 UI
      this._pump();
    });
    performance.mark('job:claim-enqueue-end');
    performance.measure('job:claim-enqueue', 'job:claim-enqueue-start', 'job:claim-enqueue-end');
    return promise;
  }

  async _pump() {
    if (this._busy || !this._queue.length) return;
    this._busy = true;
    const queued = this._queue.shift();
    const requestId = `req-${++this._seq}`;
    const startedAt = performance.now();
    try {
      // 若正处于切换明细的拉取窗口，先等其完成，确保投递的是当前实际选中的明细
      if (this._loadPromise) await this._loadPromise;
      // await 之后再读取，避免使用切换前的旧行/旧指纹
      const variant = this.variant;
      const assetsKey = this.assetsKey;
      // 行数据结构化克隆给 Worker；Worker 在独立线程完成全部重计算
      const bytes = await this._postToWorker({
        requestId,
        payload: { jobId: 'J2', variant, rows: this.assets },
      });
      // Worker 回包之后的工作全部在主线程：落账、下载触发与渲染，
      // 用 measure 量化这段主线程占用（须远小于 75ms）。
      performance.mark('job:claim-finish-start');
      const waitMs = performance.now() - startedAt;
      // 接收记录 +1，余额不动
      this.receiptCount += 1;
      const record = {
        seq: this.receiptCount,
        requestId,
        variant,
        assetsKey,
        byteLength: bytes.byteLength,
        waitMs: Math.round(waitMs * 100) / 100,
        at: new Date().toISOString(),
        bytes,
      };
      this.history.push(record);
      this.downloader?.(this._fileName(variant), bytes, record);
      performance.mark('job:claim-finish-end');
      performance.measure('job:claim-finish', 'job:claim-finish-start', 'job:claim-finish-end');
      queued.resolve(record);
    } catch (error) {
      queued.reject(error);
    } finally {
      // 先清忙碌态再统一渲染，保证 queueDepth/aria-busy 与实际队列一致，
      // 不会在完成后残留幻影“准备中”行；随后立即接续队列里的下一次连点。
      this._busy = false;
      this._emit();
      this._pump();
    }
  }

  fileName(variant) {
    return this._fileName(variant);
  }

  _fileName(variant) {
    return `J2-job-${variant}.txt`;
  }

  _postToWorker(message) {
    return new Promise((resolve, reject) => {
      this._pending.set(message.requestId, { resolve, reject });
      this.worker.postMessage(message);
    });
  }

  _onWorkerMessage(event) {
    const { requestId, ok, bytes, error } = event.data;
    const settler = this._pending.get(requestId);
    if (!settler) return;
    this._pending.delete(requestId);
    if (ok) settler.resolve(bytes);
    else settler.reject(new Error(error || 'Worker 处理失败'));
  }

  _onWorkerError(event) {
    // Worker 整体异常时，放行所有等待中的领取，避免队列永久挂起
    for (const { reject } of this._pending.values()) {
      reject(new Error(event.message || 'Worker 崩溃'));
    }
    this._pending.clear();
  }

  get queueDepth() {
    return this._queue.length + (this._busy ? 1 : 0);
  }

  // 次数依据：实际执行 / 已领取 / 余额，供“查看次数依据”独立入口展示
  explain() {
    return {
      balance: this.balance,
      startedCount: this.startedCount,
      receiptCount: this.receiptCount,
      chargedJobs: this.jobs.filter((j) => j.charged).map((j) => j.id),
      cancelledJobs: this.jobs.filter((j) => j.status === 'cancelled').map((j) => j.id),
      failedJobs: this.jobs.filter((j) => j.status === 'failed').map((j) => j.id),
    };
  }

  // 结果准备阶段实际新增的浏览器资源请求（Worker 脚本与两份明细）
  snapshotResources() {
    return performance
      .getEntriesByType('resource')
      .map((entry) => ({ name: entry.name, duration: Math.round(entry.duration * 100) / 100 }))
      .filter((r) => /job-worker\.js|job-\d+\.json/.test(r.name));
  }

  // 领取在主线程上的两段实际占用：点击入队（含状态渲染）与回包落盘（含下载触发渲染）
  snapshotClaimMeasures() {
    const durations = (name) =>
      performance.getEntriesByName(name).map((e) => Math.round(e.duration * 100) / 100);
    const enqueue = durations('job:claim-enqueue');
    const finish = durations('job:claim-finish');
    return {
      enqueueDurations: enqueue,
      finishDurations: finish,
      maxEnqueueMs: Math.max(0, ...enqueue),
      maxFinishMs: Math.max(0, ...finish),
    };
  }
}
