#!/usr/bin/env node
// kit/ladder.json 을 고친 뒤 실행하면 저장소에 들어 있는 생성 파일을 다시 만든다.
//   node kit/generate.mjs            생성 파일 갱신
//   node kit/generate.mjs --check    생성 파일이 ladder.json 과 맞는지만 확인 (다르면 종료 코드 1)
//   node kit/generate.mjs --print    설치 시 config.json 에 병합될 내용 미리 보기

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLUGIN_SOURCE_DIR,
  buildAppendBlock,
  buildChainTs,
  buildProfiles,
  loadLadder,
} from "./lib.mjs";

const mode = process.argv[2] ?? "";
const ladder = loadLadder();
const chainPath = join(PLUGIN_SOURCE_DIR, "server", "chain.ts");
const expected = buildChainTs(ladder);
const normalize = (text) => text.replace(/\r\n/g, "\n");

if (mode === "--print") {
  console.log(
    JSON.stringify(
      { daemon: { appendSystemPrompt: buildAppendBlock(), agentProfiles: buildProfiles(ladder) } },
      null,
      2,
    ),
  );
} else if (mode === "--check") {
  const actual = existsSync(chainPath) ? normalize(readFileSync(chainPath, "utf8")) : "";
  if (actual !== expected) {
    console.error("server/chain.ts 가 kit/ladder.json 과 다릅니다. `node kit/generate.mjs` 를 실행하세요.");
    process.exit(1);
  }
  console.log("생성 파일이 kit/ladder.json 과 일치합니다.");
} else if (mode === "") {
  writeFileSync(chainPath, expected, "utf8");
  console.log(`갱신: ${chainPath}`);
} else {
  console.error(`알 수 없는 옵션: ${mode}`);
  process.exit(1);
}
