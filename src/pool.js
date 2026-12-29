import { getDecoder, preferWorker } from './compression/index.js';
import create from './worker/create.js';

const defaultPoolSize = typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || 2) : 2;

/**
 * @module pool
 */

const finalizationRegistry = new FinalizationRegistry((worker) => {
  worker.terminate();
});

/**
 * Wrapper for a worker that can submit jobs to the worker and receive responses.
 */
class WorkerWrapper {
  /**
   * @param {Worker} worker the worker to wrap
   */
  constructor(worker) {
    /** @type {Worker} */
    this.worker = worker;
    this.jobIdCounter = 0;
    this.jobs = new Map();
    /** @type {Error|null} */
    this.failure = null;
    this.worker.addEventListener('message', (e) => this._onWorkerMessage(e));
    this.worker.addEventListener('error', (e) => {
      this.terminate(new Error(e.message || 'The decoder worker failed.'));
    });
    this.worker.addEventListener('messageerror', () => {
      this.terminate(new Error('Could not deserialize the decoder worker response.'));
    });
  }

  /**
   * Get a new job id
   * @returns {Number} the new job id
   */
  newJobId() {
    return this.jobIdCounter++;
  }

  /**
   * Get the number of jobs currently running
   * @returns {Number} the number of jobs currently running
   */
  getJobCount() {
    return this.jobs.size;
  }

  /** @param {MessageEvent} e */
  _onWorkerMessage(e) {
    const { jobId, error, ...result } = e.data;
    const job = this.jobs.get(jobId);
    if (!job) {
      return;
    }
    this.jobs.delete(jobId);

    if (error !== undefined) {
      job.reject(new Error(error));
    } else {
      job.resolve(result);
    }
  }

  /**
   * Submit a job to the worker
   * @param {Record<string, unknown>} message the message to send to the worker. A "jobId" property will be added to this object.
   * @param {Array<Transferable>} [transferables] an optional array of transferable objects to transfer to the worker.
   * @returns {Promise<{decoded: ArrayBuffer}>} a promise that gets resolved/rejected when a message with the same jobId is
   * received from the worker.
   */
  submitJob(message, transferables) {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    const jobId = this.newJobId();
    return new Promise((resolve, reject) => {
      this.jobs.set(jobId, { resolve, reject });
      try {
        if (transferables) {
          this.worker.postMessage({ ...message, jobId }, transferables);
        } else {
          this.worker.postMessage({ ...message, jobId });
        }
      } catch (error) {
        this.jobs.delete(jobId);
        reject(error);
      }
    });
  }

  /** @param {Error} error */
  terminate(error = new Error('The decoder pool was destroyed.')) {
    if (this.failure) {
      return;
    }
    this.failure = error;
    this.jobs.forEach((job) => job.reject(error));
    this.jobs.clear();
    finalizationRegistry.unregister(this);
    this.worker.terminate();
  }
}

/**
 * Pool for workers to decode chunks of the images.
 */
class Pool {
  /**
   * @constructor
   * @param {Number} [size] The size of the pool. Defaults to the number of CPUs
   *                      available. When this parameter is `null` or 0, then the
   *                      decoding will be done in the main thread.
   * @param {function(): Worker} [createWorker] A function that creates the decoder worker.
   * Defaults to a worker with all decoders that ship with geotiff.js. The `createWorker()`
   * function is expected to return a `Worker` compatible with Web Workers. For code that
   * runs in Node, [web-worker](https://www.npmjs.com/package/web-worker) is a good choice.
   *
   * A worker that uses a custom lzw decoder would look like this `my-custom-worker.js` file:
   * ```js
   * import { addDecoder, getDecoder } from 'geotiff';
   * addDecoder(5, () => import ('./my-custom-lzw').then((m) => m.default));
   * self.addEventListener('message', async (e) => {
   *   const { jobId, compression, decoderParameters, buffer } = e.data;
   *   try {
   *     const decoder = await getDecoder(compression, decoderParameters);
   *     const decoded = await decoder.decode(buffer);
   *     self.postMessage({ decoded, jobId }, [decoded]);
   *   } catch (error) {
   *     self.postMessage({ error: String(error), jobId });
   *   }
   * });
   * ```
   * The way the above code is built into a worker by the `createWorker()` function
   * depends on the used bundler. For most bundlers, something like this will work:
   * ```js
   * function createWorker() {
   *   return new Worker(new URL('./my-custom-worker.js', import.meta.url));
   * }
   * ```
   */
  constructor(size = defaultPoolSize, createWorker = create) {
    this.workerWrappers = null;
    if (size) {
      this.workerWrappers = (async () => {
        const workerWrappers = [];
        try {
          for (let i = 0; i < size; i++) {
            const worker = createWorker();
            const wrapper = new WorkerWrapper(worker);
            workerWrappers.push(wrapper);
            finalizationRegistry.register(wrapper, worker, wrapper);
          }
          return workerWrappers;
        } catch (error) {
          workerWrappers.forEach((wrapper) => wrapper.terminate());
          throw error;
        }
      })();
      // A factory can fail before the caller starts decoding. Keep the original
      // rejection available to decode() and destroy() without an unhandled rejection.
      this.workerWrappers.catch(() => {});
    }
  }

  /**
   * @param {number} compression
   * @param {import('./compression/basedecoder.js').BaseDecoderParameters} decoderParameters
   * @returns {import('./geotiff.js').DecoderWorker}
   */
  bindParameters(compression, decoderParameters) {
    return {
      decode: async (buffer) => {
        if (preferWorker(compression) && this.workerWrappers) {
          const workers = await this.workerWrappers;
          // Failed workers cannot accept jobs; keep using the remaining workers.
          const available = workers.filter((worker) => !worker.failure);
          // If all workers failed, submitJob rejects with the original error.
          const workerWrapper = (available.length ? available : workers).reduce((a, b) => {
            return a.getJobCount() < b.getJobCount() ? a : b;
          });
          const { decoded } = await workerWrapper.submitJob({ compression, decoderParameters, buffer }, [buffer]);
          return decoded;
        } else {
          const decoder = await getDecoder(compression, decoderParameters);
          return decoder.decode(buffer);
        }
      },
    };
  }

  async destroy() {
    const workers = this.workerWrappers;
    this.workerWrappers = null;
    if (workers) {
      (await workers).forEach((worker) => {
        worker.terminate();
      });
    }
  }
}

export default Pool;
