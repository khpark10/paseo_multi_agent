#!/usr/bin/env node
// Paseo 다단계 폴백 + 오케스트레이터 페일오버 키트 설치 (Windows / macOS / Linux 공통)
//
//   node install.mjs              점검 → 바뀔 내용 표시 → 확인 후 설치
//   node install.mjs --dry-run    점검과 바뀔 내용만 보여 주고 아무것도 바꾸지 않음
//   node install.mjs --yes        확인 질문 없이 설치
//
// 기존 ~/.paseo/config.json 을 덮어쓰지 않고 필요한 키만 병합한다. 되돌리기: node uninstall.mjs

import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  KIT_ROOT,
  PLUGIN_ID,
  PLUGIN_SOURCE_DIR,
  STATE_FILE_NAME,
  buildAppendBlock,
  buildChainTs,
  buildProfiles,
  filterLadder,
  loadLadder,
  managedProfileIds,
  mergeConfig,
  otherPluginIds,
  parseArgs,
  readJsonFile,
  readJsonIfExists,
  run,
  runJson,
  timestamp,
  versionAtLeast,
  writeJsonFile,
} from "./kit/lib.mjs";

const HELP = `사용법: node install.mjs [옵션]

  --dry-run           점검과 변경 예정 내용만 출력하고 아무것도 바꾸지 않는다
  --yes, -y           확인 질문 없이 진행한다
  --all-tiers         이 PC에서 쓸 수 없는 프로바이더/모델의 단계도 빼지 않고 전부 설치한다
  --skip-plugin       설정(프로필·규칙)만 병합하고 페일오버 플러그인은 설치하지 않는다
  --home <폴더>       Paseo 홈 폴더 (기본: PASEO_HOME 또는 실행 중인 데몬의 홈, 없으면 ~/.paseo)
  --plugin-dir <폴더> 플러그인을 둘 폴더 (기본: ~/.paseo-plugins/${PLUGIN_ID})
  --offline           paseo CLI 를 전혀 호출하지 않는다 (점검·reload·플러그인 등록 생략, 파일만 준비)
  --help, -h          이 도움말
`;

function fail(message) {
  console.error(`\n[중단] ${message}`);
  process.exit(1);
}

function step(title) {
  console.log(`\n=== ${title} ===`);
}

