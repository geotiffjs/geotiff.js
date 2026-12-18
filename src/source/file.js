import fs from 'fs';
import { promisify } from 'util';
import { BaseSource } from './basesource.js';

const statAsync = promisify(fs.fstat);

/**
 * @param {number} fd
 * @returns {Promise<void>}
 */
function closeAsync(fd) {
  return new Promise((resolve, reject) => {
    fs.close(fd, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

/**
 * @param {string} path
 * @param {string} flags
 * @param {number|undefined} mode
 * @returns {Promise<number>}
 */
function openAsync(path, flags, mode = undefined) {
  return new Promise((resolve, reject) => {
    fs.open(path, flags, mode, (err, fd) => {
      if (err) {
        reject(err);
      } else {
        resolve(fd);
      }
    });
  });
}

/**
 * @param {number} fd
 * @param {Uint8Array} buffer
 * @param {number} offset
 * @param {number} length
 * @param {number} position
 * @returns {Promise<{bytesRead: number, buffer: Uint8Array}>}
 */
function readAsync(fd, buffer, offset, length, position) {
  return new Promise((resolve, reject) => {
    fs.read(fd, buffer, offset, length, position, (err, bytesRead, outBuffer) => {
      if (err) {
        reject(err);
      } else {
        resolve({ bytesRead, buffer: outBuffer });
      }
    });
  });
}

class FileSource extends BaseSource {
  /**
   * @param {string} path
   */
  constructor(path) {
    super();
    this.path = path;
    this.openRequest = openAsync(path, 'r');
    /** @type {number|null} */
    this._fileSize = null;
  }

  get fileSize() {
    return this._fileSize;
  }

  /**
   * @param {import('./basesource.js').Slice} slice
   * @param {AbortSignal} [_signal] not implemented
   * @returns {Promise<import('./basesource.js').SliceWithData>}
   */
  async fetchSlice(slice, _signal) {
    // TODO: use `signal`
    const fd = await this.openRequest;
    if (this._fileSize === null) {
      this._fileSize = (await statAsync(fd)).size;
    }
    const length = Math.min(slice.length, Math.max(0, this._fileSize - slice.offset));
    const { bytesRead, buffer } = await readAsync(
      fd,
      new Uint8Array(length),
      0,
      length,
      slice.offset,
    );
    return {
      data: bytesRead === buffer.byteLength ? buffer.buffer : buffer.buffer.slice(0, bytesRead),
      offset: slice.offset,
      length: bytesRead,
    };
  }

  async close() {
    const fd = await this.openRequest;
    await closeAsync(fd);
  }
}

/** @param {string} path */
export function makeFileSource(path) {
  return new FileSource(path);
}
