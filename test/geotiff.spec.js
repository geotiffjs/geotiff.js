/* eslint-disable no-unused-expressions */
import { expect } from 'chai';
import isNode from 'detect-node';
import finalhandler from 'finalhandler';
import http from 'http';
import AbortController from 'node-abort-controller';
import { dirname } from 'path';
import serveStatic from 'serve-static';
import { fileURLToPath } from 'url';

import DataSlice from '../dist-module/dataslice.js';
import DataView64 from '../dist-module/dataview64.js';
import { fromArrayBuffer, fromUrls, GeoTIFF, Pool, writeArrayBuffer } from '../dist-module/geotiff.js';
import { BlockedSource } from '../dist-module/source/blockedsource.js';
import { makeFileSource } from '../dist-module/source/file.js';
import { makeFetchSource, makeHttpSource } from '../dist-module/source/remote.js';
import { chunk, range, toArray, toArrayRecursively } from '../dist-module/utils.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Set up a node server to make tiffs available at localhost:3000/data, and a worker pool
let server = null;
let pool = null;
before(async () => {
  const serve = serveStatic(__dirname);
  server = http.createServer((req, res) => {
    serve(req, res, finalhandler(req, res));
  });
  server.listen(3000);
  pool = new Pool();
});

after(async () => {
  server.close();
  pool.destroy();
});

function createSource(filename) {
  if (isNode) {
    return makeFileSource(`test/data/${filename}`);
  }
  return makeFetchSource(`test/data/${filename}`);
}

async function performTiffTests(tiff, width, height, sampleCount, type) {
  const image = await tiff.getImage();
  expect(image).to.be.ok;
  expect(image.getWidth()).to.equal(width);
  expect(image.getHeight()).to.equal(height);
  expect(image.getSamplesPerPixel()).to.equal(sampleCount);
  expect(image.getGeoKeys().GeographicTypeGeoKey).to.equal(4326);
  expect(image.getGeoKeys().GeogAngularUnitsGeoKey).to.equal(9102);

  const allData = await image.readRasters({ window: [200, 200, 210, 210] });
  const brData = await image.readRasters({ window: [width - 10, height - 10, width, height] });
  const data = await image.readRasters({ window: [200, 200, 210, 210], samples: [5] });

  // Zero check: make sure that we actually read data
  const zeros = data[0].slice().fill(0);
  expect(data[0]).to.not.deep.equal(zeros);

  expect(allData).to.have.length(sampleCount);
  expect(allData[0]).to.be.an.instanceof(type);
  expect(brData).to.have.length(sampleCount);
  expect(brData[0]).to.be.an.instanceof(type);
  expect(data[0]).to.deep.equal(allData[5]);
}

async function performRGBTest(tiff, options, comparisonRaster, maxDiff) {
  const image = await tiff.getImage();
  const rgbRaster = await image.readRGB(options);
  const comp = await comparisonRaster;

  expect(rgbRaster).to.have.lengthOf(comp.length);
  const diff = new Float32Array(rgbRaster);
  for (let i = 0; i < rgbRaster.length; ++i) {
    diff[i] = Math.abs(comp[i] - rgbRaster[i]);
  }
  expect(Math.max.apply(null, diff)).to.be.at.most(maxDiff);
}

function normalize(input) {
  return JSON.stringify(toArrayRecursively(input));
}

function generateTestDataArray(min, max, length, onlyWholeNumbers) {
  const data = [];

  for (let i = 0; i < length; i++) {
    let randomValue = (Math.random() * (max - min + 1)) + min;
    if (onlyWholeNumbers) {
      randomValue = Math.floor(randomValue);
    }
    data.push(randomValue);
  }

  return data;
}

function getMockMetaData(height, width) {
  return {
    ImageWidth: width, // only necessary if values aren't multi-dimensional
    ImageLength: height, // only necessary if values aren't multi-dimensional
    BitsPerSample: [8],
    Compression: 1, // no compression
    PhotometricInterpretation: 2,
    StripOffsets: [1054],
    SamplesPerPixel: 1,
    RowsPerStrip: [height],
    StripByteCounts: [width * height],
    PlanarConfiguration: 1,
    SampleFormat: [1],
    ModelPixelScale: [0.031355, 0.031355, 0],
    ModelTiepoint: [0, 0, 0, 11.331755000000001, 46.268645, 0],
    GeoKeyDirectory: [1, 1, 0, 5, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326, 2049, 34737, 7, 0, 2054, 0, 1, 9102],
    GeoAsciiParams: 'WGS 84',
    GTModelTypeGeoKey: 2,
    GTRasterTypeGeoKey: 1,
    GeographicTypeGeoKey: 4326,
    GeogCitationGeoKey: 'WGS 84',
    GDAL_NODATA: '0',
  };
}

describe('writeTypedArrays', () => {
  const dataLength = 512 * 512 * 4;
  // configured in src/geotiffwriter.js
  // TODO: maybe export this from there? or make it configurable/accessible?
  const numBytesInIfd = 1000;

  const variousDataTypeExamples = [
    generateTestDataArray(0, 255, dataLength, true),
    new Uint8Array(generateTestDataArray(0, 255, dataLength, true)),
    new Uint16Array(generateTestDataArray(0, 65535, dataLength, true)),
    new Uint32Array(generateTestDataArray(0, 4294967295, dataLength, true)),
    new Float32Array(generateTestDataArray(-3.4e+38, 3.4e+38, dataLength, false)),
    new Float64Array(generateTestDataArray(Number.MIN_VALUE, Number.MAX_VALUE, dataLength, false)),
  ];

  const height = Math.sqrt(dataLength);
  const width = Math.sqrt(dataLength);

  for (let s = 0; s < variousDataTypeExamples.length; ++s) {
    const originalValues = variousDataTypeExamples[s];
    const dataType = originalValues.constructor.name;

    it(`should write ${dataType}`, async () => {
      const metadata = {
        height,
        width,
      };

      const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
      // geotiff binary size should match bitsPerSample * samplesPerPixel * numPixels + overhead
      // non-Typed Array defaults to Float64Array (8 bytes per element)
      const expectedSizeInBytes = ((originalValues.BYTES_PER_ELEMENT || 8) * dataLength) + numBytesInIfd;
      expect(newGeoTiffAsBinaryData.byteLength).to.be.equal(expectedSizeInBytes);
      const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
      const image = await newGeoTiff.getImage();
      const newValues = await image.readRasters();
      const valueArray = toArrayRecursively(newValues)[0];
      const originalValueArray = Array.from(originalValues);
      expect(valueArray).to.be.deep.equal(originalValueArray);
    });

    it(`should write ${dataType} with multiple samples`, async () => {
      const interleavedValues = new originalValues.constructor(originalValues.length * 2);
      for (let i = 0; i < originalValues.length; ++i) {
        interleavedValues[i * 2] = originalValues[i];
        interleavedValues[(i * 2) + 1] = originalValues[i];
      }
      const metadata = {
        height,
        width,
        SamplesPerPixel: 2,
      };
      const newGeoTiffAsBinaryData = await writeArrayBuffer(interleavedValues, metadata);

      const expectedSizeInBytes = ((interleavedValues.BYTES_PER_ELEMENT || 8) * interleavedValues.length) + numBytesInIfd;
      expect(newGeoTiffAsBinaryData.byteLength).to.be.equal(expectedSizeInBytes);

      const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
      const image = await newGeoTiff.getImage();
      const newValues = await image.readRasters({ interleave: true });

      const valueArray = toArrayRecursively(newValues);
      expect(valueArray).to.be.deep.equal(Array.from(interleavedValues));
    // It's usually not necessary, but doubling the timeout just in case CI decides to take 300% longer
    // see https://github.com/geotiffjs/geotiff.js/pull/509#discussion_r2761241544
    }).timeout(4000);
  }
});

describe('GeoTIFF - external overviews', () => {
  it('Can load', async () => {
    const tiff = await fromUrls(
      'http://localhost:3000/data/overviews_external.tiff',
      ['http://localhost:3000/data/overviews_external.tiff.ovr'],
    );
    const count = await tiff.getImageCount();
    expect(count).to.equal(5);

    const image1 = await tiff.getImage(0);
    expect(image1.getWidth()).to.equal(539);
    const image2 = await tiff.getImage(1);
    expect(image2.getWidth()).to.equal(270);
    const image3 = await tiff.getImage(2);
    expect(image3.getWidth()).to.equal(135);
    const image4 = await tiff.getImage(3);
    expect(image4.getWidth()).to.equal(68);
    const image5 = await tiff.getImage(4);
    expect(image5.getWidth()).to.equal(34);
  });
});

