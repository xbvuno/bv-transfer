import chalk from 'chalk';
import ora from 'ora';
import { DEFAULT_PORT } from '../constants.js';
import { startShareServer } from '../core/server.js';
import { groupFilesIntoEntries } from '../utils/files.js';
import { formatBytes, getLocalIPv4Addresses } from '../utils/network.js';

export interface RunServeCommandOptions {
  targetPath: string;
  port?: number;
  strictPort?: boolean;
  alias?: string;
  pin?: string;
}

export async function runServeCommand(options: RunServeCommandOptions): Promise<void> {
  const spinner = ora('Scanning path and starting share server...').start();

  try {
    const handle = await startShareServer({
      targetPath: options.targetPath,
      port: options.port,
      strictPort: options.strictPort,
      alias: options.alias,
      pin: options.pin,
      onDownload: (event) => {
        const time = new Date().toLocaleTimeString();
        console.log(
          `${chalk.dim(`[${time}]`)} ${chalk.green('↓')} ${chalk.cyan(event.clientIp)} downloaded ${chalk.bold(event.fileName)} ${chalk.dim(`(${formatBytes(event.size)})`)}`,
        );
      },
    });

    spinner.succeed(chalk.green('Share server is live on the local network!'));

    const addresses = getLocalIPv4Addresses();
    const primaryIp = addresses[0] ?? '127.0.0.1';
    const entries = groupFilesIntoEntries(handle.scan.files);

    console.log();
    console.log(chalk.bold('  Address(es):'));
    if (addresses.length === 0) {
      console.log(`    ${chalk.cyan.bold(`127.0.0.1:${handle.port}`)} ${chalk.dim('(loopback only)')}`);
    } else {
      for (const ip of addresses) {
        console.log(`    ${chalk.cyan.bold(`${ip}:${handle.port}`)}`);
      }
    }

    console.log();
    console.log(`  ${chalk.bold('Host alias:')}  ${handle.info.alias}`);
    console.log(`  ${chalk.bold('Serving:')}     ${handle.scan.rootPath}`);
    console.log(
      `  ${chalk.bold('Contents:')}    ${handle.scan.fileCount} file(s), ${formatBytes(handle.scan.totalSize)}`,
    );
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
    console.log();
    console.log(
      chalk.dim(
        `  Receive on another device: bv-transfer -g   or   bv-transfer -g -f ${fromTarget}`,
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
