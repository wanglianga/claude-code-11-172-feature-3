/*
 * 题 172-3 计次作业结果领取 —— 真实 Chromium 验收脚本。
 * 运行：NODE_PATH=/opt/node-22/lib/node_modules node tests/run-job-tests.cjs
 *
 * 验收合同（题面逐条）：
 *  1. 十次额度只扣实际开始的 J1、J2：执行后实际执行 2、余额 8；
 *     J1 失败仍计次、J3 排队取消不计次，且二者状态仍可查。
 *  2. 领取不扣余额：连续两次领取后余额恒为 8，接收记录为 2。
 *  3. 原始/修订两份明细各自从独立初始状态（独立浏览器上下文）验收，
 *     下载内容随输入变化；同一明细两次下载字节一致，且等于按输入独立复算的期望内容。
 *  4. 同一 Chromium + 6 倍 CPU 降速，从第一次点击领取到第二份文件生成，
 *     主线程最长任务（longtask / long-animation-frame 双口径）≤ 75ms。
 *  5. 两次等待期间“查看次数依据”与“领取”按钮均保持可操作（无 disabled）。
 *  6. 记录首次/第二次等待、结果准备新增的浏览器资源请求。
 *  另含一个只领取一次的独立上下文，覆盖“操作员可能只领取一次”。
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const DL_DIR = path.join(__dirname, 'downloads');
const SHOT_DIR = path.join(__dirname, 'job-screenshots');
fs.rmSync(DL_DIR, { recursive: true, force: true });
fs.mkdirSync(DL_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const NODE = '/opt/node-22/bin/node';
const LAUNCH_ARGS = ['--no-sandbox', '--disable-dev-shm-usage'];
const CPU_RATE = 6;
const TASK_LIMIT_MS = 75;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail: detail ?? '' });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// 与 public/src/job-worker.js 完全相同的确定性运算，用于在 Node 侧独立复算期望文件
function expectedChecksum(rows) {
  let sum = 0;
  for (const n of rows) {
    for (let col = 0; col < 8192; col += 1) sum += (n + col) % 997;
  }
  return sum % 100003;
}

function startServer(port) {
  const child = spawn(NODE, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return { child, base: `http://127.0.0.1:${port}` };
}

async function waitReady(base, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return;
    } catch {
      /* 服务尚未起来 */
    }
    await sleep(100);
  }
  throw new Error('server not ready');
}

// 页面探针：longtask / LoAF 双口径 + 等待期间按钮可操作性采样
async function addProbe(context) {
  await context.addInitScript(() => {
    window.__probe = { tasks: [], frames: [], samples: [], timer: 0 };
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        window.__probe.tasks.push({ start: e.startTime, duration: e.duration });
      }
    }).observe({ entryTypes: ['longtask'], buffered: true });
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__probe.frames.push({ start: e.startTime, duration: e.duration });
        }
      }).observe({ type: 'long-animation-frame', buffered: true });
    } catch {
      /* 旧内核无 LoAF 时仅依赖 longtask */
    }
    window.__startSample = () => {
      window.__probe.samples = [];
      window.__probe.timer = setInterval(() => {
        const details = document.querySelector('#job-details');
        const claim = document.querySelector('#job-claim');
        if (details && claim) {
          window.__probe.samples.push({
            t: Math.round(performance.now()),
            detailsDisabled: details.disabled,
            claimDisabled: claim.disabled,
          });
        }
      }, 16);
    };
    window.__stopSample = () => {
      clearInterval(window.__probe.timer);
      return window.__probe.samples;
    };
  });
}