describe('GeoTIFF', () => {
  it('geotiff.js module available', () => {
    expect(GeoTIFF).to.be.ok;
  });

  it('should work on stripped tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should close the GeoTIFF without errors', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
    expect(await tiff.close()).to.be.undefined;
  });

  it('should work on tiled tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('tiled.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on band interleaved tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('interleave.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  // TODO: currently only the interleave.tiff is used, make own
  it('should work on band interleaved tiled tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('interleave.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on LZW compressed images', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('lzw.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on deflate compressed images', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('deflate.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on deflate compressed images with predictor', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('deflate_predictor.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on deflate compressed images with predictor and big strips', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('deflate_predictor_big_strips.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on tiled deflate compressed images with predictor', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('deflate_predictor_tiled.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on band interleaved, lzw compressed, and tiled tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('tiledplanarlzw.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on Int32 tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('int32.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Int32Array);
  });

  it('should work on UInt32 tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('uint32.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint32Array);
  });

  it('should work on Float32 tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float32.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float32Array);
  });

  it('should work on Float64 tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float64.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float64Array);
  });

  it('should work on Float64 and lzw compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float64lzw.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float64Array);
  }).timeout(4000);

  it('should work on packbit compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('packbits.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work with BigTIFFs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('bigtiff.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should read the big-endian Sentinel-2 mosaic regression fixture', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('sentinel2-quarterly-mosaic-big-endian.tiff'));
    const image = await tiff.getImage();

    expect(image.getWidth()).to.equal(1130);
    expect(image.getHeight()).to.equal(1250);
    expect(image.getSamplesPerPixel()).to.equal(3);
    expect(image.fileDirectory.deferredArrays.has(279)).to.be.true; // StripByteCounts

    const stripByteCounts = await image.fileDirectory.loadValue('StripByteCounts');
    expect(stripByteCounts).to.be.an.instanceof(Uint32Array);
    expect(stripByteCounts).to.have.lengthOf(157);
    expect(Array.from(stripByteCounts.slice(0, 3))).to.deep.equal([23020, 22769, 22699]);

    const rasters = await image.readRasters({ window: [100, 100, 101, 101] });
    expect(rasters).to.have.lengthOf(3);
    expect(rasters[0]).to.be.an.instanceof(Uint8Array);
    expect(rasters.map((raster) => raster[0])).to.deep.equal([84, 78, 53]);
  });

  it('should work with NASAs LZW compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('nasa_raster.tiff'));
    const image = await tiff.getImage();
    await image.readRasters();
  });

  it('should work on LERC compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('lerc.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on band interleaved LERC compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('lerc_interleave.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on LERC deflate compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('lerc_deflate.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on LERC Zstandard compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('lerc_zstd.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on Zstandard compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('zstd.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Uint16Array);
  });

  it('should work on Float32 and LERC compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float32lerc.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float32Array);
  });

  it('should work on Float32 and band interleaved LERC compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float32lerc_interleave.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float32Array);
  });

  it('should work on Float32 and LERC deflate compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float32lerc_deflate.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float32Array);
  });

  it('should work on Float32 and LERC Zstandard compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float32lerc_zstd.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float32Array);
  });

  it('should work on Float32 and Zstandard compressed tiffs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('float32zstd.tiff'));
    await performTiffTests(tiff, 539, 448, 15, Float32Array);
  });

  it('should work with worker pool', async () => {
    const testPool = new Pool();
    try {
      const tiff = await GeoTIFF.fromSource(createSource('nasa_raster.tiff'));
      const image = await tiff.getImage();
      await image.readRasters({ pool: testPool });
    } finally {
      testPool.destroy();
    }
  });

  it('should work with LZW compressed tiffs that have an EOI Code after a CLEAR code', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('lzw_clear_eoi/lzw.tiff'));
    const image = await tiff.getImage();
    await image.readRasters();
  });
});

describe('n-bit uint tests', () => {
  const wnd = [100, 100, 150, 150];
  for (const n of [10, 11, 12, 13, 14, 15]) {
    it(`should correctly read ${n}-bit datasets pixel interleaved`, async () => {
      const truncValue = (1 << n) - 1;

      const origTiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
      const origData = await (await origTiff.getImage()).readRasters({ window: wnd, samples: [0] });

      const testTiff = await GeoTIFF.fromSource(createSource(`n_bit_${n}.tiff`));
      const testImage = await testTiff.getImage();
      const testData = await testImage.readRasters({ window: wnd, samples: [0] });

      expect(testImage.getBitsPerSample()).to.equal(n);

      for (let s = 0; s < origData.length; ++s) {
        const origSample = origData[s];
        const testSample = testData[s];
        for (let i = 0; i < origSample.length; ++i) {
          expect(testSample[i]).to.equal(Math.min(origSample[i], truncValue));
        }
      }
    });

    it(`should correctly read ${n}-bit datasets band interleaved`, async () => {
      const truncValue = (1 << n) - 1;

      const origTiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
      const origData = await (await origTiff.getImage()).readRasters({ window: wnd, samples: [0] });

      const testTiff = await GeoTIFF.fromSource(createSource(`n_bit_interleave_${n}.tiff`));
      const testImage = await testTiff.getImage();
      const testData = await testImage.readRasters({ window: wnd, samples: [0] });

      expect(testImage.getBitsPerSample()).to.equal(n);

      for (let s = 0; s < origData.length; ++s) {
        const origSample = origData[s];
        const testSample = testData[s];
        for (let i = 0; i < origSample.length; ++i) {
          expect(testSample[i]).to.equal(Math.min(origSample[i], truncValue));
        }
      }
    });

    it(`should correctly read ${n}-bit tiled datasets`, async () => {
      const truncValue = (1 << n) - 1;

      const origTiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
      const origData = await (await origTiff.getImage()).readRasters({ window: wnd, samples: [0] });

      const testTiff = await GeoTIFF.fromSource(createSource(`n_bit_tiled_${n}.tiff`));
      const testImage = await testTiff.getImage();
      const testData = await testImage.readRasters({ window: wnd, samples: [0] });

      expect(testImage.getBitsPerSample()).to.equal(n);

      for (let s = 0; s < origData.length; ++s) {
        const origSample = origData[s];
        const testSample = testData[s];
        for (let i = 0; i < origSample.length; ++i) {
          expect(testSample[i]).to.equal(Math.min(origSample[i], truncValue));
        }
      }
    });
  }

  it('should correctly read 16-bit float pixel interleaved datasets', async () => {
    const origTiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    const origData = await (await origTiff.getImage()).readRasters({ window: wnd, samples: [0] });

    const testTiff = await GeoTIFF.fromSource(createSource('float_n_bit_16.tiff'));
    const testImage = await testTiff.getImage();
    const testData = await testImage.readRasters({ window: wnd, samples: [0] });

    expect(testImage.getBitsPerSample()).to.equal(16);

    for (let s = 0; s < origData.length; ++s) {
      const origSample = origData[s];
      const testSample = testData[s];
      for (let i = 0; i < origSample.length; ++i) {
        expect(Math.abs(testSample[i] - origSample[i])).to.be.lessThan(100);
      }
    }
  });

  it('should correctly read 16-bit float band interleaved datasets', async () => {
    const origTiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    const origData = await (await origTiff.getImage()).readRasters({ window: wnd, samples: [0] });

    const testTiff = await GeoTIFF.fromSource(createSource('float_n_bit_interleave_16.tiff'));
    const testImage = await testTiff.getImage();
    const testData = await testImage.readRasters({ window: wnd, samples: [0] });

    expect(testImage.getBitsPerSample()).to.equal(16);

    for (let s = 0; s < origData.length; ++s) {
      const origSample = origData[s];
      const testSample = testData[s];
      for (let i = 0; i < origSample.length; ++i) {
        expect(Math.abs(testSample[i] - origSample[i])).to.be.lessThan(100);
      }
    }
  });

  it('should correctly read 16-bit float band tiled datasets', async () => {
    const origTiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    const origData = await (await origTiff.getImage()).readRasters({ window: wnd, samples: [0] });

    const testTiff = await GeoTIFF.fromSource(createSource('float_n_bit_tiled_16.tiff'));
    const testImage = await testTiff.getImage();
    const testData = await testImage.readRasters({ window: wnd, samples: [0] });

    expect(testImage.getBitsPerSample()).to.equal(16);

    for (let s = 0; s < origData.length; ++s) {
      const origSample = origData[s];
      const testSample = testData[s];
      for (let i = 0; i < origSample.length; ++i) {
        expect(Math.abs(testSample[i] - origSample[i])).to.be.lessThan(100);
      }
    }
  });
});

