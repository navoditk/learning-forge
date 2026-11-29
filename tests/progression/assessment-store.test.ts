import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MAX_DECOMPRESSED_PACKAGE_BYTES,
  PrivateAssessmentPackageStore,
  readPackageText,
} from '../../src/assessment/private-package-store';

import { AssessmentStoreUnavailableError, createAssessmentStore } from '../../src/assessment/store';
import {
  SYNTHETIC_V1_SPEC,
  SYNTHETIC_V2_SPEC,
  requiredFor,
  syntheticPackage,
  writeSyntheticPackage,
} from './fixtures/synthetic-versioned-package';

describe('held-out assessment store boundary', () => {
  const originalPackagePath = process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH;

  afterEach(() => {
    if (originalPackagePath === undefined)
      delete process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH;
    else process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = originalPackagePath;
  });

  it('fails closed when the private store is not installed', async () => {
    await expect(
      createAssessmentStore().getBank({ code: 'bank', version: '1.0.0' }),
    ).rejects.toEqual(expect.objectContaining({ code: 'ASSESSMENT_STORE_UNAVAILABLE' }));
    await expect(
      createAssessmentStore().getBank({ code: 'bank', version: '1.0.0' }),
    ).rejects.toBeInstanceOf(AssessmentStoreUnavailableError);
  });

  it('treats an invalid mounted package as an unavailable store', async () => {
    process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = '/tmp/does-not-exist-learning-forge.json';

    await expect(
      createAssessmentStore().getBank({ code: 'bank', version: '1.0.0' }),
    ).rejects.toEqual(expect.objectContaining({ code: 'ASSESSMENT_STORE_UNAVAILABLE' }));
  });
});

describe('held-out assessment store versioned package retention (RI-3)', () => {
  const originalPackagePath = process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH;

  afterEach(() => {
    if (originalPackagePath === undefined)
      delete process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH;
    else process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = originalPackagePath;
  });

  it('treats a package that lacks the retained catalog banks as an unavailable store', async () => {
    process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = await writeSyntheticPackage(
      syntheticPackage([SYNTHETIC_V2_SPEC]),
    );

    await expect(
      createAssessmentStore().getBank({ code: SYNTHETIC_V2_SPEC.code, version: '2.0.0' }),
    ).rejects.toEqual(expect.objectContaining({ code: 'ASSESSMENT_STORE_UNAVAILABLE' }));
  });
});

