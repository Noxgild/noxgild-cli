#!/usr/bin/env node
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ACCOUNT_ORIGIN = 'https://app.noxgild.com';
export const CLI_VERSION = '1.0.3';
type Platform = 'win32' | 'darwin' | 'linux';
type Arch = 'x64' | 'arm64';

export function normalizedPlatform(value = process.platform): Platform {
  if (value === 'win32' || value === 'darwin' || value === 'linux') return value;
  throw new Error(`Noxgild does not support ${value} yet.`);
}
export function normalizedArch(value = process.arch): Arch {
  if (value === 'x64' || value === 'arm64') return value;
  throw new Error(`Noxgild does not support ${value} architecture yet.`);
}
export function platformLabel(platform: Platform): string {
  return platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux';
}

async function requestJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: any; error?: string; code?: string }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  });
  const payload = await response.json().catch(() => ({}));
  return {
    status: response.status,
    data: payload?.data,
    error: payload?.error,
    code: payload?.code,
  };
}
function run(
  command: string,
  args: string[],
  options: {
    detached?: boolean;
    stdio?: 'ignore' | 'inherit';
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      detached: options.detached ?? false,
      stdio: options.stdio ?? 'inherit',
      ...(options.env ? { env: options.env } : {}),
    });
    child.on('error', reject);
    child.on('close', (code: number | null) => resolve(code ?? 1));
    if (options.detached) {
      child.unref();
      resolve(0);
    }
  });
}
export async function openBrowser(url: string, platform: Platform): Promise<boolean> {
  if (process.env.NOXGILD_NO_BROWSER === '1') return false;
  try {
    if (platform === 'win32')
      return (
        (await run('cmd.exe', ['/d', '/s', '/c', 'start', '', url], {
          stdio: 'ignore',
        })) === 0
      );
    if (platform === 'darwin') return (await run('open', [url], { stdio: 'ignore' })) === 0;
    return (await run('xdg-open', [url], { stdio: 'ignore' })) === 0;
  } catch {
    return false;
  }
}
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface DoctorOptions {
  platform?: Platform;
  agentRoot?: string;
  runner?: (
    command: string,
    args: string[],
    options?: {
      detached?: boolean;
      stdio?: 'ignore' | 'inherit';
      env?: NodeJS.ProcessEnv;
    },
  ) => Promise<number>;
}
export function installedRuntimePaths(
  agentRoot = process.env.NOXGILD_AGENT_ROOT?.trim() ||
    (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'NoxgildAgent') : ''),
) {
  if (!agentRoot) throw new Error('LOCALAPPDATA is required to locate the installed Noxgild runtime.');
  return {
    root: agentRoot,
    node: path.join(agentRoot, 'node.exe'),
    main: path.join(agentRoot, 'dist', 'apps', 'desktop-agent', 'src', 'main.js'),
    dataHome: path.join(path.dirname(agentRoot), 'NoxgildData'),
  };
}
async function selectWindowsDoctorHome(
  canonical: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const legacy = path.join(path.dirname(canonical), 'AgentPort');
  const configured = env.NOXGILD_HOME;
  const legacyConfigured = env.AGENTPORT_HOME;
  if (
    configured &&
    legacyConfigured &&
    path.resolve(configured).toLowerCase() !== path.resolve(legacyConfigured).toLowerCase()
  ) {
    throw new Error('Conflicting Noxgild data homes; set NOXGILD_HOME and AGENTPORT_HOME consistently.');
  }
  const explicit = configured || legacyConfigured;
  if (explicit) {
    if (!path.isAbsolute(explicit)) throw new Error('Noxgild data home must be an absolute directory.');
    return path.resolve(explicit);
  }
  async function enrolled(home: string): Promise<boolean> {
    try {
      if (!(await fs.stat(path.join(home, 'device.json'))).isFile())
        throw new Error('Noxgild enrollment path is not a file.');
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  const [current, older] = await Promise.all([enrolled(canonical), enrolled(legacy)]);
  if (current && older)
    throw new Error('Multiple Noxgild enrollments found; set NOXGILD_HOME to the intended data directory.');
  return older ? legacy : canonical;
}

interface WindowsEnrollment {
  runtime: ReturnType<typeof installedRuntimePaths>;
  dataHome: string;
  deviceId: string;
  tenantId: string;
  supportsReceipt: boolean;
}

async function installedWindowsEnrollment(): Promise<WindowsEnrollment | undefined> {
  if (!process.env.LOCALAPPDATA && !process.env.NOXGILD_AGENT_ROOT) return undefined;
  const runtime = installedRuntimePaths();
  const dataHome = await selectWindowsDoctorHome(runtime.dataHome);
  let enrollment: { deviceId?: unknown; tenantId?: unknown };
  try {
    enrollment = JSON.parse(await fs.readFile(path.join(dataHome, 'device.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!enrollment.deviceId && !enrollment.tenantId) return undefined;
  if (
    typeof enrollment.deviceId !== 'string' ||
    !/^dev_[a-f0-9]{32}$/.test(enrollment.deviceId) ||
    typeof enrollment.tenantId !== 'string' ||
    !enrollment.tenantId
  )
    throw new Error('The existing Noxgild enrollment could not be verified.');
  const protocol = path.join(path.dirname(runtime.main), 'cli-attach.js');
  const supportsReceipt = await Promise.all(
    [runtime.node, runtime.main, protocol].map((file) => fs.access(file)),
  ).then(
    () => true,
    () => false,
  );
  return { runtime, dataHome, deviceId: enrollment.deviceId, tenantId: enrollment.tenantId, supportsReceipt };
}

async function requestWindowsReadiness(enrollment: WindowsEnrollment, sessionId: string): Promise<void> {
  if (!enrollment.supportsReceipt)
    throw new Error('The installed runtime is missing the connection protocol.');
  const result = await run(enrollment.runtime.node, [
    enrollment.runtime.main,
    'cli-attach',
    '--data-home',
    enrollment.dataHome,
    '--expected-device-id',
    enrollment.deviceId,
    '--expected-tenant-id',
    enrollment.tenantId,
    '--cli-session',
    sessionId,
  ]);
  if (result !== 0)
    throw new Error('The approved computer could not start its existing background connection.');
}

async function runInstalledCommand(
  command: 'doctor' | 'configure',
  args: string[],
  options: DoctorOptions,
): Promise<void> {
  const platform = options.platform ?? normalizedPlatform();
  const posixDataHome =
    platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'Noxgild')
      : path.join(
          process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME)
            ? process.env.XDG_STATE_HOME
            : path.join(os.homedir(), '.local', 'state'),
          'noxgild',
        );
  const posixRoot = options.agentRoot ?? path.join(posixDataHome, 'runtime');
  const runtime =
    platform === 'win32'
      ? installedRuntimePaths(options.agentRoot)
      : {
          root: posixRoot,
          node: path.join(posixRoot, 'node'),
          main: path.join(posixRoot, 'dist', 'apps', 'desktop-agent', 'src', 'main.js'),
          dataHome: posixDataHome,
        };
  await fs.access(runtime.node).catch(() => {
    throw new Error('Noxgild runtime is not installed. Run: npx @noxgild/cli@latest connect');
  });
  await fs.access(runtime.main).catch(() => {
    throw new Error('Noxgild runtime is incomplete. Reconnect this computer to repair the installation.');
  });
  const selectedHome =
    platform === 'win32'
      ? await selectWindowsDoctorHome(runtime.dataHome, options.agentRoot ? {} : process.env)
      : runtime.dataHome;
  const code = await (options.runner ?? run)(runtime.node, [runtime.main, command, ...args], {
    stdio: 'inherit',
    env: { ...process.env, NOXGILD_HOME: selectedHome, AGENTPORT_HOME: selectedHome },
  });
  if (code !== 0) throw new Error('Noxgild ' + command + ' exited with code ' + code + '.');
}

export async function doctor(options: DoctorOptions = {}): Promise<void> {
  await runInstalledCommand('doctor', [], options);
}

export async function configure(args: string[], options: DoctorOptions = {}): Promise<void> {
  const settings = new Map<string, string>();
  if (args.length % 2 !== 0)
    throw new Error('Use configure --access-mode full|restricted [--workspaces "folder1;folder2"].');
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      value = args[i + 1];
    if (
      key === undefined ||
      value === undefined ||
      !['--access-mode', '--workspaces'].includes(key) ||
      settings.has(key) ||
      value.startsWith('--')
    )
      throw new Error('Unsupported or repeated configure option: ' + key);
    settings.set(key, value);
  }
  const mode = settings.get('--access-mode');
  if (mode !== 'full' && mode !== 'restricted') throw new Error('Choose --access-mode full or restricted.');
  // Pass only validated policy arguments to the locally installed runtime.
  await runInstalledCommand('configure', args, options);
}

async function installPosix(grant: any, fullRuntime = false): Promise<void> {
  if (grant.installer !== 'posix') throw new Error('Noxgild returned an unexpected installer type.');
  const temp = path.join(os.tmpdir(), `noxgild-installer-${process.pid}-${Date.now()}.sh`);
  const response = await fetch(String(grant.installerUrl), { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Could not download Noxgild installer (${response.status}).`);
  await fs.writeFile(temp, Buffer.from(await response.arrayBuffer()), {
    mode: 0o700,
  });
  const partsFile = temp + '.parts.json';
  try {
    const parts =
      !fullRuntime && Array.isArray(grant.packageParts) && grant.packageParts.length === 4
        ? grant.packageParts
        : undefined;
    if (parts) await fs.writeFile(partsFile, JSON.stringify(parts), { mode: 0o600 });
    const code = await run('/bin/sh', [
      temp,
      String(grant.apiBaseUrl),
      String(grant.pairingCode),
      String(grant.packageUrl),
      String(grant.packageSha256),
      String(grant.deviceName || os.hostname()),
      os.homedir(),
      String(grant.tenantId ?? ''),
      ...(parts ? ['', partsFile, process.execPath] : []),
    ]);
    if (code !== 0) throw new Error(`Noxgild installer exited with code ${code}.`);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
    await fs.rm(partsFile, { force: true }).catch(() => {});
  }
}

async function installWindows(grant: any, cliSessionId?: string, fullRuntime = false): Promise<void> {
  if (grant.installer !== 'powershell') throw new Error('Noxgild returned an unexpected installer type.');
  const temp = path.join(os.tmpdir(), `noxgild-installer-${process.pid}-${Date.now()}.ps1`);
  const response = await fetch(String(grant.installerUrl), { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Could not download Noxgild installer (${response.status}).`);
  await fs.writeFile(temp, Buffer.from(await response.arrayBuffer()), {
    mode: 0o600,
  });
  const partsFile = temp + '.parts.json';
  try {
    const parts =
      !fullRuntime && Array.isArray(grant.packageParts) && grant.packageParts.length === 4
        ? grant.packageParts
        : undefined;
    if (parts) await fs.writeFile(partsFile, JSON.stringify(parts), { mode: 0o600 });
    const code = await run('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      temp,
      '-InstallerUrl',
      String(grant.installerUrl),
      '-ApiBaseUrl',
      String(grant.apiBaseUrl),
      '-PairingCode',
      String(grant.pairingCode),
      '-ApprovedTenantId',
      String(grant.tenantId ?? ''),
      ...(cliSessionId ? ['-CliSessionId', cliSessionId] : []),
      ...(grant.switchAccount === true ? ['-SwitchAccount'] : []),
      '-PackageUrl',
      String(grant.packageUrl),
      '-PackageSha256',
      String(grant.packageSha256),
      ...(parts ? ['-PackagePartsPath', partsFile, '-LocalNode', process.execPath] : []),
      '-DeviceName',
      String(grant.deviceName || os.hostname()),
      '-Workspace',
      os.homedir(),
      '-Quiet',
    ]);
    if (code !== 0) throw new Error(`Noxgild installer exited with code ${code}.`);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
    await fs.rm(partsFile, { force: true }).catch(() => {});
  }
}

export interface ConnectOptions {
  accountOrigin?: string;
  platform?: Platform;
  arch?: Arch;
  deviceName?: string;
  open?: boolean;
  browserOpener?: (url: string, platform: Platform) => Promise<boolean>;
  installer?: (grant: any, platform: Platform) => Promise<void>;
  debug?: boolean;
  reinstall?: boolean;
  switchAccount?: boolean;
  fullRuntime?: boolean;
}
// ASCII deliberately works in legacy Windows consoles as well as modern
// terminals. ANSI is optional and never emitted to pipes or NO_COLOR logs.
const BRAND_MARK = ['##       ##', '###      ##', '## ##    ##', '##   ##  ##', '##     ####', '##       ##'];
export function connectionBanner(color = Boolean(process.stdout.isTTY && !process.env.NO_COLOR)): string {
  const words = ['', 'N O X G I L D', '', 'Remote computer access', 'Secure. Local. Connected.', ''];
  return BRAND_MARK.map((line, index) => {
    const mark = color ? '\x1b[38;2;223;189;107m' + line + '\x1b[0m' : line;
    return '  ' + mark + '    ' + words[index];
  }).join('\n');
}
function terminalText(value: string) {
  // eslint-disable-next-line no-control-regex -- Remove control characters from untrusted terminal labels.
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 128);
}
export async function connect(options: ConnectOptions = {}): Promise<void> {
  const accountOrigin = (
    options.accountOrigin ??
    process.env.NOXGILD_ACCOUNT_ORIGIN ??
    DEFAULT_ACCOUNT_ORIGIN
  ).replace(/\/$/, '');
  const platform = options.platform ?? normalizedPlatform();
  const arch = options.arch ?? normalizedArch();
  const deviceName = (options.deviceName ?? os.hostname()).trim() || 'Computer';
  const displayName = terminalText(deviceName);
  const debug = options.debug === true || process.env.NOXGILD_DEBUG === '1';
  const startedAt = Date.now();
  const step = (message: string) => process.stdout.write('  ' + message + '\n');
  process.stdout.write('\n' + connectionBanner() + '\n\n');
  step('Computer   ' + displayName);
  step('Platform   ' + platformLabel(platform) + ' ' + arch);
  process.stdout.write('\n');

  const installed =
    platform === 'win32' && !options.installer ? await installedWindowsEnrollment() : undefined;
  const receiptProtocol = platform === 'win32' && !options.installer ? 'device-v1' : undefined;
  const attachOnly =
    installed?.supportsReceipt && !options.reinstall && !options.switchAccount && !options.fullRuntime;
  const started = await requestJson(accountOrigin + '/cli/connect/start', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      platform,
      arch,
      deviceName,
      verificationMode: 'code',
      receiptProtocol,
      expectedDeviceId: installed?.deviceId,
      attachOnly,
      switchAccount: options.switchAccount,
    }),
  });
  if (started.status === 409 && started.code === 'PLATFORM_NOT_AVAILABLE')
    throw new Error(
      platformLabel(platform) +
        ' ' +
        arch +
        ' is recognized by Noxgild, but its local runtime is not published yet.',
    );
  if (
    started.status !== 201 ||
    !started.data?.sessionId ||
    !started.data?.pollSecret ||
    !started.data?.verificationUri
  )
    throw new Error(started.error || 'Could not start Noxgild connection.');
  const verificationUri = String(started.data.verificationUri);
  const url = new URL(verificationUri);
  if (
    (url.origin !== 'https://app.noxgild.com' && url.origin !== new URL(accountOrigin).origin) ||
    url.username ||
    url.password ||
    url.searchParams.get('connect') !== started.data.sessionId
  )
    throw new Error('Invalid Noxgild verification address.');
  const verificationCode =
    typeof started.data.verificationCode === 'string' &&
    /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(started.data.verificationCode)
      ? started.data.verificationCode
      : null;
  if (started.data.verificationCode && !verificationCode) throw new Error('Invalid verification code.');
  step('1. Open the verification page in your browser.');
  step(verificationUri);
  if (verificationCode) {
    process.stdout.write('\n');
    step('2. Confirm this code:  ' + verificationCode);
  }
  const deadline = Date.parse(started.data.expiresAt || '') || Date.now() + 10 * 60_000;
  step('Expires in ' + Math.max(1, Math.ceil((deadline - Date.now()) / 60_000)) + ' minutes.');
  const opened =
    options.open === false ? false : await (options.browserOpener ?? openBrowser)(verificationUri, platform);
  if (!opened) step('Open the URL manually to continue.');
  process.stdout.write('\n');
  step('Waiting for verification...');
  const interval = Math.max(1000, Math.min(5000, Number(started.data.pollIntervalSeconds ?? 2) * 1000));
  const session = { sessionId: started.data.sessionId, pollSecret: started.data.pollSecret };
  let grant: any;
  let transientFailures = 0;
  while (Date.now() < deadline) {
    let polled: Awaited<ReturnType<typeof requestJson>>;
    try {
      polled = await requestJson(accountOrigin + '/cli/connect/poll', {
        method: 'POST',
        signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({
          ...session,
          ...(!options.installer && platform !== 'win32' && !options.fullRuntime
            ? { packageProtocol: 'modular-v1' }
            : {}),
        }),
      });
      if (polled.status >= 500 || polled.status === 429 || polled.status === 408)
        throw new Error('Temporary connection problem.');
    } catch {
      if (++transientFailures > 4)
        throw new Error('Could not reach Noxgild after several attempts. Run the connection command again.');
      if (transientFailures === 1) step('Temporary connection problem. Retrying...');
      await delay(Math.min(5000, interval * transientFailures));
      continue;
    }
    transientFailures = 0;
    if (polled.status === 202 || polled.data?.status === 'PENDING') {
      await delay(interval);
      continue;
    }
    if (polled.status !== 200 || polled.data?.status !== 'APPROVED')
      throw new Error(polled.error || 'Noxgild connection could not be verified.');
    grant = polled.data;
    break;
  }
  if (!grant) throw new Error('Noxgild connection expired. Run the command again.');
  step('[OK] Computer verified');
  step('Connecting your computer...');
  if (
    installed &&
    typeof grant.tenantId === 'string' &&
    grant.tenantId &&
    installed.tenantId !== grant.tenantId &&
    !options.switchAccount
  ) {
    throw new Error(
      'The chosen account differs from the local enrollment. Restart with --switch-account to explicitly approve the change.',
    );
  }
  const receiptSession =
    started.data.receiptProtocol === 'device-v1' && grant.receiptProtocol === 'device-v1';
  if (started.data.receiptProtocol === 'device-v1' && !receiptSession)
    throw new Error('The approved connection lost its readiness protocol. Run the connection command again.');
  if (grant.mode === 'attach') {
    if (
      !receiptSession ||
      !installed ||
      installed.deviceId !== grant.deviceId ||
      installed.tenantId !== grant.tenantId
    ) {
      throw new Error('The approved device does not match the installed enrollment.');
    }
    step('Using the installed Noxgild runtime.');
    await requestWindowsReadiness(installed, session.sessionId);
  } else {
    const previous = process.env.NOXGILD_COMPACT_INSTALL;
    if (!debug) process.env.NOXGILD_COMPACT_INSTALL = '1';
    try {
      if (options.installer) await options.installer(grant, platform);
      else if (platform === 'win32')
        await installWindows(grant, receiptSession ? session.sessionId : undefined, options.fullRuntime);
      else await installPosix(grant, options.fullRuntime);
    } catch (error) {
      if (grant.pairingExpiresAt && Date.parse(grant.pairingExpiresAt) <= Date.now()) {
        throw new Error(
          'Installation approval expired before the computer was confirmed connected. Run noxgild doctor first; if not connected, run noxgild connect for a new approval.',
          { cause: error },
        );
      }
      throw error;
    } finally {
      if (previous === undefined) delete process.env.NOXGILD_COMPACT_INSTALL;
      else process.env.NOXGILD_COMPACT_INSTALL = previous;
    }
    if (receiptSession) {
      const enrolled = await installedWindowsEnrollment();
      if (!enrolled || enrolled.tenantId !== grant.tenantId)
        throw new Error('The approved enrollment did not install locally.');
      await requestWindowsReadiness(enrolled, session.sessionId);
    }
  }
  if (verificationCode || receiptSession) {
    const until = Date.now() + 90_000;
    let ready = false;
    while (Date.now() < until) {
      const status = await requestJson(accountOrigin + '/cli/connect/status', {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(session),
      });
      if (status.status === 200 && status.data?.ready === true) {
        ready = true;
        break;
      }
      if (status.status !== 202)
        throw new Error(
          status.error || 'Connection status could not be verified. Check Computers or run noxgild doctor.',
        );
      await delay(receiptSession ? 1_000 : 2_500);
    }
    if (!ready)
      throw new Error(
        'Setup finished, but the computer is not ready yet. Check Computers or run noxgild doctor.',
      );
    process.stdout.write('\n');
    step('[OK] ' + displayName + ' is connected.');
    step('Noxgild is running in the background. You can close this terminal.');
  } else {
    step('Setup completed. Check Computers for live connection status.');
  }
  step('https://app.noxgild.com/computers');
  if (debug) step('Total elapsed: ' + Math.round((Date.now() - startedAt) / 1000) + 's');
  process.stdout.write('\n');
}