describe('ifdRequestTests', () => {
  const offsets = [8, 2712, 4394];
  const source = 'multi-channel.ome.tif';

  it('requesting first image only parses first IFD', async () => {
    const tiff = await GeoTIFF.fromSource(createSource(source));
    await tiff.getImage(0);
    expect(tiff.ifdRequests.length).to.equal(1);
  });

  it('requesting last image only parses all IFDs', async () => {
    const tiff = await GeoTIFF.fromSource(createSource(source));
    await tiff.getImage(2);
    // the image has 3 panes, so 2 is the index of the third image
    expect(tiff.ifdRequests.length).to.equal(3);
  });

  it('requesting third image after manually parsing second yiels 2 ifdRequests', async () => {
    const tiff = await GeoTIFF.fromSource(createSource(source));
    const index = 1;
    tiff.ifdRequests[index] = tiff.parser.parseFileDirectoryAt(offsets[index]);
    await tiff.getImage(index + 1);
    // first image slot is empty so we filter out the Promises, of which there are two
    expect(
      tiff.ifdRequests.filter((ifdRequest) => ifdRequest instanceof Promise).length,
    ).to.equal(2);
  });

  it('should be able to manually set ifdRequests and readRasters', async () => {
    const tiff = await GeoTIFF.fromSource(createSource(source));
    tiff.ifdRequests = offsets.map((offset) => tiff.parser.parseFileDirectoryAt(offset));
    tiff.ifdRequests.forEach(async (_, i) => {
      const image = await tiff.getImage(i);
      image.readRasters();
    });
  });
});

describe('Empty tile tests', () => {
  it('should be able to read tiffs with empty tiles', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('empty_tiles.tiff'));
    const image = await tiff.getImage();
    expect(image).to.be.ok;
    expect(image.getWidth()).to.equal(541);
    expect(image.getHeight()).to.equal(449);
    expect(image.getSamplesPerPixel()).to.equal(3);
  });

  it('should be able to read tiffs with empty uint16 tiles', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('empty_tiles_16.tiff'));
    const image = await tiff.getImage();
    expect(image).to.be.ok;
    expect(image.getWidth()).to.equal(541);
    expect(image.getHeight()).to.equal(449);
    expect(image.getSamplesPerPixel()).to.equal(3);
  });

  const options = { width: 541, height: 449, interleave: true, samples: [0, 1, 2] };
  const readImage = async (fname) => {
    const tiff = await GeoTIFF.fromSource(createSource(fname));
    const image = await tiff.getImage();
    return image.readRasters(options);
  };

  it('should interpret empty tiles', async () => {
    const comp = await readImage('rgb.tiff');
    const rgb = await readImage('empty_tiles.tiff');
    expect(rgb).to.have.lengthOf(comp.length);
    let maxDiff = 0;
    for (let i = 0; i < rgb.length; ++i) {
      maxDiff = Math.max(maxDiff, Math.abs(comp[i] - rgb[i]));
    }
    expect(maxDiff).to.equal(0);
  });

  it('should interpret empty tiles with nodata', async () => {
    const comp = await readImage('rgb.tiff');
    const rgb = await readImage('empty_tiles_nodata.tiff');
    expect(rgb).to.have.lengthOf(comp.length);
    let maxDiff = 0;
    for (let i = 0; i < rgb.length; ++i) {
      maxDiff = Math.max(maxDiff, Math.abs(comp[i] - rgb[i]));
    }
    expect(maxDiff).to.equal(0);
  });

  it('should interpret empty uint16 tiles', async () => {
    const comp = await readImage('rgb.tiff');
    const rgb = await readImage('empty_tiles_16.tiff');
    expect(rgb).to.have.lengthOf(comp.length);
    let maxDiff = 0;
    for (let i = 0; i < rgb.length; ++i) {
      maxDiff = Math.max(maxDiff, Math.abs(comp[i] - rgb[i]));
    }
    expect(maxDiff).to.equal(0);
  });

  it('should interpret empty uint16 tiles and nodata==256', async () => {
    const comp = await readImage('rgb.tiff');
    const rgb = await readImage('empty_tiles_16_nodata256.tiff');
    expect(rgb).to.have.lengthOf(comp.length);
    let maxDiff = 0;
    for (let i = 0; i < rgb.length; ++i) {
      const compSample = comp[i] === 0 ? 256 : comp[i];
      maxDiff = Math.max(maxDiff, Math.abs(compSample - rgb[i]));
    }
    expect(maxDiff).to.equal(0);
  });
});

describe('RGB-tests', () => {
  const options = { window: [250, 250, 300, 300], interleave: true };
  const comparisonRaster = (async () => {
    const tiff = await GeoTIFF.fromSource(createSource('rgb.tiff'));
    const image = await tiff.getImage();
    return image.readRasters(options);
  })();

  it('should work with CMYK files', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('cmyk.tif'));
    await performRGBTest(tiff, options, comparisonRaster, 1);
  });

  it('should work with YCbCr files', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('ycbcr.tif'));
    await performRGBTest(tiff, options, comparisonRaster, 27);
  });

  it('should work with paletted files', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('rgb_paletted.tiff'));
    await performRGBTest(tiff, options, comparisonRaster, 15);
  });

  it('should read into non-interleaved arrays if requested', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('rgb.tiff'));
    const image = await tiff.getImage();
    const data = await image.readRGB({ ...options, interleave: false });
    expect(data).to.have.lengthOf(3);
    expect(data[0]).to.have.lengthOf(50 * 50);
    expect(data[1]).to.have.lengthOf(50 * 50);
    expect(data[2]).to.have.lengthOf(50 * 50);
  });
});

describe('RGB-tests for grayscale images', () => {
  // builds a single-strip, uncompressed, little-endian TIFF with one sample per pixel
  function makeGrayscaleTiff(width, height, bitsPerSample, photometric, bytes) {
    const entries = [
      [256, 3, width], // ImageWidth
      [257, 3, height], // ImageLength
      [258, 3, bitsPerSample], // BitsPerSample
      [259, 3, 1], // Compression: none
      [262, 3, photometric], // PhotometricInterpretation
      [273, 4, 0], // StripOffsets, set below
      [277, 3, 1], // SamplesPerPixel
      [278, 3, height], // RowsPerStrip
      [279, 4, bytes.length], // StripByteCounts
    ];
    const dataOffset = 8 + 2 + (entries.length * 12) + 4;
    entries[5][2] = dataOffset;
    const buffer = new ArrayBuffer(dataOffset + bytes.length);
    const view = new DataView(buffer);
    view.setUint16(0, 0x4949, true);
    view.setUint16(2, 42, true);
    view.setUint32(4, 8, true);
    view.setUint16(8, entries.length, true);
    entries.forEach(([tag, type, value], i) => {
      const offset = 10 + (i * 12);
      view.setUint16(offset, tag, true);
      view.setUint16(offset + 2, type, true);
      view.setUint32(offset + 4, 1, true);
      if (type === 3) {
        view.setUint16(offset + 8, value, true);
      } else {
        view.setUint32(offset + 8, value, true);
      }
    });
    new Uint8Array(buffer, dataOffset).set(bytes);
    return buffer;
  }

  async function readRed(buffer) {
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();
    const [red, green, blue] = await image.readRGB({ interleave: false });
    expect(Array.from(green)).to.deep.equal(Array.from(red));
    expect(Array.from(blue)).to.deep.equal(Array.from(red));
    return Array.from(red);
  }

  it('should map WhiteIsZero 8-bit samples to inverted gray values', async () => {
    const red = await readRed(makeGrayscaleTiff(4, 1, 8, 0, [0, 1, 128, 255]));
    expect(red).to.deep.equal([255, 254, 127, 0]);
  });

  it('should map WhiteIsZero 1-bit samples to white and black', async () => {
    const red = await readRed(makeGrayscaleTiff(2, 1, 1, 0, [0x80]));
    expect(red).to.deep.equal([0, 255]);
  });

  it('should map BlackIsZero 1-bit samples to black and white', async () => {
    const red = await readRed(makeGrayscaleTiff(2, 1, 1, 1, [0x80]));
    expect(red).to.deep.equal([255, 0]);
  });

  it('should scale BlackIsZero 4-bit samples to the full 0-255 range', async () => {
    const red = await readRed(makeGrayscaleTiff(4, 1, 4, 1, [0x05, 0xaf]));
    expect(red).to.deep.equal([0, 85, 170, 255]);
  });

  it('should keep BlackIsZero 8-bit samples unchanged', async () => {
    const red = await readRed(makeGrayscaleTiff(4, 1, 8, 1, [0, 1, 128, 255]));
    expect(red).to.deep.equal([0, 1, 128, 255]);
  });

  it('should scale BlackIsZero 16-bit samples to the full 0-255 range', async () => {
    // little-endian 0, 32768, 65535
    const red = await readRed(makeGrayscaleTiff(3, 1, 16, 1, [0x00, 0x00, 0x00, 0x80, 0xff, 0xff]));
    expect(red).to.deep.equal([0, 128, 255]);
  });
});

