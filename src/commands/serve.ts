import chalk from 'chalk';
import ora from 'ora';
import { startShareServer } from '../core/server.js';
import type { DownloadProgressEvent } from '../types.js';
import { groupFilesIntoEntries } from '../utils/files.js';
import { formatBytes, getLocalIPv4Addresses } from '../utils/network.js';
import { symbols } from '../utils/ui.js';

export interface RunServeCommandOptions {
  targetPath: string;
  port?: number;
  strictPort?: boolean;
  alias?: string;
  pin?: string;
  http?: boolean;
}

export async function runServeCommand(options: RunServeCommandOptions): Promise<void> {
  const spinner = ora({
    spinner: 'dots',
    text: 'Scanning path and starting share server...',
  }).start();

  const activeTransfers = new Map<string, DownloadProgressEvent>();
  const isTty = Boolean(process.stdout.isTTY);
  let renderedActiveLines = 0;

  const clearActiveBlock = () => {
    if (!isTty || renderedActiveLines === 0) return;
    process.stdout.write(`\x1b[${renderedActiveLines}A\r\x1b[J`);
    renderedActiveLines = 0;
  };

  const renderActiveBlock = () => {
    if (!isTty) return;
    clearActiveBlock();
    if (activeTransfers.size === 0) return;

    const lines: string[] = [];
    for (const transfer of activeTransfers.values()) {
      const codecLabel = transfer.codec ?? 'gzip';
      const compressBadge = transfer.compressed ? chalk.magenta(` [${codecLabel}]`) : '';
      lines.push(
        `${chalk.cyan(symbols.arrowUp)} ${chalk.cyan(transfer.clientIp)} ${symbols.arrowLeft} ${chalk.bold(transfer.fileName)} ${chalk.yellow.bold(`${transfer.percent}%`)} ${chalk.dim(`(${formatBytes(transfer.sentBytes)} / ${formatBytes(transfer.totalBytes)})`)}${compressBadge}`,
      );
    }

    process.stdout.write(`${lines.join('\n')}\n`);
    renderedActiveLines = lines.length;
  };

  try {
    const handle = await startShareServer({
      targetPath: options.targetPath,
      port: options.port,
      strictPort: options.strictPort,
      alias: options.alias,
      pin: options.pin,
      https: !options.http,
      onScanProgress: (fileCount, totalSize) => {
        spinner.text = `Scanning path... ${fileCount.toLocaleString()} file(s) (${formatBytes(totalSize)})`;
      },
      onDownloadProgress: (event) => {
        if (event.done) {
          clearActiveBlock();
          activeTransfers.delete(event.transferId);
          const time = new Date().toLocaleTimeString();
          const codecLabel = event.codec ?? 'gzip';
          const compressBadge = event.compressed ? chalk.magenta(` [${codecLabel}]`) : '';
          console.log(
            `${chalk.green(symbols.tick)} ${chalk.dim(`[${time}]`)} ${chalk.cyan(event.clientIp)} ${symbols.arrowLeft} ${chalk.bold(event.fileName)} ${chalk.green('100%')} ${chalk.dim(`(${formatBytes(event.totalBytes)})`)}${compressBadge}`,
          );
          renderActiveBlock();
        } else {
          activeTransfers.set(event.transferId, event);
          renderActiveBlock();
        }
      },
    });

    spinner.stop();
    console.log(chalk.green.bold('Share server is live on the local network'));

    const addresses = getLocalIPv4Addresses();
    const entries = groupFilesIntoEntries(handle.scan.files, handle.scan.emptyDirs);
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
    if (handle.scan.skippedCount > 0) {
      console.log(
        `  ${chalk.yellow(`${symbols.warning} Skipped:`)}   ${chalk.yellow(`${handle.scan.skippedCount} unreadable item(s) (permission denied)`)}`,
      );
    }
    if (handle.protocol === 'https') {
      console.log(
        `  ${chalk.bold('Security:')}    ${chalk.green('HTTPS (self-signed TLS)')} ${chalk.dim(`fp:${handle.info.fingerprint.slice(0, 12)}${symbols.ellipsis}`)}`,
      );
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
        console.log(`    ${symbols.bullet} ${label}`);
      }
      if (entries.length > preview.length) {
        console.log(chalk.dim(`    ... and ${entries.length - preview.length} more`));
      }
    }

    console.log();
    console.log(
      `  ${chalk.dim('Receive on another device:')} ${chalk.yellow.bold('bv-transfer -g')}`,
    );
    console.log(chalk.dim('  Press Ctrl+C to stop serving.\n'));

    const shutdown = async () => {
      clearActiveBlock();
      console.log(chalk.dim('\nShutting down share server...'));
      await handle.close();
      process.exit(0);
    };

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  } catch (err) {
    spinner.stopAndPersist({
      symbol: chalk.red(symbols.cross),
      text: chalk.red(err instanceof Error ? err.message : String(err)),
    });
    process.exitCode = 1;
  }
}
