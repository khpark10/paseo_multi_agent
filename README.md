# Paseo 자동 폴백 & 오케스트레이터 페일오버 세팅 키트

이 폴더를 다른 PC(Windows / macOS / Linux)로 그대로 복사하면, **기본 채팅(Neon) + 10단계 작업자 자동 폴백 + 오케스트레이터 쿼터 소진 시 자동 페일오버(Codex/Claude)** 구성을 2분 만에 동일하게 재현할 수 있습니다.

## REA · Ghidra · IDA 설정

[독립형 분석 도구 키트 설치 안내](analysis-kit/README.md)에서 운영체제와 IDA 버전에 맞는 설정을 선택할 수 있습니다. 키트는 별도의 Codex 분석 프로젝트에서 실행됩니다.

---

## 폴더 구성

```text
paseo-fallback-setup/
├── README.md                              # 전체 구조 설명 및 다른 PC 설치 가이드 (이 문서)
├── PROMPTS.md                             # 분석 폴더에서 바로 복사해 쓰는 프롬프트 모음
├── install-windows.ps1                    # Windows용 원클릭 자동 설치 스크립트
├── config/
│   └── config.json                        # Paseo 데몬 설정 (프로필 12개 + 시스템 프롬프트 + 모델 목록)
└── plugin/
    └── paseo-orchestrator-failover/       # 오케스트레이터 쿼터/429 자동 페일오버 로컬 플러그인
        ├── paseo-plugin.json
        ├── package.json
        ├── package-lock.json
        ├── tsconfig.json
        ├── index.server.ts
        └── server/
            └── failover.ts
```

---

## 전체 아키텍처 요약

### 1) 작업자 10단계 자동 폴백 사다리 (`config/config.json`)
GitHub 코드 분석 등에서 상위 모델이 `[cyber]` 차단, `API Error`, 쿼터/속도 제한, 프로바이더 오류로 실패할 때 **실패한 작업자를 정리하고 원본 과제를 그대로 다음 순위 모델에 자동 재위임**합니다.

| 순위 | 프로필 ID | Provider / Model | Mode | Thinking |
|---:|---|---|---|---|
| 1 | `worker-01-fable-5-2` | `claude/claude-fable-5-2` | `bypassPermissions` | `high` |
| 2 | `worker-02-fable-5-1` | `claude/claude-fable-5-1` | `bypassPermissions` | `high` |
| 3 | `worker-03-astra-6-2` | `codex/gpt-6.2-astra` | `full-access` | `high` |
| 4 | `worker-04-astra-6` | `codex/gpt-6-astra` | `full-access` | `high` |
| 5 | `worker-05-sol-6-2` | `codex/gpt-6.2-sol` | `full-access` | `high` |
| 6 | `worker-06-opus-5-5` | `claude/claude-opus-5-5` | `bypassPermissions` | `high` |
| 7 | `worker-07-argon` | `antigravity/gemini-pro-orchestrator-argon` | `full-access` | *(생략)* |
| 8 | `worker-08-sol-6` | `codex/gpt-6-sol` | `full-access` | `high` |
| 9 | `worker-09-neon` | `antigravity/gemini-4-neon` | `full-access` | `high` |
| 10 | `worker-10-sol-5-6` | `codex/gpt-5.6-sol` | `full-access` | `high` |

- **병렬 독립 폴백**: 여러 하위 작업 중 막히는 파트만 다음 순위로 내려가고, 통과하는 파트는 상위 모델로 유지됩니다.
- **무한 재위임 방지**: 9순위(`Neon`)를 포함한 모든 하위 작업자는 `initialPrompt`의 `[하위 작업자]` 표시와 `labels.role = "worker"`로 인해 재위임하지 않고 직접 수행합니다.