describe('held-out assessment package gzip support', () => {
  const originalPackagePath = process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH;
  const dir = mkdtempSync(join(tmpdir(), 'learning-forge-gzip-package-'));
  const document = syntheticPackage([SYNTHETIC_V1_SPEC]);
  const json = JSON.stringify(document);
  const required = [requiredFor(SYNTHETIC_V1_SPEC)];
  const ref = { code: SYNTHETIC_V1_SPEC.code, version: SYNTHETIC_V1_SPEC.version };
  const write = (name: string, content: string | Buffer) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  afterEach(() => {
    if (originalPackagePath === undefined)
      delete process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH;
    else process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = originalPackagePath;
  });

  it('loads a gzipped package identically to the plain one', async () => {
    const plain = new PrivateAssessmentPackageStore(write('plain.json', json), required);
    const zipped = new PrivateAssessmentPackageStore(
      write('package.json.gz', gzipSync(json)),
      required,
    );
    expect(await zipped.getBank(ref)).toEqual(await plain.getBank(ref));
  });

  it('detects gzip by magic bytes, not by file name', async () => {
    const zippedPlainName = write('zipped.json', gzipSync(json));
    const plainGzName = write('plain.json.gz', json);
    expect(readPackageText(zippedPlainName)).toBe(json);
    expect(readPackageText(plainGzName)).toBe(json);
    const store = new PrivateAssessmentPackageStore(plainGzName, required);
    expect(await store.getBank(ref)).toBeDefined();
  });

  it('loads a base64-text gzip package (text-only secret-file hosts) like the plain one', async () => {
    const b64 = gzipSync(json).toString('base64');
    expect(readPackageText(write('b64.gz', b64))).toBe(json);
    expect(readPackageText(write('b64-wrapped.gz', `${b64.replace(/(.{76})/g, '$1\n')}\n`))).toBe(
      json,
    );
    const store = new PrivateAssessmentPackageStore(write('b64-store.gz', b64), required);
    expect(await store.getBank(ref)).toBeDefined();
  });

  it('fails closed on corrupt, truncated, over-cap or non-base64 base64-gzip text', () => {
    const b64 = gzipSync(json).toString('base64');
    expect(() =>
      readPackageText(write('b64-bad.gz', `${b64.slice(0, 40)}!!${b64.slice(42)}`)),
    ).toThrow();
    expect(() => readPackageText(write('b64-trunc.gz', b64.slice(0, 60)))).toThrow();
    // Non-canonical padding bits: same bytes, different text.
    expect(() =>
      readPackageText(write('b64-noncanon.gz', 'H4sIAAAAAAAAE6uuBQBDv6ajAgAAAB==')),
    ).toThrow();
    const bomb = gzipSync(Buffer.alloc(MAX_DECOMPRESSED_PACKAGE_BYTES + 1, 0x20)).toString(
      'base64',
    );
    expect(() => readPackageText(write('b64-bomb.gz', bomb))).toThrow();
    expect(() =>
      readPackageText(
        write('b64-huge.gz', `H4sI${'A'.repeat(MAX_DECOMPRESSED_PACKAGE_BYTES * 2)}`),
      ),
    ).toThrow('Private assessment package is too large');
  });

  it('returns plain content byte-for-byte unchanged', () => {
    const text = `${JSON.stringify(document, null, 2)}\n`;
    expect(readPackageText(write('pretty.json', text))).toBe(text);
  });

  it('treats a gzip with a corrupt body as an unavailable store', async () => {
    const good = gzipSync(json);
    const corrupt = Buffer.concat([good.subarray(0, 12), Buffer.alloc(8, 0xff), good.subarray(20)]);
    process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = write('corrupt.gz', corrupt);
    await expect(createAssessmentStore().getBank(ref)).rejects.toEqual(
      expect.objectContaining({ code: 'ASSESSMENT_STORE_UNAVAILABLE' }),
    );
    process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = write(
      'truncated.gz',
      good.subarray(0, 10),
    );
    await expect(createAssessmentStore().getBank(ref)).rejects.toBeInstanceOf(
      AssessmentStoreUnavailableError,
    );
  });

  it('readPackageText returns the intact gzip text and throws on corrupt or truncated gzip', () => {
    const good = gzipSync(json);
    expect(readPackageText(write('control.gz', good))).toBe(json);
    const corrupt = Buffer.concat([good.subarray(0, 12), Buffer.alloc(8, 0xff), good.subarray(20)]);
    expect(() => readPackageText(write('corrupt-direct.gz', corrupt))).toThrow();
    expect(() => readPackageText(write('truncated-direct.gz', good.subarray(0, 10)))).toThrow();
  });

  it('refuses a gzip file larger than the cap before reading it', () => {
    const padded = Buffer.concat([
      gzipSync(json),
      Buffer.alloc(MAX_DECOMPRESSED_PACKAGE_BYTES + 1, 0),
    ]);
    expect(() => readPackageText(write('padded.gz', padded))).toThrow(
      'Private assessment package is too large',
    );
  });

  it('fails closed when the decompressed size exceeds the cap', async () => {
    const bomb = gzipSync(Buffer.alloc(MAX_DECOMPRESSED_PACKAGE_BYTES + 1, 0x20));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const path = write('oversize.gz', bomb);
    expect(() => readPackageText(path)).toThrow();
    process.env.LEARNING_FORGE_ASSESSMENT_PACKAGE_PATH = path;
    await expect(createAssessmentStore().getBank(ref)).rejects.toEqual(
      expect.objectContaining({ code: 'ASSESSMENT_STORE_UNAVAILABLE' }),
    );
  });
});
