# Paseo 분석 도구 설정 키트

Windows, macOS, Linux에서 설치된 분석 도구를 사용해 로컬 파일의 형식, 함수, 문자열, 디컴파일 결과를 살펴볼 수 있도록 Codex CLI용 MCP 설정을 만듭니다. 별도의 분석 프로젝트에서 실행하는 독립형 키트입니다.

## 시작하기

1. Codex CLI와 **Node.js 26.12.1 이상**을 준비한 뒤 아래 명령을 실행합니다. ZIP을 받았다면 압축을 푼 키트 폴더에서 `npm ci`부터 실행하세요.

   ```sh
   git clone https://github.com/khpark10/paseo_multi_agent.git
   cd paseo_multi_agent/analysis-kit
   npm ci
   ```

   REA 7.0.0이 이 폴더에 설치됩니다. 이미 설치된 REA 7.0.0을 사용하려면 설정 JSON에 `"reaEntry"`를 추가하고 해당 설치 폴더의 `scripts/rea.mjs` 절대 경로를 지정하세요. `local-mcp`만 쓰는 경우에는 npm 설치를 생략할 수 있습니다.
2. 다음 명령으로 `settings.json`을 만든 뒤 아래 프로필 예시에 맞게 수정합니다. 경로는 **Codex CLI가 실행되는 머신**의 절대 경로를 넣습니다. Windows의 JSON 경로에는 `C:/tools/...`처럼 슬래시를 써도 됩니다. WSL에서 실행한다면 WSL 쪽 Node와 파일 경로를 사용하세요.

   ```sh
   node -e "const fs = require('node:fs'); fs.copyFileSync('settings.example.json', 'settings.json', fs.constants.COPYFILE_EXCL)"
   ```

3. 아래 명령으로 설정과 경로를 확인하고 새 폴더에 설정 조각을 만듭니다.

   ```sh
   node setup.mjs settings.json --check
   node setup.mjs settings.json generated-analysis
   ```

