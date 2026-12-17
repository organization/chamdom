import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../third_party/wpt/', import.meta.url));
const CONFIG = fileURLToPath(new URL('./serve.json', import.meta.url));
const HOSTS = new URL('./hosts.ts', import.meta.url);
const TSX_IMPORT = import.meta.resolve('tsx');
const PORTS = [8000, 8001, 8443, 8444, 8002, 8445];
const PYTHONS = ['python3.14', 'python3.13', 'python3.12', 'python3.11', 'python3.10', 'python3.9', 'python3'];
const SERVE =
  "import sys; sys.path.insert(0, 'tools'); import localpaths; from serve import serve; sys.exit(serve.main())";

export const workerEnv: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_OPTIONS: [
    process.env.NODE_OPTIONS ?? '',
    process.env.NODE_OPTIONS?.includes('tsx') ? '' : `--import=${TSX_IMPORT}`,
    '--experimental-vm-modules',
    '--no-warnings=ExperimentalWarning',
    `--import=${pathToFileURL(fileURLToPath(HOSTS)).href}`,
  ]
    .filter(Boolean)
    .join(' '),
  NODE_EXTRA_CA_CERTS: `${ROOT}tools/certs/cacert.pem`,
};

const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

const allListening = async (): Promise<boolean[]> => Promise.all(PORTS.map(listening));

export const startServer = async (verbose: boolean): Promise<() => void> => {
  const busy = await allListening();
  if (busy.every(Boolean)) {
    return () => {};
  }
  if (busy.some(Boolean)) {
    throw new Error(`wptserve needs ports ${PORTS.join(', ')}, and some of them are in use`);
  }
  const python = process.env.WPT_PYTHON ?? PYTHONS.find((name) => spawnSync(name, ['--version']).status === 0);
  if (python === undefined) {
    throw new Error('wptserve needs Python 3.9 to 3.14; set WPT_PYTHON to its path');
  }
  const output = verbose ? 'inherit' : 'ignore';
  const server = spawn(python, ['-c', SERVE, '--config', CONFIG, '--no-h2'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', output, output],
  });
  const stop = (): void => {
    try {
      process.kill(-server.pid!, 'SIGTERM');
    } catch {}
  };
  for (let attempt = 0; attempt < 300 && server.exitCode === null; attempt++) {
    if ((await allListening()).every(Boolean)) {
      return stop;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  stop();
  throw new Error(`wptserve did not start with ${python}; run with --verbose to see its output`);
};
