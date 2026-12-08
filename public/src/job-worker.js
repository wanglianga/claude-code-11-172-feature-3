// 结果准备 Worker：把附件原始实现里阻塞主线程的 prepare() 重计算
// （2400 行 × 8192 列，约 2000 万次取模）整体移出主线程。
// 主线程只负责发消息、收结果与触发下载，因此即使开启 6 倍 CPU 降速，
// 领取等待期间主线程最长任务仍保持在毫秒级。
//
// 结果对同一输入必须确定且可复现：同一明细领取两次，产物字节一致，
// 因此这里保持与附件 prepare 完全相同的运算，只是换了执行线程。
function prepare(rows) {
  let sum = 0;
  for (const n of rows) {
    for (let col = 0; col < 8192; col += 1) sum += (n + col) % 997;
  }
  return sum % 100003;
}

// 把计算结果按固定模板序列化为最终下载字节。
// 放 Worker 内生成，主线程拿到的就是可直接落盘的 Uint8Array，
// 避免主线程再做字符串拼接/编码等可被计入长任务的工作。
function buildFile({ jobId, variant, rows }) {
  const checksum = prepare(rows);
  const content = `${jobId}:${checksum}\n`;
  return new TextEncoder().encode(content);
}

self.onmessage = (event) => {
  const { requestId, payload } = event.data;
  try {
    const bytes = buildFile(payload);
    // transfer 回主线程，零拷贝；失败信息也走消息通道，不抛回主线程
    self.postMessage({ requestId, ok: true, bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ requestId, ok: false, error: String(error && error.message || error) });
  }
};