4. **이 저장소 밖에** 분석 작업용 폴더를 하나 만듭니다. 생성한 `generated-analysis/codex-mcp.toml`을 그 폴더의 `.codex/config.toml`에 복사합니다. 이미 프로젝트 설정이 있다면 TOML 내용을 추가하고, 같은 이름의 서버 테이블이 있으면 해당 테이블과 하위 `.env`를 교체합니다. IDA 프로필의 `ida-mcp.json`은 경로가 참조되므로 생성 폴더에 보관합니다.
5. 분석 작업 폴더에서 `codex`를 실행합니다. 신뢰 여부를 묻는 경우 해당 폴더와 설정을 확인한 뒤 신뢰를 선택합니다. `/mcp`로 등록을 확인하고, REA 프로필에서는 `binary_session`으로 엔진 상태를 확인합니다. [Codex 프로젝트 설정](https://developers.openai.com/codex/mcp)

설정 조각에는 개별 도구 호출 확인과 명시적 도구 허용 목록이 포함됩니다. 생성 명령은 기존 설정을 직접 수정하지 않습니다. 생성물에는 머신마다 다른 절대 경로가 들어가므로 친구에게는 이 키트와 예시를 공유하세요.

## 프로필

| 프로필 | 필요한 환경 |
| --- | --- |
| `rea` | 설치된 REA. 엔진은 REA가 감지한 환경에 따라 선택 |
| `ghidra` | Ghidra 배포판과 그 버전이 요구하는 JDK. REA의 Windows x64 지원은 실험적 |
| `ida-idalib` | idalib이 활성화된 IDA Pro와 호환되는 `idalib-mcp`의 데이터베이스 supervisor |
| `ida-hexrays` | IDA 9.4 이상, idalib, 공식 Hex-Rays IDA MCP, Python 3.11 이상, uv, Git |
| `ida-gui` | 설치한 IDA 버전과 호환되며 REA가 지원하는 native 브리지, IDA GUI에서 열린 원본 바이너리 |
| `local-mcp` | 설치한 분석용 MCP 서버의 로컬 Streamable HTTP 주소 또는 stdio 실행 파일, 사용할 조회 도구 이름 |

`idalib`은 IDA Pro 9.0에서 도입됐습니다. 실제 headless 연결은 IDA 라이선스와 선택한 MCP 서버의 버전 요구사항도 충족해야 합니다. 9.0 미만에서는 설치 버전을 지원하는 GUI 브리지 또는 Ghidra를 선택하세요. 일부 IDA 버전은 자체 배치 실행도 지원합니다. [IDA 9.0 릴리스 노트](https://docs.hex-rays.com/9.0/release-notes/9_0) · [REA의 IDA 호환 프로필](https://github.com/morluto/rea/blob/main/docs/providers/ida-provider.md)

### REA 기본

```json
{ "profile": "rea" }
```

### Ghidra headless

```json
{
  "profile": "ghidra",
  "ghidraDir": "C:/tools/ghidra",
  "javaHome": "C:/Program Files/Java/jdk-21"
}
```

Ghidra 배포판에서 요구하는 JDK 버전을 확인하세요. 세션의 PATH에 호환 JDK가 있으면 `javaHome`은 생략할 수 있습니다. [Ghidra 설치 가이드](https://github.com/NationalSecurityAgency/ghidra/blob/master/GhidraDocs/GettingStarted.md) · [REA Ghidra 설치 및 Windows 환경](https://github.com/morluto/rea/blob/main/docs/installation.md)

### IDA Pro idalib headless

```json
{
  "profile": "ida-idalib",
  "command": "C:/tools/ida-mcp/Scripts/idalib-mcp.exe"
}
```

`idb_open`, `idb_list`, `idb_close`를 제공하는 supervisor 빌드와 활성화된 idalib을 사용합니다. 설치 버전과 활성화 방법은 [ida-pro-mcp](https://github.com/mrexodia/ida-pro-mcp)와 [REA 호환 가이드](https://github.com/morluto/rea/blob/main/docs/providers/ida-provider.md)를 참고하세요.

### 공식 Hex-Rays headless MCP

```json
{
  "profile": "ida-hexrays",
  "command": "C:/tools/ida-mcp/Scripts/ida-mcp.exe"
}
```

공식 서버와 설치한 IDA 버전의 호환성을 확인하세요. Windows에서는 프로필의 `command`에 실제 `.exe`를 지정합니다. macOS와 Linux에서는 실행 권한이 있는 파일의 절대 경로를 지정합니다. [공식 MCP 연결 형식과 요구사항](https://github.com/morluto/rea/blob/main/docs/providers/ida-provider.md#use-the-official-hex-rays-ida-mcp)

### IDA GUI 연결

```json
{
  "profile": "ida-gui",
  "url": "http://127.0.0.1:13337/mcp"
}
```

호환 native 브리지를 loopback에 바인딩하거나 해당 포트의 외부 접근을 방화벽에서 제한하세요. IDA GUI에서 원본 바이너리를 열고 같은 원본 파일을 REA에 지정합니다. REA는 GUI에 열려 있는 입력의 SHA-256을 확인합니다. REA의 `native` 프로필과 호환되지 않는 구형 브리지는 아래 `local-mcp`에서 Streamable HTTP 또는 stdio를 지원하는 경우 직접 연결할 수 있습니다. SSE 전용 서버는 해당 서버 문서에서 지원 클라이언트를 확인하세요. [REA native 브리지 요구사항](https://github.com/morluto/rea/blob/main/docs/providers/ida-provider.md#native-ida-mcp-bridge)

### 다른 로컬 분석 MCP 연결

```json
{
  "profile": "local-mcp",
  "url": "http://127.0.0.1:8765/mcp",
  "tools": ["get_metadata", "list_functions"]
}
```

서버가 실제로 제공하는 조회 도구 이름으로 `tools`를 바꾸세요. stdio라면 `url` 대신 `command`에 실행 파일의 절대 경로를 넣고, 필요한 인수를 `args` 문자열 배열로 지정합니다. 등록 형식은 [Codex MCP 설정 문서](https://developers.openai.com/codex/mcp)를 참고하세요.

## 연결이 안 될 때

- `--check`가 실패하면 해당 경로부터 확인하세요. Java 버전, IDA 라이선스, HTTP 브리지 상태는 파일 검사로 확인할 수 없습니다.
- REA가 실행되지만 엔진이 보이지 않으면 REA 실행 환경에서 생성한 TOML의 `.env` 항목을 환경 변수로 설정하고 `rea doctor --provider ghidra --json` 또는 `rea doctor --provider ida --json`을 실행하세요. REA CLI를 키트에서만 설치했다면 `rea` 대신 `node node_modules/rea-agents/scripts/rea.mjs`를 사용합니다.
- 연결을 제거하려면 분석 작업 폴더의 `.codex/config.toml`에서 이번에 추가한 `mcp_servers.rea_static` 또는 `mcp_servers.local_static_analysis` 테이블과 해당 하위 테이블을 삭제한 뒤 Codex를 다시 시작합니다.
