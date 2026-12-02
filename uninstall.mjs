#!/usr/bin/env node
// 키트가 넣은 것만 걷어낸다: 키트 프로필, appendSystemPrompt 의 키트 블록, 페일오버 플러그인.
// 사용자가 따로 만든 프로필·설정·다른 플러그인은 건드리지 않는다.
//
//   node uninstall.mjs            바뀔 내용 표시 → 확인 후 제거
//   node uninstall.mjs --dry-run  바뀔 내용만 표시

import { copyFileSync, existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  PLUGIN_ID,
  STATE_FILE_NAME,
  loadLadder,
  managedProfileIds,
  parseArgs,
  readJsonFile,
  readJsonIfExists,
  run,
  runJson,
  timestamp,
  unmergeConfig,
  writeJsonFile,
} from "./kit/lib.mjs";

const HELP = `사용법: node uninstall.mjs [옵션]

  --dry-run            바뀔 내용만 출력하고 아무것도 바꾸지 않는다
  --yes, -y            확인 질문 없이 진행한다
  --keep-plugin-files  플러그인 등록만 해제하고 복사해 둔 폴더는 남긴다
  --home <폴더>        Paseo 홈 폴더 (기본: PASEO_HOME 또는 실행 중인 데몬의 홈, 없으면 ~/.paseo)
  --offline            paseo CLI 를 호출하지 않는다 (설정 파일만 고침)
  --help, -h           이 도움말
`;

function fail(message) {
  console.error(`\n[중단] ${message}`);
  process.exit(1);
}

function samePath(a, b) {
  const norm = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

let flags;
try {
  flags = parseArgs(process.argv.slice(2), {
    "--dry-run": { name: "dryRun" },
    "--yes": { name: "yes" },
    "-y": { name: "yes" },
    "--keep-plugin-files": { name: "keepPluginFiles" },
    "--home": { name: "home", value: true },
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

const homeArgs = flags.home ? ["--home", resolve(flags.home)] : [];
const paseo = (args) => run("paseo", [...homeArgs, ...args]);

let paseoHome = flags.home ? resolve(flags.home) : (process.env.PASEO_HOME ?? null);
if (!paseoHome && !flags.offline) {
  paseoHome = runJson("paseo", ["daemon", "status", "--json"])?.home ?? null;
}
paseoHome = paseoHome ?? join(homedir(), ".paseo");
const configPath = join(paseoHome, "config.json");
const statePath = join(paseoHome, STATE_FILE_NAME);

console.log("Paseo 다단계 폴백 키트 제거");
console.log(`  설정 파일: ${configPath}`);

const state = readJsonIfExists(statePath) ?? {};
let existingConfig = null;
if (existsSync(configPath)) {
  try {
    existingConfig = readJsonFile(configPath);
  } catch (err) {
    fail(`${configPath} 를 JSON 으로 읽을 수 없습니다 (${err.message}).`);
  }
}

const managedIds = [...new Set([...managedProfileIds(loadLadder()), ...(state.profileIds ?? [])])];
const { config: nextConfig, changes } = unmergeConfig(existingConfig ?? {}, { managedIds, state });
const configChanged = existingConfig !== null && JSON.stringify(existingConfig) !== JSON.stringify(nextConfig);

if (changes.length === 0) {
  console.log("    설정에서 걷어낼 키트 항목이 없습니다.");
} else {
  for (const change of changes) {
    console.log(`    - ${change}`);
  }
}

let registered = null;
if (!flags.offline) {
  const list = runJson("paseo", [...homeArgs, "plugin", "ls", "--json"]);
  registered = Array.isArray(list) ? (list.find((p) => p.id === PLUGIN_ID) ?? null) : null;
}
const defaultPluginDir = join(homedir(), ".paseo-plugins", PLUGIN_ID);
// 이 키트가 복사해 둔 폴더만 지운다. 다른 곳에서 직접 등록한 폴더는 등록만 해제한다.
const pluginDirs = [...new Set([state.pluginDir, defaultPluginDir].filter(Boolean).map((p) => resolve(p)))].filter(
  (dir) => existsSync(dir),
);
if (registered) {
  console.log(`  플러그인 등록 해제: ${PLUGIN_ID} (${registered.path})`);
}
if (!flags.keepPluginFiles) {
  for (const dir of pluginDirs) {
    console.log(`  플러그인 폴더 삭제: ${dir}`);
  }
}
if (registered && !pluginDirs.some((dir) => samePath(dir, registered.path ?? ""))) {
  console.log(`  (참고) 등록된 폴더 ${registered.path} 는 이 키트가 만든 것이 아니어서 지우지 않습니다.`);
}

if (flags.dryRun) {
  console.log("\n--dry-run: 아무것도 바꾸지 않았습니다.");
  process.exit(0);
}
if (!flags.yes) {
  if (!process.stdin.isTTY) {
    fail("확인 질문을 할 수 없는 환경입니다. 내용을 확인했다면 --yes 를 붙여 다시 실행하세요.");
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("\n위 내용대로 제거할까요? [y/N] ")).trim().toLowerCase();
  rl.close();
  if (answer !== "y" && answer !== "yes") {
    console.log("제거하지 않았습니다. 바뀐 것은 없습니다.");
    process.exit(0);
  }
}

if (registered) {
  const removed = paseo(["plugin", "remove", PLUGIN_ID]);
  if (!removed.ok) {
    console.error(removed.stderr.slice(-1000));
    fail(`플러그인 등록을 해제하지 못했습니다. \`paseo plugin remove ${PLUGIN_ID}\` 를 직접 실행해 보세요.`);
  }
  console.log("  플러그인 등록 해제 완료");
  // plugin remove 가 config.json 의 plugins 항목을 고치므로, 그 결과 위에서 다시 계산한다.
  existingConfig = readJsonIfExists(configPath) ?? existingConfig;
}

if (existingConfig !== null) {
  const result = unmergeConfig(existingConfig, { managedIds, state });
  if (JSON.stringify(existingConfig) !== JSON.stringify(result.config)) {
    const backupPath = `${configPath}.bak-${timestamp()}`;
    copyFileSync(configPath, backupPath);
    writeJsonFile(configPath, result.config);
    console.log(`  설정 정리 완료 (백업: ${backupPath})`);
  } else if (configChanged) {
    console.log("  설정은 이미 정리된 상태입니다.");
  }
}

if (!flags.offline) {
  const reload = paseo(["reload", "--json"]);
  if (!reload.ok) {
    console.error(reload.stderr.slice(-1000));
    console.error("  (경고) paseo reload 가 실패했습니다. Paseo 를 다시 켜면 설정이 반영됩니다.");
  } else {
    console.log("  설정 다시 읽기 완료");
  }
}

if (!flags.keepPluginFiles) {
  for (const dir of pluginDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
      console.log(`  삭제: ${dir}`);
    } catch (err) {
      console.error(`  (경고) ${dir} 를 지우지 못했습니다: ${err.message}`);
    }
  }
}
rmSync(statePath, { force: true });

console.log("\n제거가 끝났습니다.");
if ((state.backups ?? []).length > 0) {
  console.log("  설치 전 설정 백업(필요 없으면 직접 지우세요):");
  for (const backup of state.backups) {
    console.log(`    ${backup}`);
  }
}