describe('RGB-tests for CIELab images', () => {
  it('should scale 8-bit L* from 0-255 to 0-100', async () => {
    // neutral grays (a* = b* = 0) with L* = 0, 25, 50, 75 and 100
    const lab = new Uint8Array([0, 0, 0, 64, 0, 0, 128, 0, 0, 192, 0, 0, 255, 0, 0]);
    const buffer = await writeArrayBuffer(lab, {
      width: 5, height: 1, SamplesPerPixel: 3, PhotometricInterpretation: 8,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();
    const [red, green, blue] = await image.readRGB({ interleave: false });

    // sRGB values from `magick lab.tif -colorspace sRGB txt:-`
    const expected = [0, 60, 119, 185, 255];
    for (const channel of [red, green, blue]) {
      Array.from(channel).forEach((value, i) => {
        expect(value).to.be.closeTo(expected[i], 1);
      });
    }
  });
});

describe('RGB-tests for CMYK images', () => {
  it('should map CMYK samples to the full 0-255 range', async () => {
    // white, black (K only), cyan, 50% gray (K only) and a mixed color
    const cmyk = new Uint8Array([
      0, 0, 0, 0,
      0, 0, 0, 255,
      255, 0, 0, 0,
      0, 0, 0, 128,
      10, 20, 30, 40,
    ]);
    const buffer = await writeArrayBuffer(cmyk, {
      width: 5, height: 1, SamplesPerPixel: 4, PhotometricInterpretation: 5,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();
    const rgb = await image.readRGB({ interleave: true });

    // each channel is round((255 - C) * (255 - K) / 255)
    expect(Array.from(rgb)).to.deep.equal([
      255, 255, 255,
      0, 0, 0,
      0, 255, 255,
      127, 127, 127,
      207, 198, 190,
    ]);
  });

  it('should scale 16-bit CMYK samples to the full 0-255 range', async () => {
    // white, black (K only), cyan, 50% gray (K only) and the mixed color above times 257
    const cmyk = new Uint16Array([
      0, 0, 0, 0,
      0, 0, 0, 65535,
      65535, 0, 0, 0,
      0, 0, 0, 32768,
      2570, 5140, 7710, 10280,
    ]);
    const buffer = await writeArrayBuffer(cmyk, {
      width: 5, height: 1, SamplesPerPixel: 4, PhotometricInterpretation: 5,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();
    const rgb = await image.readRGB({ interleave: true });

    // each channel is round((65535 - C) * (65535 - K) * 255 / 65535 ** 2)
    expect(Array.from(rgb)).to.deep.equal([
      255, 255, 255,
      0, 0, 0,
      0, 255, 255,
      127, 127, 127,
      207, 198, 190,
    ]);
  });
});

describe('Abort signal', () => {
  const source = 'multi-channel.ome.tif';

  it('Abort signal on readRasters throws exception', async () => {
    const tiff = await GeoTIFF.fromSource(createSource(source));
    const image = await tiff.getImage(0);
    const abortController = new AbortController();
    const { signal } = abortController;
    abortController.abort();
    try {
      await image.readRasters({ signal });
    } catch (e) {
      expect(e.name).to.equal('AbortError');
    }
  });
  it('Abort signal on readRGB returns fill value array', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('rgb_paletted.tiff'));
    const image = await tiff.getImage();
    const abortController = new AbortController();
    const { signal } = abortController;
    abortController.abort();
    try {
      await image.readRGB({ signal });
    } catch (e) {
      expect(e.name).to.equal('AbortError');
    }
  });
});

describe('RGBA-tests', () => {
  const options = { window: [250, 250, 300, 300], interleave: true };
  const comparisonRaster = (async () => {
    const tiff = await GeoTIFF.fromSource(createSource('RGBA.tiff'));
    const image = await tiff.getImage();
    return image.readRasters(options);
  })();
  options.enableAlpha = true;
  // TODO: disabled, as in CI environment such images are not similar enough
  // it('should work with CMYK files', async () => {
  //   const tiff = await GeoTIFF.fromSource(createSource('cmyk.tif'));
  //   await performRGBTest(tiff, options, comparisonRaster, 1);
  // });

  it('should work with RGBA files', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('RGBA.tiff'));
    await performRGBTest(tiff, options, comparisonRaster, 3);
  });
});

describe('Geo metadata tests', async () => {
  it('should be able to get the origin and offset of images using tie points and scale', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    const image = await tiff.getImage();
    expect(image.getResolution()).to.be.an('array');
    expect(image.getOrigin()).to.be.an('array');
    expect(image.getBoundingBox()).to.be.an('array');
  });

  it('should be able to get the origin and offset of images using model transformation', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('stripped.tiff'));
    const image = await tiff.getImage();
    expect(image.getResolution()).to.be.an('array');
    expect(image.getOrigin()).to.be.an('array');
    expect(image.getBoundingBox()).to.be.an('array');
    expect(image.getGeoKeys()).to.have.property('GeographicTypeGeoKey');
    expect(image.getGeoKeys().GeographicTypeGeoKey).to.equal(4326);
  });

  it('should be able to get the bounding box of skewed images', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('umbra_mount_yasur.tiff'));
    const image = await tiff.getImage();
    expect(image.getBoundingBox()).to.be.an('array');
    expect(image.getBoundingBox()).to.be.deep.equal([336494.9320674397, 7839364.913043569, 337934.4836350695, 7840804.464611199]);
  });
});

describe('GDAL_METADATA tests', async () => {
  it('should parse stats for specific sample', async () => {
    const tiff = await GeoTIFF.fromSource(
      createSource('abetow-ERD2018-EBIRD_SCIENCE-20191109-a5cf4cb2_hr_2018_abundance_median.tiff'),
    );
    const image = await tiff.getImage();
    const metadata = await image.getGDALMetadata(10);
    expect(metadata).to.deep.equal({
      STATISTICS_MAXIMUM: '7.2544522285461',
      STATISTICS_MEAN: 'nan',
      STATISTICS_MINIMUM: '0',
      STATISTICS_STDDEV: 'nan',
    });
  });

  it('should parse stats for single-band GeoTIFF', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('nt_20201024_f18_nrt_s.tif'));
    const image = await tiff.getImage();
    expect(await image.getGDALMetadata(), {}); // no top-level-stats
    expect(await image.getGDALMetadata(0)).to.deep.equal({
      STATISTICS_MAXIMUM: '100',
      STATISTICS_MEAN: '28.560288669249',
      STATISTICS_MINIMUM: '0',
      STATISTICS_STDDEV: '39.349526064368',
    });
  });

  it('should parse layer type', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('eu_pasture.tiff'));
    const image = await tiff.getImage();
    const metadata = await image.getGDALMetadata(0);
    expect(metadata).to.deep.equal({
      LAYER_TYPE: 'athematic',
    });
  });

  it('should parse color interpretation', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('utm.tif'));
    const image = await tiff.getImage();
    const metadata = await image.getGDALMetadata(0);
    expect(metadata).to.deep.equal({
      COLORINTERP: 'Palette',
    });
  });

  it('should parse stats for another single-band GeoTIFF', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('vestfold.tif'));
    const image = await tiff.getImage();
    const metadata = await image.getGDALMetadata(0);
    expect(metadata).to.deep.equal({
      STATISTICS_MAXIMUM: '332.6073328654',
      STATISTICS_MEAN: '83.638959236148',
      STATISTICS_MINIMUM: '18.103807449341',
      STATISTICS_STDDEV: '69.590554367352',
    });
  });

  it('should parse creation times', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('wind_direction.tif'));
    const image = await tiff.getImage();
    const metadata = await image.getGDALMetadata(0);
    expect(metadata).to.deep.equal({
      creationTime: '1497289465',
      creationTimeString: '2017-06-12T17:44:25.466257Z',
      name: 'Wind_Dir_SFC',
    });
  });

  it('should parse top-level metadata when no sample is specified', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('wind_direction.tif'));
    const image = await tiff.getImage();
    const metadata = await image.getGDALMetadata();
    expect(metadata).to.deep.equal({
      DATUM: 'WGS84',
    });
  });
});

