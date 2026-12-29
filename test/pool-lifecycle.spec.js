import { expect } from 'chai';
import { deflate } from 'pako';
import Pool from '../src/pool.js';

const parameters = {
  tileWidth: 3,
  tileHeight: 1,
  planarConfiguration: 1,
  bitsPerSample: [8],
  predictor: 1,
};

class TestWorker extends EventTarget {
  constructor() {
    super();
    this.messages = [];
    this.terminations = 0;
    this.postError = null;
  }

  postMessage(message) {
    if (this.postError) {
      throw this.postError;
    }
    this.messages.push(message);
  }

  terminate() {
    this.terminations++;
  }

  fail(message) {
    this.dispatchEvent(Object.assign(new Event('error'), { message }));
  }

  reply(jobId, decoded) {
    this.dispatchEvent(new MessageEvent('message', { data: { jobId, decoded } }));
  }

  replyError(jobId, error) {
    this.dispatchEvent(new MessageEvent('message', { data: { jobId, error } }));
  }
}

function startDecode(pool, decoded = [1, 2, 3]) {
  return pool.bindParameters(8, parameters).decode(deflate(new Uint8Array(decoded)).buffer);
}

describe('Pool worker lifecycle', () => {
  it('rejects all outstanding jobs on a worker error and rejects later requests', async () => {
    const worker = new TestWorker();
    const pool = new Pool(1, () => worker);
    try {
      const results = Promise.allSettled([startDecode(pool), startDecode(pool)]);
      await Promise.resolve();
      expect(worker.messages).to.have.length(2);
      worker.fail('decoder worker failed');
      const settled = await results;
      expect(settled.map((r) => r.status)).to.eql(['rejected', 'rejected']);
      expect(settled.map((r) => r.reason.message)).to.eql(['decoder worker failed', 'decoder worker failed']);
      const later = await Promise.allSettled([startDecode(pool)]);
      expect(later[0].status).to.equal('rejected');
      expect(worker.messages).to.have.length(2);
      expect(worker.terminations).to.equal(1);
    } finally {
      await pool.destroy();
    }
    expect(worker.terminations).to.equal(1);
  });

  it('rejects decoder errors even when the message is empty and keeps the worker usable', async () => {
    const worker = new TestWorker();
    const pool = new Pool(1, () => worker);
    try {
      const results = Promise.allSettled([startDecode(pool), startDecode(pool), startDecode(pool)]);
      await Promise.resolve();
      expect(worker.messages).to.have.length(3);
      worker.replyError(worker.messages[0].jobId, '');
      worker.replyError(worker.messages[1].jobId, 'decode failed');
      worker.reply(worker.messages[2].jobId, new Uint8Array([1, 2, 3]).buffer);
      const [empty, nonempty, successful] = await results;
      expect(empty.status).to.equal('rejected');
      expect(empty.reason).to.be.instanceOf(Error);
      expect(empty.reason.message).to.equal('');
      expect(nonempty.status).to.equal('rejected');
      expect(nonempty.reason).to.be.instanceOf(Error);
      expect(nonempty.reason.message).to.equal('decode failed');
      expect(successful.status).to.equal('fulfilled');
      expect(new Uint8Array(successful.value)).to.eql(new Uint8Array([1, 2, 3]));
      const [wrapper] = await pool.workerWrappers;
      expect(wrapper.getJobCount()).to.equal(0);
      expect(worker.terminations).to.equal(0);
      const next = startDecode(pool);
      await Promise.resolve();
      worker.reply(worker.messages[3].jobId, new Uint8Array([1, 2, 3]).buffer);
      expect(new Uint8Array(await next)).to.eql(new Uint8Array([1, 2, 3]));
    } finally {
      await pool.destroy();
    }
  });

  it('uses another healthy worker after a failure', async () => {
    const workers = [new TestWorker(), new TestWorker()];
    let index = 0;
    const pool = new Pool(2, () => workers[index++]);
    try {
      workers[1].fail('worker failed before any job');
      const result = startDecode(pool);
      await Promise.resolve();
      expect(workers[1].messages).to.have.length(0);
      expect(workers[0].messages).to.have.length(1);
      workers[0].reply(workers[0].messages[0].jobId, new Uint8Array([1, 2, 3]).buffer);
      expect(new Uint8Array(await result)).to.eql(new Uint8Array([1, 2, 3]));
    } finally {
      await pool.destroy();
    }
  });

  it('ignores stale responses and rejects jobs on message deserialization failure', async () => {
    const worker = new TestWorker();
    const pool = new Pool(1, () => worker);
    try {
      const result = startDecode(pool);
      await Promise.resolve();
      const { jobId } = worker.messages[0];
      worker.reply(jobId + 1, new ArrayBuffer(0));
      worker.reply(jobId, new Uint8Array([1, 2, 3]).buffer);
      // A duplicate or late response must not affect another job.
      worker.reply(jobId, new ArrayBuffer(0));
      expect(new Uint8Array(await result)).to.eql(new Uint8Array([1, 2, 3]));
      const failed = Promise.allSettled([startDecode(pool)]);
      await Promise.resolve();
      worker.dispatchEvent(new Event('messageerror'));
      expect((await failed)[0].status).to.equal('rejected');
    } finally {
      await pool.destroy();
    }
  });

  it('decodes real compressed data with the default worker pool', async () => {
    const pool = new Pool(1);
    try {
      expect(new Uint8Array(await startDecode(pool))).to.eql(new Uint8Array([1, 2, 3]));
    } finally {
      await pool.destroy();
    }
  });

  it('rejects outstanding jobs during destroy and preserves main-thread decoding afterward', async () => {
    const worker = new TestWorker();
    const pool = new Pool(1, () => worker);
    const results = Promise.allSettled([startDecode(pool), startDecode(pool)]);
    await Promise.resolve();
    expect(worker.messages).to.have.length(2);
    await Promise.all([pool.destroy(), pool.destroy()]);
    const settled = await results;
    expect(settled.map((r) => r.status)).to.eql(['rejected', 'rejected']);
    expect(worker.terminations).to.equal(1);
    expect(new Uint8Array(await startDecode(pool))).to.eql(new Uint8Array([1, 2, 3]));
  });

  it('does not retain an entry for a synchronous postMessage failure', async () => {
    const worker = new TestWorker();
    const pool = new Pool(1, () => worker);
    try {
      worker.postError = new Error('cannot serialize');
      const result = await Promise.allSettled([startDecode(pool)]);
      expect(result[0].status).to.equal('rejected');
      expect(result[0].reason.message).to.equal('cannot serialize');
      const [wrapper] = await pool.workerWrappers;
      expect(wrapper.getJobCount()).to.equal(0);
      worker.postError = null;
      const next = startDecode(pool);
      await Promise.resolve();
      worker.reply(worker.messages[0].jobId, new Uint8Array([1, 2, 3]).buffer);
      expect(new Uint8Array(await next)).to.eql(new Uint8Array([1, 2, 3]));
    } finally {
      await pool.destroy();
    }
  });

  it('terminates workers already created if a later factory call throws', async () => {
    const worker = new TestWorker();
    let calls = 0;
    const pool = new Pool(2, () => {
      if (calls++ === 0) {
        return worker;
      }
      throw new Error('factory failed');
    });
    const results = await Promise.allSettled([startDecode(pool)]);
    expect(results[0].status).to.equal('rejected');
    expect(results[0].reason.message).to.equal('factory failed');
    expect(worker.terminations).to.equal(1);
    await pool.destroy().catch(() => {});
  });
});