function usage(): void {
  process.stdout.write(
    'Noxgild CLI\n\nUsage:\n  noxgild connect [--reinstall | --switch-account | --full-runtime]\n  noxgild remote      Alias for connect\n  noxgild doctor      Check the installed computer connection\n  noxgild configure --access-mode full|restricted [--workspaces PATHS]\n  noxgild --version\n',
  );
}
export async function main(argv = process.argv.slice(2)): Promise<number> {
  const command = argv[0] ?? 'connect';
  if (command === '--version' || command === '-v' || command === 'version') {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    usage();
    return 0;
  }
  if (command === 'doctor' || command === 'configure') {
    try {
      if (command === 'doctor') await doctor();
      else await configure(argv.slice(1));
      return 0;
    } catch (error) {
      process.stderr.write(`Noxgild: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  if (command !== 'connect' && command !== 'remote') {
    usage();
    return 2;
  }
  try {
    await connect({
      debug: argv.includes('--debug'),
      reinstall: argv.includes('--reinstall'),
      switchAccount: argv.includes('--switch-account'),
      fullRuntime: argv.includes('--full-runtime'),
    });
    return 0;
  } catch (error) {
    process.stderr.write(`Noxgild: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
const invokedReal = invoked ? await fs.realpath(invoked).catch(() => invoked) : '';
const moduleReal = await fs.realpath(modulePath).catch(() => modulePath);
if (invokedReal && moduleReal === invokedReal) {
  process.exitCode = await main();
}
