import { Command, InvalidArgumentError } from 'commander';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_CONCURRENCY,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_PORT,
  MAX_CONCURRENCY,
} from './constants.js';
import { runGetCommand, type RunGetCommandOptions } from './commands/get.js';
import { runServeCommand, type RunServeCommandOptions } from './commands/serve.js';

export interface CliHandlers {
  onServe: (options: RunServeCommandOptions) => Promise<void> | void;
  onGet: (options: RunGetCommandOptions) => Promise<void> | void;
}

export function parsePortOption(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new InvalidArgumentError(`Port must be an integer between 1 and 65535 (got "${value}").`);
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new InvalidArgumentError(`Port must be between 1 and 65535 (got "${value}").`);
  }
  return parsed;
}

export function parseTimeoutOption(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new InvalidArgumentError(`Timeout must be a positive integer in milliseconds (got "${value}").`);
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 60000) {
    throw new InvalidArgumentError(`Timeout must be between 100 and 60000 ms (got "${value}").`);
  }
  return parsed;
}

export function parseConcurrencyOption(value: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new InvalidArgumentError(
      `Concurrency must be an integer between 1 and ${MAX_CONCURRENCY} (got "${value}").`,
    );
  }
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CONCURRENCY) {
    throw new InvalidArgumentError(
      `Concurrency must be between 1 and ${MAX_CONCURRENCY} (got "${value}").`,
    );
  }
  return parsed;
}

interface RawCliOptions {
  serve?: string;
  get?: string | boolean;
  from?: string;
  port?: number;
  name?: string;
  timeout?: number;
  pin?: string;
  compress?: boolean;
  tar?: boolean;
  https?: boolean;
  overwrite?: boolean;
  concurrency?: number;
}

export function createProgram(
  handlers: CliHandlers = {
    onServe: runServeCommand,
    onGet: runGetCommand,
  },
): Command {
  const program = new Command();

  program
    .name(APP_NAME)
    .description('Fast, zero-config LAN file and folder transfer CLI inspired by LocalSend')
    .version(APP_VERSION, '-v, --version', 'Output the current version')
    .option('-s, --serve <path>', 'Serve a file or folder on the local network')
    .option('-g, --get [path]', 'Discover hosts and download files/folders (default: ".")')
    .option(
      '-f, --from <address>',
      `Fetch files directly from a specific host (<ip> or <ip>:<port>, default port ${DEFAULT_PORT})`,
    )
    .option(
      '-p, --port <number>',
      `Strict TCP port to listen on when serving (default: ${DEFAULT_PORT}, auto-increments if omitted)`,
      parsePortOption,
    )
    .option('-n, --name <alias>', 'Custom friendly display name for this host')
    .option(
      '-t, --timeout <ms>',
      `LAN multicast discovery timeout in milliseconds (default: ${DEFAULT_DISCOVERY_TIMEOUT_MS})`,
      parseTimeoutOption,
    )
    .option('-c, --compress', 'Enable on-the-fly zstd/gzip streaming compression for compressible files')
    .option('--tar', 'Stream folders as a single tar / tar.zst archive (fastest for many small files)')
    .option('--https', 'Use encrypted HTTPS with an ephemeral self-signed TLS certificate')
    .option('-o, --overwrite', 'Overwrite existing files instead of skipping them')
    .option(
      '--concurrency <number>',
      `Max parallel file downloads (default: ${DEFAULT_CONCURRENCY} CPU threads, range: 1-${MAX_CONCURRENCY})`,
      parseConcurrencyOption,
    )
    .option('--pin <pin>', 'Optional PIN code to protect a share or authenticate a download')
    .action(async (opts: RawCliOptions) => {
      const hasServe = typeof opts.serve === 'string' && opts.serve.length > 0;
      const hasGet = opts.get !== undefined;

      if (hasServe && hasGet) {
        program.error('Cannot use --serve (-s) and --get (-g) together. Choose one mode.');
      }

      if (!hasServe && !hasGet) {
        program.help();
        return;
      }

      if (hasServe && opts.serve) {
        await handlers.onServe({
          targetPath: opts.serve,
          port: opts.port,
          strictPort: opts.port !== undefined,
          alias: opts.name,
          pin: opts.pin,
          https: opts.https,
          compress: opts.compress,
          tar: opts.tar,
        });
        return;
      }

      const destination = typeof opts.get === 'string' ? opts.get : '.';
      await handlers.onGet({
        destination,
        from: opts.from,
        timeout: opts.timeout,
        pin: opts.pin,
        https: opts.https,
        compress: opts.compress,
        tar: opts.tar,
        overwrite: opts.overwrite,
        concurrency: opts.concurrency,
      });
    });

  return program;
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const program = createProgram();
  await program.parseAsync(argv);
}
