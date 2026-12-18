import chalk from 'chalk';
import ora from 'ora';
import { DEFAULT_PORT } from '../constants.js';
import { startShareServer } from '../core/server.js';
import type { DownloadProgressEvent } from '../types.js';
import { groupFilesIntoEntries } from '../utils/files.js';
import { formatBytes, getLocalIPv4Addresses } from '../utils/network.js';

export interface RunServeCommandOptions {
  targetPath: string;
  port?: number;
  strictPort?: boolean;
  alias?: string;
  pin?: string;
  https?: boolean;
  compress?: boolean;
  tar?: boolean;
}

export async function runServeCommand(options: RunServeCommandOptions): Promise<void> {
  const spinner = ora('Scanning path and starting share server...').start();

  const activeTransfers = new Map<string, DownloadProgressEvent>();
  const isTty = Boolean(process.stdout.isTTY);

  const renderActiveLine = () => {
    if (!isTty) return;
    if (activeTransfers.size === 0) {
      process.stdout.write('\r\x1b[2K');
      return;
    }
    const entries = Array.from(activeTransfers.values());
    const primary = entries[entries.length - 1]!;
    const extra = entries.length > 1 ? chalk.dim(` (+${entries.length - 1} active)`) : '';
    const codecLabel = primary.codec ?? 'gzip';
    const compressBadge = primary.compressed ? chalk.magenta(` [${codecLabel}]`) : '';
    const line = `${chalk.cyan('↑')} ${chalk.cyan(primary.clientIp)} ← ${chalk.bold(primary.fileName)} ${chalk.yellow.bold(`${primary.percent}%`)} ${chalk.dim(`(${formatBytes(primary.sentBytes)} / ${formatBytes(primary.totalBytes)})`)}${compressBadge}${extra}`;
    process.stdout.write(`\r\x1b[2K${line}`);
  };

  try {
    const handle = await startShareServer({
      targetPath: options.targetPath,
      port: options.port,
      strictPort: options.strictPort,
      alias: options.alias,
      pin: options.pin,
      https: options.https,
      compress: options.compress,
      tar: options.tar,
      onDownloadProgress: (event) => {
        if (event.done) {
          activeTransfers.delete(event.transferId);
          if (isTty) {
            process.stdout.write('\r\x1b[2K');
          }
          const time = new Date().toLocaleTimeString();
          const codecLabel = event.codec ?? 'gzip';
          const compressBadge = event.compressed ? chalk.magenta(` [${codecLabel}]`) : '';
          console.log(
            `${chalk.green('✔')} ${chalk.dim(`[${time}]`)} ${chalk.cyan(event.clientIp)} ← ${chalk.bold(event.fileName)} ${chalk.green('100%')} ${chalk.dim(`(${formatBytes(event.totalBytes)})`)}${compressBadge}`,
          );
          renderActiveLine();
        } else {
          activeTransfers.set(event.transferId, event);
          renderActiveLine();
        }
      },
    });

    spinner.succeed(chalk.green('Share server is live on the local network!'));

    const addresses = getLocalIPv4Addresses();
    const primaryIp = addresses[0] ?? '127.0.0.1';
    const entries = groupFilesIntoEntries(handle.scan.files);
    const scheme = handle.protocol;

    console.log();
    console.log(chalk.bold('  Address(es):'));
    if (addresses.length === 0) {
      console.log(
        `    ${chalk.cyan.bold(`${scheme}://127.0.0.1:${handle.port}`)} ${chalk.dim('(loopback only)')}`,
      );
    } else {
      for (const ip of addresses) {
        console.log(`    ${chalk.cyan.bold(`${scheme}://${ip}:${handle.port}`)}`);
      }
    }

    console.log();
    console.log(`  ${chalk.bold('Host alias:')}  ${handle.info.alias}`);
    console.log(`  ${chalk.bold('Serving:')}     ${handle.scan.rootPath}`);
    console.log(
      `  ${chalk.bold('Contents:')}    ${handle.scan.fileCount} file(s), ${formatBytes(handle.scan.totalSize)}`,
    );
    if (handle.protocol === 'https') {
      console.log(
        `  ${chalk.bold('Security:')}    ${chalk.green('HTTPS (self-signed TLS)')} ${chalk.dim(`fp:${handle.info.fingerprint.slice(0, 12)}…`)}`,
      );
    }
    if (options.compress) {
      console.log(`  ${chalk.bold('Compression:')} ${chalk.magenta('zstd / gzip enabled (Node 24 native streaming)')}`);
    }
    if (options.tar && handle.scan.isDirectory) {
      console.log(`  ${chalk.bold('Tar stream:')}  ${chalk.cyan('enabled (single-request folder streaming)')}`);
    }
    if (options.pin) {
      console.log(`  ${chalk.bold('PIN:')}         ${chalk.yellow(options.pin)}`);
    }

    if (entries.length > 0) {
      console.log();
      console.log(chalk.bold('  Exposed items:'));
      const preview = entries.slice(0, 10);
      for (const entry of preview) {
        const label =
          entry.kind === 'folder'
            ? `${chalk.blue.bold(entry.name)} ${chalk.dim(`(${entry.fileCount} files, ${formatBytes(entry.totalSize)})`)}`
            : `${entry.name} ${chalk.dim(`(${formatBytes(entry.totalSize)})`)}`;
        console.log(`    - ${label}`);
      }
      if (entries.length > preview.length) {
        console.log(chalk.dim(`    ... and ${entries.length - preview.length} more`));
      }
    }

    const fromTarget =
      handle.port === DEFAULT_PORT ? primaryIp : `${primaryIp}:${handle.port}`;
    const httpsFlag = handle.protocol === 'https' ? ' --https' : '';
    console.log();
    console.log(
      chalk.dim(
        `  Receive on another device: bv-transfer -g   or   bv-transfer -g -f ${fromTarget}${httpsFlag}`,
      ),
    );
    console.log(chalk.dim('  Press Ctrl+C to stop serving.\n'));

    const shutdown = async () => {
      console.log(chalk.dim('\nShutting down share server...'));
      await handle.close();
      process.exit(0);
    };

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  } catch (err) {
    spinner.fail(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}
