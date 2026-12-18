import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from '../src/constants.js';
import {
  createProgram,
  parseConcurrencyOption,
  parsePortOption,
  parseTimeoutOption,
} from '../src/program.js';

describe('CLI argument parsing', () => {
  it('parses --serve (-s) with optional --port (-p), --name (-n), and --pin', async () => {
    const onServe = vi.fn();
    const onGet = vi.fn();
    const program = createProgram({ onServe, onGet });
    program.exitOverride();

    await program.parseAsync([
      'node',
      'bv-transfer',
      '-s',
      './my-folder',
      '-p',
      '7000',
      '-n',
      'StudioPC',
      '--pin',
      '1234',
    ]);

    expect(onGet).not.toHaveBeenCalled();
    expect(onServe).toHaveBeenCalledWith({
      targetPath: './my-folder',
      port: 7000,
      strictPort: true,
      alias: 'StudioPC',
      pin: '1234',
    });
  });

  it('sets strictPort=false when --serve is called without --port', async () => {
    const onServe = vi.fn();
    const onGet = vi.fn();
    const program = createProgram({ onServe, onGet });
    program.exitOverride();

    await program.parseAsync(['node', 'bv-transfer', '--serve', './file.txt']);

    expect(onServe).toHaveBeenCalledWith({
      targetPath: './file.txt',
      port: undefined,
      strictPort: false,
      alias: undefined,
      pin: undefined,
    });
  });

  it('parses --get (-g) with default "." destination and optional --from (-f)', async () => {
    const onServe = vi.fn();
    const onGet = vi.fn();
    const program = createProgram({ onServe, onGet });
    program.exitOverride();

    await program.parseAsync(['node', 'bv-transfer', '-g', '-f', '192.168.1.5']);

    expect(onServe).not.toHaveBeenCalled();
    expect(onGet).toHaveBeenCalledWith({
      destination: '.',
      from: '192.168.1.5',
      timeout: undefined,
      pin: undefined,
    });
  });

  it('parses --get <path> with --from <ip:port>, --timeout (-t), and --pin', async () => {
    const onServe = vi.fn();
    const onGet = vi.fn();
    const program = createProgram({ onServe, onGet });
    program.exitOverride();

    await program.parseAsync([
      'node',
      'bv-transfer',
      '--get',
      './downloads',
      '--from',
      '192.168.1.5:6687',
      '-t',
      '2500',
      '--pin',
      '9999',
    ]);

    expect(onGet).toHaveBeenCalledWith({
      destination: './downloads',
      from: '192.168.1.5:6687',
      timeout: 2500,
      pin: '9999',
    });
  });

  it('rejects combining --serve and --get together', async () => {
    const onServe = vi.fn();
    const onGet = vi.fn();
    const program = createProgram({ onServe, onGet });
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });

    await expect(
      program.parseAsync(['node', 'bv-transfer', '-s', './a', '-g', './b']),
    ).rejects.toThrow();
  });

  it('parses -c/--compress, --tar, --https, -o/--overwrite, and --concurrency flags', async () => {
    const onServe = vi.fn();
    const onGet = vi.fn();
    const program = createProgram({ onServe, onGet });
    program.exitOverride();

    await program.parseAsync([
      'node',
      'bv-transfer',
      '-s',
      './dir',
      '-c',
      '--tar',
      '--https',
    ]);

    expect(onServe).toHaveBeenCalledWith(
      expect.objectContaining({
        targetPath: './dir',
        compress: true,
        tar: true,
        https: true,
      }),
    );

    const programGet = createProgram({ onServe, onGet });
    programGet.exitOverride();
    await programGet.parseAsync([
      'node',
      'bv-transfer',
      '-g',
      './out',
      '-c',
      '--tar',
      '--https',
      '-o',
      '--concurrency',
      '8',
    ]);

    expect(onGet).toHaveBeenCalledWith(
      expect.objectContaining({
        destination: './out',
        compress: true,
        tar: true,
        https: true,
        overwrite: true,
        concurrency: 8,
      }),
    );
  });

  it('validates port, timeout, and concurrency parsers', () => {
    expect(parsePortOption('6686')).toBe(6686);
    expect(() => parsePortOption('abc')).toThrow();
    expect(() => parsePortOption('0')).toThrow();
    expect(() => parsePortOption('70000')).toThrow();

    expect(parseTimeoutOption('1500')).toBe(1500);
    expect(() => parseTimeoutOption('50')).toThrow();
    expect(() => parseTimeoutOption('abc')).toThrow();

    expect(DEFAULT_CONCURRENCY).toBe(Math.max(1, os.availableParallelism()));
    expect(parseConcurrencyOption('4')).toBe(4);
    expect(parseConcurrencyOption('32')).toBe(32);
    expect(() => parseConcurrencyOption('0')).toThrow();
    expect(() => parseConcurrencyOption(String(MAX_CONCURRENCY + 1))).toThrow();
    expect(() => parseConcurrencyOption('abc')).toThrow();
  });
});