describe('COG tests', async () => {
  it('should parse the header ghost area when present', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('cog.tiff'));
    const ghostValues = await tiff.getGhostValues();
    expect(ghostValues).to.deep.equal({
      GDAL_STRUCTURAL_METADATA_SIZE: '000140 bytes',
      LAYOUT: 'IFDS_BEFORE_DATA',
      BLOCK_ORDER: 'ROW_MAJOR',
      BLOCK_LEADER: 'SIZE_AS_UINT4',
      BLOCK_TRAILER: 'LAST_4_BYTES_REPEATED',
      KNOWN_INCOMPATIBLE_EDITION: 'NO',
    });
  });

  it('should return null, when no ghost area is present', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('initial.tiff'));
    const ghostValues = await tiff.getGhostValues();
    expect(ghostValues).to.be.null;
  });
});

describe('fillValue', async () => {
  it('should fill pixels outside the image area (to the left and above)', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('cog.tiff'));
    const image = await tiff.getImage(0);
    const data = await image.readRasters({ window: [-1, -1, 0, 0], fillValue: 42 });
    expect(data).to.have.lengthOf(15);
    for (const band of data) {
      expect(band).to.have.lengthOf(1);
      expect(band).to.deep.equal(new Uint16Array([42]));
    }
  });

  it('should fill pixels outside the image area (to the right and below)', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('cog.tiff'));
    const image = await tiff.getImage(0);
    const data = await image.readRasters({ window: [512, 512, 513, 513], fillValue: 42 });
    expect(data).to.have.lengthOf(15);
    for (const band of data) {
      expect(band).to.have.lengthOf(1);
      expect(band).to.deep.equal(new Uint16Array([42]));
    }
  });

  it('should fill areas in overview tiles outside the image extent (left, with worker pool)', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('cog.tiff'));
    const image = await tiff.getImage(1);
    const data = await image.readRasters({ window: [269, 0, 270, 1], fillValue: 42, pool });
    expect(data).to.have.lengthOf(15);
    for (const band of data) {
      expect(band).to.have.lengthOf(1);
      expect(band).to.deep.equal(new Uint16Array([42]));
    }
  }).timeout(10000);

  it('should fill areas in overview tiles outside the image extent (below, with worker pool)', async () => {
    const tiff = await GeoTIFF.fromSource(createSource('cog.tiff'));
    const image = await tiff.getImage(1);
    const data = await image.readRasters({ window: [0, 224, 1, 225], fillValue: 42, pool });
    expect(data).to.have.lengthOf(15);
    for (const band of data) {
      expect(band).to.have.lengthOf(1);
      expect(band).to.deep.equal(new Uint16Array([42]));
    }
  }).timeout(10000);
});

describe('64 bit tests', () => {
  it('DataView64 uint64 tests', () => {
    const littleEndianBytes = new Uint8Array([
      // ((2 ** 53) - 1)
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0x1f,
      0x00,
      // 2 ** 64 - 1
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
    ]);
    const littleEndianView = new DataView64(littleEndianBytes.buffer);
    const bigEndianBytes = new Uint8Array([
      // ((2 ** 53) - 1)
      // left
      0x00,
      0x1f,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
      // 2 ** 64 - 1
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
    ]);
    const bigEndianView = new DataView64(bigEndianBytes.buffer);
    const readLittleEndianBytes = littleEndianView.getUint64(0, true);
    const readBigEndianBytes = bigEndianView.getUint64(0, false);
    expect(readLittleEndianBytes).to.equal((2 ** 53) - 1);
    expect(readBigEndianBytes).to.equal((2 ** 53) - 1);
    expect(() => {
      littleEndianView.getUint64(8, true);
    }).to.throw();
    expect(() => {
      bigEndianView.getUint64(8, false);
    }).to.throw();
  });

  it('DataView64 negative int64 tests', () => {
    const littleEndianBytes = new Uint8Array([
      // -(2 ** 32 - 1)
      // left
      0x01,
      0x00,
      0x00,
      0x00,
      // right
      0x00,
      0x00,
      0xf0,
      0xff,
    ]);
    const littleEndianView = new DataView64(littleEndianBytes.buffer);
    const bigEndianBytes = new Uint8Array([
      // -(2 ** 32 - 1)
      // left
      0xff,
      0xf0,
      0x00,
      0x00,
      // right
      0x00,
      0x00,
      0x00,
      0x01,
    ]);
    const bigEndianView = new DataView64(bigEndianBytes.buffer);
    const readLittleEndianBytes = littleEndianView.getInt64(0, true);
    const readBigEndianBytes = bigEndianView.getInt64(0, false);
    expect(readLittleEndianBytes).to.equal(-((2 ** 52) - 1));
    expect(readBigEndianBytes).to.equal(-((2 ** 52) - 1));
  });

  it('DataView64 positive int64 tests', () => {
    const littleEndianBytes = new Uint8Array([
      // ((2 ** 52) - 1)
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0x0f,
      0x00,
    ]);
    const littleEndianView = new DataView64(littleEndianBytes.buffer);
    const bigEndianBytes = new Uint8Array([
      // ((2 ** 52) - 1)
      // left
      0x00,
      0x0f,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
    ]);
    const bigEndianView = new DataView64(bigEndianBytes.buffer);
    const readLittleEndianBytes = littleEndianView.getInt64(0, true);
    const readBigEndianBytes = bigEndianView.getInt64(0, false);
    expect(readLittleEndianBytes).to.equal((2 ** 52) - 1);
    expect(readBigEndianBytes).to.equal((2 ** 52) - 1);
  });

  it('DataSlice positive int64 tests', () => {
    const littleEndianBytes = new Uint8Array([
      // ((2 ** 52) - 1)
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0x0f,
      0x00,
    ]);
    const littleEndianSlice = new DataSlice(
      littleEndianBytes.buffer,
      0,
      true,
      true,
    );
    const bigEndianBytes = new Uint8Array([
      // ((2 ** 52) - 1)
      // left
      0x00,
      0x0f,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
    ]);
    const bigEndianSlice = new DataSlice(bigEndianBytes.buffer, 0, false, true);
    const readLittleEndianBytes = littleEndianSlice.readInt64(0, true);
    const readBigEndianBytes = bigEndianSlice.readInt64(0, false);
    expect(readLittleEndianBytes).to.equal((2 ** 52) - 1);
    expect(readBigEndianBytes).to.equal((2 ** 52) - 1);
  });

  it('DataSlice negative int64 tests', () => {
    const littleEndianBytes = new Uint8Array([
      // -(2 ** 32 - 1)
      // left
      0x01,
      0x00,
      0x00,
      0x00,
      // right
      0x00,
      0x00,
      0xf0,
      0xff,
    ]);
    const littleEndianSlice = new DataSlice(
      littleEndianBytes.buffer,
      0,
      true,
      true,
    );
    const bigEndianBytes = new Uint8Array([
      // -(2 ** 32 - 1)
      // left
      0xff,
      0xf0,
      0x00,
      0x00,
      // right
      0x00,
      0x00,
      0x00,
      0x01,
    ]);
    const bigEndianSlice = new DataSlice(bigEndianBytes.buffer, 0, false, true);
    const readLittleEndianBytes = littleEndianSlice.readInt64(0, true);
    const readBigEndianBytes = bigEndianSlice.readInt64(0, false);
    expect(readLittleEndianBytes).to.equal(-((2 ** 52) - 1));
    expect(readBigEndianBytes).to.equal(-((2 ** 52) - 1));
  });

  it('DataSlice uint64 bit tests', () => {
    const littleEndianBytes = new Uint8Array([
      // ((2 ** 53) - 1)
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0x1f,
      0x00,
      // 2 ** 64 - 1
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
    ]);
    const littleEndianSlice = new DataSlice(
      littleEndianBytes.buffer,
      0,
      true,
      true,
    );
    const bigEndianBytes = new Uint8Array([
      // ((2 ** 53) - 1)
      // left
      0x00,
      0x1f,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
      // 2 ** 64 - 1
      // left
      0xff,
      0xff,
      0xff,
      0xff,
      // right
      0xff,
      0xff,
      0xff,
      0xff,
    ]);
    const bigEndianSlice = new DataSlice(bigEndianBytes.buffer, 0, false, true);
    const readLittleEndianBytes = littleEndianSlice.readOffset(0);
    const readBigEndianBytes = bigEndianSlice.readOffset(0);
    expect(readLittleEndianBytes).to.equal((2 ** 53) - 1);
    expect(readBigEndianBytes).to.equal((2 ** 53) - 1);
    expect(() => {
      littleEndianSlice.readOffset(8);
    }).to.throw();
    expect(() => {
      bigEndianSlice.readOffset(8);
    }).to.throw();
  });
});

