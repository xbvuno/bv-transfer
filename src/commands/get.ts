import path from 'node:path';
import { checkbox, confirm, password, Separator } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_PORT,
} from '../constants.js';
import {
  downloadFilesParallel,
  downloadFolderTar,
  fetchHostManifest,
  verifyReceivedFolder,
} from '../core/client.js';
import { discoverHosts } from '../core/discovery.js';
import type { DiscoveredHost, SelectableEntry } from '../types.js';
import { formatBytes, parseHostAddress } from '../utils/network.js';
import { symbols } from '../utils/ui.js';

export interface RunGetCommandOptions {
  destination: string;
  from?: string;
  timeout?: number;
  pin?: string;
  overwrite?: boolean;
  concurrency?: number;
}

interface SelectedTarget {
  host: DiscoveredHost;
  entry: SelectableEntry;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.round(totalSeconds % 60);
  return `${mins}m ${secs}s`;
}

function formatTotalProgressBar(receivedBytes: number, totalBytes: number): string {
  const pct = totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : 100;
  const bytesText = `(${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)})`;
  const plainLabel = `[Total ${pct}% ${bytesText}]`;
  const cols = Math.max(40, process.stdout.columns || 80);
  const barWidth = Math.max(8, cols - plainLabel.length - 2);
  const filled = Math.round((pct / 100) * barWidth);
  const empty = Math.max(0, barWidth - filled);
  return `${chalk.cyan.bold(`[Total ${pct}%`)} ${chalk.dim(`${bytesText}]`)} ${chalk.cyan('█'.repeat(filled))}${chalk.dim('░'.repeat(empty))}`;
}

async function fetchManifestInteractive(
  ip: string,
  port: number,
  options: { pin?: string; protocol?: 'http' | 'https' },
  spinner?: ReturnType<typeof ora>,
): Promise<DiscoveredHost | null> {
  try {
    return await fetchHostManifest(ip, port, options);
  } catch (err) {
    if (!(err instanceof Error) || err.name !== 'AuthError') {
      throw err;
    }

    spinner?.stop();
    let lastError: Error = err;

    for (let attempt = 1; attempt <= 3; attempt++) {
      let enteredPin: string;
      try {
        enteredPin = await password({
          message:
            attempt === 1
              ? `Host ${ip}:${port} requires a PIN:`
              : `Invalid PIN for ${ip}:${port}. Try again (${attempt}/3):`,
          mask: '*',
        });
      } catch (promptErr) {
        if (promptErr instanceof Error && promptErr.name === 'ExitPromptError') {
          return null;
        }
        throw promptErr;
      }

      try {
        return await fetchHostManifest(ip, port, {
          ...options,
          pin: enteredPin,
        });
      } catch (retryErr) {
        if (retryErr instanceof Error && retryErr.name === 'AuthError') {
          lastError = retryErr;
          continue;
        }
        throw retryErr;
      }
    }

    throw lastError;
  }
}

