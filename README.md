# Paseo 다단계 폴백 & 오케스트레이터 페일오버 키트

[Paseo](https://paseo.sh)에 아래 두 가지를 얹는 설치 키트입니다. Windows / macOS / Linux 공통입니다.

1. **작업자 11단계 자동 폴백** — 오케스트레이터가 실작업을 하위 작업자에게 맡기고, 작업자가 세션 만료·일시적인 서비스 장애·쿼터/속도 제한 등으로 과제를 끝내지 못하면 같은 과제를 다음 순위 모델에 그대로 다시 맡깁니다.
2. **오케스트레이터 자동 페일오버** — 오케스트레이터 자신이 쿼터 소진/429로 멈추면, 데몬 플러그인이 같은 워크스페이스에 다음 오케스트레이터 탭을 열고 원래 요청과 진행 상황을 넘깁니다.

기존 Paseo 설정을 덮어쓰지 않고 **필요한 부분만 병합**하며, `node uninstall.mjs`로 되돌릴 수 있습니다.

## REA · Ghidra · IDA 설정

[독립형 분석 도구 키트 설치 안내](analysis-kit/README.md)에서 운영체제와 IDA 버전에 맞는 설정을 선택할 수 있습니다. 키트는 별도의 Codex 분석 프로젝트에서 실행됩니다.

---

## 먼저 읽어 주세요 (보안)

- 이 구성의 오케스트레이터와 작업자는 **권한 확인 없이** 실행됩니다(`bypassPermissions` / `full-access`). 에이전트가 이 PC에서 사용자 권한으로 파일을 읽고 쓰고 명령을 실행합니다.
- 주 용도가 "낯선 GitHub 저장소 분석"인 만큼, **저장소 안에 심어진 지시문(프롬프트 인젝션)이 그 권한으로 실행될 수 있습니다.** 중요한 자료나 자격 증명이 있는 PC보다는 VM이나 전용 계정에서 쓰기를 권합니다.
- Paseo 플러그인은 샌드박스가 없는 신뢰 코드입니다. 설치 전에 `plugin/paseo-orchestrator-failover/`의 소스를 직접 읽어 보세요(파일 3개). 설치 스크립트는 플러그인 전역 스위치(`pluginsEnabled`)를 켜며, 켜기 전에 무엇이 바뀌는지 보여 주고 동의를 구합니다.
- 사용자가 취소하거나 안전 정책에 따라 작업이 중단되면 해당 과제의 자동 인계도 중단합니다.

---

## 준비물

| 항목 | 조건 |
|---|---|
| Paseo | **0.18.2 이상**, 설치 후 실행 중일 것 (Desktop 또는 CLI 데몬) |
| Node.js / npm | Node.js 18 이상 |
| 에이전트 CLI 로그인 | `agy`(Antigravity), `claude`(Claude Code), `codex`(OpenAI Codex), `grok`(Grok Build) 중 **쓸 수 있는 것만 있어도 됩니다** |

구독이 모두 없어도 됩니다. 설치 스크립트가 이 PC에서 쓸 수 있는 프로바이더와 모델을 확인해 **쓸 수 없는 단계는 빼고** 설치합니다. 나중에 로그인이나 구독을 추가했다면 설치 스크립트를 다시 실행하면 됩니다.

---

## 설치

```bash
git clone https://github.com/khpark10/paseo_multi_agent.git
cd paseo_multi_agent
node install.mjs --dry-run   # 점검과 "무엇이 바뀌는지"만 보여 주고 아무것도 바꾸지 않음
node install.mjs             # 같은 내용을 보여 준 뒤 확인을 받고 설치
```

Windows에서 PowerShell 스크립트로 실행하고 싶다면(내부적으로 같은 `install.mjs`를 부릅니다):

```powershell
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
```

옵션: `--yes`(확인 생략), `--all-tiers`(쓸 수 없는 단계도 빼지 않음), `--skip-plugin`(프로필·규칙만 넣고 플러그인은 설치 안 함), `--home <폴더>`, `--plugin-dir <폴더>`. 전체 목록은 `node install.mjs --help`.

### 설치 스크립트가 하는 일

1. **사전 점검** — Node/npm, Paseo 버전, 데몬 실행 여부, 프로바이더별 로그인 상태와 모델 목록을 확인하고 단계별 사용 가능 여부를 표로 보여 줍니다.
2. **변경 계획 표시** — 설정 파일에서 바뀔 항목을 나열하고 동의를 구합니다.
3. **플러그인 준비** — `~/.paseo-plugins/paseo-orchestrator-failover`로 복사하고 `npm install`, 타입체크를 합니다. 여기서 실패하면 설정은 건드리지 않습니다.
4. **설정 병합** — `~/.paseo/config.json`을 `config.json.bak-<시각>`으로 백업한 뒤 아래 항목만 고칩니다.
5. **반영** — `paseo reload`(데몬 재시작 없음), 플러그인 등록, `running` 상태 확인. reload가 실패하면 백업으로 되돌립니다.

### `config.json`에서 바뀌는 것

| 키 | 변경 |
|---|---|
| `daemon.agentProfiles` | 키트 프로필(오케스트레이터 4개 + 작업자 10개 중 쓸 수 있는 것)을 id 기준으로 추가/갱신. **기존 프로필은 유지** |
| `daemon.appendSystemPrompt` | 기존 내용 뒤에 4줄짜리 "하위 작업자 규칙" 블록 추가 (`<!-- paseo-multi-agent:begin/end -->` 사이) |
| `daemon.mcp.injectIntoAgents` | `true` (오케스트레이터가 `create_agent` 등 Paseo 도구를 쓰는 데 필요) |
| `pluginsEnabled` | `true` (`--skip-plugin`이면 건드리지 않음). 이미 등록돼 있던 다른 플러그인도 함께 켜지므로 그런 경우 경고를 표시 |
| `agents.providers.*.shownModels` | 모델 목록을 이미 좁혀 쓰는 프로바이더에만 키트 모델을 덧붙임 |

`listen`, `relay`, `cors`, 다른 플러그인 등록(`plugins`) 등 **그 밖의 키는 건드리지 않습니다.**

---

## 사용

1. Paseo에서 **새 채팅**을 열고 프로필 **`Neon 오케스트레이터`**를 선택합니다. (Antigravity를 쓸 수 없는 PC에서는 설치 스크립트가 알려 준 첫 오케스트레이터 프로필을 고릅니다.)
2. [PROMPTS.md](PROMPTS.md)의 프롬프트를 붙여 넣습니다.

알아 둘 점:

- **오케스트레이터 프로필로 시작한 채팅만** 위임·폴백 규칙을 따르고 자동 페일오버 대상이 됩니다. 프로필 없이 연 일반 채팅은 평소처럼 동작합니다.
- 설치 전에 열려 있던 탭은 예전 프롬프트를 유지합니다. 새 탭을 여세요.

### 초안, 검수와 최종 반영

1. 오케스트레이터가 위임 전에 `task_open`으로 원요청 전문, 모든 수용 기준, 최종 경로를 등록합니다. 보고서는 별도 초안 디렉터리에서 작성하고, 코드 변경은 대상 저장소의 로컬 `main`에서 분리한 Git worktree에서 커밋합니다.
2. 작업자는 `task_resume`으로 동일한 초안과 요구사항을 읽습니다. `task_checkpoint`에 항목별 진행도와 다음 할 일을 남기면 후임에게 전달됩니다. 기록 전에 끊겨도 이미 저장한 초안은 남고, 기록이 없는 항목은 미확인 상태입니다.
3. 오케스트레이터가 `task_status`의 후보 버전을 파일·테스트로 확인한 뒤 `task_review`로 각 항목의 근거와 통과 여부를 기록합니다. 보고서 내용, 후보 커밋 또는 병합 기준 커밋이 달라지면 새 버전을 다시 검수합니다. 자동 페일오버로 열린 오케스트레이터는 같은 과제 목록과 검수 기록을 받습니다.
4. `task_release`는 같은 후보의 모든 항목이 통과해야 실행됩니다. 보고서는 검수한 바이트를 최종 경로에 한 번에 교체합니다. 코드 변경은 깨끗한 로컬 `main`에 검수한 커밋을 fast-forward합니다. 원격 push는 별도 작업입니다.

과제 기록과 초안은 데몬 계정의 `$PASEO_HOME/review-tasks/`(미설정 시 `~/.paseo/review-tasks/`)에 보관합니다. 작업자에게는 재개·진행 기록 도구만 제공됩니다. 게시·병합에는 플러그인과 에이전트 도구 주입을 지원하는 프로바이더가 필요합니다. 도구가 없으면 초안 상태에서 멈춥니다.

이 검수는 키트의 게시·병합 경로에 적용됩니다. 기존 `full-access` 작업자가 같은 OS 계정으로 직접 파일이나 Git을 조작하는 것까지 격리하려면 작업자 계정의 쓰기 권한과 원격 저장소의 보호 규칙도 분리해야 합니다.

### 작업자 폴백 사다리

| 순위 | 프로필 ID | Provider / Model | Mode | Thinking |
|---:|---|---|---|---|
| 1 | `worker-01-fable-5-2` | `claude/claude-fable-5-2` | `bypassPermissions` | `high` |
| 2 | `worker-02-fable-5-1` | `claude/claude-fable-5-1` | `bypassPermissions` | `high` |
| 3 | `worker-03-astra-6-2` | `codex/gpt-6.2-astra` | `full-access` | `high` |
| 4 | `worker-04-astra-6` | `codex/gpt-6-astra` | `full-access` | `high` |
| 5 | `worker-05-sol-6-2` | `codex/gpt-6.2-sol` | `full-access` | `high` |
| 6 | `worker-06-opus-5-5` | `claude/claude-opus-5-5` | `bypassPermissions` | `high` |
| 7 | `worker-07-argon` | `antigravity/gemini-pro-orchestrator-argon` | `full-access` | *(없음)* |
| 8 | `worker-08-sol-6` | `codex/gpt-6-sol` | `full-access` | `high` |
| 9 | `worker-09-neon` | `antigravity/gemini-4-neon` | `full-access` | `high` |
| 10 | `worker-10-sol-5-6` | `codex/gpt-5.6-sol` | `full-access` | `high` |
| 11 | `worker-11-grok-4-7` | `grok/grok-4.7` | `default` | `high` |

- 병렬로 나눈 하위 과제는 과제별로 따로 폴백합니다. 막힌 과제만 다음 순위로 내려갑니다.
- 하위 작업자는 첫 프롬프트의 `[하위 작업자: …]` 표시 때문에 다시 위임하지 않습니다(무한 재위임 방지).

#### 11순위 Grok 준비 (선택)

`grok`은 Paseo에 기본으로 들어 있는 프로바이더가 아닙니다. 아래를 마치지 않은 PC에서는 설치 스크립트가 11순위를 자동으로 뺍니다.

1. [Grok Build CLI](https://docs.x.ai/build/overview)를 설치하고 `grok login`으로 로그인합니다. `grok models`에 `grok-4.7`이 보이면 됩니다.
2. `~/.paseo/config.json`에 ACP 프로바이더를 추가하고 `paseo reload`를 실행합니다. `command`의 첫 항목은 이 PC의 `grok` 실행 파일 경로입니다.

   ```json
   "agents": {
     "providers": {
       "grok": {
         "extends": "acp",
         "label": "Grok",
         "command": ["grok", "--always-approve", "--permission-mode", "bypassPermissions", "--no-auto-update", "agent", "stdio"]
       }
     }
   }
   ```

   Grok의 ACP 모드(`default`/`plan`/`ask`)에는 권한 확인을 끄는 모드가 없습니다. `--permission-mode bypassPermissions`가 없으면 작업자가 파일을 고치거나 명령을 실행할 때마다 승인을 기다리며 멈춥니다. 이 설정은 이 PC에서 여는 **모든** Grok 채팅에 적용됩니다.

### 오케스트레이터 페일오버 체인

| 단계 | 프로필 | Provider / Model |
|---:|---|---|
| 0 (기본 창구) | `Neon 오케스트레이터` | `antigravity/gemini-4-neon` |
| 1 | `Codex 오케스트레이터 (백업)` | `codex/gpt-6.2-sol` |
| 2 | `Codex Sol 6 오케스트레이터 (백업 2)` | `codex/gpt-6-sol` |
| 3 | `Opus 오케스트레이터 (백업 3)` | `claude/claude-opus-5-5` |

플러그인은 오케스트레이터 프로필로 만든 에이전트에 단계 표시(메타데이터)를 남겨 두었다가, 그 에이전트의 턴이 쿼터/속도 제한 오류로 끝나면 다음 단계 에이전트를 `[Failover: <모델>] <원래 제목>`이라는 제목으로 만들고 첫 요청·최근 요청·마지막 진행 기록·같은 워크스페이스의 작업자 현황을 넘깁니다. 어느 단계에서든 사람이 직접 그 프로필을 골라 시작할 수도 있습니다.

위 두 표의 원본은 [`kit/ladder.json`](kit/ladder.json) 하나입니다.

---

## 순서나 모델 바꾸기

1. `kit/ladder.json`을 고칩니다(`workers`는 위에서부터 폴백 순서, `orchestrators`는 페일오버 순서).
2. `node kit/generate.mjs` — 저장소 안의 생성 파일(`plugin/…/server/chain.ts`)을 다시 만듭니다.
3. `node install.mjs` — 프로필·프롬프트·플러그인 체인이 모두 새 순서로 다시 설치됩니다.

프로필의 프롬프트, 호스트 규칙, 플러그인 체인이 모두 이 파일에서 생성되므로 여러 곳을 따로 고칠 필요가 없습니다. 이 README의 두 표만 손으로 맞춰 주세요. 병합될 내용을 미리 보려면 `node kit/generate.mjs --print`.

---

## 제거

```bash
node uninstall.mjs --dry-run   # 걷어낼 내용만 표시
node uninstall.mjs
```

키트 프로필, `appendSystemPrompt`의 키트 블록, 플러그인 등록과 복사해 둔 플러그인 폴더를 지우고, `injectIntoAgents`·`pluginsEnabled`·`shownModels`는 설치 전 값으로 되돌립니다(설치 뒤에 다른 플러그인을 추가했다면 `pluginsEnabled`는 켠 채로 둡니다). 직접 만든 프로필과 그 밖의 설정은 그대로입니다. 설치 때 만든 백업 파일 경로도 마지막에 알려 줍니다.

---

## 문제 해결

| 증상 | 확인할 것 |
|---|---|
| `[중단] Paseo 데몬이 실행 중이 아닙니다` | Paseo 앱을 켜거나 `paseo start` |
| 어떤 단계가 `제외`로 나옴 | `paseo provider ls`에서 해당 프로바이더가 `available`인지, `paseo provider models <provider>`에 그 모델이 있는지. 해당 CLI에 로그인한 뒤 설치를 다시 실행 |
| 플러그인이 `running`이 아님 | `paseo plugin ls`의 ERROR 열, `paseo plugin logs paseo-orchestrator-failover` |
| 오케스트레이터가 위임하지 않고 직접 작업함 | 프로필 없이 연 채팅이거나 설치 전부터 열려 있던 탭인지 확인. 새 탭에서 오케스트레이터 프로필을 선택 |
| 쿼터로 멈췄는데 자동 인계가 안 됨 | 그 채팅이 오케스트레이터 프로필로 **설치 뒤에** 만든 것인지 확인. 플러그인 로그에 `Auto-failover triggered` 또는 오류가 있는지 확인. 자동으로 열린 후임 탭에서의 재개는 PROMPTS.md 4번 |

---

## 검증 상태

- 개발 테스트는 Node.js 23.6 이상과 Git이 필요합니다. 저장소 루트에서 `npm ci --prefix plugin/paseo-orchestrator-failover`로 의존성을 설치하고 `node --test "kit/test/*.test.mjs"`를 실행합니다. 실제 하위 프로세스를 작성·검수·게시 직후에 종료시키고, 임시 저장소에서 검수한 커밋만 `main`에 병합되는지 확인합니다. 429는 모의 Paseo 이벤트로 주입합니다.
- 설치 → 재설치 → 제거를 임시 홈 폴더에서 돌려 설정이 설치 전과 같아지는 것을 확인했습니다.
- **실제 쿼터 소진 상황에서의 자동 페일오버는 아직 실측하지 못했습니다.** 프로바이더가 내는 실제 오류 문구가 플러그인의 감지 패턴과 맞는지는 실제로 한 번 겪어 봐야 확인됩니다. 안 잡히는 문구를 발견하면 `server/failover.ts`의 `QUOTA_OR_RATE_LIMIT_RE`에 추가하세요.

---

## 폴더 구성

```text
paseo_multi_agent/
├── README.md
├── PROMPTS.md                    # 바로 복사해 쓰는 프롬프트 모음
├── install.mjs                   # 설치 (공통)
├── uninstall.mjs                 # 제거 (공통)
├── install-windows.ps1           # install.mjs 를 부르는 Windows 래퍼
├── analysis-kit/                 # REA · Ghidra · IDA 분석 도구 키트 (별도 설치)
├── kit/
│   ├── ladder.json               # 폴백/페일오버 순서의 유일한 원본
│   ├── lib.mjs                   # 프로필·프롬프트 생성, 설정 병합 로직
│   ├── generate.mjs              # ladder.json → 생성 파일 갱신 / 미리 보기
│   └── test/                     # 모의 테스트
└── plugin/
    └── paseo-orchestrator-failover/
        ├── paseo-plugin.json
        ├── index.server.ts
        └── server/
            ├── chain.ts          # 생성 파일 (직접 고치지 않음)
            └── failover.ts       # 단계 표시 + 쿼터 감지 + 인계
```
