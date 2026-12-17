import path from 'node:path';
import { checkbox, Separator } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import { DEFAULT_DISCOVERY_TIMEOUT_MS, DEFAULT_PORT } from '../constants.js';
import { downloadFile, fetchHostManifest } from '../core/client.js';
import { discoverHosts } from '../core/discovery.js';
import type { DiscoveredHost, SelectableEntry } from '../types.js';
import { formatBytes, parseHostAddress } from '../utils/network.js';

export interface RunGetCommandOptions {
  destination: string;
  from?: string;
  timeout?: number;
  pin?: string;
}

interface SelectedTarget {
  host: DiscoveredHost;
  entry: SelectableEntry;
}

export async function runGetCommand(options: RunGetCommandOptions): Promise<void> {
  const destDir = path.resolve(options.destination || '.');
  const hosts: DiscoveredHost[] = [];

  if (options.from) {
    let parsed: { host: string; port: number };
    try {
      parsed = parseHostAddress(options.from, DEFAULT_PORT);
    } catch (err) {
      console.error(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
      return;
    }

    const spinner = ora(`Connecting to ${parsed.host}:${parsed.port}...`).start();
    try {
      const host = await fetchHostManifest(parsed.host, parsed.port, { pin: options.pin });
      hosts.push(host);
      spinner.succeed(`Connected to ${chalk.cyan(`${host.ip}:${host.port}`)} (${host.info.alias})`);
    } catch (err) {
      spinner.fail(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
      return;
    }
  } else {
    const timeoutMs = options.timeout ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const spinner = ora(`Scanning local network for hosts (${timeoutMs}ms)...`).start();

    try {
      const peers = await discoverHosts({ timeoutMs });
      if (peers.length === 0) {
        spinner.warn(chalk.yellow('No active hosts found on the local network.'));
        console.log(
          chalk.dim(
            '  Tip: Make sure another device is running "bv-transfer -s <path>", or specify a host directly with "-f <ip>".',
          ),
        );
        return;
      }

      spinner.text = `Found ${peers.length} host(s). Fetching available files...`;

      const settled = await Promise.allSettled(
        peers.map((peer) => fetchHostManifest(peer.ip, peer.port, { pin: options.pin })),
      );

      for (const result of settled) {
        if (result.status === 'fulfilled') {
          hosts.push(result.value);
        }
      }

      if (hosts.length === 0) {
        spinner.fail(
          chalk.red(
            'Discovered host(s), but could not retrieve file lists (check firewall or --pin).',
          ),
        );
        process.exitCode = 1;
        return;
      }

      spinner.succeed(`Discovered ${hosts.length} host(s) on the network.`);
    } catch (err) {
      spinner.fail(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
      return;
    }
  }

  const totalEntries = hosts.reduce((sum, h) => sum + h.entries.length, 0);
  if (totalEntries === 0) {
    console.log(chalk.yellow('\nThe discovered host(s) are not sharing any files.'));
    return;
  }

  const choices: Array<Separator | { name: string; value: SelectedTarget }> = [];
  for (const host of hosts) {
    const header = `${chalk.cyan.bold(`${host.ip}:${host.port}`)} ${chalk.dim(`(${host.info.alias})`)}:`;
    choices.push(new Separator(header));

    if (host.entries.length === 0) {
      choices.push(new Separator(chalk.dim('   (empty)')));
      continue;
    }

    for (const entry of host.entries) {
      const label =
        entry.kind === 'folder'
          ? `  ${chalk.blue.bold(entry.name)} ${chalk.dim(`(${entry.fileCount} files, ${formatBytes(entry.totalSize)})`)}`
          : `  ${entry.name} ${chalk.dim(`(${formatBytes(entry.totalSize)})`)}`;

      choices.push({
        name: label,
        value: { host, entry },
      });
    }
  }

  console.log();
  let selected: SelectedTarget[];
  try {
    selected = await checkbox<SelectedTarget>({
      message: `Select files or folders to download to ${chalk.bold(destDir)}:`,
      choices,
      pageSize: 15,
      loop: false,
      validate: (items) =>
        items.length > 0 ? true : 'Select at least one file or folder using Space, then press Enter.',
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ExitPromptError') {
      console.log(chalk.dim('\nSelection cancelled.'));
      return;
    }
    throw err;
  }

  const filesToDownload = selected.flatMap(({ host, entry }) =>
    entry.files.map((file) => ({ host, file })),
  );

  console.log();
  let downloadedFiles = 0;
  let downloadedBytes = 0;

  for (const { host, file } of filesToDownload) {
    const dlSpinner = ora(
      `Downloading ${chalk.bold(file.fileName)} ${chalk.dim(`from ${host.ip}:${host.port}`)}...`,
    ).start();

    try {
      await downloadFile(host, file, destDir, (received, total) => {
        const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 100;
        dlSpinner.text = `Downloading ${chalk.bold(file.fileName)} ${chalk.cyan(`${pct}%`)} ${chalk.dim(`(${formatBytes(received)} / ${formatBytes(total)})`)}`;
      });

      downloadedFiles += 1;
      downloadedBytes += file.size;
      dlSpinner.succeed(
        `Downloaded ${chalk.green(file.fileName)} ${chalk.dim(`(${formatBytes(file.size)})`)}`,
      );
    } catch (err) {
      dlSpinner.fail(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
    }
  }

  console.log();
  console.log(
    chalk.green.bold(
      `Done! Downloaded ${downloadedFiles}/${filesToDownload.length} file(s) (${formatBytes(downloadedBytes)}) into ${destDir}`,
    ),
  );
}
