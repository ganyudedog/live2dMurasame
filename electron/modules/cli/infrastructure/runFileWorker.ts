import { Worker } from 'node:worker_threads';
import type { FileWorkerRequest } from './fileWorker.js';

export function runFileWorker<T>(request: FileWorkerRequest, signal?: AbortSignal, timeoutMs = 30000): Promise<T> {
  signal?.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    // Vitest runs the TS sources on Node with native type stripping; packaged Electron runs JS.
    const source = import.meta.url.endsWith('.ts');
    const entry = new URL(source ? './fileWorker.ts' : './fileWorker.js', import.meta.url);
    const state = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(entry, { workerData: { request, state }, ...(source ? { execArgv: [] } : {}) });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    };
    const stop = () => {
      cleanup();
      reject(signal?.reason ?? Error('文件检索超时，请缩小目录范围'));
      // Never terminate the thread while it owns a live rg process.
      if (Atomics.exchange(state, 0, 2) === 1) worker.postMessage('cancel');
      else void worker.terminate();
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    worker.once('message', value => { cleanup(); resolve(value); });
    worker.once('error', error => { cleanup(); reject(error); });
    worker.once('exit', () => { cleanup(); reject(Error('文件处理进程未返回结果')); });
  });
}
