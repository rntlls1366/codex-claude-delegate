# Codex에서 Claude에게 구현·검토 위임

“Claude에게 이 파서 수정을 맡겨줘” 또는 “클로드로 이 변경을 리뷰해줘”라고 요청하면 Codex가 필요한 파일과 적용 지침을 골라 Claude Code 구독 세션에 위임합니다. Codex가 결과를 검증하고 구현 결과를 원본 프로젝트에 반영합니다. 같은 작업 범위의 파일 전송을 매번 다시 승인할 필요가 없습니다.

## 설치와 사용

Node.js 20 이상과 본인의 Claude 구독에 로그인된 Claude Code CLI가 필요합니다. CLI는 `--restricted`, `claudeMdExcludes`, `--json-schema`를 지원해야 합니다.

1. Codex 채팅에 아래 문장을 입력합니다.

   ```text
   $skill-installer https://github.com/rntlls1366/codex-claude-delegate/tree/main/claude-delegate 스킬을 설치해줘.
   ```

2. 설치된 `claude-delegate` 폴더에서 `.env.example`을 같은 폴더에 `.env`로 복사합니다. 기본 위치는 `~/.codex/skills/claude-delegate`입니다. `CODEX_HOME`을 지정했다면 그 아래의 `skills/claude-delegate`에 설치됩니다. `.env`에 사용할 모델을 적습니다. 예시 파일의 기본값은 `sonnet`입니다.

   ```dotenv
   CLAUDE_MODEL=sonnet
   ```

3. 새 Codex 채팅에서 아래처럼 요청합니다.

   ```text
   $claude-delegate 이번 변경을 Claude에게 리뷰시켜줘.
   ```

모델을 바꾸려면 설치된 스킬 폴더의 `.env`를 편집합니다. 실행기는 작업을 준비할 때와 실행할 때 `CLAUDE_MODEL`을 각각 읽습니다. 단일 실행이나 병렬 호출 묶음마다 `claude update`를 한 번 실행하고 버전과 구독 로그인을 확인합니다. 추론 강도는 CLI 기본값을 따릅니다.

저장소를 내려받아 아래 명령 예시를 직접 실행할 때도 `claude-delegate/.env.example`을 `claude-delegate/.env`로 복사합니다.

## 동작

- Codex는 [스킬 지침](claude-delegate/SKILL.md)에 따라 요청 JSON을 만들고 `delegate --request` 한 번으로 작업을 실행합니다. 로컬 준비만 하거나 전송 전 패킷을 검사하려면 `prepare`와 `run`을 나눠 사용할 수 있습니다.
- 전역·프로젝트의 개인 `CLAUDE.md`와 Claude 규칙은 해당 세션의 로딩 대상에서 제외합니다. 별도 로그인 프로필이나 전역 파일 이동이 필요하지 않습니다. Codex의 파일별 AGENTS 지침과 현재 작업 요구는 요청에 포함됩니다.
- 검토 모드는 도구 없이 검토 의견을 반환합니다. [구현 모드](claude-delegate/references/implementation.md)는 지정한 파일의 복사본과 고정된 테스트만 제공합니다. 테스트는 호스트 사용자 권한으로 실행되므로 Codex가 신뢰할 수 있는 테스트를 지정합니다.
- 자료가 부족하면 Claude가 `requestedFiles`에 파일별 경로와 이유를 남깁니다. Codex가 필요한 자료를 골라 후속 요청에 포함합니다. 같은 범위에서 검증과 수정을 반복할 때는 첫 요청의 `sessionMode: "save"`와 후속 요청의 `sessionMode: "resume"`으로 대화 이력을 이어갈 수 있습니다. [후속 위임 방법](claude-delegate/SKILL.md#후속-위임)
- 실행 디렉터리에는 코드 스냅샷, 지침, 결과 및 구현 변경 기록이 남습니다. 기본 위치는 OS 임시 디렉터리이며 `--out`으로 새 디렉터리를 지정할 수 있습니다. 인증·업데이트·모델 호출 오류는 기록을 확인하고 처리합니다.

## 병렬 위임

“Claude 세션 3개로 API, 테스트, 문서를 각각 리뷰해줘”처럼 요청하면 Codex가 작업을 나눠 한 번에 실행하고 결과를 모읍니다. 실행기를 직접 쓸 때는 `requests` 배열에 각 작업의 `id`와 단일 위임 형식의 `request` 객체를 담습니다.

```powershell
node ./claude-delegate/scripts/claude-review.mjs delegate-batch --request batch.local.json --concurrency 3
```

동시 실행 상한의 기본값은 `3`입니다. 쓰기 경로가 겹치면 Claude 호출 전에 배치를 중단합니다. stderr에 배치 디렉터리가 표시되며, `node ./claude-delegate/scripts/claude-review.mjs status <batch-directory>`로 검토 완료·부분 완료·차단과 구현 검증 상태를 조회할 수 있습니다. 구현은 `verify`에 `verified` 또는 `rejected`를 근거와 함께 전달해 판정 이력을 남깁니다. [병렬 위임 형식과 상태](claude-delegate/SKILL.md#여러-claude-세션에-병렬-위임) · [구현 검증 절차](claude-delegate/references/implementation.md#codex-verification-and-integration)

Windows에서 Codex 채팅으로 위임하면 시스템 트레이에 **Claude 작업 현황** 아이콘이 자동으로 표시됩니다. 아이콘을 클릭하면 채팅별 실행 수와 대기 수를 볼 수 있습니다. 작업이 끝난 뒤에도 아이콘이 남고, 클릭하면 쉬는 캐릭터와 **휴식 중** 상태가 표시됩니다.

패널 상단의 Codex·Claude 게이지는 각 계정의 5시간 한도 중 사용한 비율과 제공되는 초기화 시각을 표시합니다. Codex 계정의 한도 구간이 다르면 서비스가 반환한 구간을 표시합니다. 패널을 열면 로그인된 로컬 CLI로 조회하고, 계속 열어 두면 1분마다 갱신합니다. 닫혀 있는 동안에는 새 조회를 시작하지 않습니다. 일시적인 오류가 발생하면 이전 값에 **마지막 확인값**, 이전 값이 없으면 **조회 불가**를 표시합니다.

Windows 창의 소스를 수정한 경우 `./claude-delegate/scripts/build-activity-window.ps1`을 실행해 `activity-window.exe`를 다시 빌드합니다.

## Claude 5시간 사용량 확인

“클로드 5시간 사용량 얼마나 남았어?”라고 요청하거나 아래 명령을 실행합니다. 구독에 로그인된 Claude Code의 `/usage`에서 사용률, 잔여율, 리셋 시각을 JSON으로 읽습니다. 이 조회에는 모델 호출이나 CLI 업데이트가 필요하지 않습니다.

```powershell
node ./claude-delegate/scripts/claude-review.mjs usage
```

## 로컬 회귀 테스트

```powershell
node --test tests/claude-review.test.mjs
```

회귀 테스트는 모의 CLI를 사용합니다. 테스트 중 모델 사용량이나 프로젝트 코드 전송은 발생하지 않습니다.