describe('writeTests', () => {
  /**
   * Flattens and pads out tiled data so that they fill up the whole tile size.
   * Accepts data in either planarConfiguration (chunky or planar)
   */
  function arrangeTiledDataInterleaved(
    original,
    width,
    height,
    tileWidth,
    tileHeight,
    samplesPerPixel,
    padBlock = true,
    Ctor = Uint8Array,
  ) {
    const tilesAcross = Math.ceil(width / tileWidth);
    const tilesDown = Math.ceil(height / tileHeight);
    const result = [];

    for (let tileY = 0; tileY < tilesDown; tileY++) {
      for (let tileX = 0; tileX < tilesAcross; tileX++) {
        for (let y = 0; y < tileHeight; y++) {
          for (let x = 0; x < tileWidth; x++) {
            const pixelY = (tileY * tileHeight) + y;
            const pixelX = (tileX * tileWidth) + x;

            if (pixelX < width && pixelY < height) {
              const pixelIndex = ((pixelY * width) + pixelX) * samplesPerPixel;
              for (let s = 0; s < samplesPerPixel; s++) {
                result.push(original[pixelIndex + s]);
              }
            } else if (padBlock === true) {
              // pad out-of-bounds pixels
              for (let s = 0; s < samplesPerPixel; s++) {
                result.push(0);
              }
            }
          }
        }
      }
    }
    return new Ctor(result);
  }

  function arrangeTiledDataPlanar({
    bands,
    imageWidth,
    imageHeight,
    tileWidth,
    tileHeight,
    padValue = 0,
  }) {
    const numBands = bands.length;

    const tilesAcross = Math.ceil(imageWidth / tileWidth);
    const tilesDown = Math.ceil(imageHeight / tileHeight);
    const tilesPerBand = tilesAcross * tilesDown;

    const samplesPerTile = tileWidth * tileHeight;
    const totalSamples = numBands * tilesPerBand * samplesPerTile;

    const out = new Uint8Array(totalSamples);
    let offset = 0;

    for (let band = 0; band < numBands; band++) {
      const bandData = bands[band];

      for (let tileY = 0; tileY < tilesDown; tileY++) {
        for (let tileX = 0; tileX < tilesAcross; tileX++) {
          const startX = tileX * tileWidth;
          const startY = tileY * tileHeight;

          for (let y = 0; y < tileHeight; y++) {
            for (let x = 0; x < tileWidth; x++) {
              const srcX = startX + x;
              const srcY = startY + y;

              out[offset++] = srcX < imageWidth && srcY < imageHeight
                ? bandData[srcY][srcX]
                : padValue;
            }
          }
        }
      }
    }

    return out;
  }

  it('should write pixel values and metadata with sensible defaults', async () => {
    const originalValues = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const metadata = {
      height: 3,
      width: 3,
    };
    const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const rasters = await image.readRasters();
    const newValues = toArrayRecursively(rasters[0]);
    expect(
      JSON.stringify(newValues.slice(0, -1)),
    ).to.equal(JSON.stringify(originalValues.slice(0, -1)));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(1);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('StripOffsets'))).to.equal('[1000]'); // hardcoded at 2000 now rather than calculated
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(1);
    expect(normalize(fileDirectory.getValue('RowsPerStrip'))).to.equal(normalize(3));
    expect(normalize(fileDirectory.getValue('StripByteCounts'))).to.equal(normalize(metadata.StripByteCounts));
  });

  it('should write rgb data with sensible defaults', async () => {
    const originalRed = [
      [255, 255, 255],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const originalGreen = [
      [0, 0, 0],
      [255, 255, 255],
      [0, 0, 0],
    ];
    const originalBlue = [
      [0, 0, 0],
      [0, 0, 0],
      [255, 255, 255],
    ];
    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));
    const originalValues = new Uint8Array(interleaved);
    const metadata = {
      height: 3,
      width: 3,
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 3);
    const green = chunk(newValues[1], 3);
    const blue = chunk(newValues[2], 3);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8, 8, 8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('StripOffsets'))).to.equal('[1000]'); // hardcoded at 2000 now rather than calculated
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1, 1, 1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(normalize(fileDirectory.getValue('RowsPerStrip'))).to.equal(normalize(3));
    expect(toArray(fileDirectory.getValue('StripByteCounts')).toString()).to.equal('27');
  });

  it('should write flattened pixel values', async () => {
    const originalValues = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const height = 3;
    const width = 3;

    const metadata = getMockMetaData(height, width);
    const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const rasters = await image.readRasters();
    const newValues = toArrayRecursively(rasters[0]);
    expect(
      JSON.stringify(newValues.slice(0, -1)),
    ).to.equal(JSON.stringify(originalValues.slice(0, -1)));
  });

  it('should write pixel values in two dimensions', async () => {
    const originalValues = [
      [
        [1, 2, 3],
        [4, 5, 6],
        [7, 8, 9],
      ],
    ];
    const height = 3;
    const width = 3;

    const metadata = getMockMetaData(height, width);
    const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const newValuesReshaped = toArray(newValues).map((band) => {
      return chunk(band, width);
    });
    expect(
      JSON.stringify(newValuesReshaped.slice(0, -1)),
    ).to.equal(JSON.stringify(originalValues.slice(0, -1)));
  });

  it('should write metadata correctly', async () => {
    const height = 12;
    const width = 12;
    const originalValues = range(height * width);

    const metadata = getMockMetaData(height, width);
    const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const rasters = await image.readRasters();
    const newValues = toArrayRecursively(rasters[0]);
    expect(
      JSON.stringify(newValues.slice(0, -1)),
    ).to.equal(JSON.stringify(originalValues.slice(0, -1)));

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(height);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(width);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('StripOffsets'))).to.equal('[1000]'); // hardcoded at 2000 now rather than calculated
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(1);
    expect(normalize(fileDirectory.getValue('RowsPerStrip'))).to.equal(normalize(height));
    expect(normalize(fileDirectory.getValue('StripByteCounts'))).to.equal(normalize(metadata.StripByteCounts));
    expect(fileDirectory.getValue('GDAL_NODATA')).to.equal('0\u0000');
  });

  it('should write and read back GeoAsciiParams/GeoDoubleParams keys', async () => {
    const width = 2;
    const height = 2;
    const data = new Float32Array(width * height).fill(1);

    const metadata = {
      width,
      height,
      GeographicTypeGeoKey: 4326,
      GTModelTypeGeoKey: 2,
      GeogSemiMajorAxisGeoKey: 6378137.0, // DOUBLE
      GeogInvFlatteningGeoKey: 298.257223563, // DOUBLE
      GeogCitationGeoKey: 'WGS 84', // ASCII
      PCSCitationGeoKey: 'test-ascii', // ASCII
    };

    const buffer = await writeArrayBuffer(data, metadata);
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    const geoKeys = image.getGeoKeys();
    expect(geoKeys.GeogSemiMajorAxisGeoKey).to.equal(6378137.0);
    expect(geoKeys.GeogInvFlatteningGeoKey).to.equal(298.257223563);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');
    expect(geoKeys.PCSCitationGeoKey).to.equal('test-ascii');
  });

  it('should write multi-strip rgb data', async () => {
    const originalRed = [
      [255, 255, 255],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const originalGreen = [
      [0, 0, 0],
      [255, 255, 255],
      [0, 0, 0],
    ];
    const originalBlue = [
      [0, 0, 0],
      [0, 0, 0],
      [255, 255, 255],
    ];
    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));
    const originalValues = new Uint8Array(interleaved);
    const metadata = {
      height: 3,
      width: 3,
      RowsPerStrip: 1,
      StripByteCounts: [9, 9, 9],
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(originalValues, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 3);
    const green = chunk(newValues[1], 3);
    const blue = chunk(newValues[2], 3);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8, 8, 8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('StripOffsets'))).to.equal('[1000,1009,1018]');
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1, 1, 1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(normalize(fileDirectory.getValue('RowsPerStrip'))).to.equal(normalize(1));
    expect(toArray(fileDirectory.getValue('StripByteCounts')).toString()).to.equal('9,9,9');
  });

  it('should write tiled INTERLEAVED rgb data', async () => {
    const originalRed = [
      [255, 255, 255],
      [1, 1, 1],
      [1, 1, 1],
    ];
    const originalGreen = [
      [1, 1, 1],
      [255, 255, 255],
      [1, 1, 1],
    ];
    const originalBlue = [
      [1, 1, 1],
      [1, 1, 1],
      [255, 255, 255],
    ];

    const tileHeight = 2;
    const tileWidth = 2;
    const height = 3;
    const width = 3;

    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));

    const tiled = arrangeTiledDataInterleaved(interleaved, width, height, tileWidth, tileHeight, 3);
    const metadata = {
      height,
      width,
      TileByteCounts: [12, 12, 12, 12],
      TileWidth: tileWidth,
      TileLength: tileHeight,
      SamplesPerPixel: 3,
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(tiled, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 3);
    const green = chunk(newValues[1], 3);
    const blue = chunk(newValues[2], 3);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8, 8, 8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('TileOffsets'))).to.equal('[1000,1012,1024,1036]');
    expect(toArray(fileDirectory.getValue('TileByteCounts')).toString()).to.equal('12,12,12,12');
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1, 1, 1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(fileDirectory.getValue('RowsPerStrip')).to.equal(undefined); // Make sure we don't confuse file readers
    expect(fileDirectory.getValue('StripByteCounts')).to.equal(undefined);
  });

  it('should write and read non-padded tiled INTERLEAVED rgb data', async () => {
    const originalRed = [
      [1, 1, 1],
      [10, 10, 10],
      [100, 100, 100],
    ];
    const originalGreen = [
      [2, 2, 2],
      [20, 20, 20],
      [200, 200, 200],
    ];
    const originalBlue = [
      [3, 3, 3],
      [30, 30, 30],
      [255, 255, 255],
    ];

    const tileHeight = 2;
    const tileWidth = 2;
    const height = 3;
    const width = 3;

    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));

    const tiled = arrangeTiledDataInterleaved(interleaved, width, height, tileWidth, tileHeight, 3, false);
    const metadata = {
      height,
      width,
      TileByteCounts: [12, 6, 6, 3],
      TileWidth: tileWidth,
      TileLength: tileHeight,
      SamplesPerPixel: 3,
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(tiled, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 3);
    const green = chunk(newValues[1], 3);
    const blue = chunk(newValues[2], 3);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8, 8, 8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('TileOffsets'))).to.equal('[1000,1012,1018,1024]');
    expect(toArray(fileDirectory.getValue('TileByteCounts')).toString()).to.equal('12,6,6,3');
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1, 1, 1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(fileDirectory.getValue('RowsPerStrip')).to.equal(undefined); // Make sure we don't confuse file readers
    expect(fileDirectory.getValue('StripByteCounts')).to.equal(undefined);
  });

  it('should read non-padded tiled INTERLEAVED rgb data tile size 3', async () => {
    const originalRed = [
      [1, 1, 1, 1],
      [10, 10, 10, 10],
      [100, 100, 100, 100],
      [100, 100, 100, 100],
    ];
    const originalGreen = [
      [2, 2, 2, 2],
      [20, 20, 20, 20],
      [200, 200, 200, 200],
      [200, 200, 200, 200],
    ];
    const originalBlue = [
      [3, 3, 3, 3],
      [30, 30, 30, 30],
      [255, 255, 255, 255],
      [255, 255, 255, 255],
    ];

    const tileHeight = 3;
    const tileWidth = 3;
    const height = 4;
    const width = 4;

    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));

    const tiled = arrangeTiledDataInterleaved(interleaved, width, height, tileWidth, tileHeight, 3, false);
    const metadata = {
      height,
      width,
      TileByteCounts: [27, 9, 9, 3],
      TileWidth: tileWidth,
      TileLength: tileHeight,
      SamplesPerPixel: 3,
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(tiled, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 4);
    const green = chunk(newValues[1], 4);
    const blue = chunk(newValues[2], 4);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8, 8, 8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(4);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(4);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('TileOffsets'))).to.equal('[1000,1027,1036,1045]');
    expect(toArray(fileDirectory.getValue('TileByteCounts')).toString()).to.equal('27,9,9,3');
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1, 1, 1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(fileDirectory.getValue('RowsPerStrip')).to.equal(undefined); // Make sure we don't confuse file readers
    expect(fileDirectory.getValue('StripByteCounts')).to.equal(undefined);
  });

  it('Should write tiled data with double data type', async () => {
    const originalRed = [
      [255.5, 255.5, 255.5],
      [1.5, 1.5, 1.5],
      [1.5, 1, 1],
    ];
    const originalGreen = [
      [2.5, 2.5, 2.5],
      [255.5, 255.5, 255.5],
      [2.5, 2.5, 2.5],
    ];
    const originalBlue = [
      [3.5, 3.5, 3.5],
      [3.5, 3.5, 3.5],
      [255.5, 255.5, 255.5],
    ];

    const tileHeight = 2;
    const tileWidth = 2;
    const height = 3;
    const width = 3;

    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));

    const tiled = arrangeTiledDataInterleaved(interleaved, width, height, tileWidth, tileHeight, 3, true, Float64Array);
    const metadata = {
      height,
      width,
      TileByteCounts: [96, 96, 96, 96],
      TileWidth: tileWidth,
      TileLength: tileHeight,
      SamplesPerPixel: 3,
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(tiled, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 3);
    const green = chunk(newValues[1], 3);
    const blue = chunk(newValues[2], 3);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([64, 64, 64]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(1);
    expect(normalize(fileDirectory.getValue('TileOffsets'))).to.equal('[1000,1096,1192,1288]');
    expect(toArray(fileDirectory.getValue('TileByteCounts')).toString()).to.equal('96,96,96,96');
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([3, 3, 3]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(fileDirectory.getValue('RowsPerStrip')).to.equal(undefined); // Make sure we don't confuse file readers
    expect(fileDirectory.getValue('StripByteCounts')).to.equal(undefined);
  });

  it('should write tiled PLANAR rgb data', async () => {
    const originalRed = [
      [255, 255, 255],
      [1, 1, 1],
      [1, 1, 1],
    ];
    const originalGreen = [
      [2, 2, 2],
      [255, 255, 255],
      [2, 2, 2],
    ];
    const originalBlue = [
      [3, 3, 3],
      [3, 3, 3],
      [255, 255, 255],
    ];

    const tileHeight = 2;
    const tileWidth = 2;
    const height = 3;
    const width = 3;

    const tiled = arrangeTiledDataPlanar({
      bands: [originalRed, originalGreen, originalBlue],
      tileHeight,
      tileWidth,
      imageHeight: height,
      imageWidth: width,
    });

    const metadata = {
      height,
      width,
      TileByteCounts: [4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4],
      TileWidth: tileWidth,
      TileLength: tileHeight,
      SamplesPerPixel: 3,
      PlanarConfiguration: 2,
    };

    const newGeoTiffAsBinaryData = await writeArrayBuffer(tiled, metadata);
    const newGeoTiff = await fromArrayBuffer(newGeoTiffAsBinaryData);
    const image = await newGeoTiff.getImage();
    const newValues = await image.readRasters();
    const red = chunk(newValues[0], 3);
    const green = chunk(newValues[1], 3);
    const blue = chunk(newValues[2], 3);
    expect(normalize(red)).to.equal(normalize(originalRed));
    expect(normalize(green)).to.equal(normalize(originalGreen));
    expect(normalize(blue)).to.equal(normalize(originalBlue));

    const geoKeys = image.getGeoKeys();
    expect(geoKeys).to.be.an('object');
    expect(geoKeys.GTModelTypeGeoKey).to.equal(2);
    expect(geoKeys.GeographicTypeGeoKey).to.equal(4326);
    expect(geoKeys.GeogCitationGeoKey).to.equal('WGS 84');

    const { fileDirectory } = image;
    expect(normalize(fileDirectory.getValue('BitsPerSample'))).to.equal(normalize([8, 8, 8]));
    expect(fileDirectory.getValue('Compression')).to.equal(1);
    expect(fileDirectory.getValue('GeoAsciiParams')).to.equal('WGS 84\u0000');
    expect(fileDirectory.getValue('ImageLength')).to.equal(3);
    expect(fileDirectory.getValue('ImageWidth')).to.equal(3);
    expect(normalize(fileDirectory.getValue('ModelPixelScale'))).to.equal(normalize(metadata.ModelPixelScale));
    expect(normalize(fileDirectory.getValue('ModelTiepoint'))).to.equal(normalize(metadata.ModelTiepoint));
    expect(fileDirectory.getValue('PhotometricInterpretation')).to.equal(2);
    expect(fileDirectory.getValue('PlanarConfiguration')).to.equal(2);
    expect(normalize(fileDirectory.getValue('TileOffsets')))
      .to.equal('[1000,1004,1008,1012,1016,1020,1024,1028,1032,1036,1040,1044]');
    expect(toArray(fileDirectory.getValue('TileByteCounts')).toString()).to.equal('4,4,4,4,4,4,4,4,4,4,4,4');
    expect(normalize(fileDirectory.getValue('SampleFormat'))).to.equal(normalize([1, 1, 1]));
    expect(fileDirectory.getValue('SamplesPerPixel')).to.equal(3);
    expect(fileDirectory.getValue('RowsPerStrip')).to.equal(undefined); // Make sure we don't confuse file readers
    expect(fileDirectory.getValue('StripByteCounts')).to.equal(undefined);
  });

  it('should throw an error if trying to write an IFD with > 1000 bytes', async () => {
    const originalRed = [
      [255, 255, 255],
      [1, 1, 1],
      [1, 1, 1],
    ];
    const originalGreen = [
      [1, 1, 1],
      [255, 255, 255],
      [1, 1, 1],
    ];
    const originalBlue = [
      [1, 1, 1],
      [1, 1, 1],
      [255, 255, 255],
    ];

    const tileHeight = 2;
    const tileWidth = 2;
    const height = 3;
    const width = 3;

    const interleaved = originalRed.flatMap((row, rowIdx) => row.flatMap((value, colIdx) => [
      value, originalGreen[rowIdx][colIdx], originalBlue[rowIdx][colIdx],
    ]));

    const tiled = arrangeTiledDataInterleaved(interleaved, width, height, tileWidth, tileHeight, 3);
    const metadata = {
      height,
      width,
      TileByteCounts: new Array(1000).fill(1),
      TileWidth: tileWidth,
      TileLength: tileHeight,
      SamplesPerPixel: 3,
    };
    let error;
    try {
      await writeArrayBuffer(tiled, metadata);
    } catch (err) {
      error = err;
    }
    expect(error).to.be.an('Error');
    expect(error.message).to.include('Writing of IFDs with more than 1000 bytes is not supported');
  });
  it('keeps a supplied ModelTiepoint when no GeoKey is given', async () => {
    const buffer = writeArrayBuffer(new Uint8Array([1, 2, 3, 4]), {
      width: 2,
      height: 2,
      ModelPixelScale: [10, 10, 0],
      ModelTiepoint: [0, 0, 0, 500, 1000, 0],
    });
    const image = await (await fromArrayBuffer(buffer)).getImage();
    expect(image.getOrigin()).to.deep.equal([500, 1000, 0]);
  });
});