function samePath(a, b) {
  const norm = (p) => {
    const full = resolve(p);
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  return norm(a) === norm(b);
}

/** 재설치해도 이전 설치가 덧붙인 shownModels 기록을 잃지 않도록 합친다. */
function mergeAdded(previous = {}, current = {}) {
  const out = {};
  for (const provider of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    out[provider] = [...new Set([...(previous[provider] ?? []), ...(current[provider] ?? [])])];
  }
  return out;
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function confirm(question) {
  if (!process.stdin.isTTY) {
    fail("확인 질문을 할 수 없는 환경입니다. 내용을 확인했다면 --yes 를 붙여 다시 실행하세요.");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

let flags;
try {
  flags = parseArgs(process.argv.slice(2), {
    "--dry-run": { name: "dryRun" },
    "--yes": { name: "yes" },
    "-y": { name: "yes" },
    "--all-tiers": { name: "allTiers" },
    "--skip-plugin": { name: "skipPlugin" },
    "--home": { name: "home", value: true },
    "--plugin-dir": { name: "pluginDir", value: true },
    "--offline": { name: "offline" },
    "--help": { name: "help" },
    "-h": { name: "help" },
  });
} catch (err) {
  console.error(String(err.message));
  console.error(HELP);
  process.exit(1);
}
if (flags.help) {
  console.log(HELP);
  process.exit(0);
}

const fullLadder = loadLadder();
const homeArgs = flags.home ? ["--home", resolve(flags.home)] : [];
const paseo = (args) => run("paseo", [...homeArgs, ...args]);
const paseoJson = (args) => runJson("paseo", [...homeArgs, ...args]);

console.log("Paseo 다단계 폴백 + 오케스트레이터 페일오버 키트 설치");

// ---------------------------------------------------------------------------
step("1/5 사전 점검");
// ---------------------------------------------------------------------------

if (!versionAtLeast(process.versions.node, "18.0.0")) {
  fail(`Node.js 18 이상이 필요합니다. 현재: ${process.versions.node}`);
}
console.log(`  Node.js ${process.versions.node}`);

if (!flags.skipPlugin) {
  const npm = run("npm", ["--version"]);
  if (!npm.ok) {
    fail("npm 을 찾을 수 없습니다. Node.js 를 설치하면 함께 들어옵니다. (플러그인 없이 설정만 넣으려면 --skip-plugin)");
  }
  console.log(`  npm ${npm.stdout.trim()}`);
}

let paseoHome = flags.home ? resolve(flags.home) : (process.env.PASEO_HOME ?? null);
let ladder = fullLadder;
let dropped = [];

if (flags.offline) {
  console.log("  --offline: paseo CLI 점검을 건너뜁니다. 모든 단계를 그대로 설치합니다.");
} else {
  const version = run("paseo", ["--version"]);
  if (!version.ok) {
    fail("paseo CLI 를 찾을 수 없습니다. Paseo 를 먼저 설치하고 한 번 실행하세요. https://paseo.sh");
  }
  const paseoVersion = version.stdout.trim();
  if (!versionAtLeast(paseoVersion, fullLadder.minPaseo)) {
    fail(`Paseo ${fullLadder.minPaseo} 이상이 필요합니다. 현재: ${paseoVersion}. Paseo 를 업데이트한 뒤 다시 실행하세요.`);
  }
  console.log(`  Paseo CLI ${paseoVersion}`);

  const status = paseoJson(["daemon", "status", "--json"]);
  if (!status || status.localDaemon !== "running") {
    fail("Paseo 데몬이 실행 중이 아닙니다. Paseo 앱을 켜거나 `paseo start` 로 데몬을 띄운 뒤 다시 실행하세요.");
  }
  if (status.daemonVersion && !versionAtLeast(status.daemonVersion, fullLadder.minPaseo)) {
    fail(`실행 중인 데몬이 ${status.daemonVersion} 입니다. ${fullLadder.minPaseo} 이상으로 업데이트하세요.`);
  }
  paseoHome = paseoHome ?? status.home ?? null;
  console.log(`  데몬 실행 중 (홈: ${status.home})`);

  // 프로바이더·모델 확인
  const availability = {};
  const needed = [...new Set([...fullLadder.orchestrators, ...fullLadder.workers].map((e) => e.provider))];
  for (const provider of needed) {
    const info = (status.providers ?? []).find((p) => p.provider === provider);
    if (!info || !info.available) {
      availability[provider] = {
        available: false,
        reason: `프로바이더 ${provider} 를 쓸 수 없음 (CLI 미설치 또는 미로그인${info?.error ? `: ${info.error}` : ""})`,
        models: null,
      };
      continue;
    }
    const models = paseoJson(["provider", "models", provider, "--json"]);
    availability[provider] = {
      available: true,
      models: Array.isArray(models) ? new Set(models.map((m) => m.id)) : null,
    };
    if (!Array.isArray(models)) {
      console.log(`  (참고) ${provider} 모델 목록을 읽지 못해 모델 존재 여부는 확인하지 못했습니다.`);
    }
  }

  const filtered = filterLadder(fullLadder, availability);
  dropped = filtered.dropped;
  if (!flags.allTiers) {
    ladder = filtered.ladder;
  }

  const droppedIds = new Set(dropped.map((d) => d.entry.profileId));
  const mark = (entry) => {
    if (!droppedIds.has(entry.profileId)) return "사용 가능";
    const reason = dropped.find((d) => d.entry.profileId === entry.profileId).reason;
    return flags.allTiers ? `사용 불가지만 설치함 — ${reason}` : `제외 — ${reason}`;
  };
  console.log("\n  오케스트레이터 페일오버 체인");
  fullLadder.orchestrators.forEach((tier, index) => {
    console.log(`    ${index}. ${tier.provider}/${tier.model}  [${mark(tier)}]`);
  });
  console.log("  작업자 폴백 사다리");
  for (const worker of fullLadder.workers) {
    console.log(`    ${String(worker.tier).padStart(2)}. ${worker.provider}/${worker.model}  [${mark(worker)}]`);
  }

  if (ladder.orchestrators.length === 0) {
    fail("쓸 수 있는 오케스트레이터 모델이 하나도 없습니다. agy / codex / claude 중 하나 이상에 로그인한 뒤 다시 실행하세요.");
  }
  if (ladder.workers.length === 0) {
    fail("쓸 수 있는 작업자 모델이 하나도 없습니다. claude / codex / agy 중 하나 이상에 로그인한 뒤 다시 실행하세요.");
  }
  if (!flags.allTiers && dropped.length > 0) {
    console.log(`\n  이 PC에서 쓸 수 없는 ${dropped.length}개 단계는 빼고 설치합니다. 나중에 로그인/구독을 추가했다면 이 스크립트를 다시 실행하세요.`);
    if (ladder.orchestrators[0].profileId !== fullLadder.orchestrators[0].profileId) {
      console.log(`  기본 창구(${fullLadder.orchestrators[0].name})를 쓸 수 없어 "${ladder.orchestrators[0].name}" 가 첫 오케스트레이터가 됩니다.`);
    }
  }
}

paseoHome = paseoHome ?? join(homedir(), ".paseo");
const configPath = join(paseoHome, "config.json");
const statePath = join(paseoHome, STATE_FILE_NAME);
const pluginDir = resolve(flags.pluginDir ?? join(homedir(), ".paseo-plugins", PLUGIN_ID));
if (!flags.skipPlugin && samePath(pluginDir, PLUGIN_SOURCE_DIR)) {
  fail("--plugin-dir 가 키트 안의 플러그인 원본 폴더와 같습니다. 다른 폴더를 지정하세요.");
}

// ---------------------------------------------------------------------------
step("2/5 변경 계획");
// ---------------------------------------------------------------------------

let existingConfig = null;
if (existsSync(configPath)) {
  try {
    existingConfig = readJsonFile(configPath);
  } catch (err) {
    fail(`${configPath} 를 JSON 으로 읽을 수 없습니다 (${err.message}). 파일을 고친 뒤 다시 실행하세요.`);
  }
}

const shownModels = {};
for (const entry of [...ladder.orchestrators, ...ladder.workers]) {
  const models = (shownModels[entry.provider] ??= []);
  if (!models.includes(entry.model)) {
    models.push(entry.model);
  }
}
const { config: mergedConfig, changes, shownModelsAdded } = mergeConfig(existingConfig, {
  profiles: buildProfiles(ladder),
  managedIds: managedProfileIds(fullLadder),
  appendBlock: buildAppendBlock(),
  shownModels,
  enablePlugins: !flags.skipPlugin,
});
const configChanged = JSON.stringify(existingConfig) !== JSON.stringify(mergedConfig);

console.log(`  설정 파일: ${configPath}${existingConfig ? "" : " (새로 만듦)"}`);
if (changes.length === 0) {
  console.log("    바뀌는 내용 없음 (이미 같은 구성)");
} else {
  for (const change of changes) {
    console.log(`    - ${change}`);
  }
}
console.log("    그 밖의 키(listen, relay, cors, 다른 플러그인 등록 등)는 건드리지 않습니다.");

let registered = null;
if (!flags.skipPlugin) {
  if (!flags.offline) {
    const list = paseoJson(["plugin", "ls", "--json"]);
    registered = Array.isArray(list) ? (list.find((p) => p.id === PLUGIN_ID) ?? null) : null;
  }
  console.log(`  플러그인: ${pluginDir}`);
  if (registered && !samePath(registered.path ?? "", pluginDir)) {
    console.log(`    - 기존 등록(${registered.path})을 해제하고 위 폴더로 다시 등록합니다. 기존 폴더는 지우지 않습니다.`);
  } else if (registered) {
    console.log("    - 이미 등록된 플러그인의 파일을 갱신하고 다시 읽습니다.");
  } else {
    console.log("    - 새로 복사하고 Paseo 에 등록합니다.");
  }
}

console.log("\n  [알아 둘 점]");
console.log("  - 이 구성의 오케스트레이터와 작업자는 권한 확인 없이 실행됩니다 (bypassPermissions / full-access).");
console.log("    신뢰하지 않는 저장소를 분석시키면 그 안에 심어진 지시문이 이 PC 권한으로 실행될 수 있습니다.");
console.log("    중요한 자료가 있는 PC 보다는 VM 이나 전용 계정에서 쓰기를 권합니다.");
if (!flags.skipPlugin) {
  console.log("  - Paseo 플러그인은 샌드박스가 없는 신뢰 코드입니다. 데몬 PC 의 파일·프로세스·자격 증명·네트워크에 접근할 수 있습니다.");
  if (existingConfig?.pluginsEnabled !== true) {
    console.log("    이 설치는 플러그인 전역 스위치(pluginsEnabled)를 켭니다.");
  }
}

if (flags.dryRun) {
  console.log("\n--dry-run: 아무것도 바꾸지 않았습니다.");
  process.exit(0);
}
if (!flags.yes && !(await confirm("\n위 내용대로 설치할까요?"))) {
  console.log("설치하지 않았습니다. 바뀐 것은 없습니다.");
  process.exit(0);
}

// ---------------------------------------------------------------------------
step("3/5 플러그인 준비");
// ---------------------------------------------------------------------------

if (flags.skipPlugin) {
  console.log("  --skip-plugin: 건너뜁니다.");
} else {
  mkdirSync(pluginDir, { recursive: true });
  rmSync(join(pluginDir, "server"), { recursive: true, force: true });
  cpSync(PLUGIN_SOURCE_DIR, pluginDir, {
    recursive: true,
    filter: (source) => !/[\\/]node_modules([\\/]|$)/.test(source),
  });
  // 이 PC 에서 쓸 수 있는 단계만 담은 체인으로 덮어쓴다.
  writeFileSync(join(pluginDir, "server", "chain.ts"), buildChainTs(ladder), "utf8");
  console.log(`  복사 완료: ${pluginDir}`);

  console.log("  의존성 설치 중 (npm install)...");
  const install = run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd: pluginDir });
  if (!install.ok) {
    console.error(install.stdout.slice(-2000));
    console.error(install.stderr.slice(-2000));
    fail("npm install 이 실패했습니다. 네트워크 상태를 확인하고 다시 실행하세요. 설정 파일은 아직 바꾸지 않았습니다.");
  }
  const typecheck = run("npm", ["run", "typecheck"], { cwd: pluginDir });
  if (!typecheck.ok) {
    console.error(typecheck.stdout.slice(-3000));
    console.error(typecheck.stderr.slice(-2000));
    fail("플러그인 타입체크가 실패했습니다. 설정 파일은 아직 바꾸지 않았습니다.");
  }
  console.log("  타입체크 통과");
}

// ---------------------------------------------------------------------------
step("4/5 설정 병합");
// ---------------------------------------------------------------------------

mkdirSync(paseoHome, { recursive: true });
let backupPath = null;
if (existingConfig && configChanged) {
  backupPath = `${configPath}.bak-${timestamp()}`;
  copyFileSync(configPath, backupPath);
  console.log(`  백업: ${backupPath}`);
}
const previousState = readJsonIfExists(statePath) ?? {};
writeJsonFile(statePath, {
  installedAt: new Date().toISOString(),
  kitRoot: KIT_ROOT,
  // 제거할 때 설치 전 값으로 되돌리기 위한 기록. 재설치해도 맨 처음 값을 유지한다.
  pluginsEnabledBefore:
    "pluginsEnabledBefore" in previousState ? previousState.pluginsEnabledBefore : (existingConfig?.pluginsEnabled ?? null),
  injectIntoAgentsBefore:
    "injectIntoAgentsBefore" in previousState
      ? previousState.injectIntoAgentsBefore
      : (existingConfig?.daemon?.mcp?.injectIntoAgents ?? null),
  otherPluginsAtInstall:
    "otherPluginsAtInstall" in previousState ? previousState.otherPluginsAtInstall : otherPluginIds(existingConfig),
  shownModelsAdded: mergeAdded(previousState.shownModelsAdded, shownModelsAdded),
  backups: [...(previousState.backups ?? []), ...(backupPath ? [backupPath] : [])],
  profileIds: managedProfileIds(ladder),
  droppedProfileIds: flags.allTiers ? [] : dropped.map((d) => d.entry.profileId),
  pluginDir: flags.skipPlugin ? (previousState.pluginDir ?? null) : pluginDir,
});
if (configChanged) {
  writeJsonFile(configPath, mergedConfig);
  console.log(`  기록: ${configPath}`);
} else {
  console.log("  설정은 이미 같은 내용이라 그대로 둡니다.");
}

if (flags.offline) {
  console.log("\n--offline: 파일 준비까지만 했습니다. 데몬이 켜져 있을 때 아래를 직접 실행하세요.");
  console.log("  paseo reload --json");
  if (!flags.skipPlugin) {
    console.log(`  paseo plugin install "${pluginDir}"`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
step("5/5 Paseo 에 반영");
// ---------------------------------------------------------------------------

const reload = paseo(["reload", "--json"]);
if (!reload.ok) {
  console.error(reload.stdout.slice(-2000));
  console.error(reload.stderr.slice(-2000));
  if (backupPath) {
    copyFileSync(backupPath, configPath);
    paseo(["reload", "--json"]);
    fail(`paseo reload 가 실패해 설정을 백업(${backupPath})으로 되돌렸습니다.`);
  }
  fail("paseo reload 가 실패했습니다. 위 오류를 확인하세요.");
}
console.log("  설정 다시 읽기 완료 (데몬 재시작 없음)");

if (!flags.skipPlugin) {
  let action;
  if (registered && samePath(registered.path ?? "", pluginDir)) {
    action = paseo(["plugin", "reload", PLUGIN_ID]);
  } else {
    if (registered) {
      const removed = paseo(["plugin", "remove", PLUGIN_ID]);
      if (!removed.ok) {
        console.error(removed.stderr.slice(-1000));
        fail(`기존 플러그인 등록을 해제하지 못했습니다. \`paseo plugin remove ${PLUGIN_ID}\` 를 직접 실행한 뒤 다시 시도하세요.`);
      }
    }
    action = paseo(["plugin", "install", pluginDir]);
  }
  if (!action.ok) {
    console.error(action.stdout.slice(-2000));
    console.error(action.stderr.slice(-2000));
    fail("플러그인을 Paseo 에 등록하지 못했습니다. 프로필과 규칙은 이미 적용됐습니다. 되돌리려면 `node uninstall.mjs`.");
  }

  let pluginStatus = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const list = paseoJson(["plugin", "ls", "--json"]);
    pluginStatus = Array.isArray(list) ? (list.find((p) => p.id === PLUGIN_ID) ?? null) : null;
    if (pluginStatus?.status === "running") break;
    await sleep(1500);
  }
  if (pluginStatus?.status !== "running") {
    console.error(paseo(["plugin", "logs", PLUGIN_ID]).stdout.slice(-3000));
    fail(`플러그인이 running 상태가 아닙니다 (현재: ${pluginStatus?.status ?? "등록 안 됨"}). 위 로그를 확인하세요. 되돌리려면 \`node uninstall.mjs\`.`);
  }
  console.log("  플러그인 상태: running");
}

console.log("\n설치가 끝났습니다.");
console.log(`  - Paseo 에서 새 채팅을 열고 프로필 "${ladder.orchestrators[0].name}" 를 선택해 시작하세요.`);
console.log("    (설치 전에 열려 있던 탭은 예전 프롬프트를 유지하고 자동 페일오버 대상도 아닙니다. 새 탭을 여세요.)");
console.log("  - 예시 프롬프트: PROMPTS.md");
console.log("  - 되돌리기: node uninstall.mjs");