async function runScenario(browser, base, variant, doubleClaim) {
  const tag = `v${variant}-${doubleClaim ? 'double' : 'single'}`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await context.route('**/*', (route) => {
    route.continue({ headers: { ...route.request().headers(), 'Cache-Control': 'no-cache' } });
  });
  await addProbe(context);
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });

  const downloads = [];
  page.on('download', (d) => downloads.push(d));

  await page.goto(base, { waitUntil: 'load' });
  await page.waitForSelector('#job-start');
  await page.selectOption('#job-variant', String(variant));

  const resourcesBeforeExec = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((e) => e.name));

  await page.click('#job-start');
  await page.waitForFunction(() => window.__SEAT_APP__.jobCenter.executed === true);
  await page.waitForFunction(() => document.querySelector('#job-balance').textContent === '余额 8');

  const afterExec = await page.evaluate(() => {
    const c = window.__SEAT_APP__.jobCenter;
    return {
      balance: c.balance,
      startedCount: c.startedCount,
      receiptCount: c.receiptCount,
      assetsKey: c.assetsKey,
      explain: c.explain(),
      statusText: document.querySelector('#job-status').textContent,
    };
  });

  const resourcesBeforeClaim = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((e) => e.name));

  // ---- 领取阶段：页面内点击并取高精度时间戳 ----
  await page.evaluate(() => window.__startSample());
  const t0Wall = Date.now();
  const t0 = await page.evaluate(() => {
    performance.mark('claim:first-click');
    document.querySelector('#job-claim').click();
    return performance.now();
  });
  // 第一次等待中（或刚入队时）次数说明与领取按钮的可操作性
  await page.waitForFunction(() => {
    const c = window.__SEAT_APP__.jobCenter;
    return c.queueDepth > 0 || c.history.length >= 1;
  });
  const detailsDisabledMidWait = await page.$eval('#job-details', (b) => b.disabled);
  const claimDisabledMidWait = await page.$eval('#job-claim', (b) => b.disabled);
  await page.click('#job-details');
  const explainText = await page.$eval('#job-explain', (el) => el.textContent);

  // 第一份文件生成：等控制器接收记录落账，并确保对应下载事件已派发
  await page.waitForFunction(() => window.__SEAT_APP__.jobCenter.history.length >= 1, null, { timeout: 30000 });
  if (downloads.length < 1) await page.waitForEvent('download');
  const firstEnd = await page.evaluate(() => performance.now());
  const firstWaitMs = Math.round((firstEnd - t0) * 100) / 100;
  const wallFirstMs = Date.now() - t0Wall;

  let secondWaitMs = null;
  let wallSecondMs = null;
  if (doubleClaim) {
    const t1 = await page.evaluate(() => {
      performance.mark('claim:second-click');
      document.querySelector('#job-claim').click();
      return performance.now();
    });
    const t1Wall = Date.now();
    await page.waitForFunction(
      () => window.__SEAT_APP__.jobCenter.history.length >= 2,
      null, { timeout: 30000 },
    );
    if (downloads.length < 2) await page.waitForEvent('download');
    const secondEnd = await page.evaluate(() => performance.now());
    secondWaitMs = Math.round((secondEnd - t1) * 100) / 100;
    wallSecondMs = Date.now() - t1Wall;
  }
  const t2 = await page.evaluate(() => performance.now());
  const samples = await page.evaluate(() => window.__stopSample());
  // 全部完成后的 UI 收敛状态：队列必须归零、无残留“准备中”行、按钮退出忙碌态
  const uiSettled = await page.evaluate(() => ({
    queueDepth: window.__SEAT_APP__.jobCenter.queueDepth,
    pendingRows: document.querySelectorAll('#job-log .is-pending').length,
    claimAriaBusy: document.querySelector('#job-claim').getAttribute('aria-busy'),
    claimText: document.querySelector('#job-claim').textContent,
  }));

  const endState = await page.evaluate(() => {
    const c = window.__SEAT_APP__.jobCenter;
    return {
      balance: c.balance,
      startedCount: c.startedCount,
      receiptCount: c.receiptCount,
      history: c.history.map((r) => ({
        seq: r.seq, variant: r.variant, byteLength: r.byteLength,
        waitMs: r.waitMs, assetsKey: r.assetsKey, requestId: r.requestId,
      })),
      resources: c.snapshotResources(),
      claimMeasures: c.snapshotClaimMeasures(),
      queueDepth: c.queueDepth,
    };
  });
  const resourcesAfterClaim = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((e) => e.name));

  // 主线程任务窗口：[第一次点击, 第二份文件生成]
  const mainThread = await page.evaluate(([start, end]) => {
    const hit = (e) => e.start < end && e.start + e.duration > start;
    const tasks = window.__probe.tasks.filter(hit);
    const frames = window.__probe.frames.filter(hit);
    return {
      maxLongTask: Math.round(Math.max(0, ...tasks.map((e) => e.duration)) * 100) / 100,
      longTaskCount: tasks.length,
      maxLoaf: Math.round(Math.max(0, ...frames.map((e) => e.duration)) * 100) / 100,
      loafCount: frames.length,
    };
  }, [t0, t2]);

  await page.screenshot({ path: path.join(SHOT_DIR, `${tag}.png`) });

  // 落盘两份（或一份）下载
  const files = [];
  for (let i = 0; i < downloads.length; i += 1) {
    const file = path.join(DL_DIR, `${tag}-${i + 1}.txt`);
    await downloads[i].saveAs(file);
    files.push({
      path: file,
      suggested: downloads[i].suggestedFilename(),
      buf: fs.readFileSync(file),
    });
  }

  await context.close();
  return {
    tag, variant, doubleClaim, afterExec, endState, mainThread, samples, files,
    detailsDisabledMidWait, claimDisabledMidWait, explainText,
    resourcesBeforeExec, resourcesBeforeClaim, resourcesAfterClaim,
    firstWaitMs, secondWaitMs, wallFirstMs, wallSecondMs,
    pendingRows: uiSettled.pendingRows,
    claimAriaBusy: uiSettled.claimAriaBusy,
    claimText: uiSettled.claimText,
  };
}