describe('BlockedSource Test', () => {
  it('Groups only contiguous blocks as one group', () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const groups = blockedSource.groupBlocks([2, 0, 1, 3]);
    expect(groups.length).to.equal(1);
    const [group] = groups;
    expect(group.blockIds.length).to.equal(4);
    expect(group.offset).to.equal(0);
    expect(group.length).to.equal(8);
  });

  it('Groups two non-contiguous blocks as two groups', () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const groups = blockedSource.groupBlocks([0, 1, 7, 2, 8, 3]);
    expect(groups.length).to.equal(2);
    const [group1, group2] = groups;
    expect(group1.blockIds.length).to.equal(4);
    expect(group1.blockIds).to.deep.equal([0, 1, 2, 3]);
    expect(group1.offset).to.equal(0);
    expect(group1.length).to.equal(8);
    expect(group2.blockIds.length).to.equal(2);
    expect(group2.offset).to.equal(14);
    expect(group2.length).to.equal(4);
    expect(group2.blockIds).to.deep.equal([7, 8]);
  });

  it('Fetches all data in a single block', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    blockedSource.source = { fileSize: null, fetchSlice: async () => ({ data: new Uint8Array(2).buffer, offset: 0 }) };
    const data = await blockedSource.fetch([{ offset: 0, length: 2 }]);
    expect(data[0].byteLength).to.equal(2);
  });

  it('Fetches complete first block', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => ({ data, offset: 0 }),
    };
    const result = await blockedSource.fetch([{ offset: 0, length: 2 }]);
    expect(Array.from(new Uint8Array(result[0]))).to.deep.equal([1, 2]);
  });

  it('Fetches complete last block', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => ({ data, offset: 0 }),
    };
    const result = await blockedSource.fetch([{ offset: 2, length: 2 }]);
    expect(Array.from(new Uint8Array(result[0]))).to.deep.equal([3, 4]);
  });

  it('Fetches partial data from the beginning', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => ({ data, offset: 0 }),
    };
    const result = await blockedSource.fetch([{ offset: 0, length: 1 }]);
    expect(Array.from(new Uint8Array(result[0]))).to.deep.equal([1]);
  });

  it('Fetches partial data from the end', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => ({ data, offset: 0 }),
    };
    const result = await blockedSource.fetch([{ offset: 3, length: 1 }]);
    expect(Array.from(new Uint8Array(result[0]))).to.deep.equal([4]);
  });

  it('Fetches data from between the blocks', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const data = new Uint8Array([1, 2, 3, 4]).buffer;
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => ({ data, offset: 0 }),
    };
    const result = await blockedSource.fetch([{ offset: 1, length: 2 }]);
    expect(Array.from(new Uint8Array(result[0]))).to.deep.equal([2, 3]);
  });

  it('Fetches multiple slices from between blocks', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const data = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer;
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => ({ data, offset: 0 }),
    };
    const result = await blockedSource.fetch([{ offset: 1, length: 2 }, { offset: 3, length: 2 }]);
    expect(Array.from(new Uint8Array(result[0]))).to.deep.equal([2, 3]);
    expect(Array.from(new Uint8Array(result[1]))).to.deep.equal([4, 5]);
  });

  it('Keeps the reason a block request failed', async () => {
    const blockedSource = new BlockedSource(null, { blockSize: 2 });
    const reason = new Error('Server responded with full file');
    blockedSource.source = {
      fileSize: null,
      fetchSlice: async () => {
        throw reason;
      },
    };
    let error;
    try {
      await blockedSource.fetch([{ offset: 0, length: 4 }]);
    } catch (err) {
      error = err;
    }
    expect(error.name).to.equal('AggregateError');
    expect(error.errors).to.deep.equal([reason]);
    expect(error.message).to.equal('Request failed: Server responded with full file');
  });

  it('Names the HTTP status when a remote request fails', async () => {
    const url = 'http://localhost:3000/data/does-not-exist.tiff';
    const source = makeHttpSource(url, { blockSize: 1024 });
    let error;
    try {
      await source.fetch([{ offset: 0, length: 1024 }]);
    } catch (err) {
      error = err;
    }
    expect(error.message).to.equal('Request failed: Error fetching data: HTTP 404');
  });

  it('Reads small responses with the node http client', async () => {
    const source = makeHttpSource('http://localhost:3000/data/tiled.tiff');
    const [data] = await source.fetch([{ offset: 0, length: 16 }]);
    const [expected] = await createSource('tiled.tiff').fetch([{ offset: 0, length: 16 }]);
    expect(data.byteLength).to.equal(16);
    expect(Array.from(new Uint8Array(data))).to.deep.equal(Array.from(new Uint8Array(expected)));
  });
});
