import { constants } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const profileKeys = {
  rea: ['reaEntry'],
  ghidra: ['reaEntry', 'ghidraDir', 'javaHome'],
  'ida-gui': ['reaEntry', 'url'],
  'ida-idalib': ['reaEntry', 'command'],
  'ida-hexrays': ['reaEntry', 'command'],
  'local-mcp': ['url', 'command', 'args', 'tools'],
};

const reaTools = [
  'binary_session',
  'open_binary',
  'binary_overview',
  'list_procedures',
  'search_procedures',
  'search_strings',
  'analyze_function',
  'close_binary',
];

const usage = `Usage: node setup.mjs <settings.json> [new-output-directory]
       node setup.mjs <settings.json> --check
Profiles: ${Object.keys(profileKeys).join(', ')}`;

function stringValue(value, field) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${field} must be a non-empty string without control characters.`);
  }
  return value;
}

async function existingPath(value, field, kind) {
  const path = stringValue(value, field);
  if (!isAbsolute(path)) {
    throw new Error(`${field} must be an absolute path on this machine.`);
  }
  const info = await stat(path).catch((error) => {
    if (error.code === 'ENOENT') throw new Error(`${field} was not found: ${path}`);
    throw error;
  });
  if (kind === 'directory' ? !info.isDirectory() : !info.isFile()) {
    throw new Error(`${field} must point to a ${kind}.`);
  }
  if (kind === 'executable') {
    if (process.platform === 'win32' && extname(path).toLowerCase() !== '.exe') {
      throw new Error(`${field} must point to an .exe on Windows.`);
    }
    await access(path, constants.X_OK);
  }
  return path;
}

function localEndpoint(value) {
  const url = new URL(stringValue(value, 'url'));
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash
  ) {
    throw new Error('url must be a loopback HTTP(S) endpoint without credentials, query, or fragment.');
  }
  return url.href;
}

function stringArray(value, field) {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings.`);
  return value.map((item) => stringValue(item, field));
}

async function makeConfig(settings, output) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('Settings must be a JSON object.');
  }
  const { profile } = settings;
  if (!Object.hasOwn(profileKeys, profile)) throw new Error(`Unknown profile.\n${usage}`);
  for (const key of Object.keys(settings)) {
    if (key !== 'profile' && !profileKeys[profile].includes(key)) {
      throw new Error(`Unsupported setting for ${profile}: ${key}`);
    }
  }

  const approval = { default_tools_approval_mode: 'prompt' };
  if (profile === 'local-mcp') {
    const tools = stringArray(settings.tools, 'tools');
    if (!tools.length || tools.some((tool) => !/^[a-zA-Z0-9_.-]{1,128}$/u.test(tool))) {
      throw new Error('tools must contain explicit MCP tool names.');
    }
    if ((settings.url === undefined) === (settings.command === undefined)) {
      throw new Error('Specify exactly one of url and command.');
    }
    let transport;
    if (settings.url !== undefined) {
      if (settings.args !== undefined) throw new Error('args applies to stdio only.');
      transport = { url: localEndpoint(settings.url) };
    } else {
      transport = {
        command: await existingPath(settings.command, 'command', 'executable'),
        args: stringArray(settings.args ?? [], 'args'),
      };
    }
    return { name: 'local_static_analysis', server: { ...transport, ...approval, enabled_tools: [...new Set(tools)] } };
  }

  const defaultEntry = fileURLToPath(new URL('./node_modules/rea-agents/scripts/rea.mjs', import.meta.url));
  const reaEntry = await existingPath(settings.reaEntry ?? defaultEntry, 'reaEntry', 'file');
  const env = { REA_ANALYSIS_PROVIDER: 'auto' };
  let ida;
  if (profile === 'ghidra') {
    env.REA_ANALYSIS_PROVIDER = 'ghidra';
    env.GHIDRA_INSTALL_DIR = await existingPath(settings.ghidraDir, 'ghidraDir', 'directory');
    const batchName = process.platform === 'win32' ? 'analyzeHeadless.bat' : 'analyzeHeadless';
    await existingPath(join(env.GHIDRA_INSTALL_DIR, 'support', batchName), 'Ghidra launcher', 'file');
    if (settings.javaHome !== undefined) {
      env.JAVA_HOME = await existingPath(settings.javaHome, 'javaHome', 'directory');
      const compiler = process.platform === 'win32' ? 'javac.exe' : 'javac';
      await existingPath(join(env.JAVA_HOME, 'bin', compiler), 'JDK compiler', 'executable');
    }
  } else if (profile.startsWith('ida-')) {
    env.REA_ANALYSIS_PROVIDER = 'ida';
    env.REA_IDA_MCP_CONFIG = join(output, 'ida-mcp.json');
    if (profile === 'ida-gui') {
      ida = {
        mode: 'attached',
        protocol: 'native',
        url: localEndpoint(settings.url ?? 'http://127.0.0.1:13337/mcp'),
      };
    } else {
      const command = await existingPath(settings.command, 'command', 'executable');
      ida = profile === 'ida-hexrays'
        ? { mode: 'headless', protocol: 'hexrays', command, args: ['stdio', '--agent=rea'] }
        : { mode: 'headless', command, args: ['--stdio', '--max-workers', '1'] };
    }
  }
  const server = {
    command: process.execPath,
    args: [reaEntry, '--mcp'],
    ...approval,
    enabled_tools: reaTools,
    startup_timeout_sec: 60,
    tool_timeout_sec: 300,
  };
  return { name: 'rea_static', server, env, ida };
}

function renderToml({ name, server, env }) {
  const entries = Object.entries(server).map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
  const lines = [`[mcp_servers.${name}]`, ...entries];
  if (env) {
    lines.push('', `[mcp_servers.${name}.env]`);
    for (const [key, value] of Object.entries(env)) lines.push(`${key} = ${JSON.stringify(value)}`);
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { check: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (
    positionals.length < 1 || positionals.length > 2 ||
    (values.check && positionals.length !== 1)
  ) {
    throw new Error(usage);
  }
  const [input, destination = 'generated-analysis'] = positionals;
  const output = resolve(destination);
  const settings = JSON.parse((await readFile(input, 'utf8')).replace(/^\uFEFF/u, ''));
  const config = await makeConfig(settings, output);
  if (values.check) {
    console.log('Validated settings and local paths. MCP connectivity is checked after registration.');
    return;
  }
  await mkdir(output, { mode: 0o700 });
  if (config.ida) {
    await writeFile(join(output, 'ida-mcp.json'), `${JSON.stringify(config.ida, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
  await writeFile(join(output, 'codex-mcp.toml'), renderToml(config), { flag: 'wx', mode: 0o600 });
  console.log(join(output, 'codex-mcp.toml'));
}

main().catch((error) => {
  console.error(error.code === 'EEXIST' ? 'Output directory already exists. Choose a new directory.' : error.message);
  process.exitCode = 1;
});