(async () => {
  const server = startServer(8132);
  let browser;
  try {
    await waitReady(server.base);
    browser = await chromium.launch({ args: LAUNCH_ARGS });
    console.log(`同一 Chromium 实例：${browser.version()}；CPU 降速 ${CPU_RATE}x；长任务阈值 ${TASK_LIMIT_MS}ms\n`);

    const rows0 = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/job-0.json'), 'utf8'));
    const rows1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/data/job-1.json'), 'utf8'));
    const expected = {
      0: Buffer.from(`J2:${expectedChecksum(rows0)}\n`, 'utf8'),
      1: Buffer.from(`J2:${expectedChecksum(rows1)}\n`, 'utf8'),
    };
    console.log('Node 侧独立复算期望文件：',
      `v0=${expected[0].toString().trim()}（${expected[0].length}B）`,
      `v1=${expected[1].toString().trim()}（${expected[1].length}B）`);

    // 两组独立初始状态：原始明细连续领取两次、修订明细连续领取两次
    const runA = await runScenario(browser, server.base, 0, true);
    const runB = await runScenario(browser, server.base, 1, true);
    // 只领取一次的独立初始状态
    const runC = await runScenario(browser, server.base, 0, false);

    for (const run of [runA, runB]) {
      const v = run.variant;
      const prefix = `[${run.tag}] `;

      // ---- 账目 ----
      check(prefix + '执行后余额为 8（仅扣 J1、J2 两次）',
        run.afterExec.balance === 8 && run.afterExec.startedCount === 2,
        `余额=${run.afterExec.balance}，实际执行=${run.afterExec.startedCount}`);
      check(prefix + 'J1 失败仍计次、J3 排队取消不计次且均可查',
        run.afterExec.explain.failedJobs.join() === 'J1' &&
        run.afterExec.explain.cancelledJobs.join() === 'J3' &&
        run.afterExec.statusText.includes('J1') && run.afterExec.statusText.includes('J3'),
        run.afterExec.statusText.replace(/\s+/g, ' '));
      check(prefix + '两次领取后接收记录为 2、实际执行为 2、余额仍为 8（领取不扣余额）',
        run.endState.receiptCount === 2 && run.endState.startedCount === 2 && run.endState.balance === 8,
        `接收=${run.endState.receiptCount}，执行=${run.endState.startedCount}，余额=${run.endState.balance}`);
      check(prefix + '全部完成后队列归零、无幻影“准备中”行且领取按钮退出忙碌态',
        run.endState.queueDepth === 0 && run.pendingRows === 0 && run.claimAriaBusy === 'false',
        `queueDepth=${run.endState.queueDepth}，幻影行=${run.pendingRows}，aria-busy=${run.claimAriaBusy}`);

      // ---- 按钮可操作性 ----
      check(prefix + '第一次等待中次数说明按钮未禁用',
        run.detailsDisabledMidWait === false, `disabled=${run.detailsDisabledMidWait}`);
      check(prefix + '第一次等待中领取按钮未禁用（队列承接连点）',
        run.claimDisabledMidWait === false, `disabled=${run.claimDisabledMidWait}`);
      const anyDisabled = run.samples.some((s) => s.detailsDisabled || s.claimDisabled);
      check(prefix + '两次等待全程次数说明与领取按钮均可操作（采样无 disabled）',
        !anyDisabled && run.samples.length > 0,
        `${run.samples.length} 个采样点，disabled 次数=${run.samples.filter((s) => s.detailsDisabled || s.claimDisabled).length}`);
      check(prefix + '等待中点击次数依据展示实际执行 2 与余额 8',
        run.explainText.includes('实际执行 2') && run.explainText.includes('余额 8'),
        run.explainText);

      // ---- 下载内容 ----
      check(prefix + '产出两份下载且建议文件名正确',
        run.files.length === 2 && run.files.every((f) => f.suggested === `J2-job-${v}.txt`),
        run.files.map((f) => f.suggested).join(', '));
      check(prefix + '同一明细两份下载字节一致',
        run.files[0].buf.equals(run.files[1].buf),
        `sha256=${sha256(run.files[0].buf).slice(0, 16)}…`);
      check(prefix + '下载内容等于按该明细独立复算的期望结果',
        run.files[0].buf.equals(expected[v]),
        `实际=${run.files[0].buf.toString().trim()}，期望=${expected[v].toString().trim()}`);
      check(prefix + '每次领取都对应同一份实际选中明细（指纹一致）',
        run.endState.history.every((r) => r.assetsKey === run.afterExec.assetsKey) &&
        run.endState.history.every((r) => r.variant === v),
        run.afterExec.assetsKey);

      // ---- 主线程性能 ----
      check(prefix + `6x 降速下领取窗口主线程最长 LoAF ≤ ${TASK_LIMIT_MS}ms`,
        run.mainThread.maxLoaf <= TASK_LIMIT_MS,
        `最长 LoAF=${run.mainThread.maxLoaf}ms（${run.mainThread.loafCount} 帧）`);
      check(prefix + `6x 降速下领取窗口主线程最长 longtask ≤ ${TASK_LIMIT_MS}ms`,
        run.mainThread.maxLongTask <= TASK_LIMIT_MS,
        `最长 longtask=${run.mainThread.maxLongTask}ms（${run.mainThread.longTaskCount} 个）`);
      const m = run.endState.claimMeasures;
      check(prefix + `显式 measure 证实主线程入队/回包处理均 ≤ ${TASK_LIMIT_MS}ms`,
        m.maxEnqueueMs <= TASK_LIMIT_MS && m.maxFinishMs <= TASK_LIMIT_MS,
        `入队最长=${m.maxEnqueueMs}ms（${m.enqueueDurations.join('/')}），回包落盘最长=${m.maxFinishMs}ms（${m.finishDurations.join('/')}）`);

      // ---- 资源请求 ----
      const claimAdded = run.resourcesAfterClaim.filter((u) => !run.resourcesBeforeClaim.includes(u));
      const jobRelatedAdded = claimAdded.filter((u) => /job-worker\.js|job-\d+\.json/.test(u));
      check(prefix + '领取阶段不新增任何作业相关资源请求（Worker/明细均已就绪）',
        jobRelatedAdded.length === 0, `新增=${jobRelatedAdded.length}`);
      const prepResources = run.endState.resources;
      const workerHits = prepResources.filter((r) => r.name.includes('job-worker.js')).length;
      const jsonHits = prepResources.filter((r) => r.name.includes(`job-${v}.json`)).length;
      check(prefix + '结果准备新增资源为 1 个 Worker 脚本 + 1 份选中明细',
        workerHits === 1 && jsonHits === 1,
        prepResources.map((r) => r.name.split('/').pop()).join(', '));
    }

    // ---- 跨组：下载随输入变化 ----
    check('两组下载内容随明细变化（原始 ≠ 修订，字节不同）',
      !runA.files[0].buf.equals(runB.files[0].buf),
      `v0=${runA.files[0].buf.toString().trim()} vs v1=${runB.files[0].buf.toString().trim()}`);
    check('两组独立初始状态的明细指纹不同',
      runA.afterExec.assetsKey !== runB.afterExec.assetsKey,
      `${runA.afterExec.assetsKey} || ${runB.afterExec.assetsKey}`);

    // ---- 只领取一次 ----
    check('[v0-single] 只领取一次：接收记录 1、余额仍 8、文件与期望一致',
      runC.endState.receiptCount === 1 && runC.endState.balance === 8 &&
      runC.files.length === 1 && runC.files[0].buf.equals(expected[0]),
      `接收=${runC.endState.receiptCount}，余额=${runC.endState.balance}，内容=${runC.files[0]?.buf.toString().trim()}`);
    check('[v0-single] 单次领取主线程最长 LoAF ≤ 75ms 且次数说明可操作',
      runC.mainThread.maxLoaf <= TASK_LIMIT_MS && runC.detailsDisabledMidWait === false,
      `LoAF=${runC.mainThread.maxLoaf}ms`);
    const mc = runC.endState.claimMeasures;
    check('[v0-single] 单次领取主线程入队/回包 measure 均 ≤ 75ms',
      mc.maxEnqueueMs <= TASK_LIMIT_MS && mc.maxFinishMs <= TASK_LIMIT_MS,
      `入队=${mc.maxEnqueueMs}ms，回包落盘=${mc.maxFinishMs}ms`);

    const report = {
      generatedAt: new Date().toISOString(),
      chromium: browser.version(),
      cpuThrottleRate: CPU_RATE,
      taskLimitMs: TASK_LIMIT_MS,
      expectedFiles: {
        0: { content: expected[0].toString(), sha256: sha256(expected[0]) },
        1: { content: expected[1].toString(), sha256: sha256(expected[1]) },
      },
      scenarios: [runA, runB, runC].map((r) => ({
        tag: r.tag,
        variant: r.variant,
        doubleClaim: r.doubleClaim,
        accounts: {
          balanceAfterExec: r.afterExec.balance,
          startedCount: r.afterExec.startedCount,
          receiptCount: r.endState.receiptCount,
          balanceFinal: r.endState.balance,
        },
        waits: {
          firstWaitPerfMs: r.firstWaitMs,
          secondWaitPerfMs: r.secondWaitMs,
          firstWaitWallMs: r.wallFirstMs,
          secondWaitWallMs: r.wallSecondMs,
          workerPrepareMs: r.endState.history.map((h) => h.waitMs),
        },
        mainThread: r.mainThread,
        claimMeasures: r.endState.claimMeasures,
        resourcesForPreparation: r.endState.resources,
        claimAddedJobResources: r.resourcesAfterClaim
          .filter((u) => !r.resourcesBeforeClaim.includes(u))
          .filter((u) => /job-worker\.js|job-\d+\.json/.test(u)),
        buttonSamples: r.samples.length,
        anyDisabledDuringWaits: r.samples.some((s) => s.detailsDisabled || s.claimDisabled),
        downloads: r.files.map((f) => ({
          suggested: f.suggested,
          byteLength: f.buf.length,
          sha256: sha256(f.buf),
          content: f.buf.toString(),
        })),
      })),
      checks: results,
    };
    fs.writeFileSync(path.join(__dirname, 'job-report.json'), JSON.stringify(report, null, 2));

    const failed = results.filter((r) => !r.ok);
    console.log(`\n合计 ${results.length} 项：通过 ${results.length - failed.length}，失败 ${failed.length}`);
    console.log('报告：tests/job-report.json，下载产物：tests/downloads/，截图：tests/job-screenshots/');
    process.exitCode = failed.length ? 1 : 0;
  } catch (err) {
    console.error('测试执行异常：', err);
    process.exitCode = 2;
  } finally {
    server.child.kill('SIGTERM');
    if (browser) await browser.close();
  }
})();