### 2) 메인 오케스트레이터 쿼터 소진 자동 페일오버 (`plugin/paseo-orchestrator-failover`)
메인 오케스트레이터(`Neon`) 본인이 쿼터 소진 / 429 rate limit으로 멈추면, 데몬 플러그인(`agent.turn.after` 훅)이 **LLM 밖에서 자동 감지**해 같은 워크스페이스에 다음 오케스트레이터 탭을 자동으로 열고 원요청·진행 상황·기존 하위 작업자 현황을 인계합니다.

| 단계 | Provider / Model | 표시 이름 |
|---:|---|---|
| 0 (기본 채팅) | `antigravity/gemini-4-neon` | `Neon` |
| 1 (1차 페일오버) | `codex/gpt-6.2-sol` | `Codex Sol 6.2` |
| 2 (2차 페일오버) | `codex/gpt-6-sol` | `Codex Sol 6` |
| 3 (3차 페일오버) | `claude/claude-opus-5-5` | `Claude Opus 5.5` |

---

## 다른 PC에서 동일하게 세팅하는 방법

### 사전 준비 (다른 PC)
1. **Paseo** 설치 및 실행 (Desktop 또는 CLI 데몬)
2. 사용할 CLI 로그인 완료: `agy` (Antigravity), `claude` (Claude Code), `codex` (OpenAI Codex)
3. **Node.js / npm** 설치 확인

---

### 방법 A: Windows 원클릭 설치 (추천)

이 폴더(`paseo-fallback-setup`)를 다른 Windows PC에 복사한 뒤 PowerShell에서 실행합니다:

```powershell
cd "$HOME\Desktop\paseo-fallback-setup"
powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
```

스크립트가 자동으로 수행하는 작업:
1. 기존 `~/.paseo/config.json` 백업 (`config.json.bak-<타임스탬프>`)
2. `config/config.json` → `~/.paseo/config.json` 복사
3. 플러그인을 `%USERPROFILE%\.paseo-plugins\paseo-orchestrator-failover`로 복사 후 `npm.cmd install` + `npm.cmd run typecheck`
4. `paseo reload --json` 실행 (`pluginsEnabled`, 프로필, 시스템 프롬프트 즉시 반영)
5. `paseo plugin install` 실행 및 `paseo plugin ls`로 `running` 상태 확인

---

### 방법 B: macOS / Linux / 수동 설치

```bash
# 1. 기존 Paseo 설정 백업 및 복사
cp ~/.paseo/config.json ~/.paseo/config.json.bak 2>/dev/null || true
cp ./config/config.json ~/.paseo/config.json

# 2. 플러그인을 영구 경로로 복사 및 의존성 설치
mkdir -p ~/.paseo-plugins
cp -r ./plugin/paseo-orchestrator-failover ~/.paseo-plugins/paseo-orchestrator-failover
cd ~/.paseo-plugins/paseo-orchestrator-failover
npm install
npm run typecheck

# 3. Paseo 설정 리로드 및 플러그인 등록 (데몬 재시작 불필요)
paseo reload --json
paseo plugin install ~/.paseo-plugins/paseo-orchestrator-failover

# 4. 정상 실행 확인
paseo plugin ls
paseo plugin logs paseo-orchestrator-failover
```

---

## 운영 & 커스터마이징 팁

- **플러그인 상태 / 페일오버 로그 확인**:
  ```bash
  paseo plugin ls
  paseo plugin logs paseo-orchestrator-failover
  ```
- **작업자 10단계 순서 변경**: `~/.paseo/config.json`의 `daemon.agentProfiles` 및 `daemon.appendSystemPrompt` 수정 후 `paseo reload --json`
- **오케스트레이터 페일오버 순서 변경**: 플러그인 폴더의 `server/failover.ts` 안 `ORCHESTRATOR_CHAIN` 배열 수정 → `npm run typecheck` → `paseo plugin reload paseo-orchestrator-failover`
- **실전 분석 프롬프트**: 같은 폴더의 `PROMPTS.md` 참고
