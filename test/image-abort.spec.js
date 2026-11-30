/* eslint-disable no-unused-expressions */
import { expect } from 'chai';
import AbortController from 'node-abort-controller';

import { fromArrayBuffer, GeoTIFF, MultiGeoTIFF, writeArrayBuffer } from '../dist-module/geotiff.js';
import { BlockedSource } from '../dist-module/source/blockedsource.js';
import { AbortError, wait } from '../dist-module/utils.js';

async function fixture({ blocked = false, pauseUnsignalled = false } = {}) {
  const bytes = writeArrayBuffer([7], { width: 1, height: 1 });
  const tiff = await fromArrayBuffer(bytes);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let resume;
  const resumed = new Promise((resolve) => {
    resume = resolve;
  });
  let cancelled = false;
  let requests = 0;

  const read = async ({ offset, length }, signal) => {
    requests++;
    if (requests === 1) {
      entered(signal);
      if (signal) {
        await new Promise((resolve, reject) => {
          const abort = () => {
            cancelled = true;
            reject(blocked
              ? new DOMException('Request was aborted', 'AbortError')
              : new AbortError('Request was aborted'));
          };
          if (signal.aborted) {
            abort();
          } else {
            signal.addEventListener('abort', abort, { once: true });
          }
        });
      } else if (pauseUnsignalled) {
        await resumed;
      }
    }
    return { offset, data: bytes.slice(offset, offset + length) };
  };
  const source = blocked
    ? new BlockedSource({ fileSize: bytes.byteLength, fetchSlice: read }, { blockSize: 1024 })
    : {
      fetch: async (slices, signal) => Promise.all(
        slices.map(async (slice) => (await read(slice, signal)).data),
      ),
    };
  return {
    tiff: new GeoTIFF(source, tiff.littleEndian, tiff.bigTiff, tiff.firstIFDOffset),
    started,
    resume,
    wasCancelled: () => cancelled,
    requests: () => requests,
  };
}

describe('getImage abort signals', () => {
  it('passes cancellation to directory reads and permits retries', async () => {
    const { tiff, started, wasCancelled, requests } = await fixture();
    const controller = new AbortController();
    const image = tiff.getImage(0, controller.signal);
    const result = image.catch((error) => error);
    const signal = await started;
    controller.abort();

    expect(signal).to.equal(controller.signal);
    const error = await result;
    expect(error).to.be.instanceOf(AbortError);
    expect(wasCancelled()).to.be.true;

    expect((await tiff.getImage()).getWidth()).to.equal(1);
    expect((await tiff.getImage()).getWidth()).to.equal(1);
    expect(requests()).to.equal(2);
  });

  it('does not cancel an independent reader waiting for the same block', async () => {
    const { tiff, started } = await fixture({ blocked: true });
    const controller = new AbortController();
    const result = tiff.getImage(0, controller.signal).catch((error) => error);
    await started;
    const image = tiff.getImage();
    controller.abort();

    const error = await result;
    expect(error).to.be.instanceOf(AbortError);
    expect((await image).getWidth()).to.equal(1);
  });

  it('passes cancellation through to a multi-file image lookup', async () => {
    const { tiff, started } = await fixture();
    const multi = new MultiGeoTIFF(tiff, []);
    const controller = new AbortController();
    const result = multi.getImage(0, controller.signal).catch((error) => error);
    const signal = await started;
    controller.abort();

    expect(signal).to.equal(controller.signal);
    expect(await result).to.be.instanceOf(AbortError);
    expect((await multi.getImage()).getWidth()).to.equal(1);
  });

  it('can stop waiting without aborting a directory read that was already shared', async () => {
    const { tiff, started, resume, requests } = await fixture({ pauseUnsignalled: true });
    const first = tiff.getImage();
    await started;
    const controller = new AbortController();
    const result = tiff.getImage(0, controller.signal).catch((error) => error);
    controller.abort();

    try {
      const error = await Promise.race([result, wait()]);
      expect(error).to.be.instanceOf(AbortError);
    } finally {
      resume();
    }
    expect((await first).getWidth()).to.equal(1);
    expect(requests()).to.equal(1);
  });

  it('does not start reads for a pre-aborted caller', async () => {
    const { tiff, requests } = await fixture();
    const controller = new AbortController();
    controller.abort();

    const error = await tiff.getImage(0, controller.signal).catch((failure) => failure);
    expect(error).to.be.instanceOf(AbortError);
    expect(requests()).to.equal(0);
  });
});