export async function runGetCommand(options: RunGetCommandOptions): Promise<void> {
  const destDir = path.resolve(options.destination || '.');
  const hosts: DiscoveredHost[] = [];

  if (options.from) {
    const trimmedFrom = options.from.trim().toLowerCase();
    const explicitProtocol: 'http' | 'https' | undefined = trimmedFrom.startsWith('https://')
      ? 'https'
      : trimmedFrom.startsWith('http://')
        ? 'http'
        : undefined;

    let parsed: { host: string; port: number };
    try {
      parsed = parseHostAddress(options.from, DEFAULT_PORT);
    } catch (err) {
      console.error(chalk.red(err instanceof Error ? err.message : String(err)));
      process.exitCode = 1;
      return;
    }

    const spinner = ora({
      spinner: 'dots',
      text: `Connecting to ${parsed.host}:${parsed.port}...`,
    }).start();
    try {
      const host = await fetchManifestInteractive(
        parsed.host,
        parsed.port,
        {
          pin: options.pin,
          protocol: explicitProtocol,
        },
        spinner,
      );
      if (!host) {
        console.log(chalk.dim('\nPIN entry cancelled.'));
        return;
      }
      hosts.push(host);
      spinner.stopAndPersist({
        symbol: chalk.green(symbols.tick),
        text: `Connected to ${chalk.cyan(`${host.protocol}://${host.ip}:${host.port}`)} (${host.info.alias})`,
      });
    } catch (err) {
      spinner.stopAndPersist({
        symbol: chalk.red(symbols.cross),
        text: chalk.red(err instanceof Error ? err.message : String(err)),
      });
      process.exitCode = 1;
      return;
    }
  } else {
    const timeoutMs = options.timeout ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    const spinner = ora({
      spinner: 'dots',
      text: `Scanning local network for hosts (${timeoutMs}ms)...`,
    }).start();

    try {
      const peers = await discoverHosts({ timeoutMs });
      if (peers.length === 0) {
        spinner.stopAndPersist({
          symbol: chalk.yellow(symbols.warning),
          text: chalk.yellow('No active hosts found on the local network.'),
        });
        console.log(
          chalk.dim(
            '  Tip: Make sure another device is running "bv-transfer -s <path>", or specify a host directly with "-f <ip>".',
          ),
        );
        return;
      }

      spinner.text = `Found ${peers.length} host(s). Fetching available files...`;

      const settled = await Promise.allSettled(
        peers.map((peer) =>
          fetchHostManifest(peer.ip, peer.port, {
            pin: options.pin,
            protocol: peer.info.protocol,
          }),
        ),
      );

      const authRequiredPeers: typeof peers = [];
      for (let i = 0; i < settled.length; i++) {
        const result = settled[i]!;
        if (result.status === 'fulfilled') {
          hosts.push(result.value);
        } else if (result.reason instanceof Error && result.reason.name === 'AuthError') {
          const peer = peers[i];
          if (peer) authRequiredPeers.push(peer);
        }
      }

      // Prompt interactively for any discovered host protected by a PIN
      if (authRequiredPeers.length > 0) {
        spinner.stop();
        for (const peer of authRequiredPeers) {
          try {
            const unlocked = await fetchManifestInteractive(peer.ip, peer.port, {
              protocol: peer.info.protocol,
            });
            if (unlocked) {
              hosts.push(unlocked);
            }
          } catch (pinErr) {
            console.error(
              chalk.yellow(
                `  Skipped ${peer.ip}:${peer.port}: ${pinErr instanceof Error ? pinErr.message : String(pinErr)}`,
              ),
            );
          }
        }
      }

      if (hosts.length === 0) {
        spinner.stopAndPersist({
          symbol: chalk.red(symbols.cross),
          text: chalk.red(
            'Discovered host(s), but could not retrieve file lists (check firewall or PIN).',
          ),
        });
        process.exitCode = 1;
        return;
      }

      spinner.stopAndPersist({
        symbol: chalk.green(symbols.tick),
        text: `Discovered ${hosts.length} host(s) on the network.`,
      });
    } catch (err) {
      spinner.stopAndPersist({
        symbol: chalk.red(symbols.cross),
        text: chalk.red(err instanceof Error ? err.message : String(err)),
      });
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
    const tlsBadge = host.protocol === 'https' ? chalk.green(' [HTTPS]') : '';
    const header = `${chalk.cyan.bold(`${host.ip}:${host.port}`)} ${chalk.dim(`(${host.info.alias})`)}${tlsBadge}:`;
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
      theme: {
        icon: {
          checked: chalk.green(symbols.radioOn),
          unchecked: symbols.radioOff,
          cursor: chalk.cyan(symbols.pointer),
        },
      },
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

  const hasFolders = selected.some((target) => target.entry.kind === 'folder');
  let useTar = false;
  let useCompress = false;

  try {
    if (hasFolders) {
      useTar = await confirm({
        message: 'Receive selected folder(s) as a single tar stream? (fastest for many small files)',
        default: false,
      });
    }

    useCompress = await confirm({
      message: useTar
        ? 'Enable streaming compression (zstd / gzip)?'
        : 'Compress files on-the-fly with zstd / gzip? (auto-skips already-compressed media & archives)',
      default: false,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'ExitPromptError') {
      console.log(chalk.dim('\nSelection cancelled.'));
      return;
    }
    throw err;
  }

  const tarTargets: SelectedTarget[] = [];
  const nonTarFolderTargets: SelectedTarget[] = [];
  const fileTasks: Array<{ host: DiscoveredHost; file: SelectableEntry['files'][number] }> = [];

  for (const target of selected) {
    if (target.entry.kind === 'folder' && useTar) {
      tarTargets.push(target);
    } else {
      if (target.entry.kind === 'folder') {
        nonTarFolderTargets.push(target);
      }
      for (const file of target.entry.files) {
        fileTasks.push({ host: target.host, file });
      }
    }
  }

  let downloadedFiles = 0;
  let skippedFiles = 0;
  let errorCount = 0;
  let totalBytes = 0;
  const transferStartedAt = Date.now();
  const verifiedHashesBySession = new Map<string, Map<string, string>>();

  console.log();

  // 1. Stream folders via tar when selected interactively
  for (const { host, entry } of tarTargets) {
    const tarSpinner = ora({
      spinner: 'dots',
      text: `Streaming ${chalk.blue.bold(entry.name)} via tar ${chalk.dim(`(${entry.fileCount} files, ${formatBytes(entry.totalSize)})`)}...`,
    }).start();
    try {
      const result = await downloadFolderTar(host, entry, destDir, {
        compress: useCompress,
        overwrite: options.overwrite,
        onProgress: (received, total) => {
          const pct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 100;
          tarSpinner.text = `Streaming ${chalk.blue.bold(entry.name)} via tar ${chalk.cyan(`${pct}%`)} ${chalk.dim(`(${formatBytes(received)})`)}`;
        },
      });
      downloadedFiles += result.fileCount;
      totalBytes += result.totalSize;
      const modeTag =
        result.codec === 'zstd'
          ? chalk.magenta('tar.zst')
          : result.codec === 'gzip'
            ? chalk.magenta('tar.gz')
            : chalk.cyan('tar');
      tarSpinner.stopAndPersist({
        symbol: chalk.green(symbols.tick),
        text: `Extracted ${chalk.green(entry.name)} ${chalk.dim(`(${result.fileCount} files, ${formatBytes(result.totalSize)}) [${modeTag}]`)}`,
      });
    } catch (err) {
      errorCount += 1;
      process.exitCode = 1;
      tarSpinner.stopAndPersist({
        symbol: chalk.red(symbols.cross),
        text: chalk.red(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  // 2. Download remaining individual files / non-tar folders concurrently
  if (fileTasks.length > 0) {
    const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    const totalTargetBytes = fileTasks.reduce((sum, t) => sum + t.file.size, 0);
    const fileBytesMap = new Map<string, number>();

    const taskKey = (host: DiscoveredHost, fileId: string) => `${host.ip}:${host.port}:${fileId}`;

    const isTty = Boolean(process.stdout.isTTY);
    let completedCount = 0;
    let renderedBottomLines = 0;
    let spinnerFrameIdx = 0;
    let activeFileLine = `Downloading ${fileTasks.length} file(s) (concurrency: ${Math.min(concurrency, fileTasks.length)})...`;

    const computeReceivedTotal = () => {
      let sum = 0;
      for (const bytes of fileBytesMap.values()) {
        sum += bytes;
      }
      return Math.min(sum, totalTargetBytes);
    };

    const clearBottomBlock = () => {
      if (!isTty || renderedBottomLines === 0) return;
      process.stdout.write(`\x1b[${renderedBottomLines}A\r\x1b[J`);
      renderedBottomLines = 0;
    };

    const renderBottomBlock = () => {
      if (!isTty) return;
      clearBottomBlock();
      const frame = SPINNER_FRAMES[spinnerFrameIdx % SPINNER_FRAMES.length]!;
      const line1 = `${chalk.cyan(frame)} ${activeFileLine}`;
      const line2 = formatTotalProgressBar(computeReceivedTotal(), totalTargetBytes);
      process.stdout.write(`${line1}\n${line2}\n`);
      renderedBottomLines = 2;
    };

    renderBottomBlock();
    const spinTimer = isTty
      ? setInterval(() => {
          spinnerFrameIdx = (spinnerFrameIdx + 1) % SPINNER_FRAMES.length;
          renderBottomBlock();
        }, 80)
      : null;

    let lastRenderTime = 0;

    try {

    const { succeeded, failed } = await downloadFilesParallel(fileTasks, destDir, {
      concurrency,
      compress: useCompress,
      overwrite: options.overwrite,
      onFileProgress: (task, received, total) => {
        fileBytesMap.set(taskKey(task.host, task.file.id), Math.min(received, task.file.size));
        const now = Date.now();
        if (now - lastRenderTime >= 80) {
          lastRenderTime = now;
          const filePct = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 100;
          activeFileLine = `Downloading ${chalk.bold(task.file.fileName)} ${chalk.yellow.bold(`${filePct}%`)} ${chalk.dim(`(${formatBytes(received)} / ${formatBytes(total)})`)}`;
          renderBottomBlock();
        }
      },
      onFileComplete: (result) => {
        completedCount += 1;
        // Mark full file size toward total progress (for both downloaded and skipped files)
        const matchingTask = fileTasks.find(
          (t) => t.file.id === result.file.id && t.file.fileName === result.file.fileName,
        );
        if (matchingTask) {
          fileBytesMap.set(taskKey(matchingTask.host, matchingTask.file.id), result.file.size);
          if (result.verified && result.sha256) {
            let map = verifiedHashesBySession.get(matchingTask.host.sessionId);
            if (!map) {
              map = new Map<string, string>();
              verifiedHashesBySession.set(matchingTask.host.sessionId, map);
            }
            map.set(result.file.id, result.sha256);
          }
        }

        clearBottomBlock();
        if (result.skipped) {
          skippedFiles += 1;
          console.log(
            `${chalk.yellow(symbols.arrowRight)} ${chalk.yellow('Skipped')} ${result.file.fileName} ${chalk.dim('(same sha256 | use -o to force)')}`,
          );
        } else {
          downloadedFiles += 1;
          totalBytes += result.file.size;
          const tags: string[] = [];
          if (result.verified) tags.push(chalk.green(`sha256 ${symbols.tick}`));
          if (result.compressed) tags.push(chalk.magenta(result.codec ?? 'gzip'));
          const suffix = tags.length > 0 ? ` ${chalk.dim(`[${tags.join(', ')}]`)}` : '';
          console.log(
            `${chalk.green(symbols.tick)} Downloaded ${chalk.green(result.file.fileName)} ${chalk.dim(`(${formatBytes(result.file.size)})`)}${suffix}`,
          );
        }
        if (completedCount < fileTasks.length) {
          activeFileLine = `Downloading ${completedCount}/${fileTasks.length} file(s)...`;
          renderBottomBlock();
        }
      },
      onFileError: (task, error) => {
        completedCount += 1;
        errorCount += 1;
        clearBottomBlock();
        console.log(`${chalk.red(symbols.cross)} ${chalk.red(`${task.file.fileName}: ${error.message}`)}`);
        process.exitCode = 1;
        if (completedCount < fileTasks.length) {
          activeFileLine = `Downloading ${completedCount}/${fileTasks.length} file(s)...`;
          renderBottomBlock();
        }
      },
    });

    void succeeded;
    void failed;
    } finally {
      if (spinTimer) clearInterval(spinTimer);
      clearBottomBlock();
    }

    // Print final completed total bar
    console.log(formatTotalProgressBar(computeReceivedTotal(), totalTargetBytes));
  }

  // 3. End-to-end cryptographic authenticity verification for every received folder (with or without tar)
  const foldersToVerify = [...tarTargets, ...nonTarFolderTargets];
  for (const { host, entry } of foldersToVerify) {
    const verifySpinner = ora({
      spinner: 'dots',
      text: `Verifying authenticity of folder ${chalk.blue.bold(entry.name)}...`,
    }).start();
    try {
      const isTar = tarTargets.some((t) => t.host === host && t.entry === entry);
      const verification = await verifyReceivedFolder(host, entry, destDir, {
        // For tar extractions, compute SHA-256 directly from disk for every extracted file
        knownHashes: isTar ? undefined : verifiedHashesBySession.get(host.sessionId),
        concurrency: options.concurrency,
      });

      if (verification.authentic) {
        const emptyNote =
          verification.emptyDirCount > 0 ? `, ${verification.emptyDirCount} empty dir(s)` : '';
        verifySpinner.stopAndPersist({
          symbol: chalk.green(symbols.tick),
          text: `Folder ${chalk.green.bold(verification.folderName)} verified authentic ${chalk.dim(`(tree SHA-256: ${verification.localDigest.slice(0, 12)}${symbols.ellipsis} ${symbols.line} ${verification.fileCount} file(s)${emptyNote})`)}`,
        });
      } else {
        errorCount += 1;
        process.exitCode = 1;
        const reasons: string[] = [];
        if (verification.missingFiles.length > 0) {
          reasons.push(`${verification.missingFiles.length} missing file(s)`);
        }
        if (verification.mismatchedFiles.length > 0) {
          reasons.push(`${verification.mismatchedFiles.length} corrupted/mismatched file(s)`);
        }
        if (verification.missingDirs.length > 0) {
          reasons.push(`${verification.missingDirs.length} missing dir(s)`);
        }
        if (verification.leftoverPartFiles.length > 0) {
          reasons.push(`${verification.leftoverPartFiles.length} leftover .bvpart file(s)`);
        }
        verifySpinner.stopAndPersist({
          symbol: chalk.red(symbols.cross),
          text: chalk.red(
            `Folder ${verification.folderName} authenticity check FAILED (${reasons.join(', ') || 'tree digest mismatch'}).`,
          ),
        });
      }
    } catch (err) {
      verifySpinner.stopAndPersist({
        symbol: chalk.yellow(symbols.warning),
        text: chalk.yellow(
          `Could not verify folder digest for ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      });
    }
  }

  console.log();
  const skipNote = skippedFiles > 0 ? `, ${skippedFiles} skipped` : '';
  const elapsed = formatDuration(Date.now() - transferStartedAt);
  if (errorCount === 0) {
    console.log(
      chalk.green.bold(
        `Done! Downloaded ${downloadedFiles} file(s) (${formatBytes(totalBytes)})${skipNote} in ${elapsed} into ${destDir}`,
      ),
    );
  } else {
    console.log(
      chalk.yellow.bold(
        `Finished with ${errorCount} error(s): downloaded ${downloadedFiles} file(s) (${formatBytes(totalBytes)})${skipNote} in ${elapsed} into ${destDir}`,
      ),
    );
  }
}
